import type { Firestore } from 'firebase-admin/firestore';
import {
  claimDeliveryAttempt,
  createPendingDeliveryAttempt,
  expireDeliveryAttempt,
  resolveDeliveryAttempt,
  type DeliveryAttemptClaim,
  type DeliveryAttemptOutcome,
  type NotificationDeliveryAttempt,
} from './notificationDeliveryLedger.ts';

export interface DeliveryLedgerJobLease {
  ownerId: string;
  id: string;
  dispatchLeaseToken?: string;
}

function isValidLease(job: Record<string, unknown>, leaseToken: string, nowIso: string): boolean {
  const expiry = Date.parse(String(job.dispatchLeaseExpiresAtIso ?? ''));
  return (
    job.dispatchLeaseToken === leaseToken &&
    Number.isFinite(expiry) &&
    expiry > Date.parse(nowIso) &&
    (job.status === 'scheduled' || job.status === 'snoozed')
  );
}

/**
 * Firestore Admin transaction adapter for per-device delivery state.
 * It deliberately has no REST implementation: REST callers must fail closed
 * rather than silently falling back to a process-local, non-atomic mirror.
 */
export class FirestoreNotificationDeliveryLedgerStore {
  constructor(private readonly db: Firestore) {}

  private jobRef(job: DeliveryLedgerJobLease) {
    return this.db.doc(`users/${job.ownerId}/notificationQueue/${job.id}`);
  }

  private attemptRef(job: DeliveryLedgerJobLease, subscriptionId: string) {
    return this.db.doc(
      `users/${job.ownerId}/notificationQueue/${job.id}/deliveryAttempts/${subscriptionId}`
    );
  }

  /**
   * Initialize a fresh job's endpoint records before any network request.
   * This is intentionally limited to jobs with attempts === 0 and no existing
   * ledger records, so legacy/retry jobs are never assumed safe to replay.
   */
  async initializePendingAttempts(
    job: DeliveryLedgerJobLease,
    subscriptionIds: string[],
    nowIso: string
  ): Promise<boolean> {
    if (!job.dispatchLeaseToken || !Number.isFinite(Date.parse(nowIso))) return false;
    const ids = [...new Set(subscriptionIds)];
    if (ids.length === 0 || ids.some((id) => !id.trim() || id.includes('/'))) return false;

    const jobRef = this.jobRef(job);
    const attemptRefs = ids.map((id) => this.attemptRef(job, id));
    return this.db.runTransaction(async (transaction) => {
      const jobSnapshot = await transaction.get(jobRef);
      if (!jobSnapshot.exists) return false;
      const currentJob = jobSnapshot.data() as Record<string, unknown>;
      if (
        !isValidLease(currentJob, job.dispatchLeaseToken!, nowIso) ||
        Number(currentJob.attempts ?? 0) !== 0
      ) return false;

      const attemptSnapshots = [];
      for (const ref of attemptRefs) attemptSnapshots.push(await transaction.get(ref));
      if (attemptSnapshots.some((snapshot) => snapshot.exists)) return false;

      for (let index = 0; index < ids.length; index += 1) {
        transaction.set(attemptRefs[index], createPendingDeliveryAttempt(ids[index]));
      }
      return true;
    });
  }

  async claimAttempt(
    job: DeliveryLedgerJobLease,
    subscriptionId: string,
    claim: DeliveryAttemptClaim
  ): Promise<NotificationDeliveryAttempt | null> {
    if (!job.dispatchLeaseToken || claim.leaseToken !== job.dispatchLeaseToken) return null;
    const jobRef = this.jobRef(job);
    const attemptRef = this.attemptRef(job, subscriptionId);
    return this.db.runTransaction(async (transaction) => {
      const jobSnapshot = await transaction.get(jobRef);
      const attemptSnapshot = await transaction.get(attemptRef);
      if (!jobSnapshot.exists || !attemptSnapshot.exists) return null;
      const currentJob = jobSnapshot.data() as Record<string, unknown>;
      if (!isValidLease(currentJob, claim.leaseToken, claim.nowIso)) return null;
      const current = attemptSnapshot.data() as NotificationDeliveryAttempt;
      const next = claimDeliveryAttempt(current, claim);
      if (!next) return null;
      transaction.set(attemptRef, next);
      return next;
    });
  }

  async resolveAttempt(
    job: DeliveryLedgerJobLease,
    subscriptionId: string,
    claim: Pick<DeliveryAttemptClaim, 'attemptToken' | 'leaseToken'>,
    outcome: DeliveryAttemptOutcome,
    nowIso: string
  ): Promise<NotificationDeliveryAttempt | null> {
    const jobRef = this.jobRef(job);
    const attemptRef = this.attemptRef(job, subscriptionId);
    return this.db.runTransaction(async (transaction) => {
      const jobSnapshot = await transaction.get(jobRef);
      const attemptSnapshot = await transaction.get(attemptRef);
      if (!jobSnapshot.exists || !attemptSnapshot.exists) return null;
      const currentJob = jobSnapshot.data() as Record<string, unknown>;
      if (!isValidLease(currentJob, claim.leaseToken, nowIso)) return null;
      const current = attemptSnapshot.data() as NotificationDeliveryAttempt;
      const next = resolveDeliveryAttempt(current, claim, outcome, nowIso);
      if (!next) return null;
      transaction.set(attemptRef, next);
      return next;
    });
  }

  async expireAttempt(
    job: DeliveryLedgerJobLease,
    subscriptionId: string,
    attemptClaim: Pick<DeliveryAttemptClaim, 'attemptToken' | 'leaseToken'>,
    activeLeaseToken: string,
    nowIso: string
  ): Promise<NotificationDeliveryAttempt | null> {
    const jobRef = this.jobRef(job);
    const attemptRef = this.attemptRef(job, subscriptionId);
    return this.db.runTransaction(async (transaction) => {
      const jobSnapshot = await transaction.get(jobRef);
      const attemptSnapshot = await transaction.get(attemptRef);
      if (!jobSnapshot.exists || !attemptSnapshot.exists) return null;
      const currentJob = jobSnapshot.data() as Record<string, unknown>;
      if (!isValidLease(currentJob, activeLeaseToken, nowIso)) return null;
      const current = attemptSnapshot.data() as NotificationDeliveryAttempt;
      const next = expireDeliveryAttempt(current, attemptClaim, nowIso);
      if (!next) return null;
      transaction.set(attemptRef, next);
      return next;
    });
  }
}
