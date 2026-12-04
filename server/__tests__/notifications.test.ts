import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const require = createRequire(import.meta.url);
const webpush = require('web-push') as typeof import('web-push');
import { computeEffectiveClassSessions } from '../../shared/classRoutine.ts';
import { NotionIntegrationError } from '../integrations/notion/notionTypes.ts';
import {
  buildExpectedNotificationQueue,
  createDefaultNotificationPreferences,
  evaluateDismissalRetry,
  isWithinQuietHours,
} from '../notifications/notificationScheduler.ts';
import { InMemoryNotificationStore } from '../notifications/notificationStore.ts';
import { createNotificationRouter } from '../routes/notificationRoutes.ts';

const TEST_USER = {
  uid: 'push-user-1',
  email: 'push@example.com',
  emailVerified: true,
  idToken: 'valid-token',
};

async function startNotificationServer(opts: {
  store: InMemoryNotificationStore;
  senderBehavior?: 'ok' | 'expired_410' | 'transient_503';
}) {
  const sentPayloads: Array<{
    endpoint: string;
    title: string;
    taskId: string;
    notificationId: string;
    type: string;
    actionToken?: string;
  }> = [];
  const behavior = opts.senderBehavior ?? 'ok';

  const { router, runDueProcessor } = createNotificationRouter({
    store: opts.store,
    tokenVerifier: async (token: string) => {
      if (token === 'valid-token') return TEST_USER;
      throw new NotionIntegrationError({
        message: 'Unauthorized',
        code: 'unauthorized',
        statusCode: 401,
      });
    },
    webPushSender: async (sub, payload) => {
      if (behavior === 'expired_410') {
        return { ok: false, statusCode: 410, errorMessage: 'Subscription expired' };
      }
      if (behavior === 'transient_503') {
        return { ok: false, statusCode: 503, errorMessage: 'Upstream push gateway busy' };
      }
      sentPayloads.push({
        endpoint: sub.endpoint,
        title: payload.title,
        taskId: payload.taskId,
        notificationId: payload.notificationId,
        type: payload.type,
        actionToken: payload.actionToken,
      });
      return { ok: true, statusCode: 201 };
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/notifications', router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    sentPayloads,
    runDueProcessor,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('GET /api/notifications/vapid-public-key validates ECDSA P-256 keypair and never leaks VAPID_PRIVATE_KEY', async () => {
  const prevPublic = process.env.VAPID_PUBLIC_KEY;
  const prevPrivate = process.env.VAPID_PRIVATE_KEY;
  const prevSubject = process.env.VAPID_SUBJECT;
  const prevNodeEnv = process.env.NODE_ENV;

  const validKeys = webpush.generateVAPIDKeys();
  const otherKeys = webpush.generateVAPIDKeys();

  const store = new InMemoryNotificationStore();
  const srv = await startNotificationServer({ store });
  try {
    // 1. Valid ECDSA P-256 pair via env -> configured: true, keyValid: true, privateKey omitted
    process.env.VAPID_PUBLIC_KEY = validKeys.publicKey;
    process.env.VAPID_PRIVATE_KEY = validKeys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:alerts@paceflow.app';
    process.env.NODE_ENV = 'production';

    const resValid = await fetch(`${srv.baseUrl}/api/notifications/vapid-public-key`);
    assert.equal(resValid.status, 200);
    assert.match(resValid.headers.get('cache-control') || '', /no-store/i);
    const bodyValid = await resValid.text();
    assert.equal(bodyValid.includes(validKeys.privateKey), false);
    const jsonValid = JSON.parse(bodyValid) as {
      publicKey: string;
      configured: boolean;
      keyValid: boolean;
      subjectValid: boolean;
      source: string;
      privateKey?: string;
    };
    assert.equal(jsonValid.configured, true);
    assert.equal(jsonValid.keyValid, true);
    assert.equal(jsonValid.subjectValid, true);
    assert.equal(jsonValid.source, 'env');
    assert.equal(jsonValid.publicKey, validKeys.publicKey);
    assert.equal(jsonValid.privateKey, undefined);

    // 2. Mismatched public & private keys -> configured: false, keyValid: false
    process.env.VAPID_PUBLIC_KEY = validKeys.publicKey;
    process.env.VAPID_PRIVATE_KEY = otherKeys.privateKey;
    const resMismatch = await fetch(`${srv.baseUrl}/api/notifications/vapid-public-key`);
    assert.equal(resMismatch.status, 200);
    const jsonMismatch = (await resMismatch.json()) as {
      configured: boolean;
      keyValid: boolean;
      publicKey: string;
      warning?: string;
    };
    assert.equal(jsonMismatch.configured, false);
    assert.equal(jsonMismatch.keyValid, false);
    assert.equal(jsonMismatch.publicKey, '');
    assert.match(jsonMismatch.warning || '', /does not match/i);

    // 3. Invalid VAPID_SUBJECT -> configured: false, subjectValid: false
    process.env.VAPID_PUBLIC_KEY = validKeys.publicKey;
    process.env.VAPID_PRIVATE_KEY = validKeys.privateKey;
    process.env.VAPID_SUBJECT = 'not-a-mailto-or-https';
    const resBadSub = await fetch(`${srv.baseUrl}/api/notifications/vapid-public-key`);
    const jsonBadSub = (await resBadSub.json()) as {
      configured: boolean;
      keyValid: boolean;
      subjectValid: boolean;
    };
    assert.equal(jsonBadSub.keyValid, true);
    assert.equal(jsonBadSub.subjectValid, false);
    assert.equal(jsonBadSub.configured, false);

    // 4. Missing env vars in production -> source: 'missing', configured: false (no auto-gen)
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    process.env.VAPID_SUBJECT = 'mailto:support@paceflow.app';
    process.env.NODE_ENV = 'production';
    const resMissingProd = await fetch(`${srv.baseUrl}/api/notifications/vapid-public-key`);
    const jsonMissingProd = (await resMissingProd.json()) as {
      configured: boolean;
      source: string;
      keyValid: boolean;
      publicKey: string;
    };
    assert.equal(jsonMissingProd.configured, false);
    assert.equal(jsonMissingProd.source, 'missing');
    assert.equal(jsonMissingProd.keyValid, false);
    assert.equal(jsonMissingProd.publicKey, '');
  } finally {
    if (prevPublic === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPublic;
    if (prevPrivate === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPrivate;
    if (prevSubject === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSubject;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    await srv.close();
  }
});

test('Multi-device subscription CRUD and 410 expired subscription cleanup work reliably', async () => {
  const tmpFile = path.join(os.tmpdir(), `paceflow-ntf-sub-${Date.now()}.json`);
  const store = new InMemoryNotificationStore(tmpFile);
  const srv = await startNotificationServer({ store, senderBehavior: 'expired_410' });

  try {
    // Register two devices
    const sub1Res = await fetch(`${srv.baseUrl}/api/notifications/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        endpoint: 'https://fcm.googleapis.com/fcm/send/device-android-1',
        keys: { p256dh: 'p256dh-key-device-one-12345', auth: 'auth-device-1' },
        deviceLabel: 'Pixel Android PWA',
      }),
    });
    assert.equal(sub1Res.status, 201);

    const sub2Res = await fetch(`${srv.baseUrl}/api/notifications/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        endpoint: 'https://web.push.apple.com/device-ios-2',
        keys: { p256dh: 'p256dh-key-device-two-67890', auth: 'auth-device-2' },
        deviceLabel: 'iPhone Home Screen',
      }),
    });
    assert.equal(sub2Res.status, 201);
    const sub2Json = (await sub2Res.json()) as { subscription: { id: string } };

    // Verify persistence across store restart
    const reloadedStore = new InMemoryNotificationStore(tmpFile);
    const reloadedSubs = await reloadedStore.listSubscriptions(TEST_USER);
    assert.equal(reloadedSubs.length, 2);

    // Trigger test push under 410 expired behavior -> should deactivate both & return 502 with expiredRemoved: 2
    const testPushRes = await fetch(`${srv.baseUrl}/api/notifications/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' },
    });
    assert.equal(testPushRes.status, 502);
    const testPushJson = (await testPushRes.json()) as { expiredRemoved: number };
    assert.equal(testPushJson.expiredRemoved, 2);

    const listAfter = await fetch(`${srv.baseUrl}/api/notifications/subscriptions`, {
      headers: { Authorization: 'Bearer valid-token' },
    });
    const listJson = (await listAfter.json()) as { subscriptions: Array<{ id: string; active: boolean }> };
    assert.equal(listJson.subscriptions.every((s) => s.active === false), true);

    // Delete device 2
    const delRes = await fetch(`${srv.baseUrl}/api/notifications/subscriptions/${sub2Json.subscription.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' },
    });
    assert.equal(delRes.status, 200);
  } finally {
    await srv.close();
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

test('Quiet hours wraparound and active class sessions suppress queued notifications cleanly', () => {
  assert.equal(isWithinQuietHours('23:30', '23:00', '06:30'), true);
  assert.equal(isWithinQuietHours('05:45', '23:00', '06:30'), true);
  assert.equal(isWithinQuietHours('08:00', '23:00', '06:30'), false);

  const prefs = createDefaultNotificationPreferences(TEST_USER.uid);
  prefs.timezone = 'Asia/Dhaka';
  prefs.quietHoursEnabled = true;
  prefs.quietHoursStart = '23:00';
  prefs.quietHoursEnd = '06:30';
  prefs.leadMinutes = 15;

  const classSessions = computeEffectiveClassSessions({
    routines: [
      {
        id: 'r1',
        ownerId: TEST_USER.uid,
        courseName: 'Operating Systems',
        courseCode: 'CSE-310',
        dayOfWeek: 1, // Monday
        startTime: '10:00',
        endTime: '11:30',
        location: 'Room 301',
        semesterStartDate: '2026-11-01',
        semesterEndDate: '2026-12-31',
        prepBufferMinutes: 10,
        travelBufferMinutes: 15,
        enabled: true,
      },
    ],
    exceptions: [],
    dates: ['2026-11-16'],
  });

  // Set `now` to 2026-11-16 05:00 Asia/Dhaka (= 2026-11-15T23:00:00Z)
  const now = new Date('2026-11-15T23:00:00.000Z');
  const queue = buildExpectedNotificationQueue({
    ownerId: TEST_USER.uid,
    now,
    preferences: prefs,
    classSessions,
    tasks: [
      {
        id: 'task-quiet',
        title: 'Late Night Task',
        dayDate: '2026-11-16',
        scheduledTime: '23:15', // Inside quiet hours
        estimatedMinutes: 30,
        isDone: false,
      },
      {
        id: 'task-in-class',
        title: 'In-Class Conflict Alert',
        dayDate: '2026-11-16',
        scheduledTime: '10:30', // Strictly inside 10:00-11:30 class
        estimatedMinutes: 30,
        isDone: false,
      },
      {
        id: 'task-afternoon',
        title: 'Fabricode Shoot Prep',
        dayDate: '2026-11-16',
        scheduledTime: '15:00',
        estimatedMinutes: 45,
        isDone: false,
      },
    ],
  });

  // No alerts should remain for `task-in-class` start inside class
  assert.equal(
    queue.some((q) => q.taskId === 'task-in-class' && q.type === 'task_starting'),
    false
  );
  // No task_starting for quiet task at 23:15
  assert.equal(
    queue.some((q) => q.taskId === 'task-quiet' && q.type === 'task_starting'),
    false
  );
  // Afternoon task has upcoming (14:45), task_starting (15:00), session_ending (15:40), missed_task (16:00)
  const afternoonTypes = queue.filter((q) => q.taskId === 'task-afternoon').map((q) => q.type);
  assert.deepEqual(afternoonTypes, [
    'upcoming_reminder',
    'task_starting',
    'session_ending',
    'missed_task',
  ]);
});

test('Notification action endpoints enforce Start deduplication, Snooze preservation, and Conflict-aware Reschedule', async () => {
  const store = new InMemoryNotificationStore();
  store.seedTask(TEST_USER.uid, {
    id: 'task-action-1',
    title: 'Review Tara Collection Samples',
    dayDate: '2026-11-17',
    scheduledTime: '14:00',
    timeBlock: 'afternoon',
    estimatedMinutes: 45,
    isDone: false,
    status: 'pending',
    scheduleRevision: 1,
  });

  const srv = await startNotificationServer({ store });
  try {
    // 1. Snooze 10m keeps original scheduledTime & estimatedMinutes intact
    const snoozeRes = await fetch(`${srv.baseUrl}/api/notifications/actions/snooze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ taskId: 'task-action-1', minutes: 10 }),
    });
    assert.equal(snoozeRes.status, 200);
    const snoozeJson = (await snoozeRes.json()) as {
      snoozeMinutes: number;
      originalScheduledTime: string;
      originalEstimatedMinutes: number;
      notification: { status: string; actionTaken: string };
    };
    assert.equal(snoozeJson.snoozeMinutes, 10);
    assert.equal(snoozeJson.originalScheduledTime, '14:00');
    assert.equal(snoozeJson.originalEstimatedMinutes, 45);
    assert.equal(snoozeJson.notification.status, 'snoozed');

    // 2. Reschedule to a slot overlapping a class -> 409 conflict with suggestedFreeSlots
    const conflictRes = await fetch(`${srv.baseUrl}/api/notifications/actions/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        taskId: 'task-action-1',
        newDayDate: '2026-11-17',
        newScheduledTime: '10:00',
        classSessions: [
          {
            sessionKey: 'cls-1',
            date: '2026-11-17',
            dayOfWeek: 2,
            courseName: 'Retail Merchandising',
            courseCode: 'MKT-205',
            classStartTime: '10:00',
            classEndTime: '11:30',
            blockedStartTime: '09:30',
            blockedEndTime: '11:30',
            prepBufferMinutes: 15,
            travelBufferMinutes: 15,
            classDurationMinutes: 90,
            totalBlockedMinutes: 120,
            location: 'Room 104',
            status: 'scheduled',
            isModified: false,
            isExtra: false,
            isCancelled: false,
          },
        ],
      }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictJson = (await conflictRes.json()) as {
      code: string;
      conflicts: Array<{ source: string }>;
      suggestedFreeSlots: Array<{ startTime: string; endTime: string }>;
    };
    assert.equal(conflictJson.code, 'schedule_conflict');
    assert.equal(conflictJson.conflicts[0].source, 'class_routine');
    assert.ok(conflictJson.suggestedFreeSlots.length > 0);

    // 3. Reschedule into clean free slot 16:00 -> increments revision to 2, cancels old alerts, creates new alert
    const freeRes = await fetch(`${srv.baseUrl}/api/notifications/actions/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        taskId: 'task-action-1',
        newDayDate: '2026-11-17',
        newScheduledTime: '16:00',
      }),
    });
    assert.equal(freeRes.status, 200);
    const freeJson = (await freeRes.json()) as {
      scheduleRevision: number;
      cancelledOldNotifications: number;
      newReminder: { scheduledTime: string; scheduleRevision: number };
    };
    assert.equal(freeJson.scheduleRevision, 2);
    assert.ok(freeJson.cancelledOldNotifications >= 1);
    assert.equal(freeJson.newReminder.scheduledTime, '16:00');
    assert.equal(freeJson.newReminder.scheduleRevision, 2);

    // 4. Start Task twice -> first creates active session, second deduplicates safely
    const start1 = await fetch(`${srv.baseUrl}/api/notifications/actions/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ taskId: 'task-action-1' }),
    });
    assert.equal(start1.status, 200);
    const start1Json = (await start1.json()) as {
      deduplicated: boolean;
      task: { status: string };
      session: { id: string; status: string };
    };
    assert.equal(start1Json.deduplicated, false);
    assert.equal(start1Json.task.status, 'in_progress');
    assert.equal(start1Json.session.status, 'active');

    const start2 = await fetch(`${srv.baseUrl}/api/notifications/actions/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ taskId: 'task-action-1' }),
    });
    assert.equal(start2.status, 200);
    const start2Json = (await start2.json()) as {
      deduplicated: boolean;
      session: { id: string };
    };
    assert.equal(start2Json.deduplicated, true);
    assert.equal(start2Json.session.id, start1Json.session.id);

    // 5. Done task rejects start/snooze/reschedule with 409
    store.seedTask(TEST_USER.uid, {
      id: 'task-done-1',
      title: 'Already Done',
      dayDate: '2026-11-17',
      scheduledTime: '18:00',
      estimatedMinutes: 30,
      isDone: true,
      status: 'done',
    });
    const doneStartRes = await fetch(`${srv.baseUrl}/api/notifications/actions/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ taskId: 'task-done-1' }),
    });
    assert.equal(doneStartRes.status, 409);
  } finally {
    await srv.close();
  }
});

test('Push dispatch emits verifiable HMAC actionToken; POST /dismissed enforces auth, bounded retries, and permanent stop', async () => {
  const store = new InMemoryNotificationStore();
  await store.savePreferences(TEST_USER, {
    ...createDefaultNotificationPreferences(TEST_USER.uid),
    timezone: 'Asia/Dhaka',
    quietHoursEnabled: false,
    weekendNotificationsEnabled: true,
    retryEnabled: true,
    retryIntervalSeconds: 60,
    maxRetryAttempts: 2,
  });

  await store.upsertSubscription(TEST_USER, {
    endpoint: 'https://fcm.googleapis.com/fcm/send/device-retry-1',
    keys: { p256dh: 'p256dh-key-retry-device-12345', auth: 'auth-retry-1' },
    deviceLabel: 'Retry Test Device',
    userAgent: 'TestAgent',
  });

  store.seedTask(TEST_USER.uid, {
    id: 'task-retry-1',
    title: 'Fabricode Inventory Audit',
    dayDate: '2026-11-18',
    scheduledTime: '14:00',
    timeBlock: 'afternoon',
    estimatedMinutes: 45,
    isDone: false,
    status: 'pending',
    scheduleRevision: 1,
  });

  const nowMs = Date.now();
  const dueAtIso = new Date(nowMs - 5000).toISOString();
  const rootNotificationId = 'ntf_root_retry_1';
  await store.createOrUpdateQueueItem(TEST_USER, {
    id: rootNotificationId,
    ownerId: TEST_USER.uid,
    taskId: 'task-retry-1',
    taskTitle: 'Fabricode Inventory Audit',
    type: 'task_starting',
    idempotencyKey: 'push-user-1::task-retry-1::rev1::task_starting::2026-11-18::14:00',
    scheduleRevision: 1,
    dayDate: '2026-11-18',
    scheduledTime: '14:00',
    triggerAtIso: dueAtIso,
    title: 'Start now: Fabricode Inventory Audit',
    body: 'Scheduled for 14:00 (45m block).',
    status: 'scheduled',
    attempts: 0,
  });

  const srv = await startNotificationServer({ store });
  try {
    // 1. Dispatch due notification and verify HMAC actionToken was attached
    const dispatchRes = await srv.runDueProcessor(new Date(nowMs));
    assert.equal(dispatchRes.sent, 1);
    assert.equal(srv.sentPayloads.length, 1);
    const token = srv.sentPayloads[0].actionToken;
    assert.ok(token && token.includes('.'), 'Expected signed actionToken on Web Push payload');

    // 2. Reject tampered/invalid actionToken with HTTP 401
    const badRes = await fetch(`${srv.baseUrl}/api/notifications/dismissed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notificationId: rootNotificationId,
        taskId: 'task-retry-1',
        actionToken: `${token}tampered`,
        permanent: false,
        reason: 'close',
      }),
    });
    assert.equal(badRes.status, 401);

    // 3. Valid token dismissal schedules retry #1 (within cap 2)
    const retry1Res = await fetch(`${srv.baseUrl}/api/notifications/dismissed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notificationId: rootNotificationId,
        taskId: 'task-retry-1',
        actionToken: token,
        permanent: false,
        reason: 'close',
      }),
    });
    assert.equal(retry1Res.status, 200);
    const retry1Json = (await retry1Res.json()) as {
      retryScheduled: boolean;
      retryAttempt: number;
      retryNotificationId: string;
    };
    assert.equal(retry1Json.retryScheduled, true);
    assert.equal(retry1Json.retryAttempt, 1);

    // 4. Dismiss retry #1 -> schedules retry #2 (hits cap 2)
    const retry2Res = await fetch(`${srv.baseUrl}/api/notifications/dismissed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        notificationId: retry1Json.retryNotificationId,
        permanent: false,
        reason: 'close',
      }),
    });
    assert.equal(retry2Res.status, 200);
    const retry2Json = (await retry2Res.json()) as {
      retryScheduled: boolean;
      retryAttempt: number;
      retryNotificationId: string;
    };
    assert.equal(retry2Json.retryScheduled, true);
    assert.equal(retry2Json.retryAttempt, 2);

    // 5. Dismiss retry #2 -> blocked by maxRetryAttempts = 2 cap
    const cappedRes = await fetch(`${srv.baseUrl}/api/notifications/dismissed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        notificationId: retry2Json.retryNotificationId,
        permanent: false,
        reason: 'close',
      }),
    });
    assert.equal(cappedRes.status, 200);
    const cappedJson = (await cappedRes.json()) as {
      retryScheduled: boolean;
      suppressedReason?: string;
    };
    assert.equal(cappedJson.retryScheduled, false);
    assert.match(cappedJson.suppressedReason || '', /Max retry cap/i);

    // 6. Permanent dismiss marks notification permanentlyDismissed and blocks future retries
    const permRes = await fetch(`${srv.baseUrl}/api/notifications/dismissed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        notificationId: rootNotificationId,
        permanent: true,
        reason: 'action_button',
      }),
    });
    assert.equal(permRes.status, 200);
    const permJson = (await permRes.json()) as {
      permanentlyDismissed: boolean;
      retryScheduled: boolean;
    };
    assert.equal(permJson.permanentlyDismissed, true);
    assert.equal(permJson.retryScheduled, false);
  } finally {
    await srv.close();
  }
});

test('evaluateDismissalRetry suppresses follow-ups during sleep, class sessions, quiet hours, or state/revision changes', () => {
  const basePrefs = {
    ...createDefaultNotificationPreferences(TEST_USER.uid),
    timezone: 'Asia/Dhaka',
    quietHoursEnabled: true,
    quietHoursStart: '23:00',
    quietHoursEnd: '06:30',
    retryEnabled: true,
    retryIntervalSeconds: 60,
    maxRetryAttempts: 3,
  };

  const baseNtf = {
    id: 'ntf_eval_1',
    ownerId: TEST_USER.uid,
    taskId: 't_eval_1',
    taskTitle: 'Study DSA',
    type: 'task_starting' as const,
    idempotencyKey: 'k1',
    scheduleRevision: 1,
    dayDate: '2026-11-18',
    scheduledTime: '14:00',
    triggerAtIso: '2026-11-18T08:00:00.000Z',
    title: 'Start now: Study DSA',
    body: 'Body',
    status: 'sent' as const,
    attempts: 1,
    createdAtIso: '2026-11-18T07:50:00.000Z',
    updatedAtIso: '2026-11-18T08:00:00.000Z',
  };

  const pendingTask = {
    id: 't_eval_1',
    title: 'Study DSA',
    dayDate: '2026-11-18',
    scheduledTime: '14:00',
    estimatedMinutes: 45,
    isDone: false,
    status: 'pending' as const,
    scheduleRevision: 1,
  };

  // Quiet hours at 23:15 Asia/Dhaka (= 17:15 UTC)
  const quietEval = evaluateDismissalRetry({
    notification: baseNtf,
    task: pendingTask,
    preferences: basePrefs,
    classSessions: [],
    now: new Date('2026-11-18T17:15:00.000Z'),
  });
  assert.equal(quietEval.allowed, false);
  assert.match(quietEval.suppressedReason || '', /quiet hours/i);

  // Active class session 10:00-11:30 Asia/Dhaka (= 04:00-05:30 UTC)
  const classSessions = computeEffectiveClassSessions({
    routines: [
      {
        id: 'r_eval',
        ownerId: TEST_USER.uid,
        courseName: 'Algorithms',
        courseCode: 'CSE-320',
        dayOfWeek: 3, // Wednesday 2026-11-18
        startTime: '10:00',
        endTime: '11:30',
        location: 'Room 202',
        semesterStartDate: '2026-11-01',
        semesterEndDate: '2026-12-31',
        prepBufferMinutes: 10,
        travelBufferMinutes: 10,
        enabled: true,
      },
    ],
    exceptions: [],
    dates: ['2026-11-18'],
  });
  const classEval = evaluateDismissalRetry({
    notification: baseNtf,
    task: pendingTask,
    preferences: { ...basePrefs, quietHoursEnabled: false },
    classSessions,
    now: new Date('2026-11-18T04:30:00.000Z'),
  });
  assert.equal(classEval.allowed, false);
  assert.match(classEval.suppressedReason || '', /class session/i);

  // Sleep protected window (22:30 wind-down / 23:00 sleep)
  const sleepEval = evaluateDismissalRetry({
    notification: baseNtf,
    task: pendingTask,
    preferences: { ...basePrefs, quietHoursEnabled: false },
    classSessions: [],
    sleepSchedules: [
      {
        id: 'sleep_wed',
        ownerId: TEST_USER.uid,
        dayOfWeek: 3,
        sleepStartHHMM: '23:00',
        wakeUpHHMM: '06:30',
        windDownMinutes: 30,
        wakePrepMinutes: 15,
        enabled: true,
      },
    ],
    now: new Date('2026-11-18T16:40:00.000Z'), // 22:40 Asia/Dhaka (inside 22:30-23:00 wind-down)
  });
  assert.equal(sleepEval.allowed, false);
  assert.match(sleepEval.suppressedReason || '', /sleep|wind-down/i);

  // Task in_progress or done or revision bumped
  const inProgressEval = evaluateDismissalRetry({
    notification: baseNtf,
    task: { ...pendingTask, status: 'in_progress' },
    preferences: basePrefs,
    classSessions: [],
    now: new Date('2026-11-18T08:00:00.000Z'),
  });
  assert.equal(inProgressEval.allowed, false);

  const bumpedRevEval = evaluateDismissalRetry({
    notification: baseNtf,
    task: { ...pendingTask, scheduleRevision: 2 },
    preferences: basePrefs,
    classSessions: [],
    now: new Date('2026-11-18T08:00:00.000Z'),
  });
  assert.equal(bumpedRevEval.allowed, false);
});
