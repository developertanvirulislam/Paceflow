import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDefaultNotificationPreferences,
  processDueNotificationsBatch,
  type NotificationQueueRecord,
  type SchedulableNotificationTask,
} from '../notifications/notificationScheduler.ts';
import { ledgerIdentityOf } from '../notifications/notificationDeliveryLedger.ts';
import { InMemoryNotificationStore } from '../notifications/notificationStore.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';

test('stops sending to additional devices when active lease renewal fails', async () => {
  const now = new Date('2026-12-15T12:00:00.000Z');
  const ownerId = 'lease-heartbeat-user';
  const authUser = { uid: ownerId, idToken: 'test-token' } as AuthenticatedFirebaseUser;
  const store = new InMemoryNotificationStore();
  const job = await store.createOrUpdateQueueItem(authUser, {
    id: 'lease-heartbeat-job',
    ownerId,
    taskId: 'lease-heartbeat-task',
    taskTitle: 'Heartbeat test',
    type: 'task_starting',
    idempotencyKey: 'lease-heartbeat-key',
    scheduleRevision: 1,
    dayDate: '2026-12-15',
    scheduledTime: '12:00',
    triggerAtIso: '2026-12-15T11:59:00.000Z',
    title: 'Start task',
    body: 'Heartbeat test',
    status: 'scheduled',
    attempts: 0,
  });
  const task: SchedulableNotificationTask = {
    id: job.taskId,
    ownerId,
    title: job.taskTitle,
    dayDate: job.dayDate,
    scheduledTime: job.scheduledTime,
    estimatedMinutes: 30,
    isDone: false,
    status: 'pending',
    scheduleRevision: 1,
  };
  const subscriptions = ['sub-1', 'sub-2'].map((id) => ({
    id,
    ownerId,
    endpoint: `https://push.example.invalid/${id}`,
    keys: { p256dh: 'test-key', auth: 'test-auth' },
    deviceLabel: 'Test',
    userAgent: 'Test',
    active: true,
    createdAtIso: '2026-12-15T11:00:00.000Z',
    updatedAtIso: '2026-12-15T11:00:00.000Z',
  }));
  const ledger = store.getDeliveryLedger();
  let claimed: NotificationQueueRecord | null = null;
  let renewCalls = 0;
  let senderCalls = 0;
  let updateCalls = 0;

  const result = await processDueNotificationsBatch({
    jobs: [job],
    subscriptionsByOwner: new Map([[ownerId, subscriptions]]),
    preferencesByOwner: new Map([[ownerId, {
      ...createDefaultNotificationPreferences(ownerId),
      timezone: 'UTC',
      quietHoursEnabled: false,
      weekendNotificationsEnabled: true,
    }]]),
    tasksByOwnerAndId: new Map([[ownerId + "::" + job.taskId, task]]),
    classSessionsByOwner: new Map([[ownerId, []]]),
    sleepSchedulesByOwner: new Map([[ownerId, []]]),
    sleepOverridesByOwner: new Map([[ownerId, []]]),
    now,
    claimJob: async (candidate, claimNow) => {
      claimed = await store.claimBackgroundJob(candidate, 'worker-a', claimNow, 90_000);
      return claimed;
    },
    ledger,
    renewJobLease: async () => {
      renewCalls += 1;
      return false;
    },
    leaseRenewIntervalMs: 10,
    sender: async () => {
      senderCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 35));
      return { ok: true, statusCode: 201 };
    },
    onUpdateJob: async () => {
      updateCalls += 1;
    },
    onDeactivateSubscription: async () => {},
  });

  assert.ok(renewCalls >= 1);
  assert.equal(senderCalls, 1);
  assert.equal(updateCalls, 0);
  assert.equal(result.sent, 0);
  // The sent device is recorded; the other is left to the next lease owner.
  assert.ok(claimed);
  const records = await ledger.listAttempts(ledgerIdentityOf(claimed), now.toISOString());
  assert.deepEqual(
    records?.map((record) => [record.subscriptionId, record.state]).sort(),
    [['sub-1', 'delivered'], ['sub-2', 'pending']]
  );
});
