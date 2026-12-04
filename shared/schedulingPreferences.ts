export type WorkFrequency =
  | 'daily'
  | 'selected_days'
  | 'specific_dates'
  | 'flexible'
  | 'deadline_based';

export type CompletionUrgency =
  | 'must_finish_today'
  | 'must_finish_this_week'
  | 'must_finish_before_deadline'
  | 'gradual'
  | 'no_strict_deadline';

export type TimeWindowKeyExtended =
  | 'early_morning'
  | 'morning'
  | 'afternoon'
  | 'evening'
  | 'night'
  | 'custom_range'
  | 'anytime';

export interface CustomTimeRange {
  startHHMM: string;
  endHHMM: string;
}

export type TimeFlexibility = 'fixed_time' | 'preferred_time' | 'flexible';

export type PreferenceSource =
  | 'category_default'
  | 'subcategory_default'
  | 'target_explicit'
  | 'target_inherited'
  | 'task_explicit'
  | 'ai_recommended';

export type StepProgressionMode =
  | 'auto'
  | 'daily_independent'
  | 'sequential_steps'
  | 'daily_sequential';

export interface SchedulingPreferences {
  workFrequency?: WorkFrequency;
  selectedDays?: number[];
  specificDates?: string[];
  completionUrgency?: CompletionUrgency;
  deadlineDate?: string;
  mustHappenDaily?: boolean;
  cannotSkipConsecutiveDays?: boolean;
  stepProgressionMode?: StepProgressionMode;
  preferredTimeWindows?: TimeWindowKeyExtended[];
  customTimeRange?: CustomTimeRange;
  timeFlexibility?: TimeFlexibility;
  excludedDays?: number[];
  mustHappenBeforeTargetId?: string;
  mustHappenAfterTargetId?: string;
  minSessionMinutes?: number;
  maxSessionMinutes?: number;
  requiredBreakMinutes?: number;
  maxSessionsPerDay?: number;
  customInstructions?: string;
  preferenceSource?: PreferenceSource;
}

export type StandardConflictConditionCode =
  | 'WEEKLY_CAPACITY_EXCEEDED'
  | 'DAILY_CAPACITY_EXCEEDED'
  | 'DEADLINE_WINDOW_EXHAUSTED'
  | 'NO_ELIGIBLE_RECURRENCE_DATE'
  | 'PREFERRED_WINDOW_UNAVAILABLE'
  | 'FIXED_COMMITMENT_CONFLICT'
  | 'SLEEP_SCHEDULE_CONFLICT'
  | 'DEPENDENCY_BLOCKED'
  | 'INSUFFICIENT_AVAILABILITY_DATA'
  | 'INVALID_DURATION';

export type ConflictReasonCode =
  | 'class_overlap'
  | 'google_calendar_overlap'
  | 'sleep_protected_overlap'
  | 'fixed_time_unavailable'
  | 'preferred_window_unavailable'
  | 'insufficient_daily_capacity'
  | 'dependency_blocked'
  | 'target_order_violation'
  | 'impossible_constraint'
  | 'SUBCATEGORY_INACTIVE'
  | 'RECURRENCE_DATE_MISMATCH'
  | 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT'
  | 'INVALID_RECURRENCE_CONFIGURATION'
  | 'SUBCATEGORY_END_DATE_REACHED'
  | 'CATEGORY_OR_SUBCATEGORY_ARCHIVED'
  | StandardConflictConditionCode;

export interface ConflictAlternativeOption {
  actionType:
    | 'shift_time_window'
    | 'split_across_days'
    | 'move_lower_priority_task'
    | 'relax_fixed_time'
    | 'adjust_deadline';
  label: string;
  description: string;
  suggestedDayDate?: string;
  suggestedStartTime?: string;
}

export interface SchedulingConflictDiagnostic {
  id: string;
  taskId?: string;
  targetId?: string;
  title: string;
  dayDate?: string;
  requestedWindow?: string;
  resolvedTimeWindow?: string;
  reasonCode: ConflictReasonCode;
  conditionCode?: StandardConflictConditionCode;
  resolutionStatus?: 'resolved_soft_shift' | 'unresolved' | 'warning';
  severity: 'error' | 'warning';
  explanation: string;
  blockingEntityTitle?: string;
  blockedByStepTitle?: string;
  rootCauseStepTitle?: string;
  rootCauseConditionCode?: StandardConflictConditionCode;
  dependencyChain?: string[];
  isOverdue?: boolean;
  alternatives: ConflictAlternativeOption[];
}

export interface TaskScheduleExplanation {
  preferenceMatch:
    | 'exact_preferred'
    | 'fallback_window'
    | 'fixed_locked'
    | 'flexible_fit'
    | 'conflict_unscheduled';
  summary: string;
  appliedConstraints: string[];
  preferenceSource?: PreferenceSource;
}

export interface TimeWindowBounds {
  startMin: number;
  endMin: number;
  label: string;
  shortLabel: string;
}

export const TIME_WINDOW_BOUNDS: Record<TimeWindowKeyExtended, TimeWindowBounds> = {
  early_morning: {
    startMin: 5 * 60,
    endMin: 8 * 60 + 30,
    label: 'Early Morning (05:00–08:30)',
    shortLabel: 'Early Morning',
  },
  morning: {
    startMin: 8 * 60 + 30,
    endMin: 12 * 60,
    label: 'Morning (08:30–12:00)',
    shortLabel: 'Morning',
  },
  afternoon: {
    startMin: 12 * 60,
    endMin: 17 * 60,
    label: 'Afternoon (12:00–17:00)',
    shortLabel: 'Afternoon',
  },
  evening: {
    startMin: 17 * 60,
    endMin: 21 * 60,
    label: 'Evening (17:00–21:00)',
    shortLabel: 'Evening',
  },
  night: {
    startMin: 21 * 60,
    endMin: 23 * 60 + 30,
    label: 'Night (21:00–23:30)',
    shortLabel: 'Night',
  },
  custom_range: {
    startMin: 6 * 60,
    endMin: 22 * 60,
    label: 'Custom Range',
    shortLabel: 'Custom Range',
  },
  anytime: {
    startMin: 6 * 60,
    endMin: 22 * 60 + 30,
    label: 'Anytime (06:00–22:30)',
    shortLabel: 'Anytime',
  },
};

export const WORK_FREQUENCY_LABELS: Record<WorkFrequency, string> = {
  daily: 'Every Day',
  selected_days: 'Selected Weekdays',
  specific_dates: 'Specific Dates',
  flexible: 'Flexible Across Horizon',
  deadline_based: 'Deadline Paced',
};

export const COMPLETION_URGENCY_LABELS: Record<CompletionUrgency, string> = {
  must_finish_today: 'Must Finish Today',
  must_finish_this_week: 'Must Finish This Week',
  must_finish_before_deadline: 'Before Deadline',
  gradual: 'Gradual Progress',
  no_strict_deadline: 'No Strict Deadline',
};

export const TIME_FLEXIBILITY_LABELS: Record<TimeFlexibility, string> = {
  fixed_time: 'Fixed Time (Cannot Move)',
  preferred_time: 'Preferred Window (Soft)',
  flexible: 'Flexible Anytime',
};

export const STEP_PROGRESSION_MODE_LABELS: Record<StepProgressionMode, string> = {
  auto: 'Auto (Infer from recurrence)',
  daily_independent: 'Daily Recurring Activity (Independent days)',
  sequential_steps: 'Sequential Multi-Step (Step 1 -> Step 2...)',
  daily_sequential: 'Daily Sequential Steps (1 step/day in order)',
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const VALID_FREQUENCIES = new Set<WorkFrequency>([
  'daily',
  'selected_days',
  'specific_dates',
  'flexible',
  'deadline_based',
]);

const VALID_URGENCIES = new Set<CompletionUrgency>([
  'must_finish_today',
  'must_finish_this_week',
  'must_finish_before_deadline',
  'gradual',
  'no_strict_deadline',
]);

const VALID_WINDOWS = new Set<TimeWindowKeyExtended>([
  'early_morning',
  'morning',
  'afternoon',
  'evening',
  'night',
  'custom_range',
  'anytime',
]);

const VALID_FLEXIBILITIES = new Set<TimeFlexibility>([
  'fixed_time',
  'preferred_time',
  'flexible',
]);

const VALID_PROGRESSION_MODES = new Set<StepProgressionMode>([
  'auto',
  'daily_independent',
  'sequential_steps',
  'daily_sequential',
]);

const VALID_SOURCES = new Set<PreferenceSource>([
  'category_default',
  'subcategory_default',
  'target_explicit',
  'target_inherited',
  'task_explicit',
  'ai_recommended',
]);

export const STANDARD_DAYTIME_START_MIN = 5 * 60; // 05:00
export const STANDARD_DAYTIME_END_MIN = 23 * 60 + 30; // 23:30

export function hhmmToMinutesSafe(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

/**
 * Authoritative time-of-day classifier used across backend scheduling, UI, and audit checks.
 * Ensures 00:00–04:59 is NEVER mislabeled as "morning".
 */
export function classifyTimeWindowFromMinutes(startMin: number): {
  windowKey: Exclude<TimeWindowKeyExtended, 'custom_range' | 'anytime'>;
  label: string;
  timeBlock: 'morning' | 'afternoon' | 'evening';
} {
  const normalized = ((Math.floor(startMin) % 1440) + 1440) % 1440;
  if (normalized < 5 * 60) {
    return { windowKey: 'night', label: 'Late Night', timeBlock: 'evening' };
  }
  if (normalized < 8 * 60 + 30) {
    return { windowKey: 'early_morning', label: 'Early Morning', timeBlock: 'morning' };
  }
  if (normalized < 12 * 60) {
    return { windowKey: 'morning', label: 'Morning', timeBlock: 'morning' };
  }
  if (normalized < 17 * 60) {
    return { windowKey: 'afternoon', label: 'Afternoon', timeBlock: 'afternoon' };
  }
  if (normalized < 21 * 60) {
    return { windowKey: 'evening', label: 'Evening', timeBlock: 'evening' };
  }
  return { windowKey: 'night', label: 'Night', timeBlock: 'evening' };
}

export function inferTimeBlockFromMinutesShared(
  startMin: number
): 'morning' | 'afternoon' | 'evening' {
  return classifyTimeWindowFromMinutes(startMin).timeBlock;
}

export function inferTimeBlockFromHHMMShared(
  hhmm: string
): 'morning' | 'afternoon' | 'evening' {
  if (!HHMM_RE.test(String(hhmm || '').trim())) return 'morning';
  return inferTimeBlockFromMinutesShared(hhmmToMinutesSafe(hhmm.trim()));
}

/**
 * True only when the user explicitly requests a pre-dawn (00:00–04:59) custom time range.
 * Prevents standard daytime/morning/evening/flexible tasks from spilling into 00:00–04:59.
 */
export function allowsLateNightPreDawnSlots(prefs?: SchedulingPreferences): boolean {
  if (!prefs?.customTimeRange) return false;
  const startMin = hhmmToMinutesSafe(prefs.customTimeRange.startHHMM);
  return startMin < STANDARD_DAYTIME_START_MIN;
}

export function mapConflictReasonToConditionCode(
  reasonCode: ConflictReasonCode
): StandardConflictConditionCode {
  switch (reasonCode) {
    case 'WEEKLY_CAPACITY_EXCEEDED':
      return 'WEEKLY_CAPACITY_EXCEEDED';
    case 'DAILY_CAPACITY_EXCEEDED':
    case 'insufficient_daily_capacity':
    case 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT':
      return 'DAILY_CAPACITY_EXCEEDED';
    case 'DEADLINE_WINDOW_EXHAUSTED':
    case 'SUBCATEGORY_END_DATE_REACHED':
      return 'DEADLINE_WINDOW_EXHAUSTED';
    case 'NO_ELIGIBLE_RECURRENCE_DATE':
    case 'RECURRENCE_DATE_MISMATCH':
    case 'SUBCATEGORY_INACTIVE':
    case 'CATEGORY_OR_SUBCATEGORY_ARCHIVED':
    case 'INVALID_RECURRENCE_CONFIGURATION':
    case 'impossible_constraint':
      return 'NO_ELIGIBLE_RECURRENCE_DATE';
    case 'PREFERRED_WINDOW_UNAVAILABLE':
    case 'preferred_window_unavailable':
      return 'PREFERRED_WINDOW_UNAVAILABLE';
    case 'FIXED_COMMITMENT_CONFLICT':
    case 'class_overlap':
    case 'google_calendar_overlap':
    case 'fixed_time_unavailable':
      return 'FIXED_COMMITMENT_CONFLICT';
    case 'SLEEP_SCHEDULE_CONFLICT':
    case 'sleep_protected_overlap':
      return 'SLEEP_SCHEDULE_CONFLICT';
    case 'DEPENDENCY_BLOCKED':
    case 'dependency_blocked':
    case 'target_order_violation':
      return 'DEPENDENCY_BLOCKED';
    case 'INSUFFICIENT_AVAILABILITY_DATA':
      return 'INSUFFICIENT_AVAILABILITY_DATA';
    case 'INVALID_DURATION':
      return 'INVALID_DURATION';
  }
}

export function normalizePriorityLevel(priority?: string): 'critical' | 'high' | 'medium' | 'low' {
  if (priority === 'critical' || priority === 'high' || priority === 'medium' || priority === 'low') {
    return priority;
  }
  return 'medium';
}

function sanitizeDayArray(input: unknown): number[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const unique = Array.from(
    new Set(
      input
        .map((d) => Number(d))
        .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    )
  ).slice(0, 7);
  return unique.length > 0 ? unique : undefined;
}

export function sanitizeSchedulingPreferences(raw: unknown): SchedulingPreferences | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: SchedulingPreferences = {};

  if (typeof src.workFrequency === 'string' && VALID_FREQUENCIES.has(src.workFrequency as WorkFrequency)) {
    out.workFrequency = src.workFrequency as WorkFrequency;
  }

  const selectedDays = sanitizeDayArray(src.selectedDays);
  if (selectedDays) out.selectedDays = selectedDays;

  if (Array.isArray(src.specificDates)) {
    const dates = Array.from(
      new Set(
        src.specificDates
          .filter((d): d is string => typeof d === 'string' && DATE_RE.test(d.trim()))
          .map((d) => d.trim())
      )
    )
      .sort()
      .slice(0, 31);
    if (dates.length > 0) out.specificDates = dates;
  }

  if (
    typeof src.completionUrgency === 'string' &&
    VALID_URGENCIES.has(src.completionUrgency as CompletionUrgency)
  ) {
    out.completionUrgency = src.completionUrgency as CompletionUrgency;
  }

  if (typeof src.deadlineDate === 'string' && DATE_RE.test(src.deadlineDate.trim())) {
    out.deadlineDate = src.deadlineDate.trim();
  }

  if (typeof src.mustHappenDaily === 'boolean') out.mustHappenDaily = src.mustHappenDaily;
  if (typeof src.cannotSkipConsecutiveDays === 'boolean') {
    out.cannotSkipConsecutiveDays = src.cannotSkipConsecutiveDays;
  }
  if (
    typeof src.stepProgressionMode === 'string' &&
    VALID_PROGRESSION_MODES.has(src.stepProgressionMode as StepProgressionMode) &&
    src.stepProgressionMode !== 'auto'
  ) {
    out.stepProgressionMode = src.stepProgressionMode as StepProgressionMode;
  }

  if (Array.isArray(src.preferredTimeWindows)) {
    const wins = Array.from(
      new Set(
        src.preferredTimeWindows.filter(
          (w): w is TimeWindowKeyExtended =>
            typeof w === 'string' && VALID_WINDOWS.has(w as TimeWindowKeyExtended)
        )
      )
    ).slice(0, 7);
    if (wins.length > 0) out.preferredTimeWindows = wins;
  }

  if (src.customTimeRange && typeof src.customTimeRange === 'object') {
    const tr = src.customTimeRange as Record<string, unknown>;
    if (
      typeof tr.startHHMM === 'string' &&
      HHMM_RE.test(tr.startHHMM.trim()) &&
      typeof tr.endHHMM === 'string' &&
      HHMM_RE.test(tr.endHHMM.trim())
    ) {
      out.customTimeRange = {
        startHHMM: tr.startHHMM.trim(),
        endHHMM: tr.endHHMM.trim(),
      };
    }
  }

  if (
    typeof src.timeFlexibility === 'string' &&
    VALID_FLEXIBILITIES.has(src.timeFlexibility as TimeFlexibility)
  ) {
    out.timeFlexibility = src.timeFlexibility as TimeFlexibility;
  }

  const excludedDays = sanitizeDayArray(src.excludedDays);
  if (excludedDays) out.excludedDays = excludedDays;

  if (
    typeof src.mustHappenBeforeTargetId === 'string' &&
    ID_RE.test(src.mustHappenBeforeTargetId.trim())
  ) {
    out.mustHappenBeforeTargetId = src.mustHappenBeforeTargetId.trim();
  }

  if (
    typeof src.mustHappenAfterTargetId === 'string' &&
    ID_RE.test(src.mustHappenAfterTargetId.trim())
  ) {
    out.mustHappenAfterTargetId = src.mustHappenAfterTargetId.trim();
  }

  if (typeof src.minSessionMinutes === 'number' && Number.isFinite(src.minSessionMinutes)) {
    out.minSessionMinutes = Math.min(360, Math.max(5, Math.round(src.minSessionMinutes)));
  }

  if (typeof src.maxSessionMinutes === 'number' && Number.isFinite(src.maxSessionMinutes)) {
    out.maxSessionMinutes = Math.min(720, Math.max(5, Math.round(src.maxSessionMinutes)));
  }

  if (typeof src.requiredBreakMinutes === 'number' && Number.isFinite(src.requiredBreakMinutes)) {
    out.requiredBreakMinutes = Math.min(120, Math.max(0, Math.round(src.requiredBreakMinutes)));
  }

  if (typeof src.maxSessionsPerDay === 'number' && Number.isFinite(src.maxSessionsPerDay)) {
    out.maxSessionsPerDay = Math.min(12, Math.max(1, Math.round(src.maxSessionsPerDay)));
  }

  if (typeof src.customInstructions === 'string' && src.customInstructions.trim()) {
    out.customInstructions = src.customInstructions.trim().slice(0, 400);
  }

  if (
    typeof src.preferenceSource === 'string' &&
    VALID_SOURCES.has(src.preferenceSource as PreferenceSource)
  ) {
    out.preferenceSource = src.preferenceSource as PreferenceSource;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveEffectivePreferences(params: {
  categoryPreferences?: SchedulingPreferences;
  subcategoryPreferences?: SchedulingPreferences;
  targetPreferences?: SchedulingPreferences;
  targetSelectedDays?: number[];
  taskPreferences?: SchedulingPreferences;
  legacyPreferredTimeOfDay?: 'morning' | 'afternoon' | 'evening' | 'any';
  legacyFlexibility?: 'fixed' | 'flexible';
}): {
  effective: SchedulingPreferences;
  provenance: PreferenceSource;
  hasExplicitTaskOverride: boolean;
  hasExplicitTargetOverride: boolean;
  resolvedTiers: PreferenceSource[];
} {
  const cleanCategory = sanitizeSchedulingPreferences(params.categoryPreferences) ?? {};
  const cleanSubcategory = sanitizeSchedulingPreferences(params.subcategoryPreferences) ?? {};
  const cleanTarget = sanitizeSchedulingPreferences(params.targetPreferences) ?? {};
  const cleanTask = sanitizeSchedulingPreferences(params.taskPreferences) ?? {};

  const targetWithLegacy: SchedulingPreferences = {
    ...cleanTarget,
    ...(!cleanTarget.selectedDays && params.targetSelectedDays?.length
      ? {
          selectedDays: params.targetSelectedDays.slice(0, 7),
          workFrequency: cleanTarget.workFrequency ?? 'selected_days',
        }
      : {}),
  };

  const categoryMeaningfulKeys = Object.keys(cleanCategory).filter((k) => k !== 'preferenceSource');
  const subcategoryMeaningfulKeys = Object.keys(cleanSubcategory).filter(
    (k) => k !== 'preferenceSource'
  );
  const targetMeaningfulKeys = Object.keys(targetWithLegacy).filter(
    (k) => k !== 'preferenceSource'
  );
  const taskMeaningfulKeys = Object.keys(cleanTask).filter((k) => k !== 'preferenceSource');

  const hasCategoryDefault = categoryMeaningfulKeys.length > 0;
  const hasSubcategoryDefault = subcategoryMeaningfulKeys.length > 0;
  const hasExplicitTargetOverride = targetMeaningfulKeys.length > 0;
  const hasExplicitTaskOverride = taskMeaningfulKeys.length > 0;

  // Strict inheritance hierarchy:
  // Category Default -> Subcategory Default -> Target Explicit -> Task Explicit
  const merged: SchedulingPreferences = {
    ...cleanCategory,
    ...cleanSubcategory,
    ...targetWithLegacy,
    ...cleanTask,
  };

  if (!merged.preferredTimeWindows?.length && params.legacyPreferredTimeOfDay) {
    merged.preferredTimeWindows = [
      params.legacyPreferredTimeOfDay === 'any' ? 'anytime' : params.legacyPreferredTimeOfDay,
    ];
  }
  if (!merged.timeFlexibility && params.legacyFlexibility) {
    merged.timeFlexibility =
      params.legacyFlexibility === 'fixed' ? 'fixed_time' : 'flexible';
  }

  const resolvedTiers: PreferenceSource[] = [];
  if (hasCategoryDefault) resolvedTiers.push('category_default');
  if (hasSubcategoryDefault) resolvedTiers.push('subcategory_default');
  if (hasExplicitTargetOverride) resolvedTiers.push('target_inherited');
  if (hasExplicitTaskOverride) resolvedTiers.push('task_explicit');
  if (resolvedTiers.length === 0) resolvedTiers.push('ai_recommended');

  const provenance: PreferenceSource =
    cleanTask.preferenceSource === 'ai_recommended' && !hasExplicitTaskOverride
      ? 'ai_recommended'
      : hasExplicitTaskOverride
      ? 'task_explicit'
      : hasExplicitTargetOverride
      ? cleanTarget.preferenceSource === 'target_explicit'
        ? 'target_explicit'
        : 'target_inherited'
      : hasSubcategoryDefault
      ? 'subcategory_default'
      : hasCategoryDefault
      ? 'category_default'
      : cleanTarget.preferenceSource || 'ai_recommended';

  return {
    effective: merged,
    provenance,
    hasExplicitTaskOverride,
    hasExplicitTargetOverride,
    resolvedTiers,
  };
}

export interface PreferenceContradictionIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export function validatePreferenceContradictions(
  prefs: SchedulingPreferences | undefined,
  context?: {
    selfTargetId?: string;
    otherTargets?: Array<{
      id: string;
      title: string;
      schedulingPreferences?: SchedulingPreferences;
    }>;
    dailyCapacityMinutes?: number;
  }
): PreferenceContradictionIssue[] {
  if (!prefs) return [];
  const issues: PreferenceContradictionIssue[] = [];
  const excluded = new Set(prefs.excludedDays ?? []);

  if (excluded.size >= 7) {
    issues.push({
      severity: 'error',
      code: 'all_days_excluded',
      message: 'All 7 weekdays are excluded, leaving no schedulable day.',
    });
  }

  if ((prefs.workFrequency === 'daily' || prefs.mustHappenDaily) && excluded.size > 0) {
    issues.push({
      severity: 'error',
      code: 'daily_with_excluded_days',
      message: 'Daily frequency conflicts with Excluded Weekdays. Remove excluded days or switch to Selected Weekdays.',
    });
  }

  if (prefs.workFrequency === 'selected_days') {
    const selected = prefs.selectedDays ?? [];
    if (selected.length === 0) {
      issues.push({
        severity: 'error',
        code: 'empty_selected_days',
        message: 'Selected Weekdays mode requires at least one chosen day.',
      });
    } else if (selected.every((d) => excluded.has(d))) {
      issues.push({
        severity: 'error',
        code: 'selected_days_all_excluded',
        message: 'Every selected weekday is also listed under Excluded Weekdays.',
      });
    }
  }

  if (prefs.workFrequency === 'specific_dates') {
    const dates = prefs.specificDates ?? [];
    if (dates.length === 0) {
      issues.push({
        severity: 'error',
        code: 'empty_specific_dates',
        message: 'Specific Dates mode requires at least one valid YYYY-MM-DD date.',
      });
    } else if (excluded.size > 0) {
      const remaining = dates.filter((d) => {
        const dt = new Date(`${d}T12:00:00Z`);
        return !Number.isNaN(dt.getTime()) && !excluded.has(dt.getUTCDay());
      });
      if (remaining.length === 0) {
        issues.push({
          severity: 'error',
          code: 'specific_dates_all_excluded',
          message: 'All specific dates fall on Excluded Weekdays.',
        });
      }
    }
  }

  if (
    prefs.minSessionMinutes !== undefined &&
    prefs.maxSessionMinutes !== undefined &&
    prefs.minSessionMinutes > prefs.maxSessionMinutes
  ) {
    issues.push({
      severity: 'error',
      code: 'min_exceeds_max_session',
      message: `Minimum session (${prefs.minSessionMinutes}m) cannot exceed maximum session (${prefs.maxSessionMinutes}m).`,
    });
  }

  if (prefs.customTimeRange) {
    const startMin = hhmmToMinutesSafe(prefs.customTimeRange.startHHMM);
    const endMin = hhmmToMinutesSafe(prefs.customTimeRange.endHHMM);
    if (endMin <= startMin) {
      issues.push({
        severity: 'error',
        code: 'invalid_custom_range',
        message: 'Custom time range end must be later than start time on the same day.',
      });
    } else if (prefs.minSessionMinutes && endMin - startMin < prefs.minSessionMinutes) {
      issues.push({
        severity: 'error',
        code: 'custom_range_shorter_than_min_session',
        message: `Custom range (${endMin - startMin}m) is shorter than minimum session (${prefs.minSessionMinutes}m).`,
      });
    }
  } else if (prefs.preferredTimeWindows?.includes('custom_range')) {
    issues.push({
      severity: 'error',
      code: 'missing_custom_range_times',
      message: 'Custom time range is selected without start and end HH:MM times.',
    });
  }

  if (
    prefs.timeFlexibility === 'fixed_time' &&
    (!prefs.preferredTimeWindows || prefs.preferredTimeWindows.length === 0) &&
    !prefs.customTimeRange
  ) {
    issues.push({
      severity: 'warning',
      code: 'fixed_time_missing_window',
      message: 'Fixed Time mode works best when paired with a specific time window or custom time range.',
    });
  }

  if (
    prefs.mustHappenBeforeTargetId &&
    prefs.mustHappenAfterTargetId &&
    prefs.mustHappenBeforeTargetId === prefs.mustHappenAfterTargetId
  ) {
    issues.push({
      severity: 'error',
      code: 'self_conflicting_target_order',
      message: 'Cannot require happening both before and after the same target.',
    });
  }

  if (
    context?.selfTargetId &&
    (prefs.mustHappenBeforeTargetId === context.selfTargetId ||
      prefs.mustHappenAfterTargetId === context.selfTargetId)
  ) {
    issues.push({
      severity: 'error',
      code: 'target_self_order',
      message: 'A target cannot depend on itself in execution order.',
    });
  }

  // Detect transitive target ordering cycles (A before B, B before A)
  if (context?.selfTargetId && context.otherTargets?.length) {
    const adj = new Map<string, Set<string>>();
    const addEdge = (first: string, second: string) => {
      const set = adj.get(first) ?? new Set<string>();
      set.add(second);
      adj.set(first, set);
    };

    for (const t of context.otherTargets) {
      if (t.id === context.selfTargetId) continue;
      const p = t.schedulingPreferences;
      if (p?.mustHappenBeforeTargetId) addEdge(t.id, p.mustHappenBeforeTargetId);
      if (p?.mustHappenAfterTargetId) addEdge(p.mustHappenAfterTargetId, t.id);
    }
    if (prefs.mustHappenBeforeTargetId) {
      addEdge(context.selfTargetId, prefs.mustHappenBeforeTargetId);
    }
    if (prefs.mustHappenAfterTargetId) {
      addEdge(prefs.mustHappenAfterTargetId, context.selfTargetId);
    }

    // Check cycle reachability from selfTargetId back to selfTargetId
    const visited = new Set<string>();
    const stack = Array.from(adj.get(context.selfTargetId) ?? []);
    let cycleDetected = false;
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === context.selfTargetId) {
        cycleDetected = true;
        break;
      }
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of adj.get(cur) ?? []) {
        stack.push(next);
      }
    }
    if (cycleDetected) {
      issues.push({
        severity: 'error',
        code: 'target_order_cycle',
        message: 'Target execution ordering forms a cycle (e.g. A before B while B must finish before A).',
      });
    }
  }

  if (
    context?.dailyCapacityMinutes &&
    prefs.minSessionMinutes &&
    prefs.maxSessionsPerDay &&
    prefs.minSessionMinutes * prefs.maxSessionsPerDay > context.dailyCapacityMinutes
  ) {
    issues.push({
      severity: 'warning',
      code: 'max_sessions_exceeds_capacity',
      message: `${prefs.maxSessionsPerDay} sessions x ${prefs.minSessionMinutes}m minimum (${prefs.maxSessionsPerDay * prefs.minSessionMinutes}m) exceeds your daily capacity (${context.dailyCapacityMinutes}m).`,
    });
  }

  return issues;
}

export function formatPreferenceSummary(
  prefs: SchedulingPreferences | undefined,
  targetTitleById?: Map<string, string>
): string {
  if (!prefs) return 'Flexible defaults';
  const parts: string[] = [];

  if (prefs.workFrequency) {
    if (prefs.workFrequency === 'selected_days' && prefs.selectedDays?.length) {
      const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      parts.push(prefs.selectedDays.map((d) => names[d]).join('/'));
    } else if (prefs.workFrequency === 'specific_dates' && prefs.specificDates?.length) {
      parts.push(`${prefs.specificDates.length} specific date(s)`);
    } else {
      parts.push(WORK_FREQUENCY_LABELS[prefs.workFrequency]);
    }
  }

  if (prefs.mustHappenDaily && prefs.workFrequency !== 'daily') {
    parts.push('Must happen daily');
  }
  if (prefs.stepProgressionMode && prefs.stepProgressionMode !== 'auto') {
    parts.push(STEP_PROGRESSION_MODE_LABELS[prefs.stepProgressionMode]);
  }

  if (prefs.preferredTimeWindows?.length) {
    const winText = prefs.preferredTimeWindows
      .map((w) =>
        w === 'custom_range' && prefs.customTimeRange
          ? `${prefs.customTimeRange.startHHMM}–${prefs.customTimeRange.endHHMM}`
          : TIME_WINDOW_BOUNDS[w].shortLabel
      )
      .join(' -> ');
    parts.push(winText);
  } else if (prefs.customTimeRange) {
    parts.push(`${prefs.customTimeRange.startHHMM}–${prefs.customTimeRange.endHHMM}`);
  }

  if (prefs.timeFlexibility === 'fixed_time') {
    parts.push('Fixed Time');
  }

  if (prefs.completionUrgency && prefs.completionUrgency !== 'no_strict_deadline') {
    parts.push(COMPLETION_URGENCY_LABELS[prefs.completionUrgency]);
  }

  if (prefs.mustHappenBeforeTargetId) {
    const name = targetTitleById?.get(prefs.mustHappenBeforeTargetId) || prefs.mustHappenBeforeTargetId;
    parts.push(`Before: ${name}`);
  }

  if (prefs.mustHappenAfterTargetId) {
    const name = targetTitleById?.get(prefs.mustHappenAfterTargetId) || prefs.mustHappenAfterTargetId;
    parts.push(`After: ${name}`);
  }

  return parts.length > 0 ? parts.join(' · ') : 'Flexible defaults';
}
