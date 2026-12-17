import { randomUUID } from 'node:crypto';

export type DeliveryAttemptState =
  | 'pending'
  | 'in_flight'
  | 'delivered'
  | 'rejected'
  | 'unknown';

export interface NotificationDeliveryAttempt {
  subscriptionId: string;
  /**
   * Logical delivery identity (job idempotency key + schedule revision). Ledger
   * stores never act on a record whose key differs from the job being dispatched.
   */
  deliveryKey?: string;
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

/** Identity and lease of the queue job that fences a ledger operation. */
export interface DeliveryLedgerJobIdentity {
  ownerId: string;
  id: string;
  idempotencyKey: string;
  scheduleRevision: number;
  /** The job's stored dispatch generation; 0 for a legacy job without one. */
  dispatchGeneration: number;
  /**
   * The job's stored dispatch cycle id; '' for a legacy job without one. Every
   * ledger operation fails closed unless this is a valid id that matches the
   * stored job.
   */
  dispatchCycleId: string;
  dispatchLeaseToken?: string;
}

/**
 * Persistence contract shared by every ledger backend. Each method must check
 * the job lease, job identity and record identity atomically with its write,
 * and must return null/false rather than write when any fence check fails.
 * A backend that cannot provide that atomicity must not implement this port.
 */
export interface NotificationDeliveryLedgerPort {
  /**
   * Create pending records for a fresh delivery cycle. Refuses unless the job
   * has a stamped generation and cycle id (legacy jobs never qualify),
   * attempts === 0, and no records for its current cycle. Records of earlier
   * cycles are kept and never consulted.
   *
   * A stamped generation or cycle id is never proof that a job has not been
   * sent: only a cycle the ledger claim stamped in `ledgerDispatchCycleId`
   * qualifies (see isLedgerEligibleCycle and isDeliveryLeaseValid).
   */
  initializePendingAttempts(
    job: DeliveryLedgerJobIdentity,
    subscriptionIds: string[],
    nowIso: string
  ): Promise<boolean>;
  /**
   * Add pending records for subscriptions registered after this job's ledger
   * was created. Returns the ids added (possibly none), or null when the job has
   * no ledger for its current delivery key or the lease is not valid.
   */
  addPendingAttempts(
    job: DeliveryLedgerJobIdentity,
    subscriptionIds: string[],
    nowIso: string
  ): Promise<string[] | null>;
  /**
   * Records of the job's current delivery cycle only, or null when the
   * caller's lease is not valid or a current-cycle record is malformed.
   */
  listAttempts(
    job: DeliveryLedgerJobIdentity,
    nowIso: string
  ): Promise<NotificationDeliveryAttempt[] | null>;
  claimAttempt(
    job: DeliveryLedgerJobIdentity,
    subscriptionId: string,
    claim: DeliveryAttemptClaim
  ): Promise<NotificationDeliveryAttempt | null>;
  resolveAttempt(
    job: DeliveryLedgerJobIdentity,
    subscriptionId: string,
    claim: Pick<DeliveryAttemptClaim, 'attemptToken' | 'leaseToken'>,
    outcome: DeliveryAttemptOutcome,
    nowIso: string
  ): Promise<NotificationDeliveryAttempt | null>;
  /**
   * Mark an in-flight attempt owned by a different, stale lease as unknown,
   * under the caller's currently valid lease. Never expires the caller's own
   * active attempt.
   */
  expireAttempt(
    job: DeliveryLedgerJobIdentity,
    subscriptionId: string,
    attemptClaim: Pick<DeliveryAttemptClaim, 'attemptToken' | 'leaseToken'>,
    activeLeaseToken: string,
    nowIso: string
  ): Promise<NotificationDeliveryAttempt | null>;
}

export const INITIAL_DISPATCH_GENERATION = 1;

/** A stored generation, or undefined for legacy jobs or invalid values. */
export function readDispatchGeneration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= INITIAL_DISPATCH_GENERATION
    ? value
    : undefined;
}

function isDispatchableStatus(status: unknown): boolean {
  return status === 'scheduled' || status === 'snoozed';
}

const DISPATCH_CYCLE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A dispatch cycle id is a lowercase random UUID. */
export function isValidDispatchCycleId(value: unknown): value is string {
  return typeof value === 'string' && DISPATCH_CYCLE_ID_PATTERN.test(value);
}

/** A stored cycle id, or undefined for legacy jobs or invalid values. */
export function readDispatchCycleId(value: unknown): string | undefined {
  return isValidDispatchCycleId(value) ? value : undefined;
}

export function newDispatchCycleId(): string {
  return randomUUID();
}

/** Optional fields so raw stored documents (Record<string, unknown>) fit too. */
interface CycleJobState {
  status?: unknown;
  triggerAtIso?: unknown;
  dispatchGeneration?: unknown;
  dispatchCycleId?: unknown;
}

export interface DispatchCycleDecision {
  /** undefined: the job stays legacy (no generation). */
  dispatchGeneration?: number;
  /** undefined: the job stays legacy (no cycle id). */
  dispatchCycleId?: string;
  /** True when this write begins a new delivery cycle. */
  startsNewCycle: boolean;
}

/**
 * The queue stores own the dispatch cycle; callers' values are ignored.
 *
 * - `upsert` (createOrUpdateQueueItem): a job that does not exist yet starts a
 *   cycle at generation 1. Rewriting an existing job starts a new cycle
 *   (generation + 1) when it makes the job dispatchable again after a terminal
 *   status, or moves a dispatchable job to a different trigger time. This
 *   covers snooze and reschedule, which rewrite the same document under a fixed
 *   key. Every other rewrite (action markers, dismissal counts, cancellation)
 *   stays in the current cycle.
 * - `sync` (syncQueueForUser): never starts a new cycle on an existing job.
 *   New jobs start a cycle at generation 1.
 *
 * Every new cycle gets a fresh random cycle id, so a queue document that is
 * deleted and recreated under the same id never shares a cycle identity with
 * its earlier life: orphaned ledger records stay under the old id. A legacy
 * job stays legacy until an upsert starts a new cycle.
 */
export function nextDispatchCycle(
  existing: CycleJobState | undefined,
  incoming: Pick<CycleJobState, 'status' | 'triggerAtIso'>,
  mode: 'upsert' | 'sync',
  makeCycleId: () => string = newDispatchCycleId
): DispatchCycleDecision {
  if (!existing) {
    return {
      dispatchGeneration: INITIAL_DISPATCH_GENERATION,
      dispatchCycleId: makeCycleId(),
      startsNewCycle: true,
    };
  }
  const current: DispatchCycleDecision = {
    dispatchGeneration: readDispatchGeneration(existing.dispatchGeneration),
    dispatchCycleId: readDispatchCycleId(existing.dispatchCycleId),
    startsNewCycle: false,
  };
  if (mode === 'sync') return current;
  const startsNewCycle =
    isDispatchableStatus(incoming.status) &&
    (!isDispatchableStatus(existing.status) || existing.triggerAtIso !== incoming.triggerAtIso);
  if (!startsNewCycle) return current;
  return {
    dispatchGeneration: (current.dispatchGeneration ?? 0) + 1,
    dispatchCycleId: makeCycleId(),
    startsNewCycle: true,
  };
}

/**
 * True when `stored` is still the same dispatch cycle of the same logical job
 * as `job` (a worker's claimed copy). Legacy jobs compare equal only to legacy
 * copies. Used to fence every dispatch-side job mutation (claim, renew,
 * terminal update), so a worker from an earlier cycle can never touch a later one.
 */
export function isSameDispatchCycle(
  stored: Record<string, unknown> | undefined,
  job: {
    idempotencyKey: unknown;
    scheduleRevision: unknown;
    dispatchGeneration?: unknown;
    dispatchCycleId?: unknown;
  }
): boolean {
  if (!stored) return false;
  return (
    typeof stored.idempotencyKey === 'string' &&
    stored.idempotencyKey === job.idempotencyKey &&
    Number(stored.scheduleRevision) === Number(job.scheduleRevision) &&
    readDispatchGeneration(stored.dispatchGeneration) === readDispatchGeneration(job.dispatchGeneration) &&
    readDispatchCycleId(stored.dispatchCycleId) === readDispatchCycleId(job.dispatchCycleId) &&
    // A generation without a valid cycle id (or vice versa) is inconsistent.
    (readDispatchGeneration(stored.dispatchGeneration) === undefined) ===
      (readDispatchCycleId(stored.dispatchCycleId) === undefined)
  );
}

/**
 * Logical delivery identity of one dispatch cycle. Retries in the same cycle
 * share it; any new cycle, revision, idempotency key or recreated document gets
 * a different one.
 */
export function buildDeliveryKey(
  job: Pick<
    DeliveryLedgerJobIdentity,
    'idempotencyKey' | 'scheduleRevision' | 'dispatchGeneration' | 'dispatchCycleId'
  >
): string {
  return `${job.idempotencyKey}#r${job.scheduleRevision}#g${job.dispatchGeneration}#c${job.dispatchCycleId}`;
}

/**
 * Field the ledger claim (claimBackgroundJob) writes next to the dispatch
 * lease: the id of the cycle it claimed for per-device dispatch. Every ledger
 * operation requires it to name the job's current cycle. A stamped generation
 * or cycle id alone is never proof of ledger dispatch, and a cycle that some
 * other dispatcher claimed first (an older build that keeps no per-device
 * record) is never taken over.
 */
export const LEDGER_DISPATCH_FIELD = 'ledgerDispatchCycleId';

const DISPATCH_LEASE_FIELD_NAMES = [
  'dispatchLeaseOwner',
  'dispatchLeaseToken',
  'dispatchLeaseExpiresAtIso',
] as const;

/** True when the stored job's current cycle was claimed by the ledger dispatcher. */
export function isLedgerClaimedCycle(storedJob: Record<string, unknown>): boolean {
  const marker = storedJob[LEDGER_DISPATCH_FIELD];
  return isValidDispatchCycleId(marker) && marker === storedJob.dispatchCycleId;
}

/**
 * Whether the ledger claim may stamp (or re-claim) the stored job's current
 * cycle. It needs a valid cycle identity, and the cycle must never have been
 * claimed by a dispatcher that keeps no per-device record: lease fields without
 * a matching ledger marker mean such a claim, which may already have sent. A
 * malformed marker fails closed. A cycle the ledger already claimed stays
 * eligible, so a later worker can recover it once the earlier lease expires.
 */
export function isLedgerEligibleCycle(storedJob: Record<string, unknown>): boolean {
  if (readDispatchGeneration(storedJob.dispatchGeneration) === undefined) return false;
  const cycleId = readDispatchCycleId(storedJob.dispatchCycleId);
  if (!cycleId) return false;
  const marker = storedJob[LEDGER_DISPATCH_FIELD];
  if (marker !== undefined && !isValidDispatchCycleId(marker)) return false;
  if (marker === cycleId) return true;
  return DISPATCH_LEASE_FIELD_NAMES.every((field) => storedJob[field] === undefined);
}

/** The ledger identity of a queue job (0 / '' for a legacy job without a cycle). */
export function ledgerIdentityOf(job: {
  ownerId: string;
  id: string;
  idempotencyKey: string;
  scheduleRevision: number;
  dispatchGeneration?: unknown;
  dispatchCycleId?: unknown;
  dispatchLeaseToken?: string;
}): DeliveryLedgerJobIdentity {
  return {
    ownerId: job.ownerId,
    id: job.id,
    idempotencyKey: job.idempotencyKey,
    scheduleRevision: job.scheduleRevision,
    dispatchGeneration: readDispatchGeneration(job.dispatchGeneration) ?? 0,
    dispatchCycleId: readDispatchCycleId(job.dispatchCycleId) ?? '',
    dispatchLeaseToken: job.dispatchLeaseToken,
  };
}

/** The job identity has a usable cycle: generation >= 1 and a valid cycle id. */
export function hasValidDispatchCycle(
  job: Pick<DeliveryLedgerJobIdentity, 'dispatchGeneration' | 'dispatchCycleId'>
): boolean {
  return (
    Number.isInteger(job.dispatchGeneration) &&
    job.dispatchGeneration >= INITIAL_DISPATCH_GENERATION &&
    isValidDispatchCycleId(job.dispatchCycleId)
  );
}

const DELIVERY_KEY_PATTERN =
  /^.+#r\d+#g[1-9]\d*#c[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isValidDeliveryKey(value: unknown): value is string {
  return typeof value === 'string' && DELIVERY_KEY_PATTERN.test(value);
}

function isValidIso(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

/**
 * Shared fence check for every backend: the stored queue record must still be
 * the same logical job, still dispatchable, and leased to `leaseToken` past `nowIso`.
 */
export function isDeliveryLeaseValid(
  storedJob: Record<string, unknown> | undefined,
  job: Pick<
    DeliveryLedgerJobIdentity,
    'idempotencyKey' | 'scheduleRevision' | 'dispatchGeneration' | 'dispatchCycleId'
  >,
  leaseToken: string,
  nowIso: string
): boolean {
  if (!storedJob || !leaseToken || !isValidIso(nowIso)) return false;
  // Ledger operations need a real cycle: legacy or inconsistent identities fail closed.
  if (!hasValidDispatchCycle(job)) return false;
  // Only a cycle the ledger claim stamped: a cycle claimed by any other
  // dispatcher may already have been sent, whatever its attempt count says.
  if (!isLedgerClaimedCycle(storedJob)) return false;
  const expiry = Date.parse(String(storedJob.dispatchLeaseExpiresAtIso ?? ''));
  return (
    storedJob.dispatchLeaseToken === leaseToken &&
    Number.isFinite(expiry) &&
    expiry > Date.parse(nowIso) &&
    isDispatchableStatus(storedJob.status) &&
    isSameDispatchCycle(storedJob, job)
  );
}

/** A ledger record id must be a single, non-empty, untrimmed document id. */
export function isValidSubscriptionId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 128 &&
    id.trim() === id &&
    !id.includes('/') &&
    id !== '.' &&
    id !== '..'
  );
}

/** The ids unchanged if all are valid and distinct, otherwise null. */
export function validateSubscriptionIds(ids: unknown[]): string[] | null {
  if (!ids.every(isValidSubscriptionId)) return null;
  return new Set(ids).size === ids.length ? (ids as string[]) : null;
}

/**
 * Validate one stored ledger record. Returns a clean copy, or null if any
 * required field for its state is missing or malformed.
 */
export function parseDeliveryAttempt(value: unknown): NotificationDeliveryAttempt | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const isString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
  const isIso = (v: unknown): v is string => isString(v) && isValidIso(v);
  if (!isValidSubscriptionId(r.subscriptionId) || !isValidDeliveryKey(r.deliveryKey)) return null;
  if (typeof r.attemptNumber !== 'number' || !Number.isInteger(r.attemptNumber) || r.attemptNumber < 0) {
    return null;
  }
  const record: NotificationDeliveryAttempt = {
    subscriptionId: r.subscriptionId,
    deliveryKey: r.deliveryKey,
    state: r.state as DeliveryAttemptState,
    attemptNumber: r.attemptNumber,
  };
  switch (r.state) {
    case 'pending':
      // A pending record has never been attempted in its cycle.
      return r.attemptNumber === 0 ? record : null;
    case 'in_flight':
      if (!isString(r.attemptToken) || !isString(r.leaseToken) || !isIso(r.claimedAtIso)) return null;
      if (r.attemptNumber < 1) return null;
      return { ...record, attemptToken: r.attemptToken, leaseToken: r.leaseToken, claimedAtIso: r.claimedAtIso };
    case 'delivered':
      if (r.attemptNumber < 1 || !isIso(r.completedAtIso)) return null;
      return { ...record, completedAtIso: r.completedAtIso };
    case 'unknown':
      if (r.attemptNumber < 1 || !isIso(r.completedAtIso) || !isString(r.errorCode)) return null;
      return { ...record, completedAtIso: r.completedAtIso, errorCode: r.errorCode.slice(0, 80) };
    case 'rejected': {
      if (r.attemptNumber < 1 || !isIso(r.completedAtIso) || !isString(r.errorCode)) return null;
      if (typeof r.retryable !== 'boolean') return null;
      if (r.httpStatus !== undefined && (typeof r.httpStatus !== 'number' || !Number.isInteger(r.httpStatus))) {
        return null;
      }
      return compact({
        ...record,
        completedAtIso: r.completedAtIso,
        errorCode: r.errorCode.slice(0, 80),
        retryable: r.retryable,
        httpStatus: r.httpStatus as number | undefined,
      });
    }
    default:
      return null;
  }
}

/** Drop undefined fields: Firestore Admin rejects them unless configured otherwise. */
function compact(record: NotificationDeliveryAttempt): NotificationDeliveryAttempt {
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined)
  ) as unknown as NotificationDeliveryAttempt;
}

/**
 * Creates the initial endpoint state before the first network request.
 * Persist this record before dispatch begins.
 */
export function createPendingDeliveryAttempt(
  subscriptionId: string,
  deliveryKey?: string
): NotificationDeliveryAttempt {
  if (!subscriptionId.trim()) throw new Error('subscriptionId is required.');
  return compact({ subscriptionId, deliveryKey, state: 'pending', attemptNumber: 0 });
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

  return compact({
    subscriptionId: current.subscriptionId,
    deliveryKey: current.deliveryKey,
    state: 'in_flight',
    attemptNumber: current.attemptNumber + 1,
    attemptToken: claim.attemptToken,
    leaseToken: claim.leaseToken,
    claimedAtIso: claim.nowIso,
  });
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

  const base = {
    subscriptionId: current.subscriptionId,
    deliveryKey: current.deliveryKey,
    attemptNumber: current.attemptNumber,
    completedAtIso: nowIso,
  };

  if (outcome.kind === 'delivered') {
    return compact({ ...base, state: 'delivered' });
  }

  if (outcome.kind === 'unknown') {
    return compact({ ...base, state: 'unknown', errorCode: outcome.errorCode.slice(0, 80) });
  }

  return compact({
    ...base,
    state: 'rejected',
    httpStatus: outcome.httpStatus,
    errorCode: outcome.errorCode.slice(0, 80),
    retryable: outcome.retryable,
  });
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

/**
 * Precedence: any delivery wins; then an attempt still in flight (the cycle is
 * not finished); then devices that may still be tried (pending or retryably
 * rejected), even when another device's outcome is unknown; then unknown
 * outcomes, which need review and are never retried; otherwise failed.
 */
export function summarizeDeliveryLedger(
  attempts: NotificationDeliveryAttempt[]
): DeliveryLedgerSummary {
  if (attempts.length === 0) return 'failed';
  if (attempts.some((attempt) => attempt.state === 'delivered')) return 'delivered';
  if (attempts.some((attempt) => attempt.state === 'in_flight')) return 'pending';
  if (attempts.some(isAttemptRetryable)) return 'retryable';
  if (attempts.some((attempt) => attempt.state === 'unknown')) return 'needs_review';
  return 'failed';
}

/** Pending, or rejected with a retryable classification. */
export function isAttemptRetryable(attempt: NotificationDeliveryAttempt): boolean {
  return attempt.state === 'pending' || (attempt.state === 'rejected' && attempt.retryable === true);
}

export interface ClassifiedSendOutcome {
  outcome: DeliveryAttemptOutcome;
  /** The push service says this subscription no longer exists (404/410). */
  subscriptionGone: boolean;
}

/**
 * Map a push-service HTTP status to a ledger outcome.
 * - 2xx: delivered.
 * - 404/410: the subscription is gone; permanent.
 * - 429: rate limited; retryable.
 * - other 4xx: the request was refused; permanent for this attempt.
 * - 500/503 and other 5xx: the service failed the request; retryable.
 * - 502/504: a gateway may have forwarded the request before failing; unknown.
 * - anything else: unknown.
 */
export function classifyPushHttpStatus(statusCode: number): ClassifiedSendOutcome {
  if (!Number.isInteger(statusCode)) {
    return { outcome: { kind: 'unknown', errorCode: 'http_status_invalid' }, subscriptionGone: false };
  }
  if (statusCode >= 200 && statusCode < 300) {
    return { outcome: { kind: 'delivered' }, subscriptionGone: false };
  }
  const errorCode = `http_${statusCode}`;
  if (statusCode === 404 || statusCode === 410) {
    return {
      outcome: { kind: 'rejected', httpStatus: statusCode, errorCode, retryable: false },
      subscriptionGone: true,
    };
  }
  if (statusCode === 429) {
    return {
      outcome: { kind: 'rejected', httpStatus: statusCode, errorCode, retryable: true },
      subscriptionGone: false,
    };
  }
  if (statusCode >= 400 && statusCode < 500) {
    return {
      outcome: { kind: 'rejected', httpStatus: statusCode, errorCode, retryable: false },
      subscriptionGone: false,
    };
  }
  if (statusCode === 502 || statusCode === 504) {
    return { outcome: { kind: 'unknown', errorCode }, subscriptionGone: false };
  }
  if (statusCode >= 500 && statusCode < 600) {
    return {
      outcome: { kind: 'rejected', httpStatus: statusCode, errorCode, retryable: true },
      subscriptionGone: false,
    };
  }
  return { outcome: { kind: 'unknown', errorCode }, subscriptionGone: false };
}

const SAFE_ERROR_CODE = /^[a-z0-9_]{1,80}$/;

/**
 * Turn a sender result into a ledger outcome. An explicit `outcome` from the
 * sender wins; otherwise `ok` and `statusCode` decide; a failure with neither
 * is unknown, because nothing proves the push service did not accept it.
 */
export function classifySendResult(result: {
  ok: boolean;
  statusCode?: number;
  outcome?: 'delivered' | 'rejected' | 'unknown';
  retryable?: boolean;
  errorCode?: string;
}): ClassifiedSendOutcome {
  const errorCode =
    typeof result.errorCode === 'string' && SAFE_ERROR_CODE.test(result.errorCode)
      ? result.errorCode
      : undefined;
  const status = typeof result.statusCode === 'number' ? result.statusCode : undefined;

  if (result.outcome === 'delivered' || (result.outcome === undefined && result.ok === true)) {
    // A sender claiming delivery with a non-2xx status is contradictory.
    if (status !== undefined && (status < 200 || status >= 300)) {
      return { outcome: { kind: 'unknown', errorCode: 'contradictory_result' }, subscriptionGone: false };
    }
    return { outcome: { kind: 'delivered' }, subscriptionGone: false };
  }
  if (result.outcome === 'unknown') {
    return { outcome: { kind: 'unknown', errorCode: errorCode ?? 'outcome_unknown' }, subscriptionGone: false };
  }
  if (result.outcome === 'rejected') {
    if (status !== undefined) {
      const byStatus = classifyPushHttpStatus(status);
      // A status the table calls delivered or unknown overrides the label.
      if (byStatus.outcome.kind !== 'rejected') {
        return byStatus.outcome.kind === 'delivered'
          ? { outcome: { kind: 'unknown', errorCode: 'contradictory_result' }, subscriptionGone: false }
          : byStatus;
      }
      return {
        outcome: {
          ...byStatus.outcome,
          errorCode: errorCode ?? byStatus.outcome.errorCode,
          retryable: byStatus.subscriptionGone ? false : result.retryable === true,
        },
        subscriptionGone: byStatus.subscriptionGone,
      };
    }
    return {
      outcome: { kind: 'rejected', errorCode: errorCode ?? 'rejected', retryable: result.retryable === true },
      subscriptionGone: false,
    };
  }
  if (status !== undefined) return classifyPushHttpStatus(status);
  return { outcome: { kind: 'unknown', errorCode: errorCode ?? 'outcome_unknown' }, subscriptionGone: false };
}

/** Automatic attempts per delivery cycle, counting the first. */
export const MAX_DELIVERY_ATTEMPTS = 3;

export type LedgerJobDecision =
  | { kind: 'sent' }
  | { kind: 'retry'; retryableDevices: number }
  | { kind: 'failed'; reason: 'no_devices' | 'all_rejected' | 'retries_exhausted' | 'outcome_unknown' }
  | { kind: 'unresolved' };

/**
 * The job status a finished dispatch run should record, from the current
 * cycle's records and the job's attempt count before this run.
 */
export function decideLedgerJobUpdate(
  attempts: NotificationDeliveryAttempt[],
  attemptsBeforeRun: number
): LedgerJobDecision {
  const summary = summarizeDeliveryLedger(attempts);
  if (summary === 'delivered') return { kind: 'sent' };
  if (summary === 'pending') return { kind: 'unresolved' };
  if (summary === 'retryable') {
    if (attemptsBeforeRun + 1 < MAX_DELIVERY_ATTEMPTS) {
      return { kind: 'retry', retryableDevices: attempts.filter(isAttemptRetryable).length };
    }
    return attempts.some((attempt) => attempt.state === 'unknown')
      ? { kind: 'failed', reason: 'outcome_unknown' }
      : { kind: 'failed', reason: 'retries_exhausted' };
  }
  if (summary === 'needs_review') return { kind: 'failed', reason: 'outcome_unknown' };
  return { kind: 'failed', reason: attempts.length === 0 ? 'no_devices' : 'all_rejected' };
}
