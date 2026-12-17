import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { createNotificationRouter } from '../routes/notificationRoutes.ts';
import { InMemoryNotificationStore, type NotificationStore } from '../notifications/notificationStore.ts';
import { createDefaultNotificationPreferences } from '../notifications/notificationScheduler.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';

const OWNER = 'process-due-route-user';
const authUser = { uid: OWNER, idToken: 'valid-token' } as AuthenticatedFirebaseUser;
const CRON_SECRET = 'test-cron-secret-value';

/** A store with one due job, its task and one active device. */
async function storeWithDueJob(): Promise<InMemoryNotificationStore> {
  const store = new InMemoryNotificationStore();
  await store.savePreferences(authUser, {
    ...createDefaultNotificationPreferences(OWNER),
    timezone: 'UTC',
    quietHoursEnabled: false,
    weekendNotificationsEnabled: true,
  });
  store.seedTask(OWNER, {
    id: 'task-1',
    ownerId: OWNER,
    title: 'Write report',
    dayDate: '2026-12-17',
    scheduledTime: '09:00',
    estimatedMinutes: 30,
    isDone: false,
    status: 'pending',
    scheduleRevision: 1,
  });
  await store.upsertSubscription(authUser, {
    endpoint: 'https://push.example.test/device',
    keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    deviceLabel: 'Test device',
    userAgent: 'test',
  });
  await store.createOrUpdateQueueItem(authUser, {
    id: 'ntf_process_due_route',
    ownerId: OWNER,
    taskId: 'task-1',
    taskTitle: 'Write report',
    type: 'task_starting',
    idempotencyKey: `${OWNER}::task-1::rev1::task_starting::2026-12-17::09:00`,
    scheduleRevision: 1,
    dayDate: '2026-12-17',
    scheduledTime: '09:00',
    triggerAtIso: new Date(Date.now() - 5_000).toISOString(),
    title: 'Start now: Write report',
    body: 'Scheduled for 09:00.',
    status: 'scheduled',
    attempts: 0,
  });
  return store;
}

function createRouter(store: NotificationStore, options: { isProduction: boolean; isDispatchEnabled?: () => boolean }) {
  const sends: string[] = [];
  const { router, runDueProcessor } = createNotificationRouter({
    store,
    isProduction: options.isProduction,
    isDispatchEnabled: options.isDispatchEnabled,
    tokenVerifier: async (token: string) => {
      if (token === 'valid-token') return authUser;
      throw new Error('Invalid token');
    },
    webPushSender: async (sub) => {
      sends.push(sub.endpoint);
      return { ok: true, statusCode: 201 };
    },
  });
  return { router, runDueProcessor, sends };
}

async function withServer<T>(router: express.Router, fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use('/api/notifications', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function postProcessDue(baseUrl: string, headers: Record<string, string>) {
  const res = await fetch(`${baseUrl}/api/notifications/process-due`, { method: 'POST', headers });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function withCronSecret<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.NOTIFICATION_CRON_SECRET;
  process.env.NOTIFICATION_CRON_SECRET = CRON_SECRET;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.NOTIFICATION_CRON_SECRET;
    else process.env.NOTIFICATION_CRON_SECRET = previous;
  }
}

test('the due processor never dispatches through a store without a delivery ledger', async () => {
  const store = await storeWithDueJob();
  const withoutLedger = new Proxy(store, {
    get: (target, property, receiver) =>
      property === 'getDeliveryLedger' ? undefined : Reflect.get(target, property, receiver),
  });
  const refused = createRouter(withoutLedger, { isProduction: false });
  const result = await refused.runDueProcessor();
  assert.equal(result.checked, 0);
  assert.deepEqual(refused.sends, []);
  const job = await store.getNotificationById(authUser, 'ntf_process_due_route');
  assert.equal(job?.status, 'scheduled');
  assert.equal(job?.dispatchLeaseToken, undefined);

  // The same store with its ledger sends the reminder once.
  const allowed = createRouter(store, { isProduction: false });
  const sent = await allowed.runDueProcessor();
  assert.equal(sent.sent, 1);
  assert.equal(allowed.sends.length, 1);
  assert.equal((await store.getNotificationById(authUser, 'ntf_process_due_route'))?.status, 'sent');
});

test('in production, process-due accepts only the cron secret and obeys the dispatch gate', async () => {
  await withCronSecret(async () => {
    const store = await storeWithDueJob();

    // Code-level block: no staging evidence recorded, so dispatch is disabled.
    const blocked = createRouter(store, { isProduction: true });
    await withServer(blocked.router, async (baseUrl) => {
      const signedIn = await postProcessDue(baseUrl, { authorization: 'Bearer valid-token' });
      assert.equal(signedIn.status, 401);
      const wrongSecret = await postProcessDue(baseUrl, { 'x-cron-secret': 'not-the-secret' });
      assert.equal(wrongSecret.status, 401);
      const cron = await postProcessDue(baseUrl, { 'x-cron-secret': CRON_SECRET });
      assert.equal(cron.status, 503);
      assert.equal(cron.body.code, 'dispatch_disabled');
    });
    assert.deepEqual(blocked.sends, []);
    assert.equal((await store.getNotificationById(authUser, 'ntf_process_due_route'))?.status, 'scheduled');

    // Once the deployment allows dispatch, the cron path runs it for everyone.
    const enabled = createRouter(store, { isProduction: true, isDispatchEnabled: () => true });
    await withServer(enabled.router, async (baseUrl) => {
      const signedIn = await postProcessDue(baseUrl, { authorization: 'Bearer valid-token' });
      assert.equal(signedIn.status, 401);
      const cron = await postProcessDue(baseUrl, { 'x-cron-secret': CRON_SECRET });
      assert.equal(cron.status, 200);
      assert.equal(cron.body.scope, 'all');
      assert.equal(cron.body.sent, 1);
    });
    assert.equal(enabled.sends.length, 1);
  });
});

test('outside production, a signed-in user can flush due reminders unless dispatch is disabled', async () => {
  const store = await storeWithDueJob();
  const disabled = createRouter(store, { isProduction: false, isDispatchEnabled: () => false });
  await withServer(disabled.router, async (baseUrl) => {
    const invalid = await postProcessDue(baseUrl, { authorization: 'Bearer wrong-token' });
    assert.equal(invalid.status, 401);
    const missing = await postProcessDue(baseUrl, {});
    assert.equal(missing.status, 401);
    const valid = await postProcessDue(baseUrl, { authorization: 'Bearer valid-token' });
    assert.equal(valid.status, 503);
    assert.equal(valid.body.code, 'dispatch_disabled');
  });
  assert.deepEqual(disabled.sends, []);

  const enabled = createRouter(store, { isProduction: false });
  await withServer(enabled.router, async (baseUrl) => {
    const valid = await postProcessDue(baseUrl, { authorization: 'Bearer valid-token' });
    assert.equal(valid.status, 200);
    assert.equal(valid.body.scope, 'user_trigger');
    assert.equal(valid.body.sent, 1);
  });
});

test('process-due reports a failing due processor as a server error', async () => {
  const store = await storeWithDueJob();
  const failing = new Proxy(store, {
    get: (target, property, receiver) =>
      property === 'listDueDispatchSnapshot'
        ? async () => { throw new Error('Firestore unavailable'); }
        : Reflect.get(target, property, receiver),
  });
  await withCronSecret(async () => {
    const { router, sends } = createRouter(failing, { isProduction: false });
    await withServer(router, async (baseUrl) => {
      const res = await postProcessDue(baseUrl, { 'x-cron-secret': CRON_SECRET });
      assert.equal(res.status, 500);
      assert.equal(res.body.code, 'server_error');
    });
    assert.deepEqual(sends, []);
  });
});
