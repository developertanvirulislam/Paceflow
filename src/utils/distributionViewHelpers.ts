import type { TranslationKey } from '../i18n/locales/en';
import { DistributionApiError } from '../services/distributionApiCore';
import type {
  AICapabilitiesResponse,
  DistributionDraftTask,
  DistributionJobSummary,
  DistributionPendingItem,
  DistributionPreviewResult,
  DistributionRevisionRecord,
} from '../services/distributionApiCore';
import type {
  AppLanguage,
  DailyCapacityBreakdown,
  SchedulingConflictDiagnostic,
} from '../types';

export interface OverallCapacityOverview {
  availableCapacityMinutes: number;
  assignedWorkloadMinutes: number;
  remainingCapacityMinutes: number;
  utilizationPercent: number;
  overloadMinutes: number;
  horizonDays: number;
  initialHorizonDays: number;
  effectiveHorizonDays: number;
  extendedDatesCount: number;
  scheduledSessionsCount: number;
  preservedCompletedCount: number;
  preservedLockedCount: number;
  preservedInProgressCount: number;
  replacedTaskCount: number;
}

export interface ClassifiedPreviewIssues {
  /** Ordinary capacity deferrals or dependency waits — NOT scheduling conflicts. */
  pendingItems: DistributionPendingItem[];
  /** Unplaced work due to hitting maxHorizonDays safety cap in unlimited-horizon mode. */
  incompleteItems: DistributionPendingItem[];
  /** Genuine hard-constraint errors (overlap, sleep/class collision, broken dependency, impossible deadline). */
  hardConstraintConflicts: SchedulingConflictDiagnostic[];
  /** Non-blocking preference/soft-shift notes. */
  softWarnings: SchedulingConflictDiagnostic[];
  validationViolations: string[];
  normalizationWarnings: string[];
}

export interface DayScheduleGroup {
  dayDate: string;
  breakdown: DailyCapacityBreakdown | null;
  tasks: DistributionDraftTask[];
}

const BN_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];

export function toLocalizedDigits(value: number | string, language: AppLanguage = 'en'): string {
  const raw = String(value);
  if (language !== 'bn') return raw;
  return raw.replace(/\d/g, (d) => BN_DIGITS[Number(d)] ?? d);
}

export function formatDurationCompact(minutes: number, language: AppLanguage = 'en'): string {
  const safe = Math.max(0, Math.round(Number(minutes) || 0));
  if (language === 'bn') {
    if (safe < 60) return `${toLocalizedDigits(safe, 'bn')}মি.`;
    const h = Math.floor(safe / 60);
    const m = safe % 60;
    return m === 0
      ? `${toLocalizedDigits(h, 'bn')}ঘ.`
      : `${toLocalizedDigits(h, 'bn')}ঘ. ${toLocalizedDigits(m, 'bn')}মি.`;
  }
  if (safe < 60) return `${safe}m`;
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function formatHoursAndMinutes(minutes: number, language: AppLanguage = 'en'): string {
  const safe = Math.max(0, Math.round(Number(minutes) || 0));
  const hours = safe / 60;
  if (language === 'bn') {
    if (safe === 0) return '০মি.';
    if (safe < 60) return `${toLocalizedDigits(safe, 'bn')}মি.`;
    const hrsLabel = Number.isInteger(hours)
      ? `${toLocalizedDigits(hours, 'bn')}ঘ.`
      : `${toLocalizedDigits(hours.toFixed(1), 'bn')}ঘ.`;
    return `${hrsLabel} (${formatDurationCompact(safe, 'bn')})`;
  }
  if (safe === 0) return '0m';
  if (safe < 60) return `${safe}m`;
  const hrsLabel = Number.isInteger(hours) ? `${hours}h` : `${hours.toFixed(1)}h`;
  return `${hrsLabel} (${formatDurationCompact(safe, 'en')})`;
}

export function formatClockRange(
  scheduledTime?: string,
  endTime?: string,
  language: AppLanguage = 'en'
): string {
  if (!scheduledTime) return language === 'bn' ? 'নমনীয় সময়' : 'Flexible';
  const to12h = (hhmm: string) => {
    const [hStr, mStr] = hhmm.split(':');
    const h = Number(hStr) % 24; // A day ends at 24:00.
    const m = Number(mStr);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
    const hour12 = h % 12 === 0 ? 12 : h % 12;
    const minStr = String(m).padStart(2, '0');
    if (language === 'bn') {
      const periodBn =
        h < 4 || h >= 20
          ? 'রাত'
          : h < 6
          ? 'ভোর'
          : h < 12
          ? 'সকাল'
          : h < 16
          ? 'দুপুর'
          : h < 18
          ? 'বিকাল'
          : 'সন্ধ্যা';
      return `${toLocalizedDigits(hour12, 'bn')}:${toLocalizedDigits(minStr, 'bn')} ${periodBn}`;
    }
    const period = h >= 12 ? 'PM' : 'AM';
    return `${hour12}:${minStr} ${period}`;
  };
  return endTime ? `${to12h(scheduledTime)} – ${to12h(endTime)}` : to12h(scheduledTime);
}

/** The server keeps a plan that is not applied only until it restarts. After that it is gone. */
export function isPlanGone(err: unknown): boolean {
  return (
    err instanceof DistributionApiError &&
    (err.code === 'not_found' || err.code === 'job_state_unavailable')
  );
}

/** What to ask for to plan the days of an earlier plan again, from today on. */
export function requestForSameDays(job: DistributionJobSummary, todayDate: string) {
  const lastDate = job.result?.dailyBreakdown.at(-1)?.dayDate ?? todayDate;
  return {
    horizon: 'custom' as const,
    customStartDate: todayDate,
    customEndDate: lastDate > todayDate ? lastDate : todayDate,
    distributionMode: job.distributionMode,
    unlimitedHorizon: job.unlimitedHorizon,
    maxHorizonDays: job.unlimitedHorizon ? job.maxHorizonDays : undefined,
  };
}

/** Why a preview could not be made, in the words of the user. */
export function describePreviewError(
  err: unknown,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string
): string {
  const apiErr = err instanceof DistributionApiError ? err : null;
  if (apiErr?.isTimeout) return t('dist.previewTimeoutMsg');
  if (apiErr?.code === 'network_error') return t('dist.previewNetworkMsg');
  if (apiErr?.code === 'unauthorized' || apiErr?.code === 'unauthenticated') {
    return t('dist.previewAuthMsg');
  }
  return err instanceof Error && err.message ? err.message : t('dist.previewGenericError');
}

export function isCapabilityProviderAvailable(
  capabilities: AICapabilitiesResponse | null | undefined,
  provider: 'gemini' | 'anthropic' | 'openai'
): { known: boolean; available: boolean; reason?: string } {
  if (!capabilities) {
    return { known: false, available: true };
  }
  const statusEntry = capabilities.providerStatus?.[provider];
  if (statusEntry) {
    const available = Boolean(
      statusEntry.enabled && statusEntry.configured && statusEntry.status === 'active'
    );
    return {
      known: true,
      available,
      reason: statusEntry.reason,
    };
  }
  const boolVal = capabilities.providers?.[provider];
  return {
    known: true,
    available: Boolean(boolVal),
  };
}

/**
 * Pure projection from backend DistributionEngineResult -> Capacity Overview metrics.
 * Performs zero client-side scheduling calculations.
 */
export function summarizeOverallCapacity(
  result: DistributionPreviewResult
): OverallCapacityOverview {
  const wb = result.weeklyBalance;
  const available = Math.max(0, Math.round(wb.totalAvailableCapacityMinutes ?? 0));
  const assigned = Math.max(0, Math.round(wb.totalScheduledMinutes ?? 0));
  const remaining =
    typeof wb.totalRemainingCapacityMinutes === 'number'
      ? Math.max(0, Math.round(wb.totalRemainingCapacityMinutes))
      : Math.max(0, available - assigned);
  const overload =
    typeof wb.totalOverloadMinutes === 'number'
      ? Math.max(0, Math.round(wb.totalOverloadMinutes))
      : Math.max(0, assigned - available);
  const utilizationPercent =
    typeof wb.overallUtilizationPercent === 'number'
      ? Math.round(wb.overallUtilizationPercent)
      : available > 0
      ? Math.round((assigned / available) * 100)
      : 0;

  return {
    availableCapacityMinutes: available,
    assignedWorkloadMinutes: assigned,
    remainingCapacityMinutes: remaining,
    utilizationPercent,
    overloadMinutes: overload,
    horizonDays: wb.horizonDays || result.effectiveHorizonDays || result.dailyBreakdown.length,
    initialHorizonDays: result.initialHorizonDays || wb.horizonDays || result.dailyBreakdown.length,
    effectiveHorizonDays: result.effectiveHorizonDays || wb.horizonDays || result.dailyBreakdown.length,
    extendedDatesCount: result.extendedDatesCount || 0,
    scheduledSessionsCount: result.tasks.length,
    preservedCompletedCount: result.preservedCompletedCount || 0,
    preservedLockedCount: result.preservedLockedCount || 0,
    preservedInProgressCount: result.preservedInProgressCount || 0,
    replacedTaskCount: result.replacedTaskIds?.length ?? 0,
  };
}

/**
 * Groups backend-assigned tasks chronologically per day without mutating slot times.
 */
export function groupPreviewDays(result: DistributionPreviewResult): DayScheduleGroup[] {
  const breakdownByDate = new Map<string, DailyCapacityBreakdown>();
  for (const day of result.dailyBreakdown) {
    breakdownByDate.set(day.dayDate, day);
  }

  const tasksByDate = new Map<string, DistributionDraftTask[]>();
  for (const task of result.tasks) {
    const list = tasksByDate.get(task.dayDate) ?? [];
    list.push(task);
    tasksByDate.set(task.dayDate, list);
  }

  const allDates = Array.from(
    new Set<string>([...breakdownByDate.keys(), ...tasksByDate.keys()])
  ).sort((a, b) => a.localeCompare(b));

  return allDates.map((dayDate) => {
    const tasks = [...(tasksByDate.get(dayDate) ?? [])].sort((a, b) =>
      (a.scheduledTime || '99:99').localeCompare(b.scheduledTime || '99:99')
    );
    return {
      dayDate,
      breakdown: breakdownByDate.get(dayDate) ?? null,
      tasks,
    };
  });
}

/**
 * Clearly separates Pending deferrals, Safety-limit Incomplete items, and genuine Hard-Constraint conflicts.
 * Ordinary capacity deferrals are NEVER treated as conflicts.
 */
export function classifyPreviewIssues(
  result: DistributionPreviewResult
): ClassifiedPreviewIssues {
  const pendingItems: DistributionPendingItem[] = [];
  const incompleteItems: DistributionPendingItem[] = [];

  for (const item of result.pendingItems ?? []) {
    if (item.status === 'incomplete') {
      incompleteItems.push(item);
    } else {
      pendingItems.push(item);
    }
  }

  const hardConstraintConflicts: SchedulingConflictDiagnostic[] = [];
  const softWarnings: SchedulingConflictDiagnostic[] = [];

  for (const conflict of result.conflicts ?? []) {
    const isCapacityDeferralCode =
      conflict.conditionCode === 'DAILY_CAPACITY_EXCEEDED' ||
      conflict.conditionCode === 'WEEKLY_CAPACITY_EXCEEDED' ||
      conflict.reasonCode === 'insufficient_daily_capacity';
    if (conflict.severity === 'error' && !isCapacityDeferralCode) {
      hardConstraintConflicts.push(conflict);
    } else if (conflict.severity === 'error') {
      // Defensive guard: never promote capacity deferral warnings into hard conflicts
      softWarnings.push(conflict);
    } else {
      softWarnings.push(conflict);
    }
  }

  return {
    pendingItems,
    incompleteItems,
    hardConstraintConflicts,
    softWarnings,
    validationViolations: result.validationViolations ?? [],
    normalizationWarnings: result.normalizationWarnings ?? [],
  };
}

export function canApplyDistributionJob(
  job: DistributionJobSummary | null,
  options: { isSubmittingApply?: boolean; isPreviewLoading?: boolean } = {}
): { allowed: boolean; reason?: string; reasonKey?: TranslationKey } {
  if (options.isPreviewLoading) {
    return {
      allowed: false,
      reason: 'Preview is currently running.',
      reasonKey: 'dist.applyGuardPreviewRunning',
    };
  }
  if (options.isSubmittingApply) {
    return {
      allowed: false,
      reason: 'Schedule application is already in progress.',
      reasonKey: 'dist.applyGuardInProgress',
    };
  }
  if (!job || !job.result) {
    return {
      allowed: false,
      reason: 'Generate a schedule preview before applying.',
      reasonKey: 'dist.applyGuardNoPreview',
    };
  }
  if (job.status === 'applying') {
    return {
      allowed: false,
      reason: 'Schedule application is currently in progress.',
      reasonKey: 'dist.applyGuardInProgress',
    };
  }
  if (job.status === 'approved' && job.applyProgress?.activatedAtIso) {
    return {
      allowed: false,
      reason: 'This revision has already been applied.',
      reasonKey: 'dist.applyGuardAlreadyApplied',
    };
  }
  if (job.status === 'failed') {
    return {
      allowed: false,
      reason: 'This preview job failed. Generate a new preview before applying.',
      reasonKey: 'dist.applyGuardFailed',
    };
  }
  if (
    job.status === 'apply_failed' &&
    job.applyProgress?.failedStage === 'preflight' &&
    job.applyProgress?.recoverable === false
  ) {
    return {
      allowed: false,
      reason: 'Preflight validation blocked applying this preview. Generate a new preview after resolving changes.',
      reasonKey: 'dist.applyGuardPreflightFailed',
    };
  }
  if (job.status === 'rolled_back') {
    return {
      allowed: false,
      reason: 'This revision was rolled back. Run a new preview first.',
      reasonKey: 'dist.applyGuardRolledBack',
    };
  }
  if (job.result.validationViolations.length > 0) {
    return {
      allowed: false,
      reason: 'Resolve deterministic validation errors before applying this schedule.',
      reasonKey: 'dist.applyGuardValidation',
    };
  }
  if (job.result.tasks.length === 0 && job.result.replacedTaskIds.length === 0) {
    return {
      allowed: false,
      reason: 'No tasks were scheduled or updated in this preview.',
      reasonKey: 'dist.applyGuardEmpty',
    };
  }
  return { allowed: true };
}

export function canRollbackRevision(revision: DistributionRevisionRecord): {
  allowed: boolean;
  reason?: string;
  reasonKey?: TranslationKey;
} {
  if (revision.status === 'rolled_back' || revision.applyProgress?.rolledBack) {
    return {
      allowed: false,
      reason: 'Already rolled back.',
      reasonKey: 'dist.rollbackGuardAlready',
    };
  }
  if (!revision.approved && revision.status !== 'apply_failed') {
    return {
      allowed: false,
      reason: 'Unapplied previews do not require rollback.',
      reasonKey: 'dist.rollbackGuardUnapplied',
    };
  }
  if (revision.jobStateAvailable === false) {
    return {
      allowed: false,
      reason:
        'Local rollback snapshots are unavailable after server storage reset. Generate a new preview instead.',
      reasonKey: 'dist.rollbackGuardSnapshotsLost',
    };
  }
  return { allowed: true };
}
