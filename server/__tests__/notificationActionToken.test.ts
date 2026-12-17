import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('configured action-token secret survives independent module instances and binds task IDs strictly', async () => {
  const previousSecret = process.env.NOTIFICATION_ACTION_SECRET;
  const stableSecret = 'test-only-notification-action-secret-with-sufficient-entropy';
  process.env.NOTIFICATION_ACTION_SECRET = stableSecret;

  try {
    const signer = await import('../notifications/actionToken.ts') as typeof import('../notifications/actionToken.ts');
    const verifierPath = '../notifications/actionToken.ts?instance=independent-worker';
    const independentVerifier = await import(verifierPath) as typeof import('../notifications/actionToken.ts');

    const params = {
      ownerId: 'owner-test',
      notificationId: 'notification-test',
      taskId: 'task-test',
      nowMs: 1_800_000_000_000,
      ttlSeconds: 300,
    };
    const token = signer.signNotificationActionToken(params);

    const verified = independentVerifier.verifyNotificationActionToken(token, {
      notificationId: params.notificationId,
      taskId: params.taskId,
      nowMs: params.nowMs,
    });
    assert.equal(verified.valid, true);

    const rotatedVerifierPath = '../notifications/actionToken.ts?instance=rotated-secret';
    process.env.NOTIFICATION_ACTION_SECRET = 'different-test-only-secret-after-rotation';
    const rotatedVerifier = await import(rotatedVerifierPath) as typeof import('../notifications/actionToken.ts');
    const rejectedAfterRotation = rotatedVerifier.verifyNotificationActionToken(token, {
      notificationId: params.notificationId,
      taskId: params.taskId,
      nowMs: params.nowMs,
    });
    assert.equal(rejectedAfterRotation.valid, false);
    if (!rejectedAfterRotation.valid) {
      assert.equal(rejectedAfterRotation.reason, 'Invalid action token signature.');
    }

    process.env.NOTIFICATION_ACTION_SECRET = stableSecret;
    const emptyTaskSignerPath = '../notifications/actionToken.ts?instance=empty-task-signer';
    const emptyTaskSigner = await import(emptyTaskSignerPath) as typeof import('../notifications/actionToken.ts');
    const emptyTaskToken = emptyTaskSigner.signNotificationActionToken({
      ...params,
      taskId: '',
    });
    const emptyTaskVerifierPath = '../notifications/actionToken.ts?instance=empty-task-verifier';
    const emptyTaskVerifier = await import(emptyTaskVerifierPath) as typeof import('../notifications/actionToken.ts');
    const rejectedEmptyTask = emptyTaskVerifier.verifyNotificationActionToken(emptyTaskToken, {
      notificationId: params.notificationId,
      taskId: params.taskId,
      nowMs: params.nowMs,
    });
    assert.equal(rejectedEmptyTask.valid, false);
    if (!rejectedEmptyTask.valid) {
      assert.equal(rejectedEmptyTask.reason, 'Action token taskId mismatch.');
    }
  } finally {
    if (previousSecret === undefined) delete process.env.NOTIFICATION_ACTION_SECRET;
    else process.env.NOTIFICATION_ACTION_SECRET = previousSecret;
  }
});

test('configured action-token secret verifies across separate OS processes', () => {
  const stableSecret = 'test-only-subprocess-action-secret-with-sufficient-entropy';
  // A file:// URL, not a filesystem path: ESM rejects "D:\\..." as an unknown URL scheme on Windows.
  const modulePath = new URL('../notifications/actionToken.ts', import.meta.url).href;
  const params = {
    ownerId: 'subprocess-owner',
    notificationId: 'subprocess-notification',
    taskId: 'subprocess-task',
    nowMs: 1_800_000_000_000,
    ttlSeconds: 300,
  };
  const childEnv = {
    ...process.env,
    NOTIFICATION_ACTION_SECRET: stableSecret,
  };

  const signerScript = `
    import { signNotificationActionToken } from ${JSON.stringify(modulePath)};
    const params = ${JSON.stringify(params)};
    process.stdout.write(signNotificationActionToken(params));
  `;
  const signed = spawnSync(process.execPath, ['--eval', signerScript], {
    encoding: 'utf8',
    env: childEnv,
  });
  assert.equal(signed.status, 0, signed.stderr);
  const token = signed.stdout.trim();
  assert.ok(token.includes('.'), 'Expected child process to emit a signed token');

  const verifierScript = `
    import { verifyNotificationActionToken } from ${JSON.stringify(modulePath)};
    const result = verifyNotificationActionToken(${JSON.stringify(token)}, {
      notificationId: ${JSON.stringify(params.notificationId)},
      taskId: ${JSON.stringify(params.taskId)},
      nowMs: ${params.nowMs},
    });
    process.stdout.write(JSON.stringify(result));
  `;
  const verified = spawnSync(process.execPath, ['--eval', verifierScript], {
    encoding: 'utf8',
    env: childEnv,
  });
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout), {
    valid: true,
    payload: {
      ownerId: params.ownerId,
      notificationId: params.notificationId,
      taskId: params.taskId,
      exp: params.nowMs + params.ttlSeconds * 1000,
    },
  });

  const rotated = spawnSync(process.execPath, ['--eval', verifierScript], {
    encoding: 'utf8',
    env: {
      ...childEnv,
      NOTIFICATION_ACTION_SECRET: 'different-test-only-subprocess-secret-after-rotation',
    },
  });
  assert.equal(rotated.status, 0, rotated.stderr);
  assert.deepEqual(JSON.parse(rotated.stdout), {
    valid: false,
    reason: 'Invalid action token signature.',
  });
});
