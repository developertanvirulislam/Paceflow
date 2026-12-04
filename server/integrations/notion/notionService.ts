import { decryptNotionToken, encryptNotionToken } from './notionAuth.ts';
import { type NotionClientFactory, defaultNotionClientFactory } from './notionClient.ts';
import {
  buildBusinessProjectsDatabaseSchema,
  buildBusinessProjectStarterBlocks,
  buildGoalsDatabaseSchema,
  buildKnowledgeBaseDatabaseSchema,
  buildMilestonesDatabaseSchema,
  buildMonthlyReviewsDatabaseSchema,
  buildPlanningHistoryDatabaseSchema,
  buildTasksDatabaseSchema,
  buildWeeklyReviewsDatabaseSchema,
} from './notionMapper.ts';
import type { NotionStore } from './notionStore.ts';
import {
  type AuthenticatedFirebaseUser,
  type NotionApiAdapter,
  type NotionDatabaseRef,
  type NotionEntityMapping,
  type NotionEntityType,
  type NotionIntegrationConfig,
  NotionIntegrationError,
  type NotionPageRef,
  type NotionPageSummary,
  type NotionSectionKey,
  type NotionSyncEventDisplayStatus,
  type NotionSyncHistoryEntry,
  type NotionSyncHistoryEventItem,
  type NotionSyncHistoryPagination,
  type NotionSyncHistorySummary,
  type PaceFlowSituationLogRecord,
} from './notionTypes.ts';
import {
  getTokenHint,
  inspectNotionEnvConfig,
  normalizeNotionId,
  sanitizeNotionText,
} from './notionValidation.ts';

const WORKSPACE_ROOT_TITLE = 'My Growth OS';

const DATABASE_TITLES: Record<NotionSectionKey, string> = {
  goals: 'Goals',
  tasks: 'Tasks',
  milestones: 'Milestones',
  knowledgeBase: 'Knowledge Base',
  businessProjects: 'Business Projects',
  weeklyReviews: 'Weekly Reviews',
  monthlyReviews: 'Monthly Reviews',
  planningHistory: 'Planning History',
};

export type IntegrationConnectionState =
  | 'Connected'
  | 'Connecting'
  | 'Refreshing Token'
  | 'Temporarily Unavailable'
  | 'Reauthorization Required'
  | 'Disconnected'
  | 'Error';

export interface NotionStatusSummary {
  connected: boolean;
  connectionStatus: IntegrationConnectionState;
  hasStoredCredential: boolean;
  tokenSource?: 'user_secret' | 'server_env' | 'none';
  envConfigured: {
    hasServerApiKey: boolean;
    encryptionKeyConfigured: boolean;
  };
  requiredPermissions: string[];
  tokenHint?: string;
  workspaceName: string;
  workspaceIcon?: string;
  botId: string;
  parentPageId: string;
  parentPageTitle: string;
  parentPageUrl?: string;
  databases: Partial<Record<NotionSectionKey, NotionDatabaseRef>>;
  businessPages: {
    fabricode?: NotionPageRef;
    tara?: NotionPageRef;
  };
  syncGoals: boolean;
  syncTasks: boolean;
  syncPlanningHistory: boolean;
  lastConnectedAt?: string;
  lastSuccessfulSyncAt?: string;
  lastSyncStatus: 'idle' | 'syncing' | 'synced' | 'partial' | 'failed';
  lastSyncError?: string;
  counts: {
    pending: number;
    processing: number;
    retrying: number;
    failed: number;
    synced: number;
  };
  recentHistory: Array<{
    id: string;
    trigger: 'manual' | 'auto' | 'retry' | 'connect';
    status: 'completed' | 'partial' | 'failed';
    processedCount: number;
    syncedCount: number;
    failedCount: number;
    skippedCount: number;
    errorSummary?: string;
    startedAt: string;
    finishedAt: string;
  }>;
}

export class NotionService {
  private readonly store: NotionStore;
  private readonly clientFactory: NotionClientFactory;

  constructor(store: NotionStore, clientFactory: NotionClientFactory = defaultNotionClientFactory) {
    this.store = store;
    this.clientFactory = clientFactory;
  }

  getStore(): NotionStore {
    return this.store;
  }

  private getEnvApiKey(): string | undefined {
    const raw = process.env.NOTION_API_KEY?.trim();
    if (!raw || raw === 'undefined' || raw === 'null') return undefined;
    return raw;
  }

  async createAuthorizedClient(authUser: AuthenticatedFirebaseUser): Promise<NotionApiAdapter> {
    const secret = await this.store.getSecret(authUser);
    if (secret) {
      const token = decryptNotionToken(secret);
      return this.clientFactory(token);
    }
    const envKey = this.getEnvApiKey();
    if (envKey) {
      return this.clientFactory(envKey);
    }
    throw new NotionIntegrationError({
      message: 'Notion integration is not connected for this user.',
      code: 'unauthorized',
      statusCode: 400,
    });
  }

  async getStatus(authUser: AuthenticatedFirebaseUser): Promise<NotionStatusSummary> {
    const [config, secret, outbox, history] = await Promise.all([
      this.store.getConfig(authUser),
      this.store.getSecret(authUser),
      this.store.listOutboxEvents(authUser),
      this.store.listSyncHistory(authUser),
    ]);

    const envInfo = inspectNotionEnvConfig();
    const envKeyPresent = envInfo.hasServerApiKey;

    const counts = {
      pending: 0,
      processing: 0,
      retrying: 0,
      failed: 0,
      synced: 0,
    };
    for (const evt of outbox) {
      if (evt.status in counts) {
        counts[evt.status] += 1;
      }
    }

    const requiredPermissions = [
      'Read content (verify workspace & pages)',
      'Update content (mirror Goals, Tasks & Logs)',
      'Insert content (create My Growth OS databases)',
    ];

    if (!config) {
      return {
        connected: false,
        connectionStatus: 'Disconnected',
        hasStoredCredential: Boolean(secret),
        tokenSource: secret ? 'user_secret' : envKeyPresent ? 'server_env' : 'none',
        envConfigured: {
          hasServerApiKey: envKeyPresent,
          encryptionKeyConfigured: envInfo.encryptionKeyConfigured,
        },
        requiredPermissions,
        workspaceName: '',
        botId: '',
        parentPageId: '',
        parentPageTitle: WORKSPACE_ROOT_TITLE,
        databases: {},
        businessPages: {},
        syncGoals: true,
        syncTasks: true,
        syncPlanningHistory: true,
        lastSyncStatus: 'idle',
        counts,
        recentHistory: history.slice(0, 10),
      };
    }

    let secretReadable = true;
    let secretDiagnostic: string | undefined;
    if (secret) {
      try {
        decryptNotionToken(secret);
      } catch (err) {
        secretReadable = false;
        secretDiagnostic =
          err instanceof Error
            ? sanitizeNotionText(err.message)
            : 'Stored Notion token could not be decrypted with the current server key. Click Reconnect / Rotate Token to re-save it.';
      }
    }

    const hasCred = Boolean((secret && secretReadable) || (config.connected && envKeyPresent));
    const isConnected = Boolean(config.connected && hasCred);
    const effectiveLastSyncError = config.lastSyncError || secretDiagnostic;

    let connectionStatus: IntegrationConnectionState = 'Disconnected';
    if (!secretReadable && secret) {
      connectionStatus = 'Reauthorization Required';
    } else if (isConnected) {
      if (
        effectiveLastSyncError &&
        /invalid|revoked|unauthorized|decrypt|reauthorize/i.test(effectiveLastSyncError)
      ) {
        connectionStatus = 'Reauthorization Required';
      } else if (
        effectiveLastSyncError &&
        /temporarily unavailable|rate limit|timeout|503|network/i.test(effectiveLastSyncError)
      ) {
        connectionStatus = 'Temporarily Unavailable';
      } else {
        connectionStatus = 'Connected';
      }
    } else if (
      effectiveLastSyncError &&
      /decrypt|unauthorized|revoked/i.test(effectiveLastSyncError)
    ) {
      connectionStatus = 'Reauthorization Required';
    }

    return {
      connected: isConnected,
      connectionStatus,
      hasStoredCredential: Boolean(secret),
      tokenSource: secret ? 'user_secret' : envKeyPresent ? 'server_env' : 'none',
      envConfigured: {
        hasServerApiKey: envKeyPresent,
        encryptionKeyConfigured: envInfo.encryptionKeyConfigured,
      },
      requiredPermissions,
      tokenHint: secret?.tokenHint,
      workspaceName: config.workspaceName,
      workspaceIcon: config.workspaceIcon,
      botId: config.botId,
      parentPageId: config.parentPageId,
      parentPageTitle: config.parentPageTitle,
      parentPageUrl: config.parentPageUrl,
      databases: config.databases || {},
      businessPages: config.businessPages || {},
      syncGoals: config.syncGoals,
      syncTasks: config.syncTasks,
      syncPlanningHistory: config.syncPlanningHistory,
      lastConnectedAt: secret?.rotatedAt || config.updatedAt || config.createdAt,
      lastSuccessfulSyncAt: config.lastSuccessfulSyncAt,
      lastSyncStatus: config.lastSyncStatus,
      lastSyncError: effectiveLastSyncError,
      counts,
      recentHistory: history.slice(0, 10),
    };
  }

  async getSyncHistoryDetails(
    authUser: AuthenticatedFirebaseUser,
    options?: {
      status?: 'all' | 'pending' | 'processing' | 'success' | 'synced' | 'failed' | 'retrying' | 'skipped';
      entityType?: 'all' | 'goal' | 'task' | 'situationLog' | 'planningHistory';
      page?: number;
      limit?: number;
    }
  ): Promise<{
    connected: boolean;
    events: NotionSyncHistoryEventItem[];
    summary: NotionSyncHistorySummary;
    pagination: NotionSyncHistoryPagination;
    history: NotionSyncHistoryEntry[];
  }> {
    const [config, secret, outbox, mappings, history, targets, tasks, logs] = await Promise.all([
      this.store.getConfig(authUser),
      this.store.getSecret(authUser),
      this.store.listOutboxEvents(authUser),
      this.store.listMappings(authUser),
      this.store.listSyncHistory(authUser),
      this.store.listTargets(authUser),
      this.store.listTasks(authUser),
      this.store.listSituationLogs(authUser),
    ]);

    const connected = Boolean(config?.connected && secret);

    const targetTitles = new Map<string, string>();
    for (const t of targets) {
      targetTitles.set(t.id, t.title || 'Untitled Goal');
    }

    const taskTitles = new Map<string, string>();
    for (const t of tasks) {
      taskTitles.set(t.id, t.title || 'Untitled Task');
    }

    const logTitles = new Map<string, string>();
    const formatLogTitle = (log: PaceFlowSituationLogRecord): string => {
      const prefix = log.entryType === 'journal' ? `Journal · ${log.dayDate}` : `AI Plan · ${log.dayDate}`;
      const body = (log.entryType === 'journal' ? log.journalNote : log.strategySummary)?.trim();
      if (!body) return prefix;
      return `${prefix} — ${body.slice(0, 56)}${body.length > 56 ? '…' : ''}`;
    };
    for (const l of logs) {
      logTitles.set(l.id, formatLogTitle(l));
    }

    const mappingByKey = new Map<string, NotionEntityMapping>();
    let confirmedRecordsCount = 0;
    for (const m of mappings) {
      mappingByKey.set(`${m.entityType}:${m.paceflowId}`, m);
      if (m.notionPageId && (m.syncStatus === 'synced' || m.syncStatus === 'archived')) {
        confirmedRecordsCount += 1;
      }
    }

    const summary: NotionSyncHistorySummary = {
      totalEvents: outbox.length,
      confirmedSuccessCount: 0,
      confirmedRecordsCount,
      totalAttempts: 0,
      pendingCount: 0,
      processingCount: 0,
      retryingCount: 0,
      failedCount: 0,
      skippedCount: 0,
    };

    const entityLabelMap: Record<NotionEntityType, 'Goal' | 'Task' | 'Planning History'> = {
      goal: 'Goal',
      task: 'Task',
      situationLog: 'Planning History',
    };

    const allEvents: NotionSyncHistoryEventItem[] = outbox.map((evt) => {
      const mapping = mappingByKey.get(`${evt.entityType}:${evt.entityId}`);
      const attempts = Math.max(0, Number(evt.attempts) || 0);
      summary.totalAttempts += attempts;

      // Only treat as Notion-confirmed Success when Notion returned a page ID confirmation.
      const notionConfirmed = evt.status === 'synced' && Boolean(evt.notionPageId);
      let displayStatus: NotionSyncEventDisplayStatus;
      if (evt.status === 'synced') {
        if (notionConfirmed) {
          displayStatus = 'success';
          summary.confirmedSuccessCount += 1;
        } else {
          displayStatus = 'skipped';
          summary.skippedCount += 1;
        }
      } else {
        displayStatus = evt.status;
        if (evt.status === 'pending') summary.pendingCount += 1;
        else if (evt.status === 'processing') summary.processingCount += 1;
        else if (evt.status === 'retrying') summary.retryingCount += 1;
        else if (evt.status === 'failed') summary.failedCount += 1;
      }

      let entityName = '';
      let entityExists = false;
      if (evt.entityType === 'goal') {
        const found = targetTitles.get(evt.entityId);
        if (found !== undefined) {
          entityName = found;
          entityExists = true;
        } else {
          entityName = 'Deleted or Missing Goal';
        }
      } else if (evt.entityType === 'task') {
        const found = taskTitles.get(evt.entityId);
        if (found !== undefined) {
          entityName = found;
          entityExists = true;
        } else {
          entityName = 'Deleted or Missing Task';
        }
      } else {
        const found = logTitles.get(evt.entityId);
        if (found !== undefined) {
          entityName = found;
          entityExists = true;
        } else {
          entityName = 'Deleted or Missing Planning Entry';
        }
      }

      const confirmedSyncedAt = notionConfirmed ? evt.syncedAt : undefined;
      const lastAttemptAt = evt.updatedAt || evt.createdAt;
      const timestamp = confirmedSyncedAt || lastAttemptAt || '';

      return {
        id: evt.id,
        entityType: evt.entityType,
        entityTypeLabel: entityLabelMap[evt.entityType],
        entityId: evt.entityId,
        entityName,
        entityExists,
        action: evt.action,
        status: displayStatus,
        rawStatus: evt.status,
        notionConfirmed,
        attempts,
        payloadVersion: evt.payloadVersion,
        errorMessage: evt.lastError ? sanitizeNotionText(evt.lastError) : undefined,
        notionPageId: notionConfirmed ? evt.notionPageId : undefined,
        notionUrl: notionConfirmed ? mapping?.notionUrl : undefined,
        syncedAt: confirmedSyncedAt,
        nextRetryAt: evt.status === 'retrying' ? evt.nextRetryAt : undefined,
        lastAttemptAt,
        createdAt: evt.createdAt,
        timestamp,
        retryEligible: connected && (evt.status === 'failed' || evt.status === 'retrying'),
      };
    });

    allEvents.sort((a, b) => {
      const aMs = a.timestamp ? Date.parse(a.timestamp) || 0 : 0;
      const bMs = b.timestamp ? Date.parse(b.timestamp) || 0 : 0;
      if (bMs !== aMs) return bMs - aMs;
      return b.payloadVersion - a.payloadVersion;
    });

    const rawStatusFilter = options?.status ?? 'all';
    const normalizedStatusFilter = rawStatusFilter === 'synced' ? 'success' : rawStatusFilter;
    const rawEntityFilter = options?.entityType ?? 'all';
    const normalizedEntityFilter =
      rawEntityFilter === 'planningHistory' ? 'situationLog' : rawEntityFilter;

    const filtered = allEvents.filter((item) => {
      if (normalizedStatusFilter !== 'all' && item.status !== normalizedStatusFilter) {
        return false;
      }
      if (normalizedEntityFilter !== 'all' && item.entityType !== normalizedEntityFilter) {
        return false;
      }
      return true;
    });

    const limit = Math.max(1, Math.min(50, options?.limit ?? 15));
    const totalItems = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / limit));
    const page = Math.max(1, Math.min(totalPages, options?.page ?? 1));
    const start = (page - 1) * limit;
    const paginatedEvents = filtered.slice(start, start + limit);

    return {
      connected,
      events: paginatedEvents,
      summary,
      pagination: {
        page,
        limit,
        totalItems,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
      history,
    };
  }

  async listAccessiblePages(
    authUser: AuthenticatedFirebaseUser,
    optionalToken?: string
  ): Promise<NotionPageSummary[]> {
    const client = optionalToken
      ? this.clientFactory(optionalToken.trim())
      : await this.createAuthorizedClient(authUser);
    return client.listAccessiblePages();
  }

  async connect(
    authUser: AuthenticatedFirebaseUser,
    input: {
      notionToken?: string;
      useStoredCredential?: boolean;
      parentPageId?: string;
      autoProvision?: boolean;
      syncGoals?: boolean;
      syncTasks?: boolean;
      syncPlanningHistory?: boolean;
      databaseIds?: {
        goalsDbId?: string;
        milestonesDbId?: string;
        tasksDbId?: string;
        reviewsDbId?: string;
        projectsDbId?: string;
      };
    }
  ): Promise<NotionStatusSummary> {
    const envConfig = inspectNotionEnvConfig();
    if (envConfig.invalidEnvFields.length > 0) {
      throw new NotionIntegrationError({
        message: envConfig.invalidEnvFields.map((f) => f.message).join(' '),
        code: 'NOTION_CONFIGURATION_MISSING',
        statusCode: 400,
        missingFields: envConfig.invalidEnvFields.map((f) => f.field),
      });
    }

    let resolvedToken =
      typeof input.notionToken === 'string' && input.notionToken.trim()
        ? input.notionToken.trim()
        : '';

    let resolvedFromStoredSecret = false;
    if (!resolvedToken) {
      const existingSecret = await this.store.getSecret(authUser);
      if (existingSecret) {
        resolvedToken = decryptNotionToken(existingSecret);
        resolvedFromStoredSecret = true;
      } else {
        const envKey = this.getEnvApiKey();
        if (envKey) {
          resolvedToken = envKey;
        }
      }
    }

    if (!resolvedToken || resolvedToken === 'undefined' || resolvedToken === 'null') {
      throw new NotionIntegrationError({
        message:
          'Missing required Notion field(s): notionToken. Enter your Notion Integration Token (starts with ntn_ or secret_) or configure NOTION_API_KEY on the server.',
        code: 'NOTION_VALIDATION_ERROR',
        statusCode: 400,
        missingFields: ['notionToken'],
      });
    }

    const token = resolvedToken;
    const client = this.clientFactory(token);
    const botInfo = await client.validateToken();

    const encrypted = encryptNotionToken(token);
    const existingConfig = await this.store.getConfig(authUser);

    if (!resolvedFromStoredSecret || input.notionToken) {
      await this.store.saveSecret(authUser, {
        ...encrypted,
        tokenHint: getTokenHint(token),
        rotatedAt: new Date().toISOString(),
      });
    }

    const requestedParentId = input.parentPageId?.trim()
      ? normalizeNotionId(input.parentPageId.trim())
      : envConfig.parentPageId || existingConfig?.parentPageId || '';

    let workspaceRoot: NotionPageSummary;
    if (input.autoProvision !== false) {
      workspaceRoot = await this.ensureRootPage(client, requestedParentId);
    } else if (requestedParentId) {
      workspaceRoot = await client.retrievePage(requestedParentId);
    } else {
      const accessible = await client.listAccessiblePages();
      if (accessible.length === 0) {
        throw new NotionIntegrationError({
          message:
            'No shared Notion pages found and no parentPageId was provided. Open a page in Notion → Connections → Add your integration, or supply a valid parentPageId.',
          code: 'NOTION_VALIDATION_ERROR',
          statusCode: 400,
          missingFields: ['parentPageId'],
        });
      }
      workspaceRoot = accessible[0];
    }

    let databases: Partial<Record<NotionSectionKey, NotionDatabaseRef>> = {
      ...(existingConfig?.databases || {}),
    };
    let businessPages = existingConfig?.businessPages || {};

    // Conditionally validate and attach optional pre-configured database IDs if supplied
    const optionalDbMap: Array<[NotionSectionKey, string | undefined]> = [
      ['goals', input.databaseIds?.goalsDbId ?? envConfig.databaseIds.goalsDbId],
      ['milestones', input.databaseIds?.milestonesDbId ?? envConfig.databaseIds.milestonesDbId],
      ['tasks', input.databaseIds?.tasksDbId ?? envConfig.databaseIds.tasksDbId],
      ['weeklyReviews', input.databaseIds?.reviewsDbId ?? envConfig.databaseIds.reviewsDbId],
      ['businessProjects', input.databaseIds?.projectsDbId ?? envConfig.databaseIds.projectsDbId],
    ];
    for (const [sectionKey, dbId] of optionalDbMap) {
      if (dbId && !databases[sectionKey]?.databaseId) {
        const retrieved = await client.retrieveDatabase(normalizeNotionId(dbId));
        databases[sectionKey] = retrieved;
      }
    }

    if (input.autoProvision !== false) {
      const provisioned = await this.provisionGrowthOSWorkspace(
        client,
        workspaceRoot.id,
        databases,
        businessPages
      );
      databases = provisioned.databases;
      businessPages = provisioned.businessPages;
    }

    await this.store.saveConfig(authUser, {
      connected: true,
      workspaceName: botInfo.workspaceName,
      workspaceIcon: botInfo.workspaceIcon,
      botId: botInfo.botId,
      parentPageId: workspaceRoot.id,
      parentPageTitle: workspaceRoot.title,
      parentPageUrl: workspaceRoot.url,
      databases,
      businessPages,
      syncGoals: input.syncGoals ?? existingConfig?.syncGoals ?? true,
      syncTasks: input.syncTasks ?? existingConfig?.syncTasks ?? true,
      syncPlanningHistory:
        input.syncPlanningHistory ?? existingConfig?.syncPlanningHistory ?? true,
      lastSuccessfulSyncAt: existingConfig?.lastSuccessfulSyncAt,
      lastSyncStatus: existingConfig?.lastSyncStatus || 'idle',
      lastSyncError: undefined,
    });

    return this.getStatus(authUser);
  }

  async updateConfig(
    authUser: AuthenticatedFirebaseUser,
    input: {
      parentPageId?: string;
      syncGoals?: boolean;
      syncTasks?: boolean;
      syncPlanningHistory?: boolean;
      provisionWorkspace?: boolean;
    }
  ): Promise<NotionStatusSummary> {
    const existing = await this.store.getConfig(authUser);
    if (!existing) {
      throw new NotionIntegrationError({
        message: 'Notion integration is not configured yet.',
        code: 'bad_request',
        statusCode: 400,
      });
    }

    let parentPageId = existing.parentPageId;
    let parentPageTitle = existing.parentPageTitle;
    let parentPageUrl = existing.parentPageUrl;
    let databases = existing.databases || {};
    let businessPages = existing.businessPages || {};

    if (
      (input.parentPageId && normalizeNotionId(input.parentPageId) !== existing.parentPageId) ||
      input.provisionWorkspace
    ) {
      const client = await this.createAuthorizedClient(authUser);
      const targetRoot = await this.ensureRootPage(
        client,
        input.parentPageId ? normalizeNotionId(input.parentPageId) : existing.parentPageId
      );
      parentPageId = targetRoot.id;
      parentPageTitle = targetRoot.title;
      parentPageUrl = targetRoot.url;

      const provisioned = await this.provisionGrowthOSWorkspace(
        client,
        parentPageId,
        databases,
        businessPages
      );
      databases = provisioned.databases;
      businessPages = provisioned.businessPages;
    }

    await this.store.saveConfig(authUser, {
      ...existing,
      parentPageId,
      parentPageTitle,
      parentPageUrl,
      databases,
      businessPages,
      syncGoals: input.syncGoals ?? existing.syncGoals,
      syncTasks: input.syncTasks ?? existing.syncTasks,
      syncPlanningHistory: input.syncPlanningHistory ?? existing.syncPlanningHistory,
    });

    return this.getStatus(authUser);
  }

  async validateConnection(authUser: AuthenticatedFirebaseUser): Promise<{
    valid: boolean;
    workspaceName: string;
    parentPageTitle: string;
    missingSections: NotionSectionKey[];
    status: NotionStatusSummary;
  }> {
    const config = await this.store.getConfig(authUser);
    if (!config || !config.connected) {
      throw new NotionIntegrationError({
        message: 'Notion integration is not connected.',
        code: 'bad_request',
        statusCode: 400,
      });
    }

    if (!config.parentPageId || !config.parentPageId.trim()) {
      throw new NotionIntegrationError({
        message: 'Notion parentPageId is missing from this user configuration.',
        code: 'NOTION_CONFIGURATION_MISSING',
        statusCode: 400,
        missingFields: ['parentPageId'],
      });
    }

    try {
      const client = await this.createAuthorizedClient(authUser);
      const bot = await client.validateToken();
      const rootPage = await client.retrievePage(config.parentPageId);

      const missingSections: NotionSectionKey[] = [];
      for (const key of Object.keys(DATABASE_TITLES) as NotionSectionKey[]) {
        const ref = config.databases?.[key];
        if (!ref?.databaseId) {
          missingSections.push(key);
          continue;
        }
        try {
          await client.retrieveDatabase(ref.databaseId);
        } catch {
          missingSections.push(key);
        }
      }

      const reconciledDbs = await this.ensureSyncedDatabaseSchemas(client, config.databases || {});
      const dbRefsChanged =
        reconciledDbs.updated &&
        JSON.stringify(reconciledDbs.databases) !== JSON.stringify(config.databases || {});

      if (
        bot.workspaceName !== config.workspaceName ||
        rootPage.title !== config.parentPageTitle ||
        config.lastSyncError ||
        dbRefsChanged
      ) {
        await this.store.patchConfig(authUser, {
          workspaceName: bot.workspaceName,
          parentPageTitle: rootPage.title,
          parentPageUrl: rootPage.url,
          ...(dbRefsChanged ? { databases: reconciledDbs.databases } : {}),
          lastSyncError: '',
        });
      }

      const status = await this.getStatus(authUser);
      return {
        valid: missingSections.length === 0,
        workspaceName: bot.workspaceName,
        parentPageTitle: rootPage.title,
        missingSections,
        status,
      };
    } catch (err) {
      if (err instanceof NotionIntegrationError) {
        const prefix =
          err.code === 'unauthorized' || err.code === 'encryption_error'
            ? 'Reauthorize: '
            : err.code === 'rate_limit' || err.code === 'notion_unavailable'
            ? 'Temporarily unavailable: '
            : '';
        await this.store
          .patchConfig(authUser, {
            lastSyncError: `${prefix}${sanitizeNotionText(err.message)}`,
          })
          .catch(() => undefined);
      }
      throw err;
    }
  }

  async disconnect(authUser: AuthenticatedFirebaseUser): Promise<NotionStatusSummary> {
    // Delete encrypted credentials cleanly while preserving user's Notion Knowledge Base,
    // Business Projects (Fabricode, Tara), and reviews intact inside Notion.
    await this.store.deleteSecret(authUser);
    const existing = await this.store.getConfig(authUser);
    if (existing) {
      await this.store.patchConfig(authUser, {
        connected: false,
        lastSyncStatus: 'idle',
        lastSyncError: '',
      });
    }
    return this.getStatus(authUser);
  }

  private async ensureRootPage(
    client: NotionApiAdapter,
    requestedPageId?: string
  ): Promise<NotionPageSummary> {
    if (requestedPageId) {
      const target = await client.retrievePage(requestedPageId);
      if (target.title.trim().toLowerCase() === WORKSPACE_ROOT_TITLE.toLowerCase()) {
        return target;
      }
      const children = await client.listChildPagesAndDatabases(target.id);
      const existingChild = children.pages.find(
        (p) => p.title.trim().toLowerCase() === WORKSPACE_ROOT_TITLE.toLowerCase()
      );
      if (existingChild) {
        return existingChild;
      }
      return client.createPage({
        parentPageId: target.id,
        title: WORKSPACE_ROOT_TITLE,
        iconEmoji: '🧭',
      });
    }

    const accessible = await client.listAccessiblePages();
    const existingRoot = accessible.find(
      (p) => p.title.trim().toLowerCase() === WORKSPACE_ROOT_TITLE.toLowerCase()
    );
    if (existingRoot) {
      return existingRoot;
    }

    if (accessible.length === 0) {
      throw new NotionIntegrationError({
        message:
          'No shared Notion pages found. Share at least one parent Notion page with your integration under Connections before connecting.',
        code: 'bad_request',
        statusCode: 400,
      });
    }

    return client.createPage({
      parentPageId: accessible[0].id,
      title: WORKSPACE_ROOT_TITLE,
      iconEmoji: '🧭',
    });
  }

  async provisionGrowthOSWorkspace(
    client: NotionApiAdapter,
    rootPageId: string,
    existingDbs: Partial<Record<NotionSectionKey, NotionDatabaseRef>>,
    existingBusinessPages: NotionIntegrationConfig['businessPages']
  ): Promise<{
    databases: Partial<Record<NotionSectionKey, NotionDatabaseRef>>;
    businessPages: NotionIntegrationConfig['businessPages'];
  }> {
    const children = await client.listChildPagesAndDatabases(rootPageId);
    const childDbByTitle = new Map<string, { id: string; title: string; url?: string }>();
    for (const db of children.databases) {
      childDbByTitle.set(db.title.trim().toLowerCase(), db);
    }

    const nextDbs: Partial<Record<NotionSectionKey, NotionDatabaseRef>> = { ...existingDbs };

    const resolveOrCreateDb = async (
      key: NotionSectionKey,
      buildSchema: () => Record<string, unknown>
    ): Promise<NotionDatabaseRef> => {
      const title = DATABASE_TITLES[key];
      const saved = nextDbs[key];
      if (saved?.databaseId) {
        try {
          const verified = await client.retrieveDatabase(saved.databaseId);
          nextDbs[key] = verified;
          return verified;
        } catch {
          // Database missing or inaccessible; re-discover or create below
        }
      }

      const foundChild = childDbByTitle.get(title.toLowerCase());
      if (foundChild) {
        const verified = await client.retrieveDatabase(foundChild.id);
        nextDbs[key] = verified;
        return verified;
      }

      const created = await client.createDatabase({
        parentPageId: rootPageId,
        title,
        properties: buildSchema(),
      });
      nextDbs[key] = created;
      return created;
    };

    // 1. Goals (created first so Tasks & Milestones can relate to Goals dataSourceId)
    const goalsDb = await resolveOrCreateDb('goals', buildGoalsDatabaseSchema);
    // 2. Tasks
    await resolveOrCreateDb('tasks', () => buildTasksDatabaseSchema(goalsDb.dataSourceId));
    // 3. Milestones (schema-only future compatibility; no synthetic milestones created)
    await resolveOrCreateDb('milestones', () => buildMilestonesDatabaseSchema(goalsDb.dataSourceId));
    // 4. Knowledge Base
    await resolveOrCreateDb('knowledgeBase', buildKnowledgeBaseDatabaseSchema);
    // 5. Business Projects
    const businessDb = await resolveOrCreateDb(
      'businessProjects',
      buildBusinessProjectsDatabaseSchema
    );
    // 6. Weekly Reviews
    await resolveOrCreateDb('weeklyReviews', buildWeeklyReviewsDatabaseSchema);
    // 7. Monthly Reviews
    await resolveOrCreateDb('monthlyReviews', buildMonthlyReviewsDatabaseSchema);
    // 8. Planning History
    await resolveOrCreateDb('planningHistory', buildPlanningHistoryDatabaseSchema);

    // Ensure separate editable Notion pages for Fabricode and Tara (never merged)
    const nextBusinessPages: NotionIntegrationConfig['businessPages'] = {
      ...existingBusinessPages,
    };

    const ensureBrandPage = async (brand: 'Fabricode' | 'Tara', key: 'fabricode' | 'tara') => {
      const existingRef = nextBusinessPages[key];
      if (existingRef?.pageId) {
        try {
          const retrieved = await client.retrievePage(existingRef.pageId);
          if (!retrieved.archived) {
            nextBusinessPages[key] = {
              pageId: retrieved.id,
              title: retrieved.title || brand,
              url: retrieved.url,
            };
            return;
          }
        } catch {
          // Re-discover below
        }
      }

      const foundRow = await client.queryDataSourceByTitle({
        dataSourceId: businessDb.dataSourceId,
        titleProperty: 'Name',
        titleValue: brand,
      });

      if (foundRow) {
        nextBusinessPages[key] = {
          pageId: foundRow.id,
          title: brand,
          url: foundRow.url,
        };
        return;
      }

      const createdRow = await client.createDatabaseRow({
        dataSourceId: businessDb.dataSourceId,
        properties: {
          Name: { title: [{ type: 'text', text: { content: brand } }] },
          Brand: { select: { name: brand } },
          Status: { select: { name: 'Active' } },
          Focus: {
            rich_text: [
              {
                type: 'text',
                text: {
                  content: `Dedicated editable business workspace for ${brand}. Kept separate from other brands.`,
                },
              },
            ],
          },
        },
        children: buildBusinessProjectStarterBlocks(brand),
      });

      nextBusinessPages[key] = {
        pageId: createdRow.id,
        title: brand,
        url: createdRow.url,
      };
    };

    await ensureBrandPage('Fabricode', 'fabricode');
    await ensureBrandPage('Tara', 'tara');

    const ensured = await this.ensureSyncedDatabaseSchemas(client, nextDbs);

    return {
      databases: ensured.databases,
      businessPages: nextBusinessPages,
    };
  }

  async ensureSyncedDatabaseSchemas(
    client: NotionApiAdapter,
    databases: Partial<Record<NotionSectionKey, NotionDatabaseRef>>
  ): Promise<{
    databases: Partial<Record<NotionSectionKey, NotionDatabaseRef>>;
    updated: boolean;
  }> {
    if (typeof client.ensureDataSourceProperties !== 'function') {
      return { databases, updated: false };
    }

    const nextDatabases: Partial<Record<NotionSectionKey, NotionDatabaseRef>> = {
      ...databases,
    };
    let updated = false;

    const checks: Array<{
      key: 'goals' | 'tasks' | 'planningHistory';
      getSchema: () => Record<string, unknown> | null;
    }> = [
      {
        key: 'goals',
        getSchema: () => buildGoalsDatabaseSchema(),
      },
      {
        key: 'tasks',
        getSchema: () =>
          nextDatabases.goals?.dataSourceId
            ? buildTasksDatabaseSchema(nextDatabases.goals.dataSourceId)
            : null,
      },
      {
        key: 'planningHistory',
        getSchema: () => buildPlanningHistoryDatabaseSchema(),
      },
    ];

    for (const check of checks) {
      const ref = nextDatabases[check.key];
      const schema = check.getSchema();
      if (!ref?.dataSourceId || !schema) continue;

      try {
        const res = await client.ensureDataSourceProperties({
          dataSourceId: ref.dataSourceId,
          expectedProperties: schema,
        });
        if (res.titlePropertyName && res.titlePropertyName !== ref.titlePropertyName) {
          nextDatabases[check.key] = {
            ...ref,
            titlePropertyName: res.titlePropertyName,
          };
          updated = true;
        }
      } catch {
        // Non-fatal here: if a DB is completely missing/unshared, per-item sync or validate reports exact error.
      }
    }

    return { databases: nextDatabases, updated };
  }
}
