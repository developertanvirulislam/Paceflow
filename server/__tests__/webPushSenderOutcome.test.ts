import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import test from 'node:test';
import { generateVAPIDKeys } from 'web-push';
import { classifySendResult } from '../notifications/notificationDeliveryLedger.ts';
import {
  createWebPushSender,
  type WebPushTransport,
} from '../notifications/vapidConfig.ts';

const vapid = generateVAPIDKeys();
const validConfig = () => ({
  publicKey: vapid.publicKey,
  privateKey: vapid.privateKey,
  subject: 'mailto:push-tests@example.invalid',
  keyValid: true,
  subjectValid: true,
});

function subscriptionKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url'),
  };
}

const payload = {
  title: 'Test',
  body: 'Body',
  taskId: 'task-1',
  notificationId: 'ntf-1',
  type: 'task_starting',
  scheduledTime: '09:00',
};

function fakeTransport(send: WebPushTransport['sendNotification']) {
  const calls = { generate: 0, send: 0 };
  const transport: WebPushTransport = {
    generateRequestDetails: () => {
      calls.generate += 1;
      return {};
    },
    sendNotification: (...args) => {
      calls.send += 1;
      return send(...args);
    },
  };
  return { transport, calls };
}

const subscription = { endpoint: 'https://push.example.invalid/sub', keys: subscriptionKeys() };

test('missing VAPID keys are a retryable rejection with no network request', async () => {
  const { transport, calls } = fakeTransport(async () => ({ statusCode: 201 }));
  const send = createWebPushSender({
    transport,
    resolveConfig: () => ({ ...validConfig(), keyValid: false, warning: 'keys missing' }),
  });
  const result = await send(subscription, payload);
  assert.equal(result.outcome, 'rejected');
  assert.equal(result.retryable, true);
  assert.equal(calls.send, 0);
  assert.equal(classifySendResult(result).outcome.kind, 'rejected');
});

test('a request that cannot be built is a permanent rejection before any network I/O', async () => {
  const { transport, calls } = fakeTransport(async () => ({ statusCode: 201 }));
  transport.generateRequestDetails = () => {
    throw new Error('bad p256dh');
  };
  const send = createWebPushSender({ transport, resolveConfig: validConfig });
  const result = await send(subscription, payload);
  assert.deepEqual(classifySendResult(result).outcome, {
    kind: 'rejected',
    errorCode: 'request_invalid',
    retryable: false,
  });
  assert.equal(calls.send, 0);
});

test('push service responses are classified by status', async () => {
  const cases: Array<[unknown, string, boolean]> = [
    [{ statusCode: 201 }, 'delivered', false],
    [Object.assign(new Error('Received unexpected response code'), { statusCode: 410 }), 'rejected', true],
    [Object.assign(new Error('Received unexpected response code'), { statusCode: 503 }), 'rejected', false],
    [Object.assign(new Error('Received unexpected response code'), { statusCode: 504 }), 'unknown', false],
  ];
  for (const [response, kind, gone] of cases) {
    const { transport } = fakeTransport(async () => {
      if (response instanceof Error) throw response;
      return response as { statusCode: number };
    });
    const send = createWebPushSender({ transport, resolveConfig: validConfig });
    const classified = classifySendResult(await send(subscription, payload));
    assert.equal(classified.outcome.kind, kind);
    assert.equal(classified.subscriptionGone, gone);
  }
});

test('network failures are rejected only when no connection was made', async () => {
  const cases: Array<[Error, string]> = [
    [Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }), 'rejected'],
    [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'rejected'],
    [Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), 'unknown'],
    [new Error('Socket timeout'), 'unknown'],
    [new Error('anything else'), 'unknown'],
  ];
  for (const [error, kind] of cases) {
    const { transport } = fakeTransport(async () => {
      throw error;
    });
    const send = createWebPushSender({ transport, resolveConfig: validConfig });
    const result = await send(subscription, payload);
    assert.equal(classifySendResult(result).outcome.kind, kind, error.message);
    assert.equal(result.statusCode, undefined, 'a network failure must not look like an HTTP status');
  }
});

test('the deadline really ends a stalled request and reports an unknown outcome', { timeout: 15_000 }, async () => {
  let closedByClient!: () => void;
  const socketClosed = new Promise<void>((resolve) => { closedByClient = resolve; });
  // Accepts the TCP connection and never answers the TLS handshake.
  const server = net.createServer((socket) => {
    // Discard the TLS hello so 'end' and 'close' are emitted when the client
    // ends the connection (a paused socket would never report it).
    socket.resume();
    socket.on('error', () => undefined);
    socket.on('close', () => closedByClient());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;

  try {
    const send = createWebPushSender({
      resolveConfig: validConfig,
      deadlineMs: 300,
      socketTimeoutMs: 10_000,
    });
    const started = Date.now();
    const result = await send(
      { endpoint: `https://127.0.0.1:${port}/push/stalled`, keys: subscriptionKeys() },
      payload
    );
    const elapsed = Date.now() - started;

    assert.deepEqual(classifySendResult(result).outcome, {
      kind: 'unknown',
      errorCode: 'transport_deadline',
    });
    assert.ok(elapsed < 5_000, `deadline should end the request quickly, took ${elapsed} ms`);
    await socketClosed; // the connection was really closed, not abandoned
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a refused connection is a retryable rejection', { timeout: 15_000 }, async () => {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const send = createWebPushSender({ resolveConfig: validConfig, deadlineMs: 10_000 });
  const result = await send(
    { endpoint: `https://127.0.0.1:${port}/push/closed`, keys: subscriptionKeys() },
    payload
  );
  assert.deepEqual(classifySendResult(result).outcome, {
    kind: 'rejected',
    errorCode: 'connect_failed',
    retryable: true,
  });
});
