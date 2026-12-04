import {
  type AvailabilityMode,
  type AvailabilitySource,
  computeDailyCapacitySchedule,
  type DayCapacityStatus,
  isWeekendIsoDateUTC,
  type RecurringWeekdayAvailability,
  subtractMinuteTuples,
} from '../../shared/capacityEngine.ts';
import {
  type BlockedTimeWindow,
  type ClassRoutine,
  type ClassScheduleException,
  computeEffectiveClassSessions,
  type EffectiveClassSession,
  type WeekdayNumber,
} from '../../shared/classRoutine.ts';
import {
  createSeedEnvironmentCategories,
  type EnergyTier,
  type EnvironmentCategory,
  inferEnvironmentIdForTask,
  mapLegacyEnergyToTier,
  resolveSubcategoryForItem,
} from '../../shared/environments.ts';
import {
  addDaysYYYYMMDD,
  doesDateMatchRecurrence,
  evaluateDateEligibilityForScheduling,
  evaluateWeeklyFrequencyAllocation,
  formatRecurrenceSummary,
  getNextMatchingDates,
  getWeekdayFromYYYYMMDD,
  isSubcategoryActiveOnDate,
  mergeRecurrenceWithPreferences,
  type SubcategoryEntity,
  validateRecurrenceConfig,
} from '../../shared/recurrenceEngine.ts';
import {
  checkDeadlineDuringSleep,
  type DaySleepSummary,
  type SleepOverride,
  type SleepScheduleDay,
} from '../../shared/sleepSchedule.ts';
import {
  applyAdaptiveDurationMultiplier,
  type PerformanceProfile,
} from '../../shared/adaptiveLearning.ts';
import {
  allowsLateNightPreDawnSlots,
  classifyTimeWindowFromMinutes,
  type ConflictAlternativeOption,
  type ConflictReasonCode,
  hhmmToMinutesSafe,
  inferTimeBlockFromMinutesShared,
  mapConflictReasonToConditionCode,
  type PreferenceSource,
  resolveEffectivePreferences,
  sanitizeSchedulingPreferences,
  type SchedulingConflictDiagnostic,
  type SchedulingPreferences,
  STANDARD_DAYTIME_END_MIN,
  STANDARD_DAYTIME_START_MIN,
  type StandardConflictConditionCode,
  type TaskScheduleExplanation,
  TIME_WINDOW_BOUNDS,
  type TimeWindowKeyExtended,
  validatePreferenceContradictions,
} from '../../shared/schedulingPreferences.ts';
import type { TargetCategory } from '../../src/types.ts';
import {
  annotateDiagnosticFields,
  buildScheduleAccountingSummary,
  runScheduleIntegrityAudit,
  type ScheduleAccountingSummary,
} from './scheduleIntegrityAudit.ts';

export interface ExternalBusyBlock {
  dayDate: string;
  startTime: string;
  endTime: string;
  title: string;
  durationMinutes: number;
}

export interface TargetDeadlineContext {
  id: string;
  title: string;
  category?: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  unitLabel?: string;
  totalUnits: number;
  completedUnits: number;
  dueDate?: string;
  dueTimeHHMM?: string;
  priority?: string;
  energyRequirement?: EnergyTier;
  selectedDays?: number[];
  schedulingPreferences?: SchedulingPreferences;
}

export interface ProposedTaskInput {
  id?: string;
  sourceTaskId?: string;
  targetId: string;
  dayDate: string;
  title: string;
  category: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  plannedUnits: number;
  unitLabel: string;
  estimatedMinutes: number;
  timeBlock: string;
  scheduledTime?: string;
  aiRationale: string;
  priority?: 'critical' | 'high' | 'medium' | 'low' | string;
  dueDate?: string;
  dueTimeHHMM?: string;
  dependsOnTaskIds?: string[];
  dependsOnTitles?: string[];
  dependencyIndex?: number;
  stepNumber?: number;
  stepTotal?: number;
  energyFit?: 'low' | 'balanced' | 'high' | string;
  energyRequirement?: EnergyTier;
  preferredTimeOfDay?: 'morning' | 'afternoon' | 'evening' | 'any';
  flexibility?: 'fixed' | 'flexible';
  schedulingPreferences?: SchedulingPreferences;
  splittable?: boolean;
  skipAdaptiveMultiplier?: boolean;
  durationSource?:
    | 'explicit_task'
    | 'historical_actual'
    | 'target_subcategory_category_default'
    | 'system_fallback';
}

export interface ExistingScheduledTask {
  id?: string;
  dayDate: string;
  title: string;
  targetId: string;
  category?: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  plannedUnits: number;
  unitLabel?: string;
  estimatedMinutes?: number;
  timeBlock?: string;
  scheduledTime?: string;
  isDone: boolean;
  status?: string;
  locked?: boolean;
  priority?: 'critical' | 'high' | 'medium' | 'low' | string;
  dueDate?: string;
  energyRequirement?: EnergyTier;
  dependsOnTaskIds?: string[];
  preferredTimeOfDay?: 'morning' | 'afternoon' | 'evening' | 'any';
  flexibility?: 'fixed' | 'flexible';
  schedulingPreferences?: SchedulingPreferences;
  aiRationale?: string;
}

export interface ContextBlockGroup {
  id: string;
  dayDate: string;
  environmentCategoryId: string;
  environmentName: string;
  startTime: string;
  endTime: string;
  totalMinutes: number;
  taskTitles: string[];
}

export interface ScheduledBreakBlock {
  dayDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  kind: 'transition_break' | 'recovery_break';
  label: string;
}

export interface ScheduleValidationReport {
  conflictsResolved: number;
  capacityAdjustments: number;
  dependencyReorders: number;
  deadlineWarnings: string[];
  accounting?: ScheduleAccountingSummary;
}

export interface DailyCapacityBreakdown {
  dayDate: string;
  userAvailabilityMinutes: number;
  configuredBudgetMinutes?: number;
  rawAvailabilityMinutes?: number;
  availabilityMode?: AvailabilityMode;
  availabilitySource?: AvailabilitySource;
  sleepMinutes: number;
  windDownMinutes: number;
  wakePrepMinutes: number;
  totalAwakeWindowMinutes: number;
  classMinutes: number;
  fixedCalendarMinutes: number;
  blockedMinutes: number;
  totalNonTaskBlockedMinutes?: number;
  freeAwakeMinutes?: number;
  recoveryBufferMinutes: number;
  lockedTaskMinutes: number;
  availableCapacityMinutes: number;
  scheduledMinutes: number;
  remainingMinutes: number;
  utilizationPercent: number;
  taskCount: number;
  environmentBreakdown: Record<string, number>;
  contextBlocks: ContextBlockGroup[];
  scheduledBreaks: ScheduledBreakBlock[];
  capacityStatus?: DayCapacityStatus;
  zeroCapacityReason?: string;
  status: 'balanced' | 'light' | 'near_limit' | 'unavailable';
}

export interface UnscheduledTaskItem {
  id: string;
  sourceTaskId?: string;
  targetId: string;
  dayDate?: string;
  title: string;
  category: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  estimatedMinutes: number;
  plannedUnits: number;
  unitLabel: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  dueDate?: string;
  isOverdue?: boolean;
  reasonCode?: ConflictReasonCode;
  conditionCode?: StandardConflictConditionCode;
  reason: string;
  blockedByStepTitle?: string;
  rootCauseStepTitle?: string;
  rootCauseConditionCode?: StandardConflictConditionCode;
  dependencyChain?: string[];
}

export interface RebalanceSummary {
  mode: 'plan' | 'rebalance';
  preservedCompletedCount: number;
  preservedLockedCount: number;
  missedTasksConsideredCount: number;
  rescheduledPendingCount: number;
  replacedTaskIds: string[];
}

export interface WeeklyBalanceSummary {
  horizonDays: number;
  totalEstimatedMinutes: number;
  totalScheduledMinutes: number;
  totalUnscheduledMinutes: number;
  totalUserAvailabilityMinutes: number;
  totalSleepMinutes: number;
  totalClassMinutes: number;
  totalFixedCalendarMinutes: number;
  totalBlockedMinutes: number;
  totalRecoveryBufferMinutes: number;
  totalAvailableCapacityMinutes: number;
  totalRemainingCapacityMinutes?: number;
  totalOverloadMinutes?: number;
  overallUtilizationPercent: number;
  utilizationSpreadPercent: number;
  splitTasksCount: number;
  contextSwitchesCount: number;
  dailyBreakdown: DailyCapacityBreakdown[];
  balanceWarnings: string[];
  deadlineInSleepWarnings: string[];
}

export interface ScheduledTaskOutput {
  targetId: string;
  dayDate: string;
  title: string;
  category: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  plannedUnits: number;
  unitLabel: string;
  estimatedMinutes: number;
  timeBlock: string;
  scheduledTime: string;
  endTime?: string;
  aiRationale: string;
  priority?: 'critical' | 'high' | 'medium' | 'low';
  dueDate?: string;
  preferenceCompatibility?: NonNullable<TaskScheduleExplanation['preferenceMatch']>;
  energyRequirement?: EnergyTier;
  preferredTimeOfDay?: 'morning' | 'afternoon' | 'evening' | 'any';
  flexibility?: 'fixed' | 'flexible';
  schedulingPreferences?: SchedulingPreferences;
  scheduleExplanation?: TaskScheduleExplanation;
  sourceTaskId?: string;
  splitGroupId?: string;
  partIndex?: number;
  partTotal?: number;
  parentTaskId?: string;
  contextBlockId?: string;
}

interface ResolvedTimeWindowRange {
  key: TimeWindowKeyExtended;
  startMin: number;
  endMin: number;
  label: string;
}

interface InternalTaskNode {
  internalId: string;
  externalIds: string[];
  sourceTaskId?: string;
  parentTaskId?: string;
  targetId: string;
  preferredDayDate: string;
  assignedDayDate?: string;
  title: string;
  category: string;
  environmentCategoryId: string;
  subcategoryId?: string;
  subcategory?: string;
  matchedCategory?: EnvironmentCategory;
  matchedSubcategory?: SubcategoryEntity;
  plannedUnits: number;
  unitLabel: string;
  estimatedMinutes: number;
  preferredTimeBlock: string;
  preferredScheduledTime: string;
  hasExplicitClockTime: boolean;
  resolvedScheduledTime: string;
  aiRationale: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  dueDate?: string;
  dueTimeHHMM?: string;
  energyFit: 'low' | 'balanced' | 'high';
  energyRequirement: EnergyTier;
  splittable: boolean;
  isMissedCarryover: boolean;
  prereqIds: string[];
  sameDayBeforeTargetIds: string[];
  effectivePrefs: SchedulingPreferences;
  preferenceProvenance: PreferenceSource;
  isFixedTime: boolean;
  orderedWindows: ResolvedTimeWindowRange[];
  scheduleExplanation?: TaskScheduleExplanation;
  splitGroupId?: string;
  partIndex?: number;
  partTotal?: number;
  stepNumber?: number;
  stepTotal?: number;
  contextBlockId?: string;
  invalidDurationReason?: string;
  unscheduledReason?: string;
  unscheduledConflictCode?: ConflictReasonCode;
  unscheduledBlockerTitle?: string;
  unscheduledRootCauseTitle?: string;
  unscheduledRootCauseCode?: StandardConflictConditionCode;
  unscheduledDependencyChain?: string[];
  unscheduledIsOverdue?: boolean;
}

const BLOCK_DEFAULTS: Record<string, string> = {
  morning: '08:30',
  afternoon: '14:30',
  evening: '20:00',
  anytime: '11:30',
};

const ALLOWED_CATEGORIES = new Set([
  'reading',
  'skills',
  'business',
  'civic',
  'personal',
  'health',
]);

const ALLOWED_BLOCKS = new Set(['morning', 'afternoon', 'evening', 'anytime']);

const DAY_START_MIN = 7 * 60;
const DAY_END_MIN = 23 * 60;

export function toMinutes(hhmm: string): number {
  const [hStr, mStr] = String(hhmm || '').split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 9 * 60;
  return Math.max(0, Math.min(24 * 60, h * 60 + m));
}

export function fromMinutes(totalMins: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 55, Math.round(totalMins)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function inferTimeBlockFromMinutes(startMin: number): 'morning' | 'afternoon' | 'evening' {
  return inferTimeBlockFromMinutesShared(startMin);
}

export function isWeekendDate(dayDate: string): boolean {
  return isWeekendIsoDateUTC(dayDate);
}

function normalizePriority(raw?: string): 'critical' | 'high' | 'medium' | 'low' {
  const lower = String(raw || '').trim().toLowerCase();
  if (lower === 'critical') return 'critical';
  if (lower === 'high') return 'high';
  if (lower === 'low') return 'low';
  return 'medium';
}

function priorityScore(priority: 'critical' | 'high' | 'medium' | 'low'): number {
  if (priority === 'critical') return 420;
  if (priority === 'high') return 300;
  if (priority === 'low') return 100;
  return 200;
}

function normalizeTitleKey(targetId: string, title: string): string {
  return `${targetId}::${title.trim().toLowerCase().replace(/\s+/g, ' ')}`;
}

function daysBetween(fromDate: string, toDate: string): number {
  const [fy, fm, fd] = fromDate.split('-').map(Number);
  const [ty, tm, td] = toDate.split('-').map(Number);
  const fMs = Date.UTC(fy || 2026, (fm || 1) - 1, fd || 1);
  const tMs = Date.UTC(ty || 2026, (tm || 1) - 1, td || 1);
  return Math.round((tMs - fMs) / 86400000);
}

export function optimizeWeeklyWorkload(params: {
  proposedTasks: ProposedTaskInput[];
  datesToPlan: string[];
  todayDate: string;
  monthKey: string;
  daysLeftInMonth: number;
  availableMinutes: number;
  weekendMinutes?: number;
  availabilityMode?: AvailabilityMode;
  dailyAvailabilityOverrides?: Record<string, number>;
  recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
  dailyEnergyOverrides?: Record<string, 'low' | 'balanced' | 'high'>;
  energyLevel?: 'low' | 'balanced' | 'high';
  recoveryBufferMinutes?: number;
  mode?: 'plan' | 'rebalance';
  includePendingTasks?: boolean;
  splitLongTasks?: boolean;
  maxSessionMinutes?: number;
  targets: TargetDeadlineContext[];
  existingTasks: ExistingScheduledTask[];
  externalBusyBlocks: ExternalBusyBlock[];
  classSessions?: EffectiveClassSession[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  performanceProfile?: PerformanceProfile | null;
}): {
  tasks: ScheduledTaskOutput[];
  unscheduledTasks: UnscheduledTaskItem[];
  conflictDiagnostics: SchedulingConflictDiagnostic[];
  weeklySummary: WeeklyBalanceSummary;
  validationReport: ScheduleValidationReport;
  rebalanceSummary: RebalanceSummary;
} {
  const mode: 'plan' | 'rebalance' = params.mode === 'rebalance' ? 'rebalance' : 'plan';
  const includePendingTasks = params.includePendingTasks ?? mode === 'rebalance';
  const splitLongTasks = params.splitLongTasks !== false;
  const datesToPlan = Array.from(new Set(params.datesToPlan)).sort();
  const dateIndexMap = new Map(datesToPlan.map((d, i) => [d, i]));
  const validTargetMap = new Map(params.targets.map((t) => [t.id, t]));

  const envCategories =
    params.environmentCategories && params.environmentCategories.length > 0
      ? params.environmentCategories
      : createSeedEnvironmentCategories('system');
  const envCategoryMap = new Map(envCategories.map((c) => [c.id, c]));
  const envNameMap = new Map(envCategories.map((c) => [c.id, c.name]));
  const subcategoriesList = Array.isArray(params.subcategories) ? params.subcategories : [];

  const hasSleepConfig = Boolean(
    (params.sleepSchedules && params.sleepSchedules.length > 0) ||
      (params.sleepOverrides && params.sleepOverrides.length > 0)
  );

  const report: ScheduleValidationReport = {
    conflictsResolved: 0,
    capacityAdjustments: 0,
    dependencyReorders: 0,
    deadlineWarnings: [],
  };

  // 1. Inspect existingTasks: separate completed, locked, and pending tasks eligible for rebalancing
  let preservedCompletedCount = 0;
  let preservedLockedCount = 0;
  let missedTasksConsideredCount = 0;
  const completedSourceIds = new Set<string>();
  const pendingExistingToInclude: ExistingScheduledTask[] = [];
  const replacedTaskIds: string[] = [];

  for (const existing of params.existingTasks ?? []) {
    if (!existing) continue;
    if (existing.status === 'unscheduled' || existing.status === 'cancelled') {
      continue;
    }
    if (existing.isDone || existing.status === 'done') {
      if (existing.id) completedSourceIds.add(existing.id);
      if (dateIndexMap.has(existing.dayDate) || existing.dayDate >= params.todayDate) {
        preservedCompletedCount += 1;
      }
      continue;
    }

    if (existing.locked) {
      preservedLockedCount += 1;
      continue;
    }

    if (includePendingTasks) {
      const isMissed = existing.dayDate < params.todayDate;
      const isInPlannedWindow = dateIndexMap.has(existing.dayDate);
      if (isMissed || isInPlannedWindow) {
        if (isMissed) missedTasksConsideredCount += 1;
        pendingExistingToInclude.push(existing);
      }
    }
  }

  // 2 & 3. Run unified Capacity Engine across datesToPlan (sleep, class, GCal, blocked, recovery, locked tasks)
  const capacityByDay = computeDailyCapacitySchedule({
    dates: datesToPlan,
    availabilityMode: params.availabilityMode,
    availableMinutes: params.availableMinutes,
    weekendMinutes: params.weekendMinutes,
    dailyAvailabilityOverrides: params.dailyAvailabilityOverrides,
    recurringWeeklyAvailability: params.recurringWeeklyAvailability,
    recoveryBufferMinutes: params.recoveryBufferMinutes,
    classSessions: params.classSessions,
    classRoutines: params.classRoutines,
    classExceptions: params.classExceptions,
    externalBusyBlocks: params.externalBusyBlocks,
    blockedWindows: params.blockedWindows,
    sleepSchedules: params.sleepSchedules,
    sleepOverrides: params.sleepOverrides,
    lockedTasks: (params.existingTasks ?? []).filter((t) => Boolean(t?.locked)),
  });

  const sleepSummaries = new Map<string, DaySleepSummary>();
  const externalIntervalsByDay = new Map<string, Array<[number, number]>>();
  const lockedIntervalsByDay = new Map<string, Array<[number, number]>>();
  const sleepIntervalsByDay = new Map<string, Array<[number, number]>>();
  const baseFreeIntervalsByDay = new Map<string, Array<[number, number]>>();
  const availableCapacityByDay = new Map<string, number>();

  for (const d of datesToPlan) {
    const cap = capacityByDay.get(d);
    if (!cap) continue;
    if (cap.sleepSummary) sleepSummaries.set(d, cap.sleepSummary);
    externalIntervalsByDay.set(d, cap.externalBusyIntervals);
    lockedIntervalsByDay.set(d, cap.lockedIntervals);
    sleepIntervalsByDay.set(d, cap.sleepIntervals);
    baseFreeIntervalsByDay.set(
      d,
      subtractMinuteTuples(cap.freeWindowIntervals, cap.lockedIntervals)
    );
    availableCapacityByDay.set(d, cap.availableCapacityMinutes);
  }

  const conflictDiagnostics: SchedulingConflictDiagnostic[] = [];

  const getIsoWeekdayUTC = (dayDate: string): number => {
    const dt = new Date(`${dayDate}T12:00:00Z`);
    return Number.isNaN(dt.getTime()) ? 0 : dt.getUTCDay();
  };

  const buildOrderedWindows = (
    prefs: SchedulingPreferences,
    preferredTimeBlock: string,
    preferredClockHHMM: string,
    hasExplicitClockTime: boolean
  ): ResolvedTimeWindowRange[] => {
    const out: ResolvedTimeWindowRange[] = [];
    const seen = new Set<string>();
    const pushWin = (key: TimeWindowKeyExtended, sMin: number, eMin: number, label: string) => {
      const k = `${key}:${sMin}:${eMin}`;
      if (seen.has(k) || eMin <= sMin) return;
      seen.add(k);
      out.push({ key, startMin: sMin, endMin: eMin, label });
    };

    const prefList = prefs.preferredTimeWindows ?? [];
    for (const w of prefList) {
      if (w === 'custom_range' && prefs.customTimeRange) {
        const s = hhmmToMinutesSafe(prefs.customTimeRange.startHHMM);
        const e = hhmmToMinutesSafe(prefs.customTimeRange.endHHMM);
        if (e > s) {
          pushWin('custom_range', s, e, `${prefs.customTimeRange.startHHMM}–${prefs.customTimeRange.endHHMM}`);
        }
      } else {
        const b = TIME_WINDOW_BOUNDS[w];
        if (b) pushWin(w, b.startMin, b.endMin, b.shortLabel);
      }
    }

    if (out.length === 0 && prefs.customTimeRange) {
      const s = hhmmToMinutesSafe(prefs.customTimeRange.startHHMM);
      const e = hhmmToMinutesSafe(prefs.customTimeRange.endHHMM);
      if (e > s) {
        pushWin('custom_range', s, e, `${prefs.customTimeRange.startHHMM}–${prefs.customTimeRange.endHHMM}`);
      }
    }

    // If fixed_time was chosen with an explicit HH:MM clock time and no broader window, lock close to explicit clock time
    if (out.length === 0 && prefs.timeFlexibility === 'fixed_time' && hasExplicitClockTime) {
      const s = toMinutes(preferredClockHHMM);
      pushWin('custom_range', s, Math.min(24 * 60, s + 720), `Fixed ${preferredClockHHMM}`);
    }

    if (out.length === 0) {
      if (preferredTimeBlock === 'morning') {
        const b = TIME_WINDOW_BOUNDS.morning;
        pushWin('morning', b.startMin, b.endMin, b.shortLabel);
      } else if (preferredTimeBlock === 'afternoon') {
        const b = TIME_WINDOW_BOUNDS.afternoon;
        pushWin('afternoon', b.startMin, b.endMin, b.shortLabel);
      } else if (preferredTimeBlock === 'evening') {
        const b = TIME_WINDOW_BOUNDS.evening;
        pushWin('evening', b.startMin, b.endMin, b.shortLabel);
      } else {
        const b = TIME_WINDOW_BOUNDS.anytime;
        pushWin('anytime', b.startMin, b.endMin, b.shortLabel);
      }
    }

    return out;
  };

  const formatWindowBoundsLabel = (prefs: SchedulingPreferences, windows: ResolvedTimeWindowRange[]): string => {
    if (windows.length > 0) return windows[0].label;
    if (prefs.customTimeRange) return `${prefs.customTimeRange.startHHMM}–${prefs.customTimeRange.endHHMM}`;
    return 'Anytime';
  };

  const inspectSlotBlockers = (dayDate: string, startMin: number, durationMinutes: number): {
    reasonCode: ConflictReasonCode;
    blockingTitle?: string;
    detail: string;
  } => {
    const endMin = startMin + durationMinutes;
    const sleepHit = (sleepIntervalsByDay.get(dayDate) ?? []).find(([bs, be]) => startMin < be && bs < endMin);
    if (sleepHit) {
      const sleepSum = sleepSummaries.get(dayDate);
      const pMatch = sleepSum?.protectedIntervals.find(
        (p) => p.startMinutes < endMin && startMin < p.endMinutes
      );
      return {
        reasonCode: 'sleep_protected_overlap',
        blockingTitle: pMatch?.label || 'Protected Sleep / Wind-down',
        detail: `overlaps ${pMatch?.label || 'sleep/recovery boundary'} (${fromMinutes(sleepHit[0])}–${fromMinutes(sleepHit[1])})`,
      };
    }

    const resolvedClasses =
      params.classSessions && params.classSessions.length > 0
        ? params.classSessions
        : params.classRoutines && params.classRoutines.length > 0
        ? computeEffectiveClassSessions({
            routines: params.classRoutines,
            exceptions: params.classExceptions ?? [],
            dates: datesToPlan,
            includeCancelled: false,
          })
        : [];
    const classMatches = resolvedClasses.filter((s) => s.date === dayDate && !s.isCancelled);
    for (const cls of classMatches) {
      const cs = toMinutes(cls.blockedStartTime);
      const ce = toMinutes(cls.blockedEndTime || cls.classEndTime);
      if (startMin < ce && cs < endMin) {
        return {
          reasonCode: 'class_overlap',
          blockingTitle: `${cls.courseCode || cls.courseName} (${cls.blockedStartTime}–${cls.blockedEndTime || cls.classEndTime})`,
          detail: `overlaps university class ${cls.courseCode || cls.courseName} (${cls.blockedStartTime}–${cls.blockedEndTime || cls.classEndTime})`,
        };
      }
    }

    for (const cal of params.externalBusyBlocks ?? []) {
      if (cal.dayDate !== dayDate) continue;
      const cs = toMinutes(cal.startTime);
      const ce = toMinutes(cal.endTime);
      if (startMin < ce && cs < endMin) {
        return {
          reasonCode: 'google_calendar_overlap',
          blockingTitle: `${cal.title} (${cal.startTime}–${cal.endTime})`,
          detail: `overlaps Google Calendar event "${cal.title}" (${cal.startTime}–${cal.endTime})`,
        };
      }
    }

    return {
      reasonCode: 'insufficient_daily_capacity',
      detail: 'no non-overlapping slot available inside the requested time bounds',
    };
  };

  const getMaxContiguousIntervalMinutes = (intervals: Array<[number, number]>): number =>
    intervals.reduce((max, [s, e]) => Math.max(max, Math.max(0, e - s)), 0);

  const sortDayNodesTopologically = (dayNodes: InternalTaskNode[]): InternalTaskNode[] => {
    if (dayNodes.length <= 1) return [...dayNodes];
    const dayNodeSet = new Set(dayNodes.map((n) => n.internalId));
    const dayTargetIds = new Set(dayNodes.map((n) => n.targetId));
    const localPlaced = new Set<string>();
    const placedTargets = new Set<string>();
    const ordered: InternalTaskNode[] = [];
    let lastEnvId: string | null = null;

    while (ordered.length < dayNodes.length) {
      const nextReady = dayNodes
        .filter((n) => {
          if (localPlaced.has(n.internalId)) return false;
          const prereqsOk = n.prereqIds.every((pid) => !dayNodeSet.has(pid) || localPlaced.has(pid));
          if (!prereqsOk) return false;
          // Respect same-day target ordering if another target must execute first on this day
          const waitingOnSameDayTarget = n.sameDayBeforeTargetIds.some(
            (reqTargetId) =>
              dayTargetIds.has(reqTargetId) &&
              dayNodes.some(
                (other) => other.targetId === reqTargetId && !localPlaced.has(other.internalId)
              )
          );
          return !waitingOnSameDayTarget;
        })
        .sort((a, b) => {
          // Fixed-time tasks get slotted around their anchors cleanly first
          if (a.isFixedTime !== b.isFixedTime) return a.isFixedTime ? -1 : 1;
          const pa = priorityScore(a.priority);
          const pb = priorityScore(b.priority);
          if (pa !== pb) return pb - pa;
          const aEnvMatch = lastEnvId && a.environmentCategoryId === lastEnvId ? 0 : 1;
          const bEnvMatch = lastEnvId && b.environmentCategoryId === lastEnvId ? 0 : 1;
          if (aEnvMatch !== bEnvMatch) return aEnvMatch - bEnvMatch;
          const aFirstWin = a.orderedWindows[0]?.startMin ?? toMinutes(a.preferredScheduledTime);
          const bFirstWin = b.orderedWindows[0]?.startMin ?? toMinutes(b.preferredScheduledTime);
          return aFirstWin - bFirstWin;
        });

      const picked =
        nextReady[0] ?? dayNodes.find((n) => !localPlaced.has(n.internalId))!;
      localPlaced.add(picked.internalId);
      placedTargets.add(picked.targetId);
      ordered.push(picked);
      lastEnvId = picked.environmentCategoryId;
    }
    return ordered;
  };

  const findStartInIntervals = (paramsSlot: {
    intervals: Array<[number, number]>;
    durationMinutes: number;
    minStart: number;
    winStartMin: number;
    winEndMin: number;
    exactFixedClockMin?: number;
  }): number => {
    const { intervals, durationMinutes, minStart, winStartMin, winEndMin, exactFixedClockMin } = paramsSlot;
    if (typeof exactFixedClockMin === 'number') {
      const targetStart = exactFixedClockMin;
      const targetEnd = targetStart + durationMinutes;
      if (targetStart >= minStart && targetStart >= winStartMin && targetEnd <= winEndMin) {
        const fitsExact = intervals.some(([s, e]) => s <= targetStart && targetEnd <= e);
        if (fitsExact) return targetStart;
      }
      return -1;
    }
    for (const [s, e] of intervals) {
      const candidateStart = Math.max(s, minStart, winStartMin);
      const effectiveEnd = Math.min(e, winEndMin);
      if (candidateStart + durationMinutes <= effectiveEnd) {
        return candidateStart;
      }
    }
    return -1;
  };

  const getNodeDayBounds = (
    dayDate: string,
    task: InternalTaskNode
  ): { nodeMinBound: number; nodeMaxBound: number } => {
    const daySleepSum = sleepSummaries.get(dayDate);
    const rawMinBound =
      daySleepSum && daySleepSum.freeAwakeIntervals.length > 0
        ? Math.max(0, daySleepSum.freeAwakeIntervals[0].startMinutes)
        : DAY_START_MIN;
    const rawMaxBound =
      daySleepSum && daySleepSum.freeAwakeIntervals.length > 0
        ? Math.min(1440, daySleepSum.freeAwakeIntervals[daySleepSum.freeAwakeIntervals.length - 1].endMinutes)
        : DAY_END_MIN;
    const allowPreDawn = allowsLateNightPreDawnSlots(task.effectivePrefs);
    const hasExplicitNightRange =
      Boolean(task.effectivePrefs.customTimeRange) ||
      Boolean(task.orderedWindows.some((w) => w.key === 'night' || w.key === 'custom_range'));
    const nodeMinBound = allowPreDawn
      ? rawMinBound
      : Math.max(rawMinBound, STANDARD_DAYTIME_START_MIN);
    const nodeMaxBound = hasExplicitNightRange
      ? rawMaxBound
      : Math.min(rawMaxBound, Math.max(DAY_END_MIN, STANDARD_DAYTIME_END_MIN));
    return { nodeMinBound, nodeMaxBound };
  };

  const packDayNodesEarliest = (
    dayDate: string,
    dayNodes: InternalTaskNode[]
  ): {
    fits: boolean;
    failedNode?: InternalTaskNode;
    failedReasonCode?: ConflictReasonCode;
    failedBlockerTitle?: string;
    placed: Array<{ node: InternalTaskNode; startMin: number; endMin: number; matchedWindowKey?: TimeWindowKeyExtended }>;
    remainingFree: Array<[number, number]>;
  } => {
    let remainingFree = [...(baseFreeIntervalsByDay.get(dayDate) ?? [])];
    if (dayNodes.length === 0) {
      return { fits: true, placed: [], remainingFree };
    }
    const ordered = sortDayNodesTopologically(dayNodes);
    const placed: Array<{
      node: InternalTaskNode;
      startMin: number;
      endMin: number;
      matchedWindowKey?: TimeWindowKeyExtended;
    }> = [];
    const endById = new Map<string, number>();
    const endByTargetId = new Map<string, number>();
    let prevEndMin = -1;
    let prevEnvId: string | null = null;
    let consecutiveFocusMins = 0;

    for (const task of ordered) {
      const { nodeMinBound, nodeMaxBound } = getNodeDayBounds(dayDate, task);
      const isEnvSwitch = prevEnvId !== null && prevEnvId !== task.environmentCategoryId;
      const autoBreak =
        prevEndMin > 0 && (consecutiveFocusMins >= 90 || isEnvSwitch) ? 10 : 0;

      let minStart = nodeMinBound;
      if (prevEndMin > 0 && autoBreak > 0) {
        minStart = Math.max(minStart, prevEndMin + autoBreak);
      }
      for (const pid of task.prereqIds) {
        const pEnd = endById.get(pid);
        if (typeof pEnd === 'number' && pEnd > minStart) {
          minStart = pEnd;
        }
      }
      for (const reqTgtId of task.sameDayBeforeTargetIds) {
        const tEnd = endByTargetId.get(reqTgtId);
        if (typeof tEnd === 'number' && tEnd > minStart) {
          minStart = tEnd;
        }
      }

      let chosenStart = -1;
      let matchedWindowKey: TimeWindowKeyExtended | undefined;

      // Try user's ordered preferred time windows
      for (const win of task.orderedWindows) {
        const exactClock =
          task.isFixedTime &&
          task.hasExplicitClockTime &&
          win.key === 'custom_range' &&
          !task.effectivePrefs.customTimeRange
            ? toMinutes(task.preferredScheduledTime)
            : undefined;
        const foundStart = findStartInIntervals({
          intervals: remainingFree,
          durationMinutes: task.estimatedMinutes,
          minStart,
          winStartMin: Math.max(nodeMinBound, win.startMin),
          winEndMin: Math.min(nodeMaxBound, win.endMin),
          exactFixedClockMin: exactClock,
        });
        if (foundStart >= 0) {
          chosenStart = foundStart;
          matchedWindowKey = win.key;
          break;
        }
      }

      // If fixed_time, NEVER fall outside preferred windows / fixed anchor!
      // For flexible/preferred tasks, ONLY fall back within standard awake daytime bounds (never 00:00–04:59 unless opted in)
      if (chosenStart < 0 && !task.isFixedTime) {
        chosenStart = findStartInIntervals({
          intervals: remainingFree,
          durationMinutes: task.estimatedMinutes,
          minStart,
          winStartMin: nodeMinBound,
          winEndMin: nodeMaxBound,
        });
      }

      // Retry once without speculative 10m transition break if tight day packing fits directly
      if (chosenStart < 0 && !task.isFixedTime && autoBreak > 0) {
        let hardMinStart = nodeMinBound;
        for (const pid of task.prereqIds) {
          const pEnd = endById.get(pid);
          if (typeof pEnd === 'number' && pEnd > hardMinStart) hardMinStart = pEnd;
        }
        for (const reqTgtId of task.sameDayBeforeTargetIds) {
          const tEnd = endByTargetId.get(reqTgtId);
          if (typeof tEnd === 'number' && tEnd > hardMinStart) hardMinStart = tEnd;
        }
        chosenStart = findStartInIntervals({
          intervals: remainingFree,
          durationMinutes: task.estimatedMinutes,
          minStart: hardMinStart,
          winStartMin: nodeMinBound,
          winEndMin: nodeMaxBound,
        });
      }

      if (chosenStart < 0) {
        const firstWin = task.orderedWindows[0];
        const inspectAt = firstWin
          ? Math.max(nodeMinBound, firstWin.startMin)
          : toMinutes(task.preferredScheduledTime);
        const blocker = inspectSlotBlockers(dayDate, inspectAt, task.estimatedMinutes);
        return {
          fits: false,
          failedNode: task,
          failedReasonCode: task.isFixedTime
            ? blocker.reasonCode === 'insufficient_daily_capacity'
              ? 'fixed_time_unavailable'
              : blocker.reasonCode
            : blocker.reasonCode,
          failedBlockerTitle: blocker.blockingTitle,
          placed: [],
          remainingFree,
        };
      }

      const chosenEnd = chosenStart + task.estimatedMinutes;
      const breakMins = task.effectivePrefs.requiredBreakMinutes ?? 0;
      placed.push({ node: task, startMin: chosenStart, endMin: chosenEnd, matchedWindowKey });
      endById.set(task.internalId, chosenEnd + breakMins);
      endByTargetId.set(
        task.targetId,
        Math.max(endByTargetId.get(task.targetId) ?? 0, chosenEnd + breakMins)
      );
      if (prevEndMin > 0 && chosenStart - prevEndMin >= 10) {
        consecutiveFocusMins = 0;
      }
      consecutiveFocusMins += task.estimatedMinutes;
      prevEndMin = chosenEnd;
      prevEnvId = task.environmentCategoryId;
      remainingFree = subtractMinuteTuples(remainingFree, [
        [chosenStart, Math.min(1440, chosenEnd + breakMins)],
      ]);
    }

    return { fits: true, placed, remainingFree };
  };

  const canPackDayTasks = (dayDate: string, candidateTasks: InternalTaskNode[]): boolean =>
    packDayNodesEarliest(dayDate, candidateTasks).fits;

  // 4. Normalize proposed tasks + inject missed/pending tasks in rebalance mode (deduplicating carefully)
  const nodes: InternalTaskNode[] = [];
  const externalIdToInternal = new Map<string, string>();
  const titleKeySet = new Set<string>();
  const sourceIdSet = new Set<string>();

  const sanitizedProposed = params.proposedTasks.filter((task) => {
    if (!task) return false;
    if (validTargetMap.has(task.targetId)) return true;
    // Allow 'general' tasks when rebalancing existing general tasks
    return task.targetId === 'general';
  });

  // Pre-flight validation of target scheduling preferences for contradictions
  for (const tgt of params.targets) {
    const tgtPrefs = sanitizeSchedulingPreferences(tgt.schedulingPreferences);
    if (!tgtPrefs) continue;
    const contradictions = validatePreferenceContradictions(tgtPrefs, {
      selfTargetId: tgt.id,
      otherTargets: params.targets,
      dailyCapacityMinutes: params.availableMinutes,
    }).filter((c) => c.severity === 'error');
    for (const issue of contradictions) {
      conflictDiagnostics.push({
        id: `diag_pref_${tgt.id}_${issue.code}`,
        targetId: tgt.id,
        title: tgt.title,
        reasonCode: 'impossible_constraint',
        severity: 'error',
        explanation: issue.message,
        alternatives: [
          {
            actionType: 'adjust_deadline',
            label: 'Relax conflicting target rule',
            description: `Edit target "${tgt.title}" preferences to resolve: ${issue.message}`,
          },
        ],
      });
      report.deadlineWarnings.push(`${tgt.title}: ${issue.message}`);
    }
  }

  // Helper to resolve urgency-clamped deadline & effective scheduling preferences
  const horizonEndDate = datesToPlan[datesToPlan.length - 1] ?? params.todayDate;
  const resolveNodePrefs = (opts: {
    envCat?: EnvironmentCategory;
    subcat?: SubcategoryEntity;
    parent?: TargetDeadlineContext;
    taskPrefs?: SchedulingPreferences;
    preferredTimeBlock: string;
    preferredClockHHMM: string;
    hasExplicitClockTime: boolean;
    legacyPreferredTimeOfDay?: 'morning' | 'afternoon' | 'evening' | 'any';
    legacyFlexibility?: 'fixed' | 'flexible';
    explicitDueDate?: string;
  }) => {
    const mergedSubcatPrefs = opts.subcat
      ? mergeRecurrenceWithPreferences(opts.subcat.schedulingPreferences, opts.subcat)
      : undefined;
    const resolved = resolveEffectivePreferences({
      categoryPreferences: opts.envCat?.defaultSchedulingPreferences,
      subcategoryPreferences: mergedSubcatPrefs,
      targetPreferences: opts.parent?.schedulingPreferences,
      targetSelectedDays: opts.parent?.selectedDays,
      taskPreferences: opts.taskPrefs,
      legacyPreferredTimeOfDay: opts.legacyPreferredTimeOfDay,
      legacyFlexibility: opts.legacyFlexibility,
    });
    const eff = resolved.effective;
    const orderedWindows = buildOrderedWindows(
      eff,
      opts.preferredTimeBlock,
      opts.preferredClockHHMM,
      opts.hasExplicitClockTime
    );

    let effectiveDue = opts.explicitDueDate || opts.parent?.dueDate;
    if (eff.deadlineDate && (!effectiveDue || eff.deadlineDate < effectiveDue)) {
      effectiveDue = eff.deadlineDate;
    }
    if (opts.subcat?.endDate && (!effectiveDue || opts.subcat.endDate < effectiveDue)) {
      effectiveDue = opts.subcat.endDate;
    }
    if (eff.completionUrgency === 'must_finish_today') {
      if (!effectiveDue || params.todayDate < effectiveDue) {
        effectiveDue = params.todayDate;
      }
    } else if (eff.completionUrgency === 'must_finish_this_week') {
      const weekEnd = datesToPlan[Math.min(6, datesToPlan.length - 1)] ?? horizonEndDate;
      if (!effectiveDue || weekEnd < effectiveDue) {
        effectiveDue = weekEnd;
      }
    }

    const isFixedTime = eff.timeFlexibility === 'fixed_time';
    return {
      effectivePrefs: eff,
      provenance: resolved.provenance,
      orderedWindows,
      effectiveDueDate: effectiveDue,
      isFixedTime,
    };
  };

  for (let i = 0; i < sanitizedProposed.length; i++) {
    const task = sanitizedProposed[i];
    const parent = validTargetMap.get(task.targetId);
    const internalId = `prop_${i}`;
    const safeCategory = ALLOWED_CATEGORIES.has(task.category)
      ? task.category
      : parent?.category && ALLOWED_CATEGORIES.has(parent.category)
      ? parent.category
      : 'personal';
    const safeBlock = ALLOWED_BLOCKS.has(task.timeBlock) ? task.timeBlock : 'anytime';
    const preferredDayDate = dateIndexMap.has(task.dayDate) ? task.dayDate : datesToPlan[0];
    const rawTime = String(task.scheduledTime || '').trim();
    const hasExplicitClockTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawTime);
    const safeTime = hasExplicitClockTime
      ? rawTime
      : BLOCK_DEFAULTS[safeBlock] || '09:00';

    const title = String(task.title || parent?.title || 'Focused Step').slice(0, 190);
    const initialEnvId = inferEnvironmentIdForTask({
      environmentCategoryId: task.environmentCategoryId || parent?.environmentCategoryId,
      category: safeCategory,
      title,
    });
    const matchedSubcat = resolveSubcategoryForItem({
      subcategoryId: task.subcategoryId || parent?.subcategoryId,
      subcategoryName: task.subcategory || parent?.subcategory,
      categoryId: initialEnvId,
      subcategories: subcategoriesList,
    });
    const environmentCategoryId =
      task.environmentCategoryId ||
      parent?.environmentCategoryId ||
      matchedSubcat?.categoryId ||
      initialEnvId;
    const matchedCategory = envCategoryMap.get(environmentCategoryId);

    const prefBundle = resolveNodePrefs({
      envCat: matchedCategory,
      subcat: matchedSubcat,
      parent,
      taskPrefs: task.schedulingPreferences,
      preferredTimeBlock: safeBlock,
      preferredClockHHMM: safeTime,
      hasExplicitClockTime,
      legacyPreferredTimeOfDay: task.preferredTimeOfDay,
      legacyFlexibility: task.flexibility,
      explicitDueDate: task.dueDate,
    });

    const rawEstMinutes = task.estimatedMinutes;
    const hasExplicitInvalidDuration =
      typeof rawEstMinutes === 'number' &&
      (!Number.isFinite(rawEstMinutes) || rawEstMinutes <= 0 || rawEstMinutes > 720);
    const invalidDurationReason = hasExplicitInvalidDuration
      ? `Task "${title}" has an invalid duration (${String(rawEstMinutes)} minutes). Valid durations are 1–720 minutes.`
      : undefined;

    const baseSafeMinutes = Math.min(
      720,
      Math.max(
        5,
        Math.round(Number(rawEstMinutes) || matchedCategory?.defaultSessionMinutes || 30)
      )
    );
    const safeMinutes =
      !task.sourceTaskId &&
      !task.skipAdaptiveMultiplier &&
      params.performanceProfile &&
      !prefBundle.isFixedTime
        ? applyAdaptiveDurationMultiplier({
            estimatedMinutes: baseSafeMinutes,
            category: safeCategory as TargetCategory,
            profile: params.performanceProfile,
          }).adjustedMinutes
        : baseSafeMinutes;
    const safeUnits = Math.min(10000, Math.max(0, Number(task.plannedUnits) || 0));

    const priority = normalizePriority(
      task.priority || parent?.priority || matchedSubcat?.priority
    );
    const dueTimeHHMM = task.dueTimeHHMM || parent?.dueTimeHHMM;
    const energyFit =
      task.energyFit === 'low' || task.energyFit === 'high'
        ? task.energyFit
        : safeMinutes >= 90
        ? 'high'
        : 'balanced';
    const energyRequirement: EnergyTier =
      task.energyRequirement ||
      parent?.energyRequirement ||
      matchedCategory?.defaultEnergyTier ||
      mapLegacyEnergyToTier(energyFit);

    const extIds: string[] = [];
    if (task.id) extIds.push(task.id);
    if (task.sourceTaskId) {
      extIds.push(task.sourceTaskId);
      sourceIdSet.add(task.sourceTaskId);
    }
    for (const eid of extIds) externalIdToInternal.set(eid, internalId);
    titleKeySet.add(normalizeTitleKey(task.targetId, title));

    nodes.push({
      internalId,
      externalIds: extIds,
      sourceTaskId: task.sourceTaskId,
      targetId: task.targetId,
      preferredDayDate,
      title,
      category: safeCategory,
      environmentCategoryId,
      subcategoryId: matchedSubcat?.id ?? (task.subcategoryId || parent?.subcategoryId),
      subcategory: matchedSubcat?.name ?? (task.subcategory || parent?.subcategory),
      matchedCategory,
      matchedSubcategory: matchedSubcat,
      plannedUnits: safeUnits,
      unitLabel: String(task.unitLabel || parent?.unitLabel || 'step').slice(0, 38),
      estimatedMinutes: safeMinutes,
      preferredTimeBlock: safeBlock,
      preferredScheduledTime: safeTime,
      hasExplicitClockTime,
      resolvedScheduledTime: safeTime,
      aiRationale: String(task.aiRationale || '').slice(0, 380),
      priority,
      dueDate: prefBundle.effectiveDueDate,
      dueTimeHHMM,
      energyFit,
      energyRequirement,
      splittable: task.splittable !== false && !prefBundle.isFixedTime,
      isMissedCarryover: false,
      prereqIds: [],
      sameDayBeforeTargetIds: [],
      effectivePrefs: prefBundle.effectivePrefs,
      preferenceProvenance: prefBundle.provenance,
      isFixedTime: prefBundle.isFixedTime,
      orderedWindows: prefBundle.orderedWindows,
      ...(typeof task.stepNumber === 'number' ? { stepNumber: task.stepNumber } : {}),
      ...(typeof task.stepTotal === 'number' ? { stepTotal: task.stepTotal } : {}),
      ...(invalidDurationReason ? { invalidDurationReason } : {}),
    });
  }

  // Resolve dependencyIndex & dependsOnTaskIds on proposed tasks
  for (let i = 0; i < sanitizedProposed.length; i++) {
    const raw = sanitizedProposed[i];
    const node = nodes[i];
    if (
      typeof raw.dependencyIndex === 'number' &&
      raw.dependencyIndex >= 0 &&
      raw.dependencyIndex < nodes.length &&
      raw.dependencyIndex !== i
    ) {
      node.prereqIds.push(nodes[raw.dependencyIndex].internalId);
    }
    if (Array.isArray(raw.dependsOnTaskIds)) {
      for (const depId of raw.dependsOnTaskIds) {
        const mapped = externalIdToInternal.get(depId);
        if (mapped && mapped !== node.internalId && !node.prereqIds.includes(mapped)) {
          node.prereqIds.push(mapped);
        }
      }
    }
  }

  // Merge pending / missed existing tasks during rebalance (without duplicating AI-included tasks)
  const pendingStartIndex = nodes.length;
  for (let i = 0; i < pendingExistingToInclude.length; i++) {
    const ex = pendingExistingToInclude[i];
    if (ex.id) replacedTaskIds.push(ex.id);

    const key = normalizeTitleKey(ex.targetId, ex.title);
    if ((ex.id && sourceIdSet.has(ex.id)) || titleKeySet.has(key)) {
      continue;
    }

    const parent = validTargetMap.get(ex.targetId);
    const isMissed = ex.dayDate < params.todayDate;
    const rawExMinutes = ex.estimatedMinutes;
    const exInvalidDuration =
      typeof rawExMinutes === 'number' &&
      (!Number.isFinite(rawExMinutes) || rawExMinutes <= 0 || rawExMinutes > 720)
        ? `Pending task "${ex.title}" has an invalid duration (${String(rawExMinutes)} minutes).`
        : undefined;
    const safeMinutes = Math.min(720, Math.max(5, Math.round(Number(rawExMinutes) || 30)));
    const safeBlock = ex.timeBlock && ALLOWED_BLOCKS.has(ex.timeBlock) ? ex.timeBlock : 'anytime';
    const rawTime = String(ex.scheduledTime || '').trim();
    const hasExplicitClockTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawTime);
    const safeTime = hasExplicitClockTime
      ? rawTime
      : BLOCK_DEFAULTS[safeBlock] || '09:00';

    const resolvedCat =
      ex.category && ALLOWED_CATEGORIES.has(ex.category)
        ? ex.category
        : parent?.category && ALLOWED_CATEGORIES.has(parent.category)
        ? parent.category
        : 'personal';
    const initialEnv = inferEnvironmentIdForTask({
      environmentCategoryId: ex.environmentCategoryId || parent?.environmentCategoryId,
      category: resolvedCat,
      title: ex.title,
    });
    const matchedSubcat = resolveSubcategoryForItem({
      subcategoryId: ex.subcategoryId || parent?.subcategoryId,
      subcategoryName: ex.subcategory || parent?.subcategory,
      categoryId: initialEnv,
      subcategories: subcategoriesList,
    });
    const resolvedEnv =
      ex.environmentCategoryId ||
      parent?.environmentCategoryId ||
      matchedSubcat?.categoryId ||
      initialEnv;
    const matchedCategory = envCategoryMap.get(resolvedEnv);

    const prefBundle = resolveNodePrefs({
      envCat: matchedCategory,
      subcat: matchedSubcat,
      parent,
      taskPrefs: ex.schedulingPreferences,
      preferredTimeBlock: safeBlock,
      preferredClockHHMM: safeTime,
      hasExplicitClockTime,
      legacyPreferredTimeOfDay: ex.preferredTimeOfDay,
      legacyFlexibility: ex.flexibility,
      explicitDueDate: ex.dueDate,
    });

    const internalId = `rebal_${i}`;
    if (ex.id) externalIdToInternal.set(ex.id, internalId);
    titleKeySet.add(key);

    const resolvedEnergyReq: EnergyTier =
      ex.energyRequirement ||
      parent?.energyRequirement ||
      matchedCategory?.defaultEnergyTier ||
      (safeMinutes >= 90 ? 'deep_focus' : 'moderate_focus');

    nodes.push({
      internalId,
      externalIds: ex.id ? [ex.id] : [],
      sourceTaskId: ex.id,
      targetId: ex.targetId || 'general',
      preferredDayDate: dateIndexMap.has(ex.dayDate) ? ex.dayDate : datesToPlan[0],
      title: String(ex.title).slice(0, 190),
      category: resolvedCat,
      environmentCategoryId: resolvedEnv,
      subcategoryId: matchedSubcat?.id ?? (ex.subcategoryId || parent?.subcategoryId),
      subcategory: matchedSubcat?.name ?? (ex.subcategory || parent?.subcategory),
      matchedCategory,
      matchedSubcategory: matchedSubcat,
      plannedUnits: Math.min(10000, Math.max(0, Number(ex.plannedUnits) || 0)),
      unitLabel: String(ex.unitLabel || parent?.unitLabel || 'step').slice(0, 38),
      estimatedMinutes: safeMinutes,
      preferredTimeBlock: safeBlock,
      preferredScheduledTime: safeTime,
      hasExplicitClockTime,
      resolvedScheduledTime: safeTime,
      aiRationale:
        ex.aiRationale ||
        (isMissed
          ? 'Rescheduled from an earlier missed block to match your updated weekly capacity.'
          : 'Rebalanced across remaining weekly capacity.'),
      priority: normalizePriority(ex.priority || parent?.priority || matchedSubcat?.priority),
      dueDate: prefBundle.effectiveDueDate,
      dueTimeHHMM: parent?.dueTimeHHMM,
      energyFit: safeMinutes >= 90 ? 'high' : 'balanced',
      energyRequirement: resolvedEnergyReq,
      splittable: !prefBundle.isFixedTime,
      isMissedCarryover: isMissed,
      prereqIds: [],
      sameDayBeforeTargetIds: [],
      effectivePrefs: prefBundle.effectivePrefs,
      preferenceProvenance: prefBundle.provenance,
      isFixedTime: prefBundle.isFixedTime,
      orderedWindows: prefBundle.orderedWindows,
      ...(exInvalidDuration ? { invalidDurationReason: exInvalidDuration } : {}),
    });
  }

  // Resolve dependsOnTaskIds on merged existing tasks
  for (let i = pendingStartIndex; i < nodes.length; i++) {
    const node = nodes[i];
    const ex = pendingExistingToInclude.find((item) => item.id && item.id === node.sourceTaskId);
    if (ex && Array.isArray(ex.dependsOnTaskIds)) {
      for (const depId of ex.dependsOnTaskIds) {
        const mapped = externalIdToInternal.get(depId);
        if (mapped && mapped !== node.internalId && !node.prereqIds.includes(mapped)) {
          node.prereqIds.push(mapped);
        }
      }
    }
  }

  // Synthesize Target Execution Ordering (`mustHappenBeforeTargetId` / `mustHappenAfterTargetId`)
  // Target edge A -> B means Target A must happen before Target B
  const targetPrereqsMap = new Map<string, Set<string>>(); // B -> Set(A)
  const addTargetEdge = (firstTargetId: string, secondTargetId: string) => {
    if (!firstTargetId || !secondTargetId || firstTargetId === secondTargetId) return;
    const set = targetPrereqsMap.get(secondTargetId) ?? new Set<string>();
    set.add(firstTargetId);
    targetPrereqsMap.set(secondTargetId, set);
  };
  for (const tgt of params.targets) {
    const p = tgt.schedulingPreferences;
    if (p?.mustHappenBeforeTargetId) addTargetEdge(tgt.id, p.mustHappenBeforeTargetId);
    if (p?.mustHappenAfterTargetId) addTargetEdge(p.mustHappenAfterTargetId, tgt.id);
  }
  const nodesByTarget = new Map<string, InternalTaskNode[]>();
  for (const n of nodes) {
    const arr = nodesByTarget.get(n.targetId) ?? [];
    arr.push(n);
    nodesByTarget.set(n.targetId, arr);
  }
  for (const [secondTargetId, firstTargetIds] of targetPrereqsMap.entries()) {
    const secondNodes = nodesByTarget.get(secondTargetId) ?? [];
    for (const firstTargetId of firstTargetIds) {
      const firstNodes = nodesByTarget.get(firstTargetId) ?? [];
      for (const sNode of secondNodes) {
        if (!sNode.sameDayBeforeTargetIds.includes(firstTargetId)) {
          sNode.sameDayBeforeTargetIds.push(firstTargetId);
        }
        // When the upstream target is a single-outcome milestone (1 node or non-recurring), bind strict prereq edge
        const isFirstRecurring =
          firstNodes.length > 1 &&
          (firstNodes[0].effectivePrefs.workFrequency === 'daily' ||
            firstNodes[0].effectivePrefs.mustHappenDaily ||
            firstNodes[0].effectivePrefs.workFrequency === 'selected_days');
        if (!isFirstRecurring && firstNodes.length > 0) {
          for (const fNode of firstNodes) {
            if (fNode.internalId !== sNode.internalId && !sNode.prereqIds.includes(fNode.internalId)) {
              sNode.prereqIds.push(fNode.internalId);
            }
          }
        }
      }
    }
  }

  const rescheduledPendingCount = nodes.filter((n) => n.sourceTaskId !== undefined).length;

  // 5. Split long tasks into sequential sessions ONLY when necessary to fit max day capacity or smooth uneven capacity
  const maxDayCapacity = Math.max(0, ...datesToPlan.map((d) => availableCapacityByDay.get(d) ?? 0));
  const maxSessionLimit = Math.max(
    45,
    Math.min(180, params.maxSessionMinutes ?? Math.max(90, Math.min(120, maxDayCapacity || 90)))
  );

  let splitTasksCount = 0;
  const expandedNodes: InternalTaskNode[] = [];
  const replacementLastId = new Map<string, string>();
  const replacementFirstId = new Map<string, string>();

  const stripPartSuffix = (rawTitle: string): string =>
    rawTitle.replace(/\s*\(Part\s+\d+\/\d+\)\s*$/i, '').trim();

  const splitUnitsConservatively = (totalUnits: number, weights: number[]): number[] => {
    const safeTotal = Math.max(0, Math.round(totalUnits));
    const weightSum = weights.reduce((s, w) => s + Math.max(1, w), 0) || 1;
    const result: number[] = [];
    let rem = safeTotal;
    for (let i = 0; i < weights.length; i++) {
      if (i === weights.length - 1) {
        result.push(rem);
      } else {
        const share = Math.max(0, Math.min(rem, Math.round((safeTotal * Math.max(1, weights[i])) / weightSum)));
        result.push(share);
        rem = Math.max(0, rem - share);
      }
    }
    return result;
  };

  const isDayAllowedForPrefs = (
    prefs: SchedulingPreferences,
    dueDate: string | undefined,
    dayDate: string,
    envCat?: EnvironmentCategory,
    subcat?: SubcategoryEntity
  ): boolean =>
    evaluateDateEligibilityForScheduling({
      dayDate,
      effectivePrefs: prefs,
      subcategory: subcat,
      environmentArchived: envCat?.archived,
      effectiveDueDate: dueDate,
      todayDate: params.todayDate,
    }).eligible;

  for (const node of nodes) {
    // Check if task exceeds every valid day's net capacity OR largest contiguous awake slot (or maxSessionLimit)
    const validDaysForTask = datesToPlan.filter((d) =>
      isDayAllowedForPrefs(
        node.effectivePrefs,
        node.dueDate,
        d,
        node.matchedCategory,
        node.matchedSubcategory
      )
    );
    const maxValidCap = Math.max(
      0,
      ...validDaysForTask.map((d) => availableCapacityByDay.get(d) ?? 0)
    );
    const maxContiguousSlot = Math.max(
      0,
      ...validDaysForTask.map((d) =>
        Math.min(
          availableCapacityByDay.get(d) ?? 0,
          getMaxContiguousIntervalMinutes(baseFreeIntervalsByDay.get(d) ?? [])
        )
      )
    );
    const effectiveSingleSlotCap = Math.min(maxValidCap, maxContiguousSlot);
    const totalValidCap = validDaysForTask.reduce(
      (sum, d) => sum + (availableCapacityByDay.get(d) ?? 0),
      0
    );
    const nodeMaxSession = node.effectivePrefs.maxSessionMinutes ?? maxSessionLimit;
    const nodeMinSession = node.effectivePrefs.minSessionMinutes ?? 20;

    const needsSplitToFit =
      splitLongTasks &&
      node.splittable &&
      node.estimatedMinutes > Math.max(40, nodeMinSession * 2) &&
      validDaysForTask.length > 1 &&
      effectiveSingleSlotCap >= nodeMinSession &&
      node.estimatedMinutes > effectiveSingleSlotCap &&
      totalValidCap >= Math.min(node.estimatedMinutes, 60);

    const needsSplitForBalance =
      splitLongTasks &&
      node.splittable &&
      validDaysForTask.length > 1 &&
      node.estimatedMinutes > nodeMaxSession &&
      maxValidCap >= Math.max(45, nodeMinSession);

    if (!needsSplitToFit && !needsSplitForBalance) {
      expandedNodes.push(node);
      replacementFirstId.set(node.internalId, node.internalId);
      replacementLastId.set(node.internalId, node.internalId);
      continue;
    }

    const targetChunkSize = needsSplitToFit
      ? Math.max(nodeMinSession, Math.min(effectiveSingleSlotCap, nodeMaxSession))
      : nodeMaxSession;
    const numParts = Math.min(
      validDaysForTask.length,
      Math.max(2, Math.ceil(node.estimatedMinutes / targetChunkSize))
    );

    if (numParts <= 1) {
      expandedNodes.push(node);
      replacementFirstId.set(node.internalId, node.internalId);
      replacementLastId.set(node.internalId, node.internalId);
      continue;
    }

    const baseMins = Math.floor(node.estimatedMinutes / numParts / 5) * 5;
    let remMins = node.estimatedMinutes - baseMins * numParts;
    const partDurations: number[] = [];
    for (let p = 0; p < numParts; p++) {
      const extra = remMins >= 5 ? 5 : remMins > 0 ? remMins : 0;
      remMins -= extra;
      partDurations.push(Math.max(15, baseMins + extra));
    }
    const unitChunks = splitUnitsConservatively(node.plannedUnits, partDurations);

    const groupId = `split_${node.internalId}`;
    const baseTitle = stripPartSuffix(node.title);
    const parentRef = node.sourceTaskId || node.internalId;
    let prevPartId: string | undefined;

    for (let p = 0; p < numParts; p++) {
      const partMins = partDurations[p];
      const partId = `${node.internalId}_part_${p + 1}`;
      const suffix = ` (Part ${p + 1}/${numParts})`;
      const partTitle = `${baseTitle.slice(0, 190 - suffix.length)}${suffix}`;

      const partNode: InternalTaskNode = {
        ...node,
        internalId: partId,
        externalIds: p === 0 ? node.externalIds : [],
        sourceTaskId: p === 0 ? node.sourceTaskId : undefined,
        parentTaskId: parentRef,
        title: partTitle,
        estimatedMinutes: partMins,
        plannedUnits: unitChunks[p],
        prereqIds: prevPartId ? [prevPartId] : [...node.prereqIds],
        splitGroupId: groupId,
        partIndex: p + 1,
        partTotal: numParts,
      };
      expandedNodes.push(partNode);
      if (p === 0) replacementFirstId.set(node.internalId, partId);
      replacementLastId.set(node.internalId, partId);
      prevPartId = partId;
    }
  }

  // Remap prerequisites if prereq node was split (depend on its final part!)
  const nodeMap = new Map(expandedNodes.map((n) => [n.internalId, n]));
  for (const n of expandedNodes) {
    n.prereqIds = n.prereqIds
      .map((pid) => replacementLastId.get(pid) ?? pid)
      .filter((pid) => pid !== n.internalId && nodeMap.has(pid));
  }

  // 6. Topological sort ordered by (priority, deadline urgency, fixed-time, target-order, carryover)
  const taskScore = (n: InternalTaskNode): number => {
    let score = priorityScore(n.priority);
    if (n.isFixedTime) score += 160;
    if (n.effectivePrefs.mustHappenDaily || n.effectivePrefs.workFrequency === 'daily') {
      score += 70;
    }
    if (n.effectivePrefs.completionUrgency === 'must_finish_today') score += 260;
    else if (n.effectivePrefs.completionUrgency === 'must_finish_this_week') score += 150;
    if (n.dueDate) {
      const diff = daysBetween(params.todayDate, n.dueDate);
      if (diff <= 0) score += 280;
      else if (diff <= 2) score += 220;
      else if (diff <= 4) score += 140;
      else if (diff <= 7) score += 80;
    }
    if (n.isMissedCarryover) score += 50;
    return score;
  };

  // Compute transitive priority inheritance: prerequisites inherit max descendant urgency
  const childrenMap = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const n of expandedNodes) {
    inDegree.set(n.internalId, n.prereqIds.length);
    for (const pid of n.prereqIds) {
      const arr = childrenMap.get(pid) ?? [];
      arr.push(n.internalId);
      childrenMap.set(pid, arr);
    }
  }

  const effectiveScore = new Map<string, number>();
  for (const n of expandedNodes) {
    effectiveScore.set(n.internalId, taskScore(n));
  }
  // Propagate descendant scores upward (+ boost for same-day target prerequisite)
  for (let pass = 0; pass < expandedNodes.length; pass++) {
    let changed = false;
    for (const n of expandedNodes) {
      const children = childrenMap.get(n.internalId) ?? [];
      for (const cid of children) {
        const cs = effectiveScore.get(cid) ?? 0;
        if (cs > (effectiveScore.get(n.internalId) ?? 0)) {
          effectiveScore.set(n.internalId, cs);
          changed = true;
        }
      }
      if (n.sameDayBeforeTargetIds.length > 0) {
        const myS = effectiveScore.get(n.internalId) ?? 0;
        for (const upstream of expandedNodes) {
          if (n.sameDayBeforeTargetIds.includes(upstream.targetId) && myS > (effectiveScore.get(upstream.internalId) ?? 0)) {
            effectiveScore.set(upstream.internalId, myS + 1);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  const readyQueue = expandedNodes.filter((n) => (inDegree.get(n.internalId) ?? 0) === 0);
  const orderedNodes: InternalTaskNode[] = [];
  const visited = new Set<string>();

  while (readyQueue.length > 0) {
    readyQueue.sort(
      (a, b) => (effectiveScore.get(b.internalId) ?? 0) - (effectiveScore.get(a.internalId) ?? 0)
    );
    const curr = readyQueue.shift()!;
    if (visited.has(curr.internalId)) continue;
    visited.add(curr.internalId);
    orderedNodes.push(curr);

    for (const cid of childrenMap.get(curr.internalId) ?? []) {
      const deg = (inDegree.get(cid) ?? 1) - 1;
      inDegree.set(cid, deg);
      if (deg <= 0) {
        const childNode = nodeMap.get(cid);
        if (childNode) readyQueue.push(childNode);
      }
    }
  }

  // Cycle breaker if malformed dependency graph was passed
  if (orderedNodes.length < expandedNodes.length) {
    for (const n of expandedNodes) {
      if (!visited.has(n.internalId)) {
        n.prereqIds = n.prereqIds.filter((pid) => visited.has(pid));
        orderedNodes.push(n);
      }
    }
  }

  // 7. Global Horizon Assignment (strictly <= availableCapacityMinutes, proportional utilization balancing + user preferences)
  const usedMinutesByDay = new Map<string, number>();
  const assignedByDay = new Map<string, InternalTaskNode[]>();
  for (const d of datesToPlan) {
    usedMinutesByDay.set(d, 0);
    assignedByDay.set(d, []);
  }

  const unscheduledNodes: InternalTaskNode[] = [];

  const getWeekStartDate = (dayDate: string): string => {
    const dow = getWeekdayFromYYYYMMDD(dayDate) ?? 0;
    return addDaysYYYYMMDD(dayDate, -dow);
  };

  const getWeekDatesForDay = (dayDate: string): string[] => {
    const start = getWeekStartDate(dayDate);
    return Array.from({ length: 7 }, (_, i) => addDaysYYYYMMDD(start, i));
  };

  const canAddToDayRespectingMaxSessions = (node: InternalTaskNode, dayDate: string): boolean => {
    const maxPerDay =
      node.effectivePrefs.maxSessionsPerDay ??
      (node.effectivePrefs.stepProgressionMode === 'daily_independent' ||
      node.effectivePrefs.stepProgressionMode === 'daily_sequential' ||
      node.effectivePrefs.mustHappenDaily
        ? 1
        : undefined);
    if (maxPerDay) {
      const sameTargetOnDay = (assignedByDay.get(dayDate) ?? []).filter(
        (t) => t.targetId === node.targetId && t.internalId !== node.internalId
      ).length;
      if (sameTargetOnDay >= maxPerDay) return false;
    }

    if (node.matchedSubcategory?.recurrenceType === 'weekly_frequency') {
      const subId = node.matchedSubcategory.id;
      const sessionsPerWeek = node.matchedSubcategory.recurrenceConfig?.sessionsPerWeek ?? 3;
      const weekDates = getWeekDatesForDay(dayDate);
      const weekSet = new Set(weekDates);
      let preservedWeeklySessions = 0;
      let assignedWeeklySessions = 0;

      // Count preserved (done/locked) tasks for this subcategory in this calendar week
      for (const ex of params.existingTasks ?? []) {
        if (!ex || !weekSet.has(ex.dayDate)) continue;
        if (!ex.isDone && ex.status !== 'done' && !ex.locked) continue;
        const matchesSub =
          ex.subcategoryId === subId ||
          (ex.subcategory &&
            ex.subcategory.trim().toLowerCase() === node.matchedSubcategory.name.trim().toLowerCase());
        if (matchesSub) {
          preservedWeeklySessions += 1;
        }
      }

      // Count already assigned logical sessions for this subcategory in this calendar week (deduplicate split parts)
      const seenLogicalKeys = new Set<string>();
      for (const wd of weekDates) {
        const dayAssigned = assignedByDay.get(wd) ?? [];
        for (const t of dayAssigned) {
          if (t.internalId === node.internalId) continue;
          if (
            t.subcategoryId === subId ||
            (t.targetId === node.targetId &&
              Boolean(node.subcategoryId) === Boolean(t.subcategoryId))
          ) {
            const logicalKey = t.splitGroupId || t.parentTaskId || t.internalId;
            if (!seenLogicalKeys.has(logicalKey)) {
              seenLogicalKeys.add(logicalKey);
              assignedWeeklySessions += 1;
            }
          }
        }
      }

      if (preservedWeeklySessions + assignedWeeklySessions >= sessionsPerWeek) {
        return false;
      }
    }

    return true;
  };

  const getValidDaysForNode = (node: InternalTaskNode): string[] => {
    let minIdx = 0;
    for (const pid of node.prereqIds) {
      const pNode = nodeMap.get(pid);
      if (!pNode || !pNode.assignedDayDate) {
        return []; // prerequisite failed to schedule
      }
      const pIdx = dateIndexMap.get(pNode.assignedDayDate) ?? 0;
      if (pIdx > minIdx) minIdx = pIdx;
    }

    let maxIdx = datesToPlan.length - 1;
    if (node.dueDate) {
      for (let i = datesToPlan.length - 1; i >= 0; i--) {
        if (datesToPlan[i] <= node.dueDate) {
          maxIdx = i;
          break;
        }
        if (i === 0) maxIdx = -1;
      }
    }

    if (maxIdx < minIdx) return [];
    const allowedDays = datesToPlan
      .slice(minIdx, maxIdx + 1)
      .filter((d) =>
        isDayAllowedForPrefs(
          node.effectivePrefs,
          node.dueDate,
          d,
          node.matchedCategory,
          node.matchedSubcategory
        )
      );
    if (
      node.effectivePrefs.stepProgressionMode === 'daily_independent' &&
      node.title.endsWith(`· ${node.preferredDayDate}`)
    ) {
      return allowedDays.filter((d) => d === node.preferredDayDate);
    }
    return allowedDays;
  };

  const scoreDayCandidate = (node: InternalTaskNode, dayDate: string): number => {
    const cap = availableCapacityByDay.get(dayDate) ?? 0;
    const used = usedMinutesByDay.get(dayDate) ?? 0;
    const projectedUtil = cap > 0 ? (used + node.estimatedMinutes) / cap : 999;

    // Proportional utilization is primary driver
    let cost = projectedUtil * 100;

    // Daily / No-consecutive-skip preference: strongly avoid stacking two tasks of a daily/continuous target on the same day when empty valid days exist
    const dayTasks = assignedByDay.get(dayDate) ?? [];
    const sameTargetCountOnDay = dayTasks.filter((t) => t.targetId === node.targetId).length;
    if (
      (node.effectivePrefs.mustHappenDaily ||
        node.effectivePrefs.workFrequency === 'daily' ||
        node.effectivePrefs.cannotSkipConsecutiveDays ||
        node.matchedSubcategory?.recurrenceType === 'weekly_frequency') &&
      sameTargetCountOnDay > 0
    ) {
      cost += 95 * sameTargetCountOnDay;
    }

    // Weekly frequency preferred weekdays bonus
    if (
      node.matchedSubcategory?.recurrenceType === 'weekly_frequency' &&
      node.matchedSubcategory.recurrenceConfig?.weekdays?.length
    ) {
      const dow = getWeekdayFromYYYYMMDD(dayDate);
      if (dow !== null && node.matchedSubcategory.recurrenceConfig.weekdays.includes(dow)) {
        cost -= 16;
      }
    }

    // If cannotSkipConsecutiveDays is active, prefer days adjacent to an empty gap so streaks aren't broken
    if (node.effectivePrefs.cannotSkipConsecutiveDays) {
      const idx = dateIndexMap.get(dayDate) ?? 0;
      const prevDay = idx > 0 ? datesToPlan[idx - 1] : undefined;
      const nextDay = idx + 1 < datesToPlan.length ? datesToPlan[idx + 1] : undefined;
      const hasSameOnPrev = prevDay
        ? (assignedByDay.get(prevDay) ?? []).some((t) => t.targetId === node.targetId)
        : false;
      const hasSameOnNext = nextDay
        ? (assignedByDay.get(nextDay) ?? []).some((t) => t.targetId === node.targetId)
        : false;
      if (!hasSameOnPrev && !hasSameOnNext) {
        cost -= 18;
      }
    }

    // Environment & Subcategory Context affinity bonus (keeps Fabricode and Tara distinct while reducing context switches)
    const sameEnvAndSub = dayTasks.some(
      (t) =>
        t.environmentCategoryId === node.environmentCategoryId &&
        (!node.subcategoryId || !t.subcategoryId || t.subcategoryId === node.subcategoryId)
    );
    if (sameEnvAndSub) {
      cost -= 14;
    } else if (dayTasks.some((t) => t.environmentCategoryId === node.environmentCategoryId)) {
      cost -= 6;
    }
    if (sameTargetCountOnDay > 0 && !node.effectivePrefs.mustHappenDaily) {
      cost -= 6;
    } else if (dayTasks.some((t) => t.category === node.category)) {
      cost -= 3;
    }

    // Energy tier match bonus
    const dayEnergy = params.dailyEnergyOverrides?.[dayDate] ?? params.energyLevel ?? 'balanced';
    if ((node.energyFit === 'high' || node.energyRequirement === 'deep_focus') && dayEnergy === 'high') {
      cost -= 6;
    }
    if ((node.energyFit === 'high' || node.energyRequirement === 'deep_focus') && dayEnergy === 'low') {
      cost += 9;
    }
    if ((node.energyRequirement === 'low_energy' || node.energyRequirement === 'light') && dayEnergy === 'low') {
      cost -= 4;
    }

    // Slight preference for AI's suggested day when well within capacity & not skewing balance
    if (dayDate === node.preferredDayDate) {
      cost -= 12;
    }

    // Earliness bias for critical/high-priority or deadline-bound tasks (scaled safely for 30-day monthly plans)
    const dIdx = dateIndexMap.get(dayDate) ?? 0;
    if (node.priority === 'critical' || node.priority === 'high' || node.dueDate) {
      const earlinessStep = datesToPlan.length > 7 ? 8 / Math.max(1, datesToPlan.length) : 1.5;
      cost += dIdx * earlinessStep;
    }

    return cost;
  };

  const tryAssignNode = (node: InternalTaskNode): boolean => {
    const validDays = getValidDaysForNode(node);
    if (validDays.length === 0) return false;

    const fittingDays = validDays.filter((d) => {
      if (!canAddToDayRespectingMaxSessions(node, d)) return false;
      const cap = availableCapacityByDay.get(d) ?? 0;
      const used = usedMinutesByDay.get(d) ?? 0;
      if (used + node.estimatedMinutes > cap) return false;
      return canPackDayTasks(d, [...(assignedByDay.get(d) ?? []), node]);
    });

    if (fittingDays.length === 0) return false;

    fittingDays.sort((a, b) => scoreDayCandidate(node, a) - scoreDayCandidate(node, b));
    const chosen = fittingDays[0];
    node.assignedDayDate = chosen;
    usedMinutesByDay.set(chosen, (usedMinutesByDay.get(chosen) ?? 0) + node.estimatedMinutes);
    assignedByDay.get(chosen)!.push(node);

    if (chosen !== node.preferredDayDate) {
      report.capacityAdjustments += 1;
    }
    return true;
  };

  const totalWeeklyNetCapacity = datesToPlan.reduce(
    (s, d) => s + (availableCapacityByDay.get(d) ?? 0),
    0
  );
  const totalRequestedMinutes = expandedNodes.reduce(
    (s, n) => s + (n.invalidDurationReason ? 0 : n.estimatedMinutes),
    0
  );
  const missingAllAvailability =
    datesToPlan.length > 0 &&
    datesToPlan.every((d) => {
      const cap = capacityByDay.get(d);
      return (cap?.configuredBudgetMinutes ?? 0) === 0 && (cap?.availableCapacityMinutes ?? 0) === 0;
    });

  const resolveDependencyRootCause = (
    node: InternalTaskNode
  ): {
    immediateBlockerTitle: string;
    rootCauseTitle: string;
    rootCauseCode: StandardConflictConditionCode;
    chainTitles: string[];
  } => {
    const firstMissingPid = node.prereqIds.find((pid) => !nodeMap.get(pid)?.assignedDayDate);
    const immediateNode = firstMissingPid ? nodeMap.get(firstMissingPid) : undefined;
    const immediateBlockerTitle = immediateNode?.title || firstMissingPid || node.title;
    const visited = new Set<string>([node.internalId]);
    const pathFromNode: string[] = [node.title];
    let cursor = immediateNode;
    let rootNode = immediateNode;
    while (cursor && !visited.has(cursor.internalId)) {
      visited.add(cursor.internalId);
      pathFromNode.push(cursor.title);
      rootNode = cursor;
      const upstreamPid = cursor.prereqIds.find((pid) => !nodeMap.get(pid)?.assignedDayDate);
      if (!upstreamPid) break;
      cursor = nodeMap.get(upstreamPid);
    }
    const chainTitles = pathFromNode.reverse();
    const rootCauseTitle = rootNode?.unscheduledRootCauseTitle || rootNode?.title || immediateBlockerTitle;
    const rootCauseCode: StandardConflictConditionCode =
      rootNode?.unscheduledRootCauseCode ||
      mapConflictReasonToConditionCode(
        rootNode?.unscheduledConflictCode || 'insufficient_daily_capacity'
      );
    return {
      immediateBlockerTitle,
      rootCauseTitle,
      rootCauseCode,
      chainTitles,
    };
  };

  for (const node of orderedNodes) {
    if (node.invalidDurationReason) {
      node.unscheduledConflictCode = 'INVALID_DURATION';
      node.unscheduledReason = node.invalidDurationReason;
      unscheduledNodes.push(node);
      continue;
    }

    // Pre-check Category / Subcategory lifecycle & recurrence rule validity
    if (node.matchedCategory?.archived) {
      node.unscheduledConflictCode = 'CATEGORY_OR_SUBCATEGORY_ARCHIVED';
      node.unscheduledReason = `Category "${node.matchedCategory.name}" is archived and excluded from automatic scheduling.`;
      unscheduledNodes.push(node);
      continue;
    }

    if (node.matchedSubcategory) {
      const sub = node.matchedSubcategory;
      if (sub.status === 'archived') {
        node.unscheduledConflictCode = 'CATEGORY_OR_SUBCATEGORY_ARCHIVED';
        node.unscheduledReason = `Subcategory "${sub.name}" is archived and excluded from automatic scheduling.`;
        unscheduledNodes.push(node);
        continue;
      }

      const configValidation = validateRecurrenceConfig(sub.recurrenceType, sub.recurrenceConfig, {
        startDate: sub.startDate,
        endDate: sub.endDate,
      });
      if (!configValidation.valid) {
        node.unscheduledConflictCode = 'INVALID_RECURRENCE_CONFIGURATION';
        node.unscheduledReason = `Subcategory "${sub.name}" has an invalid recurrence rule: ${configValidation.errors[0]}`;
        unscheduledNodes.push(node);
        continue;
      }

      const activeStates = datesToPlan.map((d) => isSubcategoryActiveOnDate(sub, d));
      if (activeStates.every((st) => !st.active)) {
        const firstInactive = activeStates[0] ?? isSubcategoryActiveOnDate(sub, params.todayDate);
        node.unscheduledConflictCode = firstInactive.reasonCode || 'SUBCATEGORY_INACTIVE';
        node.unscheduledReason =
          firstInactive.reason || `Subcategory "${sub.name}" is inactive across this planning window.`;
        unscheduledNodes.push(node);
        continue;
      }
    }

    if (missingAllAvailability) {
      node.unscheduledConflictCode = 'INSUFFICIENT_AVAILABILITY_DATA';
      node.unscheduledReason = `Daily availability is 0m across all planned days (${datesToPlan[0]}..${datesToPlan[datesToPlan.length - 1]}). Configure weekday/weekend or daily availability minutes to schedule tasks.`;
      unscheduledNodes.push(node);
      continue;
    }

    // Check if any prerequisite was unscheduled
    const missingPrereq = node.prereqIds.find((pid) => !nodeMap.get(pid)?.assignedDayDate);
    if (missingPrereq) {
      const prereqNode = nodeMap.get(missingPrereq);
      const isTargetOrder =
        prereqNode &&
        (node.sameDayBeforeTargetIds.includes(prereqNode.targetId) ||
          targetPrereqsMap.get(node.targetId)?.has(prereqNode.targetId));
      const depRoot = resolveDependencyRootCause(node);
      node.unscheduledConflictCode = isTargetOrder ? 'target_order_violation' : 'dependency_blocked';
      node.unscheduledBlockerTitle = depRoot.immediateBlockerTitle;
      node.unscheduledRootCauseTitle = depRoot.rootCauseTitle;
      node.unscheduledRootCauseCode = depRoot.rootCauseCode;
      node.unscheduledDependencyChain = depRoot.chainTitles;
      const rootSuffix =
        depRoot.rootCauseTitle !== depRoot.immediateBlockerTitle
          ? ` (root cause: "${depRoot.rootCauseTitle}" — ${depRoot.rootCauseCode})`
          : ` (root cause: ${depRoot.rootCauseCode})`;
      node.unscheduledReason = isTargetOrder
        ? `Ordered target prerequisite "${depRoot.immediateBlockerTitle}" could not be scheduled earlier${rootSuffix}.`
        : `Blocked by unscheduled prerequisite "${depRoot.immediateBlockerTitle}"${rootSuffix}.`;
      unscheduledNodes.push(node);
      continue;
    }

    if (tryAssignNode(node)) {
      continue;
    }

    // Preemption attempt if high-priority / urgent task couldn't fit because lower-priority tasks occupied valid days
    const validDays = getValidDaysForNode(node);
    let preempted = false;
    if (validDays.length > 0) {
      const myScore = effectiveScore.get(node.internalId) ?? 0;
      for (const candidateDay of validDays) {
        if (!canAddToDayRespectingMaxSessions(node, candidateDay)) continue;
        const cap = availableCapacityByDay.get(candidateDay) ?? 0;
        if (cap < node.estimatedMinutes) continue;
        const used = usedMinutesByDay.get(candidateDay) ?? 0;
        const needed = used + node.estimatedMinutes - cap;
        const movable = (assignedByDay.get(candidateDay) ?? [])
          .filter(
            (other) =>
              !other.isFixedTime &&
              (effectiveScore.get(other.internalId) ?? 0) < myScore &&
              (childrenMap.get(other.internalId) ?? []).every(
                (cid) => !nodeMap.get(cid)?.assignedDayDate
              )
          )
          .sort((a, b) => (effectiveScore.get(a.internalId) ?? 0) - (effectiveScore.get(b.internalId) ?? 0));

        let freed = 0;
        const toBump: InternalTaskNode[] = [];
        for (const m of movable) {
          toBump.push(m);
          freed += m.estimatedMinutes;
          const remainingAfterBump = (assignedByDay.get(candidateDay) ?? []).filter(
            (t) => !toBump.includes(t)
          );
          if (
            freed >= needed &&
            canPackDayTasks(candidateDay, [...remainingAfterBump, node])
          ) {
            break;
          }
        }

        const remainingAfterBump = (assignedByDay.get(candidateDay) ?? []).filter(
          (t) => !toBump.includes(t)
        );
        if (
          freed >= needed &&
          canPackDayTasks(candidateDay, [...remainingAfterBump, node])
        ) {
          // Remove bumped tasks from candidateDay temporarily
          assignedByDay.set(candidateDay, remainingAfterBump);
          usedMinutesByDay.set(candidateDay, used - freed);
          for (const b of toBump) b.assignedDayDate = undefined;

          // Assign higher-priority task
          node.assignedDayDate = candidateDay;
          usedMinutesByDay.set(
            candidateDay,
            (usedMinutesByDay.get(candidateDay) ?? 0) + node.estimatedMinutes
          );
          assignedByDay.get(candidateDay)!.push(node);
          report.capacityAdjustments += 1;

          // Try re-homing bumped tasks elsewhere in the week
          for (const b of toBump) {
            if (!tryAssignNode(b)) {
              b.unscheduledConflictCode = 'insufficient_daily_capacity';
              b.unscheduledBlockerTitle = node.title;
              b.unscheduledReason =
                'Bumped by higher-priority or deadline-sensitive work when weekly capacity reached limit.';
              unscheduledNodes.push(b);
            }
          }
          preempted = true;
          break;
        }
      }
    }

    if (!preempted) {
      const validWindow = getValidDaysForNode(node);
      if (validWindow.length === 0) {
        const hasAnyAllowedCalendarDay = datesToPlan.some((d) =>
          isDayAllowedForPrefs(
            node.effectivePrefs,
            node.dueDate,
            d,
            node.matchedCategory,
            node.matchedSubcategory
          )
        );
        if (node.dueDate && node.dueDate < datesToPlan[0]) {
          node.unscheduledConflictCode = 'DEADLINE_WINDOW_EXHAUSTED';
          node.unscheduledIsOverdue = true;
          node.unscheduledReason = `Overdue: deadline (${node.dueDate}) expired before planning window (${datesToPlan[0]}). Revise deadline or recurrence to reschedule.`;
        } else if (!hasAnyAllowedCalendarDay && node.matchedSubcategory) {
          const sub = node.matchedSubcategory;
          const nextMatches = getNextMatchingDates({
            recurrenceType: sub.recurrenceType,
            recurrenceConfig: sub.recurrenceConfig,
            fromDate: params.todayDate,
            count: 3,
            endDate: sub.endDate,
          });
          node.unscheduledConflictCode =
            sub.endDate && (datesToPlan[0] ?? params.todayDate) > sub.endDate
              ? 'SUBCATEGORY_END_DATE_REACHED'
              : 'RECURRENCE_DATE_MISMATCH';
          node.unscheduledReason =
            `No day in this horizon matches "${sub.name}" recurrence (${formatRecurrenceSummary(sub.recurrenceType, sub.recurrenceConfig, { startDate: sub.startDate, endDate: sub.endDate })}).` +
            (nextMatches.length > 0 ? ` Next matching date(s): ${nextMatches.join(', ')}.` : '');
        } else if (!hasAnyAllowedCalendarDay) {
          node.unscheduledConflictCode = 'impossible_constraint';
          node.unscheduledReason = `No day in this horizon matches selected/excluded day preferences and deadline (${node.dueDate || 'none'}).`;
        } else {
          const blockingTargetPrereq = node.prereqIds
            .map((pid) => nodeMap.get(pid))
            .find((pNode) => {
              if (!pNode?.assignedDayDate) return false;
              const isOrderRel =
                node.sameDayBeforeTargetIds.includes(pNode.targetId) ||
                targetPrereqsMap.get(node.targetId)?.has(pNode.targetId);
              if (!isOrderRel) return false;
              const pIdx = dateIndexMap.get(pNode.assignedDayDate) ?? 0;
              return !datesToPlan
                .slice(pIdx)
                .some(
                  (d) =>
                    (!node.dueDate || d <= node.dueDate) &&
                    isDayAllowedForPrefs(
                      node.effectivePrefs,
                      node.dueDate,
                      d,
                      node.matchedCategory,
                      node.matchedSubcategory
                    )
                );
            });
          if (blockingTargetPrereq) {
            node.unscheduledConflictCode = 'target_order_violation';
            node.unscheduledBlockerTitle = blockingTargetPrereq.title;
            node.unscheduledRootCauseTitle = blockingTargetPrereq.title;
            node.unscheduledRootCauseCode = mapConflictReasonToConditionCode('target_order_violation');
            node.unscheduledDependencyChain = [blockingTargetPrereq.title, node.title];
            node.unscheduledReason = `Ordered target prerequisite "${blockingTargetPrereq.title}" is scheduled on ${blockingTargetPrereq.assignedDayDate}, leaving no valid day for "${node.title}" before deadline (${node.dueDate || 'horizon end'}).`;
          } else {
            node.unscheduledConflictCode = 'dependency_blocked';
            node.unscheduledReason = `No valid days available after prerequisites and before deadline (${node.dueDate || 'horizon end'}).`;
          }
        }
      } else if (
        node.matchedSubcategory &&
        node.matchedSubcategory.recurrenceType === 'weekly_frequency'
      ) {
        const sub = node.matchedSubcategory;
        const limit = sub.recurrenceConfig?.sessionsPerWeek ?? 3;
        node.unscheduledConflictCode = 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT';
        node.unscheduledReason = `Weekly frequency cap (${limit}×/week for "${sub.name}") was reached or matching days lacked ${node.estimatedMinutes}m remaining capacity.`;
      } else if (
        node.matchedSubcategory &&
        node.matchedSubcategory.recurrenceType !== 'flexible'
      ) {
        const sub = node.matchedSubcategory;
        node.unscheduledConflictCode = 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT';
        node.unscheduledReason = `Required recurrence (${sub.name}: ${formatRecurrenceSummary(sub.recurrenceType, sub.recurrenceConfig)}) could not fit ${node.estimatedMinutes}m within remaining capacity on eligible day(s) (${validWindow.slice(0, 3).join(', ')}).`;
      } else if (node.isFixedTime) {
        const inspectDay = validWindow[0];
        const firstWin = node.orderedWindows[0];
        const inspectStart = node.hasExplicitClockTime
          ? toMinutes(node.preferredScheduledTime)
          : firstWin
          ? firstWin.startMin
          : toMinutes(node.preferredScheduledTime);
        const blocker = inspectSlotBlockers(inspectDay, inspectStart, node.estimatedMinutes);
        node.unscheduledConflictCode =
          blocker.reasonCode === 'insufficient_daily_capacity'
            ? 'fixed_time_unavailable'
            : blocker.reasonCode;
        node.unscheduledBlockerTitle = blocker.blockingTitle;
        node.unscheduledReason = `Fixed time window (${formatWindowBoundsLabel(node.effectivePrefs, node.orderedWindows)}) could not fit ${node.estimatedMinutes}m cleanly (${blocker.detail}). Fixed tasks are never shifted without approval.`;
      } else if (missingAllAvailability) {
        node.unscheduledConflictCode = 'INSUFFICIENT_AVAILABILITY_DATA';
        node.unscheduledReason = `Daily availability is 0m across all planned days (${datesToPlan[0]}..${datesToPlan[datesToPlan.length - 1]}). Configure weekday/weekend or daily availability minutes to schedule tasks.`;
      } else if (datesToPlan.length === 1) {
        node.unscheduledConflictCode = 'insufficient_daily_capacity';
        const d0 = datesToPlan[0];
        const rem0 = Math.max(0, (availableCapacityByDay.get(d0) ?? 0) - (usedMinutesByDay.get(d0) ?? 0));
        node.unscheduledReason = `Step needs ${node.estimatedMinutes}m, but ${d0} has only ${rem0}m free (${availableCapacityByDay.get(d0) ?? 0}m net) after higher-priority commitments.`;
      } else {
        const validDayNetExhausted = validWindow.every(
          (d) => (availableCapacityByDay.get(d) ?? 0) < node.estimatedMinutes
        );
        const validDayRemainingSummary = validWindow
          .slice(0, 3)
          .map(
            (d) =>
              `${d}: ${Math.max(0, (availableCapacityByDay.get(d) ?? 0) - (usedMinutesByDay.get(d) ?? 0))}m left`
          )
          .join(', ');
        const allValidDaysFullForStep = validWindow.every(
          (d) =>
            Math.max(0, (availableCapacityByDay.get(d) ?? 0) - (usedMinutesByDay.get(d) ?? 0)) <
            node.estimatedMinutes
        );
        node.unscheduledConflictCode = 'DAILY_CAPACITY_EXCEEDED';
        if (validDayNetExhausted) {
          node.unscheduledReason = `Step requires ${node.estimatedMinutes}m, exceeding total net daily capacity on every eligible day (${validWindow.slice(0, 3).map((d) => `${d}: ${availableCapacityByDay.get(d) ?? 0}m`).join(', ')}).`;
        } else if (allValidDaysFullForStep) {
          node.unscheduledReason = `Step requires ${node.estimatedMinutes}m, but eligible days had insufficient remaining capacity (${validDayRemainingSummary}) after higher-priority commitments.`;
        } else {
          node.unscheduledReason = `Step requires a contiguous ${node.estimatedMinutes}m awake slot that could not fit cleanly around classes, calendar blocks, recovery buffers, and higher-priority tasks on eligible days (${validDayRemainingSummary}).`;
        }
      }
      unscheduledNodes.push(node);
    }
  }

  // Compute utilization variance helper used by Step 7b and Step 8
  const computeUtilVariance = (): number => {
    const activeCaps = datesToPlan.filter((d) => (availableCapacityByDay.get(d) ?? 0) > 0);
    if (activeCaps.length <= 1) return 0;
    const utils = activeCaps.map(
      (d) => (usedMinutesByDay.get(d) ?? 0) / (availableCapacityByDay.get(d) || 1)
    );
    const mean = utils.reduce((s, v) => s + v, 0) / utils.length;
    return utils.reduce((s, v) => s + (v - mean) ** 2, 0) / utils.length;
  };

  // Helper to renumber all scheduled nodes belonging to a splitGroupId cleanly
  const syncSplitGroupMetadata = (groupId: string) => {
    const groupNodes = Array.from(nodeMap.values())
      .filter((n) => n.splitGroupId === groupId && n.assignedDayDate)
      .sort((a, b) => {
        const da = dateIndexMap.get(a.assignedDayDate!) ?? 0;
        const db = dateIndexMap.get(b.assignedDayDate!) ?? 0;
        if (da !== db) return da - db;
        return (a.partIndex ?? 0) - (b.partIndex ?? 0);
      });
    const total = groupNodes.length;
    groupNodes.forEach((gn, idx) => {
      gn.partIndex = idx + 1;
      gn.partTotal = total;
      const baseTitle = stripPartSuffix(gn.title);
      const suffix = total > 1 ? ` (Part ${idx + 1}/${total})` : '';
      gn.title = `${baseTitle.slice(0, 190 - suffix.length)}${suffix}`;
    });
  };

  // 7b. Adaptive Split-to-Fill & Constrained-Day Rescue
  if (splitLongTasks && datesToPlan.length > 1) {
    // Part A: Fill any remaining unscheduled splittable tasks across >=20m awake pockets
    if (unscheduledNodes.length > 0) {
      const stillUnscheduled: InternalTaskNode[] = [];
      const sortedUnscheduled = [...unscheduledNodes].sort(
        (a, b) => (effectiveScore.get(b.internalId) ?? 0) - (effectiveScore.get(a.internalId) ?? 0)
      );

      for (const uNode of sortedUnscheduled) {
        const hasMissingPrereq = uNode.prereqIds.some((pid) => !nodeMap.get(pid)?.assignedDayDate);
        if (hasMissingPrereq || !uNode.splittable || uNode.estimatedMinutes < 40) {
          stillUnscheduled.push(uNode);
          continue;
        }

        const validDays = getValidDaysForNode(uNode);
        if (validDays.length < 2) {
          stillUnscheduled.push(uNode);
          continue;
        }

        const pockets: Array<{ dayDate: string; chunkMins: number }> = [];
        for (const d of validDays) {
          const cap = availableCapacityByDay.get(d) ?? 0;
          const used = usedMinutesByDay.get(d) ?? 0;
          const remCap = Math.max(0, cap - used);
          if (remCap < 20) continue;
          const packed = packDayNodesEarliest(d, assignedByDay.get(d) ?? []);
          const largestSlot = getMaxContiguousIntervalMinutes(packed.remainingFree);
          const usable = Math.floor(Math.min(remCap, largestSlot) / 5) * 5;
          if (usable >= 20) {
            pockets.push({ dayDate: d, chunkMins: usable });
          }
        }

        let remainingToAssign = uNode.estimatedMinutes;
        const chosenPockets: Array<{ dayDate: string; duration: number }> = [];
        // Prefer balanced usage across available pockets (up to 4 parts)
        for (const p of pockets) {
          if (remainingToAssign <= 0 || chosenPockets.length >= 4) break;
          let take = Math.min(remainingToAssign, p.chunkMins);
          if (remainingToAssign - take > 0 && remainingToAssign - take < 20) {
            take = Math.max(20, Math.floor((remainingToAssign - 20) / 5) * 5);
          }
          if (take >= 20 && take <= p.chunkMins) {
            chosenPockets.push({ dayDate: p.dayDate, duration: take });
            remainingToAssign -= take;
          }
        }

        if (remainingToAssign !== 0 || chosenPockets.length < 2) {
          stillUnscheduled.push(uNode);
          continue;
        }

        const partDurations = chosenPockets.map((cp) => cp.duration);
        const unitChunks = splitUnitsConservatively(uNode.plannedUnits, partDurations);
        const groupId = uNode.splitGroupId || `split_${uNode.internalId}`;
        const baseTitle = stripPartSuffix(uNode.title);
        const parentRef = uNode.parentTaskId || uNode.sourceTaskId || uNode.internalId;

        let verified = true;
        const createdParts: InternalTaskNode[] = [];
        let prevPartId: string | undefined;

        for (let idx = 0; idx < chosenPockets.length; idx++) {
          const cp = chosenPockets[idx];
          const partId = `${uNode.internalId}_pfill_${idx + 1}`;
          const suffix = ` (Part ${idx + 1}/${chosenPockets.length})`;
          const partNode: InternalTaskNode = {
            ...uNode,
            internalId: partId,
            externalIds: idx === 0 ? uNode.externalIds : [],
            sourceTaskId: idx === 0 ? uNode.sourceTaskId : undefined,
            parentTaskId: parentRef,
            title: `${baseTitle.slice(0, 190 - suffix.length)}${suffix}`,
            estimatedMinutes: cp.duration,
            plannedUnits: unitChunks[idx],
            assignedDayDate: cp.dayDate,
            preferredDayDate: cp.dayDate,
            prereqIds: prevPartId ? [prevPartId] : [...uNode.prereqIds],
            splitGroupId: groupId,
            partIndex: idx + 1,
            partTotal: chosenPockets.length,
            unscheduledReason: undefined,
          };
          if (!canPackDayTasks(cp.dayDate, [...(assignedByDay.get(cp.dayDate) ?? []), partNode])) {
            verified = false;
            break;
          }
          createdParts.push(partNode);
          prevPartId = partId;
        }

        if (!verified) {
          stillUnscheduled.push(uNode);
          continue;
        }

        for (let idx = 0; idx < createdParts.length; idx++) {
          const pn = createdParts[idx];
          nodeMap.set(pn.internalId, pn);
          assignedByDay.get(pn.assignedDayDate!)!.push(pn);
          usedMinutesByDay.set(
            pn.assignedDayDate!,
            (usedMinutesByDay.get(pn.assignedDayDate!) ?? 0) + pn.estimatedMinutes
          );
          if (idx > 0 && prevPartId) {
            const arr = childrenMap.get(createdParts[idx - 1].internalId) ?? [];
            arr.push(pn.internalId);
            childrenMap.set(createdParts[idx - 1].internalId, arr);
          }
        }
        syncSplitGroupMetadata(groupId);
        report.capacityAdjustments += 1;
      }

      unscheduledNodes.length = 0;
      unscheduledNodes.push(...stillUnscheduled);
    }

    // Part B: Constrained-Day Rescue — prevent empty or severely underutilized constrained days (e.g., 65m day)
    // from sitting idle when splittable work (>= 50m) on busier days can utilize them cleanly.
    const rescueIterations = Math.min(8, datesToPlan.length);
    for (let rIter = 0; rIter < rescueIterations; rIter++) {
      const activeDayStats = datesToPlan
        .filter((d) => (availableCapacityByDay.get(d) ?? 0) >= 25)
        .map((d) => {
          const cap = availableCapacityByDay.get(d) ?? 1;
          const used = usedMinutesByDay.get(d) ?? 0;
          return { dayDate: d, cap, used, util: used / cap };
        });
      if (activeDayStats.length <= 1) break;

      const maxUtil = Math.max(...activeDayStats.map((s) => s.util));
      const candidates = activeDayStats
        .filter(
          (s) =>
            (s.used === 0 && maxUtil >= 0.3) ||
            (s.util < 0.25 && maxUtil - s.util >= 0.25)
        )
        .sort((a, b) => a.util - b.util || b.cap - a.cap);
      if (candidates.length === 0) break;

      let rescued = false;
      const currentVar = computeUtilVariance();

      for (const target of candidates) {
        const packedTarget = packDayNodesEarliest(
          target.dayDate,
          assignedByDay.get(target.dayDate) ?? []
        );
        const targetFreeSlot = getMaxContiguousIntervalMinutes(packedTarget.remainingFree);
        const remTargetCap = Math.max(0, target.cap - target.used);
        const usableOnTarget = Math.floor(Math.min(remTargetCap, targetFreeSlot) / 5) * 5;
        if (usableOnTarget < 20) continue;

        const targetIdx = dateIndexMap.get(target.dayDate) ?? 0;
        const donorDays = activeDayStats
          .filter((s) => s.dayDate !== target.dayDate && s.util > target.util + 0.18)
          .sort((a, b) => b.util - a.util || b.used - a.used);

        for (const donorDayStat of donorDays) {
          const donorDayTaskCount = (assignedByDay.get(donorDayStat.dayDate) ?? []).length;
          const donorIsHeavilyLoaded =
            donorDayStat.util >= 0.75 || (donorDayTaskCount >= 2 && donorDayStat.util >= 0.55);

          const donorTasks = [...(assignedByDay.get(donorDayStat.dayDate) ?? [])]
            .filter((t) => t.splittable && t.estimatedMinutes >= 50)
            .sort((a, b) => b.estimatedMinutes - a.estimatedMinutes);

          const donorIdx = dateIndexMap.get(donorDayStat.dayDate) ?? 0;

          for (const donorTask of donorTasks) {
            const targetCannotTakeWholeTask =
              usableOnTarget < donorTask.estimatedMinutes && donorDayStat.util >= 0.45;
            if (!donorIsHeavilyLoaded && !targetCannotTakeWholeTask) {
              continue;
            }
            if (
              !isDayAllowedForPrefs(
                donorTask.effectivePrefs,
                donorTask.dueDate,
                target.dayDate,
                donorTask.matchedCategory,
                donorTask.matchedSubcategory
              )
            ) {
              continue;
            }
            if (!canAddToDayRespectingMaxSessions(donorTask, target.dayDate)) {
              continue;
            }
            const minDepIdx = Math.max(
              0,
              ...donorTask.prereqIds.map((pid) => {
                const pDay = nodeMap.get(pid)?.assignedDayDate;
                return pDay ? dateIndexMap.get(pDay) ?? 0 : 0;
              })
            );
            const childIndices = (childrenMap.get(donorTask.internalId) ?? [])
              .map((cid) => nodeMap.get(cid)?.assignedDayDate)
              .filter((d): d is string => Boolean(d))
              .map((d) => dateIndexMap.get(d) ?? datesToPlan.length - 1);
            const maxChildIdx =
              childIndices.length > 0 ? Math.min(...childIndices) : datesToPlan.length - 1;

            if (targetIdx < minDepIdx || targetIdx > maxChildIdx) continue;

            // Ideal chunk respects both usableOnTarget and balanced ~45-55% split of donorTask
            const desiredTargetShare = Math.min(
              usableOnTarget,
              Math.max(20, Math.floor((donorTask.estimatedMinutes * 0.55) / 5) * 5),
              donorTask.estimatedMinutes - 20
            );
            const targetMins = Math.floor(desiredTargetShare / 5) * 5;
            const keptMins = donorTask.estimatedMinutes - targetMins;
            if (targetMins < 20 || keptMins < 20) continue;

            const earlierIsTarget = targetIdx < donorIdx;
            const part1Mins = earlierIsTarget ? targetMins : keptMins;
            const part2Mins = earlierIsTarget ? keptMins : targetMins;
            const part1Day = earlierIsTarget ? target.dayDate : donorDayStat.dayDate;
            const part2Day = earlierIsTarget ? donorDayStat.dayDate : target.dayDate;

            const units = splitUnitsConservatively(donorTask.plannedUnits, [part1Mins, part2Mins]);
            const groupId = donorTask.splitGroupId || `split_${donorTask.internalId}`;
            const baseTitle = stripPartSuffix(donorTask.title);
            const parentRef =
              donorTask.parentTaskId || donorTask.sourceTaskId || donorTask.internalId;

            const part1Id = `${donorTask.internalId}_ra`;
            const part2Id = `${donorTask.internalId}_rb`;

            const part1: InternalTaskNode = {
              ...donorTask,
              internalId: part1Id,
              externalIds: earlierIsTarget ? [] : donorTask.externalIds,
              sourceTaskId: earlierIsTarget ? undefined : donorTask.sourceTaskId,
              parentTaskId: parentRef,
              title: `${baseTitle.slice(0, 175)} (Part 1/2)`,
              estimatedMinutes: part1Mins,
              plannedUnits: units[0],
              assignedDayDate: part1Day,
              prereqIds: [...donorTask.prereqIds],
              splitGroupId: groupId,
              partIndex: 1,
              partTotal: 2,
            };

            const part2: InternalTaskNode = {
              ...donorTask,
              internalId: part2Id,
              externalIds: earlierIsTarget ? donorTask.externalIds : [],
              sourceTaskId: earlierIsTarget ? donorTask.sourceTaskId : undefined,
              parentTaskId: parentRef,
              title: `${baseTitle.slice(0, 175)} (Part 2/2)`,
              estimatedMinutes: part2Mins,
              plannedUnits: units[1],
              assignedDayDate: part2Day,
              prereqIds: [part1Id],
              splitGroupId: groupId,
              partIndex: 2,
              partTotal: 2,
            };

            const nextDonorDayTasks = (assignedByDay.get(donorDayStat.dayDate) ?? [])
              .filter((t) => t.internalId !== donorTask.internalId)
              .concat(earlierIsTarget ? part2 : part1);
            const nextTargetDayTasks = (assignedByDay.get(target.dayDate) ?? []).concat(
              earlierIsTarget ? part1 : part2
            );

            if (
              !canPackDayTasks(donorDayStat.dayDate, nextDonorDayTasks) ||
              !canPackDayTasks(target.dayDate, nextTargetDayTasks)
            ) {
              continue;
            }

            // Simulate utilization variance impact
            usedMinutesByDay.set(donorDayStat.dayDate, donorDayStat.used - targetMins);
            usedMinutesByDay.set(target.dayDate, target.used + targetMins);
            const nextVar = computeUtilVariance();
            if (!(target.used === 0 || nextVar < currentVar * 0.96)) {
              usedMinutesByDay.set(donorDayStat.dayDate, donorDayStat.used);
              usedMinutesByDay.set(target.dayDate, target.used);
              continue;
            }

            // Commit rescue split cleanly
            assignedByDay.set(donorDayStat.dayDate, nextDonorDayTasks);
            assignedByDay.set(target.dayDate, nextTargetDayTasks);
            nodeMap.delete(donorTask.internalId);
            nodeMap.set(part1Id, part1);
            nodeMap.set(part2Id, part2);

            const donorChildren = childrenMap.get(donorTask.internalId) ?? [];
            childrenMap.set(part1Id, [part2Id]);
            childrenMap.set(part2Id, donorChildren);
            childrenMap.delete(donorTask.internalId);
            for (const cid of donorChildren) {
              const childNode = nodeMap.get(cid);
              if (childNode) {
                childNode.prereqIds = childNode.prereqIds.map((pid) =>
                  pid === donorTask.internalId ? part2Id : pid
                );
              }
            }
            for (const pid of donorTask.prereqIds) {
              const arr = (childrenMap.get(pid) ?? []).filter(
                (id) => id !== donorTask.internalId
              );
              arr.push(part1Id);
              childrenMap.set(pid, arr);
            }

            syncSplitGroupMetadata(groupId);
            report.capacityAdjustments += 1;
            rescued = true;
            break;
          }
          if (rescued) break;
        }
        if (rescued) break;
      }

      if (!rescued) break;
    }
  }

  // 8. Global Variance-Reduction Smoothing Pass (only moves when variance strictly improves)

  if (datesToPlan.length > 1) {
    const maxSmoothIters = Math.min(120, Math.max(25, datesToPlan.length * 4));
    const maxSpreadThreshold = datesToPlan.length > 7 ? 0.22 : 0.2;
    for (let iter = 0; iter < maxSmoothIters; iter++) {
      const currentVar = computeUtilVariance();
      if (currentVar < 0.004) break;

      let bestMove: {
        node: InternalTaskNode;
        fromDay: string;
        toDay: string;
        nextVar: number;
      } | null = null;

      // Sort days by utilization descending
      const sortedDays = [...datesToPlan].sort((a, b) => {
        const ua = (usedMinutesByDay.get(a) ?? 0) / Math.max(1, availableCapacityByDay.get(a) ?? 1);
        const ub = (usedMinutesByDay.get(b) ?? 0) / Math.max(1, availableCapacityByDay.get(b) ?? 1);
        return ub - ua;
      });

      const donorDay = sortedDays[0];
      const donorTasksOnDay = assignedByDay.get(donorDay) ?? [];
      const donorUtil =
        (usedMinutesByDay.get(donorDay) ?? 0) / Math.max(1, availableCapacityByDay.get(donorDay) ?? 1);
      const lowestDay = sortedDays[sortedDays.length - 1];
      const lowestUtil =
        (usedMinutesByDay.get(lowestDay) ?? 0) / Math.max(1, availableCapacityByDay.get(lowestDay) ?? 1);
      const shouldSmoothDonor =
        donorUtil > 0.55 || (donorTasksOnDay.length >= 2 && donorUtil > 0.38);
      if (!shouldSmoothDonor || donorUtil - lowestUtil <= maxSpreadThreshold) break;

      for (const candidate of donorTasksOnDay) {
        if (candidate.isFixedTime) continue;
        if (candidate.splitGroupId && donorTasksOnDay.length === 1) continue;
        const minDepIdx = Math.max(
          0,
          ...candidate.prereqIds.map((pid) => {
            const pDay = nodeMap.get(pid)?.assignedDayDate;
            return pDay ? dateIndexMap.get(pDay) ?? 0 : 0;
          })
        );
        const childIndices = (childrenMap.get(candidate.internalId) ?? [])
          .map((cid) => nodeMap.get(cid)?.assignedDayDate)
          .filter((d): d is string => Boolean(d))
          .map((d) => dateIndexMap.get(d) ?? datesToPlan.length - 1);
        const maxChildIdx =
          childIndices.length > 0 ? Math.min(...childIndices) : datesToPlan.length - 1;

        for (const receiverDay of sortedDays.slice(1).reverse()) {
          const rIdx = dateIndexMap.get(receiverDay) ?? 0;
          if (rIdx < minDepIdx || rIdx > maxChildIdx) continue;
          if (
            !isDayAllowedForPrefs(
              candidate.effectivePrefs,
              candidate.dueDate,
              receiverDay,
              candidate.matchedCategory,
              candidate.matchedSubcategory
            )
          ) {
            continue;
          }
          if (!canAddToDayRespectingMaxSessions(candidate, receiverDay)) {
            continue;
          }
          const rCap = availableCapacityByDay.get(receiverDay) ?? 0;
          const rUsed = usedMinutesByDay.get(receiverDay) ?? 0;
          if (rUsed + candidate.estimatedMinutes > rCap) continue;
          if (!canPackDayTasks(receiverDay, [...(assignedByDay.get(receiverDay) ?? []), candidate])) {
            continue;
          }

          // Simulate move
          usedMinutesByDay.set(donorDay, (usedMinutesByDay.get(donorDay) ?? 0) - candidate.estimatedMinutes);
          usedMinutesByDay.set(receiverDay, rUsed + candidate.estimatedMinutes);
          const nextVar = computeUtilVariance();
          // Revert simulation
          usedMinutesByDay.set(donorDay, (usedMinutesByDay.get(donorDay) ?? 0) + candidate.estimatedMinutes);
          usedMinutesByDay.set(receiverDay, rUsed);

          // Move when it strictly reduces global utilization variance (> 4% drop)
          if (nextVar < currentVar * 0.96 && (!bestMove || nextVar < bestMove.nextVar)) {
            bestMove = { node: candidate, fromDay: donorDay, toDay: receiverDay, nextVar };
          }
        }
      }

      if (!bestMove) break;

      const { node, fromDay, toDay } = bestMove;
      assignedByDay.set(
        fromDay,
        (assignedByDay.get(fromDay) ?? []).filter((t) => t.internalId !== node.internalId)
      );
      usedMinutesByDay.set(fromDay, (usedMinutesByDay.get(fromDay) ?? 0) - node.estimatedMinutes);
      node.assignedDayDate = toDay;
      assignedByDay.get(toDay)!.push(node);
      usedMinutesByDay.set(toDay, (usedMinutesByDay.get(toDay) ?? 0) + node.estimatedMinutes);
      report.capacityAdjustments += 1;
    }
  }

  // 9. Non-overlapping wall-clock slot placement per day
  // Respects sleep windows (hard block!), classes, Google Calendar, locked tasks, dependencies,
  // clusters same-environment context blocks, and inserts short recovery breaks between heavy runs.
  const scheduledOrdered: InternalTaskNode[] = [];
  const contextBlocksByDay = new Map<string, ContextBlockGroup[]>();
  const breaksByDay = new Map<string, ScheduledBreakBlock[]>();
  let contextSwitchesCount = 0;

  for (let dayIdx = 0; dayIdx < datesToPlan.length; dayIdx++) {
    const dayDate = datesToPlan[dayIdx];
    const dayNodes = assignedByDay.get(dayDate) ?? [];
    if (dayNodes.length === 0) {
      contextBlocksByDay.set(dayDate, []);
      breaksByDay.set(dayDate, []);
      continue;
    }

    const sortedDayNodes = sortDayNodesTopologically(dayNodes);
    const daySleepSummary = sleepSummaries.get(dayDate);
    const dayMinBound =
      daySleepSummary && daySleepSummary.freeAwakeIntervals.length > 0
        ? Math.max(0, daySleepSummary.freeAwakeIntervals[0].startMinutes)
        : DAY_START_MIN;
    const dayMaxBound =
      daySleepSummary && daySleepSummary.freeAwakeIntervals.length > 0
        ? Math.min(1440, daySleepSummary.freeAwakeIntervals[daySleepSummary.freeAwakeIntervals.length - 1].endMinutes)
        : DAY_END_MIN;

    const initialBusyIntervals: Array<[number, number]> = [
      ...(sleepIntervalsByDay.get(dayDate) ?? []),
      ...(externalIntervalsByDay.get(dayDate) ?? []),
      ...(lockedIntervalsByDay.get(dayDate) ?? []),
    ];

    const attemptNaturalPlacement = (): {
      ok: boolean;
      placed: InternalTaskNode[];
      breaks: ScheduledBreakBlock[];
      switchesDelta: number;
      localDiagnostics: SchedulingConflictDiagnostic[];
      localConflictsResolved: number;
      localDependencyReorders: number;
    } => {
      const busyIntervals = [...initialBusyIntervals];
      const placedRecords: Array<{
        node: InternalTaskNode;
        startMin: number;
        endMin: number;
      }> = [];
      const localDiagnostics: SchedulingConflictDiagnostic[] = [];
      let localConflictsResolved = 0;
      let localDependencyReorders = 0;
      const placedEndById = new Map<string, number>();
      const placedEndByTargetId = new Map<string, number>();

      for (const task of sortedDayNodes) {
        const { nodeMinBound, nodeMaxBound } = getNodeDayBounds(dayDate, task);
        let minStart = nodeMinBound;
        for (const pid of task.prereqIds) {
          const pEnd = placedEndById.get(pid);
          if (typeof pEnd === 'number' && pEnd > minStart) {
            minStart = pEnd;
          }
        }
        for (const reqTargetId of task.sameDayBeforeTargetIds) {
          const tEnd = placedEndByTargetId.get(reqTargetId);
          if (typeof tEnd === 'number' && tEnd > minStart) {
            minStart = tEnd;
          }
        }

        const hasOverlapRange = (
          candidateStart: number,
          winStart = nodeMinBound,
          winEnd = nodeMaxBound
        ) => {
          const candidateEnd = candidateStart + task.estimatedMinutes;
          if (candidateStart < Math.max(nodeMinBound, winStart, minStart)) return true;
          if (candidateEnd > Math.min(nodeMaxBound, winEnd)) return true;
          return busyIntervals.some(([bs, be]) => candidateStart < be && bs < candidateEnd);
        };

        const hasCrowdedNeighbor = (candidateStart: number) => {
          const candidateEnd = candidateStart + task.estimatedMinutes;
          return placedRecords.some((rec) => {
            const needGapBefore =
              rec.node.environmentCategoryId !== task.environmentCategoryId ||
              rec.endMin - rec.startMin >= 90 ||
              task.estimatedMinutes >= 90;
            const gapNeeded = needGapBefore ? 10 : 0;
            if (gapNeeded === 0) return false;
            return (
              (candidateStart >= rec.endMin && candidateStart < rec.endMin + gapNeeded) ||
              (rec.startMin >= candidateEnd && rec.startMin < candidateEnd + gapNeeded)
            );
          });
        };

        const prefStart = toMinutes(task.preferredScheduledTime);
        if (prefStart < minStart) {
          localDependencyReorders += 1;
        }

        let startMin = -1;
        let found = false;
        let matchedWindowIdx = -1;

        // 1. Try ordered preferred time windows in strict user priority order
        for (let wIdx = 0; wIdx < task.orderedWindows.length; wIdx++) {
          const win = task.orderedWindows[wIdx];
          const wStart = Math.max(nodeMinBound, win.startMin, minStart);
          const wEnd = Math.min(nodeMaxBound, win.endMin);
          if (wEnd - wStart < task.estimatedMinutes) continue;

          // If this window has preferredScheduledTime inside it (or fixed exact clock), test it first
          const prefAnchor =
            wIdx === 0 &&
            task.hasExplicitClockTime &&
            prefStart >= wStart &&
            prefStart + task.estimatedMinutes <= wEnd
              ? prefStart
              : -1;

          if (prefAnchor >= 0 && !hasOverlapRange(prefAnchor, wStart, wEnd)) {
            startMin = prefAnchor;
            found = true;
            matchedWindowIdx = wIdx;
            break;
          }

          // For fixed_time with explicit clock time and no customRange/preset widening, don't drift away from anchor
          if (
            task.isFixedTime &&
            task.hasExplicitClockTime &&
            !task.effectivePrefs.preferredTimeWindows?.length &&
            !task.effectivePrefs.customTimeRange
          ) {
            if (!hasOverlapRange(prefStart, nodeMinBound, nodeMaxBound)) {
              startMin = prefStart;
              found = true;
              matchedWindowIdx = wIdx;
              break;
            }
            continue;
          }

          // Pass A inside this window: prefer slots that keep a clean 10m context/recovery gap
          let spacedCandidate = wStart;
          while (spacedCandidate + task.estimatedMinutes <= wEnd) {
            if (
              !hasOverlapRange(spacedCandidate, wStart, wEnd) &&
              !hasCrowdedNeighbor(spacedCandidate)
            ) {
              startMin = spacedCandidate;
              found = true;
              matchedWindowIdx = wIdx;
              break;
            }
            spacedCandidate += 5;
          }
          if (found) break;

          // Pass B inside this window: earliest non-overlapping slot
          let candidate = wStart;
          while (candidate + task.estimatedMinutes <= wEnd) {
            if (!hasOverlapRange(candidate, wStart, wEnd)) {
              startMin = candidate;
              found = true;
              matchedWindowIdx = wIdx;
              break;
            }
            candidate += 5;
          }
          if (found) break;
        }

        // 2. Standard awake daytime fallback ONLY if NOT fixed_time (scans chronologically AM -> PM without PM-blocking)
        if (!found && !task.isFixedTime) {
          const orderedFallbackWindows: Array<readonly [number, number]> = [
            [TIME_WINDOW_BOUNDS.morning.startMin, TIME_WINDOW_BOUNDS.morning.endMin],
            [TIME_WINDOW_BOUNDS.afternoon.startMin, TIME_WINDOW_BOUNDS.afternoon.endMin],
            [TIME_WINDOW_BOUNDS.evening.startMin, TIME_WINDOW_BOUNDS.evening.endMin],
            [TIME_WINDOW_BOUNDS.early_morning.startMin, TIME_WINDOW_BOUNDS.early_morning.endMin],
            [TIME_WINDOW_BOUNDS.night.startMin, TIME_WINDOW_BOUNDS.night.endMin],
          ];
          for (const [fwStart, fwEnd] of orderedFallbackWindows) {
            const wStart = Math.max(nodeMinBound, fwStart, minStart);
            const wEnd = Math.min(nodeMaxBound, fwEnd);
            if (wEnd - wStart < task.estimatedMinutes) continue;

            let spacedCandidate = wStart;
            while (spacedCandidate + task.estimatedMinutes <= wEnd) {
              if (
                !hasOverlapRange(spacedCandidate, wStart, wEnd) &&
                !hasCrowdedNeighbor(spacedCandidate)
              ) {
                startMin = spacedCandidate;
                found = true;
                break;
              }
              spacedCandidate += 5;
            }
            if (found) break;

            let candidate = wStart;
            while (candidate + task.estimatedMinutes <= wEnd) {
              if (!hasOverlapRange(candidate, wStart, wEnd)) {
                startMin = candidate;
                found = true;
                break;
              }
              candidate += 5;
            }
            if (found) break;
          }

          if (!found) {
            let candidate = Math.max(nodeMinBound, minStart);
            while (candidate + task.estimatedMinutes <= nodeMaxBound) {
              if (!hasOverlapRange(candidate, nodeMinBound, nodeMaxBound)) {
                startMin = candidate;
                found = true;
                break;
              }
              candidate += 5;
            }
          }
        }

        if (!found) {
          return {
            ok: false,
            placed: [],
            breaks: [],
            switchesDelta: 0,
            localDiagnostics: [],
            localConflictsResolved: 0,
            localDependencyReorders: 0,
          };
        }

        const primaryWin = task.orderedWindows[0];
        const appliedConstraints: string[] = [`Priority: ${task.priority}`];
        if (task.matchedSubcategory) {
          appliedConstraints.push(
            `Subcategory: ${task.matchedSubcategory.name} (${formatRecurrenceSummary(
              task.matchedSubcategory.recurrenceType,
              task.matchedSubcategory.recurrenceConfig
            )})`
          );
        }
        if (task.effectivePrefs.workFrequency === 'daily' || task.effectivePrefs.mustHappenDaily) {
          appliedConstraints.push('Daily frequency');
        } else if (task.effectivePrefs.workFrequency === 'selected_days') {
          appliedConstraints.push('Selected weekdays');
        } else if (task.effectivePrefs.workFrequency === 'specific_dates') {
          appliedConstraints.push('Specific dates');
        }
        if (task.sameDayBeforeTargetIds.length > 0 || task.prereqIds.length > 0) {
          appliedConstraints.push('Ordered dependency');
        }
        if ((task.effectivePrefs.requiredBreakMinutes ?? 0) > 0) {
          appliedConstraints.push(`${task.effectivePrefs.requiredBreakMinutes}m break`);
        }

        const matchKind: TaskScheduleExplanation['preferenceMatch'] = task.isFixedTime
          ? 'fixed_locked'
          : matchedWindowIdx === 0 && primaryWin?.key === 'anytime' && !task.effectivePrefs.preferredTimeWindows?.length
          ? 'flexible_fit'
          : matchedWindowIdx === 0
          ? 'exact_preferred'
          : 'fallback_window';

        if (matchKind === 'fallback_window' && primaryWin && primaryWin.key !== 'anytime') {
          localConflictsResolved += 1;
          const resolvedWindowLabel = classifyTimeWindowFromMinutes(startMin).label;
          appliedConstraints.push(`Fallback slot (wanted ${primaryWin.label}, moved to ${resolvedWindowLabel})`);
          const blocker = inspectSlotBlockers(dayDate, Math.max(nodeMinBound, primaryWin.startMin), task.estimatedMinutes);
          const diagReason: ConflictReasonCode =
            blocker.reasonCode === 'insufficient_daily_capacity'
              ? 'preferred_window_unavailable'
              : blocker.reasonCode;
          localDiagnostics.push({
            id: `diag_win_${task.internalId}_${dayDate}`,
            taskId: task.sourceTaskId,
            targetId: task.targetId,
            title: task.title,
            dayDate,
            requestedWindow: primaryWin.label,
            resolvedTimeWindow: resolvedWindowLabel,
            reasonCode: diagReason,
            conditionCode: mapConflictReasonToConditionCode(diagReason),
            resolutionStatus: 'resolved_soft_shift',
            severity: 'warning',
            explanation: `Preferred ${primaryWin.label} window unavailable on ${dayDate} (${blocker.detail}). Resolved by shifting to ${resolvedWindowLabel} (${fromMinutes(startMin)}–${fromMinutes(startMin + task.estimatedMinutes)}).`,
            blockingEntityTitle: blocker.blockingTitle,
            alternatives: [
              {
                actionType: 'shift_time_window',
                label: `Keep ${fromMinutes(startMin)} ${resolvedWindowLabel} slot`,
                description: `Fits cleanly outside commitments from ${fromMinutes(startMin)} to ${fromMinutes(startMin + task.estimatedMinutes)}.`,
                suggestedDayDate: dayDate,
                suggestedStartTime: fromMinutes(startMin),
              },
            ],
          });
        } else if (primaryWin && primaryWin.key !== 'anytime') {
          appliedConstraints.push(`Window: ${primaryWin.label}`);
        }

        const startLabel = fromMinutes(startMin);
        const endLabel = fromMinutes(startMin + task.estimatedMinutes);
        const sourceLabel =
          task.preferenceProvenance === 'task_explicit'
            ? 'task override'
            : task.preferenceProvenance === 'target_explicit' ||
              task.preferenceProvenance === 'target_inherited'
            ? 'target preference'
            : task.preferenceProvenance === 'subcategory_default'
            ? 'subcategory rule'
            : task.preferenceProvenance === 'category_default'
            ? 'category default'
            : 'optimizer default';
        task.scheduleExplanation = {
          preferenceMatch: matchKind,
          summary:
            matchKind === 'fixed_locked'
              ? `Locked at ${startLabel}–${endLabel} (${primaryWin?.label || 'Fixed time'}) per ${sourceLabel}.`
              : matchKind === 'exact_preferred'
              ? `Scheduled ${startLabel}–${endLabel} in preferred ${primaryWin?.label || 'window'} (${sourceLabel}).`
              : matchKind === 'fallback_window'
              ? `Placed ${startLabel}–${endLabel} in ${classifyTimeWindowFromMinutes(startMin).label} because ${primaryWin?.label || 'preferred window'} was occupied.`
              : `Scheduled ${startLabel}–${endLabel} flexibly around classes, calendar, and focus balance.`,
          appliedConstraints,
          preferenceSource: task.preferenceProvenance,
        };

        const taskEnd = startMin + task.estimatedMinutes;
        const taskBreak = task.effectivePrefs.requiredBreakMinutes ?? 0;
        busyIntervals.push([startMin, Math.min(1440, taskEnd + taskBreak)]);
        task.resolvedScheduledTime = startLabel;
        task.preferredTimeBlock = inferTimeBlockFromMinutes(startMin);
        placedEndById.set(task.internalId, taskEnd + taskBreak);
        placedEndByTargetId.set(
          task.targetId,
          Math.max(placedEndByTargetId.get(task.targetId) ?? 0, taskEnd + taskBreak)
        );
        placedRecords.push({ node: task, startMin, endMin: taskEnd });
      }

      // Derive breaks and context switches strictly in chronological AM -> PM order
      placedRecords.sort(
        (a, b) => a.startMin - b.startMin || a.node.title.localeCompare(b.node.title)
      );
      const dayBreaks: ScheduledBreakBlock[] = [];
      let switchesDelta = 0;
      let prevEnvId: string | null = null;
      let prevEnd = -1;
      let consecutiveFocusMins = 0;
      for (const rec of placedRecords) {
        const isEnvSwitch = prevEnvId !== null && prevEnvId !== rec.node.environmentCategoryId;
        if (isEnvSwitch) switchesDelta += 1;
        if (
          prevEnd > 0 &&
          rec.startMin > prevEnd &&
          rec.startMin - prevEnd <= 20 &&
          !initialBusyIntervals.some(([bs, be]) => prevEnd < be && bs < rec.startMin)
        ) {
          dayBreaks.push({
            dayDate,
            startTime: fromMinutes(prevEnd),
            endTime: fromMinutes(rec.startMin),
            durationMinutes: rec.startMin - prevEnd,
            kind: consecutiveFocusMins >= 90 ? 'recovery_break' : 'transition_break',
            label:
              consecutiveFocusMins >= 90
                ? 'Recovery Pause'
                : isEnvSwitch
                ? 'Context Reset Break'
                : 'Short Transition',
          });
          consecutiveFocusMins = 0;
        }
        prevEnvId = rec.node.environmentCategoryId;
        prevEnd = rec.endMin;
        consecutiveFocusMins += rec.node.estimatedMinutes;
      }

      return {
        ok: true,
        placed: placedRecords.map((r) => r.node),
        breaks: dayBreaks,
        switchesDelta,
        localDiagnostics,
        localConflictsResolved,
        localDependencyReorders,
      };
    };

    const naturalRes = attemptNaturalPlacement();
    let dayResult: { ok: boolean; placed: InternalTaskNode[]; breaks: ScheduledBreakBlock[]; switchesDelta: number } = naturalRes;

    if (naturalRes.ok) {
      report.conflictsResolved += naturalRes.localConflictsResolved;
      report.dependencyReorders += naturalRes.localDependencyReorders;
      conflictDiagnostics.push(...naturalRes.localDiagnostics);
    }

    // Step 9a: Same-day compaction fallback if preferred times fragmented contiguous slots
    if (!dayResult.ok) {
      const compacted = packDayNodesEarliest(dayDate, sortedDayNodes);
      if (compacted.fits) {
        const dayBreaks: ScheduledBreakBlock[] = [];
        let prevEnv: string | null = null;
        let prevEnd = -1;
        let switchesDelta = 0;
        const placedList: InternalTaskNode[] = [];
        for (const item of compacted.placed) {
          if (prevEnv !== null && prevEnv !== item.node.environmentCategoryId) {
            switchesDelta += 1;
          }
          if (
            prevEnd > 0 &&
            item.startMin > prevEnd &&
            item.startMin - prevEnd <= 20
          ) {
            dayBreaks.push({
              dayDate,
              startTime: fromMinutes(prevEnd),
              endTime: fromMinutes(item.startMin),
              durationMinutes: item.startMin - prevEnd,
              kind: prevEnv !== item.node.environmentCategoryId ? 'transition_break' : 'recovery_break',
              label:
                prevEnv !== item.node.environmentCategoryId
                  ? 'Context Reset Break'
                  : 'Short Transition',
            });
          }
          const primaryWin = item.node.orderedWindows[0];
          const isExact =
            item.matchedWindowKey !== undefined &&
            primaryWin &&
            item.matchedWindowKey === primaryWin.key;
          item.node.resolvedScheduledTime = fromMinutes(item.startMin);
          item.node.preferredTimeBlock = inferTimeBlockFromMinutes(item.startMin);
          const resolvedWindowLabel = classifyTimeWindowFromMinutes(item.startMin).label;
          if (!item.node.isFixedTime && !isExact && primaryWin && primaryWin.key !== 'anytime') {
            report.conflictsResolved += 1;
            const { nodeMinBound } = getNodeDayBounds(dayDate, item.node);
            const blocker = inspectSlotBlockers(
              dayDate,
              Math.max(nodeMinBound, primaryWin.startMin),
              item.node.estimatedMinutes
            );
            const diagReason: ConflictReasonCode =
              blocker.reasonCode === 'insufficient_daily_capacity'
                ? 'preferred_window_unavailable'
                : blocker.reasonCode;
            conflictDiagnostics.push({
              id: `diag_win_${item.node.internalId}_${dayDate}`,
              taskId: item.node.sourceTaskId,
              targetId: item.node.targetId,
              title: item.node.title,
              dayDate,
              requestedWindow: primaryWin.label,
              resolvedTimeWindow: resolvedWindowLabel,
              reasonCode: diagReason,
              conditionCode: mapConflictReasonToConditionCode(diagReason),
              resolutionStatus: 'resolved_soft_shift',
              severity: 'warning',
              explanation: `Preferred ${primaryWin.label} window unavailable on ${dayDate} (${blocker.detail}). Resolved by shifting to ${resolvedWindowLabel} (${fromMinutes(item.startMin)}–${fromMinutes(item.endMin)}).`,
              blockingEntityTitle: blocker.blockingTitle,
              alternatives: [
                {
                  actionType: 'shift_time_window',
                  label: `Keep ${fromMinutes(item.startMin)} ${resolvedWindowLabel} slot`,
                  description: `Fits cleanly from ${fromMinutes(item.startMin)} to ${fromMinutes(item.endMin)}.`,
                  suggestedDayDate: dayDate,
                  suggestedStartTime: fromMinutes(item.startMin),
                },
              ],
            });
          }
          item.node.scheduleExplanation = {
            preferenceMatch: item.node.isFixedTime
              ? 'fixed_locked'
              : isExact
              ? 'exact_preferred'
              : 'fallback_window',
            summary: `Compacted to ${fromMinutes(item.startMin)}–${fromMinutes(item.endMin)} on ${dayDate} to avoid overlap.`,
            appliedConstraints: [`Priority: ${item.node.priority}`],
            preferenceSource: item.node.preferenceProvenance,
          };
          placedList.push(item.node);
          prevEnv = item.node.environmentCategoryId;
          prevEnd = item.endMin;
        }
        dayResult = { ok: true, placed: placedList, breaks: dayBreaks, switchesDelta };
      } else {
        // Step 9b: Strictly prevent overlapping slot placement — relocate or cleanly unschedule fitting subset
        const remainingNodes: InternalTaskNode[] = [];
        const droppedNodes: InternalTaskNode[] = [];
        for (const candidate of sortedDayNodes) {
          const prereqDropped = candidate.prereqIds.some((pid) => droppedNodes.some((d) => d.internalId === pid));
          if (!prereqDropped && canPackDayTasks(dayDate, [...remainingNodes, candidate])) {
            remainingNodes.push(candidate);
          } else {
            droppedNodes.push(candidate);
          }
        }

        assignedByDay.set(dayDate, remainingNodes);
        usedMinutesByDay.set(
          dayDate,
          remainingNodes.reduce((s, n) => s + n.estimatedMinutes, 0)
        );

        const packedSubset = packDayNodesEarliest(dayDate, remainingNodes);
        const dayBreaks: ScheduledBreakBlock[] = [];
        let prevEnv: string | null = null;
        let prevEnd = -1;
        let switchesDelta = 0;
        const placedList: InternalTaskNode[] = [];
        for (const item of packedSubset.placed) {
          if (prevEnv !== null && prevEnv !== item.node.environmentCategoryId) switchesDelta += 1;
          if (prevEnd > 0 && item.startMin > prevEnd && item.startMin - prevEnd <= 20) {
            dayBreaks.push({
              dayDate,
              startTime: fromMinutes(prevEnd),
              endTime: fromMinutes(item.startMin),
              durationMinutes: item.startMin - prevEnd,
              kind: prevEnv !== item.node.environmentCategoryId ? 'transition_break' : 'recovery_break',
              label: prevEnv !== item.node.environmentCategoryId ? 'Context Reset Break' : 'Short Transition',
            });
          }
          item.node.resolvedScheduledTime = fromMinutes(item.startMin);
          item.node.preferredTimeBlock = inferTimeBlockFromMinutes(item.startMin);
          item.node.scheduleExplanation = {
            preferenceMatch: item.node.isFixedTime ? 'fixed_locked' : 'flexible_fit',
            summary: `Scheduled ${fromMinutes(item.startMin)}–${fromMinutes(item.endMin)} inside non-overlapping awake capacity.`,
            appliedConstraints: [`Priority: ${item.node.priority}`],
            preferenceSource: item.node.preferenceProvenance,
          };
          placedList.push(item.node);
          prevEnv = item.node.environmentCategoryId;
          prevEnd = item.endMin;
        }
        dayResult = { ok: true, placed: placedList, breaks: dayBreaks, switchesDelta };

        const cascadeUnscheduleChildren = (
          parentNode: InternalTaskNode,
          rootTitle: string,
          rootCode: StandardConflictConditionCode,
          chainPrefix: string[]
        ) => {
          for (const cid of childrenMap.get(parentNode.internalId) ?? []) {
            const cNode = nodeMap.get(cid);
            if (!cNode || !cNode.assignedDayDate) continue;
            const cDay = cNode.assignedDayDate;
            assignedByDay.set(
              cDay,
              (assignedByDay.get(cDay) ?? []).filter((t) => t.internalId !== cid)
            );
            usedMinutesByDay.set(cDay, Math.max(0, (usedMinutesByDay.get(cDay) ?? 0) - cNode.estimatedMinutes));
            cNode.assignedDayDate = undefined;
            cNode.unscheduledConflictCode = 'dependency_blocked';
            cNode.unscheduledBlockerTitle = parentNode.title;
            cNode.unscheduledRootCauseTitle = rootTitle;
            cNode.unscheduledRootCauseCode = rootCode;
            const nextChain = [...chainPrefix, cNode.title];
            cNode.unscheduledDependencyChain = nextChain;
            cNode.unscheduledReason = `Blocked by unscheduled prerequisite "${parentNode.title}"${
              rootTitle !== parentNode.title ? ` (root cause: "${rootTitle}" — ${rootCode})` : ` (root cause: ${rootCode})`
            }.`;
            unscheduledNodes.push(cNode);
            cascadeUnscheduleChildren(cNode, rootTitle, rootCode, nextChain);
          }
        };

        for (const dropped of droppedNodes) {
          dropped.assignedDayDate = undefined;
          const childIndices = (childrenMap.get(dropped.internalId) ?? [])
            .map((cid) => nodeMap.get(cid)?.assignedDayDate)
            .filter((d): d is string => Boolean(d))
            .map((d) => dateIndexMap.get(d) ?? datesToPlan.length - 1);
          const maxChildIdx =
            childIndices.length > 0 ? Math.min(...childIndices) : datesToPlan.length - 1;

          let relocated = false;
          for (let altIdx = dayIdx + 1; altIdx <= maxChildIdx; altIdx++) {
            const altDay = datesToPlan[altIdx];
            if (
              !isDayAllowedForPrefs(
                dropped.effectivePrefs,
                dropped.dueDate,
                altDay,
                dropped.matchedCategory,
                dropped.matchedSubcategory
              )
            ) {
              continue;
            }
            if (!canAddToDayRespectingMaxSessions(dropped, altDay)) continue;
            const altCap = availableCapacityByDay.get(altDay) ?? 0;
            const altUsed = usedMinutesByDay.get(altDay) ?? 0;
            if (altUsed + dropped.estimatedMinutes > altCap) continue;
            if (!canPackDayTasks(altDay, [...(assignedByDay.get(altDay) ?? []), dropped])) continue;
            dropped.assignedDayDate = altDay;
            assignedByDay.get(altDay)!.push(dropped);
            usedMinutesByDay.set(altDay, altUsed + dropped.estimatedMinutes);
            report.capacityAdjustments += 1;
            relocated = true;
            break;
          }

          if (!relocated) {
            const primaryWin = dropped.orderedWindows[0];
            const inspectStart = primaryWin ? primaryWin.startMin : toMinutes(dropped.preferredScheduledTime);
            const blocker = inspectSlotBlockers(dayDate, inspectStart, dropped.estimatedMinutes);
            const droppedReasonCode: ConflictReasonCode = dropped.isFixedTime
              ? blocker.reasonCode === 'insufficient_daily_capacity'
                ? 'fixed_time_unavailable'
                : blocker.reasonCode
              : blocker.reasonCode;
            dropped.unscheduledConflictCode = droppedReasonCode;
            dropped.unscheduledBlockerTitle = blocker.blockingTitle;
            dropped.unscheduledRootCauseTitle = dropped.title;
            dropped.unscheduledRootCauseCode = mapConflictReasonToConditionCode(droppedReasonCode);
            dropped.unscheduledReason =
              `No non-overlapping ${dropped.estimatedMinutes}m awake window available on ${dayDate} without colliding with sleep, classes, or calendar commitments.`;
            unscheduledNodes.push(dropped);
            cascadeUnscheduleChildren(
              dropped,
              dropped.title,
              dropped.unscheduledRootCauseCode,
              [dropped.title]
            );
          }
        }
      }
    }

    contextSwitchesCount += dayResult.switchesDelta;
    for (const placedTask of dayResult.placed) {
      scheduledOrdered.push(placedTask);
    }

    // Group adjacent same-environment tasks on `dayDate` into ContextBlockGroups
    const sortedPlaced = dayResult.placed
      .slice()
      .sort((a, b) => toMinutes(a.resolvedScheduledTime) - toMinutes(b.resolvedScheduledTime));
    const blocks: ContextBlockGroup[] = [];
    for (const t of sortedPlaced) {
      const tStart = toMinutes(t.resolvedScheduledTime);
      const tEnd = tStart + t.estimatedMinutes;
      const last = blocks[blocks.length - 1];
      if (
        last &&
        last.environmentCategoryId === t.environmentCategoryId &&
        tStart - toMinutes(last.endTime) <= 20
      ) {
        last.endTime = fromMinutes(Math.max(toMinutes(last.endTime), tEnd));
        last.totalMinutes += t.estimatedMinutes;
        last.taskTitles.push(t.title);
        t.contextBlockId = last.id;
      } else {
        const blockId = `ctx_${dayDate}_${t.environmentCategoryId}_${blocks.length + 1}`;
        blocks.push({
          id: blockId,
          dayDate,
          environmentCategoryId: t.environmentCategoryId,
          environmentName: envNameMap.get(t.environmentCategoryId) || t.category,
          startTime: t.resolvedScheduledTime,
          endTime: fromMinutes(tEnd),
          totalMinutes: t.estimatedMinutes,
          taskTitles: [t.title],
        });
        t.contextBlockId = blockId;
      }
    }

    contextBlocksByDay.set(dayDate, blocks);
    breaksByDay.set(dayDate, dayResult.breaks);
  }

  // 9b-audit: Hard Schedule Integrity Audit Gate — reject any invalid session before output
  const preservedWeeklyCountsBySubId = new Map<string, Map<string, number>>();
  for (const ex of params.existingTasks ?? []) {
    if (!ex || (!ex.isDone && ex.status !== 'done' && !ex.locked)) continue;
    const matchedSub = resolveSubcategoryForItem({
      subcategoryId: ex.subcategoryId,
      subcategoryName: ex.subcategory,
      categoryId: inferEnvironmentIdForTask({
        environmentCategoryId: ex.environmentCategoryId,
        category: ex.category,
        title: ex.title,
      }),
      subcategories: subcategoriesList,
    });
    if (!matchedSub || matchedSub.recurrenceType !== 'weekly_frequency') continue;
    const wk = getWeekStartDate(ex.dayDate);
    const subMap = preservedWeeklyCountsBySubId.get(matchedSub.id) ?? new Map<string, number>();
    subMap.set(wk, (subMap.get(wk) ?? 0) + 1);
    preservedWeeklyCountsBySubId.set(matchedSub.id, subMap);
  }

  const toAuditCandidates = (items: InternalTaskNode[]) =>
    items.map((n) => ({
      internalId: n.internalId,
      sourceTaskId: n.sourceTaskId,
      parentTaskId: n.parentTaskId,
      splitGroupId: n.splitGroupId,
      partIndex: n.partIndex,
      partTotal: n.partTotal,
      stepNumber: n.stepNumber,
      stepTotal: n.stepTotal,
      prereqIds: n.prereqIds,
      targetId: n.targetId,
      dayDate: n.assignedDayDate || n.preferredDayDate,
      title: n.title,
      category: n.category,
      environmentCategoryId: n.environmentCategoryId,
      subcategoryId: n.subcategoryId,
      subcategory: n.subcategory,
      matchedCategory: n.matchedCategory,
      matchedSubcategory: n.matchedSubcategory,
      plannedUnits: n.plannedUnits,
      unitLabel: n.unitLabel,
      estimatedMinutes: n.estimatedMinutes,
      scheduledTime: n.resolvedScheduledTime,
      timeBlock: n.preferredTimeBlock,
      priority: n.priority,
      dueDate: n.dueDate,
      isFixedTime: n.isFixedTime,
      effectivePrefs: n.effectivePrefs,
      orderedWindows: n.orderedWindows,
    }));

  const firstAudit = runScheduleIntegrityAudit({
    scheduled: toAuditCandidates(scheduledOrdered),
    datesToPlan,
    todayDate: params.todayDate,
    sleepIntervalsByDay,
    externalIntervalsByDay,
    lockedIntervalsByDay,
    availableCapacityByDay,
    completedSourceIds,
    preservedWeeklyCountsBySubId,
  });

  if (firstAudit.rejected.length > 0) {
    const rejectedById = new Map(firstAudit.rejected.map((r) => [r.internalId, r]));
    const unschedIds = new Set(unscheduledNodes.map((u) => u.internalId));
    const affectedDays = new Set<string>();
    const affectedSplitGroups = new Set<string>();
    const rejectedNodeIds = new Set<string>();

    for (let idx = scheduledOrdered.length - 1; idx >= 0; idx--) {
      const node = scheduledOrdered[idx];
      const rej = rejectedById.get(node.internalId);
      if (!rej) continue;
      rejectedNodeIds.add(node.internalId);
      const oldDay = node.assignedDayDate;
      scheduledOrdered.splice(idx, 1);
      if (oldDay) {
        affectedDays.add(oldDay);
        const dayList = (assignedByDay.get(oldDay) ?? []).filter(
          (t) => t.internalId !== node.internalId
        );
        assignedByDay.set(oldDay, dayList);
        usedMinutesByDay.set(
          oldDay,
          dayList.reduce((s, t) => s + t.estimatedMinutes, 0)
        );
      }
      if (node.splitGroupId) affectedSplitGroups.add(node.splitGroupId);
      node.assignedDayDate = undefined;
      node.unscheduledConflictCode = rej.reasonCode;
      node.unscheduledReason = rej.reason;
      node.unscheduledBlockerTitle = rej.blockerTitle;
      if (!unschedIds.has(node.internalId)) {
        unschedIds.add(node.internalId);
        unscheduledNodes.push(node);
      }
    }

    // Reconcile dependency root causes across newly rejected nodes and drop stale soft-shift diagnostics
    for (const node of unscheduledNodes) {
      if (rejectedNodeIds.has(node.internalId) && node.unscheduledConflictCode === 'dependency_blocked') {
        const depRoot = resolveDependencyRootCause(node);
        node.unscheduledBlockerTitle = depRoot.immediateBlockerTitle;
        node.unscheduledRootCauseTitle = depRoot.rootCauseTitle;
        node.unscheduledRootCauseCode = depRoot.rootCauseCode;
        node.unscheduledDependencyChain = depRoot.chainTitles;
      }
    }
    for (let dIdx = conflictDiagnostics.length - 1; dIdx >= 0; dIdx--) {
      const diag = conflictDiagnostics[dIdx];
      if (diag.id.startsWith('diag_win_')) {
        const prefixMatch = Array.from(rejectedNodeIds).some((rid) =>
          diag.id.startsWith(`diag_win_${rid}_`)
        );
        if (prefixMatch) {
          conflictDiagnostics.splice(dIdx, 1);
        }
      }
    }

    for (const gid of affectedSplitGroups) {
      syncSplitGroupMetadata(gid);
    }

    for (const d of affectedDays) {
      const sortedPlaced = (assignedByDay.get(d) ?? [])
        .slice()
        .sort((a, b) => toMinutes(a.resolvedScheduledTime) - toMinutes(b.resolvedScheduledTime));
      const blocks: ContextBlockGroup[] = [];
      for (const t of sortedPlaced) {
        const tStart = toMinutes(t.resolvedScheduledTime);
        const tEnd = tStart + t.estimatedMinutes;
        const last = blocks[blocks.length - 1];
        if (
          last &&
          last.environmentCategoryId === t.environmentCategoryId &&
          tStart - toMinutes(last.endTime) <= 20
        ) {
          last.endTime = fromMinutes(Math.max(toMinutes(last.endTime), tEnd));
          last.totalMinutes += t.estimatedMinutes;
          last.taskTitles.push(t.title);
          t.contextBlockId = last.id;
        } else {
          const blockId = `ctx_${d}_${t.environmentCategoryId}_${blocks.length + 1}`;
          blocks.push({
            id: blockId,
            dayDate: d,
            environmentCategoryId: t.environmentCategoryId,
            environmentName: envNameMap.get(t.environmentCategoryId) || t.category,
            startTime: t.resolvedScheduledTime,
            endTime: fromMinutes(tEnd),
            totalMinutes: t.estimatedMinutes,
            taskTitles: [t.title],
          });
          t.contextBlockId = blockId;
        }
      }
      contextBlocksByDay.set(d, blocks);
    }
  }

  const postAudit = runScheduleIntegrityAudit({
    scheduled: toAuditCandidates(scheduledOrdered),
    datesToPlan,
    todayDate: params.todayDate,
    sleepIntervalsByDay,
    externalIntervalsByDay,
    lockedIntervalsByDay,
    availableCapacityByDay,
    completedSourceIds,
    preservedWeeklyCountsBySubId,
  });

  // Ensure every accepted task carries canonical timeBlock matching resolvedScheduledTime
  for (const t of scheduledOrdered) {
    t.preferredTimeBlock = inferTimeBlockFromMinutes(toMinutes(t.resolvedScheduledTime));
  }

  // 9c. Generate Conflict Diagnostics with Concrete Alternatives for unscheduled tasks & daily/consecutive rules
  for (const u of unscheduledNodes) {
    const reasonCode: ConflictReasonCode = u.unscheduledConflictCode || 'insufficient_daily_capacity';
    const alternatives: ConflictAlternativeOption[] = [];

    // Find next open free slot across the horizon even outside strict fixed window or preferred window
    for (const d of datesToPlan) {
      if (
        !isDayAllowedForPrefs(
          u.effectivePrefs,
          u.dueDate,
          d,
          u.matchedCategory,
          u.matchedSubcategory
        )
      ) {
        continue;
      }
      const cap = availableCapacityByDay.get(d) ?? 0;
      const used = usedMinutesByDay.get(d) ?? 0;
      if (used + u.estimatedMinutes > cap) continue;
      const packed = packDayNodesEarliest(d, assignedByDay.get(d) ?? []);
      const openSlot = packed.remainingFree.find(([s, e]) => e - s >= u.estimatedMinutes);
      if (openSlot) {
        if (u.isFixedTime) {
          alternatives.push({
            actionType: 'relax_fixed_time',
            label: `Allow flexible shift to ${d} at ${fromMinutes(openSlot[0])}`,
            description: `Relax fixed-time lock to use free window ${fromMinutes(openSlot[0])}–${fromMinutes(openSlot[0] + u.estimatedMinutes)}.`,
            suggestedDayDate: d,
            suggestedStartTime: fromMinutes(openSlot[0]),
          });
        } else {
          alternatives.push({
            actionType: 'shift_time_window',
            label: `Move to ${d} at ${fromMinutes(openSlot[0])}`,
            description: `Available awake capacity between ${fromMinutes(openSlot[0])} and ${fromMinutes(openSlot[1])}.`,
            suggestedDayDate: d,
            suggestedStartTime: fromMinutes(openSlot[0]),
          });
        }
        break;
      }
    }

    if (u.estimatedMinutes >= 45) {
      alternatives.push({
        actionType: 'split_across_days',
        label: `Split ${u.estimatedMinutes}m across multiple days`,
        description: `Break "${u.title}" into smaller ${Math.max(20, Math.round(u.estimatedMinutes / 2))}m blocks across available days.`,
      });
    }

    if (alternatives.length === 0) {
      alternatives.push({
        actionType: 'adjust_deadline',
        label: 'Extend deadline or move lower-priority tasks',
        description: `Free up ${u.estimatedMinutes}m of capacity by deferring lower-priority tasks or widening date bounds.`,
      });
    }

    const diagIsOverdue = Boolean(
      u.unscheduledIsOverdue || (u.dueDate && datesToPlan[0] && u.dueDate < datesToPlan[0])
    );
    conflictDiagnostics.push({
      id: `diag_unsched_${u.internalId}`,
      taskId: u.sourceTaskId,
      targetId: u.targetId,
      title: u.title,
      dayDate: u.preferredDayDate,
      requestedWindow: formatWindowBoundsLabel(u.effectivePrefs, u.orderedWindows),
      reasonCode,
      severity: 'error',
      explanation: u.unscheduledReason || 'Could not schedule within constraints.',
      blockingEntityTitle: u.unscheduledBlockerTitle,
      ...(u.unscheduledBlockerTitle ? { blockedByStepTitle: u.unscheduledBlockerTitle } : {}),
      ...(u.unscheduledRootCauseTitle ? { rootCauseStepTitle: u.unscheduledRootCauseTitle } : {}),
      ...(u.unscheduledRootCauseCode ? { rootCauseConditionCode: u.unscheduledRootCauseCode } : {}),
      ...(u.unscheduledDependencyChain ? { dependencyChain: u.unscheduledDependencyChain } : {}),
      ...(diagIsOverdue ? { isOverdue: true } : {}),
      alternatives,
    });
  }

  // Check mustHappenDaily & cannotSkipConsecutiveDays & subcategory cadence compliance across schedulable days
  const checkedDailyTargets = new Set<string>();
  for (const tgt of params.targets) {
    const tgtEnv = tgt.environmentCategoryId ? envCategoryMap.get(tgt.environmentCategoryId) : undefined;
    const tgtSub = resolveSubcategoryForItem({
      subcategoryId: tgt.subcategoryId,
      subcategoryName: tgt.subcategory,
      categoryId: tgt.environmentCategoryId || inferEnvironmentIdForTask({ category: tgt.category, title: tgt.title }),
      subcategories: subcategoriesList,
    });
    const tgtPrefs = sanitizeSchedulingPreferences(
      tgtSub
        ? mergeRecurrenceWithPreferences(tgt.schedulingPreferences, tgtSub)
        : tgt.schedulingPreferences
    );
    if (!tgtPrefs) continue;
    // Sequential multi-step targets (Case B) must NEVER emit missing daily cadence warnings
    if (tgtPrefs.stepProgressionMode === 'sequential_steps') continue;
    const tgtNodes = scheduledOrdered.filter((n) => n.targetId === tgt.id);
    if (tgtNodes.length === 0) continue;
    const scheduledDaysSet = new Set(tgtNodes.map((n) => n.assignedDayDate).filter(Boolean) as string[]);
    const unschedDaysForTarget = new Set(
      unscheduledNodes
        .filter((u) => u.targetId === tgt.id)
        .map((u) => u.preferredDayDate)
        .filter(Boolean)
    );
    const schedulableDays = datesToPlan.filter(
      (d) =>
        (availableCapacityByDay.get(d) ?? 0) >= 20 &&
        isDayAllowedForPrefs(tgtPrefs, tgt.dueDate, d, tgtEnv, tgtSub)
    );
    if (tgtPrefs.mustHappenDaily && !checkedDailyTargets.has(tgt.id) && schedulableDays.length > 1) {
      checkedDailyTargets.add(tgt.id);
      const missingDays = schedulableDays.filter(
        (d) => !scheduledDaysSet.has(d) && !unschedDaysForTarget.has(d)
      );
      if (missingDays.length > 0) {
        conflictDiagnostics.push({
          id: `diag_daily_${tgt.id}`,
          targetId: tgt.id,
          title: tgt.title,
          dayDate: missingDays[0],
          reasonCode: tgtSub ? 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT' : 'insufficient_daily_capacity',
          severity: 'warning',
          explanation: `"${tgt.title}" is marked Must Happen Daily, but ${missingDays.length} schedulable day(s) (${missingDays.slice(0, 3).join(', ')}) have no scheduled session.`,
          alternatives: [
            {
              actionType: 'move_lower_priority_task',
              label: `Rebalance lower-priority work on ${missingDays[0]}`,
              description: `Ensure at least one focus block per day for "${tgt.title}".`,
              suggestedDayDate: missingDays[0],
            },
          ],
        });
      }
    }
    if (tgtPrefs.cannotSkipConsecutiveDays && schedulableDays.length >= 3) {
      let streak = 0;
      for (const d of schedulableDays) {
        if (!scheduledDaysSet.has(d)) {
          streak += 1;
          if (streak >= 2) {
            conflictDiagnostics.push({
              id: `diag_consec_${tgt.id}_${d}`,
              targetId: tgt.id,
              title: tgt.title,
              dayDate: d,
              reasonCode: 'insufficient_daily_capacity',
              severity: 'warning',
              explanation: `"${tgt.title}" skipped 2+ consecutive schedulable days ending ${d} (violates Cannot Skip Consecutive Days).`,
              alternatives: [
                {
                  actionType: 'split_across_days',
                  label: `Add short check-in session on ${d}`,
                  description: `Shift part of "${tgt.title}" onto ${d} to preserve continuity.`,
                  suggestedDayDate: d,
                },
              ],
            });
            break;
          }
        } else {
          streak = 0;
        }
      }
    }
  }

  splitTasksCount = new Set(
    scheduledOrdered.map((n) => n.splitGroupId).filter((g): g is string => Boolean(g))
  ).size;

  // 10. Build Weekly Balance Summary, Sleep Stats, Environment Breakdown & Warnings
  const balanceWarnings: string[] = [];
  const deadlineInSleepWarnings: string[] = [];
  if (hasSleepConfig) {
    const checkedDeadlines = new Set<string>();
    for (const tgt of params.targets) {
      if (tgt.dueDate && tgt.dueTimeHHMM) {
        const key = `${tgt.id}:${tgt.dueDate}:${tgt.dueTimeHHMM}`;
        if (!checkedDeadlines.has(key)) {
          checkedDeadlines.add(key);
          const chk = checkDeadlineDuringSleep({
            dueDate: tgt.dueDate,
            dueTimeHHMM: tgt.dueTimeHHMM,
            sleepSummaries,
          });
          if (chk.duringSleep && chk.message) {
            const msg = `${tgt.title}: ${chk.message}`;
            deadlineInSleepWarnings.push(msg);
            report.deadlineWarnings.push(msg);
          }
        }
      }
    }
    for (const n of scheduledOrdered) {
      if (n.dueDate && n.dueTimeHHMM) {
        const chk = checkDeadlineDuringSleep({
          dueDate: n.dueDate,
          dueTimeHHMM: n.dueTimeHHMM,
          sleepSummaries,
        });
        if (chk.duringSleep && chk.message) {
          const msg = `${n.title}: ${chk.message}`;
          if (!deadlineInSleepWarnings.includes(msg)) {
            deadlineInSleepWarnings.push(msg);
            report.deadlineWarnings.push(msg);
          }
        }
      }
    }
  }

  let totalUserAvailabilityMinutes = 0;
  let totalSleepMinutes = 0;
  let totalClassMinutes = 0;
  let totalFixedCalendarMinutes = 0;
  let totalBlockedMinutes = 0;
  let totalRecoveryBufferMinutes = 0;
  let totalAvailableCapacityMinutes = 0;
  let totalScheduledMinutes = 0;

  const dailyBreakdown: DailyCapacityBreakdown[] = datesToPlan.map((d) => {
    const cap = capacityByDay.get(d);
    const userAvail = cap?.configuredBudgetMinutes ?? 0;
    const sleepMins = cap?.sleepMinutes ?? 0;
    const windDownMins = cap?.windDownMinutes ?? 0;
    const wakePrepMins = cap?.wakePrepMinutes ?? 0;
    const awakeWindowMins = cap?.totalAwakeWindowMinutes ?? (DAY_END_MIN - DAY_START_MIN);
    const classMins = cap?.classMinutes ?? 0;
    const fixedCal = cap?.fixedCalendarMinutes ?? 0;
    const blockedMins = cap?.blockedMinutes ?? 0;
    const recovery = cap?.recoveryBufferMinutes ?? 0;
    const lockedMins = cap?.lockedTaskMinutes ?? 0;
    const availCap = cap?.availableCapacityMinutes ?? 0;
    const dayTasks = assignedByDay.get(d) ?? [];
    const schedMins = usedMinutesByDay.get(d) ?? 0;
    const remMins = Math.max(0, availCap - schedMins);
    const utilPct = availCap > 0 ? Math.min(100, Math.round((schedMins / availCap) * 100)) : 0;
    const taskCount = dayTasks.length;

    const envBreakdown: Record<string, number> = {};
    for (const t of dayTasks) {
      envBreakdown[t.environmentCategoryId] =
        (envBreakdown[t.environmentCategoryId] ?? 0) + t.estimatedMinutes;
    }

    totalUserAvailabilityMinutes += userAvail;
    totalSleepMinutes += sleepMins;
    totalClassMinutes += classMins;
    totalFixedCalendarMinutes += fixedCal;
    totalBlockedMinutes += blockedMins;
    totalRecoveryBufferMinutes += recovery;
    totalAvailableCapacityMinutes += availCap;
    totalScheduledMinutes += schedMins;

    let status: DailyCapacityBreakdown['status'] = 'balanced';
    if (availCap === 0) status = 'unavailable';
    else if (utilPct >= 85) status = 'near_limit';
    else if (utilPct < 35 && schedMins > 0) status = 'light';
    else if (schedMins === 0) status = 'light';

    return {
      dayDate: d,
      userAvailabilityMinutes: userAvail,
      configuredBudgetMinutes: cap?.configuredBudgetMinutes ?? 0,
      rawAvailabilityMinutes: cap?.rawAvailabilityMinutes ?? userAvail,
      availabilityMode: cap?.availabilityMode,
      availabilitySource: cap?.availabilitySource,
      sleepMinutes: sleepMins,
      windDownMinutes: windDownMins,
      wakePrepMinutes: wakePrepMins,
      totalAwakeWindowMinutes: awakeWindowMins,
      classMinutes: classMins,
      fixedCalendarMinutes: fixedCal,
      blockedMinutes: blockedMins,
      totalNonTaskBlockedMinutes: cap?.totalNonTaskBlockedMinutes ?? 0,
      freeAwakeMinutes: cap?.freeAwakeMinutes ?? awakeWindowMins,
      recoveryBufferMinutes: recovery,
      lockedTaskMinutes: lockedMins,
      availableCapacityMinutes: availCap,
      scheduledMinutes: schedMins,
      remainingMinutes: remMins,
      utilizationPercent: utilPct,
      taskCount,
      environmentBreakdown: envBreakdown,
      contextBlocks: contextBlocksByDay.get(d) ?? [],
      scheduledBreaks: breaksByDay.get(d) ?? [],
      capacityStatus: cap?.capacityStatus,
      ...(cap?.zeroCapacityReason ? { zeroCapacityReason: cap.zeroCapacityReason } : {}),
      status,
    };
  });

  const activeDayUtils = dailyBreakdown
    .filter((b) => b.availableCapacityMinutes > 0)
    .map((b) => b.utilizationPercent);
  const utilizationSpreadPercent =
    activeDayUtils.length > 1
      ? Math.max(...activeDayUtils) - Math.min(...activeDayUtils)
      : 0;

  const totalUnscheduledMinutes = unscheduledNodes.reduce((s, n) => s + n.estimatedMinutes, 0);
  const totalEstimatedMinutes = totalScheduledMinutes + totalUnscheduledMinutes;
  const overallUtilizationPercent =
    totalAvailableCapacityMinutes > 0
      ? Math.min(100, Math.round((totalScheduledMinutes / totalAvailableCapacityMinutes) * 100))
      : 0;

  if (totalRequestedMinutes > totalWeeklyNetCapacity && totalWeeklyNetCapacity >= 0) {
    balanceWarnings.push(
      `Plan-level capacity summary: ${totalRequestedMinutes}m requested across all candidate steps exceeds ${datesToPlan.length}-day net focus capacity (${totalWeeklyNetCapacity}m).`
    );
  }

  if (unscheduledNodes.length > 0) {
    const msg = `${unscheduledNodes.length} logical step(s) (${totalUnscheduledMinutes}m) remain unscheduled after respecting ${datesToPlan.length}-day net focus capacity (${totalAvailableCapacityMinutes}m), recurrence, and deadline bounds.`;
    balanceWarnings.push(msg);
    report.deadlineWarnings.push(msg);
  }

  const zeroCapDays = dailyBreakdown.filter((b) => b.availableCapacityMinutes === 0);
  if (zeroCapDays.length > 0) {
    const reasons = zeroCapDays
      .map((d) => `${d.dayDate}${d.zeroCapacityReason ? ` (${d.zeroCapacityReason})` : ''}`)
      .join('; ');
    balanceWarnings.push(
      `${zeroCapDays.length} day(s) have 0m net focus capacity: ${reasons}`
    );
  }

  const remainingDays = Math.max(1, params.daysLeftInMonth);
  const totalRemainingUnits = params.targets.reduce(
    (sum, t) => sum + Math.max(0, t.totalUnits - t.completedUnits),
    0
  );
  const scheduledUnits = scheduledOrdered.reduce((sum, t) => sum + t.plannedUnits, 0);
  if (
    datesToPlan.length >= 7 &&
    totalRemainingUnits > 0 &&
    remainingDays <= 7 &&
    scheduledUnits < totalRemainingUnits * 0.5
  ) {
    const paceMsg = `Remaining target volume (${totalRemainingUnits} units across ${remainingDays} day(s)) may exceed current weekly focus capacity.`;
    report.deadlineWarnings.push(paceMsg);
    if (!balanceWarnings.includes(paceMsg)) {
      balanceWarnings.push(paceMsg);
    }
  }

  // Deduplicate & annotate all conflictDiagnostics with standardized conditionCode & resolutionStatus
  // Prune any soft-shift diagnostics whose node ended up unscheduled (e.g. post-audit rejection or Step 9b drop)
  const unscheduledInternalIds = new Set(unscheduledNodes.map((u) => u.internalId));
  const diagDedupMap = new Map<string, SchedulingConflictDiagnostic>();
  for (const rawDiag of conflictDiagnostics) {
    if (rawDiag.id.startsWith('diag_win_')) {
      const belongsToUnsched = Array.from(unscheduledInternalIds).some((uid) =>
        rawDiag.id.startsWith(`diag_win_${uid}_`)
      );
      if (belongsToUnsched) continue;
    }
    const annotated = annotateDiagnosticFields(rawDiag);
    diagDedupMap.set(annotated.id, annotated);
  }
  const finalConflictDiagnostics = Array.from(diagDedupMap.values());

  // Reconcile conflictsResolved strictly to actual resolved_soft_shift count
  report.conflictsResolved = finalConflictDiagnostics.filter(
    (d) => d.resolutionStatus === 'resolved_soft_shift'
  ).length;

  const dailyAccountingClean = dailyBreakdown.every(
    (b) =>
      b.scheduledMinutes + b.remainingMinutes === b.availableCapacityMinutes &&
      b.scheduledMinutes <= b.availableCapacityMinutes
  );

  report.accounting = buildScheduleAccountingSummary({
    targetsCount: params.targets.length,
    scheduledNodes: scheduledOrdered,
    unscheduledNodes: unscheduledNodes.map((n) => ({
      internalId: n.internalId,
      targetId: n.targetId,
      title: n.title,
      sourceTaskId: n.sourceTaskId,
      parentTaskId: n.parentTaskId,
      splitGroupId: n.splitGroupId,
      isOverdue: Boolean(
        n.unscheduledIsOverdue || (n.dueDate && datesToPlan[0] && n.dueDate < datesToPlan[0])
      ),
      reasonCode: n.unscheduledConflictCode,
      conditionCode: n.unscheduledConflictCode
        ? mapConflictReasonToConditionCode(n.unscheduledConflictCode)
        : undefined,
    })),
    conflictDiagnostics: finalConflictDiagnostics,
    rejectedByAuditCount: firstAudit.rejected.length,
    auditViolations:
      firstAudit.auditViolations.length > 0
        ? firstAudit.auditViolations
        : postAudit.auditViolations,
    postAuditClean: postAudit.auditViolations.length === 0,
    dailyAccountingClean,
  });

  // Enforce strict chronological AM -> PM order across all output sessions
  scheduledOrdered.sort((a, b) => {
    const dayCmp = (a.assignedDayDate || '').localeCompare(b.assignedDayDate || '');
    if (dayCmp !== 0) return dayCmp;
    const timeCmp = toMinutes(a.resolvedScheduledTime) - toMinutes(b.resolvedScheduledTime);
    if (timeCmp !== 0) return timeCmp;
    return a.title.localeCompare(b.title);
  });

  const finalTasks: ScheduledTaskOutput[] = scheduledOrdered.map((n) => {
    const firstWin = n.effectivePrefs.preferredTimeWindows?.[0];
    const derivedPrefTime: ScheduledTaskOutput['preferredTimeOfDay'] =
      firstWin === 'early_morning' || firstWin === 'morning'
        ? 'morning'
        : firstWin === 'afternoon'
        ? 'afternoon'
        : firstWin === 'evening' || firstWin === 'night'
        ? 'evening'
        : 'any';
    const derivedFlex: ScheduledTaskOutput['flexibility'] = n.isFixedTime ? 'fixed' : 'flexible';
    const cleanNodePrefs = sanitizeSchedulingPreferences(n.effectivePrefs);
    return {
      targetId: n.targetId,
      dayDate: n.assignedDayDate!,
      title: n.title,
      category: n.category,
      environmentCategoryId: n.environmentCategoryId,
      ...(n.subcategoryId ? { subcategoryId: n.subcategoryId } : {}),
      ...(n.subcategory ? { subcategory: n.subcategory } : {}),
      plannedUnits: n.plannedUnits,
      unitLabel: n.unitLabel,
      estimatedMinutes: n.estimatedMinutes,
      timeBlock: n.preferredTimeBlock,
      scheduledTime: n.resolvedScheduledTime,
      endTime: fromMinutes(toMinutes(n.resolvedScheduledTime) + n.estimatedMinutes),
      aiRationale: n.aiRationale,
      priority: n.priority,
      ...(n.scheduleExplanation?.preferenceMatch
        ? { preferenceCompatibility: n.scheduleExplanation.preferenceMatch }
        : {}),
      energyRequirement: n.energyRequirement,
      preferredTimeOfDay: derivedPrefTime,
      flexibility: derivedFlex,
      ...(cleanNodePrefs ? { schedulingPreferences: cleanNodePrefs } : {}),
      ...(n.scheduleExplanation ? { scheduleExplanation: n.scheduleExplanation } : {}),
      ...(n.dueDate ? { dueDate: n.dueDate } : {}),
      ...(n.sourceTaskId ? { sourceTaskId: n.sourceTaskId } : {}),
      ...(n.splitGroupId
        ? {
            splitGroupId: n.splitGroupId,
            partIndex: n.partIndex,
            partTotal: n.partTotal,
            ...(n.parentTaskId ? { parentTaskId: n.parentTaskId } : {}),
          }
        : {}),
      ...(n.contextBlockId ? { contextBlockId: n.contextBlockId } : {}),
    };
  });

  const unscheduledTasks: UnscheduledTaskItem[] = unscheduledNodes.map((n) => {
    const rCode = n.unscheduledConflictCode || 'insufficient_daily_capacity';
    const isOverdue = Boolean(
      n.unscheduledIsOverdue || (n.dueDate && datesToPlan[0] && n.dueDate < datesToPlan[0])
    );
    return {
      id: n.internalId,
      ...(n.sourceTaskId ? { sourceTaskId: n.sourceTaskId } : {}),
      targetId: n.targetId,
      ...(n.preferredDayDate ? { dayDate: n.preferredDayDate } : {}),
      title: n.title,
      category: n.category,
      environmentCategoryId: n.environmentCategoryId,
      ...(n.subcategoryId ? { subcategoryId: n.subcategoryId } : {}),
      ...(n.subcategory ? { subcategory: n.subcategory } : {}),
      estimatedMinutes: n.estimatedMinutes,
      plannedUnits: n.plannedUnits,
      unitLabel: n.unitLabel,
      priority: n.priority,
      ...(n.dueDate ? { dueDate: n.dueDate } : {}),
      ...(isOverdue ? { isOverdue: true } : {}),
      reasonCode: rCode,
      conditionCode: mapConflictReasonToConditionCode(rCode),
      reason: n.unscheduledReason || 'Exceeded remaining available capacity on eligible days.',
      ...(n.unscheduledBlockerTitle ? { blockedByStepTitle: n.unscheduledBlockerTitle } : {}),
      ...(n.unscheduledRootCauseTitle ? { rootCauseStepTitle: n.unscheduledRootCauseTitle } : {}),
      ...(n.unscheduledRootCauseCode ? { rootCauseConditionCode: n.unscheduledRootCauseCode } : {}),
      ...(n.unscheduledDependencyChain ? { dependencyChain: n.unscheduledDependencyChain } : {}),
    };
  });

  return {
    tasks: finalTasks,
    unscheduledTasks,
    conflictDiagnostics: finalConflictDiagnostics,
    weeklySummary: {
      horizonDays: datesToPlan.length,
      totalEstimatedMinutes,
      totalScheduledMinutes,
      totalUnscheduledMinutes,
      totalUserAvailabilityMinutes,
      totalSleepMinutes,
      totalClassMinutes,
      totalFixedCalendarMinutes,
      totalBlockedMinutes,
      totalRecoveryBufferMinutes,
      totalAvailableCapacityMinutes,
      totalRemainingCapacityMinutes: Math.max(
        0,
        totalAvailableCapacityMinutes - totalScheduledMinutes
      ),
      totalOverloadMinutes: Math.max(
        0,
        totalEstimatedMinutes - totalAvailableCapacityMinutes
      ),
      overallUtilizationPercent,
      utilizationSpreadPercent,
      splitTasksCount,
      contextSwitchesCount,
      dailyBreakdown,
      balanceWarnings,
      deadlineInSleepWarnings,
    },
    validationReport: report,
    rebalanceSummary: {
      mode,
      preservedCompletedCount,
      preservedLockedCount,
      missedTasksConsideredCount,
      rescheduledPendingCount,
      replacedTaskIds,
    },
  };
}
