import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { InMemoryNotificationStore, FirestoreNotificationStore } from '../../notifications/notificationStore.ts';

/**
 * A fake Firestore Admin client for dispatch tests. It models what the
 * notification queue and delivery ledger rely on, and is stricter than a
 * plain map where real Firestore is:
 *
 * - transactions run one at a time and apply all writes or none;
 * - every read in a transaction must come before its first write;
 * - `undefined` values are rejected (Admin default without ignoreUndefinedProperties);
 * - `set` with merge, `update` on an existing document only,
 *   FieldValue.delete() and serverTimestamp();
 * - collection reads return direct children only, ordered by document id;
 * - deleting a parent leaves its subcollections behind (no cascade).
 *
 * It does not model contention between real concurrent transactions: those
 * still need the two-worker staging verification.
 */
export type FakeDoc = Record<string, unknown>;

interface FakeRef {
  kind: 'doc' | 'collection';
  path: string;
}

function assertNoUndefined(value: unknown, path: string): void {
  if (value === undefined) {
    throw new Error(`Cannot use "undefined" as a Firestore value (found in field "${path}").`);
  }
  if (value instanceof FieldValue || value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    assertNoUndefined(child, path ? `${path}.${key}` : key);
  }
}

function applyWrite(current: FakeDoc | undefined, patch: FakeDoc, nowIso: string): FakeDoc {
  const next: FakeDoc = { ...(current ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value instanceof FieldValue) {
      if (value.isEqual(FieldValue.delete())) delete next[key];
      else next[key] = nowIso; // serverTimestamp
    } else {
      next[key] = structuredClone(value);
    }
  }
  return next;
}

export function createFakeFirestoreAdmin(nowIso = '2026-12-17T00:00:00.000Z') {
  const documents = new Map<string, FakeDoc>();
  let failures = 0;
  let transactions = 0;
  let tail = Promise.resolve();

  const db = {
    doc: (path: string): FakeRef => ({ kind: 'doc', path }),
    collection: (path: string): FakeRef => ({ kind: 'collection', path }),
    async runTransaction<T>(callback: (transaction: unknown) => Promise<T>): Promise<T> {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        transactions += 1;
        if (failures > 0) {
          failures -= 1;
          throw new Error('Firestore unavailable');
        }
        const writes: Array<() => void> = [];
        const write = (ref: FakeRef, data: FakeDoc, apply: () => void) => {
          if (ref.kind !== 'doc') throw new Error('Only documents can be written.');
          assertNoUndefined(data, '');
          writes.push(apply);
        };
        const transaction = {
          get: async (ref: FakeRef) => {
            if (writes.length > 0) {
              throw new Error('Firestore transactions require all reads to be executed before all writes.');
            }
            if (ref.kind === 'collection') {
              const prefix = `${ref.path}/`;
              const docs = [...documents.entries()]
                .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([path, data]) => ({
                  id: path.slice(prefix.length),
                  exists: true,
                  data: () => structuredClone(data),
                }));
              return { docs, size: docs.length, empty: docs.length === 0 };
            }
            const data = documents.get(ref.path);
            return {
              id: ref.path.slice(ref.path.lastIndexOf('/') + 1),
              exists: Boolean(data),
              data: () => (data ? structuredClone(data) : undefined),
            };
          },
          set: (ref: FakeRef, data: FakeDoc, options?: { merge?: boolean }) => {
            write(ref, data, () => {
              const base = options?.merge ? documents.get(ref.path) : undefined;
              documents.set(ref.path, applyWrite(base, data, nowIso));
            });
          },
          update: (ref: FakeRef, patch: FakeDoc) => {
            write(ref, patch, () => {
              const current = documents.get(ref.path);
              if (!current) throw new Error(`No document to update: ${ref.path}`);
              documents.set(ref.path, applyWrite(current, patch, nowIso));
            });
          },
        };
        const result = await callback(transaction);
        // All or nothing: check every write applies before keeping any.
        const before = new Map(documents);
        try {
          for (const apply of writes) apply();
        } catch (error) {
          documents.clear();
          for (const [path, data] of before) documents.set(path, data);
          throw error;
        }
        return result;
      } finally {
        release();
      }
    },
  };

  return {
    db: db as unknown as Firestore,
    documents,
    /** Make the next `count` transactions fail before any read or write. */
    failNextTransactions(count = 1) {
      failures += count;
    },
    transactionCount: () => transactions,
  };
}

/** A Firestore Admin-backed queue store over the fake, with its own runtime mirror. */
export function createFirestoreStoreForTests(db: Firestore | null) {
  const mirror = new InMemoryNotificationStore();
  const store = Object.create(FirestoreNotificationStore.prototype) as FirestoreNotificationStore;
  Object.defineProperty(store, 'adminDb', { value: db });
  Object.defineProperty(store, 'runtimeMirror', { value: mirror });
  return { store, mirror };
}
