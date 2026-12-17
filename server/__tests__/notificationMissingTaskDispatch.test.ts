import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDefaultNotificationPreferences,
  processDueNotificationsBatch,
  type NotificationQueueRecord,
  type PushSubscriptionRecord,
} from '../notifications/notificationScheduler.ts';
import type { NotificationDeliveryLedgerPort } from '../notifications/notificationDeliveryLedger.ts';

const ownerId = 'missing-task-dispatch-user';

const job: NotificationQueueRecord = {
  id: 'ntf_missing_task',
  ownerId,
  taskId: 'deleted-task',
  taskTitle: 'Deleted task',
  type: 'task_starting',
  idempotencyKey: 'missing-task-dispatch-key',
  scheduleRevision: 1,
  dayDate: '2026-12-15',
  scheduledTime: '09:00',
  triggerAtIso: '2026-12-15T08:00:00.000Z',
  title: 'Start now: Deleted task',
  body: 'Scheduled for 09:00.',
  status: 'scheduled',
  attempts: 0,
  createdAtIso: '2026-12-14T00:00:00.000Z',
  updatedAtIso: '2026-12-14T00:00:00.000Z',
};

const subscription: PushSubscriptionRecord = {
  id: 'sub_missing_task',
  ownerId,
  endpoint: 'https://push.example/device',
  keys: { p256dh: 'p256dh-test-key', auth: 'auth-test-key' },
  deviceLabel: 'Test device',
  userAgent: 'test',
  active: true,
  createdAtIso: '2026-12-14T00:00:00.000Z',
  updatedAtIso: '2026-12-14T00:00:00.000Z',
};

test('due notification for a missing linked task is cancelled without sending push', async () => {
  let sendCount = 0;
  const updates: Array<Partial<NotificationQueueRecord>> = [];
  const preferences = {
    ...createDefaultNotificationPreferences(ownerId),
    quietHoursEnabled: false,
    weekendNotificationsEnabled: true,
  };

  // Suppression must decide before any delivery ledger step.
  const ledgerCalls: string[] = [];
  const unusedLedger = new Proxy({} as NotificationDeliveryLedgerPort, {
    get: (_target, property) => async () => {
      ledgerCalls.push(String(property));
      throw new Error('The delivery ledger must not be used for a suppressed job.');
    },
  });

  const result = await processDueNotificationsBatch({
    jobs: [job],
    subscriptionsByOwner: new Map([[ownerId, [subscription]]]),
    preferencesByOwner: new Map([[ownerId, preferences]]),
    tasksByOwnerAndId: new Map(),
    now: new Date('2026-12-15T08:01:00.000Z'),
    sender: async () => {
      sendCount += 1;
      return { ok: true, statusCode: 201 };
    },
    onUpdateJob: async (_job, patch) => {
      updates.push(patch);
    },
    claimJob: async (candidate) => ({
      ...candidate,
      dispatchLeaseToken: 'test-lease-token',
    }),
    ledger: unusedLedger,
    onDeactivateSubscription: async () => {},
  });

  assert.equal(sendCount, 0);
  assert.deepEqual(ledgerCalls, []);
  assert.equal(result.checked, 1);
  assert.equal(result.cancelled, 1);
  assert.equal(result.sent, 0);
  assert.equal(updates[0]?.status, 'cancelled');
  assert.equal(updates[0]?.suppressedReason, 'Linked task no longer exists.');
});
