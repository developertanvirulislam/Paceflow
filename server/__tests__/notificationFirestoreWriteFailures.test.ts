import assert from 'node:assert/strict';
import test from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import {
  createDefaultNotificationPreferences,
  type NotificationQueueRecord,
} from '../notifications/notificationScheduler.ts';
import {
  FirestoreNotificationStore,
  InMemoryNotificationStore,
} from '../notifications/notificationStore.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';

const authUser = {
  uid: 'firestore-write-failure-user',
  idToken: 'test-token',
} as unknown as AuthenticatedFirebaseUser;

function createFailingStore(): FirestoreNotificationStore {
  const db = {
    doc() {
      return {
        async get() {
          throw new Error('Firestore unavailable');
        },
        async set() {
          throw new Error('Firestore unavailable');
        },
      };
    },
    collection() {
      return {
        async get() {
          throw new Error('Firestore unavailable');
        },
      };
    },
    async runTransaction() {
      throw new Error('Firestore unavailable');
    },
  };
  const store = Object.create(FirestoreNotificationStore.prototype) as FirestoreNotificationStore;
  Object.defineProperty(store, 'adminDb', { value: db as unknown as Firestore });
  Object.defineProperty(store, 'runtimeMirror', { value: new InMemoryNotificationStore() });
  return store;
}

test('Admin Firestore preference write failures are returned to the caller', async () => {
  const store = createFailingStore();
  await assert.rejects(
    () => store.savePreferences(authUser, createDefaultNotificationPreferences(authUser.uid)),
    /Firestore unavailable/
  );
});

test('Admin Firestore queue write failures are returned to the caller', async () => {
  const store = createFailingStore();
  const item: Omit<NotificationQueueRecord, 'createdAtIso' | 'updatedAtIso'> = {
    id: 'ntf_write_failure',
    ownerId: authUser.uid,
    taskId: 'task-1',
    taskTitle: 'Write failure test',
    type: 'task_starting',
    idempotencyKey: 'write-failure-key',
    scheduleRevision: 1,
    dayDate: '2026-12-15',
    scheduledTime: '09:00',
    triggerAtIso: '2026-12-15T09:00:00.000Z',
    title: 'Start task',
    body: 'Test',
    status: 'scheduled',
    attempts: 0,
  };

  await assert.rejects(
    () => store.createOrUpdateQueueItem(authUser, item),
    /Firestore unavailable/
  );
});

test('Admin Firestore read failures do not fall back to stale local preferences', async () => {
  const store = createFailingStore();
  await assert.rejects(() => store.getPreferences(authUser), /Firestore unavailable/);
});

test('Admin Firestore read failures do not return stale local subscriptions or tasks', async () => {
  const store = createFailingStore();
  await assert.rejects(() => store.listSubscriptions(authUser), /Firestore unavailable/);
  await assert.rejects(() => store.listTasks(authUser), /Firestore unavailable/);
  await assert.rejects(() => store.getTask(authUser, 'task-1'), /Firestore unavailable/);
});
