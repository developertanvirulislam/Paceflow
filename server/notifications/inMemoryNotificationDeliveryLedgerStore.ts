import {
  buildDeliveryKey,
  claimDeliveryAttempt,
  createPendingDeliveryAttempt,
  expireDeliveryAttempt,
  hasValidDispatchCycle,
  isDeliveryLeaseValid,
  isValidDeliveryKey,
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
 * Serializable ledger state:
 * `${ownerId}/${jobId}` -> deliveryKey -> subscriptionId -> record.
 * Each delivery cycle keeps its own bucket, so older cycles are never
 * overwritten or reinterpreted.
 */
export type InMemoryDeliveryLedgerSnapshot = Record<
  string,
  Record<string, Record<string, NotificationDeliveryAttempt>>
>;

export interface InMemoryDeliveryLedgerBackend {
  /** The current stored queue record, including its dispatch lease fields. */
  getJob(ownerId: string, jobId: string): Record<string, unknown> | undefined;
  /**
   * Durably persist the full ledger state. A change becomes visible, and is
   * reported to its caller, only after this resolves. If it throws or
   * rejects, the change is discarded. Calls never overlap.
   */
  persist?(snapshot: InMemoryDeliveryLedgerSnapshot): void | Promise<void>;
}

type CycleRecords = Map<string, NotificationDeliveryAttempt>;
type JobState = Map<string, CycleRecords>;

const JOB_KEY_PATTERN = /^[^/]+\/[^/]+$/;

function cloneJobState(state: JobState | undefined): JobState {
  const out: JobState = new Map();
  for (const [deliveryKey, records] of state ?? []) {
    out.set(deliveryKey, new Map([...records].map(([id, r]) => [id, { ...r }])));
  }
  return out;
}

/**
 * Restore and validate a persisted snapshot. Throws on anything malformed
 * rather than starting with silently corrected or partial state.
 */
function parseSnapshot(snapshot: unknown): Map<string, JobState> {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new Error('Delivery ledger snapshot must be an object.');
  }
  const jobs = new Map<string, JobState>();
  for (const [jobKey, cycles] of Object.entries(snapshot)) {
    if (!JOB_KEY_PATTERN.test(jobKey)) {
      throw new Error(`Delivery ledger snapshot has an invalid job key "${jobKey}".`);
    }
    if (!cycles || typeof cycles !== 'object' || Array.isArray(cycles)) {
      throw new Error(`Delivery ledger snapshot job "${jobKey}" is malformed.`);
    }
    const state: JobState = new Map();
    for (const [deliveryKey, records] of Object.entries(cycles)) {
      if (!isValidDeliveryKey(deliveryKey)) {
        throw new Error(`Delivery ledger snapshot job "${jobKey}" has an invalid delivery key.`);
      }
      if (!records || typeof records !== 'object' || Array.isArray(records)) {
        throw new Error(`Delivery ledger snapshot cycle "${deliveryKey}" is malformed.`);
      }
      const cycle: CycleRecords = new Map();
      for (const [subscriptionId, value] of Object.entries(records)) {
        const record = parseDeliveryAttempt(value);
        if (!record) {
          throw new Error(`Delivery ledger record "${subscriptionId}" in "${jobKey}" is malformed.`);
        }
        if (record.subscriptionId !== subscriptionId) {
          throw new Error(`Delivery ledger record key "${subscriptionId}" does not match its subscriptionId.`);
        }
        if (record.deliveryKey !== deliveryKey) {
          throw new Error(`Delivery ledger record "${subscriptionId}" is stored under the wrong delivery key.`);
        }
        cycle.set(subscriptionId, record);
      }
      state.set(deliveryKey, cycle);
    }
    jobs.set(jobKey, state);
  }
  return jobs;
}

/**
 * Process-local ledger with the same fence semantics as the Firestore Admin
 * store.
 *
 * Every operation on a job runs under that job's asynchronous lock. A change
 * is computed on a copy, persisted (calls to `persist` are serialized), and
 * only then installed, so concurrent callers can never observe or claim from
 * state that is not yet durable, and a failed persist leaves the previous
 * state exactly as it was. It provides no cross-process guarantee: it must
 * only back the in-memory notification store, never a shared multi-instance
 * deployment.
 */
export class InMemoryNotificationDeliveryLedgerStore implements NotificationDeliveryLedgerPort {
  private jobs: Map<string, JobState>;
  private readonly backend: InMemoryDeliveryLedgerBackend;
  private readonly jobLocks = new Map<string, Promise<void>>();
  private persistTail: Promise<void> = Promise.resolve();

  constructor(backend: InMemoryDeliveryLedgerBackend, initial?: InMemoryDeliveryLedgerSnapshot) {
    this.backend = backend;
    this.jobs = initial ? parseSnapshot(initial) : new Map();
  }

  snapshot(): InMemoryDeliveryLedgerSnapshot {
    return this.buildSnapshot();
  }

  private buildSnapshot(override?: { jobKey: string; state: JobState }): InMemoryDeliveryLedgerSnapshot {
    const out: InMemoryDeliveryLedgerSnapshot = {};
    const entries = new Map(this.jobs);
    if (override) entries.set(override.jobKey, override.state);
    for (const [jobKey, state] of entries) {
      if (state.size === 0) continue;
      out[jobKey] = {};
      for (const [deliveryKey, records] of state) {
        out[jobKey][deliveryKey] = Object.fromEntries(
          [...records].map(([id, record]) => [id, { ...record }])
        );
      }
    }
    return out;
  }

  private jobKey(job: DeliveryLedgerJobIdentity) {
    return `${job.ownerId}/${job.id}`;
  }

  /** Run `fn` exclusively for this job, after every earlier operation on it. */
  private async withJobLock<T>(jobKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.jobLocks.get(jobKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    this.jobLocks.set(jobKey, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.jobLocks.get(jobKey) === tail) this.jobLocks.delete(jobKey);
    }
  }

  /**
   * Persist the committed state with `next` in place of this job's state, then
   * install `next`. Must be called while holding the job's lock.
   */
  private async commit(jobKey: string, next: JobState): Promise<void> {
    const write = async () => {
      await this.backend.persist?.(this.buildSnapshot({ jobKey, state: next }));
    };
    const result = this.persistTail.then(write, write);
    this.persistTail = result.then(() => undefined, () => undefined);
    await result;
    this.jobs.set(jobKey, next);
  }

  private leaseValid(job: DeliveryLedgerJobIdentity, leaseToken: string, nowIso: string) {
    return isDeliveryLeaseValid(this.backend.getJob(job.ownerId, job.id), job, leaseToken, nowIso);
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
    const jobKey = this.jobKey(job);
    const deliveryKey = buildDeliveryKey(job);

    return this.withJobLock(jobKey, async () => {
      if (!this.leaseValid(job, leaseToken, nowIso)) return false;
      if (Number(this.backend.getJob(job.ownerId, job.id)?.attempts ?? 0) !== 0) return false;
      const next = cloneJobState(this.jobs.get(jobKey));
      if ((next.get(deliveryKey)?.size ?? 0) > 0) return false;
      next.set(
        deliveryKey,
        new Map(ids.map((id) => [id, createPendingDeliveryAttempt(id, deliveryKey)]))
      );
      await this.commit(jobKey, next);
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
    const jobKey = this.jobKey(job);
    const deliveryKey = buildDeliveryKey(job);

    return this.withJobLock(jobKey, async () => {
      if (!this.leaseValid(job, leaseToken, nowIso)) return null;
      const next = cloneJobState(this.jobs.get(jobKey));
      const cycle = next.get(deliveryKey);
      if (!cycle || cycle.size === 0) return null;
      const added = ids.filter((id) => !cycle.has(id));
      if (added.length === 0) return [];
      for (const id of added) cycle.set(id, createPendingDeliveryAttempt(id, deliveryKey));
      await this.commit(jobKey, next);
      return added;
    });
  }

  async listAttempts(
    job: DeliveryLedgerJobIdentity,
    nowIso: string
  ): Promise<NotificationDeliveryAttempt[] | null> {
    const leaseToken = job.dispatchLeaseToken;
    if (!leaseToken || !hasValidDispatchCycle(job)) return null;
    const jobKey = this.jobKey(job);
    return this.withJobLock(jobKey, async () => {
      if (!this.leaseValid(job, leaseToken, nowIso)) return null;
      const cycle = this.jobs.get(jobKey)?.get(buildDeliveryKey(job));
      return [...(cycle?.values() ?? [])].map((record) => ({ ...record }));
    });
  }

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
    const jobKey = this.jobKey(job);
    const deliveryKey = buildDeliveryKey(job);
    return this.withJobLock(jobKey, async () => {
      if (!this.leaseValid(job, leaseToken, nowIso)) return null;
      const next = cloneJobState(this.jobs.get(jobKey));
      const cycle = next.get(deliveryKey);
      const current = cycle?.get(subscriptionId);
      if (!cycle || !current || current.deliveryKey !== deliveryKey) return null;
      const updated = transition({ ...current });
      if (!updated) return null;
      cycle.set(subscriptionId, updated);
      await this.commit(jobKey, next);
      return { ...updated };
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
