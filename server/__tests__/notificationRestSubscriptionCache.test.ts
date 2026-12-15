import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FirestoreNotificationStore,
  InMemoryNotificationStore,
  makeSubscriptionId,
} from '../notifications/notificationStore.ts';

const authUser = {
  uid: 'rest-fallback-user',
  idToken: 'test-token',
} as never;

const endpoint = 'https://push.example/device';
const remoteSubscription = {
  id: makeSubscriptionId(endpoint),
  ownerId: 'rest-fallback-user',
  endpoint,
  keys: { p256dh: 'public-key', auth: 'auth-key' },
  deviceLabel: 'Test device',
  userAgent: 'PaceFlow test',
  active: true,
  createdAtIso: '2026-12-15T00:00:00.000Z',
  updatedAtIso: '2026-12-15T00:00:00.000Z',
};

function createRestFallbackStore(cachePath: string, docs = [remoteSubscription]) {
  const store = Object.create(
    FirestoreNotificationStore.prototype
  ) as FirestoreNotificationStore;
  Object.defineProperty(store, 'adminDb', { value: null });
  Object.defineProperty(store, 'runtimeMirror', {
    value: new InMemoryNotificationStore(cachePath),
  });
  Object.defineProperty(store, 'restQuerySubcollection', {
    value: async () => docs,
  });
  return store;
}

test('REST fallback does not reactivate an expired subscription from stale remote data after restart', async () => {
  const cachePath = path.join(
    os.tmpdir(),
    `paceflow-rest-subscriptions-${process.pid}-${Date.now()}.json`
  );
  try {
    const firstStore = createRestFallbackStore(cachePath);
    const [subscription] = await firstStore.listSubscriptions(authUser);
    assert.equal(subscription?.active, true);

    await firstStore.deactivateBackgroundSubscription(subscription!);
    const afterDeactivation = await firstStore.listSubscriptions(authUser);
    assert.equal(afterDeactivation[0]?.active, false);

    const restartedStore = createRestFallbackStore(cachePath);
    const afterRestart = await restartedStore.listSubscriptions(authUser);
    assert.equal(afterRestart.length, 1);
    assert.equal(afterRestart[0]?.active, false);
  } finally {
    if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
  }
});

test('REST fallback applies a remote inactive subscription to its local cache', async () => {
  const cachePath = path.join(
    os.tmpdir(),
    `paceflow-rest-subscriptions-inactive-${process.pid}-${Date.now()}.json`
  );
  try {
    const store = createRestFallbackStore(cachePath, [{
      ...remoteSubscription,
      active: false,
    }]);
    const mirror = new InMemoryNotificationStore(cachePath);
    await mirror.upsertSubscription(authUser, {
      endpoint,
      keys: remoteSubscription.keys,
      deviceLabel: remoteSubscription.deviceLabel,
      userAgent: remoteSubscription.userAgent,
    });
    Object.defineProperty(store, 'runtimeMirror', { value: mirror });

    const subscriptions = await store.listSubscriptions(authUser);
    assert.equal(subscriptions.length, 1);
    assert.equal(subscriptions[0]?.active, false);
  } finally {
    if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
  }
});
