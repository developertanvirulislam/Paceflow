import {
  DEFAULT_USER_TIMEZONE,
  type EffectiveClassSession,
  getCurrentHHMMInTimeZone,
  getDayOfWeekFromDateStr,
  getTodayDateInTimeZone,
  hhmmToMinutes,
  isValidDateStr,
  isValidHHMM,
  minutesToHHMM,
  zonedDateTimeToUtcMs,
} from '../../shared/classRoutine.ts';
import {
  type DaySleepSummary,
  expandSleepWindowsForDates,
  isTimeInSleepProtectedWindow,
  type SleepOverride,
  type SleepScheduleDay,
} from '../../shared/sleepSchedule.ts';
import { randomUUID } from 'node:crypto';
import { signNotificationActionToken } from './actionToken.ts';
import {
  classifySendResult,
  decideLedgerJobUpdate,
  hasValidDispatchCycle,
  isValidSubscriptionId,
  ledgerIdentityOf,
  type ClassifiedSendOutcome,
  type LedgerJobDecision,
  type NotificationDeliveryAttempt,
  type NotificationDeliveryLedgerPort,
} from './notificationDeliveryLedger.ts';
import type { WebPushSender } from './vapidConfig.ts';

export type NotificationType =
  | 'task_starting'
  | 'upcoming_reminder'
  | 'session_ending'
  | 'break_reminder'
  | 'missed_task'
  | 'schedule_change'
  | 'rescheduled_reminder'
  | 'deadline_approaching';

export interface NotificationPreferencesRecord {
  ownerId: string;
  enabled: boolean;
  timezone: string;
  leadMinutes: number;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  weekendNotificationsEnabled: boolean;
  retryEnabled?: boolean;
  retryIntervalSeconds?: number;
  maxRetryAttempts?: number;
  enabledTypes: Record<NotificationType, boolean>;
  createdAtIso?: string;
  updatedAtIso?: string;
}

export interface PushSubscriptionRecord {
  id: string;
  ownerId: string;
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  deviceLabel: string;
  userAgent: string;
  active: boolean;
  createdAtIso: string;
  updatedAtIso: string;
}

export interface NotificationQueueRecord {
  id: string;
  ownerId: string;
  taskId: string;
  taskTitle: string;
  type: NotificationType;
  idempotencyKey: string;
  scheduleRevision: number;
  dayDate: string;
  scheduledTime: string;
  triggerAtIso: string;
  title: string;
  body: string;
  status: 'scheduled' | 'sending' | 'sent' | 'failed' | 'cancelled' | 'snoozed';
  attempts: number;
  retryAttempt?: number;
  dismissalCount?: number;
  permanentlyDismissed?: boolean;
  rootNotificationId?: string;
  suppressedReason?: string;
  lastError?: string;
  sentAtIso?: string;
  actionTaken?: 'start' | 'snooze_10' | 'reschedule' | 'dismiss_permanently';
  createdAtIso: string;
  updatedAtIso: string;
  /** Internal fencing token used only by background dispatch workers. */
  dispatchLeaseToken?: string;
  /**
   * Delivery-cycle counter owned by the queue stores (see
   * nextDispatchGeneration). Starts at 1 for new jobs, increases when a rewrite
   * starts a new cycle, and is preserved by retries. Missing means a legacy job
   * created before per-device delivery tracking.
   */
  dispatchGeneration?: number;
  /**
   * Random id of the current delivery cycle, replaced whenever a new cycle
   * starts (including when a document is created or recreated). Ledger records
   * are stored per cycle id, so orphaned records of a deleted document are
   * never read as the new document's history. Missing means a legacy job.
   */
  dispatchCycleId?: string;
  /**
   * Cycle id the ledger claim stamped next to the dispatch lease (see
   * isLedgerEligibleCycle). Only a cycle carrying it is ever sent, and no
   * ledger operation accepts any other.
   */
  ledgerDispatchCycleId?: string;
}

export interface TaskSessionRecord {
  id: string;
  ownerId: string;
  taskId: string;
  taskTitle: string;
  status: 'active' | 'completed' | 'abandoned';
  startedAtIso: string;
  endedAtIso?: string;
  plannedMinutes: number;
  actualMinutes?: number;
}

export interface SchedulableNotificationTask {
  id: string;
  ownerId?: string;
  title: string;
  dayDate: string;
  scheduledTime?: string;
  timeBlock?: string;
  estimatedMinutes: number;
  isDone: boolean;
  status?: 'pending' | 'in_progress' | 'done' | 'cancelled';
  alarmEnabled?: boolean;
  scheduleRevision?: number;
  priority?: string;
  dueDate?: string;
}

export const DEFAULT_ENABLED_NOTIFICATION_TYPES: Record<NotificationType, boolean> = {
  task_starting: true,
  upcoming_reminder: true,
  session_ending: true,
  break_reminder: true,
  missed_task: true,
  schedule_change: true,
  rescheduled_reminder: true,
  deadline_approaching: true,
};

export function createDefaultNotificationPreferences(ownerId: string): NotificationPreferencesRecord {
  return {
    ownerId,
    enabled: true,
    timezone: DEFAULT_USER_TIMEZONE,
    leadMinutes: 15,
    quietHoursEnabled: true,
    quietHoursStart: '23:00',
    quietHoursEnd: '06:30',
    weekendNotificationsEnabled: true,
    retryEnabled: true,
    retryIntervalSeconds: 60,
    maxRetryAttempts: 3,
    enabledTypes: { ...DEFAULT_ENABLED_NOTIFICATION_TYPES },
  };
}

export function isWithinQuietHours(hhmm: string, startHHMM: string, endHHMM: string): boolean {
  if (!isValidHHMM(hhmm) || !isValidHHMM(startHHMM) || !isValidHHMM(endHHMM)) return false;
  const val = hhmmToMinutes(hhmm);
  const start = hhmmToMinutes(startHHMM);
  const end = hhmmToMinutes(endHHMM);
  if (start === end) return false;
  if (start < end) {
    return val >= start && val < end;
  }
  // Overnight quiet hours e.g. 23:00 -> 06:30
  return val >= start || val < end;
}

export function isWeekendDay(dateStr: string): boolean {
  const dow = getDayOfWeekFromDateStr(dateStr);
  return dow === 5 || dow === 6; // Friday / Saturday weekend in Bangladesh (Asia/Dhaka)
}

export function isTimeInsideClassSession(
  dayDate: string,
  hhmm: string,
  classSessions: EffectiveClassSession[]
): boolean {
  if (!isValidDateStr(dayDate) || !isValidHHMM(hhmm) || classSessions.length === 0) return false;
  const tMin = hhmmToMinutes(hhmm);
  for (const s of classSessions) {
    if (s.isCancelled || s.date !== dayDate) continue;
    // Block notifications strictly during the class session (start..end)
    const cStart = hhmmToMinutes(s.classStartTime);
    const cEnd = hhmmToMinutes(s.classEndTime);
    if (tMin >= cStart && tMin < cEnd) {
      return true;
    }
  }
  return false;
}

export function buildNotificationIdempotencyKey(params: {
  ownerId: string;
  taskId: string;
  scheduleRevision: number;
  type: NotificationType;
  dayDate: string;
  triggerHHMM: string;
}): string {
  return `${params.ownerId}::${params.taskId}::rev${params.scheduleRevision}::${params.type}::${params.dayDate}::${params.triggerHHMM}`;
}

function defaultHHMM(timeBlock?: string): string {
  if (timeBlock === 'morning') return '08:30';
  if (timeBlock === 'afternoon') return '14:30';
  if (timeBlock === 'evening') return '20:00';
  return '11:30';
}

export function buildExpectedNotificationQueue(params: {
  ownerId: string;
  tasks: SchedulableNotificationTask[];
  preferences: NotificationPreferencesRecord;
  classSessions: EffectiveClassSession[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  now?: Date;
}): Array<Omit<NotificationQueueRecord, 'id' | 'createdAtIso' | 'updatedAtIso'>> {
  const { ownerId, tasks, preferences, classSessions } = params;
  if (!preferences.enabled) return [];

  const sleepSummaries: Map<string, DaySleepSummary> =
    (params.sleepSchedules && params.sleepSchedules.length > 0) ||
    (params.sleepOverrides && params.sleepOverrides.length > 0)
      ? expandSleepWindowsForDates({
          dates: Array.from(new Set(tasks.map((t) => t.dayDate).filter(isValidDateStr))),
          schedules: params.sleepSchedules,
          overrides: params.sleepOverrides,
        })
      : new Map();

  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const tz = preferences.timezone || DEFAULT_USER_TIMEZONE;
  const leadMinutes = Math.max(5, Math.min(60, Math.round(preferences.leadMinutes || 15)));

  const items: Array<Omit<NotificationQueueRecord, 'id' | 'createdAtIso' | 'updatedAtIso'>> = [];

  for (const task of tasks) {
    if (!task || !task.id) continue;
    if (task.isDone || task.status === 'done' || task.status === 'cancelled') continue;
    if (task.alarmEnabled === false) continue;
    if (!isValidDateStr(task.dayDate)) continue;

    const scheduledTime =
      task.scheduledTime && isValidHHMM(task.scheduledTime)
        ? task.scheduledTime
        : defaultHHMM(task.timeBlock);

    if (!preferences.weekendNotificationsEnabled && isWeekendDay(task.dayDate)) {
      continue;
    }

    const startMin = hhmmToMinutes(scheduledTime);
    const estMins = Math.max(5, Math.min(720, Math.round(task.estimatedMinutes || 30)));
    const revision = Math.max(1, Math.round(task.scheduleRevision || 1));

    const candidates: Array<{
      type: NotificationType;
      offsetMinutes: number;
      title: string;
      body: string;
    }> = [];

    if (preferences.enabledTypes.upcoming_reminder) {
      candidates.push({
        type: 'upcoming_reminder',
        offsetMinutes: -leadMinutes,
        title: `Upcoming in ${leadMinutes}m: ${task.title}`,
        body: `Starts at ${scheduledTime} (${estMins}m). Prepare to begin.`,
      });
    }

    if (preferences.enabledTypes.task_starting) {
      candidates.push({
        type: 'task_starting',
        offsetMinutes: 0,
        title: `Start now: ${task.title}`,
        body: `Scheduled for ${scheduledTime} (${estMins}m block).`,
      });
    }

    if (preferences.enabledTypes.session_ending && estMins >= 25) {
      candidates.push({
        type: 'session_ending',
        offsetMinutes: estMins - 5,
        title: `5m left: ${task.title}`,
        body: `Wrap up or log completion for your ${estMins}m block.`,
      });
    }

    if (preferences.enabledTypes.missed_task) {
      candidates.push({
        type: 'missed_task',
        offsetMinutes: estMins + 15,
        title: `Check-in: ${task.title}`,
        body: `Was this ${scheduledTime} block completed or does it need rescheduling?`,
      });
    }

    for (const c of candidates) {
      const triggerMin = startMin + c.offsetMinutes;
      if (triggerMin < 0 || triggerMin >= 24 * 60) continue;
      const triggerHHMM = minutesToHHMM(triggerMin);

      if (
        preferences.quietHoursEnabled &&
        isWithinQuietHours(triggerHHMM, preferences.quietHoursStart, preferences.quietHoursEnd)
      ) {
        continue;
      }

      if (isTimeInsideClassSession(task.dayDate, triggerHHMM, classSessions)) {
        continue;
      }

      if (
        sleepSummaries.size > 0 &&
        isTimeInSleepProtectedWindow({
          dayDate: task.dayDate,
          startTime: triggerHHMM,
          durationMinutes: 1,
          sleepSummaries,
        }).blocked
      ) {
        continue;
      }

      const triggerUtcMs = zonedDateTimeToUtcMs(task.dayDate, triggerHHMM, tz);
      // Skip events more than 2 minutes in the past (avoid spam burst on old dates)
      if (triggerUtcMs < nowMs - 2 * 60 * 1000) continue;

      items.push({
        ownerId,
        taskId: task.id,
        taskTitle: task.title,
        type: c.type,
        idempotencyKey: buildNotificationIdempotencyKey({
          ownerId,
          taskId: task.id,
          scheduleRevision: revision,
          type: c.type,
          dayDate: task.dayDate,
          triggerHHMM,
        }),
        scheduleRevision: revision,
        dayDate: task.dayDate,
        scheduledTime: triggerHHMM,
        triggerAtIso: new Date(triggerUtcMs).toISOString(),
        title: c.title.slice(0, 120),
        body: c.body.slice(0, 240),
        status: 'scheduled',
        attempts: 0,
      });
    }
  }

  return items;
}

export interface ProcessDueContext {
  jobs: NotificationQueueRecord[];
  subscriptionsByOwner: Map<string, PushSubscriptionRecord[]>;
  preferencesByOwner: Map<string, NotificationPreferencesRecord>;
  tasksByOwnerAndId: Map<string, SchedulableNotificationTask>;
  classSessionsByOwner?: Map<string, EffectiveClassSession[]>;
  sleepSchedulesByOwner?: Map<string, SleepScheduleDay[]>;
  sleepOverridesByOwner?: Map<string, SleepOverride[]>;
  now?: Date;
  sender: WebPushSender;
  onUpdateJob: (
    job: NotificationQueueRecord,
    patch: Partial<NotificationQueueRecord>
  ) => Promise<void>;
  /**
   * Current time for leases and ledger fences. The batch's `now` stays fixed
   * for due and suppression decisions; every lease-sensitive step uses this.
   */
  getClaimTime?: () => Date;
  /**
   * Leases one job (NotificationStore.claimBackgroundJob). Required: nothing
   * is ever dispatched without a lease.
   */
  claimJob: (job: NotificationQueueRecord, claimNow: Date) => Promise<NotificationQueueRecord | null>;
  renewJobLease?: (job: NotificationQueueRecord) => Promise<boolean>;
  leaseRenewIntervalMs?: number;
  /**
   * Per-device delivery ledger fenced by the same leases as claimJob.
   * Required: without it nothing is sent.
   */
  ledger: NotificationDeliveryLedgerPort;
  onDeactivateSubscription: (sub: PushSubscriptionRecord) => Promise<void>;
}

export interface ProcessDueResult {
  checked: number;
  sent: number;
  cancelled: number;
  deferred: number;
  failed: number;
  expiredSubscriptionsRemoved: number;
}

const RETRY_BACKOFF_STEP_MS = 2 * 60 * 1000;

/**
 * A reminder more than this late is not sent. It would arrive out of context,
 * and after an outage or a pause in dispatch every overdue reminder would
 * otherwise arrive at once.
 */
export const STALE_REMINDER_CUTOFF_MS = 30 * 60 * 1000;
export const STALE_REMINDER_REASON = 'Not sent: more than 30 minutes late.';

const LEGACY_JOB_REASON =
  'Not sent: queued before per-device delivery tracking. Reschedule or snooze it to send it again.';
const FOREIGN_CLAIM_REASON =
  'Not sent: an earlier dispatcher that keeps no per-device record claimed this reminder, so it may already have been delivered.';
const MISSING_HISTORY_REASON =
  'Not sent: an earlier attempt left no per-device delivery record, so it may already have been delivered.';

const LEDGER_FAILURE_MESSAGES: Record<
  Extract<LedgerJobDecision, { kind: 'failed' }>['reason'],
  string
> = {
  no_devices: 'No active Web Push device subscriptions registered.',
  all_rejected: 'Every device rejected the push.',
  retries_exhausted: 'All push delivery attempts failed.',
  outcome_unknown:
    'Delivery outcome unknown for at least one device; it is not resent automatically.',
};

/** Distinct error codes of unsuccessful devices, for a short lastError. */
function describeAttemptErrors(records: NotificationDeliveryAttempt[]): string {
  const codes = [
    ...new Set(
      records
        .filter((record) => record.state === 'rejected' || record.state === 'unknown')
        .map((record) => record.errorCode)
        .filter((code): code is string => Boolean(code))
    ),
  ];
  return codes.length > 0 ? ` (${codes.join(', ')})` : '';
}

/**
 * Run a ledger operation; an exception counts as a refusal. A refused or
 * failed ledger step stops the job with no send and no terminal update, so
 * the job is recovered through its lease like any abandoned run.
 */
async function ledgerStep<T>(operation: () => Promise<T>): Promise<T | null> {
  try {
    return await operation();
  } catch (error) {
    console.warn(
      '[Notifications] Delivery ledger operation failed; the job is left for lease recovery:',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

async function sendAndClassify(
  ctx: ProcessDueContext,
  sub: PushSubscriptionRecord,
  job: NotificationQueueRecord,
  actionToken: string
): Promise<ClassifiedSendOutcome> {
  try {
    const sendRes = await ctx.sender(
      { endpoint: sub.endpoint, keys: sub.keys },
      {
        title: job.title,
        body: job.body,
        taskId: job.taskId,
        notificationId: job.id,
        type: job.type,
        scheduledTime: job.scheduledTime,
        url: `/?notificationAction=open&taskId=${encodeURIComponent(job.taskId)}&notificationId=${encodeURIComponent(job.id)}`,
        actionToken,
      }
    );
    return classifySendResult(sendRes);
  } catch {
    // The request may have reached the push service: ambiguous, never resent.
    return { outcome: { kind: 'unknown', errorCode: 'sender_error' }, subscriptionGone: false };
  }
}

/**
 * Deliver one claimed, unsuppressed job through the per-device ledger:
 *
 * 1. Only a cycle the ledger claim stamped is sent. Legacy jobs and cycles
 *    another kind of dispatcher claimed are finalized without sending.
 * 2. A first run records a pending attempt per active device before any
 *    network request. A cycle with attempts but no records is never resent.
 * 3. In-flight attempts left by an expired lease become unknown and are
 *    never resent. Devices registered since are added, unless one delivered.
 * 4. Each device is claimed (persisted in flight) before its request, and
 *    its outcome is recorded under the lease. A subscription is deactivated
 *    only after its permanent rejection is committed.
 * 5. The job's status comes from the ledger (decideLedgerJobUpdate).
 *
 * Any refused ledger step stops the job without a terminal update; the next
 * lease owner recovers it. This bounds automatic sends to one per device
 * when an outcome is ambiguous. It is not exactly-once delivery.
 */
async function dispatchClaimedJob(
  ctx: ProcessDueContext,
  job: NotificationQueueRecord,
  claimNow: Date,
  clock: () => Date,
  result: ProcessDueResult
): Promise<void> {
  const ledger = ctx.ledger;
  const leaseToken = job.dispatchLeaseToken;
  // A claim without a lease token fences nothing: do nothing at all.
  if (!leaseToken) return;
  const identity = ledgerIdentityOf(job);
  const isoNow = () => clock().toISOString();

  if (!hasValidDispatchCycle(identity)) {
    await ctx.onUpdateJob(job, {
      status: 'cancelled',
      suppressedReason: LEGACY_JOB_REASON,
      lastError: LEGACY_JOB_REASON,
    });
    result.cancelled += 1;
    return;
  }
  if (job.ledgerDispatchCycleId !== identity.dispatchCycleId) {
    await ctx.onUpdateJob(job, { status: 'failed', lastError: FOREIGN_CLAIM_REASON });
    result.failed += 1;
    return;
  }

  const activeById = new Map<string, PushSubscriptionRecord>();
  for (const sub of ctx.subscriptionsByOwner.get(job.ownerId) ?? []) {
    if (sub.active && isValidSubscriptionId(sub.id)) activeById.set(sub.id, sub);
  }

  const actionToken = signNotificationActionToken({
    ownerId: job.ownerId,
    notificationId: job.id,
    taskId: job.taskId,
    nowMs: claimNow.getTime(),
  });

  let stopped = false;
  let leaseLost = false;
  let renewalInFlight: Promise<void> | null = null;
  const renewJobLease = ctx.renewJobLease;
  const leaseHeartbeat = renewJobLease
    ? setInterval(() => {
        if (renewalInFlight) return;
        renewalInFlight = renewJobLease(job)
          .then((renewed) => {
            if (!renewed) leaseLost = true;
          })
          .catch(() => {
            leaseLost = true;
          })
          .finally(() => {
            renewalInFlight = null;
          });
      }, Math.max(10, ctx.leaseRenewIntervalMs ?? 30_000))
    : null;

  try {
    let records = await ledgerStep(() => ledger.listAttempts(identity, isoNow()));
    if (!records) return;

    if (records.length === 0) {
      if (job.attempts !== 0) {
        await ctx.onUpdateJob(job, { status: 'failed', lastError: MISSING_HISTORY_REASON });
        result.failed += 1;
        return;
      }
      if (activeById.size === 0) {
        await ctx.onUpdateJob(job, {
          status: 'failed',
          attempts: job.attempts + 1,
          lastError: LEDGER_FAILURE_MESSAGES.no_devices,
        });
        result.failed += 1;
        return;
      }
      const initialized = await ledgerStep(() =>
        ledger.initializePendingAttempts(identity, [...activeById.keys()], isoNow())
      );
      if (!initialized) return;
    } else {
      // An attempt left in flight by an earlier, expired lease may or may
      // not have reached the device: record it as unknown, never resend it.
      for (const record of records) {
        if (record.state !== 'in_flight') continue;
        if (!record.attemptToken || !record.leaseToken || record.leaseToken === leaseToken) {
          stopped = true;
          break;
        }
        const expired = await ledgerStep(() =>
          ledger.expireAttempt(
            identity,
            record.subscriptionId,
            { attemptToken: record.attemptToken!, leaseToken: record.leaseToken! },
            leaseToken,
            isoNow()
          )
        );
        if (!expired) {
          stopped = true;
          break;
        }
      }
      if (stopped) return;
      // Devices registered since this cycle started, while it has not reached
      // any device yet.
      if (!records.some((record) => record.state === 'delivered')) {
        const known = new Set(records.map((record) => record.subscriptionId));
        const newIds = [...activeById.keys()].filter((id) => !known.has(id));
        if (newIds.length > 0) {
          const added = await ledgerStep(() => ledger.addPendingAttempts(identity, newIds, isoNow()));
          if (!added) return;
        }
      }
    }

    records = await ledgerStep(() => ledger.listAttempts(identity, isoNow()));
    if (!records) return;

    // Never-attempted devices are always tried. Retryable rejections are
    // retried only while no device has the reminder (partial delivery is final).
    const anyDelivered = records.some((record) => record.state === 'delivered');
    const targets = records.filter(
      (record) =>
        record.state === 'pending' ||
        (!anyDelivered && record.state === 'rejected' && record.retryable === true)
    );

    for (const record of targets) {
      if (leaseLost) {
        stopped = true;
        break;
      }
      const attemptClaim = { attemptToken: randomUUID(), leaseToken, nowIso: isoNow() };
      // Persisted in flight before any network request.
      const claimed = await ledgerStep(() =>
        ledger.claimAttempt(identity, record.subscriptionId, attemptClaim)
      );
      if (!claimed) {
        stopped = true;
        break;
      }

      const sub = activeById.get(record.subscriptionId);
      const classified: ClassifiedSendOutcome = sub
        ? await sendAndClassify(ctx, sub, job, actionToken)
        : {
            // Deactivated or removed since the cycle started: never sent.
            outcome: { kind: 'rejected', errorCode: 'subscription_inactive', retryable: false },
            subscriptionGone: false,
          };

      // A lease renewal may still be in flight when the sender resolves.
      if (renewalInFlight) await renewalInFlight;
      // Fenced by the lease: a late response after lease loss records nothing.
      const resolved = await ledgerStep(() =>
        ledger.resolveAttempt(identity, record.subscriptionId, attemptClaim, classified.outcome, isoNow())
      );
      if (!resolved) {
        stopped = true;
        break;
      }
      if (sub && classified.subscriptionGone && resolved.state === 'rejected' && !leaseLost) {
        // Only after the permanent rejection is committed under this lease,
        // and never once a heartbeat has reported the lease lost. The store's
        // compare-and-set keeps a re-registration active.
        await ctx.onDeactivateSubscription(sub);
        result.expiredSubscriptionsRemoved += 1;
      }
    }
  } finally {
    if (leaseHeartbeat) clearInterval(leaseHeartbeat);
    if (renewalInFlight) await renewalInFlight;
  }

  // A worker that lost its lease, or whose ledger refused a step, leaves the
  // job to the next lease owner: no more sends and no terminal update.
  if (stopped || leaseLost) return;

  const finalRecords = await ledgerStep(() => ledger.listAttempts(identity, isoNow()));
  if (!finalRecords) return;
  const decision = decideLedgerJobUpdate(finalRecords, job.attempts);

  // Batch time is intentionally stable for due/suppression decisions, but
  // delivery metadata and retries use this job's actual processing time.
  const completedAt = clock();
  if (decision.kind === 'sent') {
    await ctx.onUpdateJob(job, {
      status: 'sent',
      attempts: job.attempts + 1,
      sentAtIso: completedAt.toISOString(),
      lastError: undefined,
    });
    result.sent += 1;
  } else if (decision.kind === 'retry') {
    // Retries stay in the same delivery cycle: only retryable devices are tried.
    await ctx.onUpdateJob(job, {
      status: 'scheduled',
      attempts: job.attempts + 1,
      triggerAtIso: new Date(
        completedAt.getTime() + (job.attempts + 1) * RETRY_BACKOFF_STEP_MS
      ).toISOString(),
      lastError: `Temporary push failure${describeAttemptErrors(finalRecords)}; retrying.`,
    });
    result.deferred += 1;
  } else if (decision.kind === 'failed') {
    await ctx.onUpdateJob(job, {
      status: 'failed',
      attempts: job.attempts + 1,
      lastError: `${LEDGER_FAILURE_MESSAGES[decision.reason]}${describeAttemptErrors(finalRecords)}`,
    });
    result.failed += 1;
  }
  // 'unresolved' (a device still in flight) cannot follow a completed run;
  // if it ever does, lease recovery resolves it.
}

export async function processDueNotificationsBatch(
  ctx: ProcessDueContext
): Promise<ProcessDueResult> {
  const now = ctx.now ?? new Date();
  const nowMs = now.getTime();
  const result: ProcessDueResult = {
    checked: 0,
    sent: 0,
    cancelled: 0,
    deferred: 0,
    failed: 0,
    expiredSubscriptionsRemoved: 0,
  };

  // Fail closed: without a lease claim and a delivery ledger nothing is sent.
  if (typeof ctx.claimJob !== 'function' || !ctx.ledger) return result;
  const clock = () => ctx.getClaimTime?.() ?? now;

  // Claim each job immediately before processing it. Claiming the entire batch
  // up front can let later jobs' leases expire while earlier pushes are being sent.
  for (const candidate of ctx.jobs) {
    if (candidate.status !== 'scheduled' && candidate.status !== 'snoozed') continue;
    const triggerMs = Date.parse(candidate.triggerAtIso);
    if (!Number.isFinite(triggerMs) || triggerMs > nowMs) continue;
    const claimNow = clock();
    const job = await ctx.claimJob(candidate, claimNow);
    if (!job) continue;
    result.checked += 1;

    const lateMs = claimNow.getTime() - Date.parse(job.triggerAtIso);
    if (!Number.isFinite(lateMs) || lateMs > STALE_REMINDER_CUTOFF_MS) {
      await ctx.onUpdateJob(job, {
        status: 'cancelled',
        suppressedReason: STALE_REMINDER_REASON,
        lastError: STALE_REMINDER_REASON,
      });
      result.cancelled += 1;
      continue;
    }

    const prefs =
      ctx.preferencesByOwner.get(job.ownerId) ?? createDefaultNotificationPreferences(job.ownerId);

    if (!prefs.enabled || prefs.enabledTypes[job.type] === false) {
      await ctx.onUpdateJob(job, {
        status: 'cancelled',
        suppressedReason: 'Notification type disabled.',
        lastError: 'Notification type disabled.',
      });
      result.cancelled += 1;
      continue;
    }

    // Fail closed when the linked task is missing. The shared Firestore snapshot is
    // authoritative in multi-instance mode, so absence means the task was deleted
    // or the queue/task data is inconsistent and must not trigger a stale push.
    const taskKey = `${job.ownerId}::${job.taskId}`;
    const task = ctx.tasksByOwnerAndId.get(taskKey);
    if (!task) {
      await ctx.onUpdateJob(job, {
        status: 'cancelled',
        suppressedReason: 'Linked task no longer exists.',
        lastError: 'Linked task no longer exists.',
      });
      result.cancelled += 1;
      continue;
    }
    if (task.isDone || task.status === 'done' || task.status === 'cancelled') {
      await ctx.onUpdateJob(job, {
        status: 'cancelled',
        suppressedReason: 'Task already completed or cancelled.',
        lastError: 'Task already completed or cancelled.',
      });
      result.cancelled += 1;
      continue;
    }
    if (task.alarmEnabled === false) {
      await ctx.onUpdateJob(job, {
        status: 'cancelled',
        suppressedReason: 'Task alerts muted.',
        lastError: 'Task alerts muted.',
      });
      result.cancelled += 1;
      continue;
    }
    const currentRev = Math.max(1, Math.round(task.scheduleRevision || 1));
    if (job.scheduleRevision !== currentRev) {
      await ctx.onUpdateJob(job, {
        status: 'cancelled',
        suppressedReason: `Superseded by schedule revision ${currentRev}.`,
        lastError: `Superseded by schedule revision ${currentRev}.`,
      });
      result.cancelled += 1;
      continue;
    }

    // Suppress if currently inside quiet hours or active class session (unless direct test push)
    const tz = prefs.timezone || DEFAULT_USER_TIMEZONE;
    const localDateNow = getTodayDateInTimeZone(tz, now);
    const localHHMMNow = getCurrentHHMMInTimeZone(tz, now);

    if (!prefs.weekendNotificationsEnabled && isWeekendDay(localDateNow)) {
      await ctx.onUpdateJob(job, {
        status: 'cancelled',
        suppressedReason: 'Weekend alerts disabled.',
        lastError: 'Weekend alerts disabled.',
      });
      result.cancelled += 1;
      continue;
    }

    if (
      prefs.quietHoursEnabled &&
      isWithinQuietHours(localHHMMNow, prefs.quietHoursStart, prefs.quietHoursEnd)
    ) {
      await ctx.onUpdateJob(job, {
        status: 'cancelled',
        suppressedReason: 'Suppressed by quiet hours.',
        lastError: 'Suppressed by quiet hours.',
      });
      result.cancelled += 1;
      continue;
    }

    const ownerClasses = ctx.classSessionsByOwner?.get(job.ownerId) ?? [];
    if (isTimeInsideClassSession(localDateNow, localHHMMNow, ownerClasses)) {
      await ctx.onUpdateJob(job, {
        status: 'cancelled',
        suppressedReason: 'Suppressed during active class session.',
        lastError: 'Suppressed during active class session.',
      });
      result.cancelled += 1;
      continue;
    }

    const ownerSleepSchedules = ctx.sleepSchedulesByOwner?.get(job.ownerId);
    const ownerSleepOverrides = ctx.sleepOverridesByOwner?.get(job.ownerId);
    if (
      (ownerSleepSchedules && ownerSleepSchedules.length > 0) ||
      (ownerSleepOverrides && ownerSleepOverrides.length > 0)
    ) {
      const sleepMap = expandSleepWindowsForDates({
        dates: [localDateNow],
        schedules: ownerSleepSchedules,
        overrides: ownerSleepOverrides,
      });
      const sleepHit = isTimeInSleepProtectedWindow({
        dayDate: localDateNow,
        startTime: localHHMMNow,
        durationMinutes: 1,
        sleepSummaries: sleepMap,
      });
      if (sleepHit.blocked) {
        const reason = `Suppressed during ${sleepHit.matchingInterval?.label || 'sleep window'}.`;
        await ctx.onUpdateJob(job, {
          status: 'cancelled',
          suppressedReason: reason,
          lastError: reason,
        });
        result.cancelled += 1;
        continue;
      }
    }

    await dispatchClaimedJob(ctx, job, claimNow, clock, result);
  }

  return result;
}

export interface DismissalRetryEvaluation {
  allowed: boolean;
  retryAttempt: number;
  retryAtIso?: string;
  triggerDate?: string;
  triggerHHMM?: string;
  suppressedReason?: string;
}

export function evaluateDismissalRetry(params: {
  notification: NotificationQueueRecord;
  task: SchedulableNotificationTask | null;
  preferences: NotificationPreferencesRecord;
  classSessions: EffectiveClassSession[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  now?: Date;
}): DismissalRetryEvaluation {
  const { notification, task, preferences, classSessions } = params;
  const currentRetry = Math.max(0, notification.retryAttempt ?? 0);

  if (notification.permanentlyDismissed || notification.actionTaken) {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: notification.actionTaken
        ? `Already handled with action: ${notification.actionTaken}.`
        : 'Notification dismissed permanently.',
    };
  }

  if (notification.status === 'cancelled' || notification.status === 'snoozed') {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: `Notification is ${notification.status}.`,
    };
  }

  if (!preferences.enabled || preferences.retryEnabled === false) {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: 'Persistent follow-up retries disabled in preferences.',
    };
  }

  if (!task || task.isDone || task.status === 'done' || task.status === 'cancelled') {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: 'Task already completed or cancelled.',
    };
  }

  if (task.status === 'in_progress') {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: 'Task session already started.',
    };
  }

  if (task.alarmEnabled === false) {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: 'Task alerts muted.',
    };
  }

  const currentRev = Math.max(1, Math.round(task.scheduleRevision || 1));
  if (notification.scheduleRevision !== currentRev) {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: `Superseded by schedule revision ${currentRev}.`,
    };
  }

  const maxRetries = Math.max(0, Math.min(5, Math.round(preferences.maxRetryAttempts ?? 3)));
  if (currentRetry >= maxRetries) {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: `Max retry cap (${maxRetries}) reached.`,
    };
  }

  const intervalSeconds = Math.max(
    30,
    Math.min(300, Math.round(preferences.retryIntervalSeconds ?? 60))
  );
  const now = params.now ?? new Date();
  const retryAt = new Date(now.getTime() + intervalSeconds * 1000);
  const tz = preferences.timezone || DEFAULT_USER_TIMEZONE;
  const triggerDate = getTodayDateInTimeZone(tz, retryAt);
  const triggerHHMM = getCurrentHHMMInTimeZone(tz, retryAt);

  if (!preferences.weekendNotificationsEnabled && isWeekendDay(triggerDate)) {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: 'Retry suppressed on weekend.',
    };
  }

  if (
    preferences.quietHoursEnabled &&
    isWithinQuietHours(triggerHHMM, preferences.quietHoursStart, preferences.quietHoursEnd)
  ) {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: 'Retry suppressed during quiet hours.',
    };
  }

  if (isTimeInsideClassSession(triggerDate, triggerHHMM, classSessions)) {
    return {
      allowed: false,
      retryAttempt: currentRetry,
      suppressedReason: 'Retry suppressed during active class session.',
    };
  }

  if (
    (params.sleepSchedules && params.sleepSchedules.length > 0) ||
    (params.sleepOverrides && params.sleepOverrides.length > 0)
  ) {
    const sleepMap = expandSleepWindowsForDates({
      dates: [triggerDate],
      schedules: params.sleepSchedules,
      overrides: params.sleepOverrides,
    });
    const sleepHit = isTimeInSleepProtectedWindow({
      dayDate: triggerDate,
      startTime: triggerHHMM,
      durationMinutes: 1,
      sleepSummaries: sleepMap,
    });
    if (sleepHit.blocked) {
      return {
        allowed: false,
        retryAttempt: currentRetry,
        suppressedReason: `Retry suppressed during ${sleepHit.matchingInterval?.label || 'sleep window'}.`,
      };
    }
  }

  return {
    allowed: true,
    retryAttempt: currentRetry + 1,
    retryAtIso: retryAt.toISOString(),
    triggerDate,
    triggerHHMM,
  };
}
