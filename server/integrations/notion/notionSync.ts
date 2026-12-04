import {
  mapDailyTaskToNotionProperties,
  mapMonthlyTargetToNotionProperties,
  mapSituationLogToNotionProperties,
  remapTitlePropertyName,
} from './notionMapper.ts';
import { NotionOutboxQueue, type OutboxEnqueueInput } from './notionQueue.ts';
import { classifyNotionError, computeExponentialBackoffMs } from './notionRetry.ts';
import type { NotionService, NotionStatusSummary } from './notionService.ts';
import type { NotionStore } from './notionStore.ts';
import {
  type AuthenticatedFirebaseUser,
  type NotionApiAdapter,
  type NotionEntityType,
  type NotionIntegrationConfig,
  NotionIntegrationError,
  type NotionOutboxEvent,
  type NotionSyncErrorDetail,
} from './notionTypes.ts';
import { sanitizeNotionText } from './notionValidation.ts';

const MAX_OUTBOX_ATTEMPTS = 5;

export interface NotionSyncDiscoveredCounts {
  goals: number;
  tasks: number;
  situationLogs: number;
}

export interface NotionSyncResult {
  syncRunId: string;
  mode: 'incremental' | 'full' | 'retry';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  discoveredCounts: NotionSyncDiscoveredCounts;
  queuedCount: number;
  processedCount: number;
  syncedCount: number;
  createdCount: number;
  updatedCount: number;
  failedCount: number;
  skippedCount: number;
  errorSummary?: string;
  errorDetails: NotionSyncErrorDetail[];
  note?: string;
  status: NotionStatusSummary;
}

export class NotionSyncEngine {
  private readonly service: NotionService;
  private readonly store: NotionStore;
  private readonly queue: NotionOutboxQueue;
  private readonly userRunLocks = new Map<string, Promise<unknown>>();

  constructor(service: NotionService) {
    this.service = service;
    this.store = service.getStore();
    this.queue = new NotionOutboxQueue(this.store);
  }

  private async runWithUserLock<T>(uid: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.userRunLocks.get(uid) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate, () => gate);
    this.userRunLocks.set(uid, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.userRunLocks.get(uid) === chained) {
        this.userRunLocks.delete(uid);
      }
    }
  }

  getQueue(): NotionOutboxQueue {
    return this.queue;
  }

  async enqueueChanges(
    authUser: AuthenticatedFirebaseUser,
    events: OutboxEnqueueInput[]
  ): Promise<NotionOutboxEvent[]> {
    return this.queue.enqueueSyncEvents(authUser, events);
  }

  async enqueueFullSnapshot(authUser: AuthenticatedFirebaseUser): Promise<{
    queuedCount: number;
    discoveredCounts: NotionSyncDiscoveredCounts;
  }> {
    const config = await this.store.getConfig(authUser);
    const inputs: OutboxEnqueueInput[] = [];
    const discoveredCounts: NotionSyncDiscoveredCounts = {
      goals: 0,
      tasks: 0,
      situationLogs: 0,
    };

    if (!config || config.syncGoals) {
      const targets = await this.store.listTargets(authUser);
      discoveredCounts.goals = targets.length;
      for (const target of targets) {
        inputs.push({ entityType: 'goal', entityId: target.id, action: 'upsert' });
      }
    }
    if (!config || config.syncTasks) {
      const tasks = await this.store.listTasks(authUser);
      discoveredCounts.tasks = tasks.length;
      for (const task of tasks) {
        inputs.push({ entityType: 'task', entityId: task.id, action: 'upsert' });
      }
    }
    if (!config || config.syncPlanningHistory) {
      const logs = await this.store.listSituationLogs(authUser);
      discoveredCounts.situationLogs = logs.length;
      for (const log of logs) {
        inputs.push({ entityType: 'situationLog', entityId: log.id, action: 'upsert' });
      }
    }

    const queued = await this.queue.enqueueSyncEvents(authUser, inputs);
    return { queuedCount: queued.length, discoveredCounts };
  }

  async runSync(
    authUser: AuthenticatedFirebaseUser,
    options?: {
      trigger?: 'manual' | 'auto' | 'retry';
      mode?: 'incremental' | 'full';
      events?: OutboxEnqueueInput[];
      includeFailedOrNotDue?: boolean;
    }
  ): Promise<NotionSyncResult> {
    return this.runWithUserLock(authUser.uid, () => this.runSyncInternal(authUser, options));
  }

  private async runSyncInternal(
    authUser: AuthenticatedFirebaseUser,
    options?: {
      trigger?: 'manual' | 'auto' | 'retry';
      mode?: 'incremental' | 'full';
      events?: OutboxEnqueueInput[];
      includeFailedOrNotDue?: boolean;
    }
  ): Promise<NotionSyncResult> {
    const trigger = options?.trigger ?? 'manual';
    const mode: 'incremental' | 'full' | 'retry' =
      trigger === 'retry' ? 'retry' : options?.mode === 'full' ? 'full' : 'incremental';
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();

    const config = await this.store.getConfig(authUser);
    if (!config || !config.connected) {
      throw new NotionIntegrationError({
        message: 'Notion integration is not connected.',
        code: 'bad_request',
        statusCode: 400,
      });
    }

    let discoveredCounts: NotionSyncDiscoveredCounts = {
      goals: 0,
      tasks: 0,
      situationLogs: 0,
    };
    let queuedCount = 0;
    let processedCount = 0;
    let syncedCount = 0;
    let createdCount = 0;
    let updatedCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    const errors: string[] = [];
    const errorDetails: NotionSyncErrorDetail[] = [];

    await this.store.patchConfig(authUser, {
      lastSyncStatus: 'syncing',
      lastSyncError: '',
    });

    let effectiveConfig: NotionIntegrationConfig = config;

    try {
      if (options?.events && options.events.length > 0) {
        const queued = await this.queue.enqueueSyncEvents(authUser, options.events);
        queuedCount = queued.length;
      } else if (options?.mode === 'full') {
        const snapshot = await this.enqueueFullSnapshot(authUser);
        discoveredCounts = snapshot.discoveredCounts;
        queuedCount = snapshot.queuedCount;
      }

      const client = await this.service.createAuthorizedClient(authUser);

      // Reconcile missing sync columns (e.g. paceflow_id, sync_status, Priority.critical) cleanly
      const schemaCheck = await this.service.ensureSyncedDatabaseSchemas(
        client,
        effectiveConfig.databases || {}
      );
      if (schemaCheck.updated) {
        effectiveConfig = {
          ...effectiveConfig,
          databases: schemaCheck.databases,
        };
        await this.store.patchConfig(authUser, {
          databases: schemaCheck.databases,
        });
      }

      // Inside user lock, any still-processing item is guaranteed orphaned from a prior interrupted run.
      const processable = await this.queue.getProcessableEvents(authUser, {
        includeNotYetDueRetries: options?.includeFailedOrNotDue || trigger === 'retry',
        staleProcessingMs: 0,
      });

      for (const evt of processable) {
        processedCount += 1;

        if (!this.isEntityTypeEnabled(effectiveConfig, evt.entityType)) {
          skippedCount += 1;
          await this.store.updateOutboxEvent(authUser, evt.id, {
            status: 'synced',
            syncedAt: new Date().toISOString(),
            lastError: '',
          });
          continue;
        }

        const nextAttempt = (evt.attempts || 0) + 1;
        await this.store.updateOutboxEvent(authUser, evt.id, {
          status: 'processing',
          attempts: nextAttempt,
        });

        try {
          const result = await this.syncSingleEvent(authUser, effectiveConfig, client, evt);
          if (result.skipped) {
            skippedCount += 1;
          } else {
            syncedCount += 1;
            if (result.operation === 'created') createdCount += 1;
            else if (result.operation === 'updated') updatedCount += 1;
          }

          await this.store.updateOutboxEvent(authUser, evt.id, {
            status: 'synced',
            attempts: nextAttempt,
            ...(result.notionPageId ? { notionPageId: result.notionPageId } : {}),
            syncedAt: new Date().toISOString(),
            lastError: '',
          });
        } catch (err) {
          failedCount += 1;
          const classified = classifyNotionError(err);
          const safeMsg = sanitizeNotionText(classified.message).slice(0, 480);
          const entityName = await this.resolveEntityDisplayName(authUser, evt.entityType, evt.entityId);
          errors.push(
            `${entityName ? `${entityName} (${evt.entityType})` : `${evt.entityType}:${evt.entityId}`} -> ${safeMsg}`
          );
          errorDetails.push({
            entityType: evt.entityType,
            entityId: evt.entityId,
            ...(entityName ? { entityName } : {}),
            ...(classified.statusCode ? { httpStatus: classified.statusCode } : {}),
            ...(classified.notionCode ? { notionCode: classified.notionCode } : {}),
            message: safeMsg,
            retryable: classified.retryable,
          });

          const canRetryLater = classified.retryable && nextAttempt < MAX_OUTBOX_ATTEMPTS;
          const backoffMs = computeExponentialBackoffMs(nextAttempt, {
            baseMs: 5000,
            maxMs: 30 * 60 * 1000,
            retryAfterMs: classified.retryAfterMs,
          });

          await this.store.updateOutboxEvent(authUser, evt.id, {
            status: canRetryLater ? 'retrying' : 'failed',
            attempts: nextAttempt,
            ...(canRetryLater
              ? { nextRetryAt: new Date(Date.now() + backoffMs).toISOString() }
              : {}),
            lastError: safeMsg,
          });
        }
      }

      const finishedMs = Date.now();
      const finishedAt = new Date(finishedMs).toISOString();
      const errorSummary =
        errors.length > 0 ? errors.slice(0, 3).join(' | ').slice(0, 500) : undefined;
      const runStatus: 'completed' | 'partial' | 'failed' =
        failedCount === 0 ? 'completed' : syncedCount > 0 ? 'partial' : 'failed';

      await this.store.patchConfig(authUser, {
        lastSyncStatus:
          failedCount === 0 ? 'synced' : syncedCount > 0 ? 'partial' : 'failed',
        ...(failedCount === 0 ? { lastSuccessfulSyncAt: finishedAt, lastSyncError: '' } : {}),
        ...(errorSummary ? { lastSyncError: errorSummary } : {}),
      });

      const historyEntry = await this.store.appendSyncHistory(authUser, {
        trigger,
        status: runStatus,
        processedCount,
        syncedCount,
        failedCount,
        skippedCount,
        ...(errorSummary ? { errorSummary } : {}),
        startedAt,
        finishedAt,
      });

      let note: string | undefined;
      if (processedCount === 0) {
        if (!effectiveConfig.syncGoals && !effectiveConfig.syncTasks && !effectiveConfig.syncPlanningHistory) {
          note = 'All sync categories (Goals, Tasks, Planning History) are currently disabled.';
        } else if (mode === 'full') {
          const totalDiscovered =
            discoveredCounts.goals + discoveredCounts.tasks + discoveredCounts.situationLogs;
          note =
            totalDiscovered === 0
              ? 'No PaceFlow goals, tasks, or planning history records were found to sync.'
              : 'All discovered PaceFlow records are already synced with no pending changes.';
        } else {
          note = 'No pending outbox items needed synchronization. Click Sync Now for a full workspace push.';
        }
      }

      const status = await this.service.getStatus(authUser);
      return {
        syncRunId: historyEntry.id,
        mode,
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedMs - startedMs),
        discoveredCounts,
        queuedCount,
        processedCount,
        syncedCount,
        createdCount,
        updatedCount,
        failedCount,
        skippedCount,
        errorSummary,
        errorDetails,
        ...(note ? { note } : {}),
        status,
      };
    } catch (fatalErr) {
      const finishedAt = new Date().toISOString();
      const safeError = sanitizeNotionText(
        fatalErr instanceof Error ? fatalErr.message : String(fatalErr)
      ).slice(0, 500);

      await this.store
        .patchConfig(authUser, {
          lastSyncStatus: 'failed',
          lastSyncError: safeError || 'Notion synchronization failed unexpectedly.',
        })
        .catch(() => undefined);

      await this.store
        .appendSyncHistory(authUser, {
          trigger,
          status: syncedCount > 0 ? 'partial' : 'failed',
          processedCount,
          syncedCount,
          failedCount: Math.max(failedCount, 1),
          skippedCount,
          errorSummary: safeError || 'Notion synchronization failed unexpectedly.',
          startedAt,
          finishedAt,
        })
        .catch(() => undefined);

      throw fatalErr;
    }
  }

  async retrySingleEvent(
    authUser: AuthenticatedFirebaseUser,
    eventId: string
  ): Promise<
    NotionSyncResult & {
      retriedEventId: string;
      retriedEventStatus: NotionOutboxEvent['status'];
    }
  > {
    return this.runWithUserLock(authUser.uid, () =>
      this.retrySingleEventInternal(authUser, eventId)
    );
  }

  private async retrySingleEventInternal(
    authUser: AuthenticatedFirebaseUser,
    eventId: string
  ): Promise<
    NotionSyncResult & {
      retriedEventId: string;
      retriedEventStatus: NotionOutboxEvent['status'];
    }
  > {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const config = await this.store.getConfig(authUser);
    if (!config || !config.connected) {
      throw new NotionIntegrationError({
        message: 'Notion integration is not connected.',
        code: 'bad_request',
        statusCode: 400,
      });
    }

    const outbox = await this.store.listOutboxEvents(authUser);
    const targetEvent = outbox.find((evt) => evt.id === eventId);
    if (!targetEvent) {
      throw new NotionIntegrationError({
        message: 'Sync event not found for this user.',
        code: 'not_found',
        statusCode: 404,
      });
    }

    if (targetEvent.status === 'synced') {
      throw new NotionIntegrationError({
        message: 'This synchronization event has already been completed.',
        code: 'bad_request',
        statusCode: 400,
      });
    }

    if (targetEvent.status === 'processing') {
      throw new NotionIntegrationError({
        message: 'This synchronization event is currently being processed.',
        code: 'bad_request',
        statusCode: 409,
      });
    }

    if (targetEvent.status !== 'failed' && targetEvent.status !== 'retrying') {
      throw new NotionIntegrationError({
        message: `Event in "${targetEvent.status}" state is not eligible for manual retry.`,
        code: 'bad_request',
        statusCode: 400,
      });
    }

    await this.store.patchConfig(authUser, {
      lastSyncStatus: 'syncing',
      lastSyncError: '',
    });

    let syncedCount = 0;
    let createdCount = 0;
    let updatedCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    let errorSummary: string | undefined;
    const errorDetails: NotionSyncErrorDetail[] = [];
    let finalEventStatus: NotionOutboxEvent['status'] = targetEvent.status;

    try {
      const client = await this.service.createAuthorizedClient(authUser);
      let effectiveConfig: NotionIntegrationConfig = config;
      const schemaCheck = await this.service.ensureSyncedDatabaseSchemas(
        client,
        effectiveConfig.databases || {}
      );
      if (schemaCheck.updated) {
        effectiveConfig = {
          ...effectiveConfig,
          databases: schemaCheck.databases,
        };
        await this.store.patchConfig(authUser, {
          databases: schemaCheck.databases,
        });
      }

      if (!this.isEntityTypeEnabled(effectiveConfig, targetEvent.entityType)) {
        skippedCount = 1;
        finalEventStatus = 'synced';
        await this.store.updateOutboxEvent(authUser, targetEvent.id, {
          status: 'synced',
          lastError: '',
        });
      } else {
        const nextAttempt = (targetEvent.attempts || 0) + 1;
        await this.store.updateOutboxEvent(authUser, targetEvent.id, {
          status: 'processing',
          attempts: nextAttempt,
        });

        try {
          const result = await this.syncSingleEvent(authUser, effectiveConfig, client, targetEvent);
          if (result.skipped) {
            skippedCount = 1;
          } else {
            syncedCount = 1;
            if (result.operation === 'created') createdCount = 1;
            else if (result.operation === 'updated') updatedCount = 1;
          }
          finalEventStatus = 'synced';
          await this.store.updateOutboxEvent(authUser, targetEvent.id, {
            status: 'synced',
            attempts: nextAttempt,
            ...(result.notionPageId ? { notionPageId: result.notionPageId } : {}),
            ...(result.notionPageId ? { syncedAt: new Date().toISOString() } : {}),
            lastError: '',
          });
        } catch (err) {
          failedCount = 1;
          const classified = classifyNotionError(err);
          const safeMsg = sanitizeNotionText(classified.message).slice(0, 480);
          const entityName = await this.resolveEntityDisplayName(
            authUser,
            targetEvent.entityType,
            targetEvent.entityId
          );
          errorSummary = `${entityName ? `${entityName} (${targetEvent.entityType})` : `${targetEvent.entityType}:${targetEvent.entityId}`} -> ${safeMsg}`.slice(0, 500);
          errorDetails.push({
            entityType: targetEvent.entityType,
            entityId: targetEvent.entityId,
            ...(entityName ? { entityName } : {}),
            ...(classified.statusCode ? { httpStatus: classified.statusCode } : {}),
            ...(classified.notionCode ? { notionCode: classified.notionCode } : {}),
            message: safeMsg,
            retryable: classified.retryable,
          });

          const canRetryLater = classified.retryable && nextAttempt < MAX_OUTBOX_ATTEMPTS;
          const backoffMs = computeExponentialBackoffMs(nextAttempt, {
            baseMs: 5000,
            maxMs: 30 * 60 * 1000,
            retryAfterMs: classified.retryAfterMs,
          });

          finalEventStatus = canRetryLater ? 'retrying' : 'failed';
          await this.store.updateOutboxEvent(authUser, targetEvent.id, {
            status: finalEventStatus,
            attempts: nextAttempt,
            ...(canRetryLater
              ? { nextRetryAt: new Date(Date.now() + backoffMs).toISOString() }
              : {}),
            lastError: safeMsg,
          });
        }
      }

      const finishedMs = Date.now();
      const finishedAt = new Date(finishedMs).toISOString();
      const runStatus: 'completed' | 'partial' | 'failed' = failedCount === 0 ? 'completed' : 'failed';

      await this.store.patchConfig(authUser, {
        lastSyncStatus: failedCount === 0 ? 'synced' : 'failed',
        ...(failedCount === 0 ? { lastSuccessfulSyncAt: finishedAt, lastSyncError: '' } : {}),
        ...(errorSummary ? { lastSyncError: errorSummary } : {}),
      });

      const historyEntry = await this.store.appendSyncHistory(authUser, {
        trigger: 'retry',
        status: runStatus,
        processedCount: 1,
        syncedCount,
        failedCount,
        skippedCount,
        ...(errorSummary ? { errorSummary } : {}),
        startedAt,
        finishedAt,
      });

      const status = await this.service.getStatus(authUser);
      return {
        syncRunId: historyEntry.id,
        mode: 'retry',
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedMs - startedMs),
        discoveredCounts: { goals: 0, tasks: 0, situationLogs: 0 },
        queuedCount: 1,
        processedCount: 1,
        syncedCount,
        createdCount,
        updatedCount,
        failedCount,
        skippedCount,
        errorSummary,
        errorDetails,
        status,
        retriedEventId: targetEvent.id,
        retriedEventStatus: finalEventStatus,
      };
    } catch (fatalErr) {
      const finishedAt = new Date().toISOString();
      const safeError = sanitizeNotionText(
        fatalErr instanceof Error ? fatalErr.message : String(fatalErr)
      ).slice(0, 500);
      await this.store
        .patchConfig(authUser, {
          lastSyncStatus: 'failed',
          lastSyncError: safeError || 'Notion event retry failed unexpectedly.',
        })
        .catch(() => undefined);
      await this.store
        .appendSyncHistory(authUser, {
          trigger: 'retry',
          status: 'failed',
          processedCount: 1,
          syncedCount: 0,
          failedCount: 1,
          skippedCount: 0,
          errorSummary: safeError || 'Notion event retry failed unexpectedly.',
          startedAt,
          finishedAt,
        })
        .catch(() => undefined);
      throw fatalErr;
    }
  }

  private isEntityTypeEnabled(
    config: NotionIntegrationConfig,
    entityType: NotionOutboxEvent['entityType']
  ): boolean {
    if (entityType === 'goal') return config.syncGoals;
    if (entityType === 'task') return config.syncTasks;
    return config.syncPlanningHistory;
  }

  private async resolveEntityDisplayName(
    authUser: AuthenticatedFirebaseUser,
    entityType: NotionEntityType,
    entityId: string
  ): Promise<string | undefined> {
    try {
      if (entityType === 'goal') {
        return (await this.store.getTarget(authUser, entityId))?.title;
      }
      if (entityType === 'task') {
        return (await this.store.getTask(authUser, entityId))?.title;
      }
      const log = await this.store.getSituationLog(authUser, entityId);
      return log ? `Plan (${log.dayDate})` : undefined;
    } catch {
      return undefined;
    }
  }

  private async syncSingleEvent(
    authUser: AuthenticatedFirebaseUser,
    config: NotionIntegrationConfig,
    client: NotionApiAdapter,
    evt: NotionOutboxEvent
  ): Promise<{ notionPageId?: string; skipped?: boolean; operation?: 'created' | 'updated' | 'archived' | 'skipped' }> {
    const syncedAtIso = new Date().toISOString();
    const existingMapping = await this.store.getMapping(authUser, evt.entityType, evt.entityId);

    // Handle explicit PaceFlow deletion cleanly WITHOUT deleting/trashing the Notion page
    if (evt.action === 'archive') {
      const targetDb = this.getDatabaseForEntity(config, evt.entityType);
      let notionPageId = existingMapping?.notionPageId;
      if (!notionPageId && targetDb) {
        const found = await client.queryDataSourceByPaceFlowId({
          dataSourceId: targetDb.dataSourceId,
          paceflowId: evt.entityId,
        });
        notionPageId = found?.id;
      }

      if (!notionPageId) {
        return { skipped: true, operation: 'skipped' };
      }

      const preserved = await client.updatePage({
        pageId: notionPageId,
        properties: {
          sync_status: { select: { name: 'source_deleted' } },
          last_synced_at: { date: { start: syncedAtIso } },
        },
      });

      await this.store.saveMapping(authUser, {
        entityType: evt.entityType,
        paceflowId: evt.entityId,
        notionPageId: preserved.id,
        notionUrl: preserved.url,
        lastSyncedVersion: evt.payloadVersion,
        lastSyncedAt: syncedAtIso,
        syncStatus: 'archived',
      });

      return { notionPageId: preserved.id, operation: 'archived' };
    }

    // Handle Upsert from PaceFlow Single Source of Truth
    const targetDb = this.getDatabaseForEntity(config, evt.entityType);
    if (!targetDb?.dataSourceId) {
      throw new NotionIntegrationError({
        message: `Target Notion database for "${evt.entityType}" is not provisioned.`,
        code: 'config_error',
        statusCode: 400,
      });
    }

    let properties: Record<string, unknown> | null = null;
    if (evt.entityType === 'goal') {
      const target = await this.store.getTarget(authUser, evt.entityId);
      if (!target) {
        // Deleted before worker ran -> treat cleanly as archive if mapped
        return this.archiveIfMapped(authUser, client, evt, existingMapping?.notionPageId, syncedAtIso);
      }
      properties = remapTitlePropertyName(
        mapMonthlyTargetToNotionProperties(target, syncedAtIso),
        targetDb.titlePropertyName
      );
    } else if (evt.entityType === 'task') {
      const task = await this.store.getTask(authUser, evt.entityId);
      if (!task) {
        return this.archiveIfMapped(authUser, client, evt, existingMapping?.notionPageId, syncedAtIso);
      }
      let goalNotionPageId: string | undefined;
      if (task.targetId && task.targetId !== 'general') {
        const goalMapping = await this.store.getMapping(authUser, 'goal', task.targetId);
        goalNotionPageId = goalMapping?.notionPageId;

        // If goal exists in PaceFlow but wasn't mapped yet, query Notion by PaceFlow ID
        if (!goalNotionPageId && config.databases.goals?.dataSourceId) {
          try {
            const foundGoal = await client.queryDataSourceByPaceFlowId({
              dataSourceId: config.databases.goals.dataSourceId,
              paceflowId: task.targetId,
            });
            if (foundGoal) {
              goalNotionPageId = foundGoal.id;
              await this.store.saveMapping(authUser, {
                entityType: 'goal',
                paceflowId: task.targetId,
                notionPageId: foundGoal.id,
                notionUrl: foundGoal.url,
                lastSyncedVersion: 1,
                lastSyncedAt: syncedAtIso,
                syncStatus: 'synced',
              });
            }
          } catch (lookupErr) {
            const classifiedLookup = classifyNotionError(lookupErr);
            if (classifiedLookup.statusCode === 401 || classifiedLookup.statusCode === 503 || classifiedLookup.statusCode === 429) {
              throw lookupErr;
            }
          }
        }
      }
      properties = remapTitlePropertyName(
        mapDailyTaskToNotionProperties(task, goalNotionPageId, syncedAtIso),
        targetDb.titlePropertyName
      );
    } else {
      const log = await this.store.getSituationLog(authUser, evt.entityId);
      if (!log) {
        return this.archiveIfMapped(authUser, client, evt, existingMapping?.notionPageId, syncedAtIso);
      }
      properties = remapTitlePropertyName(
        mapSituationLogToNotionProperties(log, syncedAtIso),
        targetDb.titlePropertyName
      );
    }

    // Duplicate prevention:
    // 1. Check saved PaceFlow -> Notion mapping
    // 2. Fallback query Notion Data Source by exact `PaceFlow ID`
    // 3. Create new page only if no matching Notion record exists
    let resolvedPageId = existingMapping?.notionPageId;
    if (!resolvedPageId) {
      const existingNotionPage = await client.queryDataSourceByPaceFlowId({
        dataSourceId: targetDb.dataSourceId,
        paceflowId: evt.entityId,
      });
      if (existingNotionPage) {
        resolvedPageId = existingNotionPage.id;
      }
    }

    let pageSummary;
    let operation: 'created' | 'updated' = 'created';
    if (resolvedPageId) {
      try {
        pageSummary = await client.updatePage({
          pageId: resolvedPageId,
          properties,
          inTrash: false,
        });
        operation = 'updated';
      } catch (err) {
        const classified = classifyNotionError(err);
        const msg = err instanceof Error ? err.message : String(err);
        // If mapped Notion page was manually deleted in Notion, re-check PaceFlow ID query and recreate cleanly
        if (
          classified.statusCode === 404 ||
          classified.notionCode === 'object_not_found' ||
          /not_found|Could not find page/i.test(msg)
        ) {
          pageSummary = await client.createDatabaseRow({
            dataSourceId: targetDb.dataSourceId,
            properties,
          });
          operation = 'created';
        } else {
          throw err;
        }
      }
    } else {
      pageSummary = await client.createDatabaseRow({
        dataSourceId: targetDb.dataSourceId,
        properties,
      });
      operation = 'created';
    }

    await this.store.saveMapping(authUser, {
      entityType: evt.entityType,
      paceflowId: evt.entityId,
      notionPageId: pageSummary.id,
      notionUrl: pageSummary.url,
      lastSyncedVersion: evt.payloadVersion,
      lastSyncedAt: syncedAtIso,
      syncStatus: 'synced',
    });

    return { notionPageId: pageSummary.id, operation };
  }

  private async archiveIfMapped(
    authUser: AuthenticatedFirebaseUser,
    client: NotionApiAdapter,
    evt: NotionOutboxEvent,
    notionPageId: string | undefined,
    syncedAtIso: string
  ): Promise<{ notionPageId?: string; skipped?: boolean; operation?: 'created' | 'updated' | 'archived' | 'skipped' }> {
    if (!notionPageId) return { skipped: true, operation: 'skipped' };
    const preserved = await client.updatePage({
      pageId: notionPageId,
      properties: {
        sync_status: { select: { name: 'source_deleted' } },
        last_synced_at: { date: { start: syncedAtIso } },
      },
    });
    await this.store.saveMapping(authUser, {
      entityType: evt.entityType,
      paceflowId: evt.entityId,
      notionPageId: preserved.id,
      notionUrl: preserved.url,
      lastSyncedVersion: evt.payloadVersion,
      lastSyncedAt: syncedAtIso,
      syncStatus: 'archived',
    });
    return { notionPageId: preserved.id, operation: 'archived' };
  }

  private getDatabaseForEntity(
    config: NotionIntegrationConfig,
    entityType: NotionOutboxEvent['entityType']
  ) {
    if (entityType === 'goal') return config.databases.goals;
    if (entityType === 'task') return config.databases.tasks;
    return config.databases.planningHistory;
  }
}
