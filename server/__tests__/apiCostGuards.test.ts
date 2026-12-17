import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { createServerApp } from '../app.ts';
import { createPerUserRateLimit } from '../http/perUserRateLimit.ts';

// Cost guards on paid or message-sending endpoints, and baseline response headers.

async function withServer<T>(app: express.Express, run: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function appWithLimits() {
  return createServerApp({
    tokenVerifier: async (token) => ({ uid: token, emailVerified: true, idToken: token }),
    aiRateLimit: { max: 2, windowMs: 60_000 },
    knockRateLimit: { max: 1, windowMs: 60_000 },
  });
}

const post = (baseUrl: string, path: string, user: string) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' },
    body: '{}',
  });

test('AI endpoints share one per-user budget and answer 429 with Retry-After once it is spent', async () => {
  await withServer(appWithLimits(), async (baseUrl) => {
    assert.notEqual((await post(baseUrl, '/api/ai/chat', 'alice')).status, 429);
    assert.notEqual((await post(baseUrl, '/api/ai/plan-helper', 'alice')).status, 429);

    const limited = await post(baseUrl, '/api/ai/batch', 'alice');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    const body = (await limited.json()) as { code: string; retryAfterSeconds: number };
    assert.equal(body.code, 'rate_limited');
    assert.ok(body.retryAfterSeconds > 0);

    // Another user has their own budget.
    assert.notEqual((await post(baseUrl, '/api/ai/chat', 'bob')).status, 429);
  });
});

test('WhatsApp reminder knocks have their own, smaller budget', async () => {
  await withServer(appWithLimits(), async (baseUrl) => {
    assert.notEqual((await post(baseUrl, '/api/reminders/knock', 'alice')).status, 429);
    assert.equal((await post(baseUrl, '/api/reminders/knock', 'alice')).status, 429);
    // Knocks do not spend the AI budget.
    assert.notEqual((await post(baseUrl, '/api/ai/chat', 'alice')).status, 429);
  });
});

test('requests without a sign-in are rejected before they reach the budget', async () => {
  await withServer(appWithLimits(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', body: '{}' });
    assert.equal(response.status, 401);
  });
});

test('the budget refills when the window ends', () => {
  let nowMs = 0;
  const limit = createPerUserRateLimit({ scope: 'AI', max: 1, windowMs: 1_000, now: () => nowMs });
  const call = () => {
    let status = 200;
    let passed = false;
    const res = {
      setHeader() {},
      status(code: number) {
        status = code;
        return { json() {} };
      },
    };
    limit({ authUser: { uid: 'alice' } } as never, res as never, () => {
      passed = true;
    });
    return passed ? 200 : status;
  };
  assert.equal(call(), 200);
  assert.equal(call(), 429);
  nowMs = 999;
  assert.equal(call(), 429);
  nowMs = 1_000;
  assert.equal(call(), 200);
});

test('responses carry nosniff and a referrer policy, and do not advertise Express', async () => {
  await withServer(appWithLimits(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/health`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(response.headers.get('x-powered-by'), null);
  });
});
