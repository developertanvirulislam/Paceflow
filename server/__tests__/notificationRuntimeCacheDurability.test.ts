import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';
import {
  createDefaultNotificationPreferences,
} from '../notifications/notificationScheduler.ts';
import { InMemoryNotificationStore } from '../notifications/notificationStore.ts';

function makeTempDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'paceflow-notification-cache-'));
}

const authUser: AuthenticatedFirebaseUser = {
  uid: 'runtime-cache-test-user',
  emailVerified: true,
  idToken: 'test-token',
};

test('notification runtime cache is atomically persisted and reloadable', async () => {
  const directory = makeTempDirectory();
  try {
    const cachePath = path.join(directory, 'runtime.json');
    const store = new InMemoryNotificationStore(cachePath);
    const subscription = await store.upsertSubscription(authUser, {
      endpoint: 'https://push.example.invalid/runtime-cache',
      keys: { p256dh: 'public-key', auth: 'auth-key' },
      deviceLabel: 'Test device',
      userAgent: 'Runtime cache test',
    });

    const reloaded = new InMemoryNotificationStore(cachePath);
    assert.deepEqual(await reloaded.listSubscriptions(authUser), [subscription]);
    assert.deepEqual(fs.readdirSync(directory), ['runtime.json']);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('notification runtime cache write failures surface and pause background dispatch', async () => {
  const directory = makeTempDirectory();
  try {
    const blockingFile = path.join(directory, 'not-a-directory');
    fs.writeFileSync(blockingFile, 'block');
    const store = new InMemoryNotificationStore(path.join(blockingFile, 'runtime.json'));

    await assert.rejects(
      store.savePreferences(authUser, createDefaultNotificationPreferences(authUser.uid)),
      /Failed to persist notification runtime cache/
    );
    assert.throws(
      () => store.listDueDispatchSnapshot(),
      /background dispatch is paused/
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('corrupt notification runtime cache fails startup instead of silently resetting state', () => {
  const directory = makeTempDirectory();
  try {
    const cachePath = path.join(directory, 'runtime.json');
    fs.writeFileSync(cachePath, '{invalid json');
    assert.throws(
      () => new InMemoryNotificationStore(cachePath),
      /Refusing to start with empty notification state/
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('notification runtime cache rejects malformed bucket shapes at startup', () => {
  const malformedCaches = [
    { subscriptions: { owner: { endpoint: 'not-an-array' } } },
    { queue: { owner: [null] } },
    { preferences: { owner: [] } },
  ];

  for (const malformed of malformedCaches) {
    const directory = makeTempDirectory();
    try {
      const cachePath = path.join(directory, 'runtime.json');
      fs.writeFileSync(cachePath, JSON.stringify(malformed));
      assert.throws(
        () => new InMemoryNotificationStore(cachePath),
        /Refusing to start with empty notification state/
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});
