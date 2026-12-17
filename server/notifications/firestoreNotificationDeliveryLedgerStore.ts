import type { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  buildDeliveryKey,
  claimDeliveryAttempt,
  createPendingDeliveryAttempt,
  expireDeliveryAttempt,
  hasValidDispatchCycle,
  isDeliveryLeaseValid,
  isValidSubscriptionId,
  parseDeliveryAttempt,
  resolveDeliveryAttempt,
  validateSubscriptionIds,
  type DeliveryAttemptClaim,
  type DeliveryAttemptOutcome,
  type DeliveryLedgerJobIdentity,
  type NotificationDeliveryAttempt,
  type NotificationDeliveryLedgerPort,
} from './notificationDeliveryLedger.ts';

/**
 * Firestore Admin transaction adapter for per-device delivery state.
 *
 * Records live per delivery cycle:
 * `users/{ownerId}/notificationQueue/{jobId}/deliveryCycles/{dispatchCycleId}/attempts/{subscriptionId}`
 * where dispatchCycleId is a random id the queue store assigns to every new
 * cycle. A new cycle, or a queue document that was deleted and recreated
 * (Firestore keeps the old subcollections), never shares a path or delivery key
 * with older records, so they are never overwritten or read as current.
 *
 * It deliberately has no REST implementation: REST callers must fail closed
 * rather than silently falling back to a process-local, non-atomic mirror.
 * All reads happen before any write inside each transaction, and no network
 * I/O other than Firestore runs inside a transaction. Malformed records make
 * the operation fail closed.
 */
export class FirestoreNotificationDeliveryLedgerStore implements NotificationDeliveryLedgerPort {
  private readonly db: Firestore;

  constructor(db: Firestore) {
    this.db = db;
  }

  private jobPath(job: DeliveryLedgerJobIdentity) {
    return `users/${job.ownerId}/notificationQueue/${job.id}`;
  }

  private cyclePath(job: DeliveryLedgerJobIdentity) {
    // Callers check hasValidDispatchCycle first, so the id is a plain UUID.
    return `${this.jobPath(job)}/deliveryCycles/${job.dispatchCycleId}/attempts`;
  }

  private attemptRef(job: DeliveryLedgerJobIdentity, subscriptionId: string) {
    return this.db.doc(`${this.cyclePath(job)}/${subscriptionId}`);
  }

  private async readJob(transaction: Transaction, job: DeliveryLedgerJobIdentity) {
    const snapshot = await transaction.get(this.db.doc(this.jobPath(job)));
    return snapshot.exists ? (snapshot.data() as Record<string, unknown>) : undefined;
  }

  /** Current-cycle records, or null if any of them is malformed or foreign. */
  private async readCycle(
    transaction: Transaction,
    job: DeliveryLedgerJobIdentity
  ): Promise<NotificationDeliveryAttempt[] | null> {
    const deliveryKey = buildDeliveryKey(job);
    const snapshot = await transaction.get(this.db.collection(this.cyclePath(job)));
    const records: NotificationDeliveryAttempt[] = [];
    for (const doc of snapshot.docs) {
      const record = parseDeliveryAttempt(doc.data());
      if (!record || record.subscriptionId !== doc.id || record.deliveryKey !== deliveryKey) return null;
      records.push(record);
    }
    return records;
  }

  async initializePendingAttempts(
    job: DeliveryLedgerJobIdentity,
    subscriptionIds: string[],
    nowIso: string
  ): Promise<boolean> {
    const leaseToken = job.dispatchLeaseToken;
    // Legacy, missing, malformed or inconsistent cycle identities fail closed.
    if (!leaseToken || !hasValidDispatchCycle(job)) return false;
    const ids = validateSubscriptionIds(subscriptionIds);
    if (!ids || ids.length === 0) return false;
    const deliveryKey = buildDeliveryKey(job);

    return this.db.runTransaction(async (transaction) => {
      const currentJob = await this.readJob(transaction, job);
      if (
        !isDeliveryLeaseValid(currentJob, job, leaseToken, nowIso) ||
        Number(currentJob!.attempts ?? 0) !== 0
      ) return false;
      const existing = await this.readCycle(transaction, job);
      if (!existing || existing.length > 0) return false;

      for (const id of ids) {
        transaction.set(this.attemptRef(job, id), createPendingDeliveryAttempt(id, deliveryKey));
      }
      return true;
    });
  }

  async addPendingAttempts(
    job: DeliveryLedgerJobIdentity,
    subscriptionIds: string[],
    nowIso: string
  ): Promise<string[] | null> {
    const leaseToken = job.dispatchLeaseToken;
    if (!leaseToken || !hasValidDispatchCycle(job)) return null;
    const ids = validateSubscriptionIds(subscriptionIds);
    if (!ids) return null;
    const deliveryKey = buildDeliveryKey(job);

    return this.db.runTransaction(async (transaction) => {
      const currentJob = await this.readJob(transaction, job);
      if (!isDeliveryLeaseValid(currentJob, job, leaseToken, nowIso)) return null;
      const existing = await this.readCycle(transaction, job);
      // Only extend a cycle whose ledger was already initialized.
      if (!existing || existing.length === 0) return null;

      const known = new Set(existing.map((attempt) => attempt.subscriptionId));
      const added = ids.filter((id) => !known.has(id));
      for (const id of added) {
        transaction.set(this.attemptRef(job, id), createPendingDeliveryAttempt(id, deliveryKey));
      }
      return added;
    });
  }

  async listAttempts(
    job: DeliveryLedgerJobIdentity,
    nowIso: string
  ): Promise<NotificationDeliveryAttempt[] | null> {
    const leaseToken = job.dispatchLeaseToken;
    if (!leaseToken || !hasValidDispatchCycle(job)) return null;
    return this.db.runTransaction(async (transaction) => {
      const currentJob = await this.readJob(transaction, job);
      if (!isDeliveryLeaseValid(currentJob, job, leaseToken, nowIso)) return null;
      return this.readCycle(transaction, job);
    });
  }

  /**
   * Read the job and one attempt under `leaseToken`, apply `transition`, and
   * write the result only if every fence check passes.
   */
  private transitionAttempt(
    job: DeliveryLedgerJobIdentity,
    subscriptionId: string,
    leaseToken: string,
    nowIso: string,
    transition: (current: NotificationDeliveryAttempt) => NotificationDeliveryAttempt | null
  ): Promise<NotificationDeliveryAttempt | null> {
    if (!leaseToken || !hasValidDispatchCycle(job) || !isValidSubscriptionId(subscriptionId)) {
      return Promise.resolve(null);
    }
    const deliveryKey = buildDeliveryKey(job);
    const attemptRef = this.attemptRef(job, subscriptionId);
    return this.db.runTransaction(async (transaction) => {
      const currentJob = await this.readJob(transaction, job);
      const attemptSnapshot = await transaction.get(attemptRef);
      if (!attemptSnapshot.exists) return null;
      if (!isDeliveryLeaseValid(currentJob, job, leaseToken, nowIso)) return null;
      const current = parseDeliveryAttempt(attemptSnapshot.data());
      if (!current || current.subscriptionId !== subscriptionId || current.deliveryKey !== deliveryKey) {
        return null;
      }
      const next = transition(current);
      if (!next) return null;
      transaction.set(attemptRef, next);
      return next;
    });
  }

  async claimAttempt(
    job: DeliveryLedgerJobIdentity,
    subscriptionId: string,
    claim: DeliveryAttemptClaim
  ): Promise<NotificationDeliveryAttempt | null> {
    if (!job.dispatchLeaseToken || claim.leaseToken !== job.dispatchLeaseToken) return null;
    return this.transitionAttempt(job, subscriptionId, claim.leaseToken, claim.nowIso, (current) =>
      claimDeliveryAttempt(current, claim)
    );
  }

  async resolveAttempt(
    job: DeliveryLedgerJobIdentity,
    subscriptionId: string,
    claim: Pick<DeliveryAttemptClaim, 'attemptToken' | 'leaseToken'>,
    outcome: DeliveryAttemptOutcome,
    nowIso: string
  ): Promise<NotificationDeliveryAttempt | null> {
    return this.transitionAttempt(job, subscriptionId, claim.leaseToken, nowIso, (current) =>
      resolveDeliveryAttempt(current, claim, outcome, nowIso)
    );
  }

  async expireAttempt(
    job: DeliveryLedgerJobIdentity,
    subscriptionId: string,
    attemptClaim: Pick<DeliveryAttemptClaim, 'attemptToken' | 'leaseToken'>,
    activeLeaseToken: string,
    nowIso: string
  ): Promise<NotificationDeliveryAttempt | null> {
    // Only an attempt left by a different lease is ambiguous; the active
    // worker's own attempt is resolved with its real outcome instead.
    if (
      !attemptClaim.leaseToken ||
      attemptClaim.leaseToken === activeLeaseToken ||
      job.dispatchLeaseToken !== activeLeaseToken
    ) {
      return null;
    }
    return this.transitionAttempt(job, subscriptionId, activeLeaseToken, nowIso, (current) =>
      expireDeliveryAttempt(current, attemptClaim, nowIso)
    );
  }
}
