import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  calculateDistanceMeters,
  clampRadiusMeters,
  evaluateGeofences,
  type PlaceAlarm,
} from '../../shared/placeAlarm.ts';
import { NotionIntegrationError } from '../integrations/notion/notionTypes.ts';
import { InMemoryNotificationStore } from '../notifications/notificationStore.ts';
import { InMemoryPlaceAlarmStore } from '../placeAlarms/placeAlarmStore.ts';
import { createPlaceAlarmRouter } from '../routes/placeAlarmRoutes.ts';

const USER_A = {
  uid: 'place-user-a',
  email: 'a@example.com',
  emailVerified: true,
  idToken: 'token-a',
};

const USER_B = {
  uid: 'place-user-b',
  email: 'b@example.com',
  emailVerified: true,
  idToken: 'token-b',
};

const CHAUMUHANI_LAT = 22.9462;
const CHAUMUHANI_LNG = 91.1167;

function makeAlarmFixture(overrides: Partial<PlaceAlarm> = {}): PlaceAlarm {
  const now = new Date().toISOString();
  return {
    id: 'pal_fixture_1',
    alarmId: 'pal_fixture_1',
    userId: USER_A.uid,
    title: 'Pick up fabric swatches',
    locationName: 'Chaumuhani Bazar',
    latitude: CHAUMUHANI_LAT,
    longitude: CHAUMUHANI_LNG,
    radiusMeters: 250,
    triggerType: 'ENTER',
    repeatMode: 'EVERY_ENTRY',
    selectedDays: [],
    active: true,
    taskCompletionBehavior: 'disable_alarm',
    createdAtIso: now,
    updatedAtIso: now,
    lastPresenceState: 'outside',
    notificationCooldown: 300,
    timezone: 'Asia/Dhaka',
    ...overrides,
  };
}

async function startPlaceAlarmTestServer(opts?: {
  store?: InMemoryPlaceAlarmStore;
  notificationStore?: InMemoryNotificationStore;
  fetchImpl?: typeof fetch;
  geocodingApiKey?: string;
}) {
  const store = opts?.store ?? new InMemoryPlaceAlarmStore();
  const notificationStore = opts?.notificationStore ?? new InMemoryNotificationStore();
  const pushes: Array<{ title: string; body: string; url?: string }> = [];

  const { router } = createPlaceAlarmRouter({
    store,
    notificationStore,
    fetchImpl: opts?.fetchImpl,
    geocodingApiKey: opts?.geocodingApiKey ?? 'test-maps-key',
    tokenVerifier: async (token: string) => {
      if (token === 'token-a') return USER_A;
      if (token === 'token-b') return USER_B;
      throw new NotionIntegrationError({
        message: 'Unauthorized',
        code: 'unauthorized',
        statusCode: 401,
      });
    },
    webPushSender: async (_sub, payload) => {
      pushes.push({ title: payload.title, body: payload.body, url: payload.url });
      return { ok: true, statusCode: 201 };
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/place-alarms', router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    store,
    notificationStore,
    pushes,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Geofence math, hysteresis, low-accuracy rejection, cooldown, ONCE, and SELECTED_DAYS work accurately', () => {
  const dZero = calculateDistanceMeters(CHAUMUHANI_LAT, CHAUMUHANI_LNG, CHAUMUHANI_LAT, CHAUMUHANI_LNG);
  assert.equal(Math.round(dZero), 0);
  assert.equal(clampRadiusMeters(10), 50);
  assert.equal(clampRadiusMeters(999999), 50000);

  // Low accuracy (>120m) is safely rejected
  const alarmEnter = makeAlarmFixture({ id: 'pal_enter', alarmId: 'pal_enter' });
  const lowAcc = evaluateGeofences({
    alarms: [alarmEnter],
    position: {
      latitude: CHAUMUHANI_LAT,
      longitude: CHAUMUHANI_LNG,
      accuracyMeters: 260,
      occurredAtIso: '2026-11-20T09:00:00.000Z',
    },
  });
  assert.equal(lowAcc.rejectedReading, true);
  assert.equal(lowAcc.rejectionReason, 'low_gps_accuracy');

  // Outside -> Inside triggers ENTER once
  const firstEntry = evaluateGeofences({
    alarms: [alarmEnter],
    position: {
      latitude: CHAUMUHANI_LAT,
      longitude: CHAUMUHANI_LNG,
      accuracyMeters: 15,
      occurredAtIso: '2026-11-20T09:05:00.000Z',
    },
  });
  assert.equal(firstEntry.rejectedReading, false);
  assert.equal(firstEntry.triggeredItems.length, 1);
  assert.equal(firstEntry.triggeredItems[0].transition, 'ENTER');

  // Staying inside does NOT re-trigger
  const stayInside = evaluateGeofences({
    alarms: [
      makeAlarmFixture({
        id: 'pal_enter',
        alarmId: 'pal_enter',
        lastPresenceState: 'inside',
        lastTriggeredAtIso: '2026-11-20T09:05:00.000Z',
      }),
    ],
    position: {
      latitude: CHAUMUHANI_LAT + 0.0002,
      longitude: CHAUMUHANI_LNG,
      accuracyMeters: 15,
      occurredAtIso: '2026-11-20T09:06:00.000Z',
    },
  });
  assert.equal(stayInside.triggeredItems.length, 0);
  assert.equal(stayInside.suppressed[0].reason, 'no_transition');

  // Cooldown blocks rapid re-entry within cooldown window
  const rapidReentry = evaluateGeofences({
    alarms: [
      makeAlarmFixture({
        id: 'pal_enter',
        alarmId: 'pal_enter',
        lastPresenceState: 'outside',
        lastTriggeredAtIso: '2026-11-20T09:05:00.000Z',
        notificationCooldown: 300,
      }),
    ],
    position: {
      latitude: CHAUMUHANI_LAT,
      longitude: CHAUMUHANI_LNG,
      accuracyMeters: 10,
      occurredAtIso: '2026-11-20T09:07:00.000Z',
    },
  });
  assert.equal(rapidReentry.triggeredItems.length, 0);
  assert.equal(rapidReentry.suppressed[0].reason, 'cooldown_active');

  // ONCE flags shouldDisableAfterTrigger
  const onceAlarm = makeAlarmFixture({ id: 'pal_once', repeatMode: 'ONCE' });
  const onceEval = evaluateGeofences({
    alarms: [onceAlarm],
    position: {
      latitude: CHAUMUHANI_LAT,
      longitude: CHAUMUHANI_LNG,
      accuracyMeters: 12,
      occurredAtIso: '2026-11-20T09:15:00.000Z',
    },
  });
  assert.equal(onceEval.triggeredItems.length, 1);
  assert.equal(onceEval.triggeredItems[0].shouldDisableAfterTrigger, true);

  // SELECTED_DAYS respects Asia/Dhaka weekday (2026-11-20 in Dhaka is Friday = 5)
  const wrongDay = evaluateGeofences({
    alarms: [makeAlarmFixture({ repeatMode: 'SELECTED_DAYS', selectedDays: [1, 3] })],
    position: {
      latitude: CHAUMUHANI_LAT,
      longitude: CHAUMUHANI_LNG,
      accuracyMeters: 12,
      occurredAtIso: '2026-11-20T10:00:00.000Z',
    },
  });
  assert.equal(wrongDay.triggeredItems.length, 0);
  assert.equal(wrongDay.suppressed[0].reason, 'day_not_selected');

  // EXIT transition fires when moving outside radius + hysteresis
  const exitAlarm = makeAlarmFixture({
    triggerType: 'EXIT',
    lastPresenceState: 'inside',
  });
  const exitEval = evaluateGeofences({
    alarms: [exitAlarm],
    position: {
      latitude: CHAUMUHANI_LAT + 0.01,
      longitude: CHAUMUHANI_LNG,
      accuracyMeters: 12,
      occurredAtIso: '2026-11-20T10:30:00.000Z',
    },
  });
  assert.equal(exitEval.triggeredItems.length, 1);
  assert.equal(exitEval.triggeredItems[0].transition, 'EXIT');
});

test('Linked task completion/cancellation suppresses Place Alarm and overlapping alarms group into one alert', () => {
  const doneAlarm = makeAlarmFixture({
    id: 'pal_done_task',
    linkedTaskId: 'tsk_done',
    lastPresenceState: 'outside',
  });
  const activeAlarm1 = makeAlarmFixture({
    id: 'pal_grp_1',
    title: 'Collect Fabricode samples',
    placeId: 'place_chaumuhani',
    lastPresenceState: 'outside',
  });
  const activeAlarm2 = makeAlarmFixture({
    id: 'pal_grp_2',
    title: 'Meet tailor at Chaumuhani',
    placeId: 'place_chaumuhani',
    lastPresenceState: 'outside',
  });

  const res = evaluateGeofences({
    alarms: [doneAlarm, activeAlarm1, activeAlarm2],
    tasksById: {
      tsk_done: { id: 'tsk_done', title: 'Done task', isDone: true, status: 'done' },
    },
    position: {
      latitude: CHAUMUHANI_LAT,
      longitude: CHAUMUHANI_LNG,
      accuracyMeters: 10,
      occurredAtIso: '2026-11-20T11:00:00.000Z',
    },
  });

  assert.equal(res.triggeredItems.length, 2);
  assert.equal(res.suppressed.some((s) => s.alarmId === 'pal_done_task' && s.reason === 'linked_task_inactive'), true);
  assert.equal(res.groupedTriggers.length, 1);
  assert.equal(res.groupedTriggers[0].items.length, 2);
  assert.match(res.groupedTriggers[0].notificationTitle, /2 reminders/);
});

test('Place Alarm API enforces 401/403/404 ownership, creates linked tasks, groups push, confirms completion cleanly, and cascades deletes', async () => {
  const srv = await startPlaceAlarmTestServer();
  try {
    // 401 without Bearer token
    const unauth = await fetch(`${srv.baseUrl}/api/place-alarms`);
    assert.equal(unauth.status, 401);

    // Register push subscription for User A
    await srv.notificationStore.upsertSubscription(USER_A, {
      endpoint: 'https://push.example/device-a',
      keys: { p256dh: 'k1', auth: 'a1' },
      deviceLabel: 'Chrome',
      userAgent: 'PaceFlow-Test/1.0',
    });

    // Attaching nonexistent task returns 404
    const badTaskRes = await fetch(`${srv.baseUrl}/api/place-alarms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        linkedTaskId: 'tsk_missing',
        title: 'Should fail',
        locationName: 'Chaumuhani',
        latitude: CHAUMUHANI_LAT,
        longitude: CHAUMUHANI_LNG,
        radiusMeters: 250,
      }),
    });
    assert.equal(badTaskRes.status, 404);

    // Create task + Place Alarm simultaneously, plus a sibling Place Alarm on the same task
    const createSimultaneous = await fetch(`${srv.baseUrl}/api/place-alarms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        title: 'Buy dye chemicals',
        locationName: 'Chaumuhani Bazar',
        latitude: CHAUMUHANI_LAT,
        longitude: CHAUMUHANI_LNG,
        radiusMeters: 300,
        triggerType: 'ENTER',
        repeatMode: 'EVERY_ENTRY',
        taskCompletionBehavior: 'disable_alarm',
        createTask: {
          title: 'Buy dye chemicals for Fabricode',
          category: 'business',
          priority: 'high',
          estimatedMinutes: 45,
          dayDate: '2026-11-20',
        },
      }),
    });
    assert.equal(createSimultaneous.status, 201);
    const createdJson = (await createSimultaneous.json()) as {
      alarm: PlaceAlarm;
      createdTask: { id: string };
    };
    const alarm1 = createdJson.alarm;
    const taskId = createdJson.createdTask.id;
    assert.equal(alarm1.linkedTaskId, taskId);

    // Sibling Place Alarm linked to same task (keep_active)
    const siblingRes = await fetch(`${srv.baseUrl}/api/place-alarms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        linkedTaskId: taskId,
        title: 'Sibling reminder at Warehouse',
        locationName: 'Warehouse',
        latitude: CHAUMUHANI_LAT + 0.05,
        longitude: CHAUMUHANI_LNG + 0.05,
        radiusMeters: 200,
        taskCompletionBehavior: 'keep_active',
      }),
    });
    assert.equal(siblingRes.status, 201);
    const siblingAlarm = ((await siblingRes.json()) as { alarm: PlaceAlarm }).alarm;

    // Cross-user isolation: User B cannot PATCH User A's alarm -> 403
    const crossPatch = await fetch(`${srv.baseUrl}/api/place-alarms/${alarm1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-b' },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(crossPatch.status, 403);

    // Evaluate geofence for User A at Chaumuhani -> triggers push & logs event WITHOUT storing raw GPS trail
    const evalRes = await fetch(`${srv.baseUrl}/api/place-alarms/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        latitude: CHAUMUHANI_LAT,
        longitude: CHAUMUHANI_LNG,
        accuracyMeters: 14,
        occurredAtIso: '2026-11-20T12:00:00.000Z',
      }),
    });
    assert.equal(evalRes.status, 200);
    const evalJson = (await evalRes.json()) as {
      createdEvents: Array<Record<string, unknown>>;
      pushDeliveredCount: number;
    };
    assert.equal(evalJson.createdEvents.length, 1);
    assert.equal(evalJson.pushDeliveredCount, 1);
    assert.equal('latitude' in evalJson.createdEvents[0], false);
    assert.equal('longitude' in evalJson.createdEvents[0], false);

    // Snooze preserves original coordinates & radius
    const snoozeRes = await fetch(`${srv.baseUrl}/api/place-alarms/actions/snooze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ alarmId: alarm1.id, minutes: 30 }),
    });
    assert.equal(snoozeRes.status, 200);
    const snoozedAlarm = ((await snoozeRes.json()) as { alarm: PlaceAlarm }).alarm;
    assert.equal(snoozedAlarm.latitude, CHAUMUHANI_LAT);
    assert.equal(snoozedAlarm.radiusMeters, 300);

    // Complete requires explicit confirmed: true
    const unconfirmedComplete = await fetch(`${srv.baseUrl}/api/place-alarms/actions/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ alarmId: alarm1.id, confirmed: false }),
    });
    assert.equal(unconfirmedComplete.status, 400);

    // Confirmed complete marks task done, disables alarm1, and leaves siblingAlarm intact
    const confirmedComplete = await fetch(`${srv.baseUrl}/api/place-alarms/actions/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ alarmId: alarm1.id, confirmed: true }),
    });
    assert.equal(confirmedComplete.status, 200);
    const completeJson = (await confirmedComplete.json()) as {
      completed: boolean;
      alarmAction: string;
      alarm: PlaceAlarm;
      task: { isDone: boolean };
    };
    assert.equal(completeJson.completed, true);
    assert.equal(completeJson.alarmAction, 'disabled');
    assert.equal(completeJson.alarm.active, false);
    assert.equal(completeJson.task.isDone, true);

    const siblingAfter = await srv.store.getAlarm(USER_A, siblingAlarm.id);
    assert.equal(siblingAfter?.active, true);

    // Deleting alarm1 cascades to its Place Alarm events
    const delRes = await fetch(`${srv.baseUrl}/api/place-alarms/${alarm1.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { deleted: boolean; deletedEventsCount: number };
    assert.equal(delJson.deleted, true);
    assert.equal(delJson.deletedEventsCount, 1);
  } finally {
    await srv.close();
  }
});

test('Geocode proxy forwards upstream 429 RESOURCE_EXHAUSTED quota error cleanly', async () => {
  const srv = await startPlaceAlarmTestServer({
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }), { status: 429 }),
  });
  try {
    const res = await fetch(`${srv.baseUrl}/api/place-alarms/geocode?address=Banani`, {
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.equal(res.status, 429);
    const json = (await res.json()) as { code: string; quotaExceeded: boolean };
    assert.equal(json.code, 'RESOURCE_EXHAUSTED');
    assert.equal(json.quotaExceeded, true);
  } finally {
    await srv.close();
  }
});
