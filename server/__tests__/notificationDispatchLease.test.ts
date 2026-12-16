import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryNotificationStore } from '../notifications/notificationStore.ts';
import {
  createDefaultNotificationPreferences,
  processDueNotificationsBatch,
  type NotificationQueueRecord,
} from '../notifications/notificationScheduler.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';

const authUser = {
  uid: 'dispatch-lease-test-user',
  idToken: 'test-token',
} as AuthenticatedFirebaseUser;

function createDueJob(): Omit<NotificationQueueRecord, 'createdAtIso' | 'updatedAtIso'> {
  return {
    id: 'ntf_dispatch_lease_test',
    ownerId: authUser.uid,
    taskId: 'task-1',
    taskTitle: 'Test task',
    type: 'task_starting',
    idempotencyKey: 'dispatch-lease-test-idempotency',
    scheduleRevision: 1,
    dayDate: '2026-12-15',
    scheduledTime: '09:00',
    triggerAtIso: '2026-12-15T08:00:00.000Z',
    title: 'Start test task',
    body: 'Test notification',
    status: 'scheduled',
    attempts: 0,
  };
}

test('two workers racing for one due notification produce one successful claim', async () => {
  const store = new InMemoryNotificationStore();
  const now = new Date('2026-12-15T08:01:00.000Z');
  await store.createOrUpdateQueueItem(authUser, createDueJob());

  const claims = await Promise.all([
    store.claimBackgroundJob(
      { ...(await store.getNotificationById(authUser, 'ntf_dispatch_lease_test'))! },
      'worker-a',
      now,
      90_000
    ),
    store.claimBackgroundJob(
      { ...(await store.getNotificationById(authUser, 'ntf_dispatch_lease_test'))! },
      'worker-b',
      now,
      90_000
    ),
  ]);

  assert.equal(claims.filter(Boolean).length, 1);
});

test('in-memory claim rejects stale snapshots after the queued job is revised', async () => {
  const reviseSnapshot: Array<(job: NotificationQueueRecord) => NotificationQueueRecord> = [
    (job) => ({ ...job, idempotencyKey: 'revised-idempotency-key' }),
    (job) => ({ ...job, scheduleRevision: 2 }),
    (job) => ({ ...job, triggerAtIso: '2026-12-15T08:02:00.000Z' }),
  ];

  for (const revise of reviseSnapshot) {
    const store = new InMemoryNotificationStore();
    const now = new Date('2026-12-15T08:03:00.000Z');
    await store.createOrUpdateQueueItem(authUser, createDueJob());
    const staleSnapshot = (await store.getNotificationById(authUser, 'ntf_dispatch_lease_test'))!;
    await store.createOrUpdateQueueItem(authUser, revise(staleSnapshot));

    const claim = await store.claimBackgroundJob(
      staleSnapshot,
      'worker-a',
      now,
      90_000
    );

    assert.equal(claim, null, 'Expected stale notification snapshot to be rejected');
    const current = (await store.getNotificationById(authUser, staleSnapshot.id))!;
    assert.equal(current.dispatchLeaseToken, undefined);
  }
});

test('expired dispatch leases can be recovered by another worker', async () => {
  const store = new InMemoryNotificationStore();
  const now = new Date('2026-12-15T08:01:00.000Z');
  await store.createOrUpdateQueueItem(authUser, createDueJob());
  const job = (await store.getNotificationById(authUser, 'ntf_dispatch_lease_test'))!;

  const first = await store.claimBackgroundJob(job, 'worker-a', now, 1_000);
  assert.ok(first);
  const recovered = await store.claimBackgroundJob(
    job,
    'worker-b',
    new Date(now.getTime() + 1_001),
    90_000
  );

  assert.ok(recovered);
  assert.notEqual(recovered.dispatchLeaseToken, first.dispatchLeaseToken);
});

test('stale worker cannot overwrite state after a newer worker acquires the lease', async () => {
  const store = new InMemoryNotificationStore();
  const now = new Date('2026-12-15T08:01:00.000Z');
  await store.createOrUpdateQueueItem(authUser, createDueJob());
  const job = (await store.getNotificationById(authUser, 'ntf_dispatch_lease_test'))!;

  const stale = await store.claimBackgroundJob(job, 'worker-a', now, 1_000);
  assert.ok(stale);
  const current = await store.claimBackgroundJob(
    job,
    'worker-b',
    new Date(now.getTime() + 1_001),
    90_000
  );
  assert.ok(current);

  await store.applyBackgroundJobUpdate(stale, {
    status: 'sent',
    sentAtIso: new Date(now.getTime() + 2_000).toISOString(),
  }, new Date(now.getTime() + 2_000));
  assert.equal(
    (await store.getNotificationById(authUser, job.id))?.status,
    'scheduled'
  );

  await store.applyBackgroundJobUpdate(current, {
    status: 'sent',
    sentAtIso: new Date(now.getTime() + 3_000).toISOString(),
  }, new Date(now.getTime() + 3_000));
  assert.equal(
    (await store.getNotificationById(authUser, job.id))?.status,
    'sent'
  );
});

test('expired in-memory lease cannot write a terminal update before another worker takes over', async () => {
  const store = new InMemoryNotificationStore();
  const now = new Date('2026-12-15T08:01:00.000Z');
  await store.createOrUpdateQueueItem(authUser, createDueJob());

  const expiredClaim = await store.claimBackgroundJob(
    (await store.getNotificationById(authUser, 'ntf_dispatch_lease_test'))!,
    'worker-a',
    now,
    1_000
  );
  assert.ok(expiredClaim);

  await store.applyBackgroundJobUpdate(expiredClaim, {
    status: 'sent',
    sentAtIso: new Date(now.getTime() + 1_500).toISOString(),
  }, new Date(now.getTime() + 1_001));

  assert.equal(
    (await store.getNotificationById(authUser, expiredClaim.id))?.status,
    'scheduled'
  );

  const recoveredClaim = await store.claimBackgroundJob(
    (await store.getNotificationById(authUser, expiredClaim.id))!,
    'worker-b',
    new Date(now.getTime() + 1_002),
    90_000
  );
  assert.ok(recoveredClaim);
  assert.notEqual(recoveredClaim.dispatchLeaseToken, expiredClaim.dispatchLeaseToken);
});

test('claimed in-memory notification cannot be restored after task cancellation', async () => {
  const store = new InMemoryNotificationStore();
  const now = new Date('2026-12-15T08:01:00.000Z');
  await store.createOrUpdateQueueItem(authUser, createDueJob());
  const queued = (await store.getNotificationById(authUser, 'ntf_dispatch_lease_test'))!;

  const claimed = await store.claimBackgroundJob(queued, 'worker-a', now, 90_000);
  assert.ok(claimed);

  const cancelledCount = await store.cancelTaskNotifications(
    authUser,
    queued.taskId,
    'Task was cancelled while notification delivery was in progress.'
  );
  assert.equal(cancelledCount, 1);
  assert.equal(
    (await store.getNotificationById(authUser, queued.id))?.status,
    'cancelled'
  );

  await store.applyBackgroundJobUpdate(claimed, {
    status: 'sent',
    sentAtIso: new Date(now.getTime() + 1_000).toISOString(),
  }, new Date(now.getTime() + 1_000));

  const afterStaleUpdate = await store.getNotificationById(authUser, queued.id);
  assert.equal(afterStaleUpdate?.status, 'cancelled');
  assert.equal(
    afterStaleUpdate?.lastError,
    'Task was cancelled while notification delivery was in progress.'
  );
});

test('worker stops after lease loss during an in-flight push and skips terminal update', async () => {
  const now = new Date('2026-12-15T08:01:00.000Z');
  const job: NotificationQueueRecord = {
    ...createDueJob(),
    createdAtIso: new Date(now.getTime() - 60_000).toISOString(),
    updatedAtIso: new Date(now.getTime() - 60_000).toISOString(),
  };
  const preferences = createDefaultNotificationPreferences(authUser.uid);
  const subscriptions = ['device-a', 'device-b'].map((id) => ({
    id,
    ownerId: authUser.uid,
    endpoint: `https://push.example.test/${id}`,
    keys: { p256dh: 'test-p256dh-key', auth: 'test-auth-key' },
    deviceLabel: id,
    userAgent: 'test',
    active: true,
    createdAtIso: now.toISOString(),
    updatedAtIso: now.toISOString(),
  }));
  let senderCalls = 0;
  let renewalCalls = 0;
  const updates: Array<Partial<NotificationQueueRecord>> = [];

  const result = await processDueNotificationsBatch({
    jobs: [job],
    subscriptionsByOwner: new Map([[authUser.uid, subscriptions]]),
    preferencesByOwner: new Map([[authUser.uid, preferences]]),
    tasksByOwnerAndId: new Map([[
      `${authUser.uid}::${job.taskId}`,
      {
        id: job.taskId,
        ownerId: authUser.uid,
        title: job.taskTitle,
        dayDate: job.dayDate,
        scheduledTime: '09:00',
        estimatedMinutes: 30,
        isDone: false,
        status: 'pending',
        scheduleRevision: job.scheduleRevision,
      },
    ]]),
    now,
    claimJob: async (candidate) => ({ ...candidate, dispatchLeaseToken: 'test-lease-token' }),
    renewJobLease: async () => {
      renewalCalls += 1;
      return false;
    },
    leaseRenewIntervalMs: 10,
    sender: async () => {
      senderCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { ok: true, statusCode: 201 };
    },
    onUpdateJob: async (_updatedJob, patch) => {
      updates.push(patch);
    },
    onDeactivateSubscription: async () => {},
  });

  assert.ok(renewalCalls > 0, 'Expected the lease heartbeat to run during delivery');
  assert.equal(senderCalls, 1, 'A worker that loses its lease must not send to later devices');
  assert.equal(updates.length, 0, 'A worker that loses its lease must skip terminal queue updates');
  assert.equal(result.checked, 1);
  assert.equal(result.sent, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.deferred, 0);
});

test('worker treats a rejected lease heartbeat as lease loss', async () => {
  const now = new Date('2026-12-15T08:01:00.000Z');
  const job: NotificationQueueRecord = {
    ...createDueJob(),
    createdAtIso: new Date(now.getTime() - 60_000).toISOString(),
    updatedAtIso: new Date(now.getTime() - 60_000).toISOString(),
  };
  const preferences = createDefaultNotificationPreferences(authUser.uid);
  const subscriptions = ['device-a', 'device-b'].map((id) => ({
    id,
    ownerId: authUser.uid,
    endpoint: `https://push.example.test/${id}`,
    keys: { p256dh: 'test-p256dh-key', auth: 'test-auth-key' },
    deviceLabel: id,
    userAgent: 'test',
    active: true,
    createdAtIso: now.toISOString(),
    updatedAtIso: now.toISOString(),
  }));
  let senderCalls = 0;
  let renewalCalls = 0;
  const updates: Array<Partial<NotificationQueueRecord>> = [];

  const result = await processDueNotificationsBatch({
    jobs: [job],
    subscriptionsByOwner: new Map([[authUser.uid, subscriptions]]),
    preferencesByOwner: new Map([[authUser.uid, preferences]]),
    tasksByOwnerAndId: new Map([[
      `${authUser.uid}::${job.taskId}`,
      {
        id: job.taskId,
        ownerId: authUser.uid,
        title: job.taskTitle,
        dayDate: job.dayDate,
        scheduledTime: '09:00',
        estimatedMinutes: 30,
        isDone: false,
        status: 'pending',
        scheduleRevision: job.scheduleRevision,
      },
    ]]),
    now,
    claimJob: async (candidate) => ({ ...candidate, dispatchLeaseToken: 'test-lease-token' }),
    renewJobLease: async () => {
      renewalCalls += 1;
      throw new Error('Firestore lease renewal unavailable');
    },
    leaseRenewIntervalMs: 10,
    sender: async () => {
      senderCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { ok: true, statusCode: 201 };
    },
    onUpdateJob: async (_updatedJob, patch) => {
      updates.push(patch);
    },
    onDeactivateSubscription: async () => {},
  });

  assert.ok(renewalCalls > 0, 'Expected the lease heartbeat to run during delivery');
  assert.equal(senderCalls, 1, 'A worker with a failed heartbeat must not send to later devices');
  assert.equal(updates.length, 0, 'A worker with a failed heartbeat must skip terminal queue updates');
  assert.equal(result.checked, 1);
  assert.equal(result.sent, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.deferred, 0);
});

test('worker does not deactivate an expired subscription after losing its lease during an in-flight push', async () => {
  const now = new Date('2026-12-15T08:01:00.000Z');
  const job: NotificationQueueRecord = {
    ...createDueJob(),
    createdAtIso: new Date(now.getTime() - 60_000).toISOString(),
    updatedAtIso: new Date(now.getTime() - 60_000).toISOString(),
  };
  const preferences = createDefaultNotificationPreferences(authUser.uid);
  const subscriptions = ['device-a', 'device-b'].map((id) => ({
    id,
    ownerId: authUser.uid,
    endpoint: `https://push.example.test/${id}`,
    keys: { p256dh: 'test-p256dh-key', auth: 'test-auth-key' },
    deviceLabel: id,
    userAgent: 'test',
    active: true,
    createdAtIso: now.toISOString(),
    updatedAtIso: now.toISOString(),
  }));
  let senderCalls = 0;
  let renewalCalls = 0;
  let deactivationCalls = 0;
  const updates: Array<Partial<NotificationQueueRecord>> = [];

  const result = await processDueNotificationsBatch({
    jobs: [job],
    subscriptionsByOwner: new Map([[authUser.uid, subscriptions]]),
    preferencesByOwner: new Map([[authUser.uid, preferences]]),
    tasksByOwnerAndId: new Map([[
      `${authUser.uid}::${job.taskId}`,
      {
        id: job.taskId,
        ownerId: authUser.uid,
        title: job.taskTitle,
        dayDate: job.dayDate,
        scheduledTime: '09:00',
        estimatedMinutes: 30,
        isDone: false,
        status: 'pending',
        scheduleRevision: job.scheduleRevision,
      },
    ]]),
    now,
    claimJob: async (candidate) => ({ ...candidate, dispatchLeaseToken: 'test-lease-token' }),
    renewJobLease: async () => {
      renewalCalls += 1;
      return false;
    },
    leaseRenewIntervalMs: 10,
    sender: async () => {
      senderCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { ok: false, statusCode: 410 };
    },
    onUpdateJob: async (_updatedJob, patch) => {
      updates.push(patch);
    },
    onDeactivateSubscription: async () => {
      deactivationCalls += 1;
    },
  });

  assert.ok(renewalCalls > 0, 'Expected the lease heartbeat to run during delivery');
  assert.equal(senderCalls, 1, 'A worker that loses its lease must not send to later devices');
  assert.equal(deactivationCalls, 0, 'A worker that loses its lease must not deactivate subscriptions');
  assert.equal(updates.length, 0, 'A worker that loses its lease must skip terminal queue updates');
  assert.equal(result.expiredSubscriptionsRemoved, 0);
  assert.equal(result.checked, 1);
  assert.equal(result.sent, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.deferred, 0);
});
