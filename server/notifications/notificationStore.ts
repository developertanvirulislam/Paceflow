import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FieldValue, type Firestore, getFirestore } from 'firebase-admin/firestore';
import type { EffectiveClassSession } from '../../shared/classRoutine.ts';
import type { SleepOverride, SleepScheduleDay } from '../../shared/sleepSchedule.ts';
import {
  getFirebaseAdminApp,
  getFirebaseAppletConfig,
  isFirebaseAdminFirestoreEnabled,
} from '../integrations/notion/notionAuth.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';
import { sanitizeFirestoreId } from '../integrations/notion/notionValidation.ts';
import {
  createDefaultNotificationPreferences,
  type NotificationPreferencesRecord,
  type NotificationQueueRecord,
  type PushSubscriptionRecord,
  type SchedulableNotificationTask,
  type TaskSessionRecord,
} from './notificationScheduler.ts';
import {
  isLedgerEligibleCycle,
  isSameDispatchCycle,
  LEDGER_DISPATCH_FIELD,
  nextDispatchCycle,
  readDispatchCycleId,
  readDispatchGeneration,
  type DispatchCycleDecision,
  type NotificationDeliveryLedgerPort,
} from './notificationDeliveryLedger.ts';
import { FirestoreNotificationDeliveryLedgerStore } from './firestoreNotificationDeliveryLedgerStore.ts';
import {
  InMemoryNotificationDeliveryLedgerStore,
  type InMemoryDeliveryLedgerSnapshot,
} from './inMemoryNotificationDeliveryLedgerStore.ts';

type CycleFields = Pick<DispatchCycleDecision, 'dispatchGeneration' | 'dispatchCycleId'>;

const DISPATCH_LEASE_FIELDS = [
  'dispatchLeaseOwner',
  'dispatchLeaseToken',
  'dispatchLeaseExpiresAtIso',
] as const;

/** The committed cycle fields of a stored record (undefined for legacy jobs). */
function readCycleFields(stored: Record<string, unknown> | undefined): CycleFields {
  return {
    dispatchGeneration: readDispatchGeneration(stored?.dispatchGeneration),
    dispatchCycleId: readDispatchCycleId(stored?.dispatchCycleId),
  };
}

/**
 * Set or clear the cycle fields without leaving undefined fields behind. When a
 * new cycle starts, any dispatch lease left from the previous cycle is dropped:
 * its worker is fenced out by cycle identity and must not delay the new cycle.
 */
function withDispatchCycle(
  record: NotificationQueueRecord,
  cycle: CycleFields & { startsNewCycle?: boolean },
  existing?: NotificationQueueRecord
): NotificationQueueRecord {
  const {
    dispatchGeneration: _g,
    dispatchCycleId: _c,
    ledgerDispatchCycleId: _m,
    ...rest
  } = record;
  const out: Record<string, unknown> = { ...rest };
  if (cycle.startsNewCycle) {
    for (const field of DISPATCH_LEASE_FIELDS) delete out[field];
  }
  // The ledger claim marker is owned by claimBackgroundJob: a rewrite never
  // sets or clears it, so a caller can never plant it on a cycle it names.
  const marker = existing?.ledgerDispatchCycleId;
  if (marker !== undefined) out.ledgerDispatchCycleId = marker;
  if (cycle.dispatchGeneration !== undefined) out.dispatchGeneration = cycle.dispatchGeneration;
  if (cycle.dispatchCycleId !== undefined) out.dispatchCycleId = cycle.dispatchCycleId;
  return out as unknown as NotificationQueueRecord;
}

export interface NotificationDispatchSnapshot {
  jobs: NotificationQueueRecord[];
  subscriptionsByOwner: Map<string, PushSubscriptionRecord[]>;
  preferencesByOwner: Map<string, NotificationPreferencesRecord>;
  tasksByOwnerAndId: Map<string, SchedulableNotificationTask>;
  classSessionsByOwner: Map<string, EffectiveClassSession[]>;
  sleepSchedulesByOwner: Map<string, SleepScheduleDay[]>;
  sleepOverridesByOwner: Map<string, SleepOverride[]>;
}

export interface NotificationStore {
  getPreferences(authUser: AuthenticatedFirebaseUser): Promise<NotificationPreferencesRecord>;
  savePreferences(
    authUser: AuthenticatedFirebaseUser,
    prefs: NotificationPreferencesRecord
  ): Promise<NotificationPreferencesRecord>;

  listSubscriptions(authUser: AuthenticatedFirebaseUser): Promise<PushSubscriptionRecord[]>;
  upsertSubscription(
    authUser: AuthenticatedFirebaseUser,
    input: {
      endpoint: string;
      keys: { p256dh: string; auth: string };
      deviceLabel: string;
      userAgent: string;
    }
  ): Promise<PushSubscriptionRecord>;
  deleteSubscription(authUser: AuthenticatedFirebaseUser, subscriptionId: string): Promise<boolean>;

  listQueue(authUser: AuthenticatedFirebaseUser): Promise<NotificationQueueRecord[]>;
  syncQueueForUser(
    authUser: AuthenticatedFirebaseUser,
    expectedItems: Array<Omit<NotificationQueueRecord, 'id' | 'createdAtIso' | 'updatedAtIso'>>,
    activeClassSessions: EffectiveClassSession[],
    tasksSnapshot: SchedulableNotificationTask[],
    sleepContext?: {
      sleepSchedules?: SleepScheduleDay[];
      sleepOverrides?: SleepOverride[];
    }
  ): Promise<{ scheduledCount: number; cancelledCount: number }>;
  getNotificationById(
    authUser: AuthenticatedFirebaseUser,
    notificationId: string
  ): Promise<NotificationQueueRecord | null>;
  createOrUpdateQueueItem(
    authUser: AuthenticatedFirebaseUser,
    item: Omit<NotificationQueueRecord, 'createdAtIso' | 'updatedAtIso'>
  ): Promise<NotificationQueueRecord>;
  cancelTaskNotifications(
    authUser: AuthenticatedFirebaseUser,
    taskId: string,
    reason: string
  ): Promise<number>;

  getTask(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<SchedulableNotificationTask | null>;
  listTasks(authUser: AuthenticatedFirebaseUser): Promise<SchedulableNotificationTask[]>;
  updateTaskFields(
    authUser: AuthenticatedFirebaseUser,
    taskId: string,
    patch: Partial<{
      status: 'pending' | 'in_progress' | 'done' | 'cancelled';
      actualStartTime: string;
      dayDate: string;
      monthKey: string;
      scheduledTime: string;
      timeBlock: string;
      estimatedMinutes: number;
      scheduleRevision: number;
    }>
  ): Promise<void>;

  getActiveSessionForTask(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<TaskSessionRecord | null>;
  createTaskSession(
    authUser: AuthenticatedFirebaseUser,
    session: Omit<TaskSessionRecord, 'id'>
  ): Promise<TaskSessionRecord>;

  getSuppressionContext(ownerId: string): {
    classSessions: EffectiveClassSession[];
    sleepSchedules: SleepScheduleDay[];
    sleepOverrides: SleepOverride[];
  } | Promise<{
    classSessions: EffectiveClassSession[];
    sleepSchedules: SleepScheduleDay[];
    sleepOverrides: SleepOverride[];
  }>;

  // Background server dispatch helpers (across users with registered runtime queue)
  claimBackgroundJob?(job: NotificationQueueRecord, workerId: string, now: Date, leaseMs: number): Promise<NotificationQueueRecord | null>;
  renewBackgroundJobLease?(
    job: NotificationQueueRecord,
    workerId: string,
    now: Date,
    leaseMs: number
  ): Promise<boolean>;
  /**
   * The per-device delivery ledger that fences this store's background
   * dispatch. A store without one cannot dispatch: the processor refuses.
   */
  getDeliveryLedger?(): NotificationDeliveryLedgerPort | null;
  listDueDispatchSnapshot(now?: Date): NotificationDispatchSnapshot | Promise<NotificationDispatchSnapshot>;
  applyBackgroundJobUpdate(
    job: NotificationQueueRecord,
    patch: Partial<NotificationQueueRecord>,
    now?: Date
  ): Promise<void>;
  deactivateBackgroundSubscription(sub: PushSubscriptionRecord): Promise<void>;
}

export function makeSubscriptionId(endpoint: string): string {
  const hash = crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 24);
  return `sub_${hash}`;
}

export function makeQueueDocId(idempotencyKey: string): string {
  const hash = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24);
  return `ntf_${hash}`;
}

function firestoreTimestampToIso(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (
    value &&
    typeof value === 'object' &&
    'toDate' in value &&
    typeof (value as { toDate?: unknown }).toDate === 'function'
  ) {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  return new Date(0).toISOString();
}

interface RuntimeCacheFileData {
  preferences: Record<string, NotificationPreferencesRecord>;
  subscriptions: Record<string, PushSubscriptionRecord[]>;
  queue: Record<string, NotificationQueueRecord[]>;
  tasks: Record<string, SchedulableNotificationTask[]>;
  classSessions: Record<string, EffectiveClassSession[]>;
  sleepSchedules: Record<string, SleepScheduleDay[]>;
  sleepOverrides: Record<string, SleepOverride[]>;
  sessions: Record<string, TaskSessionRecord[]>;
  /** Per-device delivery ledger of the in-memory store (and the REST-mode mirror). */
  deliveryLedger: InMemoryDeliveryLedgerSnapshot;
}

function isRuntimeCacheRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readRuntimeCacheBucket<K extends keyof RuntimeCacheFileData>(
  parsed: Record<string, unknown>,
  key: K,
  valueKind: 'record' | 'array-of-records'
): RuntimeCacheFileData[K] {
  const value = parsed[key];
  if (value === undefined) return {} as RuntimeCacheFileData[K];
  if (!isRuntimeCacheRecord(value)) {
    throw new Error(`Runtime cache bucket "${key}" must be an object map.`);
  }

  for (const entry of Object.values(value)) {
    if (valueKind === 'record') {
      if (!isRuntimeCacheRecord(entry)) {
        throw new Error(`Runtime cache bucket "${key}" contains an invalid record.`);
      }
      continue;
    }
    if (!Array.isArray(entry) || entry.some((item) => !isRuntimeCacheRecord(item))) {
      throw new Error(`Runtime cache bucket "${key}" must contain arrays of records.`);
    }
  }

  return value as RuntimeCacheFileData[K];
}

function emptyRuntimeData(): RuntimeCacheFileData {
  return {
    preferences: {},
    subscriptions: {},
    queue: {},
    tasks: {},
    classSessions: {},
    sleepSchedules: {},
    sleepOverrides: {},
    sessions: {},
    deliveryLedger: {},
  };
}

export class InMemoryNotificationStore implements NotificationStore {
  private data: RuntimeCacheFileData = emptyRuntimeData();
  private readonly persistPath?: string;
  private deliveryLedger: InMemoryNotificationDeliveryLedgerStore = this.createDeliveryLedger({});

  constructor(persistPath?: string) {
    this.persistPath = persistPath;
    if (persistPath) {
      this.loadFromDisk();
    }
  }

  private persistenceError: Error | null = null;

  private assertPersistenceHealthy() {
    if (this.persistenceError) {
      throw new Error(
        `Notification runtime cache is unhealthy; background dispatch is paused: ${this.persistenceError.message}`,
        { cause: this.persistenceError }
      );
    }
  }

  private loadFromDisk() {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<RuntimeCacheFileData>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Runtime cache root must be a JSON object.');
      }
      this.data = {
        preferences: readRuntimeCacheBucket(parsed, 'preferences', 'record'),
        subscriptions: readRuntimeCacheBucket(parsed, 'subscriptions', 'array-of-records'),
        queue: readRuntimeCacheBucket(parsed, 'queue', 'array-of-records'),
        tasks: readRuntimeCacheBucket(parsed, 'tasks', 'array-of-records'),
        classSessions: readRuntimeCacheBucket(parsed, 'classSessions', 'array-of-records'),
        sleepSchedules: readRuntimeCacheBucket(parsed, 'sleepSchedules', 'array-of-records'),
        sleepOverrides: readRuntimeCacheBucket(parsed, 'sleepOverrides', 'array-of-records'),
        sessions: readRuntimeCacheBucket(parsed, 'sessions', 'array-of-records'),
        deliveryLedger: readRuntimeCacheBucket(parsed, 'deliveryLedger', 'record'),
      };
      // Validates every ledger record: a malformed ledger refuses to start.
      this.deliveryLedger = this.createDeliveryLedger(this.data.deliveryLedger);
    } catch (err) {
      throw new Error(
        `Failed to load notification runtime cache at "${this.persistPath}". Refusing to start with empty notification state.`,
        { cause: err }
      );
    }
  }

  private saveToDisk() {
    if (!this.persistPath) return;
    const dir = path.dirname(this.persistPath);
    const tempPath = `${this.persistPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tempPath, JSON.stringify(this.data), { mode: 0o600, flag: 'wx' });
      // Read-write: Windows refuses fsync (FlushFileBuffers) on a read-only
      // handle with EPERM, which paused dispatch on every Windows dev machine.
      const fileDescriptor = fs.openSync(tempPath, 'r+');
      try {
        fs.fsyncSync(fileDescriptor);
      } finally {
        fs.closeSync(fileDescriptor);
      }
      fs.renameSync(tempPath, this.persistPath);
      this.persistenceError = null;
    } catch (err) {
      this.persistenceError = err instanceof Error ? err : new Error(String(err));
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // Preserve the original persistence failure.
      }
      throw new Error(
        `Failed to persist notification runtime cache at "${this.persistPath}". Background dispatch will pause until persistence recovers.`,
        { cause: this.persistenceError }
      );
    }
  }

  /**
   * The per-device ledger shares the runtime cache with the queue: a ledger
   * change is reported only after the whole cache was saved, and a failed save
   * restores the previous ledger snapshot. Lease checks read the same
   * in-process queue records the claims write, so a claim and the ledger
   * operations it fences share one atomic domain. Single process only.
   */
  private createDeliveryLedger(initial: InMemoryDeliveryLedgerSnapshot) {
    return new InMemoryNotificationDeliveryLedgerStore(
      {
        getJob: (ownerId, jobId) =>
          (this.data.queue[ownerId] ?? []).find((item) => item.id === jobId) as unknown as
            | Record<string, unknown>
            | undefined,
        persist: (snapshot) => {
          const previous = this.data.deliveryLedger;
          this.data.deliveryLedger = snapshot;
          try {
            this.saveToDisk();
          } catch (error) {
            this.data.deliveryLedger = previous;
            throw error;
          }
        },
      },
      initial
    );
  }

  getDeliveryLedger(): NotificationDeliveryLedgerPort {
    return this.deliveryLedger;
  }

  // Allow tests to seed tasks cleanly
  seedTask(ownerId: string, task: SchedulableNotificationTask) {
    const list = this.data.tasks[ownerId] ?? [];
    const idx = list.findIndex((t) => t.id === task.id);
    if (idx >= 0) list[idx] = { ...task, ownerId };
    else list.push({ ...task, ownerId });
    this.data.tasks[ownerId] = list;
    this.saveToDisk();
  }

  async getPreferences(authUser: AuthenticatedFirebaseUser): Promise<NotificationPreferencesRecord> {
    return (
      this.data.preferences[authUser.uid] ?? createDefaultNotificationPreferences(authUser.uid)
    );
  }

  async savePreferences(
    authUser: AuthenticatedFirebaseUser,
    prefs: NotificationPreferencesRecord
  ): Promise<NotificationPreferencesRecord> {
    const next: NotificationPreferencesRecord = {
      ...prefs,
      ownerId: authUser.uid,
      updatedAtIso: new Date().toISOString(),
    };
    this.data.preferences[authUser.uid] = next;
    this.saveToDisk();
    return next;
  }

  async listSubscriptions(authUser: AuthenticatedFirebaseUser): Promise<PushSubscriptionRecord[]> {
    return [...(this.data.subscriptions[authUser.uid] ?? [])];
  }

  async upsertSubscription(
    authUser: AuthenticatedFirebaseUser,
    input: {
      endpoint: string;
      keys: { p256dh: string; auth: string };
      deviceLabel: string;
      userAgent: string;
    }
  ): Promise<PushSubscriptionRecord> {
    const now = new Date().toISOString();
    const id = makeSubscriptionId(input.endpoint);
    const list = this.data.subscriptions[authUser.uid] ?? [];
    const existingIdx = list.findIndex((s) => s.id === id || s.endpoint === input.endpoint);
    const record: PushSubscriptionRecord = {
      id,
      ownerId: authUser.uid,
      endpoint: input.endpoint,
      keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
      deviceLabel: input.deviceLabel,
      userAgent: input.userAgent,
      active: true,
      createdAtIso: existingIdx >= 0 ? list[existingIdx].createdAtIso : now,
      updatedAtIso: now,
    };
    if (existingIdx >= 0) list[existingIdx] = record;
    else list.push(record);
    this.data.subscriptions[authUser.uid] = list;
    this.saveToDisk();
    return record;
  }

  async deleteSubscription(
    authUser: AuthenticatedFirebaseUser,
    subscriptionId: string
  ): Promise<boolean> {
    const list = this.data.subscriptions[authUser.uid] ?? [];
    const next = list.filter((s) => s.id !== subscriptionId);
    const removed = next.length !== list.length;
    this.data.subscriptions[authUser.uid] = next;
    this.saveToDisk();
    return removed;
  }

  async listQueue(authUser: AuthenticatedFirebaseUser): Promise<NotificationQueueRecord[]> {
    return [...(this.data.queue[authUser.uid] ?? [])].sort((a, b) =>
      b.triggerAtIso.localeCompare(a.triggerAtIso)
    );
  }

  async syncQueueForUser(
    authUser: AuthenticatedFirebaseUser,
    expectedItems: Array<Omit<NotificationQueueRecord, 'id' | 'createdAtIso' | 'updatedAtIso'>>,
    activeClassSessions: EffectiveClassSession[],
    tasksSnapshot: SchedulableNotificationTask[],
    sleepContext?: {
      sleepSchedules?: SleepScheduleDay[];
      sleepOverrides?: SleepOverride[];
    }
  ): Promise<{ scheduledCount: number; cancelledCount: number }> {
    const now = new Date().toISOString();
    this.data.classSessions[authUser.uid] = activeClassSessions;
    if (sleepContext?.sleepSchedules) {
      this.data.sleepSchedules[authUser.uid] = sleepContext.sleepSchedules;
    }
    if (sleepContext?.sleepOverrides) {
      this.data.sleepOverrides[authUser.uid] = sleepContext.sleepOverrides;
    }
    this.data.tasks[authUser.uid] = tasksSnapshot.map((t) => ({ ...t, ownerId: authUser.uid }));

    const list = this.data.queue[authUser.uid] ?? [];
    const expectedKeys = new Set(expectedItems.map((e) => e.idempotencyKey));
    let cancelledCount = 0;

    for (const item of list) {
      if (
        (item.status === 'scheduled' || item.status === 'snoozed') &&
        item.type !== 'rescheduled_reminder' &&
        !expectedKeys.has(item.idempotencyKey)
      ) {
        // Keep active snoozed items only if task is still pending & revision matches
        const task = tasksSnapshot.find((t) => t.id === item.taskId);
        const taskInvalid =
          !task ||
          task.isDone ||
          task.status === 'done' ||
          task.status === 'cancelled' ||
          task.alarmEnabled === false ||
          (task.scheduleRevision || 1) !== item.scheduleRevision;

        if (item.status === 'snoozed' && !taskInvalid) {
          continue;
        }

        item.status = 'cancelled';
        item.lastError = 'Schedule updated or task completed.';
        item.updatedAtIso = now;
        cancelledCount += 1;
      }
    }

    let scheduledCount = 0;
    for (const exp of expectedItems) {
      const existing = list.find((q) => q.idempotencyKey === exp.idempotencyKey);
      if (existing) {
        if (existing.status === 'scheduled') {
          existing.triggerAtIso = exp.triggerAtIso;
          existing.title = exp.title;
          existing.body = exp.body;
          existing.updatedAtIso = now;
        }
        continue;
      }
      const id = makeQueueDocId(exp.idempotencyKey);
      list.push(withDispatchCycle({
        ...exp,
        id,
        createdAtIso: now,
        updatedAtIso: now,
      }, nextDispatchCycle(undefined, exp, 'sync')));
      scheduledCount += 1;
    }

    this.data.queue[authUser.uid] = list;
    this.saveToDisk();
    return { scheduledCount, cancelledCount };
  }

  async getNotificationById(
    authUser: AuthenticatedFirebaseUser,
    notificationId: string
  ): Promise<NotificationQueueRecord | null> {
    const list = this.data.queue[authUser.uid] ?? [];
    return list.find((q) => q.id === notificationId) ?? null;
  }

  async createOrUpdateQueueItem(
    authUser: AuthenticatedFirebaseUser,
    item: Omit<NotificationQueueRecord, 'createdAtIso' | 'updatedAtIso'>
  ): Promise<NotificationQueueRecord> {
    const now = new Date().toISOString();
    const list = this.data.queue[authUser.uid] ?? [];
    const idx = list.findIndex(
      (q) => q.id === item.id || q.idempotencyKey === item.idempotencyKey
    );
    const existing = idx >= 0 ? list[idx] : undefined;
    // The store owns the cycle: a caller spreading an older record must not
    // carry its generation or cycle id into what may be a new delivery cycle.
    const full = withDispatchCycle(
      {
        ...item,
        ownerId: authUser.uid,
        createdAtIso: existing ? existing.createdAtIso : now,
        updatedAtIso: now,
      },
      nextDispatchCycle(existing, item, 'upsert'),
      existing
    );
    if (idx >= 0) list[idx] = full;
    else list.push(full);
    this.data.queue[authUser.uid] = list;
    this.saveToDisk();
    return full;
  }

  /**
   * Mirror a queue record whose dispatch cycle was already committed by the
   * shared (Firestore) store. Unlike createOrUpdateQueueItem, this never
   * derives a cycle from the local copy: it stores exactly `cycle`.
   */
  async mirrorQueueItem(
    authUser: AuthenticatedFirebaseUser,
    item: Omit<NotificationQueueRecord, 'createdAtIso' | 'updatedAtIso'>,
    cycle: CycleFields
  ): Promise<NotificationQueueRecord> {
    const now = new Date().toISOString();
    const list = this.data.queue[authUser.uid] ?? [];
    const idx = list.findIndex((q) => q.id === item.id || q.idempotencyKey === item.idempotencyKey);
    const existing = idx >= 0 ? list[idx] : undefined;
    const mirrored = withDispatchCycle(
      {
        ...item,
        ownerId: authUser.uid,
        createdAtIso: existing ? existing.createdAtIso : now,
        updatedAtIso: now,
      },
      cycle,
      existing
    );
    if (idx >= 0) list[idx] = mirrored;
    else list.push(mirrored);
    this.data.queue[authUser.uid] = list;
    this.saveToDisk();
    return mirrored;
  }

  /** A copy of the record createOrUpdateQueueItem(item) would replace, if any. */
  async findQueueItem(
    authUser: AuthenticatedFirebaseUser,
    item: Pick<NotificationQueueRecord, 'id' | 'idempotencyKey'>
  ): Promise<NotificationQueueRecord | undefined> {
    const list = this.data.queue[authUser.uid] ?? [];
    const found = list.find((q) => q.id === item.id || q.idempotencyKey === item.idempotencyKey);
    return found ? { ...found } : undefined;
  }

  /**
   * Undo a local createOrUpdateQueueItem whose shared write failed: put back
   * `previous` (from findQueueItem), or remove the record if there was none.
   */
  async restoreQueueItem(
    authUser: AuthenticatedFirebaseUser,
    item: Pick<NotificationQueueRecord, 'id' | 'idempotencyKey'>,
    previous: NotificationQueueRecord | undefined
  ): Promise<void> {
    const list = this.data.queue[authUser.uid] ?? [];
    const idx = list.findIndex((q) => q.id === item.id || q.idempotencyKey === item.idempotencyKey);
    if (idx >= 0) {
      if (previous) list[idx] = previous;
      else list.splice(idx, 1);
    } else if (previous) {
      list.push(previous);
    }
    this.data.queue[authUser.uid] = list;
    this.saveToDisk();
  }

  async cancelTaskNotifications(
    authUser: AuthenticatedFirebaseUser,
    taskId: string,
    reason: string
  ): Promise<number> {
    const now = new Date().toISOString();
    const list = this.data.queue[authUser.uid] ?? [];
    let count = 0;
    for (const q of list) {
      if (q.taskId === taskId && (q.status === 'scheduled' || q.status === 'snoozed')) {
        q.status = 'cancelled';
        q.lastError = reason;
        q.updatedAtIso = now;
        count += 1;
      }
    }
    this.saveToDisk();
    return count;
  }

  async getTask(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<SchedulableNotificationTask | null> {
    const list = this.data.tasks[authUser.uid] ?? [];
    return list.find((t) => t.id === taskId) ?? null;
  }

  async listTasks(authUser: AuthenticatedFirebaseUser): Promise<SchedulableNotificationTask[]> {
    return [...(this.data.tasks[authUser.uid] ?? [])];
  }

  async updateTaskFields(
    authUser: AuthenticatedFirebaseUser,
    taskId: string,
    patch: Partial<{
      status: 'pending' | 'in_progress' | 'done' | 'cancelled';
      actualStartTime: string;
      dayDate: string;
      monthKey: string;
      scheduledTime: string;
      timeBlock: string;
      estimatedMinutes: number;
      scheduleRevision: number;
    }>
  ): Promise<void> {
    const list = this.data.tasks[authUser.uid] ?? [];
    const idx = list.findIndex((t) => t.id === taskId);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...patch };
      this.data.tasks[authUser.uid] = list;
      this.saveToDisk();
    }
  }

  async getActiveSessionForTask(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<TaskSessionRecord | null> {
    const list = this.data.sessions[authUser.uid] ?? [];
    return list.find((s) => s.taskId === taskId && s.status === 'active') ?? null;
  }

  async createTaskSession(
    authUser: AuthenticatedFirebaseUser,
    session: Omit<TaskSessionRecord, 'id'>
  ): Promise<TaskSessionRecord> {
    const list = this.data.sessions[authUser.uid] ?? [];
    const existing = list.find((s) => s.taskId === session.taskId && s.status === 'active');
    if (existing) return existing;
    const created: TaskSessionRecord = {
      ...session,
      id: `ses_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      ownerId: authUser.uid,
    };
    list.push(created);
    this.data.sessions[authUser.uid] = list;
    this.saveToDisk();
    return created;
  }

  getSuppressionContext(ownerId: string) {
    return {
      classSessions: [...(this.data.classSessions[ownerId] ?? [])],
      sleepSchedules: [...(this.data.sleepSchedules[ownerId] ?? [])],
      sleepOverrides: [...(this.data.sleepOverrides[ownerId] ?? [])],
    };
  }

  async claimBackgroundJob(
    job: NotificationQueueRecord,
    workerId: string,
    now: Date,
    leaseMs: number
  ): Promise<NotificationQueueRecord | null> {
    this.assertPersistenceHealthy();
    const list = this.data.queue[job.ownerId] ?? [];
    const idx = list.findIndex((item) => item.id === job.id);
    if (idx < 0) return null;
    const current = list[idx] as NotificationQueueRecord & {
      dispatchLeaseOwner?: string;
      dispatchLeaseExpiresAtIso?: string;
    };
    if (current.status !== 'scheduled' && current.status !== 'snoozed') return null;
    if (
      current.idempotencyKey !== job.idempotencyKey ||
      current.scheduleRevision !== job.scheduleRevision ||
      current.triggerAtIso !== job.triggerAtIso ||
      !isSameDispatchCycle(current as unknown as Record<string, unknown>, job)
    ) return null;
    const triggerAt = Date.parse(current.triggerAtIso);
    if (!Number.isFinite(triggerAt) || triggerAt > now.getTime()) return null;
    const leaseExpiry = Date.parse(current.dispatchLeaseExpiresAtIso ?? '');
    if (Number.isFinite(leaseExpiry) && leaseExpiry > now.getTime()) return null;

    const token = crypto.randomUUID();
    const expiresAtIso = new Date(now.getTime() + leaseMs).toISOString();
    // The ledger claim stamps only a cycle that no other kind of dispatcher
    // ever claimed (isLedgerEligibleCycle). An ineligible job is still leased,
    // so exactly one worker finalizes it, but it carries no marker: no ledger
    // operation will accept it, so it is never sent.
    const cycleId = readDispatchCycleId(current.dispatchCycleId);
    const ledgerEligible =
      Boolean(cycleId) && isLedgerEligibleCycle(current as unknown as Record<string, unknown>);
    const claimed = {
      ...current,
      dispatchLeaseOwner: workerId,
      dispatchLeaseToken: token,
      dispatchLeaseExpiresAtIso: expiresAtIso,
      ...(ledgerEligible ? { [LEDGER_DISPATCH_FIELD]: cycleId } : {}),
    } as NotificationQueueRecord;
    list[idx] = claimed;
    this.data.queue[job.ownerId] = list;
    this.saveToDisk();
    return { ...claimed };
  }

  async renewBackgroundJobLease(
    job: NotificationQueueRecord,
    workerId: string,
    now: Date,
    leaseMs: number
  ): Promise<boolean> {
    if (!job.dispatchLeaseToken) return false;
    const list = this.data.queue[job.ownerId] ?? [];
    const idx = list.findIndex((item) => item.id === job.id);
    if (idx < 0) return false;
    const current = list[idx] as NotificationQueueRecord & {
      dispatchLeaseToken?: string;
      dispatchLeaseOwner?: string;
      dispatchLeaseExpiresAtIso?: string;
    };
    if (
      current.dispatchLeaseToken !== job.dispatchLeaseToken ||
      current.dispatchLeaseOwner !== workerId ||
      (current.status !== 'scheduled' && current.status !== 'snoozed') ||
      // A worker from an earlier cycle, revision or recreated document must
      // never extend a lease on the current one.
      !isSameDispatchCycle(current as unknown as Record<string, unknown>, job)
    ) return false;
    const currentExpiry = Date.parse(current.dispatchLeaseExpiresAtIso ?? '');
    if (!Number.isFinite(currentExpiry) || currentExpiry <= now.getTime()) return false;

    list[idx] = {
      ...current,
      dispatchLeaseExpiresAtIso: new Date(now.getTime() + leaseMs).toISOString(),
    } as NotificationQueueRecord;
    this.data.queue[job.ownerId] = list;
    this.saveToDisk();
    return true;
  }

  listDueDispatchSnapshot() {
    this.assertPersistenceHealthy();
    const jobs: NotificationQueueRecord[] = [];
    const subscriptionsByOwner = new Map<string, PushSubscriptionRecord[]>();
    const preferencesByOwner = new Map<string, NotificationPreferencesRecord>();
    const tasksByOwnerAndId = new Map<string, SchedulableNotificationTask>();
    const classSessionsByOwner = new Map<string, EffectiveClassSession[]>();
    const sleepSchedulesByOwner = new Map<string, SleepScheduleDay[]>();
    const sleepOverridesByOwner = new Map<string, SleepOverride[]>();

    for (const [ownerId, ownerJobs] of Object.entries(this.data.queue)) {
      for (const j of ownerJobs) {
        if (j.status === 'scheduled' || j.status === 'snoozed') jobs.push(j);
      }
      preferencesByOwner.set(
        ownerId,
        this.data.preferences[ownerId] ?? createDefaultNotificationPreferences(ownerId)
      );
      subscriptionsByOwner.set(ownerId, [...(this.data.subscriptions[ownerId] ?? [])]);
      classSessionsByOwner.set(ownerId, [...(this.data.classSessions[ownerId] ?? [])]);
      sleepSchedulesByOwner.set(ownerId, [...(this.data.sleepSchedules[ownerId] ?? [])]);
      sleepOverridesByOwner.set(ownerId, [...(this.data.sleepOverrides[ownerId] ?? [])]);
      for (const t of this.data.tasks[ownerId] ?? []) {
        tasksByOwnerAndId.set(`${ownerId}::${t.id}`, t);
      }
    }

    return {
      jobs,
      subscriptionsByOwner,
      preferencesByOwner,
      tasksByOwnerAndId,
      classSessionsByOwner,
      sleepSchedulesByOwner,
      sleepOverridesByOwner,
    };
  }

  async applyBackgroundJobUpdate(
    job: NotificationQueueRecord,
    patch: Partial<NotificationQueueRecord>,
    now = new Date()
  ): Promise<void> {
    const list = this.data.queue[job.ownerId] ?? [];
    const idx = list.findIndex((q) => q.id === job.id);
    if (idx >= 0) {
      const current = list[idx] as NotificationQueueRecord & {
        dispatchLeaseToken?: string;
        dispatchLeaseOwner?: string;
        dispatchLeaseExpiresAtIso?: string;
      };
      // Every dispatch update (a worker's, or a Firestore-confirmed mirror
      // update) applies only to the same cycle of the same logical job.
      if (!isSameDispatchCycle(current as unknown as Record<string, unknown>, job)) return;
      if (job.dispatchLeaseToken) {
        const leaseExpiry = Date.parse(current.dispatchLeaseExpiresAtIso ?? '');
        if (
          current.dispatchLeaseToken !== job.dispatchLeaseToken ||
          (current.status !== 'scheduled' && current.status !== 'snoozed') ||
          !Number.isFinite(leaseExpiry) ||
          leaseExpiry <= now.getTime()
        ) return;
      }
      // Dispatch updates (sent, failed, retry) stay in the current delivery
      // cycle: only create/rewrite paths may change the generation or cycle id.
      const {
        dispatchGeneration: _ignoredGeneration,
        dispatchCycleId: _ignoredCycleId,
        ledgerDispatchCycleId: _ignoredMarker,
        ...cyclePatch
      } = patch;
      const updated = {
        ...current,
        ...cyclePatch,
        updatedAtIso: new Date().toISOString(),
      } as NotificationQueueRecord & {
        dispatchLeaseToken?: string;
        dispatchLeaseOwner?: string;
        dispatchLeaseExpiresAtIso?: string;
      };
      delete updated.dispatchLeaseToken;
      delete updated.dispatchLeaseOwner;
      delete updated.dispatchLeaseExpiresAtIso;
      list[idx] = updated;
      this.data.queue[job.ownerId] = list;
      this.saveToDisk();
    }
  }

  async deactivateBackgroundSubscription(sub: PushSubscriptionRecord): Promise<void> {
    const list = this.data.subscriptions[sub.ownerId] ?? [];
    const idx = list.findIndex((s) => s.id === sub.id);
    if (idx < 0) return;

    const current = list[idx];
    // An expired response belongs to the exact subscription snapshot that was sent.
    // Do not let it deactivate a newer registration for the same endpoint.
    if (
      current.active === false ||
      current.endpoint !== sub.endpoint ||
      current.keys?.p256dh !== sub.keys?.p256dh ||
      current.keys?.auth !== sub.keys?.auth ||
      current.updatedAtIso !== sub.updatedAtIso
    ) {
      return;
    }

    list[idx] = {
      ...current,
      active: false,
      updatedAtIso: new Date().toISOString(),
    };
    this.data.subscriptions[sub.ownerId] = list;
    this.saveToDisk();
  }
}

// Firestore REST Value Encoding helpers
type FirestoreVal =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { timestampValue: string }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreVal[] } }
  | { mapValue: { fields?: Record<string, FirestoreVal> } };

function encodeVal(val: unknown): FirestoreVal {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) return { arrayValue: { values: val.map((v) => encodeVal(v)) } };
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreVal> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = encodeVal(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function encodeFields(obj: Record<string, unknown>): Record<string, FirestoreVal> {
  const fields: Record<string, FirestoreVal> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = encodeVal(v);
  }
  return fields;
}

function decodeVal(val: FirestoreVal | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('stringValue' in val) return val.stringValue;
  if ('arrayValue' in val) return (val.arrayValue.values ?? []).map(decodeVal);
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = decodeVal(v);
    }
    return out;
  }
  return undefined;
}

function decodeDoc(doc: { name: string; fields?: Record<string, FirestoreVal> }) {
  const id = doc.name.split('/').pop() || '';
  const out: Record<string, unknown> & { id: string } = { id };
  for (const [k, v] of Object.entries(doc.fields ?? {})) {
    out[k] = decodeVal(v);
  }
  return out;
}

const DEFAULT_RUNTIME_CACHE_PATH =
  process.env.PACEFLOW_NOTIFICATION_RUNTIME_CACHE_PATH?.trim() ||
  path.join(os.tmpdir(), 'paceflow-notification-runtime-v1.json');

/**
 * Dual Firestore store (Admin SDK when configured, else Firestore REST API with user's Bearer token)
 * paired with a durable local runtime mirror so server-side interval push delivery works cleanly even on
 * Google-hosted Starter Tier projects without Service Account IAM.
 */
export interface FirestoreNotificationStoreOptions {
  adminDb?: Firestore;
  projectId?: string;
  databaseId?: string;
}

export class FirestoreNotificationStore implements NotificationStore {
  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly baseDocPath: string;
  private readonly baseRestUrl: string;
  private readonly useAdminSdk: boolean;
  private adminDb: Firestore | null = null;
  private readonly runtimeMirror: InMemoryNotificationStore;
  private firestoreDeliveryLedger: FirestoreNotificationDeliveryLedgerStore | null = null;

  constructor(
    cachePath = DEFAULT_RUNTIME_CACHE_PATH,
    options: FirestoreNotificationStoreOptions = {}
  ) {
    const cfg = getFirebaseAppletConfig();
    this.projectId = options.projectId ?? cfg.projectId;
    this.databaseId = options.databaseId ?? cfg.firestoreDatabaseId;
    this.baseDocPath = `projects/${this.projectId}/databases/${this.databaseId}/documents`;
    this.baseRestUrl = `https://firestore.googleapis.com/v1/${this.baseDocPath}`;
    this.useAdminSdk = Boolean(options.adminDb) || isFirebaseAdminFirestoreEnabled();
    if (options.adminDb) {
      this.adminDb = options.adminDb;
    } else if (this.useAdminSdk) {
      this.adminDb = getFirestore(getFirebaseAdminApp(), this.databaseId);
    }
    this.runtimeMirror = new InMemoryNotificationStore(cachePath);
  }

  /**
   * The ledger that fences this store's background dispatch: Firestore Admin
   * transactions when the Admin SDK is configured. Without it (REST mode),
   * claims, leases and terminal updates already run only on the process-local
   * runtime mirror, so the ledger is the mirror's too: one atomic domain that
   * holds only within a single process (the production dispatch gate refuses
   * anything else).
   */
  getDeliveryLedger(): NotificationDeliveryLedgerPort {
    if (!this.adminDb) return this.runtimeMirror.getDeliveryLedger();
    this.firestoreDeliveryLedger ??= new FirestoreNotificationDeliveryLedgerStore(this.adminDb);
    return this.firestoreDeliveryLedger;
  }

  private async restGetDoc(authUser: AuthenticatedFirebaseUser, relPath: string) {
    if (!authUser.idToken) return null;
    const res = await fetch(`${this.baseRestUrl}/${relPath}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${authUser.idToken}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Firestore read failed (${res.status})`);
    const json = (await res.json()) as { name: string; fields?: Record<string, FirestoreVal> };
    return decodeDoc(json);
  }

  private async restQuerySubcollection(
    authUser: AuthenticatedFirebaseUser,
    collectionId: string,
    limit = 200
  ) {
    const res = await fetch(`${this.baseRestUrl}/users/${authUser.uid}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authUser.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'ownerId' },
              op: 'EQUAL',
              value: { stringValue: authUser.uid },
            },
          },
          limit,
        },
      }),
    });
    if (!res.ok) throw new Error(`Firestore query failed (${res.status})`);
    const rows = (await res.json()) as Array<{
      document?: { name: string; fields?: Record<string, FirestoreVal> };
    }>;
    return rows.filter((r) => Boolean(r.document)).map((r) => decodeDoc(r.document!));
  }

  private async restUpsertDoc(
    authUser: AuthenticatedFirebaseUser,
    relPath: string,
    fieldsObj: Record<string, unknown>,
    isCreate: boolean,
    withCreatedAt: boolean
  ) {
    if (!authUser.idToken) return;
    const write: Record<string, unknown> = {
      update: {
        name: `${this.baseDocPath}/${relPath}`,
        fields: encodeFields(fieldsObj),
      },
      updateTransforms: [
        ...(withCreatedAt && isCreate
          ? [{ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' }]
          : []),
        { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
      ],
    };
    if (isCreate) {
      write.currentDocument = { exists: false };
    } else {
      write.currentDocument = { exists: true };
      write.updateMask = {
        fieldPaths: Object.keys(fieldsObj).filter((k) => fieldsObj[k] !== undefined),
      };
    }

    const res = await fetch(`${this.baseRestUrl}:commit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authUser.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ writes: [write] }),
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Firestore write failed (${res.status}): ${txt.slice(0, 180)}`);
    }
  }

  private async restDeleteDoc(authUser: AuthenticatedFirebaseUser, relPath: string) {
    const res = await fetch(`${this.baseRestUrl}/${relPath}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authUser.idToken}` },
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Firestore delete failed (${res.status})`);
    }
  }

  async getPreferences(authUser: AuthenticatedFirebaseUser): Promise<NotificationPreferencesRecord> {
    if (this.adminDb) {
      const snapshot = await this.adminDb
        .doc(`users/${authUser.uid}/notificationPreferences/default`)
        .get();
      if (!snapshot.exists) return createDefaultNotificationPreferences(authUser.uid);
      const preferences: NotificationPreferencesRecord = {
        ...createDefaultNotificationPreferences(authUser.uid),
        ...(snapshot.data() as Partial<NotificationPreferencesRecord>),
        ownerId: authUser.uid,
      };
      await this.runtimeMirror.savePreferences(authUser, preferences);
      return preferences;
    }

    try {
      const data = await this.restGetDoc(
        authUser,
        `users/${authUser.uid}/notificationPreferences/default`
      );
      if (data) {
        const preferences: NotificationPreferencesRecord = {
          ...createDefaultNotificationPreferences(authUser.uid),
          ...(data as Partial<NotificationPreferencesRecord>),
          ownerId: authUser.uid,
        };
        await this.runtimeMirror.savePreferences(authUser, preferences);
        return preferences;
      }
    } catch {
      // The Firestore REST fallback retains its single-instance local fallback.
    }
    return this.runtimeMirror.getPreferences(authUser);
  }

  async savePreferences(
    authUser: AuthenticatedFirebaseUser,
    prefs: NotificationPreferencesRecord
  ): Promise<NotificationPreferencesRecord> {
    const saved = await this.runtimeMirror.savePreferences(authUser, prefs);
    const payload = {
      ownerId: authUser.uid,
      enabled: Boolean(saved.enabled),
      timezone: saved.timezone,
      leadMinutes: saved.leadMinutes,
      quietHoursEnabled: Boolean(saved.quietHoursEnabled),
      quietHoursStart: saved.quietHoursStart,
      quietHoursEnd: saved.quietHoursEnd,
      weekendNotificationsEnabled: Boolean(saved.weekendNotificationsEnabled),
      retryEnabled: saved.retryEnabled !== false,
      retryIntervalSeconds: saved.retryIntervalSeconds ?? 60,
      maxRetryAttempts: saved.maxRetryAttempts ?? 3,
      enabledTypes: saved.enabledTypes,
    };
    try {
      if (this.adminDb) {
        await this.adminDb.doc(`users/${authUser.uid}/notificationPreferences/default`).set(
          {
            ...payload,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      } else {
        const existing = await this.restGetDoc(
          authUser,
          `users/${authUser.uid}/notificationPreferences/default`
        );
        await this.restUpsertDoc(
          authUser,
          `users/${authUser.uid}/notificationPreferences/default`,
          payload,
          !existing,
          false
        );
      }
    } catch (err) {
      if (this.adminDb) throw err;
      console.warn('[Notifications] Firestore preferences sync skipped:', String(err));
    }
    return saved;
  }

  async listSubscriptions(authUser: AuthenticatedFirebaseUser): Promise<PushSubscriptionRecord[]> {
    if (this.adminDb) {
      const snapshot = await this.adminDb
        .collection(`users/${authUser.uid}/pushSubscriptions`)
        .get();
      return snapshot.docs
        .map((doc) => {
          const data = doc.data();
          return {
            ...data,
            id: doc.id,
            createdAtIso: firestoreTimestampToIso(data.createdAtIso ?? data.createdAt),
            updatedAtIso: firestoreTimestampToIso(data.updatedAtIso ?? data.updatedAt),
          } as PushSubscriptionRecord;
        })
        .filter((subscription) =>
          subscription.active !== false &&
          Boolean(subscription.endpoint && subscription.keys?.p256dh && subscription.keys?.auth)
        );
    }

    try {
      const docs = await this.restQuerySubcollection(authUser, 'pushSubscriptions', 50);
      const cachedSubscriptions = await this.runtimeMirror.listSubscriptions(authUser);
      const locallyDeactivatedIds = new Set(
        cachedSubscriptions.filter((subscription) => !subscription.active).map((subscription) => subscription.id)
      );

      for (const data of docs) {
        const subscription = data as unknown as PushSubscriptionRecord;
        if (!subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
          continue;
        }

        // Firestore REST fallback cannot persist background deactivation without a
        // user ID token. Keep remote-active records from reactivating a subscription
        // already marked expired in the durable local runtime cache.
        if (subscription.active === false) {
          const cachedSnapshot = cachedSubscriptions.find(
            (cached) =>
              cached.id === subscription.id &&
              cached.endpoint === subscription.endpoint &&
              cached.keys?.p256dh === subscription.keys.p256dh &&
              cached.keys?.auth === subscription.keys.auth
          );
          if (cachedSnapshot) {
            // Apply the authoritative inactive state only to the exact local
            // snapshot observed before this REST sync began. The mirror method
            // rechecks its updatedAt value to fence concurrent local re-registration.
            await this.runtimeMirror.deactivateBackgroundSubscription(cachedSnapshot);
          }
          continue;
        }
        if (locallyDeactivatedIds.has(subscription.id)) continue;

        await this.runtimeMirror.upsertSubscription(authUser, {
          endpoint: subscription.endpoint,
          keys: subscription.keys,
          deviceLabel: subscription.deviceLabel || 'Device',
          userAgent: subscription.userAgent || '',
        });
      }
    } catch {
      // The Firestore REST fallback retains its single-instance local fallback.
    }
    return this.runtimeMirror.listSubscriptions(authUser);
  }

  async upsertSubscription(
    authUser: AuthenticatedFirebaseUser,
    input: {
      endpoint: string;
      keys: { p256dh: string; auth: string };
      deviceLabel: string;
      userAgent: string;
    }
  ): Promise<PushSubscriptionRecord> {
    const rec = await this.runtimeMirror.upsertSubscription(authUser, input);
    const id = sanitizeFirestoreId(rec.id);
    const payload = {
      ownerId: authUser.uid,
      endpoint: rec.endpoint,
      keys: rec.keys,
      deviceLabel: rec.deviceLabel,
      userAgent: rec.userAgent,
      active: true,
    };
    try {
      if (this.adminDb) {
        await this.adminDb.doc(`users/${authUser.uid}/pushSubscriptions/${id}`).set(
          {
            ...payload,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      } else {
        const existing = await this.restGetDoc(
          authUser,
          `users/${authUser.uid}/pushSubscriptions/${id}`
        );
        await this.restUpsertDoc(
          authUser,
          `users/${authUser.uid}/pushSubscriptions/${id}`,
          payload,
          !existing,
          true
        );
      }
    } catch (err) {
      if (this.adminDb) throw err;
      console.warn('[Notifications] Firestore subscription sync skipped:', String(err));
    }
    return rec;
  }

  async deleteSubscription(
    authUser: AuthenticatedFirebaseUser,
    subscriptionId: string
  ): Promise<boolean> {
    const safeId = sanitizeFirestoreId(subscriptionId);
    const removed = await this.runtimeMirror.deleteSubscription(authUser, safeId);
    try {
      if (this.adminDb) {
        await this.adminDb.doc(`users/${authUser.uid}/pushSubscriptions/${safeId}`).delete();
      } else {
        await this.restDeleteDoc(authUser, `users/${authUser.uid}/pushSubscriptions/${safeId}`);
      }
    } catch (err) {
      if (this.adminDb) throw err;
      // Non-fatal in the Firestore REST fallback.
    }
    return removed;
  }

  async listQueue(authUser: AuthenticatedFirebaseUser): Promise<NotificationQueueRecord[]> {
    if (this.adminDb) {
      const snapshot = await this.adminDb
        .collection(`users/${authUser.uid}/notificationQueue`)
        .get();
      return snapshot.docs
        .map((doc) => {
          const data = doc.data();
          return {
            ...data,
            id: doc.id,
            createdAtIso: firestoreTimestampToIso(data.createdAtIso ?? data.createdAt),
            updatedAtIso: firestoreTimestampToIso(data.updatedAtIso ?? data.updatedAt),
          } as unknown as NotificationQueueRecord;
        })
        .sort((a, b) => b.triggerAtIso.localeCompare(a.triggerAtIso));
    }
    return this.runtimeMirror.listQueue(authUser);
  }

  async syncQueueForUser(
    authUser: AuthenticatedFirebaseUser,
    expectedItems: Array<Omit<NotificationQueueRecord, 'id' | 'createdAtIso' | 'updatedAtIso'>>,
    activeClassSessions: EffectiveClassSession[],
    tasksSnapshot: SchedulableNotificationTask[],
    sleepContext?: {
      sleepSchedules?: SleepScheduleDay[];
      sleepOverrides?: SleepOverride[];
    }
  ): Promise<{ scheduledCount: number; cancelledCount: number }> {
    if (this.adminDb) {
      const contextPayload: Record<string, unknown> = {
        ownerId: authUser.uid,
        classSessions: activeClassSessions,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (sleepContext?.sleepSchedules !== undefined) {
        contextPayload.sleepSchedules = sleepContext.sleepSchedules;
      }
      if (sleepContext?.sleepOverrides !== undefined) {
        contextPayload.sleepOverrides = sleepContext.sleepOverrides;
      }
      await this.adminDb.doc(
        `users/${authUser.uid}/notificationDispatchContext/current`
      ).set(contextPayload, { merge: true });
    }

    // Reconcile against the shared queue, not only this process's local mirror.
    if (this.adminDb) {
      const existingSnapshot = await this.adminDb
        .collection(`users/${authUser.uid}/notificationQueue`)
        .get();
      for (const doc of existingSnapshot.docs) {
        const data = doc.data() as Omit<NotificationQueueRecord, 'id' | 'createdAtIso' | 'updatedAtIso'>;
        if (data.status !== 'scheduled' && data.status !== 'snoozed') continue;
        await this.runtimeMirror.mirrorQueueItem(
          authUser,
          { ...data, id: doc.id },
          readCycleFields(data as Record<string, unknown>)
        );
      }
    }

    const beforeQueue = await this.runtimeMirror.listQueue(authUser);
    const activeBeforeSync = new Set(
      beforeQueue
        .filter((item) => item.status === 'scheduled' || item.status === 'snoozed')
        .map((item) => item.id)
    );

    const res = await this.runtimeMirror.syncQueueForUser(
      authUser,
      expectedItems,
      activeClassSessions,
      tasksSnapshot,
      sleepContext
    );

    // Persist active jobs and jobs this sync just cancelled. Previously, only active
    // jobs were written, leaving obsolete Firestore jobs eligible for dispatch.
    const mirrorQueue = await this.runtimeMirror.listQueue(authUser);
    const changedQueueItems = mirrorQueue.filter((item) =>
      item.status === 'scheduled' ||
      item.status === 'snoozed' ||
      (activeBeforeSync.has(item.id) && item.status === 'cancelled')
    );

    try {
      const persistItem = async (item: NotificationQueueRecord) => {
        const payload = {
          ownerId: authUser.uid,
          taskId: item.taskId,
          taskTitle: item.taskTitle,
          type: item.type,
          idempotencyKey: item.idempotencyKey,
          scheduleRevision: item.scheduleRevision,
          dayDate: item.dayDate,
          scheduledTime: item.scheduledTime,
          triggerAtIso: item.triggerAtIso,
          title: item.title,
          body: item.body,
          status: item.status,
          attempts: item.attempts,
          ...(item.retryAttempt !== undefined ? { retryAttempt: item.retryAttempt } : {}),
          ...(item.dismissalCount !== undefined ? { dismissalCount: item.dismissalCount } : {}),
          ...(item.permanentlyDismissed !== undefined
            ? { permanentlyDismissed: item.permanentlyDismissed }
            : {}),
          ...(item.rootNotificationId ? { rootNotificationId: item.rootNotificationId } : {}),
          ...(item.suppressedReason ? { suppressedReason: item.suppressedReason } : {}),
          ...(item.lastError ? { lastError: item.lastError } : {}),
          ...(item.sentAtIso ? { sentAtIso: item.sentAtIso } : {}),
          ...(item.actionTaken ? { actionTaken: item.actionTaken } : {}),
        };
        const docPath = `users/${authUser.uid}/notificationQueue/${item.id}`;
        if (this.adminDb) {
          const adminDb = this.adminDb;
          const docRef = adminDb.doc(docPath);
          // Sync never starts a new delivery cycle on an existing document,
          // which keeps whatever cycle it has (or none). Only a document that
          // does not exist yet (including one deleted and recreated) starts a
          // cycle, always with a fresh random cycle id.
          const committed = await adminDb.runTransaction(async (transaction) => {
            const snapshot = await transaction.get(docRef);
            const stored = snapshot.exists ? (snapshot.data() as Record<string, unknown>) : undefined;
            const next = stored ? readCycleFields(stored) : nextDispatchCycle(undefined, item, 'sync');
            transaction.set(docRef, {
              ...payload,
              ...(stored
                ? {}
                : { dispatchGeneration: next.dispatchGeneration, dispatchCycleId: next.dispatchCycleId }),
              createdAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true });
            return { dispatchGeneration: next.dispatchGeneration, dispatchCycleId: next.dispatchCycleId };
          });
          // Always mirror the committed cycle, never the local guess.
          await this.runtimeMirror.mirrorQueueItem(authUser, item, committed);
        } else {
          const existing = await this.restGetDoc(authUser, docPath);
          // dispatchGeneration and dispatchCycleId are Admin-only, like the
          // dispatch lease fields: the rules' allowed-field list rejects them,
          // and REST mode has no transactional ledger, so its jobs stay legacy.
          await this.restUpsertDoc(authUser, docPath, payload, !existing, true);
        }
      };

      if (this.adminDb) {
        await Promise.all(changedQueueItems.map(persistItem));
      } else {
        for (const item of changedQueueItems) await persistItem(item);
      }
    } catch (err) {
      if (this.adminDb) throw err;
      // Non-fatal in the Firestore REST fallback.
    }
    return res;
  }

  async getNotificationById(
    authUser: AuthenticatedFirebaseUser,
    notificationId: string
  ): Promise<NotificationQueueRecord | null> {
    if (this.adminDb) {
      const snapshot = await this.adminDb
        .doc(`users/${authUser.uid}/notificationQueue/${sanitizeFirestoreId(notificationId)}`)
        .get();
      if (!snapshot.exists) return null;
      const data = snapshot.data()!;
      return {
        ...data,
        id: snapshot.id,
        createdAtIso: firestoreTimestampToIso(data.createdAtIso ?? data.createdAt),
        updatedAtIso: firestoreTimestampToIso(data.updatedAtIso ?? data.updatedAt),
      } as unknown as NotificationQueueRecord;
    }
    return this.runtimeMirror.getNotificationById(authUser, notificationId);
  }

  async createOrUpdateQueueItem(
    authUser: AuthenticatedFirebaseUser,
    item: Omit<NotificationQueueRecord, 'createdAtIso' | 'updatedAtIso'>
  ): Promise<NotificationQueueRecord> {
    const previousMirror = await this.runtimeMirror.findQueueItem(authUser, item);
    const saved = await this.runtimeMirror.createOrUpdateQueueItem(authUser, item);
    try {
      const payload = {
        ownerId: authUser.uid,
        taskId: saved.taskId,
        taskTitle: saved.taskTitle,
        type: saved.type,
        idempotencyKey: saved.idempotencyKey,
        scheduleRevision: saved.scheduleRevision,
        dayDate: saved.dayDate,
        scheduledTime: saved.scheduledTime,
        triggerAtIso: saved.triggerAtIso,
        title: saved.title,
        body: saved.body,
        status: saved.status,
        attempts: saved.attempts,
        ...(saved.retryAttempt !== undefined ? { retryAttempt: saved.retryAttempt } : {}),
        ...(saved.dismissalCount !== undefined ? { dismissalCount: saved.dismissalCount } : {}),
        ...(saved.permanentlyDismissed !== undefined
          ? { permanentlyDismissed: saved.permanentlyDismissed }
          : {}),
        ...(saved.rootNotificationId ? { rootNotificationId: saved.rootNotificationId } : {}),
        ...(saved.suppressedReason ? { suppressedReason: saved.suppressedReason } : {}),
        ...(saved.lastError ? { lastError: saved.lastError } : {}),
        ...(saved.sentAtIso ? { sentAtIso: saved.sentAtIso } : {}),
        ...(saved.actionTaken ? { actionTaken: saved.actionTaken } : {}),
      };
      if (this.adminDb) {
        const docRef = this.adminDb.doc(`users/${authUser.uid}/notificationQueue/${saved.id}`);
        // Decide the cycle against the shared document, not the local
        // mirror, which may be stale or missing this job. A document that is
        // missing (new, or deleted and recreated) always gets a fresh cycle id.
        let committed: CycleFields;
        try {
          committed = await this.adminDb.runTransaction(async (transaction) => {
            const snapshot = await transaction.get(docRef);
            const stored = snapshot.exists ? (snapshot.data() as Record<string, unknown>) : undefined;
            const next = nextDispatchCycle(stored, saved, 'upsert');
            transaction.set(
              docRef,
              {
                ...payload,
                ...(next.dispatchGeneration !== undefined
                  ? { dispatchGeneration: next.dispatchGeneration }
                  : {}),
                ...(next.dispatchCycleId !== undefined ? { dispatchCycleId: next.dispatchCycleId } : {}),
                // A new cycle drops any lease left from the previous cycle; its
                // worker is already fenced out by cycle identity.
                ...(next.startsNewCycle
                  ? {
                      dispatchLeaseOwner: FieldValue.delete(),
                      dispatchLeaseToken: FieldValue.delete(),
                      dispatchLeaseExpiresAtIso: FieldValue.delete(),
                    }
                  : {}),
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            return { dispatchGeneration: next.dispatchGeneration, dispatchCycleId: next.dispatchCycleId };
          });
        } catch (error) {
          // Nothing was committed: put the mirror back to its previous copy so
          // it never shows a cycle the shared store does not have.
          await this.runtimeMirror.restoreQueueItem(authUser, saved, previousMirror);
          throw error;
        }
        // Always mirror the committed cycle, never the local guess.
        return this.runtimeMirror.mirrorQueueItem(authUser, saved, committed);
      } else {
        const existing = await this.restGetDoc(
          authUser,
          `users/${authUser.uid}/notificationQueue/${saved.id}`
        );
        await this.restUpsertDoc(
          authUser,
          `users/${authUser.uid}/notificationQueue/${saved.id}`,
          // dispatchGeneration is Admin-only (see syncQueueForUser).
          payload,
          !existing,
          true
        );
      }
    } catch (err) {
      if (this.adminDb) throw err;
      // Non-fatal in the Firestore REST fallback.
    }
    return saved;
  }

  async cancelTaskNotifications(
    authUser: AuthenticatedFirebaseUser,
    taskId: string,
    reason: string
  ): Promise<number> {
    const cancelledCount = await this.runtimeMirror.cancelTaskNotifications(
      authUser,
      taskId,
      reason
    );
    if (this.adminDb) {
      const snapshot = await this.adminDb
        .collection(`users/${authUser.uid}/notificationQueue`)
        .where('ownerId', '==', authUser.uid)
        .get();
      const pending = snapshot.docs.filter((doc) => {
        const data = doc.data();
        return data.taskId === taskId &&
          (data.status === 'scheduled' || data.status === 'snoozed');
      });
      await Promise.all(pending.map((doc) => doc.ref.update({
        status: 'cancelled',
        lastError: reason,
        updatedAt: FieldValue.serverTimestamp(),
      })));
    }
    return cancelledCount;
  }

  async getTask(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<SchedulableNotificationTask | null> {
    const docPath = `users/${authUser.uid}/tasks/${sanitizeFirestoreId(taskId)}`;
    if (this.adminDb) {
      const snapshot = await this.adminDb.doc(docPath).get();
      return snapshot.exists
        ? { id: snapshot.id, ...snapshot.data() } as SchedulableNotificationTask
        : null;
    }
    try {
      const data = await this.restGetDoc(authUser, docPath);
      if (data) return data as unknown as SchedulableNotificationTask;
    } catch {
      // The Firestore REST fallback retains its single-instance local fallback.
    }
    return this.runtimeMirror.getTask(authUser, taskId);
  }

  async listTasks(authUser: AuthenticatedFirebaseUser): Promise<SchedulableNotificationTask[]> {
    if (this.adminDb) {
      const snapshot = await this.adminDb
        .collection(`users/${authUser.uid}/tasks`)
        .get();
      return snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      })) as SchedulableNotificationTask[];
    }
    try {
      const docs = await this.restQuerySubcollection(authUser, 'tasks', 250);
      if (docs.length > 0) return docs as unknown as SchedulableNotificationTask[];
    } catch {
      // The Firestore REST fallback retains its single-instance local fallback.
    }
    return this.runtimeMirror.listTasks(authUser);
  }

  async updateTaskFields(
    authUser: AuthenticatedFirebaseUser,
    taskId: string,
    patch: Partial<{
      status: 'pending' | 'in_progress' | 'done' | 'cancelled';
      actualStartTime: string;
      dayDate: string;
      monthKey: string;
      scheduledTime: string;
      timeBlock: string;
      estimatedMinutes: number;
      scheduleRevision: number;
    }>
  ): Promise<void> {
    await this.runtimeMirror.updateTaskFields(authUser, taskId, patch);
    const safeId = sanitizeFirestoreId(taskId);
    try {
      if (this.adminDb) {
        await this.adminDb.doc(`users/${authUser.uid}/tasks/${safeId}`).update({
          ...patch,
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        await this.restUpsertDoc(
          authUser,
          `users/${authUser.uid}/tasks/${safeId}`,
          patch,
          false,
          false
        );
      }
    } catch (err) {
      if (this.adminDb) throw err;
      console.warn('[Notifications] Firestore task patch skipped:', String(err));
    }
  }

  async getActiveSessionForTask(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<TaskSessionRecord | null> {
    if (this.adminDb) {
      const snapshot = await this.adminDb
        .collection(`users/${authUser.uid}/taskSessions`)
        .where('taskId', '==', taskId)
        .where('status', '==', 'active')
        .limit(1)
        .get();
      const active = snapshot.docs[0];
      return active
        ? { id: active.id, ...active.data() } as TaskSessionRecord
        : null;
    }
    return this.runtimeMirror.getActiveSessionForTask(authUser, taskId);
  }

  async createTaskSession(
    authUser: AuthenticatedFirebaseUser,
    session: Omit<TaskSessionRecord, 'id'>
  ): Promise<TaskSessionRecord> {
    if (this.adminDb) {
      // Preserve sessions created by earlier versions before using the deterministic
      // document ID for new sessions.
      const existing = await this.getActiveSessionForTask(authUser, session.taskId);
      if (existing) return existing;

      const safeTaskId = sanitizeFirestoreId(session.taskId);
      const taskRef = this.adminDb.doc(`users/${authUser.uid}/tasks/${safeTaskId}`);
      // Keep the per-task session pointer outside the task document because
      // task synchronization may replace task fields. This lock document is
      // the stable shared coordination point for concurrent session starts.
      const sessionLockRef = this.adminDb.doc(
        `users/${authUser.uid}/taskSessionLocks/${safeTaskId}`
      );
      const sessionId = `ses_${crypto.randomUUID()}`;
      const sessionRef = this.adminDb.doc(
        `users/${authUser.uid}/taskSessions/${sessionId}`
      );

      return this.adminDb.runTransaction(async (transaction) => {
        const [taskSnapshot, sessionLockSnapshot] = await Promise.all([
          transaction.get(taskRef),
          transaction.get(sessionLockRef),
        ]);
        if (!taskSnapshot.exists) {
          throw new Error('Task not found while creating its active session.');
        }

        const taskData = taskSnapshot.data() ?? {};
        const lockData = sessionLockSnapshot.exists
          ? sessionLockSnapshot.data() ?? {}
          : {};
        const activeSessionId =
          typeof lockData.activeSessionId === 'string' ? lockData.activeSessionId : '';
        const activeSessionRef = activeSessionId
          ? this.adminDb!.doc(
              `users/${authUser.uid}/taskSessions/${sanitizeFirestoreId(activeSessionId)}`
            )
          : null;
        const activeSessionSnapshot = activeSessionRef
          ? await transaction.get(activeSessionRef)
          : null;

        if (activeSessionSnapshot?.exists) {
          const activeSession = activeSessionSnapshot.data() as TaskSessionRecord;
          if (activeSession.status === 'active') {
            return { ...activeSession, id: activeSessionSnapshot.id } as TaskSessionRecord;
          }
        }

        if (
          taskData.isDone ||
          taskData.status === 'done' ||
          taskData.status === 'cancelled'
        ) {
          throw new Error('Completed or cancelled tasks cannot be started.');
        }

        const created: TaskSessionRecord = { ...session, id: sessionId };
        const payload = {
          ownerId: authUser.uid,
          taskId: created.taskId,
          taskTitle: created.taskTitle,
          status: created.status,
          startedAtIso: created.startedAtIso,
          plannedMinutes: created.plannedMinutes,
        };

        transaction.update(taskRef, {
          status: 'in_progress',
          actualStartTime: created.startedAtIso,
          updatedAt: FieldValue.serverTimestamp(),
        });
        transaction.set(sessionLockRef, {
          ownerId: authUser.uid,
          taskId: created.taskId,
          activeSessionId: sessionId,
          updatedAt: FieldValue.serverTimestamp(),
        });
        transaction.set(sessionRef, {
          ...payload,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return created;
      });
    }

    const created = await this.runtimeMirror.createTaskSession(authUser, session);
    try {
      const payload = {
        ownerId: authUser.uid,
        taskId: created.taskId,
        taskTitle: created.taskTitle,
        status: created.status,
        startedAtIso: created.startedAtIso,
        plannedMinutes: created.plannedMinutes,
      };
      await this.restUpsertDoc(
        authUser,
        `users/${authUser.uid}/taskSessions/${created.id}`,
        payload,
        true,
        true
      );
    } catch {
      // The single-instance REST fallback retains its existing local behavior.
    }
    return created;
  }

  async getSuppressionContext(ownerId: string) {
    if (this.adminDb) {
      const snapshot = await this.adminDb
        .doc(`users/${ownerId}/notificationDispatchContext/current`)
        .get();
      const context = snapshot.exists ? snapshot.data() as Record<string, unknown> : {};
      return {
        classSessions: Array.isArray(context.classSessions)
          ? context.classSessions as EffectiveClassSession[]
          : [],
        sleepSchedules: Array.isArray(context.sleepSchedules)
          ? context.sleepSchedules as SleepScheduleDay[]
          : [],
        sleepOverrides: Array.isArray(context.sleepOverrides)
          ? context.sleepOverrides as SleepOverride[]
          : [],
      };
    }
    return this.runtimeMirror.getSuppressionContext(ownerId);
  }

  async claimBackgroundJob(
    job: NotificationQueueRecord,
    workerId: string,
    now: Date,
    leaseMs: number
  ): Promise<NotificationQueueRecord | null> {
    if (!this.adminDb) {
      return this.runtimeMirror.claimBackgroundJob(job, workerId, now, leaseMs);
    }

    const docRef = this.adminDb.doc(`users/${job.ownerId}/notificationQueue/${job.id}`);
    const token = crypto.randomUUID();
    const expiresAtIso = new Date(now.getTime() + leaseMs).toISOString();
    return this.adminDb.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      if (!snapshot.exists) return null;
      const data = snapshot.data() as Record<string, unknown>;
      if (data.status !== 'scheduled' && data.status !== 'snoozed') return null;

      const triggerAt = Date.parse(String(data.triggerAtIso ?? ''));
      if (!Number.isFinite(triggerAt) || triggerAt > now.getTime()) return null;
      if (
        data.idempotencyKey !== job.idempotencyKey ||
        Number(data.scheduleRevision) !== job.scheduleRevision ||
        String(data.triggerAtIso) !== job.triggerAtIso ||
        !isSameDispatchCycle(data, job)
      ) return null;

      const currentLeaseExpiry = Date.parse(String(data.dispatchLeaseExpiresAtIso ?? ''));
      if (Number.isFinite(currentLeaseExpiry) && currentLeaseExpiry > now.getTime()) return null;

      // As in the in-memory store: only an eligible cycle gets the ledger
      // marker, in the same write as the lease.
      const cycleId = readDispatchCycleId(data.dispatchCycleId);
      const ledgerEligible = Boolean(cycleId) && isLedgerEligibleCycle(data);
      transaction.update(docRef, {
        dispatchLeaseOwner: workerId,
        dispatchLeaseToken: token,
        dispatchLeaseExpiresAtIso: expiresAtIso,
        ...(ledgerEligible ? { [LEDGER_DISPATCH_FIELD]: cycleId } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return {
        ...job,
        ...data,
        id: job.id,
        ...(data.createdAtIso !== undefined || data.createdAt !== undefined
          ? { createdAtIso: firestoreTimestampToIso(data.createdAtIso ?? data.createdAt) }
          : {}),
        ...(data.updatedAtIso !== undefined || data.updatedAt !== undefined
          ? { updatedAtIso: firestoreTimestampToIso(data.updatedAtIso ?? data.updatedAt) }
          : {}),
        dispatchLeaseOwner: workerId,
        dispatchLeaseToken: token,
        dispatchLeaseExpiresAtIso: expiresAtIso,
        // The committed marker, never one the caller's candidate carried.
        ledgerDispatchCycleId: ledgerEligible ? cycleId : readDispatchCycleId(data[LEDGER_DISPATCH_FIELD]),
      } as NotificationQueueRecord;
    });
  }

  async renewBackgroundJobLease(
    job: NotificationQueueRecord,
    workerId: string,
    now: Date,
    leaseMs: number
  ): Promise<boolean> {
    if (!this.adminDb) {
      return this.runtimeMirror.renewBackgroundJobLease(job, workerId, now, leaseMs);
    }
    if (!job.dispatchLeaseToken) return false;

    const docRef = this.adminDb.doc(`users/${job.ownerId}/notificationQueue/${job.id}`);
    return this.adminDb.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      if (!snapshot.exists) return false;
      const data = snapshot.data() as Record<string, unknown>;
      if (
        data.dispatchLeaseToken !== job.dispatchLeaseToken ||
        data.dispatchLeaseOwner !== workerId ||
        (data.status !== 'scheduled' && data.status !== 'snoozed') ||
        !isSameDispatchCycle(data, job)
      ) return false;
      const currentExpiry = Date.parse(String(data.dispatchLeaseExpiresAtIso ?? ''));
      if (!Number.isFinite(currentExpiry) || currentExpiry <= now.getTime()) return false;

      transaction.update(docRef, {
        dispatchLeaseExpiresAtIso: new Date(now.getTime() + leaseMs).toISOString(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });
  }

  async listDueDispatchSnapshot(now = new Date()): Promise<NotificationDispatchSnapshot> {
    const db = this.adminDb;
    if (!db) return this.runtimeMirror.listDueDispatchSnapshot();

    const nowIso = now.toISOString();
    // Only reminders still waiting to be sent. Without the status filter every
    // tick would read every reminder ever queued, for every user. Needs the
    // collection-group index (status, triggerAtIso) in firestore.indexes.json.
    const dueSnapshot = await db
      .collectionGroup('notificationQueue')
      .where('status', 'in', ['scheduled', 'snoozed'])
      .where('triggerAtIso', '<=', nowIso)
      .get();

    const jobs: NotificationQueueRecord[] = [];
    const ownerIds = new Set<string>();
    for (const doc of dueSnapshot.docs) {
      const data = doc.data() as Record<string, unknown>;
      const status = data.status;
      const triggerAt = Date.parse(String(data.triggerAtIso ?? ''));
      const ownerId = typeof data.ownerId === 'string' ? data.ownerId : '';
      if (
        !ownerId ||
        (status !== 'scheduled' && status !== 'snoozed') ||
        !Number.isFinite(triggerAt) ||
        triggerAt > now.getTime()
      ) continue;

      jobs.push({ ...data, id: doc.id } as unknown as NotificationQueueRecord);
      ownerIds.add(ownerId);
    }

    const subscriptionsByOwner = new Map<string, PushSubscriptionRecord[]>();
    const preferencesByOwner = new Map<string, NotificationPreferencesRecord>();
    const tasksByOwnerAndId = new Map<string, SchedulableNotificationTask>();
    const classSessionsByOwner = new Map<string, EffectiveClassSession[]>();
    const sleepSchedulesByOwner = new Map<string, SleepScheduleDay[]>();
    const sleepOverridesByOwner = new Map<string, SleepOverride[]>();

    await Promise.all([...ownerIds].map(async (ownerId) => {
      const [preferencesSnap, subscriptionsSnap, tasksSnap, contextSnap] = await Promise.all([
        db.doc(`users/${ownerId}/notificationPreferences/default`).get(),
        db.collection(`users/${ownerId}/pushSubscriptions`)
          .where('ownerId', '==', ownerId).get(),
        db.collection(`users/${ownerId}/tasks`).get(),
        db.doc(`users/${ownerId}/notificationDispatchContext/current`).get(),
      ]);

      const preferences = preferencesSnap.exists
        ? {
            ...createDefaultNotificationPreferences(ownerId),
            ...(preferencesSnap.data() as Partial<NotificationPreferencesRecord>),
            ownerId,
          }
        : createDefaultNotificationPreferences(ownerId);
      preferencesByOwner.set(ownerId, preferences);

      subscriptionsByOwner.set(ownerId, subscriptionsSnap.docs
        .map((doc) => ({ id: doc.id, ...doc.data() }) as PushSubscriptionRecord)
        .filter((sub) => sub.active !== false && Boolean(sub.endpoint && sub.keys?.p256dh && sub.keys?.auth)));

      for (const taskDoc of tasksSnap.docs) {
        const task = { id: taskDoc.id, ...taskDoc.data() } as SchedulableNotificationTask;
        tasksByOwnerAndId.set(`${ownerId}::${task.id}`, task);
      }

      const context = contextSnap.exists
        ? (contextSnap.data() as Record<string, unknown>)
        : {};
      classSessionsByOwner.set(
        ownerId,
        Array.isArray(context.classSessions) ? context.classSessions as EffectiveClassSession[] : []
      );
      sleepSchedulesByOwner.set(
        ownerId,
        Array.isArray(context.sleepSchedules) ? context.sleepSchedules as SleepScheduleDay[] : []
      );
      sleepOverridesByOwner.set(
        ownerId,
        Array.isArray(context.sleepOverrides) ? context.sleepOverrides as SleepOverride[] : []
      );
    }));

    return {
      jobs,
      subscriptionsByOwner,
      preferencesByOwner,
      tasksByOwnerAndId,
      classSessionsByOwner,
      sleepSchedulesByOwner,
      sleepOverridesByOwner,
    };
  }

  async applyBackgroundJobUpdate(
    job: NotificationQueueRecord,
    patch: Partial<NotificationQueueRecord>,
    now = new Date()
  ): Promise<void> {
    if (this.adminDb) {
      if (!job.dispatchLeaseToken) return;
      const docRef = this.adminDb.doc(`users/${job.ownerId}/notificationQueue/${job.id}`);
      const updated = await this.adminDb.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(docRef);
        if (!snapshot.exists) return false;
        const data = snapshot.data() as Record<string, unknown>;
        if (data.dispatchLeaseToken !== job.dispatchLeaseToken) return false;
        if (data.status !== 'scheduled' && data.status !== 'snoozed') return false;
        if (!isSameDispatchCycle(data, job)) return false;
        const leaseExpiry = Date.parse(String(data.dispatchLeaseExpiresAtIso ?? ''));
        if (!Number.isFinite(leaseExpiry) || leaseExpiry <= now.getTime()) return false;

        const firestorePatch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(patch)) {
          // The delivery cycle never changes through a dispatch update.
          if (
            key === 'dispatchGeneration' ||
            key === 'dispatchCycleId' ||
            key === LEDGER_DISPATCH_FIELD
          ) continue;
          firestorePatch[key] = value === undefined ? FieldValue.delete() : value;
        }
        firestorePatch.dispatchLeaseOwner = FieldValue.delete();
        firestorePatch.dispatchLeaseToken = FieldValue.delete();
        firestorePatch.dispatchLeaseExpiresAtIso = FieldValue.delete();
        firestorePatch.updatedAt = FieldValue.serverTimestamp();
        transaction.update(docRef, firestorePatch);
        return true;
      });
      if (!updated) return;
    }
    const mirrorJob = this.adminDb ? { ...job, dispatchLeaseToken: undefined } : job;
    await this.runtimeMirror.applyBackgroundJobUpdate(mirrorJob, patch, now);
  }

  async deactivateBackgroundSubscription(sub: PushSubscriptionRecord): Promise<void> {
    if (!this.adminDb) {
      await this.runtimeMirror.deactivateBackgroundSubscription(sub);
      return;
    }

    const docRef = this.adminDb.doc(
      `users/${sub.ownerId}/pushSubscriptions/${sanitizeFirestoreId(sub.id)}`
    );
    const deactivated = await this.adminDb.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      if (!snapshot.exists) return false;

      const current = snapshot.data() ?? {};
      const currentKeys = current.keys as { p256dh?: string; auth?: string } | undefined;
      const currentUpdatedAtIso = firestoreTimestampToIso(
        current.updatedAtIso ?? current.updatedAt
      );
      if (
        current.active === false ||
        current.endpoint !== sub.endpoint ||
        currentKeys?.p256dh !== sub.keys?.p256dh ||
        currentKeys?.auth !== sub.keys?.auth ||
        currentUpdatedAtIso !== sub.updatedAtIso
      ) {
        return false;
      }

      transaction.update(docRef, {
        active: false,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });

    // Keep the local mirror in step only when the Firestore compare-and-set won.
    if (deactivated) {
      await this.runtimeMirror.deactivateBackgroundSubscription(sub);
    }
  }
}
