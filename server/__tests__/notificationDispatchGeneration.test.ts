import assert from 'node:assert/strict';
import test from 'node:test';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import {
  FirestoreNotificationStore,
  InMemoryNotificationStore,
} from '../notifications/notificationStore.ts';
import { isValidDispatchCycleId } from '../notifications/notificationDeliveryLedger.ts';
import type { NotificationQueueRecord } from '../notifications/notificationScheduler.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';

const authUser = {
  uid: 'dispatch-generation-test-user',
  idToken: 'test-token',
} as AuthenticatedFirebaseUser;

type QueueInput = Omit<NotificationQueueRecord, 'createdAtIso' | 'updatedAtIso'>;

function snoozeJob(overrides: Partial<QueueInput> = {}): QueueInput {
  return {
    id: 'ntf_generation_snooze',
    ownerId: authUser.uid,
    taskId: 'task-1',
    taskTitle: 'Test task',
    type: 'rescheduled_reminder',
    idempotencyKey: `${authUser.uid}::task-1::rev1::snooze::ntf_origin`,
    scheduleRevision: 1,
    dayDate: '2026-12-17',
    scheduledTime: '09:10',
    triggerAtIso: '2026-12-17T03:10:00.000Z',
    title: 'Snoozed Reminder: Test task',
    body: 'Ready to start?',
    status: 'snoozed',
    attempts: 0,
    actionTaken: 'snooze_10',
    ...overrides,
  };
}

async function stored(store: InMemoryNotificationStore, id: string) {
  return (await store.listQueue(authUser)).find((item) => item.id === id);
}

const FOREIGN_CYCLE_ID = 'abcdef01-2345-4678-89ab-cdef01234567';

// ---------------------------------------------------------------------------
// In-memory queue store
// ---------------------------------------------------------------------------

test('a new queue job starts cycle 1 with a fresh cycle id; callers cannot choose either', async () => {
  const store = new InMemoryNotificationStore();
  const saved = await store.createOrUpdateQueueItem(
    authUser,
    snoozeJob({ dispatchGeneration: 7, dispatchCycleId: FOREIGN_CYCLE_ID })
  );
  assert.equal(saved.dispatchGeneration, 1);
  assert.ok(isValidDispatchCycleId(saved.dispatchCycleId));
  assert.notEqual(saved.dispatchCycleId, FOREIGN_CYCLE_ID);
  assert.equal((await stored(store, saved.id))?.dispatchCycleId, saved.dispatchCycleId);
});

test('snoozing the same notification twice rewrites the same document into new cycles', async () => {
  const store = new InMemoryNotificationStore();
  const first = await store.createOrUpdateQueueItem(authUser, snoozeJob());
  assert.equal(first.dispatchGeneration, 1);

  // Delivered and marked sent in cycle 1.
  const sent = await store.createOrUpdateQueueItem(authUser, { ...first, status: 'sent', attempts: 1 });
  assert.equal(sent.dispatchGeneration, 1);
  assert.equal(sent.dispatchCycleId, first.dispatchCycleId);

  // Snoozed again from the same origin: same key, same document, new trigger.
  const second = await store.createOrUpdateQueueItem(authUser, snoozeJob({
    triggerAtIso: '2026-12-17T03:25:00.000Z',
    scheduledTime: '09:25',
    // A caller spreading the old record must not keep cycle 1.
    dispatchGeneration: 1,
    dispatchCycleId: first.dispatchCycleId,
  }));
  assert.equal(second.id, first.id);
  assert.equal(second.dispatchGeneration, 2);
  assert.ok(isValidDispatchCycleId(second.dispatchCycleId));
  assert.notEqual(second.dispatchCycleId, first.dispatchCycleId);

  // Snoozing again before it fires, to a later time, is a third cycle.
  const third = await store.createOrUpdateQueueItem(authUser, {
    ...second,
    triggerAtIso: '2026-12-17T03:40:00.000Z',
  });
  assert.equal(third.dispatchGeneration, 3);
  assert.notEqual(third.dispatchCycleId, second.dispatchCycleId);
});

test('action markers, dismissal counts and cancellation keep the current cycle', async () => {
  const store = new InMemoryNotificationStore();
  const job = await store.createOrUpdateQueueItem(authUser, snoozeJob({ status: 'scheduled' }));
  const sent = await store.createOrUpdateQueueItem(authUser, { ...job, status: 'sent', attempts: 1 });
  for (const rewrite of [
    { ...sent, actionTaken: 'start' as const },
    { ...sent, dismissalCount: 1 },
    { ...sent, status: 'cancelled' as const, triggerAtIso: '2026-12-17T05:00:00.000Z' },
  ]) {
    const saved = await store.createOrUpdateQueueItem(authUser, rewrite);
    assert.equal(saved.dispatchGeneration, 1);
    assert.equal(saved.dispatchCycleId, job.dispatchCycleId);
  }
});

test('a dispatch retry stays in the same cycle even if the patch names another', async () => {
  const store = new InMemoryNotificationStore();
  const job = await store.createOrUpdateQueueItem(authUser, snoozeJob({
    status: 'scheduled',
    triggerAtIso: '2026-12-17T03:00:00.000Z',
  }));
  const now = new Date('2026-12-17T03:00:30.000Z');
  const claimed = await store.claimBackgroundJob(job, 'worker-a', now, 90_000);
  assert.ok(claimed);
  await store.applyBackgroundJobUpdate(claimed, {
    status: 'scheduled',
    attempts: 1,
    triggerAtIso: '2026-12-17T03:02:30.000Z',
    lastError: 'Push status 503',
    dispatchGeneration: 9,
    dispatchCycleId: FOREIGN_CYCLE_ID,
    ledgerDispatchCycleId: undefined,
  }, now);
  const after = await stored(store, job.id);
  assert.equal(after?.attempts, 1);
  assert.equal(after?.triggerAtIso, '2026-12-17T03:02:30.000Z');
  assert.equal(after?.dispatchGeneration, 1);
  assert.equal(after?.dispatchCycleId, job.dispatchCycleId);
  // The patch cannot clear the ledger claim marker either.
  assert.equal(after?.ledgerDispatchCycleId, job.dispatchCycleId);
});

test('a worker from the previous cycle cannot renew, update or finalize the new one', async () => {
  const store = new InMemoryNotificationStore();
  const job = await store.createOrUpdateQueueItem(authUser, snoozeJob({
    status: 'scheduled',
    triggerAtIso: '2026-12-17T03:00:00.000Z',
  }));
  const now = new Date('2026-12-17T03:00:30.000Z');
  const stale = await store.claimBackgroundJob(job, 'worker-a', now, 90_000);
  assert.ok(stale);

  // While worker A is still sending, the user snoozes: same document, new cycle.
  const snoozed = await store.createOrUpdateQueueItem(authUser, snoozeJob({
    triggerAtIso: '2026-12-17T03:00:40.000Z',
  }));
  assert.equal(snoozed.dispatchGeneration, 2);
  // Starting a new cycle dropped worker A's lease.
  assert.equal((await stored(store, job.id) as unknown as Record<string, unknown>).dispatchLeaseToken, undefined);

  assert.equal(await store.renewBackgroundJobLease(stale, 'worker-a', now, 90_000), false);
  await store.applyBackgroundJobUpdate(stale, { status: 'sent', attempts: 1 }, now);
  assert.equal((await stored(store, job.id))?.status, 'snoozed');
  // A claim with the old cycle's copy is refused even once the new cycle is due.
  const later = new Date('2026-12-17T03:01:00.000Z');
  assert.equal(await store.claimBackgroundJob({ ...stale, triggerAtIso: snoozed.triggerAtIso }, 'worker-a', later, 90_000), null);

  // Even if worker A's token were somehow back on the record, the cycle fence holds.
  await store.mirrorQueueItem(
    authUser,
    { ...snoozed, dispatchLeaseOwner: 'worker-a', dispatchLeaseToken: stale.dispatchLeaseToken, dispatchLeaseExpiresAtIso: '2026-12-17T03:10:00.000Z' } as QueueInput,
    { dispatchGeneration: snoozed.dispatchGeneration, dispatchCycleId: snoozed.dispatchCycleId }
  );
  assert.equal(await store.renewBackgroundJobLease(stale, 'worker-a', later, 90_000), false);
  await store.applyBackgroundJobUpdate(stale, { status: 'sent', attempts: 1 }, later);
  assert.equal((await stored(store, job.id))?.status, 'snoozed');
});

test('the current cycle\'s worker still renews and finalizes normally', async () => {
  const store = new InMemoryNotificationStore();
  await store.createOrUpdateQueueItem(authUser, snoozeJob({ status: 'scheduled', triggerAtIso: '2026-12-17T03:00:00.000Z' }));
  const snoozed = await store.createOrUpdateQueueItem(authUser, snoozeJob({ triggerAtIso: '2026-12-17T03:00:40.000Z' }));
  const now = new Date('2026-12-17T03:01:00.000Z');
  const current = await store.claimBackgroundJob(snoozed, 'worker-b', now, 90_000);
  assert.ok(current);
  assert.equal(await store.renewBackgroundJobLease(current, 'worker-b', now, 90_000), true);
  await store.applyBackgroundJobUpdate(current, { status: 'sent', attempts: 1 }, now);
  assert.equal((await stored(store, snoozed.id))?.status, 'sent');
});

test('the ledger claim stamps its cycle, and rewrites cannot plant or erase the marker', async () => {
  const store = new InMemoryNotificationStore();
  const job = await store.createOrUpdateQueueItem(authUser, snoozeJob({ status: 'scheduled', triggerAtIso: '2026-12-17T03:00:00.000Z' }));
  assert.equal(job.ledgerDispatchCycleId, undefined);
  // A caller cannot plant a marker, not even one naming the current cycle.
  const planted = await store.createOrUpdateQueueItem(authUser, { ...job, ledgerDispatchCycleId: job.dispatchCycleId });
  assert.equal(planted.ledgerDispatchCycleId, undefined);

  const claimed = await store.claimBackgroundJob(job, 'worker-a', new Date('2026-12-17T03:00:30.000Z'), 90_000);
  assert.ok(claimed);
  assert.equal(claimed.ledgerDispatchCycleId, job.dispatchCycleId);
  assert.equal((await stored(store, job.id))?.ledgerDispatchCycleId, job.dispatchCycleId);

  // A caller spreading an older record (without the marker) cannot erase it.
  const marked = await store.createOrUpdateQueueItem(authUser, { ...job, actionTaken: 'start' });
  assert.equal(marked.ledgerDispatchCycleId, job.dispatchCycleId);
  // A new cycle keeps the old marker, which no longer names the current cycle.
  const resnoozed = await store.createOrUpdateQueueItem(authUser, snoozeJob({ triggerAtIso: '2026-12-17T04:00:00.000Z' }));
  assert.equal(resnoozed.ledgerDispatchCycleId, job.dispatchCycleId);
  assert.notEqual(resnoozed.dispatchCycleId, job.dispatchCycleId);
  // ...and the new cycle is claimed and marked afresh.
  const reclaimed = await store.claimBackgroundJob(resnoozed, 'worker-a', new Date('2026-12-17T04:00:30.000Z'), 90_000);
  assert.equal(reclaimed?.ledgerDispatchCycleId, resnoozed.dispatchCycleId);
});

test('legacy jobs are leased by the claim but never marked for the ledger', async () => {
  const store = new InMemoryNotificationStore();
  const job = await store.createOrUpdateQueueItem(authUser, snoozeJob({ status: 'scheduled', triggerAtIso: '2026-12-17T03:00:00.000Z' }));
  const legacy = { ...job, dispatchGeneration: undefined, dispatchCycleId: undefined };
  await store.restoreQueueItem(authUser, legacy, legacy);
  const claimed = await store.claimBackgroundJob(legacy, 'worker-a', new Date('2026-12-17T03:00:30.000Z'), 90_000);
  assert.ok(claimed?.dispatchLeaseToken);
  assert.equal(claimed?.ledgerDispatchCycleId, undefined);
  assert.equal((await stored(store, job.id))?.ledgerDispatchCycleId, undefined);
});

test('legacy jobs stay legacy until a rewrite starts a new cycle', async () => {
  const store = new InMemoryNotificationStore();
  const created = await store.createOrUpdateQueueItem(authUser, snoozeJob({ status: 'sent', attempts: 1 }));
  // Simulate a record written before dispatch cycles existed.
  await store.mirrorQueueItem(authUser, created, {});
  const legacy = await stored(store, created.id);
  assert.equal(legacy?.dispatchGeneration, undefined);
  assert.equal(legacy?.dispatchCycleId, undefined);

  const marked = await store.createOrUpdateQueueItem(authUser, { ...created, actionTaken: 'start' });
  assert.equal('dispatchGeneration' in marked, false);
  assert.equal('dispatchCycleId' in marked, false);

  const resnoozed = await store.createOrUpdateQueueItem(authUser, snoozeJob({ triggerAtIso: '2026-12-17T04:00:00.000Z' }));
  assert.equal(resnoozed.dispatchGeneration, 1);
  assert.ok(isValidDispatchCycleId(resnoozed.dispatchCycleId));
});

test('queue sync stamps new jobs with cycle 1 and never advances existing ones', async () => {
  const store = new InMemoryNotificationStore();
  const expected = {
    ...snoozeJob({ status: 'scheduled', type: 'task_starting', actionTaken: undefined }),
    idempotencyKey: `${authUser.uid}::task-1::rev1::task_starting::2026-12-17::09:00`,
  };
  const { id: _id, ...item } = expected;
  const tasks = [{
    id: 'task-1',
    title: 'Test task',
    dayDate: '2026-12-17',
    scheduledTime: '09:00',
    scheduleRevision: 1,
  }] as unknown as Parameters<InMemoryNotificationStore['syncQueueForUser']>[3];

  await store.syncQueueForUser(authUser, [item], [], tasks);
  const [created] = await store.listQueue(authUser);
  assert.equal(created.dispatchGeneration, 1);
  assert.ok(isValidDispatchCycleId(created.dispatchCycleId));

  await store.syncQueueForUser(authUser, [{ ...item, triggerAtIso: '2026-12-17T03:01:00.000Z' }], [], tasks);
  const [resynced] = await store.listQueue(authUser);
  assert.equal(resynced.triggerAtIso, '2026-12-17T03:01:00.000Z');
  assert.equal(resynced.dispatchGeneration, 1);
  assert.equal(resynced.dispatchCycleId, created.dispatchCycleId);
});

// ---------------------------------------------------------------------------
// Firestore Admin queue store, against a fake that models what matters here:
// atomic transactions (no writes on failure), merge writes, FieldValue.delete,
// and parent deletion that leaves subcollection documents behind.
// ---------------------------------------------------------------------------

type Doc = Record<string, unknown>;

function isFieldValue(value: unknown): value is FieldValue {
  return value instanceof FieldValue;
}

function applyWrite(current: Doc | undefined, patch: Doc, nowIso: string): Doc {
  const next: Doc = { ...(current ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (isFieldValue(value)) {
      if (value.isEqual(FieldValue.delete())) delete next[key];
      else next[key] = nowIso; // serverTimestamp
    } else {
      next[key] = value;
    }
  }
  return next;
}

function createFakeAdminDb() {
  const documents = new Map<string, Doc>();
  let failNextTransaction = false;
  let tail = Promise.resolve();
  const nowIso = '2026-12-17T00:00:00.000Z';

  const db = {
    doc: (path: string) => ({ path }),
    async runTransaction<T>(callback: (transaction: unknown) => Promise<T>): Promise<T> {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        if (failNextTransaction) {
          failNextTransaction = false;
          throw new Error('Firestore unavailable');
        }
        const writes: Array<() => void> = [];
        const transaction = {
          get: async (ref: { path: string }) => {
            const data = documents.get(ref.path);
            return { exists: Boolean(data), data: () => (data ? { ...data } : undefined) };
          },
          set: (ref: { path: string }, data: Doc, options?: { merge?: boolean }) => {
            writes.push(() => {
              const base = options?.merge ? documents.get(ref.path) : undefined;
              documents.set(ref.path, applyWrite(base, data, nowIso));
            });
          },
          update: (ref: { path: string }, patch: Doc) => {
            writes.push(() => {
              const current = documents.get(ref.path);
              if (!current) throw new Error('Document does not exist');
              documents.set(ref.path, applyWrite(current, patch, nowIso));
            });
          },
        };
        const result = await callback(transaction);
        for (const write of writes) write();
        return result;
      } finally {
        release();
      }
    },
  };
  return {
    db: db as unknown as Firestore,
    documents,
    failNextTransaction: () => { failNextTransaction = true; },
  };
}

function createFirestoreStore(db: Firestore) {
  const mirror = new InMemoryNotificationStore();
  const store = Object.create(FirestoreNotificationStore.prototype) as FirestoreNotificationStore;
  Object.defineProperty(store, 'adminDb', { value: db });
  Object.defineProperty(store, 'runtimeMirror', { value: mirror });
  return { store, mirror };
}

const queuePath = (id: string) => `users/${authUser.uid}/notificationQueue/${id}`;

async function claimedFromFirestore(
  store: FirestoreNotificationStore,
  documents: Map<string, Doc>,
  id: string,
  workerId: string,
  now: Date
) {
  const job = { ...documents.get(queuePath(id)), id, ownerId: authUser.uid } as unknown as NotificationQueueRecord;
  return store.claimBackgroundJob(job, workerId, now, 90_000);
}

test('[firestore] upsert stamps new documents and starts a new cycle on snooze, dropping the old lease', async () => {
  const { db, documents } = createFakeAdminDb();
  const { store, mirror } = createFirestoreStore(db);
  const created = await store.createOrUpdateQueueItem(authUser, snoozeJob({
    status: 'scheduled',
    triggerAtIso: '2026-12-17T03:00:00.000Z',
    dispatchGeneration: 5,
    dispatchCycleId: FOREIGN_CYCLE_ID,
  }));
  const doc1 = documents.get(queuePath(created.id))!;
  assert.equal(doc1.dispatchGeneration, 1);
  assert.ok(isValidDispatchCycleId(doc1.dispatchCycleId));
  assert.notEqual(doc1.dispatchCycleId, FOREIGN_CYCLE_ID);
  // The mirror holds the committed cycle, not its own guess.
  assert.equal(created.dispatchCycleId, doc1.dispatchCycleId);
  assert.equal((await mirror.getNotificationById(authUser, created.id))?.dispatchCycleId, doc1.dispatchCycleId);

  const claim = await claimedFromFirestore(store, documents, created.id, 'worker-a', new Date('2026-12-17T03:00:30.000Z'));
  assert.ok(claim);
  assert.equal(claim.ledgerDispatchCycleId, doc1.dispatchCycleId);
  assert.equal(documents.get(queuePath(created.id))!.ledgerDispatchCycleId, doc1.dispatchCycleId);

  const snoozed = await store.createOrUpdateQueueItem(authUser, snoozeJob({ triggerAtIso: '2026-12-17T03:00:40.000Z' }));
  const doc2 = documents.get(queuePath(created.id))!;
  assert.equal(doc2.dispatchGeneration, 2);
  assert.ok(isValidDispatchCycleId(doc2.dispatchCycleId));
  assert.notEqual(doc2.dispatchCycleId, doc1.dispatchCycleId);
  assert.equal('dispatchLeaseToken' in doc2, false);
  assert.equal('dispatchLeaseOwner' in doc2, false);
  assert.equal('dispatchLeaseExpiresAtIso' in doc2, false);
  // The marker names the old cycle only.
  assert.equal(doc2.ledgerDispatchCycleId, doc1.dispatchCycleId);
  assert.equal(snoozed.dispatchCycleId, doc2.dispatchCycleId);
  assert.equal((await mirror.getNotificationById(authUser, created.id))?.dispatchGeneration, 2);

  // A same-cycle rewrite keeps generation, cycle id and marker.
  await store.createOrUpdateQueueItem(authUser, { ...snoozed, actionTaken: 'start' });
  const doc3 = documents.get(queuePath(created.id))!;
  assert.equal(doc3.dispatchGeneration, 2);
  assert.equal(doc3.dispatchCycleId, doc2.dispatchCycleId);
});

test('[firestore] a cycle leased by a dispatcher without a ledger is claimed but never marked', async () => {
  const { db, documents } = createFakeAdminDb();
  const { store } = createFirestoreStore(db);
  const created = await store.createOrUpdateQueueItem(authUser, snoozeJob({
    status: 'scheduled',
    triggerAtIso: '2026-12-17T03:00:00.000Z',
  }));
  // An older build claimed this cycle (lease fields, no marker) and crashed.
  documents.set(queuePath(created.id), {
    ...documents.get(queuePath(created.id)),
    dispatchLeaseOwner: 'pre-ledger-worker',
    dispatchLeaseToken: 'pre-ledger-lease',
    dispatchLeaseExpiresAtIso: '2026-12-17T03:00:10.000Z',
  });
  const claim = await claimedFromFirestore(store, documents, created.id, 'worker-a', new Date('2026-12-17T03:00:30.000Z'));
  assert.ok(claim?.dispatchLeaseToken);
  assert.notEqual(claim?.ledgerDispatchCycleId, created.dispatchCycleId);
  assert.equal(documents.get(queuePath(created.id))!.ledgerDispatchCycleId, undefined);
  // The ledger refuses the cycle for good.
  const ledger = store.getDeliveryLedger();
  const identity = {
    ownerId: authUser.uid,
    id: created.id,
    idempotencyKey: created.idempotencyKey,
    scheduleRevision: created.scheduleRevision,
    dispatchGeneration: created.dispatchGeneration!,
    dispatchCycleId: created.dispatchCycleId!,
    dispatchLeaseToken: claim!.dispatchLeaseToken,
  };
  assert.equal(await ledger.initializePendingAttempts(identity, ['sub_a'], '2026-12-17T03:00:31.000Z'), false);
});

test('[firestore] a worker from the previous cycle cannot renew, update or finalize the new one', async () => {
  const { db, documents } = createFakeAdminDb();
  const { store } = createFirestoreStore(db);
  const created = await store.createOrUpdateQueueItem(authUser, snoozeJob({
    status: 'scheduled',
    triggerAtIso: '2026-12-17T03:00:00.000Z',
  }));
  const stale = await claimedFromFirestore(store, documents, created.id, 'worker-a', new Date('2026-12-17T03:00:30.000Z'));
  assert.ok(stale);

  await store.createOrUpdateQueueItem(authUser, snoozeJob({ triggerAtIso: '2026-12-17T03:00:40.000Z' }));
  const later = new Date('2026-12-17T03:01:00.000Z');
  const current = await claimedFromFirestore(store, documents, created.id, 'worker-b', later);
  assert.ok(current);

  assert.equal(await store.renewBackgroundJobLease(stale, 'worker-a', later, 90_000), false);
  await store.applyBackgroundJobUpdate(stale, { status: 'sent', attempts: 1 }, later);
  assert.equal(documents.get(queuePath(created.id))!.status, 'snoozed');
  assert.equal(documents.get(queuePath(created.id))!.dispatchLeaseToken, current.dispatchLeaseToken);

  // Even with worker A's token put back on the document, the cycle fence holds.
  const doc = documents.get(queuePath(created.id))!;
  documents.set(queuePath(created.id), {
    ...doc,
    dispatchLeaseOwner: 'worker-a',
    dispatchLeaseToken: stale.dispatchLeaseToken,
    dispatchLeaseExpiresAtIso: '2026-12-17T03:10:00.000Z',
  });
  assert.equal(await store.renewBackgroundJobLease(stale, 'worker-a', later, 90_000), false);
  await store.applyBackgroundJobUpdate(stale, { status: 'sent', attempts: 1 }, later);
  assert.equal(documents.get(queuePath(created.id))!.status, 'snoozed');
  documents.set(queuePath(created.id), doc);

  // The current cycle's worker is unaffected.
  assert.equal(await store.renewBackgroundJobLease(current, 'worker-b', later, 90_000), true);
  await store.applyBackgroundJobUpdate(current, { status: 'sent', attempts: 1 }, later);
  assert.equal(documents.get(queuePath(created.id))!.status, 'sent');
});

test('[firestore] a deleted and recreated document gets a fresh cycle id; old ledger records stay put', async () => {
  const { db, documents } = createFakeAdminDb();
  const { store } = createFirestoreStore(db);
  const first = await store.createOrUpdateQueueItem(authUser, snoozeJob({ status: 'scheduled' }));
  const firstCycle = documents.get(queuePath(first.id))!.dispatchCycleId as string;
  const orphanPath = `${queuePath(first.id)}/deliveryCycles/${firstCycle}/attempts/device-a`;
  const orphan = { subscriptionId: 'device-a', state: 'delivered' };
  documents.set(orphanPath, orphan);

  // The owner deletes the queue document; Firestore keeps its subcollections.
  documents.delete(queuePath(first.id));

  const recreated = await store.createOrUpdateQueueItem(authUser, snoozeJob({ status: 'scheduled' }));
  const doc = documents.get(queuePath(first.id))!;
  assert.equal(recreated.id, first.id);
  assert.equal(doc.dispatchGeneration, 1);
  assert.ok(isValidDispatchCycleId(doc.dispatchCycleId));
  assert.notEqual(doc.dispatchCycleId, firstCycle);
  assert.equal(recreated.dispatchCycleId, doc.dispatchCycleId);
  assert.deepEqual(documents.get(orphanPath), orphan);
});

test('[firestore] a failed upsert transaction leaves the mirror as it was', async () => {
  const { db, documents, failNextTransaction } = createFakeAdminDb();
  const { store, mirror } = createFirestoreStore(db);

  // A brand-new job: nothing is left behind in the mirror.
  failNextTransaction();
  await assert.rejects(() => store.createOrUpdateQueueItem(authUser, snoozeJob()), /Firestore unavailable/);
  assert.equal(await mirror.getNotificationById(authUser, 'ntf_generation_snooze'), null);
  assert.equal(documents.size, 0);

  // An existing job: a failed snooze keeps the committed cycle in the mirror.
  const created = await store.createOrUpdateQueueItem(authUser, snoozeJob());
  const before = await mirror.getNotificationById(authUser, created.id);
  failNextTransaction();
  await assert.rejects(
    () => store.createOrUpdateQueueItem(authUser, snoozeJob({ triggerAtIso: '2026-12-17T04:00:00.000Z' })),
    /Firestore unavailable/
  );
  assert.deepEqual(await mirror.getNotificationById(authUser, created.id), before);
  assert.equal(documents.get(queuePath(created.id))!.dispatchCycleId, before?.dispatchCycleId);
});
