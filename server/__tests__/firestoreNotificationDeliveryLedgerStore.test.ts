import assert from 'node:assert/strict';
import test from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import { FirestoreNotificationDeliveryLedgerStore } from '../notifications/firestoreNotificationDeliveryLedgerStore.ts';
import type { DeliveryAttemptClaim } from '../notifications/notificationDeliveryLedger.ts';

interface FakeRef { path: string }

function createFirestore(initial: Record<string, unknown>) {
  const documents = new Map<string, Record<string, unknown>>([[initial.path as string, initial.data as Record<string, unknown>]]);
  let tail = Promise.resolve();
  const db = {
    doc(path: string): FakeRef { return { path }; },
    async runTransaction<T>(callback: (tx: {
      get(ref: FakeRef): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
      set(ref: FakeRef, value: Record<string, unknown>): void;
    }) => Promise<T>): Promise<T> {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await callback({
          get: async (ref) => {
            const value = documents.get(ref.path);
            return { exists: Boolean(value), data: () => value };
          },
          set: (ref, value) => { documents.set(ref.path, { ...value }); },
        });
      } finally {
        release();
      }
    },
  };
  return { db: db as unknown as Firestore, documents };
}

const ownerId = 'ledger-test-user';
const jobId = 'ntf_ledger_test';
const jobPath = `users/${ownerId}/notificationQueue/${jobId}`;
const nowIso = '2026-12-17T05:00:00.000Z';
const leaseToken = 'lease-current';
const jobLease = { ownerId, id: jobId, dispatchLeaseToken: leaseToken };
const claim: DeliveryAttemptClaim = {
  attemptToken: 'attempt-1',
  leaseToken,
  nowIso,
};

function setup() {
  const { db, documents } = createFirestore({
    path: jobPath,
    data: {
      ownerId,
      status: 'scheduled',
      attempts: 0,
      dispatchLeaseToken: leaseToken,
      dispatchLeaseExpiresAtIso: '2026-12-17T05:02:00.000Z',
    },
  });
  return {
    store: new FirestoreNotificationDeliveryLedgerStore(db),
    documents,
    attemptPath: (id: string) => `${jobPath}/deliveryAttempts/${id}`,
  };
}

test('initializes fresh endpoint attempts before delivery and refuses duplicate initialization', async () => {
  const { store, documents, attemptPath } = setup();
  assert.equal(await store.initializePendingAttempts(jobLease, ['device-a', 'device-b'], nowIso), true);
  assert.equal(documents.get(attemptPath('device-a'))?.state, 'pending');
  assert.equal(documents.get(attemptPath('device-b'))?.attemptNumber, 0);
  assert.equal(await store.initializePendingAttempts(jobLease, ['device-a', 'device-b'], nowIso), false);
});

test('two workers cannot claim the same endpoint attempt', async () => {
  const { store } = setup();
  await store.initializePendingAttempts(jobLease, ['device-a'], nowIso);
  const claims = await Promise.all([
    store.claimAttempt(jobLease, 'device-a', claim),
    store.claimAttempt(jobLease, 'device-a', { ...claim, attemptToken: 'attempt-2' }),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
});

test('only the current job lease and attempt token can resolve a delivery', async () => {
  const { store, documents, attemptPath } = setup();
  await store.initializePendingAttempts(jobLease, ['device-a'], nowIso);
  const claimed = await store.claimAttempt(jobLease, 'device-a', claim);
  assert.equal(claimed?.state, 'in_flight');

  const stale = await store.resolveAttempt(
    jobLease, 'device-a',
    { attemptToken: 'stale-attempt', leaseToken },
    { kind: 'delivered' },
    '2026-12-17T05:00:10.000Z'
  );
  assert.equal(stale, null);

  const delivered = await store.resolveAttempt(
    jobLease, 'device-a', claim,
    { kind: 'delivered' },
    '2026-12-17T05:00:11.000Z'
  );
  assert.equal(delivered?.state, 'delivered');
  assert.equal(documents.get(attemptPath('device-a'))?.state, 'delivered');
});

test('expired lease cannot initialize, claim, or resolve attempts', async () => {
  const { store, documents, attemptPath } = setup();
  const expiredAt = '2026-12-17T05:03:00.000Z';
  assert.equal(await store.initializePendingAttempts(jobLease, ['device-a'], expiredAt), false);
  documents.set(attemptPath('device-a'), {
    subscriptionId: 'device-a', state: 'in_flight', attemptNumber: 1,
    attemptToken: 'attempt-1', leaseToken, claimedAtIso: nowIso,
  });
  assert.equal(await store.claimAttempt(jobLease, 'device-a', { ...claim, nowIso: expiredAt }), null);
  assert.equal(await store.resolveAttempt(
    jobLease, 'device-a', claim, { kind: 'delivered' }, expiredAt
  ), null);
});

test('unknown outcomes stay terminal and cannot be claimed again', async () => {
  const { store, documents } = setup();
  await store.initializePendingAttempts(jobLease, ['device-a'], nowIso);
  await store.claimAttempt(jobLease, 'device-a', claim);
  const nextLeaseToken = 'lease-next-worker';
  documents.set(jobPath, {
    ...documents.get(jobPath),
    dispatchLeaseToken: nextLeaseToken,
    dispatchLeaseExpiresAtIso: '2026-12-17T05:03:00.000Z',
  });
  const nextWorkerLease = { ownerId, id: jobId, dispatchLeaseToken: nextLeaseToken };
  const unknown = await store.expireAttempt(
    nextWorkerLease,
    'device-a',
    claim,
    nextLeaseToken,
    '2026-12-17T05:00:20.000Z'
  );
  assert.equal(unknown?.state, 'unknown');
  assert.equal(await store.claimAttempt(
    nextWorkerLease,
    'device-a',
    { ...claim, leaseToken: nextLeaseToken, attemptToken: 'attempt-2', nowIso: '2026-12-17T05:00:21.000Z' }
  ), null);
});
