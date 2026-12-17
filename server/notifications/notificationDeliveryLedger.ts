export type DeliveryAttemptState =
  | 'pending'
  | 'in_flight'
  | 'delivered'
  | 'rejected'
  | 'unknown';

export interface NotificationDeliveryAttempt {
  subscriptionId: string;
  state: DeliveryAttemptState;
  attemptNumber: number;
  attemptToken?: string;
  leaseToken?: string;
  claimedAtIso?: string;
  completedAtIso?: string;
  httpStatus?: number;
  errorCode?: string;
  retryable?: boolean;
}

export interface DeliveryAttemptClaim {
  attemptToken: string;
  leaseToken: string;
  nowIso: string;
}

export type DeliveryAttemptOutcome =
  | { kind: 'delivered' }
  | { kind: 'rejected'; httpStatus?: number; errorCode: string; retryable: boolean }
  | { kind: 'unknown'; errorCode: string };

export type DeliveryLedgerSummary =
  | 'delivered'
  | 'needs_review'
  | 'retryable'
  | 'pending'
  | 'failed';

function isValidIso(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

/**
 * Creates the initial endpoint state before the first network request.
 * Persist this record before dispatch begins.
 */
export function createPendingDeliveryAttempt(
  subscriptionId: string
): NotificationDeliveryAttempt {
  if (!subscriptionId.trim()) throw new Error('subscriptionId is required.');
  return { subscriptionId, state: 'pending', attemptNumber: 0 };
}

/**
 * Pure claim transition. Persistence must atomically compare-and-set the prior
 * record and the current job lease before storing the returned value.
 */
export function claimDeliveryAttempt(
  current: NotificationDeliveryAttempt,
  claim: DeliveryAttemptClaim
): NotificationDeliveryAttempt | null {
  if (!claim.attemptToken || !claim.leaseToken || !isValidIso(claim.nowIso)) {
    throw new Error('A valid attempt token, lease token, and timestamp are required.');
  }

  const eligible =
    current.state === 'pending' ||
    (current.state === 'rejected' && current.retryable === true);
  if (!eligible) return null;

  return {
    subscriptionId: current.subscriptionId,
    state: 'in_flight',
    attemptNumber: current.attemptNumber + 1,
    attemptToken: claim.attemptToken,
    leaseToken: claim.leaseToken,
    claimedAtIso: claim.nowIso,
  };
}

/**
 * Applies a sender outcome only when both the endpoint attempt and job lease
 * still match. Store implementations must enforce the same checks transactionally.
 */
export function resolveDeliveryAttempt(
  current: NotificationDeliveryAttempt,
  claim: Pick<DeliveryAttemptClaim, 'attemptToken' | 'leaseToken'>,
  outcome: DeliveryAttemptOutcome,
  nowIso: string
): NotificationDeliveryAttempt | null {
  if (current.state !== 'in_flight') return null;
  if (
    !claim.attemptToken ||
    !claim.leaseToken ||
    current.attemptToken !== claim.attemptToken ||
    current.leaseToken !== claim.leaseToken ||
    !isValidIso(nowIso)
  ) return null;

  if (outcome.kind === 'delivered') {
    return {
      subscriptionId: current.subscriptionId,
      state: 'delivered',
      attemptNumber: current.attemptNumber,
      completedAtIso: nowIso,
    };
  }

  if (outcome.kind === 'unknown') {
    return {
      subscriptionId: current.subscriptionId,
      state: 'unknown',
      attemptNumber: current.attemptNumber,
      completedAtIso: nowIso,
      errorCode: outcome.errorCode.slice(0, 80),
    };
  }

  return {
    subscriptionId: current.subscriptionId,
    state: 'rejected',
    attemptNumber: current.attemptNumber,
    completedAtIso: nowIso,
    httpStatus: outcome.httpStatus,
    errorCode: outcome.errorCode.slice(0, 80),
    retryable: outcome.retryable,
  };
}

/**
 * An abandoned in-flight attempt is ambiguous, not pending. Never make it
 * automatically eligible for another network request.
 */
export function expireDeliveryAttempt(
  current: NotificationDeliveryAttempt,
  claim: Pick<DeliveryAttemptClaim, 'attemptToken' | 'leaseToken'>,
  nowIso: string
): NotificationDeliveryAttempt | null {
  return resolveDeliveryAttempt(
    current,
    claim,
    { kind: 'unknown', errorCode: 'delivery_outcome_unknown_after_lease_expiry' },
    nowIso
  );
}

export function summarizeDeliveryLedger(
  attempts: NotificationDeliveryAttempt[]
): DeliveryLedgerSummary {
  if (attempts.length === 0) return 'failed';
  if (attempts.some((attempt) => attempt.state === 'delivered')) return 'delivered';
  if (attempts.some((attempt) => attempt.state === 'unknown')) return 'needs_review';
  if (
    attempts.some(
      (attempt) =>
        attempt.state === 'pending' ||
        (attempt.state === 'rejected' && attempt.retryable === true)
    )
  ) return 'retryable';
  if (attempts.some((attempt) => attempt.state === 'in_flight')) return 'pending';
  return 'failed';
}
