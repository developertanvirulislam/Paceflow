import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryNotificationStore } from '../notifications/notificationStore.ts';
import type { NotificationQueueRecord } from '../notifications/notificationScheduler.ts';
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
