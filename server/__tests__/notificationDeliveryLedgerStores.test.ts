import assert from 'node:assert/strict';
import test from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import { FirestoreNotificationDeliveryLedgerStore } from '../notifications/firestoreNotificationDeliveryLedgerStore.ts';
import {
  InMemoryNotificationDeliveryLedgerStore,
  type InMemoryDeliveryLedgerBackend,
  type InMemoryDeliveryLedgerSnapshot,
} from '../notifications/inMemoryNotificationDeliveryLedgerStore.ts';
import {
  buildDeliveryKey,
  LEDGER_DISPATCH_FIELD,
  summarizeDeliveryLedger,
  type DeliveryAttemptClaim,
  type DeliveryLedgerJobIdentity,
  type NotificationDeliveryAttempt,
  type NotificationDeliveryLedgerPort,
} from '../notifications/notificationDeliveryLedger.ts';

// ---------------------------------------------------------------------------
// Fixtures shared by both backends
// ---------------------------------------------------------------------------

const ownerId = 'ledger-test-user';
const jobId = 'ntf_ledger_test';
const idempotencyKey = 'idem-ledger-test';
const scheduleRevision = 3;
const nowIso = '2026-12-17T05:00:00.000Z';
const leaseExpiresAtIso = '2026-12-17T05:02:00.000Z';
const afterLeaseIso = '2026-12-17T05:03:00.000Z';
const recoveryIso = '2026-12-17T05:02:30.000Z';
const leaseToken = 'lease-current';
const nextLeaseToken = 'lease-next-worker';

/** A fixed, valid cycle id per generation, so tests can name cycles by number. */
const cycleIdFor = (generation: number) =>
  `00000000-0000-4000-8000-${String(generation).padStart(12, '0')}`;
/** Cycle id of a document that was deleted and recreated (generation 1 again). */
const recreatedCycleId = 'ffffffff-0000-4000-8000-000000000001';

/** A cycle named by its generation, or an explicit generation and cycle id. */
type CycleRef = number | { generation: number; cycleId: string };
const resolveCycle = (ref: CycleRef) =>
  typeof ref === 'number' ? { generation: ref, cycleId: cycleIdFor(ref) } : ref;

const job: DeliveryLedgerJobIdentity = {
  ownerId,
  id: jobId,
  idempotencyKey,
  scheduleRevision,
  dispatchGeneration: 1,
  dispatchCycleId: cycleIdFor(1),
  dispatchLeaseToken: leaseToken,
};
const deliveryKey = buildDeliveryKey(job);
const nextWorkerJob: DeliveryLedgerJobIdentity = { ...job, dispatchLeaseToken: nextLeaseToken };
const claim: DeliveryAttemptClaim = { attemptToken: 'attempt-1', leaseToken, nowIso };

function storedJobRecord(): Record<string, unknown> {
  return {
    ownerId,
    id: jobId,
    idempotencyKey,
    scheduleRevision,
    dispatchGeneration: 1,
    dispatchCycleId: cycleIdFor(1),
    status: 'scheduled',
    attempts: 0,
    dispatchLeaseToken: leaseToken,
    dispatchLeaseExpiresAtIso: leaseExpiresAtIso,
    // Stamped by the ledger claim (claimBackgroundJob) with the lease.
    [LEDGER_DISPATCH_FIELD]: cycleIdFor(1),
  };
}

interface Harness {
  ledger(): NotificationDeliveryLedgerPort;
  patchJob(patch: Record<string, unknown>): void;
  /** Stored record for a device in the given cycle (default: generation 1). */
  getAttempt(subscriptionId: string, cycle?: CycleRef): Record<string, unknown> | undefined;
  /** Seed a valid record into its own delivery cycle. */
  putAttempt(record: NotificationDeliveryAttempt, cycle?: CycleRef): void;
}

/** Hand the job's lease to a second worker, as a fresh claim after expiry would. */
function handLeaseToNextWorker(h: Harness) {
  h.patchJob({ dispatchLeaseToken: nextLeaseToken, dispatchLeaseExpiresAtIso: afterLeaseIso });
}

function inFlightRecord(overrides: Partial<NotificationDeliveryAttempt> = {}): NotificationDeliveryAttempt {
  return {
    subscriptionId: 'device-a',
    deliveryKey,
    state: 'in_flight',
    attemptNumber: 1,
    attemptToken: 'attempt-1',
    leaseToken,
    claimedAtIso: nowIso,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Firestore Admin backend over a serializing fake
// ---------------------------------------------------------------------------

interface FakeRef { path: string; collection?: true }

function createFakeFirestore(documents: Map<string, Record<string, unknown>>) {
  let tail = Promise.resolve();
  const read = (ref: FakeRef) => {
    if (ref.collection) {
      const prefix = `${ref.path}/`;
      const docs = [...documents]
        .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
        .map(([path, value]) => ({ id: path.slice(prefix.length), data: () => ({ ...value }) }));
      return { docs };
    }
    const value = documents.get(ref.path);
    return { exists: Boolean(value), data: () => (value ? { ...value } : undefined) };
  };
  const db = {
    doc(path: string): FakeRef { return { path }; },
    collection(path: string): FakeRef { return { path, collection: true }; },
    async runTransaction<T>(callback: (tx: {
      get(ref: FakeRef): Promise<unknown>;
      set(ref: FakeRef, value: Record<string, unknown>): void;
    }) => Promise<T>): Promise<T> {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      const writes: Array<[string, Record<string, unknown>]> = [];
      try {
        const result = await callback({
          get: async (ref) => {
            if (writes.length > 0) throw new Error('Firestore transactions require reads before writes.');
            return read(ref);
          },
          set: (ref, value) => {
            for (const field of Object.values(value)) {
              if (field === undefined) throw new Error('Firestore rejects undefined field values.');
            }
            writes.push([ref.path, { ...value }]);
          },
        });
        for (const [path, value] of writes) documents.set(path, value);
        return result;
      } finally {
        release();
      }
    },
  };
  return db as unknown as Firestore;
}

const firestoreJobPath = `users/${ownerId}/notificationQueue/${jobId}`;
const firestoreAttemptPath = (id: string, cycle: CycleRef = 1) =>
  `${firestoreJobPath}/deliveryCycles/${resolveCycle(cycle).cycleId}/attempts/${id}`;

function firestoreHarness(): Harness & { documents: Map<string, Record<string, unknown>> } {
  const documents = new Map<string, Record<string, unknown>>([[firestoreJobPath, storedJobRecord()]]);
  const store = new FirestoreNotificationDeliveryLedgerStore(createFakeFirestore(documents));
  return {
    documents,
    ledger: () => store,
    patchJob: (patch) => documents.set(firestoreJobPath, { ...documents.get(firestoreJobPath), ...patch }),
    getAttempt: (id, cycle = 1) => documents.get(firestoreAttemptPath(id, cycle)),
    putAttempt: (record, cycle = 1) =>
      documents.set(firestoreAttemptPath(record.subscriptionId, cycle), { ...record }),
  };
}

// ---------------------------------------------------------------------------
// In-memory backend
// ---------------------------------------------------------------------------

const inMemoryJobKey = `${ownerId}/${jobId}`;

function inMemoryHarness(persist?: InMemoryDeliveryLedgerBackend['persist']) {
  let jobRecord = storedJobRecord();
  const backend: InMemoryDeliveryLedgerBackend = {
    getJob: (owner, id) => (owner === ownerId && id === jobId ? jobRecord : undefined),
    persist,
  };
  let store = new InMemoryNotificationDeliveryLedgerStore(backend);
  const keyFor = (cycle: CycleRef) => {
    const { generation, cycleId } = resolveCycle(cycle);
    return buildDeliveryKey({ ...job, dispatchGeneration: generation, dispatchCycleId: cycleId });
  };
  return {
    backend,
    store: () => store,
    ledger: () => store as NotificationDeliveryLedgerPort,
    patchJob: (patch: Record<string, unknown>) => { jobRecord = { ...jobRecord, ...patch }; },
    getAttempt: (id: string, cycle: CycleRef = 1) =>
      store.snapshot()[inMemoryJobKey]?.[keyFor(cycle)]?.[id] as unknown as Record<string, unknown> | undefined,
    putAttempt: (record: NotificationDeliveryAttempt, cycle: CycleRef = 1) => {
      const snapshot = store.snapshot();
      const cycles = snapshot[inMemoryJobKey] ?? {};
      const key = keyFor(cycle);
      cycles[key] = { ...(cycles[key] ?? {}), [record.subscriptionId]: { ...record } };
      snapshot[inMemoryJobKey] = cycles;
      store = new InMemoryNotificationDeliveryLedgerStore(backend, snapshot);
    },
  };
}

// ---------------------------------------------------------------------------
// Contract tests: every case runs against both backends
// ---------------------------------------------------------------------------

const backends: Array<[string, () => Harness]> = [
  ['firestore-admin', firestoreHarness],
  ['in-memory', () => inMemoryHarness()],
];

for (const [name, makeHarness] of backends) {
  test(`[${name}] initializes a fresh cycle once, stamped with the delivery key`, async () => {
    const h = makeHarness();
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a', 'device-b'], nowIso), true);
    assert.equal(h.getAttempt('device-a')?.state, 'pending');
    assert.equal(h.getAttempt('device-a')?.deliveryKey, deliveryKey);
    assert.equal(h.getAttempt('device-b')?.attemptNumber, 0);
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a', 'device-b'], nowIso), false);
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-c'], nowIso), false);
  });

  test(`[${name}] legacy jobs are never initialized, even with attempts === 0`, async () => {
    const h = makeHarness();
    h.patchJob({ attempts: 1 });
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso), false);

    // A job without a stamped generation is legacy whatever its attempt count.
    h.patchJob({ attempts: 0, dispatchGeneration: undefined, dispatchCycleId: undefined });
    const legacyJob = { ...job, dispatchGeneration: 0, dispatchCycleId: '' };
    assert.equal(await h.ledger().initializePendingAttempts(legacyJob, ['device-a'], nowIso), false);
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso), false);
    assert.equal(h.getAttempt('device-a'), undefined);
    assert.equal(h.getAttempt('device-a', 0), undefined);
  });

  test(`[${name}] invalid, empty and duplicate subscription ids are refused`, async () => {
    const h = makeHarness();
    for (const ids of [[], [''], [' device-a'], ['a/b'], ['..'], ['device-a', 'device-a']]) {
      assert.equal(await h.ledger().initializePendingAttempts(job, ids, nowIso), false, JSON.stringify(ids));
    }
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso), true);
    assert.equal(await h.ledger().addPendingAttempts(job, ['device-b', 'device-b'], nowIso), null);
    assert.equal(await h.ledger().addPendingAttempts(job, ['bad/id'], nowIso), null);
    assert.equal(await h.ledger().claimAttempt(job, 'bad/id', claim), null);
    assert.equal(await h.ledger().claimAttempt(job, '', claim), null);
    assert.deepEqual(await h.ledger().addPendingAttempts(job, [], nowIso), []);
  });

  test(`[${name}] two workers cannot claim the same endpoint attempt`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
    const claims = await Promise.all([
      h.ledger().claimAttempt(job, 'device-a', claim),
      h.ledger().claimAttempt(job, 'device-a', { ...claim, attemptToken: 'attempt-2' }),
    ]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(h.getAttempt('device-a')?.state, 'in_flight');
    assert.equal(h.getAttempt('device-a')?.attemptNumber, 1);
  });

  test(`[${name}] a claim whose lease token differs from the job identity's is refused`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
    assert.equal(await h.ledger().claimAttempt(
      { ...job, dispatchLeaseToken: 'some-other-lease' }, 'device-a', claim
    ), null);
    assert.equal(await h.ledger().claimAttempt(
      job, 'device-a', { ...claim, leaseToken: 'some-other-lease' }
    ), null);
    assert.equal(await h.ledger().listAttempts({ ...job, dispatchLeaseToken: 'some-other-lease' }, nowIso), null);
    assert.equal(h.getAttempt('device-a')?.state, 'pending');
  });

  test(`[${name}] only the current lease and attempt token can resolve a delivery`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
    assert.equal((await h.ledger().claimAttempt(job, 'device-a', claim))?.state, 'in_flight');
    const later = '2026-12-17T05:00:10.000Z';

    assert.equal(await h.ledger().resolveAttempt(
      job, 'device-a', { attemptToken: 'stale-attempt', leaseToken }, { kind: 'delivered' }, later
    ), null);
    assert.equal(await h.ledger().resolveAttempt(
      job, 'device-a', { attemptToken: 'attempt-1', leaseToken: 'other-lease' }, { kind: 'delivered' }, later
    ), null);

    const delivered = await h.ledger().resolveAttempt(job, 'device-a', claim, { kind: 'delivered' }, later);
    assert.equal(delivered?.state, 'delivered');
    assert.equal(h.getAttempt('device-a')?.state, 'delivered');
    assert.equal(h.getAttempt('device-a')?.deliveryKey, deliveryKey);
  });

  test(`[${name}] a retryable rejection can be reclaimed; a permanent one cannot`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a', 'device-b'], nowIso);
    for (const id of ['device-a', 'device-b']) await h.ledger().claimAttempt(job, id, claim);
    await h.ledger().resolveAttempt(job, 'device-a', claim,
      { kind: 'rejected', httpStatus: 503, errorCode: 'push_unavailable', retryable: true }, nowIso);
    await h.ledger().resolveAttempt(job, 'device-b', claim,
      { kind: 'rejected', httpStatus: 410, errorCode: 'subscription_gone', retryable: false }, nowIso);

    const retried = await h.ledger().claimAttempt(job, 'device-a', { ...claim, attemptToken: 'attempt-2' });
    assert.equal(retried?.state, 'in_flight');
    assert.equal(retried?.attemptNumber, 2);
    assert.equal(h.getAttempt('device-a')?.attemptToken, 'attempt-2');
    assert.equal(await h.ledger().claimAttempt(job, 'device-b', { ...claim, attemptToken: 'attempt-2' }), null);
    assert.equal(h.getAttempt('device-b')?.state, 'rejected');
  });

  test(`[${name}] expired lease cannot initialize, list, claim, or resolve attempts`, async () => {
    const h = makeHarness();
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a'], afterLeaseIso), false);
    h.putAttempt(inFlightRecord());
    assert.equal(await h.ledger().listAttempts(job, afterLeaseIso), null);
    assert.equal(await h.ledger().claimAttempt(job, 'device-a', { ...claim, nowIso: afterLeaseIso }), null);
    assert.equal(await h.ledger().resolveAttempt(
      job, 'device-a', claim, { kind: 'delivered' }, afterLeaseIso
    ), null);
    assert.equal(h.getAttempt('device-a')?.state, 'in_flight');
  });

  for (const status of ['sent', 'cancelled', 'failed'] as const) {
    test(`[${name}] a ${status} job refuses every ledger operation`, async () => {
      const h = makeHarness();
      await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
      await h.ledger().claimAttempt(job, 'device-a', claim);
      h.patchJob({ status });
      assert.equal(await h.ledger().listAttempts(job, nowIso), null);
      assert.equal(await h.ledger().addPendingAttempts(job, ['device-b'], nowIso), null);
      assert.equal(await h.ledger().resolveAttempt(job, 'device-a', claim, { kind: 'delivered' }, nowIso), null);
      assert.equal(h.getAttempt('device-a')?.state, 'in_flight');
    });
  }

  test(`[${name}] a crashed worker's in-flight attempt becomes unknown under the next lease and is never resent`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
    await h.ledger().claimAttempt(job, 'device-a', claim);
    handLeaseToNextWorker(h);

    const seen = await h.ledger().listAttempts(nextWorkerJob, recoveryIso);
    const stuck = seen?.find((attempt) => attempt.state === 'in_flight');
    assert.ok(stuck?.attemptToken && stuck.leaseToken);

    const unknown = await h.ledger().expireAttempt(
      nextWorkerJob,
      'device-a',
      { attemptToken: stuck.attemptToken, leaseToken: stuck.leaseToken },
      nextLeaseToken,
      recoveryIso
    );
    assert.equal(unknown?.state, 'unknown');
    assert.equal(await h.ledger().claimAttempt(
      nextWorkerJob,
      'device-a',
      { attemptToken: 'attempt-2', leaseToken: nextLeaseToken, nowIso: recoveryIso }
    ), null);
  });

  test(`[${name}] a late sender response after lease handoff cannot overwrite unknown`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
    await h.ledger().claimAttempt(job, 'device-a', claim);
    handLeaseToNextWorker(h);
    await h.ledger().expireAttempt(nextWorkerJob, 'device-a', claim, nextLeaseToken, recoveryIso);

    // The original worker's sender finally returns: success, then a 410.
    assert.equal(await h.ledger().resolveAttempt(
      job, 'device-a', claim, { kind: 'delivered' }, '2026-12-17T05:02:31.000Z'
    ), null);
    assert.equal(await h.ledger().resolveAttempt(
      job, 'device-a', claim,
      { kind: 'rejected', httpStatus: 410, errorCode: 'subscription_gone', retryable: false },
      '2026-12-17T05:02:32.000Z'
    ), null);
    assert.equal(h.getAttempt('device-a')?.state, 'unknown');
  });

  test(`[${name}] expiration is refused for the caller's own attempt, stale leases and wrong tokens`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
    await h.ledger().claimAttempt(job, 'device-a', claim);

    // Own active attempt.
    assert.equal(await h.ledger().expireAttempt(job, 'device-a', claim, leaseToken, nowIso), null);
    // A worker whose lease is not the job's current one.
    assert.equal(await h.ledger().expireAttempt(
      { ...job, dispatchLeaseToken: 'not-the-current-lease' },
      'device-a', { attemptToken: 'attempt-1', leaseToken: 'older-lease' }, 'not-the-current-lease', nowIso
    ), null);

    handLeaseToNextWorker(h);
    // Active token passed separately must match the identity's lease.
    assert.equal(await h.ledger().expireAttempt(job, 'device-a', claim, nextLeaseToken, recoveryIso), null);
    // Wrong attempt token, then wrong original lease token.
    assert.equal(await h.ledger().expireAttempt(
      nextWorkerJob, 'device-a', { attemptToken: 'attempt-99', leaseToken }, nextLeaseToken, recoveryIso
    ), null);
    assert.equal(await h.ledger().expireAttempt(
      nextWorkerJob, 'device-a', { attemptToken: 'attempt-1', leaseToken: 'older-lease' }, nextLeaseToken, recoveryIso
    ), null);
    assert.equal(h.getAttempt('device-a')?.state, 'in_flight');

    assert.equal((await h.ledger().expireAttempt(
      nextWorkerJob, 'device-a', claim, nextLeaseToken, recoveryIso
    ))?.state, 'unknown');
  });

  test(`[${name}] a changed job identity fences every ledger operation`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);

    h.patchJob({ scheduleRevision: scheduleRevision + 1 });
    assert.equal(await h.ledger().listAttempts(job, nowIso), null);
    assert.equal(await h.ledger().claimAttempt(job, 'device-a', claim), null);
    assert.equal(await h.ledger().addPendingAttempts(job, ['device-b'], nowIso), null);

    h.patchJob({ scheduleRevision, idempotencyKey: 'idem-replaced' });
    assert.equal(await h.ledger().claimAttempt(job, 'device-a', claim), null);

    h.patchJob({ idempotencyKey, dispatchGeneration: 2 });
    assert.equal(await h.ledger().claimAttempt(job, 'device-a', claim), null);
    assert.equal(h.getAttempt('device-a')?.state, 'pending');
  });

  test(`[${name}] a new generation starts a clean cycle and never touches older outcomes`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a', 'device-b'], nowIso);
    await h.ledger().claimAttempt(job, 'device-a', claim);
    await h.ledger().resolveAttempt(job, 'device-a', claim, { kind: 'delivered' }, nowIso);
    await h.ledger().claimAttempt(job, 'device-b', claim);
    handLeaseToNextWorker(h);
    await h.ledger().expireAttempt(nextWorkerJob, 'device-b', claim, nextLeaseToken, recoveryIso);

    // Same document rewritten into a new delivery cycle (e.g. a second snooze).
    h.patchJob({
      dispatchGeneration: 2,
      dispatchCycleId: cycleIdFor(2),
      attempts: 0,
      [LEDGER_DISPATCH_FIELD]: cycleIdFor(2),
    });
    const gen2 = { ...nextWorkerJob, dispatchGeneration: 2, dispatchCycleId: cycleIdFor(2) };
    assert.deepEqual(await h.ledger().listAttempts(gen2, recoveryIso), []);
    assert.equal(summarizeDeliveryLedger((await h.ledger().listAttempts(gen2, recoveryIso))!), 'failed');
    assert.equal(await h.ledger().addPendingAttempts(gen2, ['device-a'], recoveryIso), null);

    assert.equal(await h.ledger().initializePendingAttempts(gen2, ['device-a', 'device-b'], recoveryIso), true);
    const current = await h.ledger().listAttempts(gen2, recoveryIso);
    assert.deepEqual(current?.map((a) => a.state), ['pending', 'pending']);
    assert.ok(current?.every((a) => a.deliveryKey === buildDeliveryKey(gen2)));
    assert.equal(summarizeDeliveryLedger(current!), 'retryable');

    // Generation 1 outcomes are preserved exactly.
    assert.equal(h.getAttempt('device-a', 1)?.state, 'delivered');
    assert.equal(h.getAttempt('device-b', 1)?.state, 'unknown');
    // The old generation can no longer be operated on.
    assert.equal(await h.ledger().listAttempts(nextWorkerJob, recoveryIso), null);
  });

  test(`[${name}] a deleted and recreated document never reads the old document's records`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a', 'device-b'], nowIso);
    await h.ledger().claimAttempt(job, 'device-a', claim);
    await h.ledger().resolveAttempt(job, 'device-a', claim, { kind: 'delivered' }, nowIso);
    await h.ledger().claimAttempt(job, 'device-b', claim);

    // Recreated under the same id and idempotency key: generation 1 again, but
    // a fresh cycle id. The old document's subcollection is still there.
    const recreated = { generation: 1, cycleId: recreatedCycleId };
    h.patchJob({
      dispatchGeneration: 1,
      dispatchCycleId: recreatedCycleId,
      attempts: 0,
      dispatchLeaseToken: nextLeaseToken,
      [LEDGER_DISPATCH_FIELD]: recreatedCycleId,
    });
    const recreatedJob = { ...nextWorkerJob, dispatchCycleId: recreatedCycleId };
    assert.deepEqual(await h.ledger().listAttempts(recreatedJob, nowIso), []);
    assert.equal(await h.ledger().claimAttempt(recreatedJob, 'device-a', { ...claim, leaseToken: nextLeaseToken }), null);
    assert.equal(await h.ledger().initializePendingAttempts(recreatedJob, ['device-a'], nowIso), true);
    assert.equal(h.getAttempt('device-a', recreated)?.state, 'pending');
    assert.equal(
      h.getAttempt('device-a', recreated)?.deliveryKey,
      buildDeliveryKey(recreatedJob)
    );

    // The old document's records are untouched and no longer reachable.
    assert.equal(h.getAttempt('device-a')?.state, 'delivered');
    assert.equal(h.getAttempt('device-b')?.state, 'in_flight');
    assert.equal(await h.ledger().listAttempts({ ...job, dispatchLeaseToken: nextLeaseToken }, nowIso), null);
    assert.equal(
      await h.ledger().expireAttempt(
        { ...job, dispatchLeaseToken: nextLeaseToken }, 'device-b', claim, nextLeaseToken, recoveryIso
      ),
      null
    );
    assert.equal(h.getAttempt('device-b')?.state, 'in_flight');
  });

  test(`[${name}] missing, malformed or inconsistent cycle identity fails closed`, async () => {
    const badIdentities: Array<[string, DeliveryLedgerJobIdentity]> = [
      ['empty cycle id', { ...job, dispatchCycleId: '' }],
      ['non-uuid cycle id', { ...job, dispatchCycleId: 'cycle-1' }],
      ['uppercase cycle id', { ...job, dispatchCycleId: recreatedCycleId.toUpperCase() }],
      ['path-like cycle id', { ...job, dispatchCycleId: `${cycleIdFor(1)}/attempts/x` }],
      ['generation 0 with a cycle id', { ...job, dispatchGeneration: 0 }],
      ['fractional generation', { ...job, dispatchGeneration: 1.5 }],
      ['different cycle id', { ...job, dispatchCycleId: cycleIdFor(9) }],
    ];
    for (const [label, identity] of badIdentities) {
      const h = makeHarness();
      assert.equal(await h.ledger().initializePendingAttempts(identity, ['device-a'], nowIso), false, label);
      assert.equal(await h.ledger().listAttempts(identity, nowIso), null, label);
      assert.equal(await h.ledger().addPendingAttempts(identity, ['device-a'], nowIso), null, label);
      assert.equal(await h.ledger().claimAttempt(identity, 'device-a', claim), null, label);
    }

    const storedProblems: Array<[string, Record<string, unknown>]> = [
      ['stored cycle id missing', { dispatchCycleId: undefined }],
      ['stored cycle id malformed', { dispatchCycleId: 'not-a-uuid' }],
      ['stored generation missing', { dispatchGeneration: undefined }],
      ['stored generation as a string', { dispatchGeneration: '1' }],
    ];
    for (const [label, patch] of storedProblems) {
      const h = makeHarness();
      h.patchJob(patch);
      assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso), false, label);
      assert.equal(await h.ledger().listAttempts(job, nowIso), null, label);
    }

    // Once initialized, a cycle that becomes inconsistent stops every operation.
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
    h.patchJob({ dispatchCycleId: undefined });
    assert.equal(await h.ledger().claimAttempt(job, 'device-a', claim), null);
    assert.equal(h.getAttempt('device-a')?.state, 'pending');
  });

  test(`[${name}] only a cycle the ledger claim stamped can use the ledger`, async () => {
    const h = makeHarness();
    // Leased by a dispatcher that keeps no per-device record: no marker.
    h.patchJob({ [LEDGER_DISPATCH_FIELD]: undefined });
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso), false);
    assert.equal(await h.ledger().listAttempts(job, nowIso), null);
    assert.equal(h.getAttempt('device-a'), undefined);

    // A malformed marker, or one naming another cycle, is refused too.
    h.patchJob({ [LEDGER_DISPATCH_FIELD]: 'garbage' });
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso), false);
    h.patchJob({ [LEDGER_DISPATCH_FIELD]: cycleIdFor(7) });
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso), false);

    h.patchJob({ [LEDGER_DISPATCH_FIELD]: cycleIdFor(1) });
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso), true);

    // Once the marker stops naming this cycle, every operation stops.
    h.patchJob({ [LEDGER_DISPATCH_FIELD]: cycleIdFor(7) });
    assert.equal(await h.ledger().claimAttempt(job, 'device-a', claim), null);
    assert.equal(h.getAttempt('device-a')?.state, 'pending');
  });

  test(`[${name}] newly registered devices are added as pending without touching existing records`, async () => {
    const h = makeHarness();
    assert.equal(await h.ledger().addPendingAttempts(job, ['device-a'], nowIso), null);

    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
    await h.ledger().claimAttempt(job, 'device-a', claim);
    await h.ledger().resolveAttempt(job, 'device-a', claim, { kind: 'delivered' }, nowIso);

    assert.deepEqual(await h.ledger().addPendingAttempts(job, ['device-a', 'device-b'], nowIso), ['device-b']);
    assert.equal(h.getAttempt('device-a')?.state, 'delivered');
    assert.equal(h.getAttempt('device-b')?.state, 'pending');
    assert.deepEqual(await h.ledger().addPendingAttempts(job, ['device-b'], nowIso), []);
  });

  test(`[${name}] rejected outcomes without an HTTP status store no undefined fields`, async () => {
    const h = makeHarness();
    await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
    await h.ledger().claimAttempt(job, 'device-a', claim);
    const rejected = await h.ledger().resolveAttempt(
      job, 'device-a', claim,
      { kind: 'rejected', errorCode: 'local_config', retryable: true },
      nowIso
    );
    assert.equal(rejected?.state, 'rejected');
    const stored = h.getAttempt('device-a')!;
    assert.equal('httpStatus' in stored, false);
    assert.equal(Object.values(stored).includes(undefined), false);
  });
}

// ---------------------------------------------------------------------------
// Firestore: malformed or foreign stored records fail closed
// ---------------------------------------------------------------------------

test('[firestore-admin] malformed or foreign records in the current cycle fail closed', async () => {
  for (const bad of [
    { ...inFlightRecord(), state: 'sending' },
    { ...inFlightRecord(), attemptNumber: -1 },
    { ...inFlightRecord(), attemptToken: undefined },
    { ...inFlightRecord(), deliveryKey: 'idem-ledger-test#r2#g1' },
    { ...inFlightRecord(), subscriptionId: 'device-z' },
  ]) {
    const h = firestoreHarness();
    const raw = Object.fromEntries(Object.entries(bad).filter(([, v]) => v !== undefined));
    h.documents.set(firestoreAttemptPath('device-a'), raw);
    assert.equal(await h.ledger().listAttempts(job, nowIso), null, JSON.stringify(bad));
    assert.equal(await h.ledger().resolveAttempt(job, 'device-a', claim, { kind: 'delivered' }, nowIso), null);
    assert.equal(await h.ledger().addPendingAttempts(job, ['device-b'], nowIso), null);
    assert.equal(await h.ledger().initializePendingAttempts(job, ['device-b'], nowIso), false);
  }
});

// ---------------------------------------------------------------------------
// In-memory: asynchronous persistence
// ---------------------------------------------------------------------------

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('[in-memory] a claim is reported only after asynchronous persistence succeeds', { timeout: 5_000 }, async () => {
  const gates: Array<ReturnType<typeof deferred>> = [];
  const persisted: InMemoryDeliveryLedgerSnapshot[] = [];
  const h = inMemoryHarness(async (snapshot) => {
    const gate = deferred();
    gates.push(gate);
    await gate.promise;
    persisted.push(snapshot);
  });

  const init = h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
  await new Promise((r) => setImmediate(r));
  assert.equal(gates.length, 1);
  gates[0].resolve();
  assert.equal(await init, true);

  let claimed = false;
  const pendingClaim = h.ledger().claimAttempt(job, 'device-a', claim).then((r) => { claimed = true; return r; });
  await new Promise((r) => setImmediate(r));
  assert.equal(claimed, false, 'claim must not be reported before it is durable');
  assert.equal(h.getAttempt('device-a')?.state, 'pending', 'undurable state must not be visible');
  gates[1].resolve();
  assert.equal((await pendingClaim)?.state, 'in_flight');
  assert.equal(persisted.at(-1)?.[inMemoryJobKey]?.[deliveryKey]?.['device-a']?.state, 'in_flight');
  assert.equal(h.getAttempt('device-a')?.state, 'in_flight');
});

test('[in-memory] a rejected asynchronous persist leaves the previous state exactly as it was', { timeout: 5_000 }, async () => {
  let fail = false;
  const h = inMemoryHarness(async () => {
    await new Promise((r) => setImmediate(r));
    if (fail) throw new Error('disk full');
  });
  await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
  const before = JSON.stringify(h.store().snapshot());

  fail = true;
  await assert.rejects(h.ledger().claimAttempt(job, 'device-a', claim), /disk full/);
  assert.equal(JSON.stringify(h.store().snapshot()), before);

  fail = false;
  assert.equal((await h.ledger().claimAttempt(job, 'device-a', { ...claim, attemptToken: 'attempt-2' }))?.attemptToken, 'attempt-2');
});

test('[in-memory] a synchronous persist failure is also rolled back', async () => {
  let fail = false;
  const h = inMemoryHarness(() => {
    if (fail) throw new Error('disk full');
  });
  await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
  fail = true;
  await assert.rejects(h.ledger().claimAttempt(job, 'device-a', claim), /disk full/);
  assert.equal(h.getAttempt('device-a')?.state, 'pending');
});

test('[in-memory] two concurrent claims while persistence is pending yield exactly one claim', { timeout: 5_000 }, async () => {
  const gates: Array<ReturnType<typeof deferred>> = [];
  let gated = false;
  let active = 0;
  let maxActive = 0;
  const h = inMemoryHarness(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (gated) {
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
    }
    active -= 1;
  });
  await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
  gated = true;

  const first = h.ledger().claimAttempt(job, 'device-a', claim);
  const second = h.ledger().claimAttempt(job, 'device-a', { ...claim, attemptToken: 'attempt-2' });
  await new Promise((r) => setImmediate(r));
  assert.equal(gates.length, 1, 'the second claim must wait for the first to finish persisting');
  gates[0].resolve();

  const results = await Promise.all([first, second]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(results[0]?.attemptToken, 'attempt-1');
  assert.equal(gates.length, 1, 'the losing claim must not persist anything');
  assert.equal(maxActive, 1, 'persist calls must never overlap');
});

test('[in-memory] a claim that fails to persist does not let a concurrent claim slip through twice', { timeout: 5_000 }, async () => {
  const gates: Array<ReturnType<typeof deferred>> = [];
  let gated = false;
  const h = inMemoryHarness(async () => {
    if (!gated) return;
    const gate = deferred();
    gates.push(gate);
    await gate.promise;
  });
  await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
  gated = true;

  const first = h.ledger().claimAttempt(job, 'device-a', claim);
  const second = h.ledger().claimAttempt(job, 'device-a', { ...claim, attemptToken: 'attempt-2' });
  await new Promise((r) => setImmediate(r));
  gates[0].reject(new Error('disk full'));
  await assert.rejects(first, /disk full/);
  await new Promise((r) => setImmediate(r));
  assert.equal(gates.length, 2);
  gates[1].resolve();
  assert.equal((await second)?.attemptToken, 'attempt-2');
  assert.equal(h.getAttempt('device-a')?.attemptNumber, 1);
});

test('[in-memory] persists for different jobs never overlap and each includes the other\'s committed state', { timeout: 5_000 }, async () => {
  const otherJob: DeliveryLedgerJobIdentity = { ...job, id: 'ntf_ledger_other', idempotencyKey: 'idem-other' };
  const records: Record<string, Record<string, unknown>> = {
    [job.id]: storedJobRecord(),
    [otherJob.id]: { ...storedJobRecord(), id: otherJob.id, idempotencyKey: 'idem-other' },
  };
  let active = 0;
  let maxActive = 0;
  const snapshots: InMemoryDeliveryLedgerSnapshot[] = [];
  const store = new InMemoryNotificationDeliveryLedgerStore({
    getJob: (owner, id) => (owner === ownerId ? records[id] : undefined),
    persist: async (snapshot) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setImmediate(r));
      snapshots.push(snapshot);
      active -= 1;
    },
  });

  const results = await Promise.all([
    store.initializePendingAttempts(job, ['device-a'], nowIso),
    store.initializePendingAttempts(otherJob, ['device-b'], nowIso),
  ]);
  assert.deepEqual(results, [true, true]);
  assert.equal(maxActive, 1);
  const last = snapshots.at(-1)!;
  assert.ok(last[`${ownerId}/${job.id}`] && last[`${ownerId}/${otherJob.id}`]);
});

// ---------------------------------------------------------------------------
// In-memory: snapshot restoration
// ---------------------------------------------------------------------------

test('[in-memory] ledger state survives a restart from its persisted snapshot', async () => {
  let persisted: InMemoryDeliveryLedgerSnapshot = {};
  const h = inMemoryHarness((snapshot) => { persisted = snapshot; });
  await h.ledger().initializePendingAttempts(job, ['device-a'], nowIso);
  await h.ledger().claimAttempt(job, 'device-a', claim);

  const restarted = new InMemoryNotificationDeliveryLedgerStore(h.backend, persisted);
  const attempts = await restarted.listAttempts(job, nowIso);
  assert.equal(attempts?.[0]?.state, 'in_flight');
  assert.equal(await restarted.claimAttempt(job, 'device-a', { ...claim, attemptToken: 'attempt-2' }), null);
});

test('[in-memory] malformed snapshots are rejected instead of silently accepted', () => {
  const backend: InMemoryDeliveryLedgerBackend = { getJob: () => undefined };
  const valid = inFlightRecord();
  const cases: Array<[string, unknown]> = [
    ['non-object root', []],
    ['bad job key', { 'no-slash': { [deliveryKey]: { 'device-a': valid } } }],
    ['bad delivery key', { [inMemoryJobKey]: { 'not-a-key': { 'device-a': valid } } }],
    ['record under another delivery key', {
      [inMemoryJobKey]: {
        [buildDeliveryKey({ ...job, dispatchGeneration: 2, dispatchCycleId: cycleIdFor(2) })]: {
          'device-a': valid,
        },
      },
    }],
    ['map key differs from subscriptionId', { [inMemoryJobKey]: { [deliveryKey]: { 'device-b': valid } } }],
    ['unknown state', { [inMemoryJobKey]: { [deliveryKey]: { 'device-a': { ...valid, state: 'sending' } } } }],
    ['negative attemptNumber', { [inMemoryJobKey]: { [deliveryKey]: { 'device-a': { ...valid, attemptNumber: -1 } } } }],
    ['fractional attemptNumber', { [inMemoryJobKey]: { [deliveryKey]: { 'device-a': { ...valid, attemptNumber: 1.5 } } } }],
    ['missing deliveryKey', {
      [inMemoryJobKey]: { [deliveryKey]: { 'device-a': { ...valid, deliveryKey: undefined } } },
    }],
    ['in_flight without attempt token', {
      [inMemoryJobKey]: { [deliveryKey]: { 'device-a': { ...valid, attemptToken: undefined } } },
    }],
    ['in_flight without lease token', {
      [inMemoryJobKey]: { [deliveryKey]: { 'device-a': { ...valid, leaseToken: '' } } },
    }],
    ['pending with attempts', {
      [inMemoryJobKey]: { [deliveryKey]: { 'device-a': { subscriptionId: 'device-a', deliveryKey, state: 'pending', attemptNumber: 2 } } },
    }],
    ['rejected without retryable flag', {
      [inMemoryJobKey]: { [deliveryKey]: { 'device-a': {
        subscriptionId: 'device-a', deliveryKey, state: 'rejected', attemptNumber: 1,
        completedAtIso: nowIso, errorCode: 'push_unavailable',
      } } },
    }],
    ['delivered without completion time', {
      [inMemoryJobKey]: { [deliveryKey]: { 'device-a': {
        subscriptionId: 'device-a', deliveryKey, state: 'delivered', attemptNumber: 1,
      } } },
    }],
  ];
  for (const [label, snapshot] of cases) {
    assert.throws(
      () => new InMemoryNotificationDeliveryLedgerStore(backend, snapshot as InMemoryDeliveryLedgerSnapshot),
      /Delivery ledger/,
      label
    );
  }
});
