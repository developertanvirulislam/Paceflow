import assert from 'node:assert/strict';
import test from 'node:test';
import {
  claimDeliveryAttempt,
  createPendingDeliveryAttempt,
  expireDeliveryAttempt,
  resolveDeliveryAttempt,
  summarizeDeliveryLedger,
  classifyPushHttpStatus,
  classifySendResult,
  decideLedgerJobUpdate,
  MAX_DELIVERY_ATTEMPTS,
  buildDeliveryKey,
  isDeliveryLeaseValid,
  isSameDispatchCycle,
  isValidDeliveryKey,
  isValidDispatchCycleId,
  isLedgerClaimedCycle,
  isLedgerEligibleCycle,
  LEDGER_DISPATCH_FIELD,
  ledgerIdentityOf,
  nextDispatchCycle,
  parseDeliveryAttempt,
  validateSubscriptionIds,
} from '../notifications/notificationDeliveryLedger.ts';

const time = '2026-12-17T04:00:00.000Z';
const claim = { attemptToken: 'attempt-1', leaseToken: 'lease-1', nowIso: time };

test('only one logical claim can transition a pending endpoint to in_flight', () => {
  const pending = createPendingDeliveryAttempt('sub-a');
  const first = claimDeliveryAttempt(pending, claim);
  assert.equal(first?.state, 'in_flight');
  assert.equal(first?.attemptNumber, 1);
  assert.equal(claimDeliveryAttempt(first!, {
    attemptToken: 'attempt-2',
    leaseToken: 'lease-1',
    nowIso: time,
  }), null);
});

test('delivered and unknown endpoints are never automatically claimable again', () => {
  const inFlight = claimDeliveryAttempt(createPendingDeliveryAttempt('sub-a'), claim)!;
  const delivered = resolveDeliveryAttempt(inFlight, claim, { kind: 'delivered' }, time)!;
  const unknown = expireDeliveryAttempt(inFlight, claim, time)!;
  assert.equal(claimDeliveryAttempt(delivered, { ...claim, attemptToken: 'attempt-2' }), null);
  assert.equal(claimDeliveryAttempt(unknown, { ...claim, attemptToken: 'attempt-2' }), null);
});

test('retryable rejection can be claimed again but permanent rejection cannot', () => {
  const inFlight = claimDeliveryAttempt(createPendingDeliveryAttempt('sub-a'), claim)!;
  const retryable = resolveDeliveryAttempt(
    inFlight, claim,
    { kind: 'rejected', httpStatus: 503, errorCode: 'push_unavailable', retryable: true },
    time
  )!;
  const permanent = resolveDeliveryAttempt(
    inFlight, claim,
    { kind: 'rejected', httpStatus: 410, errorCode: 'subscription_gone', retryable: false },
    time
  )!;
  assert.equal(claimDeliveryAttempt(retryable, { ...claim, attemptToken: 'attempt-2' })?.attemptNumber, 2);
  assert.equal(claimDeliveryAttempt(permanent, { ...claim, attemptToken: 'attempt-2' }), null);
});

test('late sender response cannot overwrite an expired unknown attempt', () => {
  const inFlight = claimDeliveryAttempt(createPendingDeliveryAttempt('sub-a'), claim)!;
  const unknown = expireDeliveryAttempt(inFlight, claim, time)!;
  assert.equal(resolveDeliveryAttempt(
    unknown, claim, { kind: 'delivered' }, '2026-12-17T04:01:00.000Z'
  ), null);
});

test('stale attempt or lease token cannot resolve a current attempt', () => {
  const inFlight = claimDeliveryAttempt(createPendingDeliveryAttempt('sub-a'), claim)!;
  assert.equal(resolveDeliveryAttempt(
    inFlight,
    { attemptToken: 'old-attempt', leaseToken: 'lease-1' },
    { kind: 'delivered' },
    time
  ), null);
  assert.equal(resolveDeliveryAttempt(
    inFlight,
    { attemptToken: 'attempt-1', leaseToken: 'old-lease' },
    { kind: 'delivered' },
    time
  ), null);
});

test('ledger summary preserves partial and ambiguous device outcomes', () => {
  const delivered = { ...createPendingDeliveryAttempt('a'), state: 'delivered' as const };
  const unknown = { ...createPendingDeliveryAttempt('b'), state: 'unknown' as const };
  const retryable = {
    ...createPendingDeliveryAttempt('c'),
    state: 'rejected' as const,
    retryable: true,
  };
  const inFlight = { ...createPendingDeliveryAttempt('d'), state: 'in_flight' as const };
  assert.equal(summarizeDeliveryLedger([delivered, unknown]), 'delivered');
  // Design doc test 3: an unknown device is never retried, but a retryable
  // device beside it still is.
  assert.equal(summarizeDeliveryLedger([unknown, retryable]), 'retryable');
  assert.equal(summarizeDeliveryLedger([unknown]), 'needs_review');
  assert.equal(summarizeDeliveryLedger([unknown, { ...retryable, retryable: false }]), 'needs_review');
  assert.equal(summarizeDeliveryLedger([retryable]), 'retryable');
  assert.equal(summarizeDeliveryLedger([{ ...retryable, retryable: false }]), 'failed');
  // An attempt still in flight means the cycle is unfinished.
  assert.equal(summarizeDeliveryLedger([inFlight, retryable, unknown]), 'pending');
  assert.equal(summarizeDeliveryLedger([inFlight, delivered]), 'delivered');
  assert.equal(summarizeDeliveryLedger([]), 'failed');
});

test('push HTTP statuses map to delivered, rejected or unknown outcomes', () => {
  assert.deepEqual(classifyPushHttpStatus(201), { outcome: { kind: 'delivered' }, subscriptionGone: false });
  for (const gone of [404, 410]) {
    assert.deepEqual(classifyPushHttpStatus(gone), {
      outcome: { kind: 'rejected', httpStatus: gone, errorCode: `http_${gone}`, retryable: false },
      subscriptionGone: true,
    });
  }
  assert.equal(classifyPushHttpStatus(429).outcome.kind, 'rejected');
  assert.equal((classifyPushHttpStatus(429).outcome as { retryable: boolean }).retryable, true);
  for (const permanent of [400, 401, 403, 413]) {
    const result = classifyPushHttpStatus(permanent);
    assert.equal(result.outcome.kind, 'rejected');
    assert.equal((result.outcome as { retryable: boolean }).retryable, false);
    assert.equal(result.subscriptionGone, false, `${permanent} must not deactivate a subscription`);
  }
  for (const transient of [500, 503]) {
    assert.equal((classifyPushHttpStatus(transient).outcome as { retryable: boolean }).retryable, true);
  }
  // A gateway error does not prove the push service refused the message.
  for (const ambiguous of [502, 504, 302, 100]) {
    assert.equal(classifyPushHttpStatus(ambiguous).outcome.kind, 'unknown', String(ambiguous));
  }
});

test('send results without proof of rejection are unknown, never retryable', () => {
  assert.equal(classifySendResult({ ok: true }).outcome.kind, 'delivered');
  assert.equal(classifySendResult({ ok: true, statusCode: 201 }).outcome.kind, 'delivered');
  // Contradictory results are not trusted as deliveries.
  assert.equal(classifySendResult({ ok: true, statusCode: 500 }).outcome.kind, 'unknown');
  // A failure with no status (timeout, reset socket) may have been accepted.
  assert.deepEqual(classifySendResult({ ok: false }), {
    outcome: { kind: 'unknown', errorCode: 'outcome_unknown' },
    subscriptionGone: false,
  });
  assert.deepEqual(classifySendResult({ ok: false, outcome: 'unknown', errorCode: 'transport_deadline' }), {
    outcome: { kind: 'unknown', errorCode: 'transport_deadline' },
    subscriptionGone: false,
  });
  assert.deepEqual(classifySendResult({ ok: false, statusCode: 503 }).outcome, {
    kind: 'rejected', httpStatus: 503, errorCode: 'http_503', retryable: true,
  });
  assert.equal(classifySendResult({ ok: false, statusCode: 410 }).subscriptionGone, true);
  // An explicit rejection before any request keeps the sender's classification.
  assert.deepEqual(
    classifySendResult({ ok: false, outcome: 'rejected', retryable: false, errorCode: 'request_invalid' }).outcome,
    { kind: 'rejected', errorCode: 'request_invalid', retryable: false }
  );
  // A sender cannot turn a gone subscription into a retryable one, or an
  // ambiguous gateway status into a rejection.
  const gone = classifySendResult({ ok: false, outcome: 'rejected', retryable: true, statusCode: 410 });
  assert.equal((gone.outcome as { retryable: boolean }).retryable, false);
  assert.equal(gone.subscriptionGone, true);
  assert.equal(classifySendResult({ ok: false, outcome: 'rejected', retryable: true, statusCode: 504 }).outcome.kind, 'unknown');
  assert.equal(classifySendResult({ ok: false, outcome: 'rejected', statusCode: 200 }).outcome.kind, 'unknown');
  // Unsafe error codes are not stored.
  assert.deepEqual(classifySendResult({ ok: false, errorCode: 'https://push.example/abc' }).outcome, {
    kind: 'unknown', errorCode: 'outcome_unknown',
  });
});

test('job decision follows the ledger: partial delivery is sent, unknown is never retried', () => {
  const at = (subscriptionId: string, patch: Record<string, unknown>) =>
    ({ ...createPendingDeliveryAttempt(subscriptionId), ...patch });
  const delivered = at('a', { state: 'delivered' });
  const unknown = at('b', { state: 'unknown', errorCode: 'transport_error' });
  const retryable = at('c', { state: 'rejected', retryable: true, httpStatus: 503 });
  const permanent = at('d', { state: 'rejected', retryable: false, httpStatus: 410 });

  assert.deepEqual(decideLedgerJobUpdate([delivered, retryable, unknown], 0), { kind: 'sent' });
  assert.deepEqual(decideLedgerJobUpdate([unknown, retryable], 0), { kind: 'retry', retryableDevices: 1 });
  assert.deepEqual(
    decideLedgerJobUpdate([unknown, retryable], MAX_DELIVERY_ATTEMPTS - 1),
    { kind: 'failed', reason: 'outcome_unknown' }
  );
  assert.deepEqual(
    decideLedgerJobUpdate([retryable], MAX_DELIVERY_ATTEMPTS - 1),
    { kind: 'failed', reason: 'retries_exhausted' }
  );
  assert.deepEqual(decideLedgerJobUpdate([unknown, permanent], 0), { kind: 'failed', reason: 'outcome_unknown' });
  assert.deepEqual(decideLedgerJobUpdate([permanent], 0), { kind: 'failed', reason: 'all_rejected' });
  assert.deepEqual(decideLedgerJobUpdate([], 0), { kind: 'failed', reason: 'no_devices' });
  assert.deepEqual(decideLedgerJobUpdate([at('e', { state: 'in_flight' }), retryable], 0), { kind: 'unresolved' });
});

test('delivery key is carried through every transition and undefined fields are dropped', () => {
  const pending = createPendingDeliveryAttempt('sub-a', 'idem#1');
  const inFlight = claimDeliveryAttempt(pending, claim)!;
  const rejected = resolveDeliveryAttempt(
    inFlight, claim, { kind: 'rejected', errorCode: 'local_config', retryable: true }, time
  )!;
  assert.equal(inFlight.deliveryKey, 'idem#1');
  assert.equal(rejected.deliveryKey, 'idem#1');
  assert.equal(expireDeliveryAttempt(claimDeliveryAttempt(rejected, claim)!, claim, time)?.deliveryKey, 'idem#1');
  assert.equal('httpStatus' in rejected, false);
  assert.equal('deliveryKey' in createPendingDeliveryAttempt('sub-b'), false);
});

const C1 = '11111111-1111-4111-8111-111111111111';
const C2 = '22222222-2222-4222-8222-222222222222';
/** Has letters, so its uppercase form differs. */
const CA = 'abcdef01-2345-4678-89ab-cdef01234567';

test('lease fence requires the same token, an unexpired lease, a dispatchable status and the same cycle', () => {
  const identity = { idempotencyKey: 'idem', scheduleRevision: 2, dispatchGeneration: 4, dispatchCycleId: C1 };
  const stored = {
    status: 'scheduled',
    idempotencyKey: 'idem',
    scheduleRevision: 2,
    dispatchGeneration: 4,
    dispatchCycleId: C1,
    dispatchLeaseToken: 'lease-1',
    dispatchLeaseExpiresAtIso: '2026-12-17T04:01:30.000Z',
    [LEDGER_DISPATCH_FIELD]: C1,
  };
  assert.equal(buildDeliveryKey(identity), `idem#r2#g4#c${C1}`);
  assert.equal(isDeliveryLeaseValid(stored, identity, 'lease-1', time), true);
  assert.equal(isDeliveryLeaseValid({ ...stored, status: 'snoozed' }, identity, 'lease-1', time), true);
  assert.equal(isDeliveryLeaseValid(undefined, identity, 'lease-1', time), false);
  assert.equal(isDeliveryLeaseValid(stored, identity, 'lease-2', time), false);
  assert.equal(isDeliveryLeaseValid(stored, identity, 'lease-1', '2026-12-17T04:01:30.000Z'), false);
  assert.equal(isDeliveryLeaseValid(stored, identity, 'lease-1', 'not-a-date'), false);
  assert.equal(isDeliveryLeaseValid({ ...stored, status: 'sent' }, identity, 'lease-1', time), false);
  assert.equal(isDeliveryLeaseValid({ ...stored, scheduleRevision: 3 }, identity, 'lease-1', time), false);
  assert.equal(isDeliveryLeaseValid({ ...stored, idempotencyKey: 'other' }, identity, 'lease-1', time), false);
  assert.equal(isDeliveryLeaseValid({ ...stored, dispatchLeaseExpiresAtIso: undefined }, identity, 'lease-1', time), false);
  assert.equal(isDeliveryLeaseValid({ ...stored, dispatchGeneration: 5 }, identity, 'lease-1', time), false);
  // Same generation, different cycle id: a deleted and recreated document.
  assert.equal(isDeliveryLeaseValid({ ...stored, dispatchCycleId: C2 }, identity, 'lease-1', time), false);
  // Legacy or half-stamped jobs never pass, whatever the identity claims.
  assert.equal(isDeliveryLeaseValid({ ...stored, dispatchGeneration: undefined, dispatchCycleId: undefined }, { ...identity, dispatchGeneration: 0, dispatchCycleId: '' }, 'lease-1', time), false);
  assert.equal(isDeliveryLeaseValid({ ...stored, dispatchCycleId: undefined }, identity, 'lease-1', time), false);
  assert.equal(isDeliveryLeaseValid(stored, { ...identity, dispatchCycleId: 'C1' }, 'lease-1', time), false);
  // Only a cycle the ledger claim stamped: a missing, foreign or malformed
  // marker means another dispatcher's claim, refused for good.
  assert.equal(isDeliveryLeaseValid({ ...stored, [LEDGER_DISPATCH_FIELD]: undefined }, identity, 'lease-1', time), false);
  assert.equal(isDeliveryLeaseValid({ ...stored, [LEDGER_DISPATCH_FIELD]: C2 }, identity, 'lease-1', time), false);
  assert.equal(isDeliveryLeaseValid({ ...stored, [LEDGER_DISPATCH_FIELD]: 'junk' }, identity, 'lease-1', time), false);
});

test('isSameDispatchCycle matches identity, revision, generation and cycle id together', () => {
  const stored = { idempotencyKey: 'idem', scheduleRevision: 2, dispatchGeneration: 3, dispatchCycleId: C1 };
  assert.equal(isSameDispatchCycle(stored, { ...stored }), true);
  assert.equal(isSameDispatchCycle(undefined, stored), false);
  assert.equal(isSameDispatchCycle(stored, { ...stored, dispatchGeneration: 2 }), false);
  assert.equal(isSameDispatchCycle(stored, { ...stored, dispatchCycleId: C2 }), false);
  assert.equal(isSameDispatchCycle(stored, { ...stored, scheduleRevision: 3 }), false);
  assert.equal(isSameDispatchCycle(stored, { ...stored, idempotencyKey: 'other' }), false);
  assert.equal(isSameDispatchCycle(stored, { ...stored, dispatchCycleId: undefined }), false);
  // Legacy jobs match legacy copies only.
  const legacy = { idempotencyKey: 'idem', scheduleRevision: 2 };
  assert.equal(isSameDispatchCycle(legacy, { ...legacy }), true);
  assert.equal(isSameDispatchCycle(legacy, stored), false);
  // A stored generation without a cycle id (or the reverse) is inconsistent.
  assert.equal(isSameDispatchCycle({ ...legacy, dispatchGeneration: 1 }, { ...legacy, dispatchGeneration: 1 }), false);
  assert.equal(isSameDispatchCycle({ ...legacy, dispatchCycleId: C1 }, { ...legacy, dispatchCycleId: C1 }), false);
});

test('the ledger marker counts only for the cycle it names', () => {
  assert.equal(isLedgerClaimedCycle({ dispatchCycleId: C1 }), false);
  assert.equal(isLedgerClaimedCycle({ dispatchCycleId: C1, [LEDGER_DISPATCH_FIELD]: C1 }), true);
  assert.equal(isLedgerClaimedCycle({ dispatchCycleId: C2, [LEDGER_DISPATCH_FIELD]: C1 }), false);
  assert.equal(isLedgerClaimedCycle({ dispatchCycleId: CA.toUpperCase(), [LEDGER_DISPATCH_FIELD]: CA.toUpperCase() }), false);
});

test('only an unclaimed or ledger-claimed cycle is eligible for the ledger claim', () => {
  const fresh = { dispatchGeneration: 1, dispatchCycleId: C1 };
  const lease = { dispatchLeaseOwner: 'w', dispatchLeaseToken: 't', dispatchLeaseExpiresAtIso: time };
  assert.equal(isLedgerEligibleCycle(fresh), true);
  // A crashed or expired ledger claim of this cycle can be recovered.
  assert.equal(isLedgerEligibleCycle({ ...fresh, ...lease, [LEDGER_DISPATCH_FIELD]: C1 }), true);
  // A marker of an earlier cycle does not matter once the lease is gone.
  assert.equal(isLedgerEligibleCycle({ ...fresh, [LEDGER_DISPATCH_FIELD]: C2 }), true);
  // Lease fields without a matching marker: another dispatcher claimed it.
  assert.equal(isLedgerEligibleCycle({ ...fresh, ...lease }), false);
  assert.equal(isLedgerEligibleCycle({ ...fresh, ...lease, [LEDGER_DISPATCH_FIELD]: C2 }), false);
  assert.equal(isLedgerEligibleCycle({ ...fresh, dispatchLeaseToken: 't' }), false);
  assert.equal(isLedgerEligibleCycle({ ...fresh, dispatchLeaseOwner: 'w' }), false);
  // Malformed markers and legacy or half-stamped cycles fail closed.
  assert.equal(isLedgerEligibleCycle({ ...fresh, [LEDGER_DISPATCH_FIELD]: 'junk' }), false);
  assert.equal(isLedgerEligibleCycle({ dispatchCycleId: C1 }), false);
  assert.equal(isLedgerEligibleCycle({ dispatchGeneration: 1 }), false);
  assert.equal(isLedgerEligibleCycle({}), false);
  assert.equal(isLedgerEligibleCycle({ dispatchGeneration: 1, dispatchCycleId: CA.toUpperCase() }), false);
});

test('ledgerIdentityOf maps legacy jobs to an identity every ledger operation refuses', () => {
  const base = { ownerId: 'o', id: 'j', idempotencyKey: 'k', scheduleRevision: 2, dispatchLeaseToken: 'l' };
  assert.deepEqual(ledgerIdentityOf({ ...base, dispatchGeneration: 3, dispatchCycleId: C1 }), {
    ...base,
    dispatchGeneration: 3,
    dispatchCycleId: C1,
  });
  assert.deepEqual(ledgerIdentityOf(base), { ...base, dispatchGeneration: 0, dispatchCycleId: '' });
  assert.deepEqual(ledgerIdentityOf({ ...base, dispatchGeneration: 1.5, dispatchCycleId: 'C1' }), {
    ...base,
    dispatchGeneration: 0,
    dispatchCycleId: '',
  });
});

const makeIds = (...ids: string[]) => {
  let i = 0;
  return () => ids[i++] ?? 'unexpected-extra-cycle-id';
};

test('a new job starts cycle 1 with a fresh id, and sync never starts a cycle on an existing job', () => {
  const incoming = { status: 'scheduled', triggerAtIso: '2026-12-17T09:00:00.000Z' };
  assert.deepEqual(nextDispatchCycle(undefined, incoming, 'upsert', makeIds(C1)), {
    dispatchGeneration: 1, dispatchCycleId: C1, startsNewCycle: true,
  });
  assert.deepEqual(nextDispatchCycle(undefined, incoming, 'sync', makeIds(C2)), {
    dispatchGeneration: 1, dispatchCycleId: C2, startsNewCycle: true,
  });
  const sent = { status: 'sent', triggerAtIso: '2026-12-17T08:00:00.000Z', dispatchGeneration: 3, dispatchCycleId: C1 };
  assert.deepEqual(nextDispatchCycle(sent, incoming, 'sync', makeIds()), {
    dispatchGeneration: 3, dispatchCycleId: C1, startsNewCycle: false,
  });
  assert.deepEqual(nextDispatchCycle({ status: 'sent', triggerAtIso: sent.triggerAtIso }, incoming, 'sync', makeIds()), {
    dispatchGeneration: undefined, dispatchCycleId: undefined, startsNewCycle: false,
  });
  // The default id generator produces valid, distinct ids.
  const a = nextDispatchCycle(undefined, incoming, 'upsert').dispatchCycleId;
  const b = nextDispatchCycle(undefined, incoming, 'upsert').dispatchCycleId;
  assert.ok(isValidDispatchCycleId(a) && isValidDispatchCycleId(b) && a !== b);
});

test('upsert starts a new cycle only when a job becomes dispatchable again or moves trigger time', () => {
  const at9 = '2026-12-17T09:00:00.000Z';
  const at910 = '2026-12-17T09:10:00.000Z';
  const sent = { status: 'sent', triggerAtIso: at9, dispatchGeneration: 1, dispatchCycleId: C1 };
  const newCycle = (gen: number, id: string) => ({ dispatchGeneration: gen, dispatchCycleId: id, startsNewCycle: true });
  const same = (gen: number | undefined, id: string | undefined) => ({ dispatchGeneration: gen, dispatchCycleId: id, startsNewCycle: false });
  // Snooze / reschedule rewrites of the same document.
  assert.deepEqual(nextDispatchCycle(sent, { status: 'snoozed', triggerAtIso: at910 }, 'upsert', makeIds(C2)), newCycle(2, C2));
  assert.deepEqual(nextDispatchCycle(sent, { status: 'scheduled', triggerAtIso: at9 }, 'upsert', makeIds(C2)), newCycle(2, C2));
  assert.deepEqual(
    nextDispatchCycle({ status: 'snoozed', triggerAtIso: at9, dispatchGeneration: 2, dispatchCycleId: C2 }, { status: 'snoozed', triggerAtIso: at910 }, 'upsert', makeIds(C1)),
    newCycle(3, C1)
  );
  // Same cycle: action markers, dismissal counts, cancellation, same-time rewrite.
  assert.deepEqual(nextDispatchCycle(sent, { status: 'sent', triggerAtIso: at9 }, 'upsert', makeIds()), same(1, C1));
  assert.deepEqual(nextDispatchCycle(sent, { status: 'cancelled', triggerAtIso: at910 }, 'upsert', makeIds()), same(1, C1));
  assert.deepEqual(
    nextDispatchCycle({ status: 'scheduled', triggerAtIso: at9, dispatchGeneration: 4, dispatchCycleId: C2 }, { status: 'scheduled', triggerAtIso: at9 }, 'upsert', makeIds()),
    same(4, C2)
  );
  // Legacy jobs stay legacy until a new cycle starts, which becomes generation 1.
  const legacy = { status: 'sent', triggerAtIso: at9 };
  assert.deepEqual(nextDispatchCycle(legacy, { status: 'sent', triggerAtIso: at9 }, 'upsert', makeIds()), same(undefined, undefined));
  assert.deepEqual(nextDispatchCycle(legacy, { status: 'snoozed', triggerAtIso: at910 }, 'upsert', makeIds(C1)), newCycle(1, C1));
  // Invalid stored values are treated as missing, never reused.
  assert.deepEqual(
    nextDispatchCycle({ ...sent, dispatchGeneration: -2, dispatchCycleId: 'bad' }, { status: 'sent', triggerAtIso: at9 }, 'upsert', makeIds()),
    same(undefined, undefined)
  );
});

test('cycle ids are lowercase UUIDs', () => {
  assert.equal(isValidDispatchCycleId(C1), true);
  assert.equal(isValidDispatchCycleId(CA), true);
  assert.equal(isValidDispatchCycleId(CA.toUpperCase()), false);
  assert.equal(isValidDispatchCycleId(''), false);
  assert.equal(isValidDispatchCycleId(`${C1}/x`), false);
  assert.equal(isValidDispatchCycleId(42), false);
});

test('delivery keys and subscription ids are validated strictly', () => {
  assert.equal(isValidDeliveryKey(`idem#r1#g1#c${C1}`), true);
  assert.equal(isValidDeliveryKey('idem#r1#g1'), false);
  assert.equal(isValidDeliveryKey(`idem#r1#g0#c${C1}`), false);
  assert.equal(isValidDeliveryKey(`idem#r1#g1#c${CA}`), true);
  assert.equal(isValidDeliveryKey(`idem#r1#g1#c${CA.toUpperCase()}`), false);
  assert.equal(isValidDeliveryKey('idem#1'), false);
  assert.equal(isValidDeliveryKey(''), false);
  assert.equal(isValidDeliveryKey(undefined), false);
  assert.deepEqual(validateSubscriptionIds(['a', 'b']), ['a', 'b']);
  assert.equal(validateSubscriptionIds(['a', 'a']), null);
  assert.equal(validateSubscriptionIds(['a/b']), null);
  assert.equal(validateSubscriptionIds(['']), null);
  assert.equal(validateSubscriptionIds([' a']), null);
  assert.deepEqual(validateSubscriptionIds([]), []);
});

test('parseDeliveryAttempt accepts every valid state and rejects missing state fields', () => {
  const key = `idem#r1#g1#c${C1}`;
  const pending = createPendingDeliveryAttempt('sub-a', key);
  const inFlight = claimDeliveryAttempt(pending, claim)!;
  const outcomes = [
    resolveDeliveryAttempt(inFlight, claim, { kind: 'delivered' }, time)!,
    resolveDeliveryAttempt(inFlight, claim, { kind: 'unknown', errorCode: 'x' }, time)!,
    resolveDeliveryAttempt(inFlight, claim, { kind: 'rejected', httpStatus: 410, errorCode: 'gone', retryable: false }, time)!,
  ];
  for (const record of [pending, inFlight, ...outcomes]) {
    assert.deepEqual(parseDeliveryAttempt(record), record);
  }
  assert.equal(parseDeliveryAttempt(null), null);
  assert.equal(parseDeliveryAttempt({ ...inFlight, claimedAtIso: 'later' }), null);
  assert.equal(parseDeliveryAttempt({ ...outcomes[1], errorCode: '' }), null);
  assert.equal(parseDeliveryAttempt({ ...outcomes[2], httpStatus: '410' }), null);
  assert.equal(parseDeliveryAttempt({ ...outcomes[0], attemptNumber: 0 }), null);
});
