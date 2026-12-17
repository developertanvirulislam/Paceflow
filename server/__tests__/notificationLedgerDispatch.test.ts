import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDefaultNotificationPreferences,
  processDueNotificationsBatch,
  STALE_REMINDER_CUTOFF_MS,
  STALE_REMINDER_REASON,
  type NotificationQueueRecord,
  type ProcessDueContext,
  type ProcessDueResult,
  type PushSubscriptionRecord,
  type SchedulableNotificationTask,
} from '../notifications/notificationScheduler.ts';
import {
  buildDeliveryKey,
  ledgerIdentityOf,
  type NotificationDeliveryAttempt,
  type NotificationDeliveryLedgerPort,
} from '../notifications/notificationDeliveryLedger.ts';
import { InMemoryNotificationDeliveryLedgerStore } from '../notifications/inMemoryNotificationDeliveryLedgerStore.ts';
import { FirestoreNotificationStore, InMemoryNotificationStore } from '../notifications/notificationStore.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';
import { createFakeFirestoreAdmin, createFirestoreStoreForTests } from './support/fakeFirestoreAdmin.ts';
import { emulatorFirestore, isFirestoreEmulatorConfigured } from './support/firestoreEmulator.ts';

// End-to-end dispatch through processDueNotificationsBatch with the real
// queue stores and delivery ledgers: in-memory, Firestore Admin (over a fake
// that models transactions), and REST mode (the process-local mirror).

const OWNER = 'ledger-dispatch-user';
const JOB_ID = 'ntf_ledger_dispatch';
const authUser = { uid: OWNER, idToken: 'test-token' } as AuthenticatedFirebaseUser;
/** The job is due at 09:00; workers start at T0 unless a test moves their clock. */
const T0 = Date.parse('2026-12-17T09:00:30.000Z');
const LEASE_MS = 90_000;
const AFTER_LEASE = T0 + LEASE_MS + 10_000;

type Sender = ProcessDueContext['sender'];

const task: SchedulableNotificationTask = {
  id: 'task-1',
  ownerId: OWNER,
  title: 'Write report',
  dayDate: '2026-12-17',
  scheduledTime: '09:00',
  estimatedMinutes: 30,
  isDone: false,
  status: 'pending',
  scheduleRevision: 1,
};

function dueJob(
  overrides: Partial<NotificationQueueRecord> = {}
): Omit<NotificationQueueRecord, 'createdAtIso' | 'updatedAtIso'> {
  return {
    id: JOB_ID,
    ownerId: OWNER,
    taskId: task.id,
    taskTitle: task.title,
    type: 'task_starting',
    idempotencyKey: `${OWNER}::task-1::rev1::task_starting::2026-12-17::09:00`,
    scheduleRevision: 1,
    dayDate: '2026-12-17',
    scheduledTime: '09:00',
    triggerAtIso: '2026-12-17T09:00:00.000Z',
    title: 'Start now: Write report',
    body: 'Scheduled for 09:00.',
    status: 'scheduled',
    attempts: 0,
    ...overrides,
  };
}

interface Backend {
  /** The store the dispatcher claims, renews, updates and deactivates through. */
  store: InMemoryNotificationStore | FirestoreNotificationStore;
  ledger: NotificationDeliveryLedgerPort;
  queue(job: Omit<NotificationQueueRecord, 'createdAtIso' | 'updatedAtIso'>): Promise<NotificationQueueRecord>;
  /** The stored job, as the next due snapshot would read it. */
  stored(): Promise<NotificationQueueRecord>;
  /** Overwrite stored fields directly (undefined removes one). */
  patchStored(patch: Record<string, unknown>): Promise<void>;
  /** The current cycle's ledger records, by subscription id. */
  attempts(): Promise<Record<string, NotificationDeliveryAttempt>>;
  /** Ledger records of this job across all cycles. */
  ledgerRecordCount(): Promise<number>;
  addSubscription(label: string): Promise<PushSubscriptionRecord>;
  isSubscriptionActive(id: string): Promise<boolean>;
}

/** In-memory queue data; `dispatchStore` is the store the dispatcher uses (REST mode: a Firestore store without Admin). */
function memoryBackend(
  data = new InMemoryNotificationStore(),
  dispatchStore: InMemoryNotificationStore | FirestoreNotificationStore = data
): Backend {
  const ledger = dispatchStore.getDeliveryLedger();
  const stored = async () => (await data.getNotificationById(authUser, JOB_ID))!;
  const cycles = () =>
    (data.getDeliveryLedger() as InMemoryNotificationDeliveryLedgerStore).snapshot()[`${OWNER}/${JOB_ID}`] ?? {};
  return {
    store: dispatchStore,
    ledger,
    queue: (job) => data.createOrUpdateQueueItem(authUser, job),
    stored,
    async patchStored(patch) {
      const current = await stored();
      const next: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
      await data.restoreQueueItem(authUser, current, next as unknown as NotificationQueueRecord);
    },
    async attempts() {
      const job = await stored();
      return { ...(cycles()[buildDeliveryKey(ledgerIdentityOf(job))] ?? {}) };
    },
    async ledgerRecordCount() {
      return Object.values(cycles()).reduce((total, records) => total + Object.keys(records).length, 0);
    },
    addSubscription: (label) =>
      data.upsertSubscription(authUser, {
        endpoint: `https://push.example.test/${label}`,
        keys: { p256dh: `p256dh-${label}`, auth: `auth-${label}` },
        deviceLabel: label,
        userAgent: 'test',
      }),
    async isSubscriptionActive(id) {
      return (await data.listSubscriptions(authUser)).find((sub) => sub.id === id)?.active === true;
    },
  };
}

function firestoreBackend(): Backend {
  const fake = createFakeFirestoreAdmin();
  const { store } = createFirestoreStoreForTests(fake.db);
  const jobPath = `users/${OWNER}/notificationQueue/${JOB_ID}`;
  const subscriptionPath = (id: string) => `users/${OWNER}/pushSubscriptions/${id}`;
  const stored = async () =>
    ({ ...fake.documents.get(jobPath), id: JOB_ID, ownerId: OWNER }) as unknown as NotificationQueueRecord;
  return {
    store,
    ledger: store.getDeliveryLedger(),
    queue: (job) => store.createOrUpdateQueueItem(authUser, job),
    stored,
    async patchStored(patch) {
      const next = { ...fake.documents.get(jobPath) };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
      fake.documents.set(jobPath, next);
    },
    async attempts() {
      const job = await stored();
      const prefix = `${jobPath}/deliveryCycles/${job.dispatchCycleId}/attempts/`;
      const out: Record<string, NotificationDeliveryAttempt> = {};
      for (const [docPath, data] of fake.documents) {
        if (docPath.startsWith(prefix)) out[docPath.slice(prefix.length)] = data as unknown as NotificationDeliveryAttempt;
      }
      return out;
    },
    async ledgerRecordCount() {
      return [...fake.documents.keys()].filter((docPath) => docPath.startsWith(`${jobPath}/deliveryCycles/`)).length;
    },
    async addSubscription(label) {
      const record: PushSubscriptionRecord = {
        id: `sub_${label}`,
        ownerId: OWNER,
        endpoint: `https://push.example.test/${label}`,
        keys: { p256dh: `p256dh-${label}`, auth: `auth-${label}` },
        deviceLabel: label,
        userAgent: 'test',
        active: true,
        createdAtIso: '2026-12-17T08:00:00.000Z',
        updatedAtIso: '2026-12-17T08:00:00.000Z',
      };
      fake.documents.set(subscriptionPath(record.id), { ...record });
      return record;
    },
    async isSubscriptionActive(id) {
      return fake.documents.get(subscriptionPath(id))?.active === true;
    },
  };
}

/**
 * Firestore Admin against the Firestore emulator: real transactions, real
 * contention and real retries. Each backend gets its own database, so tests
 * never see each other's documents. Runs only when FIRESTORE_EMULATOR_HOST is
 * set (the emulator CI job).
 */
function emulatorBackend(): Backend {
  const db = emulatorFirestore();
  const { store } = createFirestoreStoreForTests(db);
  const jobRef = db.doc(`users/${OWNER}/notificationQueue/${JOB_ID}`);
  const subscriptionRef = (id: string) => db.doc(`users/${OWNER}/pushSubscriptions/${id}`);
  const stored = async () =>
    ({ ...(await jobRef.get()).data(), id: JOB_ID, ownerId: OWNER }) as unknown as NotificationQueueRecord;
  return {
    store,
    ledger: store.getDeliveryLedger(),
    queue: (job) => store.createOrUpdateQueueItem(authUser, job),
    stored,
    async patchStored(patch) {
      const next: Record<string, unknown> = { ...(await jobRef.get()).data() };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
      await jobRef.set(next);
    },
    async attempts() {
      const job = await stored();
      const snapshot = await jobRef.collection('deliveryCycles').doc(String(job.dispatchCycleId)).collection('attempts').get();
      const out: Record<string, NotificationDeliveryAttempt> = {};
      for (const doc of snapshot.docs) out[doc.id] = doc.data() as NotificationDeliveryAttempt;
      return out;
    },
    async ledgerRecordCount() {
      let total = 0;
      for (const cycle of (await jobRef.collection('deliveryCycles').listDocuments())) {
        total += (await cycle.collection('attempts').get()).size;
      }
      return total;
    },
    async addSubscription(label) {
      const record: PushSubscriptionRecord = {
        id: `sub_${label}`,
        ownerId: OWNER,
        endpoint: `https://push.example.test/${label}`,
        keys: { p256dh: `p256dh-${label}`, auth: `auth-${label}` },
        deviceLabel: label,
        userAgent: 'test',
        active: true,
        createdAtIso: '2026-12-17T08:00:00.000Z',
        updatedAtIso: '2026-12-17T08:00:00.000Z',
      };
      await subscriptionRef(record.id).set({ ...record });
      return record;
    },
    async isSubscriptionActive(id) {
      return (await subscriptionRef(id).get()).data()?.active === true;
    },
  };
}

function restBackend(): Backend {
  const { store, mirror } = createFirestoreStoreForTests(null);
  return memoryBackend(mirror, store);
}

/** The order the ledgers list (and the dispatcher sends): by subscription id. */
function byId(subs: PushSubscriptionRecord[]): PushSubscriptionRecord[] {
  return [...subs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

interface WorkerRun {
  result: ProcessDueResult;
  updates: Array<Partial<NotificationQueueRecord>>;
  deactivated: string[];
}

async function runWorker(
  backend: Backend,
  options: {
    workerId: string;
    clockMs: number;
    subscriptions: PushSubscriptionRecord[];
    sender: Sender;
    ledger?: NotificationDeliveryLedgerPort;
    job?: NotificationQueueRecord;
  }
): Promise<WorkerRun> {
  const clock = () => new Date(options.clockMs);
  const job = options.job ?? (await backend.stored());
  const updates: Array<Partial<NotificationQueueRecord>> = [];
  const deactivated: string[] = [];
  const result = await processDueNotificationsBatch({
    jobs: [job],
    subscriptionsByOwner: new Map([[OWNER, byId(options.subscriptions)]]),
    preferencesByOwner: new Map([[OWNER, {
      ...createDefaultNotificationPreferences(OWNER),
      timezone: 'UTC',
      quietHoursEnabled: false,
      weekendNotificationsEnabled: true,
    }]]),
    tasksByOwnerAndId: new Map([[`${OWNER}::${task.id}`, task]]),
    classSessionsByOwner: new Map([[OWNER, []]]),
    sleepSchedulesByOwner: new Map([[OWNER, []]]),
    sleepOverridesByOwner: new Map([[OWNER, []]]),
    now: clock(),
    getClaimTime: clock,
    claimJob: (candidate, claimNow) =>
      backend.store.claimBackgroundJob(candidate, options.workerId, claimNow, LEASE_MS),
    ledger: options.ledger ?? backend.ledger,
    sender: options.sender,
    onUpdateJob: async (claimed, patch) => {
      updates.push(patch);
      await backend.store.applyBackgroundJobUpdate(claimed, patch, clock());
    },
    onDeactivateSubscription: async (sub) => {
      deactivated.push(sub.id);
      await backend.store.deactivateBackgroundSubscription(sub);
    },
  });
  return { result, updates, deactivated };
}

function recordingSender(reply: (sub: { endpoint: string }) => ReturnType<Sender> | Awaited<ReturnType<Sender>>) {
  const sends: string[] = [];
  const sender: Sender = async (sub) => {
    sends.push(sub.endpoint);
    return reply(sub);
  };
  const count = (endpoint: string) => sends.filter((sent) => sent === endpoint).length;
  return { sender, sends, count };
}

const delivered = () => ({ ok: true, statusCode: 201 });

/** A ledger whose `method` fails on its `failingCall`-th call only. */
function failOnce(
  ledger: NotificationDeliveryLedgerPort,
  method: keyof NotificationDeliveryLedgerPort,
  failingCall = 1
) {
  let calls = 0;
  return new Proxy(ledger, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === method) {
        return async (...args: unknown[]) => {
          calls += 1;
          if (calls === failingCall) throw new Error('Delivery ledger unavailable');
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const backends: Array<[string, () => Backend]> = [
  ['memory', () => memoryBackend()],
  ['firestore', firestoreBackend],
  ['rest', restBackend],
  ...(isFirestoreEmulatorConfigured() ? [['emulator', emulatorBackend] as [string, () => Backend]] : []),
];

for (const [name, makeBackend] of backends) {
  test(`[${name}] a reminder more than 30 minutes late is cancelled without sending`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const subs = byId([await backend.addSubscription('a')]);
    const push = recordingSender(delivered);
    const triggerMs = Date.parse(dueJob().triggerAtIso);

    const run = await runWorker(backend, {
      workerId: 'worker-a',
      clockMs: triggerMs + STALE_REMINDER_CUTOFF_MS + 1_000,
      subscriptions: subs,
      sender: push.sender,
    });
    assert.equal(run.result.cancelled, 1);
    assert.deepEqual(push.sends, []);
    const stored = await backend.stored();
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.suppressedReason, STALE_REMINDER_REASON);
    assert.equal(await backend.ledgerRecordCount(), 0);
  });

  test(`[${name}] a reminder just inside the 30-minute window is still sent`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const subs = byId([await backend.addSubscription('a')]);
    const push = recordingSender(delivered);
    const triggerMs = Date.parse(dueJob().triggerAtIso);

    const run = await runWorker(backend, {
      workerId: 'worker-a',
      clockMs: triggerMs + STALE_REMINDER_CUTOFF_MS - 1_000,
      subscriptions: subs,
      sender: push.sender,
    });
    assert.equal(run.result.sent, 1);
    assert.deepEqual(push.sends, subs.map((sub) => sub.endpoint));
    assert.equal((await backend.stored()).status, 'sent');
  });

  test(`[${name}] sends once per device and finalizes the job from the ledger`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const subs = byId([await backend.addSubscription('a'), await backend.addSubscription('b')]);
    const push = recordingSender(delivered);

    const run = await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: subs, sender: push.sender });
    assert.equal(run.result.checked, 1);
    assert.equal(run.result.sent, 1);
    assert.deepEqual(push.sends, subs.map((sub) => sub.endpoint));

    const stored = await backend.stored();
    assert.equal(stored.status, 'sent');
    assert.equal(stored.attempts, 1);
    assert.equal(stored.dispatchLeaseToken, undefined);
    const attempts = await backend.attempts();
    for (const sub of subs) {
      assert.equal(attempts[sub.id]?.state, 'delivered');
      assert.equal(attempts[sub.id]?.attemptNumber, 1);
    }

    // A sent job is never claimed again.
    const again = await runWorker(backend, { workerId: 'worker-b', clockMs: AFTER_LEASE, subscriptions: subs, sender: push.sender });
    assert.equal(again.result.checked, 0);
    assert.equal(push.sends.length, 2);
  });

  test(`[${name}] two workers racing for one job send once per device`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const subs = byId([await backend.addSubscription('a'), await backend.addSubscription('b')]);
    const push = recordingSender(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return delivered();
    });
    const snapshot = await backend.stored();

    const [first, second] = await Promise.all([
      runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: subs, sender: push.sender, job: snapshot }),
      runWorker(backend, { workerId: 'worker-b', clockMs: T0, subscriptions: subs, sender: push.sender, job: snapshot }),
    ]);
    assert.equal(first.result.checked + second.result.checked, 1);
    assert.equal(first.result.sent + second.result.sent, 1);
    assert.deepEqual([...push.sends].sort(), subs.map((sub) => sub.endpoint).sort());
    assert.equal((await backend.stored()).status, 'sent');
  });

  test(`[${name}] a crashed worker's in-flight device becomes unknown, is never resent, and its late response is fenced`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const [first, second] = byId([await backend.addSubscription('a'), await backend.addSubscription('b')]);
    const sends: string[] = [];
    let answerLate!: (result: { ok: boolean; statusCode: number }) => void;
    let markStuck!: () => void;
    const stuck = new Promise<void>((resolve) => { markStuck = resolve; });

    // Worker A delivers to the first device, then hangs on the second past its lease.
    const runA = runWorker(backend, {
      workerId: 'worker-a',
      clockMs: T0,
      subscriptions: [first, second],
      sender: async (sub) => {
        sends.push(sub.endpoint);
        if (sub.endpoint === first.endpoint) return delivered();
        markStuck();
        return new Promise((resolve) => { answerLate = resolve; });
      },
    });
    await stuck;

    // Worker B takes over the expired lease; a device registered since is not
    // added once the reminder has reached a device.
    const third = await backend.addSubscription('c');
    const runB = await runWorker(backend, {
      workerId: 'worker-b',
      clockMs: AFTER_LEASE,
      subscriptions: [first, second, third],
      sender: async (sub) => {
        sends.push(sub.endpoint);
        return delivered();
      },
    });
    assert.equal(runB.result.sent, 1);
    assert.equal((await backend.stored()).status, 'sent');

    // The push service finally answers worker A: nothing is recorded or finalized.
    answerLate({ ok: true, statusCode: 201 });
    const lateA = await runA;
    assert.equal(lateA.result.sent, 0);
    assert.deepEqual(lateA.updates, []);

    assert.deepEqual(sends, [first.endpoint, second.endpoint]);
    const attempts = await backend.attempts();
    assert.equal(attempts[first.id]?.state, 'delivered');
    assert.equal(attempts[second.id]?.state, 'unknown');
    assert.equal(attempts[third.id], undefined);
    assert.equal((await backend.stored()).status, 'sent');
  });

  test(`[${name}] an outcome that could not be recorded is never resent`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const [first, second] = byId([await backend.addSubscription('a'), await backend.addSubscription('b')]);
    const push = recordingSender(delivered);

    // The first push goes out, but recording its outcome fails: the worker stops.
    const runA = await runWorker(backend, {
      workerId: 'worker-a',
      clockMs: T0,
      subscriptions: [first, second],
      sender: push.sender,
      ledger: failOnce(backend.ledger, 'resolveAttempt'),
    });
    assert.equal(runA.result.sent, 0);
    assert.deepEqual(runA.updates, []);
    assert.deepEqual(push.sends, [first.endpoint]);
    assert.equal((await backend.attempts())[first.id]?.state, 'in_flight');

    const runB = await runWorker(backend, { workerId: 'worker-b', clockMs: AFTER_LEASE, subscriptions: [first, second], sender: push.sender });
    assert.equal(runB.result.sent, 1);
    assert.deepEqual(push.sends, [first.endpoint, second.endpoint]);
    const attempts = await backend.attempts();
    assert.equal(attempts[first.id]?.state, 'unknown');
    assert.equal(attempts[second.id]?.state, 'delivered');
  });

  test(`[${name}] once a device has the reminder, recovery does not retry the others`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const [first, second] = byId([await backend.addSubscription('a'), await backend.addSubscription('b')]);
    const push = recordingSender((sub) =>
      sub.endpoint === first.endpoint ? delivered() : { ok: false, statusCode: 503, errorMessage: 'Push service busy' }
    );

    // Worker A records both outcomes, then fails reading the ledger to finalize.
    const runA = await runWorker(backend, {
      workerId: 'worker-a',
      clockMs: T0,
      subscriptions: [first, second],
      sender: push.sender,
      ledger: failOnce(backend.ledger, 'listAttempts', 3),
    });
    assert.deepEqual(runA.updates, []);
    assert.equal((await backend.attempts())[second.id]?.state, 'rejected');

    const runB = await runWorker(backend, { workerId: 'worker-b', clockMs: AFTER_LEASE, subscriptions: [first, second], sender: push.sender });
    assert.equal(runB.result.sent, 1);
    assert.deepEqual(push.sends, [first.endpoint, second.endpoint]);
    assert.equal((await backend.stored()).status, 'sent');
  });

  test(`[${name}] nothing is sent unless the in-flight claim was saved first`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const subs = byId([await backend.addSubscription('a'), await backend.addSubscription('b')]);
    const push = recordingSender(delivered);

    const runA = await runWorker(backend, {
      workerId: 'worker-a',
      clockMs: T0,
      subscriptions: subs,
      sender: push.sender,
      ledger: failOnce(backend.ledger, 'claimAttempt'),
    });
    assert.equal(runA.result.checked, 1);
    assert.deepEqual(push.sends, []);
    assert.deepEqual(runA.updates, []);

    // The job waits for its lease to expire, then the next owner sends it.
    const early = await runWorker(backend, { workerId: 'worker-b', clockMs: T0 + 1_000, subscriptions: subs, sender: push.sender });
    assert.equal(early.result.checked, 0);
    const runB = await runWorker(backend, { workerId: 'worker-b', clockMs: AFTER_LEASE, subscriptions: subs, sender: push.sender });
    assert.equal(runB.result.sent, 1);
    assert.deepEqual(push.sends, subs.map((sub) => sub.endpoint));
  });

  test(`[${name}] retries only the retryable device, never the ambiguous one`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const [first, second] = byId([await backend.addSubscription('a'), await backend.addSubscription('b')]);
    const push = recordingSender((sub) => {
      if (sub.endpoint === first.endpoint) throw new Error('socket hang up');
      return { ok: false, statusCode: 503, errorMessage: 'Push service busy' };
    });

    const run1 = await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: [first, second], sender: push.sender });
    assert.equal(run1.result.deferred, 1);
    const scheduled = await backend.stored();
    assert.equal(scheduled.status, 'scheduled');
    assert.equal(scheduled.attempts, 1);
    assert.equal(scheduled.triggerAtIso, new Date(T0 + 120_000).toISOString());
    assert.equal(scheduled.dispatchLeaseToken, undefined);

    const early = await runWorker(backend, { workerId: 'worker-b', clockMs: T0 + 60_000, subscriptions: [first, second], sender: push.sender });
    assert.equal(early.result.checked, 0);

    const retry = recordingSender(delivered);
    const run2 = await runWorker(backend, { workerId: 'worker-b', clockMs: T0 + 180_000, subscriptions: [first, second], sender: retry.sender });
    assert.equal(run2.result.sent, 1);
    assert.deepEqual(retry.sends, [second.endpoint]);
    const attempts = await backend.attempts();
    assert.equal(attempts[first.id]?.state, 'unknown');
    assert.equal(attempts[first.id]?.attemptNumber, 1);
    assert.equal(attempts[second.id]?.state, 'delivered');
    assert.equal(attempts[second.id]?.attemptNumber, 2);
    assert.equal((await backend.stored()).attempts, 2);
  });

  test(`[${name}] deactivates a gone subscription only after its rejection is committed`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const [first, second] = byId([await backend.addSubscription('a'), await backend.addSubscription('b')]);
    const push = recordingSender((sub) =>
      sub.endpoint === second.endpoint ? { ok: false, statusCode: 410, errorMessage: 'Gone' } : delivered()
    );

    const run = await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: [first, second], sender: push.sender });
    assert.equal(run.result.sent, 1);
    assert.equal(run.result.expiredSubscriptionsRemoved, 1);
    assert.deepEqual(run.deactivated, [second.id]);
    const rejected = (await backend.attempts())[second.id];
    assert.equal(rejected?.state, 'rejected');
    assert.equal(rejected?.retryable, false);
    assert.equal(rejected?.httpStatus, 410);
    assert.equal(await backend.isSubscriptionActive(second.id), false);
    assert.equal(await backend.isSubscriptionActive(first.id), true);
  });

  test(`[${name}] a 410 whose rejection could not be recorded does not deactivate the device`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const sub = await backend.addSubscription('a');
    const push = recordingSender(() => ({ ok: false, statusCode: 410, errorMessage: 'Gone' }));

    const run = await runWorker(backend, {
      workerId: 'worker-a',
      clockMs: T0,
      subscriptions: [sub],
      sender: push.sender,
      ledger: failOnce(backend.ledger, 'resolveAttempt'),
    });
    assert.deepEqual(run.deactivated, []);
    assert.equal(run.result.expiredSubscriptionsRemoved, 0);
    assert.equal(await backend.isSubscriptionActive(sub.id), true);
    assert.deepEqual(run.updates, []);
  });

  test(`[${name}] a subscription re-registered since the snapshot stays active after a 410`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const current = await backend.addSubscription('a');
    // The worker read the device before it registered new keys.
    const staleSnapshot = { ...current, keys: { p256dh: 'old-p256dh', auth: 'old-auth' } };
    const push = recordingSender(() => ({ ok: false, statusCode: 410, errorMessage: 'Gone' }));

    const run = await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: [staleSnapshot], sender: push.sender });
    assert.deepEqual(run.deactivated, [current.id]);
    assert.equal(await backend.isSubscriptionActive(current.id), true);
    assert.equal(run.result.failed, 1);
    assert.equal((await backend.stored()).status, 'failed');
  });

  test(`[${name}] a device deactivated during a retry is recorded without being sent`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const [first, second] = byId([await backend.addSubscription('a'), await backend.addSubscription('b')]);
    const busy = recordingSender(() => ({ ok: false, statusCode: 503, errorMessage: 'Push service busy' }));
    await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: [first, second], sender: busy.sender });

    const retry = recordingSender(delivered);
    const run2 = await runWorker(backend, {
      workerId: 'worker-b',
      clockMs: T0 + 180_000,
      subscriptions: [first, { ...second, active: false }],
      sender: retry.sender,
    });
    assert.equal(run2.result.sent, 1);
    assert.deepEqual(retry.sends, [first.endpoint]);
    const inactive = (await backend.attempts())[second.id];
    assert.equal(inactive?.state, 'rejected');
    assert.equal(inactive?.errorCode, 'subscription_inactive');
    assert.equal(inactive?.retryable, false);
  });

  test(`[${name}] a device registered before any delivery joins the retry`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const first = await backend.addSubscription('a');
    const busy = recordingSender(() => ({ ok: false, statusCode: 503, errorMessage: 'Push service busy' }));
    await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: [first], sender: busy.sender });

    const added = await backend.addSubscription('c');
    const retry = recordingSender(delivered);
    const run2 = await runWorker(backend, { workerId: 'worker-b', clockMs: T0 + 180_000, subscriptions: [first, added], sender: retry.sender });
    assert.equal(run2.result.sent, 1);
    assert.equal(retry.count(first.endpoint), 1);
    assert.equal(retry.count(added.endpoint), 1);
    const attempts = await backend.attempts();
    assert.equal(attempts[added.id]?.state, 'delivered');
    assert.equal(attempts[added.id]?.attemptNumber, 1);
  });

  test(`[${name}] a legacy job without a delivery cycle is cancelled without sending`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    await backend.patchStored({ dispatchGeneration: undefined, dispatchCycleId: undefined });
    const sub = await backend.addSubscription('a');
    const push = recordingSender(delivered);

    const run = await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: [sub], sender: push.sender });
    assert.equal(run.result.cancelled, 1);
    assert.deepEqual(push.sends, []);
    assert.equal((await backend.stored()).status, 'cancelled');
    assert.equal(await backend.ledgerRecordCount(), 0);
  });

  test(`[${name}] a cycle leased by a dispatcher without a ledger is failed without sending`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    await backend.patchStored({
      dispatchLeaseOwner: 'pre-ledger-worker',
      dispatchLeaseToken: 'pre-ledger-lease',
      dispatchLeaseExpiresAtIso: new Date(T0 - 1_000).toISOString(),
    });
    const sub = await backend.addSubscription('a');
    const push = recordingSender(delivered);

    const run = await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: [sub], sender: push.sender });
    assert.equal(run.result.failed, 1);
    assert.deepEqual(push.sends, []);
    assert.equal((await backend.stored()).status, 'failed');
    assert.equal(await backend.ledgerRecordCount(), 0);
  });

  test(`[${name}] a retry with no delivery history is failed without sending`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob({ attempts: 1 }));
    const sub = await backend.addSubscription('a');
    const push = recordingSender(delivered);

    const run = await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: [sub], sender: push.sender });
    assert.equal(run.result.failed, 1);
    assert.deepEqual(push.sends, []);
    assert.equal((await backend.stored()).status, 'failed');
  });

  test(`[${name}] a job with no active device fails without a ledger cycle`, async () => {
    const backend = makeBackend();
    await backend.queue(dueJob());
    const push = recordingSender(delivered);

    const run = await runWorker(backend, { workerId: 'worker-a', clockMs: T0, subscriptions: [], sender: push.sender });
    assert.equal(run.result.failed, 1);
    assert.deepEqual(push.sends, []);
    const stored = await backend.stored();
    assert.equal(stored.status, 'failed');
    assert.equal(stored.attempts, 1);
  });
}

test('[memory] after a restart, an in-flight attempt from the runtime cache becomes unknown and is not resent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paceflow-ledger-'));
  const cachePath = path.join(dir, 'notification-runtime.json');
  try {
    const before = memoryBackend(new InMemoryNotificationStore(cachePath));
    await before.queue(dueJob());
    const [first, second] = byId([await before.addSubscription('a'), await before.addSubscription('b')]);
    const sends: string[] = [];
    let markStuck!: () => void;
    const stuck = new Promise<void>((resolve) => { markStuck = resolve; });
    // The process stops while the second push is in flight: it never answers.
    void runWorker(before, {
      workerId: 'worker-a',
      clockMs: T0,
      subscriptions: [first, second],
      sender: async (sub) => {
        sends.push(sub.endpoint);
        if (sub.endpoint === first.endpoint) return delivered();
        markStuck();
        return new Promise(() => {});
      },
    });
    await stuck;

    const after = memoryBackend(new InMemoryNotificationStore(cachePath));
    const run = await runWorker(after, {
      workerId: 'worker-b',
      clockMs: AFTER_LEASE,
      subscriptions: [first, second],
      sender: async (sub) => {
        sends.push(sub.endpoint);
        return delivered();
      },
    });
    assert.equal(run.result.sent, 1);
    assert.deepEqual(sends, [first.endpoint, second.endpoint]);
    const attempts = await after.attempts();
    assert.equal(attempts[first.id]?.state, 'delivered');
    assert.equal(attempts[second.id]?.state, 'unknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('[rest] without Firestore Admin, the ledger is the process-local mirror', () => {
  const { store, mirror } = createFirestoreStoreForTests(null);
  assert.equal(store.getDeliveryLedger(), mirror.getDeliveryLedger());
});

test('the dispatcher refuses to run without a lease claim or a delivery ledger', async () => {
  const backend = memoryBackend();
  const job = await backend.queue(dueJob());
  const sub = await backend.addSubscription('a');
  const push = recordingSender(delivered);
  const base = {
    jobs: [job],
    subscriptionsByOwner: new Map([[OWNER, [sub]]]),
    preferencesByOwner: new Map(),
    tasksByOwnerAndId: new Map([[`${OWNER}::${task.id}`, task]]),
    now: new Date(T0),
    sender: push.sender,
    onUpdateJob: async () => {},
    onDeactivateSubscription: async () => {},
  };
  const withoutLedger = await processDueNotificationsBatch({
    ...base,
    claimJob: (candidate, claimNow) => backend.store.claimBackgroundJob(candidate, 'worker-a', claimNow, LEASE_MS),
    ledger: undefined as unknown as NotificationDeliveryLedgerPort,
  });
  const withoutClaim = await processDueNotificationsBatch({
    ...base,
    claimJob: undefined as unknown as ProcessDueContext['claimJob'],
    ledger: backend.ledger,
  });
  for (const result of [withoutLedger, withoutClaim]) {
    assert.equal(result.checked, 0);
    assert.equal(result.sent, 0);
  }
  assert.deepEqual(push.sends, []);
  assert.equal((await backend.stored()).dispatchLeaseToken, undefined);
});
