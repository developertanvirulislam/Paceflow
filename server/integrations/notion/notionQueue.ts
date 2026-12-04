import type { NotionStore } from './notionStore.ts';
import type {
  AuthenticatedFirebaseUser,
  NotionEntityType,
  NotionOutboxEvent,
  NotionSyncAction,
} from './notionTypes.ts';
import { sanitizeFirestoreId } from './notionValidation.ts';

export interface OutboxEnqueueInput {
  entityType: NotionEntityType;
  entityId: string;
  action: NotionSyncAction;
  payloadVersion?: number;
}

const STALE_PROCESSING_THRESHOLD_MS = 5 * 60 * 1000;

export function buildOutboxEventId(
  entityType: NotionEntityType,
  entityId: string,
  payloadVersion: number
): string {
  return sanitizeFirestoreId(`evt_${entityType}_${entityId}_v${payloadVersion}`);
}

export function buildIdempotencyKey(
  entityType: NotionEntityType,
  entityId: string,
  action: NotionSyncAction,
  payloadVersion: number
): string {
  return `${entityType}:${entityId}:${action}:v${payloadVersion}`;
}

export class NotionOutboxQueue {
  private readonly store: NotionStore;

  constructor(store: NotionStore) {
    this.store = store;
  }

  async enqueueSyncEvents(
    authUser: AuthenticatedFirebaseUser,
    inputs: OutboxEnqueueInput[]
  ): Promise<NotionOutboxEvent[]> {
    if (inputs.length === 0) return [];
    const existingEvents = await this.store.listOutboxEvents(authUser);

    // Track highest payloadVersion per entity to assign monotonically increasing versions
    const maxVersionByEntity = new Map<string, number>();
    const activePendingByEntity = new Map<string, NotionOutboxEvent>();

    for (const evt of existingEvents) {
      const entityKey = `${evt.entityType}:${evt.entityId}`;
      const prevMax = maxVersionByEntity.get(entityKey) ?? 0;
      if (evt.payloadVersion > prevMax) {
        maxVersionByEntity.set(entityKey, evt.payloadVersion);
      }
      if (evt.status === 'pending' || evt.status === 'retrying' || evt.status === 'failed') {
        activePendingByEntity.set(entityKey, evt);
      }
    }

    const enqueued: NotionOutboxEvent[] = [];
    for (const item of inputs) {
      const entityKey = `${item.entityType}:${item.entityId}`;
      const activeExisting = activePendingByEntity.get(entityKey);

      // Coalesce if an unsynced event with identical action already exists in queue
      if (activeExisting && activeExisting.action === item.action) {
        if (activeExisting.status === 'failed') {
          await this.store.updateOutboxEvent(authUser, activeExisting.id, {
            status: 'pending',
            lastError: '',
          });
        }
        enqueued.push(activeExisting);
        continue;
      }

      const nextVersion =
        item.payloadVersion ?? (maxVersionByEntity.get(entityKey) ?? 0) + 1;
      maxVersionByEntity.set(entityKey, nextVersion);

      const id = buildOutboxEventId(item.entityType, item.entityId, nextVersion);
      const idempotencyKey = buildIdempotencyKey(
        item.entityType,
        item.entityId,
        item.action,
        nextVersion
      );

      const created = await this.store.upsertOutboxEvent(authUser, {
        id,
        entityType: item.entityType,
        entityId: item.entityId,
        action: item.action,
        payloadVersion: nextVersion,
        idempotencyKey,
        status: 'pending',
        attempts: 0,
      });
      activePendingByEntity.set(entityKey, created);
      enqueued.push(created);
    }

    return enqueued;
  }

  async recoverStaleProcessingEvents(
    authUser: AuthenticatedFirebaseUser,
    staleThresholdMs = STALE_PROCESSING_THRESHOLD_MS
  ): Promise<number> {
    const events = await this.store.listOutboxEvents(authUser);
    const now = Date.now();
    let recovered = 0;

    for (const evt of events) {
      if (evt.status !== 'processing') continue;
      const updatedMs = evt.updatedAt ? Date.parse(evt.updatedAt) : 0;
      if (staleThresholdMs <= 0 || !updatedMs || now - updatedMs >= staleThresholdMs) {
        await this.store.updateOutboxEvent(authUser, evt.id, {
          status: 'retrying',
          lastError: 'Recovered after interrupted processing cycle.',
        });
        recovered += 1;
      }
    }
    return recovered;
  }

  async getProcessableEvents(
    authUser: AuthenticatedFirebaseUser,
    options?: { includeNotYetDueRetries?: boolean; staleProcessingMs?: number }
  ): Promise<NotionOutboxEvent[]> {
    await this.recoverStaleProcessingEvents(
      authUser,
      options?.staleProcessingMs ?? STALE_PROCESSING_THRESHOLD_MS
    );
    const all = await this.store.listOutboxEvents(authUser);
    const nowMs = Date.now();

    const eligible = all.filter((evt) => {
      if (evt.status === 'pending') return true;
      if (evt.status === 'retrying') {
        if (options?.includeNotYetDueRetries) return true;
        if (!evt.nextRetryAt) return true;
        return Date.parse(evt.nextRetryAt) <= nowMs;
      }
      if (evt.status === 'failed' && options?.includeNotYetDueRetries) {
        return true;
      }
      return false;
    });

    // Strict dependency order: Goals first, then Tasks, then SituationLogs
    const orderWeight: Record<NotionEntityType, number> = {
      goal: 0,
      task: 1,
      situationLog: 2,
    };

    return eligible.sort((a, b) => {
      if (orderWeight[a.entityType] !== orderWeight[b.entityType]) {
        return orderWeight[a.entityType] - orderWeight[b.entityType];
      }
      return a.payloadVersion - b.payloadVersion;
    });
  }
}
