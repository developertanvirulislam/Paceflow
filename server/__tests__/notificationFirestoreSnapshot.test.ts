import assert from 'node:assert/strict';
import test from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import {
  FirestoreNotificationStore,
  InMemoryNotificationStore,
} from '../notifications/notificationStore.ts';

type Row = { path: string; id: string; data: Record<string, unknown> };

function createFakeFirestore(rows: Row[]) {
  const matchesCollection = (row: Row, collectionPath: string) =>
    row.path.startsWith(`${collectionPath}/`) &&
    row.path.slice(collectionPath.length + 1).split('/').length === 1;

  class Query {
    private filters: Array<[string, string, unknown]> = [];
    constructor(private readonly source: Row[]) {}
    where(field: string, op: string, value: unknown) {
      this.filters.push([field, op, value]);
      return this;
    }
    async get() {
      const docs = this.source.filter((row) => this.filters.every(([field, op, value]) => {
        const actual = row.data[field];
        if (op === '<=') return String(actual ?? '') <= String(value);
        if (op === '==') return actual === value;
        if (op === 'in') return Array.isArray(value) && value.includes(actual);
        return false;
      })).map((row) => ({
        id: row.id,
        data: () => ({ ...row.data }),
      }));
      return { docs };
    }
  }

  const db = {
    collectionGroup(name: string) {
      return new Query(rows.filter((row) => row.path.split('/').at(-2) === name));
    },
    collection(path: string) {
      return new Query(rows.filter((row) => matchesCollection(row, path)));
    },
    doc(path: string) {
      const row = rows.find((item) => item.path === path);
      return {
        async get() {
          return {
            id: row?.id ?? path.split('/').at(-1) ?? '',
            exists: Boolean(row),
            data: () => row ? { ...row.data } : undefined,
          };
        },
        async set(data: Record<string, unknown>) {
          if (row) Object.assign(row.data, data);
          else rows.push({ path, id: path.split('/').at(-1) ?? '', data: { ...data } });
        },
      };
    },
    // Queue writes decide the dispatch generation inside a transaction.
    async runTransaction<T>(
      callback: (transaction: {
        get(ref: { get(): Promise<unknown> }): Promise<unknown>;
        set(ref: { set(data: Record<string, unknown>): Promise<void> }, data: Record<string, unknown>): void;
      }) => Promise<T>
    ): Promise<T> {
      const writes: Array<() => Promise<void>> = [];
      const result = await callback({
        get: (ref) => ref.get(),
        set: (ref, data) => { writes.push(() => ref.set(data)); },
      });
      for (const write of writes) await write();
      return result;
    },
  };
  return db as unknown as Firestore;
}

function makeStore(db: Firestore): FirestoreNotificationStore {
  const store = Object.create(FirestoreNotificationStore.prototype) as FirestoreNotificationStore;
  Object.defineProperty(store, 'adminDb', { value: db });
  Object.defineProperty(store, 'runtimeMirror', { value: new InMemoryNotificationStore() });
  return store;
}

test('Firestore dispatch snapshot hydrates due jobs and shared notification context for every owner', async () => {
  const rows: Row[] = [
    {
      path: 'users/user-a/notificationQueue/job-due',
      id: 'job-due',
      data: {
        ownerId: 'user-a',
        taskId: 'task-1',
        taskTitle: 'Due task',
        type: 'task_starting',
        idempotencyKey: 'due-key',
        scheduleRevision: 2,
        triggerAtIso: '2000-01-01T09:00:00.000Z',
        status: 'scheduled',
        attempts: 0,
      },
    },
    {
      path: 'users/user-a/notificationQueue/job-future',
      id: 'job-future',
      data: {
        ownerId: 'user-a',
        triggerAtIso: '2999-01-01T09:00:00.000Z',
        status: 'scheduled',
      },
    },
    {
      path: 'users/user-a/notificationQueue/job-cancelled',
      id: 'job-cancelled',
      data: {
        ownerId: 'user-a',
        triggerAtIso: '2000-01-01T09:00:00.000Z',
        status: 'cancelled',
      },
    },
    {
      path: 'users/user-a/pushSubscriptions/sub-1',
      id: 'sub-1',
      data: {
        ownerId: 'user-a',
        endpoint: 'https://push.example/endpoint',
        keys: { p256dh: 'public-key', auth: 'auth-key' },
        active: true,
      },
    },
    {
      path: 'users/user-a/tasks/task-1',
      id: 'task-1',
      data: {
        ownerId: 'user-a',
        title: 'Due task',
        status: 'pending',
        scheduleRevision: 2,
      },
    },
    {
      path: 'users/user-a/notificationPreferences/default',
      id: 'default',
      data: { ownerId: 'user-a', enabled: false, timezone: 'Asia/Dhaka' },
    },
    {
      path: 'users/user-a/notificationDispatchContext/current',
      id: 'current',
      data: {
        ownerId: 'user-a',
        classSessions: [{ id: 'class-1' }],
        sleepSchedules: [{ id: 'sleep-1' }],
        sleepOverrides: [{ id: 'override-1' }],
      },
    },
  ];

  const sharedDb = createFakeFirestore(rows);
  const workerA = makeStore(sharedDb);
  const workerB = makeStore(sharedDb);
  const now = new Date('2026-12-15T08:01:00.000Z');
  const [snapshot, secondWorkerSnapshot] = await Promise.all([
    workerA.listDueDispatchSnapshot(now),
    workerB.listDueDispatchSnapshot(now),
  ]);

  assert.deepEqual(snapshot.jobs.map((job) => job.id), ['job-due']);
  assert.deepEqual(secondWorkerSnapshot.jobs.map((job) => job.id), ['job-due']);
  assert.equal(snapshot.preferencesByOwner.get('user-a')?.enabled, false);
  assert.equal(snapshot.preferencesByOwner.get('user-a')?.timezone, 'Asia/Dhaka');
  assert.equal(snapshot.subscriptionsByOwner.get('user-a')?.length, 1);
  assert.equal(snapshot.tasksByOwnerAndId.get('user-a::task-1')?.title, 'Due task');
  assert.equal(snapshot.classSessionsByOwner.get('user-a')?.length, 1);
  assert.equal(snapshot.sleepSchedulesByOwner.get('user-a')?.length, 1);
  assert.equal(snapshot.sleepOverridesByOwner.get('user-a')?.length, 1);

  const authUser = { uid: 'user-a', idToken: 'test-token' } as never;
  const remoteJob = await workerB.getNotificationById(authUser, 'job-due');
  const remoteHistory = await workerB.listQueue(authUser);
  const remoteContext = await workerB.getSuppressionContext('user-a');
  assert.equal(remoteJob?.id, 'job-due');
  assert.equal(remoteHistory.some((job) => job.id === 'job-due'), true);
  assert.equal(remoteContext.classSessions.length, 1);
  assert.equal(remoteContext.sleepSchedules.length, 1);
  assert.equal(remoteContext.sleepOverrides.length, 1);
});

test('queue sync persists cancellation of Firestore jobs removed from the expected schedule', async () => {
  const rows: Row[] = [{
    path: 'users/user-a/notificationQueue/job-stale',
    id: 'job-stale',
    data: {
      ownerId: 'user-a',
      taskId: 'task-1',
      taskTitle: 'Completed task',
      type: 'task_starting',
      idempotencyKey: 'stale-key',
      scheduleRevision: 1,
      dayDate: '2026-12-15',
      scheduledTime: '09:00',
      triggerAtIso: '2026-12-15T03:00:00.000Z',
      title: 'Start now: Completed task',
      body: 'Scheduled',
      status: 'scheduled',
      attempts: 0,
    },
  }];
  const store = makeStore(createFakeFirestore(rows));
  const authUser = { uid: 'user-a', idToken: 'test-token' } as never;

  const result = await store.syncQueueForUser(
    authUser,
    [],
    [],
    [{
      id: 'task-1',
      ownerId: 'user-a',
      title: 'Completed task',
      dayDate: '2026-12-15',
      estimatedMinutes: 30,
      isDone: true,
      status: 'done',
      scheduleRevision: 1,
    }]
  );

  assert.equal(result.cancelledCount, 1);
  assert.equal(rows.find((row) => row.id === 'job-stale')?.data.status, 'cancelled');
  assert.equal(
    rows.find((row) => row.id === 'job-stale')?.data.lastError,
    'Schedule updated or task completed.'
  );
});
