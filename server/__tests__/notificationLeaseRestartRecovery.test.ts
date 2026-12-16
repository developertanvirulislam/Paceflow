import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  InMemoryNotificationStore,
} from '../notifications/notificationStore.ts';

const ownerId = 'notification-lease-restart-user';
const authUser = {
  uid: ownerId,
  idToken: 'test-token',
} as never;

test('expired notification lease can be reclaimed after restart and fences the stale worker', async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'paceflow-notification-lease-restart-')
  );
  const cachePath = path.join(directory, 'notification-cache.json');
  const claimTime = new Date('2026-12-16T12:00:00.000Z');
  const recoveredAt = new Date(claimTime.getTime() + 90_001);

  try {
    const firstProcessStore = new InMemoryNotificationStore(cachePath);
    const queueItem = await firstProcessStore.createOrUpdateQueueItem(authUser, {
      id: 'lease-restart-job',
      ownerId,
      taskId: 'lease-restart-task',
      taskTitle: 'Lease restart verification',
      type: 'task_starting',
      idempotencyKey: 'lease-restart-idempotency-key',
      scheduleRevision: 1,
      dayDate: '2026-12-16',
      scheduledTime: '12:00',
      triggerAtIso: new Date(claimTime.getTime() - 1_000).toISOString(),
      title: 'Start task',
      body: 'Due notification',
      status: 'scheduled',
      attempts: 0,
    });

    const firstClaim = await firstProcessStore.claimBackgroundJob(
      queueItem,
      'worker-before-restart',
      claimTime,
      90_000
    );
    assert.ok(firstClaim?.dispatchLeaseToken);

    // A new store instance models a process restart using the durable cache.
    const restartedProcessStore = new InMemoryNotificationStore(cachePath);
    const recoveredClaim = await restartedProcessStore.claimBackgroundJob(
      queueItem,
      'worker-after-restart',
      recoveredAt,
      90_000
    );
    assert.ok(recoveredClaim?.dispatchLeaseToken);
    assert.notEqual(
      recoveredClaim.dispatchLeaseToken,
      firstClaim.dispatchLeaseToken
    );

    await restartedProcessStore.applyBackgroundJobUpdate(
      firstClaim,
      { status: 'failed', lastError: 'stale worker update' },
      recoveredAt
    );
    let current = await restartedProcessStore.listQueue(authUser);
    assert.equal(current[0]?.status, 'scheduled');
    assert.equal(current[0]?.lastError, undefined);

    await restartedProcessStore.applyBackgroundJobUpdate(
      recoveredClaim,
      { status: 'sent', sentAtIso: recoveredAt.toISOString() },
      recoveredAt
    );

    // A second restart must retain the recovered worker's terminal update.
    const finalProcessStore = new InMemoryNotificationStore(cachePath);
    current = await finalProcessStore.listQueue(authUser);
    assert.equal(current[0]?.status, 'sent');
    assert.equal(current[0]?.sentAtIso, recoveredAt.toISOString());
    assert.equal(current[0]?.dispatchLeaseToken, undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
