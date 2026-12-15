import assert from 'node:assert/strict';
import test from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';
import {
  FirestoreNotificationStore,
  InMemoryNotificationStore,
} from '../notifications/notificationStore.ts';
import type { TaskSessionRecord } from '../notifications/notificationScheduler.ts';

const authUser = {
  uid: 'shared-session-user',
  idToken: 'test-token',
} as unknown as AuthenticatedFirebaseUser;

type FakeSessionQuery = {
  where(field: string, operator: string, value: unknown): FakeSessionQuery;
  limit(value: number): FakeSessionQuery;
  get(): Promise<{ docs: Array<{ id: string; data: () => Record<string, unknown> }> }>;
};

interface FakeDocumentReference {
  path: string;
  id: string;
}

function createSharedSessionFirestore(initial: Record<string, Record<string, unknown>>) {
  const documents = new Map(Object.entries(initial));
  let transactionTail = Promise.resolve();

  const db = {
    doc(path: string): FakeDocumentReference {
      return { path, id: path.split('/').at(-1) ?? '' };
    },
    collection(path: string) {
      const filters: Array<[string, unknown]> = [];
      let maxResults = Number.POSITIVE_INFINITY;
      const query: FakeSessionQuery = {
        where(field: string, _operator: string, value: unknown) {
          filters.push([field, value]);
          return query;
        },
        limit(value: number) {
          maxResults = value;
          return query;
        },
        async get() {
          const prefix = `${path}/`;
          const docs = [...documents.entries()]
            .filter(([documentPath, data]) =>
              documentPath.startsWith(prefix) &&
              documentPath.slice(prefix.length).indexOf('/') === -1 &&
              filters.every(([field, value]) => data[field] === value)
            )
            .slice(0, maxResults)
            .map(([documentPath, data]) => ({
              id: documentPath.slice(prefix.length),
              data: () => data,
            }));
          return { docs };
        },
      };
      return query;
    },
    async runTransaction<T>(
      callback: (transaction: {
        get: (ref: FakeDocumentReference) => Promise<{
          id: string;
          exists: boolean;
          data: () => Record<string, unknown> | undefined;
        }>;
        update: (ref: FakeDocumentReference, patch: Record<string, unknown>) => void;
        set: (ref: FakeDocumentReference, value: Record<string, unknown>) => void;
      }) => Promise<T>
    ): Promise<T> {
      const previous = transactionTail;
      let release!: () => void;
      transactionTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        const transaction = {
          get: async (ref: FakeDocumentReference) => {
            const data = documents.get(ref.path);
            return {
              id: ref.id,
              exists: Boolean(data),
              data: () => data,
            };
          },
          update: (ref: FakeDocumentReference, patch: Record<string, unknown>) => {
            const current = documents.get(ref.path);
            if (!current) throw new Error('Document does not exist');
            documents.set(ref.path, { ...current, ...patch });
          },
          set: (ref: FakeDocumentReference, value: Record<string, unknown>) => {
            documents.set(ref.path, value);
          },
        };
        return await callback(transaction);
      } finally {
        release();
      }
    },
  };

  return { db: db as unknown as Firestore, documents };
}

function createStore(db: Firestore): FirestoreNotificationStore {
  const store = Object.create(FirestoreNotificationStore.prototype) as FirestoreNotificationStore;
  Object.defineProperty(store, 'adminDb', { value: db });
  Object.defineProperty(store, 'runtimeMirror', { value: new InMemoryNotificationStore() });
  return store;
}

function session(startedAtIso: string): Omit<TaskSessionRecord, 'id'> {
  return {
    ownerId: authUser.uid,
    taskId: 'task-42',
    taskTitle: 'Concurrent start',
    status: 'active',
    startedAtIso,
    plannedMinutes: 30,
  };
}

test('separate Firestore stores create only one shared active task session during concurrent starts', async () => {
  const taskPath = `users/${authUser.uid}/tasks/task-42`;
  const { db, documents } = createSharedSessionFirestore({
    [taskPath]: {
      ownerId: authUser.uid,
      id: 'task-42',
      title: 'Concurrent start',
      status: 'pending',
      isDone: false,
    },
  });
  const workerA = createStore(db);
  const workerB = createStore(db);

  const [sessionA, sessionB] = await Promise.all([
    workerA.createTaskSession(authUser, session('2026-12-15T08:00:00.001Z')),
    workerB.createTaskSession(authUser, session('2026-12-15T08:00:00.002Z')),
  ]);

  assert.equal(sessionA.id, sessionB.id);
  assert.equal(sessionA.startedAtIso, sessionB.startedAtIso);
  assert.equal(
    [...documents.keys()].filter((path) => path.startsWith(`users/${authUser.uid}/taskSessions/`)).length,
    1
  );
  assert.equal(documents.get(taskPath)?.status, 'in_progress');
  assert.equal(documents.get(taskPath)?.actualStartTime, sessionA.startedAtIso);

  const active = await workerB.getActiveSessionForTask(authUser, 'task-42');
  assert.equal(active?.id, sessionA.id);
});

test('Firestore session lookup preserves active sessions created by earlier versions', async () => {
  const legacyPath = `users/${authUser.uid}/taskSessions/legacy-session-id`;
  const legacy = {
    ownerId: authUser.uid,
    taskId: 'task-42',
    taskTitle: 'Legacy task',
    status: 'active',
    startedAtIso: '2026-12-15T07:00:00.000Z',
    plannedMinutes: 25,
  };
  const { db, documents } = createSharedSessionFirestore({
    [`users/${authUser.uid}/tasks/task-42`]: {
      ownerId: authUser.uid,
      id: 'task-42',
      title: 'Legacy task',
      status: 'in_progress',
      isDone: false,
    },
    [legacyPath]: legacy,
  });
  const store = createStore(db);

  const active = await store.getActiveSessionForTask(authUser, 'task-42');
  const reused = await store.createTaskSession(authUser, session('2026-12-15T08:00:00.000Z'));

  assert.equal(active?.id, 'legacy-session-id');
  assert.equal(reused.id, 'legacy-session-id');
  assert.equal([...documents.keys()].filter((path) =>
    path.startsWith(`users/${authUser.uid}/taskSessions/`)
  ).length, 1);
});

test('a completed session does not block a later start of the same task', async () => {
  const taskPath = `users/${authUser.uid}/tasks/task-42`;
  const sessionLockPath = `users/${authUser.uid}/taskSessionLocks/task-42`;
  const completedSessionPath = `users/${authUser.uid}/taskSessions/task_previous_session`;
  const completedSession = {
    ownerId: authUser.uid,
    taskId: 'task-42',
    taskTitle: 'Repeatable task',
    status: 'completed',
    startedAtIso: '2026-12-14T08:00:00.000Z',
    endedAtIso: '2026-12-14T08:30:00.000Z',
    plannedMinutes: 30,
    actualMinutes: 30,
  };
  const { db, documents } = createSharedSessionFirestore({
    [taskPath]: {
      ownerId: authUser.uid,
      id: 'task-42',
      title: 'Repeatable task',
      status: 'pending',
      isDone: false,
    },
    [sessionLockPath]: {
      ownerId: authUser.uid,
      taskId: 'task-42',
      activeSessionId: 'task_previous_session',
    },
    [completedSessionPath]: completedSession,
  });
  const store = createStore(db);

  const nextSession = await store.createTaskSession(
    authUser,
    session('2026-12-15T08:00:00.000Z')
  );

  assert.notEqual(nextSession.id, 'task_previous_session');
  assert.equal(nextSession.status, 'active');
  assert.equal(nextSession.startedAtIso, '2026-12-15T08:00:00.000Z');
  assert.equal(documents.get(sessionLockPath)?.activeSessionId, nextSession.id);
  assert.equal(documents.get(taskPath)?.status, 'in_progress');
  assert.equal(
    [...documents.entries()].filter(([documentPath, data]) =>
      documentPath.startsWith(`users/${authUser.uid}/taskSessions/`) &&
      data.status === 'active'
    ).length,
    1
  );
});
