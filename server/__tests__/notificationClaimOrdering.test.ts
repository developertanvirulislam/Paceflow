import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDefaultNotificationPreferences,
  processDueNotificationsBatch,
  type NotificationQueueRecord,
  type SchedulableNotificationTask,
} from '../notifications/notificationScheduler.ts';

test('claims each due notification immediately before processing it', async () => {
  const now = new Date('2026-12-15T12:00:00.000Z');
  const ownerId = 'claim-order-user';
  const jobs: NotificationQueueRecord[] = ['job-1', 'job-2'].map((id, index) => ({
    id,
    ownerId,
    taskId: `task-${index + 1}`,
    taskTitle: `Task ${index + 1}`,
    type: 'task_starting',
    idempotencyKey: `key-${id}`,
    scheduleRevision: 1,
    dayDate: '2026-12-15',
    scheduledTime: '12:00',
    triggerAtIso: '2026-12-15T11:59:00.000Z',
    title: `Start ${id}`,
    body: 'Due notification',
    status: 'scheduled',
    attempts: 0,
    createdAtIso: '2026-12-15T11:00:00.000Z',
    updatedAtIso: '2026-12-15T11:00:00.000Z',
  }));
  const tasks = new Map<string, SchedulableNotificationTask>();
  for (const job of jobs) {
    tasks.set(`${ownerId}::${job.taskId}`, {
      id: job.taskId,
      ownerId,
      title: job.taskTitle,
      dayDate: '2026-12-15',
      scheduledTime: '12:00',
      estimatedMinutes: 30,
      isDone: false,
      status: 'pending',
      scheduleRevision: 1,
    });
  }
  const claimedIds: string[] = [];
  const claimedAt: number[] = [];
  const actionTokenExpiries: number[] = [];
  const updates: Array<{ jobId: string; patch: Partial<NotificationQueueRecord> }> = [];
  let claimClockMs = now.getTime();
  const subscription = {
    id: 'sub-1',
    ownerId,
    endpoint: 'https://push.example.invalid/sub-1',
    keys: { p256dh: 'test-key', auth: 'test-auth' },
    deviceLabel: 'Test',
    userAgent: 'Test',
    active: true,
    createdAtIso: '2026-12-15T11:00:00.000Z',
    updatedAtIso: '2026-12-15T11:00:00.000Z',
  };

  const result = await processDueNotificationsBatch({
    jobs,
    subscriptionsByOwner: new Map([[ownerId, [subscription]]]),
    preferencesByOwner: new Map([[ownerId, {
      ...createDefaultNotificationPreferences(ownerId),
      timezone: 'UTC',
      quietHoursEnabled: false,
      weekendNotificationsEnabled: true,
    }]]),
    tasksByOwnerAndId: tasks,
    classSessionsByOwner: new Map([[ownerId, []]]),
    sleepSchedulesByOwner: new Map([[ownerId, []]]),
    sleepOverridesByOwner: new Map([[ownerId, []]]),
    now,
    getClaimTime: () => new Date(claimClockMs),
    claimJob: async (job, claimNow) => {
      claimedIds.push(job.id);
      claimedAt.push(claimNow.getTime());
      return { ...job, dispatchLeaseToken: `lease-${job.id}` };
    },
    sender: async (_sub, payload) => {
      const encodedPayload = payload.actionToken!.split('.')[0];
      const decodedPayload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as { exp: number };
      actionTokenExpiries.push(decodedPayload.exp);
      claimClockMs += payload.taskId === 'task-1' ? 120_000 : 30_000;
      const expectedClaims = payload.taskId === 'task-1' ? ['job-1'] : ['job-1', 'job-2'];
      assert.deepEqual(claimedIds, expectedClaims);
      return payload.taskId === 'task-1'
        ? { ok: true, statusCode: 201 }
        : { ok: false, statusCode: 503, errorMessage: 'temporary failure' };
    },
    onUpdateJob: async (job, patch) => { updates.push({ jobId: job.id, patch }); },
    onDeactivateSubscription: async () => {},
  });

  assert.deepEqual(claimedIds, ['job-1', 'job-2']);
  assert.deepEqual(claimedAt, [now.getTime(), now.getTime() + 120_000]);
  assert.deepEqual(actionTokenExpiries, [now.getTime() + 86_400_000, now.getTime() + 120_000 + 86_400_000]);
  assert.deepEqual(updates.map(({ jobId, patch }) => [jobId, patch.sentAtIso ?? patch.triggerAtIso]), [
    ['job-1', new Date(now.getTime() + 120_000).toISOString()],
    ['job-2', new Date(now.getTime() + 270_000).toISOString()],
  ]);
  assert.equal(result.checked, 2);
  assert.equal(result.sent, 1);
  assert.equal(result.deferred, 1);
});
