import assert from 'node:assert/strict';
import test from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import {
  FirestoreNotificationStore,
  InMemoryNotificationStore,
} from '../notifications/notificationStore.ts';
import type { NotificationQueueRecord } from '../notifications/notificationScheduler.ts';

interface FakeDocumentReference {
  path: string;
}

function createSharedFakeFirestore(initial: Record<string, unknown>) {
  const documents = new Map<string, Record<string, unknown>>([
    [initial.path as string, initial.data as Record<string, unknown>],
  ]);
  let transactionTail = Promise.resolve();

  const db = {
    doc(path: string): FakeDocumentReference {
      return { path };
    },
    async runTransaction<T>(
      callback: (transaction: {
        get: (ref: FakeDocumentReference) => Promise<{
          exists: boolean;
          data: () => Record<string, unknown> | undefined;
        }>;
        update: (ref: FakeDocumentReference, patch: Record<string, unknown>) => void;
      }) => Promise<T>
    ): Promise<T> {
      const previous = transactionTail;
      let release!: () => void;
      transactionTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        const transaction = {
          get: async (ref: FakeDocumentReference) => {
            const data = documents.get(ref.path);
            return { exists: Boolean(data), data: () => data };
          },
          update: (ref: FakeDocumentReference, patch: Record<string, unknown>) => {
            const current = documents.get(ref.path);
            if (!current) throw new Error('Document does not exist');
            documents.set(ref.path, { ...current, ...patch });
          },
        };
        return await callback(transaction);
      } finally {
        release();
      }
    },
  };

  return { db: db as unknown as Firestore, documents };
}

function createStore(db: Firestore): FirestoreNotificationStore {
  const store = Object.create(FirestoreNotificationStore.prototype) as FirestoreNotificationStore;
  Object.defineProperty(store, 'adminDb', { value: db });
  Object.defineProperty(store, 'runtimeMirror', { value: new InMemoryNotificationStore() });
  return store;
}

const job: NotificationQueueRecord = {
  id: 'ntf_shared_lease_test',
  ownerId: 'shared-lease-user',
  taskId: 'task-1',
  taskTitle: 'Shared lease test',
  type: 'task_starting',
  idempotencyKey: 'shared-lease-idempotency',
  scheduleRevision: 3,
  dayDate: '2026-12-15',
  scheduledTime: '09:00',
  triggerAtIso: '2026-12-15T08:00:00.000Z',
  title: 'Start task',
  body: 'Test push',
  status: 'scheduled',
  attempts: 0,
  createdAtIso: '2026-12-14T00:00:00.000Z',
  updatedAtIso: '2026-12-14T00:00:00.000Z',
};

function createDatabase() {
  return createSharedFakeFirestore({
    path: `users/${job.ownerId}/notificationQueue/${job.id}`,
    data: {
      ownerId: job.ownerId,
      taskId: job.taskId,
      idempotencyKey: job.idempotencyKey,
      scheduleRevision: job.scheduleRevision,
      triggerAtIso: job.triggerAtIso,
      status: job.status,
      attempts: job.attempts,
    },
  });
}

test('separate Firestore-backed workers cannot both claim the same due notification', async () => {
  const { db } = createDatabase();
  const workerA = createStore(db);
  const workerB = createStore(db);
  const now = new Date('2026-12-15T08:01:00.000Z');

  const claims = await Promise.all([
    workerA.claimBackgroundJob(job, 'worker-a', now, 90_000),
    workerB.claimBackgroundJob(job, 'worker-b', now, 90_000),
  ]);

  assert.equal(claims.filter(Boolean).length, 1);
});

test('Firestore claim returns current queue fields instead of a stale worker snapshot', async () => {
  const { db, documents } = createDatabase();
  const path = `users/${job.ownerId}/notificationQueue/${job.id}`;
  documents.set(path, {
    ...documents.get(path),
    taskTitle: 'Current task title',
    title: 'Current notification title',
    body: 'Current notification body',
  });
  const worker = createStore(db);

  const claim = await worker.claimBackgroundJob(
    job,
    'worker-a',
    new Date('2026-12-15T08:01:00.000Z'),
    90_000
  );

  assert.ok(claim);
  assert.equal(claim.taskTitle, 'Current task title');
  assert.equal(claim.title, 'Current notification title');
  assert.equal(claim.body, 'Current notification body');
  assert.ok(claim.dispatchLeaseToken);
});

test('Firestore-backed worker can recover an expired lease and fences the stale worker', async () => {
  const { db, documents } = createDatabase();
  const workerA = createStore(db);
  const workerB = createStore(db);
  const now = new Date('2026-12-15T08:01:00.000Z');

  const staleClaim = await workerA.claimBackgroundJob(job, 'worker-a', now, 1_000);
  assert.ok(staleClaim);

  const currentClaim = await workerB.claimBackgroundJob(
    job,
    'worker-b',
    new Date(now.getTime() + 1_001),
    90_000
  );
  assert.ok(currentClaim);
  assert.notEqual(currentClaim.dispatchLeaseToken, staleClaim.dispatchLeaseToken);

  await workerA.applyBackgroundJobUpdate(staleClaim, {
    status: 'sent',
    sentAtIso: new Date(now.getTime() + 2_000).toISOString(),
  }, new Date(now.getTime() + 2_000));
  const path = `users/${job.ownerId}/notificationQueue/${job.id}`;
  assert.equal(documents.get(path)?.status, 'scheduled');

  await workerB.applyBackgroundJobUpdate(currentClaim, {
    status: 'sent',
    sentAtIso: new Date(now.getTime() + 3_000).toISOString(),
  }, new Date(now.getTime() + 3_000));
  assert.equal(documents.get(path)?.status, 'sent');
});


test('expired Firestore lease cannot write a terminal update before another worker takes over', async () => {
  const { db, documents } = createDatabase();
  const workerA = createStore(db);
  const workerB = createStore(db);
  const now = new Date('2026-12-15T08:01:00.000Z');
  const expiredClaim = await workerA.claimBackgroundJob(job, 'worker-a', now, 1_000);
  assert.ok(expiredClaim);

  await workerA.applyBackgroundJobUpdate(expiredClaim, {
    status: 'sent',
    sentAtIso: new Date(now.getTime() + 1_500).toISOString(),
  }, new Date(now.getTime() + 1_001));

  const path = `users/${job.ownerId}/notificationQueue/${job.id}`;
  assert.equal(documents.get(path)?.status, 'scheduled');

  const recoveredClaim = await workerB.claimBackgroundJob(
    job,
    'worker-b',
    new Date(now.getTime() + 1_002),
    90_000
  );
  assert.ok(recoveredClaim);
});

test('active Firestore lease can be renewed and cannot be resurrected after expiry', async () => {
  const { db, documents } = createDatabase();
  const workerA = createStore(db);
  const workerB = createStore(db);
  const now = new Date('2026-12-15T08:01:00.000Z');
  const claim = await workerA.claimBackgroundJob(job, 'worker-a', now, 1_000);
  assert.ok(claim);

  const renewedAt = new Date(now.getTime() + 500);
  assert.equal(
    await workerA.renewBackgroundJobLease(claim, 'worker-a', renewedAt, 90_000),
    true
  );

  const path = `users/${job.ownerId}/notificationQueue/${job.id}`;
  assert.equal(
    Date.parse(String(documents.get(path)?.dispatchLeaseExpiresAtIso)),
    renewedAt.getTime() + 90_000
  );

  const beforeRenewedExpiry = new Date(renewedAt.getTime() + 89_999);
  assert.equal(
    await workerB.claimBackgroundJob(job, 'worker-b', beforeRenewedExpiry, 90_000),
    null
  );

  const afterRenewedExpiry = new Date(renewedAt.getTime() + 90_001);
  assert.equal(
    await workerA.renewBackgroundJobLease(claim, 'worker-a', afterRenewedExpiry, 90_000),
    false
  );
  assert.ok(
    await workerB.claimBackgroundJob(job, 'worker-b', afterRenewedExpiry, 90_000)
  );
});

test('stale Firestore lease holder cannot renew after another worker takes over', async () => {
  const { db } = createDatabase();
  const workerA = createStore(db);
  const workerB = createStore(db);
  const now = new Date('2026-12-15T08:01:00.000Z');
  const staleClaim = await workerA.claimBackgroundJob(job, 'worker-a', now, 1_000);
  assert.ok(staleClaim);

  const takeoverTime = new Date(now.getTime() + 1_001);
  const currentClaim = await workerB.claimBackgroundJob(job, 'worker-b', takeoverTime, 90_000);
  assert.ok(currentClaim);

  assert.equal(
    await workerA.renewBackgroundJobLease(
      staleClaim,
      'worker-a',
      new Date(takeoverTime.getTime() + 100),
      90_000
    ),
    false
  );
});

test('Firestore worker cannot overwrite a notification cancelled after it was claimed', async () => {
  const { db, documents } = createDatabase();
  const worker = createStore(db);
  const now = new Date('2026-12-15T08:01:00.000Z');
  const claim = await worker.claimBackgroundJob(job, 'worker-a', now, 90_000);
  assert.ok(claim);

  const path = `users/${job.ownerId}/notificationQueue/${job.id}`;
  const current = documents.get(path);
  assert.ok(current);
  documents.set(path, {
    ...current,
    status: 'cancelled',
    lastError: 'Task was cancelled while notification delivery was in progress.',
  });

  await worker.applyBackgroundJobUpdate(claim, {
    status: 'sent',
    sentAtIso: new Date(now.getTime() + 1_000).toISOString(),
  }, new Date(now.getTime() + 1_000));

  assert.equal(documents.get(path)?.status, 'cancelled');
  assert.equal(
    documents.get(path)?.lastError,
    'Task was cancelled while notification delivery was in progress.'
  );
});

test('expired push response cannot deactivate a newer Firestore subscription registration', async () => {
  const ownerId = 'subscription-cleanup-user';
  const subscriptionId = 'sub_cleanup_test';
  const endpoint = 'https://push.example.test/current-device';
  const currentUpdatedAt = new Date('2026-12-16T10:05:00.000Z');
  const path = `users/${ownerId}/pushSubscriptions/${subscriptionId}`;
  const { db, documents } = createSharedFakeFirestore({
    path,
    data: {
      ownerId,
      endpoint,
      keys: { p256dh: 'same-p256dh-key', auth: 'same-auth-key' },
      deviceLabel: 'Renamed device',
      userAgent: 'test',
      active: true,
      updatedAt: currentUpdatedAt,
    },
  });
  const store = createStore(db);
  const staleSnapshot = {
    id: subscriptionId,
    ownerId,
    endpoint,
    keys: { p256dh: 'same-p256dh-key', auth: 'same-auth-key' },
    deviceLabel: 'Old device label',
    userAgent: 'test',
    active: true,
    createdAtIso: '2026-12-15T08:00:00.000Z',
    updatedAtIso: '2026-12-15T08:00:00.000Z',
  };

  await store.deactivateBackgroundSubscription(staleSnapshot);
  assert.equal(
    documents.get(path)?.active,
    true,
    'An expired response from an older registration must not deactivate the current record'
  );

  await store.deactivateBackgroundSubscription({
    ...staleSnapshot,
    deviceLabel: 'Renamed device',
    updatedAtIso: currentUpdatedAt.toISOString(),
  });
  assert.equal(
    documents.get(path)?.active,
    false,
    'The matching current subscription snapshot can still be deactivated'
  );
});
