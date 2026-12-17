import assert from 'node:assert/strict';
import test from 'node:test';
import {
  claimDeliveryAttempt,
  createPendingDeliveryAttempt,
  expireDeliveryAttempt,
  resolveDeliveryAttempt,
  summarizeDeliveryLedger,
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
  assert.equal(summarizeDeliveryLedger([delivered, unknown]), 'delivered');
  assert.equal(summarizeDeliveryLedger([unknown, retryable]), 'needs_review');
  assert.equal(summarizeDeliveryLedger([retryable]), 'retryable');
  assert.equal(summarizeDeliveryLedger([{ ...retryable, retryable: false }]), 'failed');
});
