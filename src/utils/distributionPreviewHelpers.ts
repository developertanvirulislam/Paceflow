import {
  type AvailabilityMode,
  computeDailyCapacitySchedule,
  type DayCapacityComputation,
  mergeMinuteTuples,
  subtractMinuteTuples,
} from '../../shared/capacityEngine';
import { computeEffectiveClassSessions } from '../../shared/classRoutine';
import {
  classifyTimeWindowFromMinutes,
  mapConflictReasonToConditionCode,
  TIME_WINDOW_BOUNDS,
} from '../../shared/schedulingPreferences';
import type {
  AIDistributedTaskDraft,
  CalendarBusyBlockInput,
  ClassRoutine,
  ClassScheduleException,
  DailyCapacityBreakdown,
  DailyTask,
  DistributionMode,
  EnvironmentCategory,
  MonthlyTarget,
  ScheduleAccountingSummary,
  SchedulingConflictDiagnostic,
  SleepOverride,
  SleepScheduleDay,
  StandardConflictConditionCode,
  SubcategoryEntity,
  UnscheduledTaskItem,
  WeeklyBalanceSummary,
} from '../types';
import { CATEGORY_LABELS, TIME_BLOCK_LABELS } from '../types';
import type { CompareDistributionResponse } from '../services/apiClient';
import { addMinutesToHHMM, formatTime12h, getTaskScheduledTime } from './alarmUtils';
import { formatDayShort, formatMinutes } from './dateUtils';
import { resolveEnvironmentCategoryForTask } from './environmentStyles';

export interface DistributionPreviewData {
  jobId?: string;
  horizon: 'today' | 'week' | 'month' | 'custom';
  mode: 'plan' | 'rebalance';
  distributionMode?: DistributionMode;
  generationMethod?: 'deterministic' | 'ai';
  strategySummary: string;
  weeklyPacingNote: string;
  tasks: AIDistributedTaskDraft[];
  unscheduledTasks: UnscheduledTaskItem[];
  conflictDiagnostics: SchedulingConflictDiagnostic[];
  weeklySummary?: WeeklyBalanceSummary;
  rebalanceSummary?: {
    mode: 'plan' | 'rebalance';
    preservedCompletedCount: number;
    preservedLockedCount: number;
    missedTasksConsideredCount: number;
    rescheduledPendingCount: number;
    replacedTaskIds: string[];
  };
  validationReport?: {
    conflictsResolved: number;
    capacityAdjustments: number;
    dependencyReorders: number;
    deadlineWarnings: string[];
    accounting?: ScheduleAccountingSummary;
  };
  aiMeta?: {
    provider: string;
    model: string;
    attempts: number;
    usedFallback: boolean;
    latencyMs: number;
    executionTrace?: import('../types').AIExecutionEvent[];
  };
  daysCovered: string[];
}

export interface LiveOverviewMetrics {
  scheduledSessionsCount: number;
  totalScheduledMinutes: number;
  totalAvailableCapacityMinutes: number;
  totalRemainingCapacityMinutes: number;
  totalRequestedMinutes: number;
  totalOverloadMinutes: number;
  utilizationPercent: number;
  utilizationSpreadPercent: number;
  unscheduledStepsCount: number;
  totalUnscheduledMinutes: number;
  recoveryBufferMinutes: number;
  fixedCommitmentsMinutes: number;
  sleepMinutes: number;
  resolvedShiftsCount: number;
  unresolvedConflictsCount: number;
  deadlineIssueCount: number;
  capacityIssueCount: number;
  activeDaysCount: number;
  totalDaysCount: number;
}

export interface LiveDaySummary {
  dayDate: string;
  weekday: string;
  dayNum: string;
  label: string;
  scheduledMinutes: number;
  availableCapacityMinutes: number;
  utilizationPercent: number;
  taskCount: number;
  remainingMinutes: number;
  recoveryBufferMinutes: number;
  fixedCommitmentMinutes: number;
  classMinutes: number;
  calendarMinutes: number;
  blockedMinutes: number;
  lockedTaskMinutes: number;
  sleepMinutes: number;
  zeroCapacityReason?: string;
  capacityStatus?: DayCapacityComputation['capacityStatus'];
  status: 'balanced' | 'light' | 'near_limit' | 'unavailable';
  unresolvedConflictsCount: number;
  resolvedShiftsCount: number;
  relevantUnscheduledCount: number;
}

export type DailyTimelineEntryKind =
  | 'sleep'
  | 'class'
  | 'calendar'
  | 'locked_task'
  | 'scheduled_task'
  | 'break'
  | 'free';

export interface DailyTimelineEntry {
  id: string;
  kind: DailyTimelineEntryKind;
  startMin: number;
  endMin: number;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  title: string;
  subtitle?: string;
  // Task-specific fields when kind === 'scheduled_task'
  rawIdx?: number;
  task?: AIDistributedTaskDraft;
  targetTitle?: string;
  stepLabel?: string;
  categoryLabel?: string;
  subcategoryLabel?: string;
  brandTag?: 'Fabricode' | 'Tara';
  priority?: string;
  preferredWindowLabel?: string;
  actualWindowLabel?: string;
  schedulingModeLabel?: 'Manual / Smart' | 'AI';
  placementExplanation?: string;
  preferenceMatch?: string;
  envColorDotClass?: string;
  envColorTextClass?: string;
}

export interface DailyConflictsAndAdjustments {
  resolvedAdjustments: SchedulingConflictDiagnostic[];
  unresolvedConflicts: SchedulingConflictDiagnostic[];
  unscheduledForDay: Array<{
    item: UnscheduledTaskItem;
    relevanceReason: string;
    isDaySpecific: boolean;
  }>;
  dayEmptyReason?: string;
}

export type ConflictGroupKey =
  | 'WEEKLY_CAPACITY_EXCEEDED'
  | 'DAILY_CAPACITY_EXCEEDED'
  | 'DEPENDENCY_BLOCKED'
  | 'DEADLINE_WINDOW_EXHAUSTED'
  | 'NO_ELIGIBLE_RECURRENCE_DATE'
  | 'PREFERRED_WINDOW_UNAVAILABLE'
  | 'FIXED_COMMITMENT_CONFLICT'
  | 'SLEEP_SCHEDULE_CONFLICT'
  | 'OTHER';

export interface ConflictGroupItem {
  id: string;
  source: 'unscheduled' | 'diagnostic';
  targetId?: string;
  title: string;
  reasonTitle: string;
  explanation: string;
  dayDate?: string;
  dueDate?: string;
  estimatedMinutes?: number;
  priority?: string;
  isOverdue: boolean;
  severity: 'error' | 'warning' | 'info';
  resolutionStatus?: 'resolved_soft_shift' | 'unresolved' | 'warning';
  dependencyChain?: string[];
  blockedByStepTitle?: string;
  requestedWindow?: string;
  resolvedTimeWindow?: string;
  unscheduledItem?: UnscheduledTaskItem;
  diagnostic?: SchedulingConflictDiagnostic;
}

export interface GroupedConflictSection {
  key: ConflictGroupKey;
  label: string;
  description: string;
  severity: 'error' | 'warning' | 'info';
  items: ConflictGroupItem[];
}

export interface OverallScheduleStatus {
  kind: 'complete' | 'valid_partial' | 'hard_violation';
  headline: string;
  summary: string;
}

export interface ComparisonDimensionRow {
  key: string;
  label: string;
  manualDisplay: string;
  aiDisplay: string;
  note?: string;
}

function hhmmToMin(hhmm: string): number {
  const [hStr, mStr] = String(hhmm || '').split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 9 * 60;
  return Math.max(0, Math.min(1440, h * 60 + m));
}

function minToHHMM(mins: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.round(mins)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function detectDistinctBrandTag(parts: Array<string | undefined>): 'Fabricode' | 'Tara' | undefined {
  const combined = parts.filter(Boolean).join(' ').toLowerCase();
  if (!combined) return undefined;
  const hasFabricode = /\bfabricode\b/.test(combined);
  const hasTara = /\btara\b|\btarar\b/.test(combined);
  if (hasFabricode && !hasTara) return 'Fabricode';
  if (hasTara && !hasFabricode) return 'Tara';
  // If a title somehow mentions both, prioritize the first occurrence
  if (hasFabricode && hasTara) {
    const fIdx = combined.search(/\bfabricode\b/);
    const tIdx = combined.search(/\btara\b|\btarar\b/);
    return fIdx <= tIdx ? 'Fabricode' : 'Tara';
  }
  return undefined;
}

export function formatPreferredWindowLabel(task: AIDistributedTaskDraft): string {
  const prefs = task.schedulingPreferences;
  if (prefs?.customTimeRange?.startHHMM && prefs?.customTimeRange?.endHHMM) {
    return `${formatTime12h(prefs.customTimeRange.startHHMM)}–${formatTime12h(prefs.customTimeRange.endHHMM)}`;
  }
  if (prefs?.preferredTimeWindows && prefs.preferredTimeWindows.length > 0) {
    return prefs.preferredTimeWindows
      .map((w) => TIME_WINDOW_BOUNDS[w]?.shortLabel || w)
      .join(', ');
  }
  if (task.preferredTimeOfDay && task.preferredTimeOfDay !== 'any') {
    return TIME_BLOCK_LABELS[task.preferredTimeOfDay] || task.preferredTimeOfDay;
  }
  return 'Flexible';
}

export function formatStepLabel(task: AIDistributedTaskDraft): string | undefined {
  if (
    typeof task.stepNumber === 'number' &&
    typeof task.stepTotal === 'number' &&
    task.stepTotal > 1
  ) {
    return `Step ${task.stepNumber}/${task.stepTotal}`;
  }
  if (
    typeof task.partIndex === 'number' &&
    typeof task.partTotal === 'number' &&
    task.partTotal > 1
  ) {
    return `Part ${task.partIndex}/${task.partTotal}`;
  }
  return undefined;
}

function resolveCapacityMapForPreview(params: {
  preview: DistributionPreviewData;
  tasks: DailyTask[];
  availableMinutes: number;
  weekendMinutes: number;
  availabilityMode: AvailabilityMode;
  dailyOverrides?: Record<string, number>;
  customRecoveryEnabled?: boolean;
  recoveryBufferMinutes?: number;
  externalBusyBlocks?: CalendarBusyBlockInput[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
}): Map<string, DayCapacityComputation> {
  const {
    preview,
    tasks,
    availableMinutes,
    weekendMinutes,
    availabilityMode,
    dailyOverrides,
    customRecoveryEnabled,
    recoveryBufferMinutes,
    externalBusyBlocks = [],
    classRoutines = [],
    classExceptions = [],
    sleepSchedules = [],
    sleepOverrides = [],
  } = params;

  const allDates = Array.from(
    new Set([
      ...preview.daysCovered,
      ...preview.tasks.map((t) => t.dayDate).filter(Boolean),
    ])
  ).sort();

  const lockedTasks = tasks
    .filter(
      (t) =>
        t.locked &&
        !t.isDone &&
        t.status !== 'unscheduled' &&
        t.status !== 'cancelled'
    )
    .map((t) => ({
      dayDate: t.dayDate,
      estimatedMinutes: t.estimatedMinutes,
      scheduledTime: t.scheduledTime,
      timeBlock: t.timeBlock,
      isDone: t.isDone,
      status: t.status,
      locked: t.locked,
    }));

  return computeDailyCapacitySchedule({
    dates: allDates,
    availabilityMode,
    availableMinutes,
    weekendMinutes,
    dailyAvailabilityOverrides: dailyOverrides,
    ...(customRecoveryEnabled && typeof recoveryBufferMinutes === 'number'
      ? { recoveryBufferMinutes }
      : {}),
    classRoutines,
    classExceptions,
    externalBusyBlocks,
    sleepSchedules,
    sleepOverrides,
    lockedTasks,
  });
}

function getRelevantUnscheduledForDate(
  dayDate: string,
  unscheduledTasks: UnscheduledTaskItem[],
  targets: MonthlyTarget[]
): Array<{ item: UnscheduledTaskItem; relevanceReason: string; isDaySpecific: boolean }> {
  const [y, m, d] = dayDate.split('-').map(Number);
  const dow = y && m && d ? new Date(Date.UTC(y, m - 1, d)).getUTCDay() : -1;
  const results: Array<{ item: UnscheduledTaskItem; relevanceReason: string; isDaySpecific: boolean }> = [];

  for (const u of unscheduledTasks) {
    if (u.dayDate) {
      if (u.dayDate === dayDate) {
        results.push({
          item: u,
          relevanceReason: 'Targeted for this date',
          isDaySpecific: true,
        });
      }
      continue;
    }

    if (u.dueDate === dayDate) {
      results.push({
        item: u,
        relevanceReason: `Due on ${dayDate}`,
        isDaySpecific: true,
      });
      continue;
    }

    const parent = targets.find((t) => t.id === u.targetId);
    const specificDates = parent?.schedulingPreferences?.specificDates;
    const selectedDays = parent?.schedulingPreferences?.selectedDays ?? parent?.selectedDays;

    if (Array.isArray(specificDates) && specificDates.includes(dayDate)) {
      results.push({
        item: u,
        relevanceReason: 'Matches specific date rule',
        isDaySpecific: true,
      });
      continue;
    }

    if (Array.isArray(selectedDays) && selectedDays.includes(dow)) {
      results.push({
        item: u,
        relevanceReason: 'Eligible weekday under recurrence',
        isDaySpecific: false,
      });
    }
  }

  return results;
}

export function deriveLiveDaySummaries(params: {
  preview: DistributionPreviewData;
  targets: MonthlyTarget[];
  tasks: DailyTask[];
  availableMinutes: number;
  weekendMinutes: number;
  availabilityMode: AvailabilityMode;
  dailyOverrides?: Record<string, number>;
  customRecoveryEnabled?: boolean;
  recoveryBufferMinutes?: number;
  externalBusyBlocks?: CalendarBusyBlockInput[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
}): LiveDaySummary[] {
  const { preview, targets } = params;
  const capMap = resolveCapacityMapForPreview(params);
  const breakdownByDay = new Map<string, DailyCapacityBreakdown>();
  for (const b of preview.weeklySummary?.dailyBreakdown ?? []) {
    breakdownByDay.set(b.dayDate, b);
  }

  const allDates = Array.from(
    new Set([
      ...preview.daysCovered,
      ...preview.tasks.map((t) => t.dayDate).filter(Boolean),
    ])
  ).sort();

  const tasksByDay = new Map<string, AIDistributedTaskDraft[]>();
  for (const t of preview.tasks) {
    const arr = tasksByDay.get(t.dayDate) ?? [];
    arr.push(t);
    tasksByDay.set(t.dayDate, arr);
  }

  return allDates.map((dayDate) => {
    const short = formatDayShort(dayDate);
    const dayTasks = tasksByDay.get(dayDate) ?? [];
    const base = breakdownByDay.get(dayDate);
    const comp = capMap.get(dayDate);

    const scheduledMinutes = dayTasks.reduce((sum, t) => sum + (t.estimatedMinutes || 0), 0);
    const taskCount = dayTasks.length;

    const availableCapacityMinutes =
      base?.availableCapacityMinutes ?? comp?.availableCapacityMinutes ?? 0;
    const recoveryBufferMinutes =
      base?.recoveryBufferMinutes ?? comp?.recoveryBufferMinutes ?? 0;
    const classMinutes = base?.classMinutes ?? comp?.classMinutes ?? 0;
    const calendarMinutes = base?.fixedCalendarMinutes ?? comp?.fixedCalendarMinutes ?? 0;
    const blockedMinutes = base?.blockedMinutes ?? comp?.blockedMinutes ?? 0;
    const lockedTaskMinutes = base?.lockedTaskMinutes ?? comp?.lockedTaskMinutes ?? 0;
    const sleepMinutes = base?.sleepMinutes ?? comp?.sleepMinutes ?? 0;
    const fixedCommitmentMinutes = classMinutes + calendarMinutes + blockedMinutes;

    const remainingMinutes = Math.max(0, availableCapacityMinutes - scheduledMinutes);
    const utilizationPercent =
      availableCapacityMinutes > 0
        ? Math.min(999, Math.round((scheduledMinutes / availableCapacityMinutes) * 100))
        : 0;

    let status: LiveDaySummary['status'] = 'light';
    if (availableCapacityMinutes <= 0 && scheduledMinutes === 0) {
      status = 'unavailable';
    } else if (utilizationPercent >= 85) {
      status = 'near_limit';
    } else if (utilizationPercent >= 45) {
      status = 'balanced';
    }

    const dayDiags = preview.conflictDiagnostics.filter((d) => d.dayDate === dayDate);
    const unresolvedConflictsCount = dayDiags.filter(
      (d) => d.resolutionStatus === 'unresolved' || (!d.resolutionStatus && d.severity === 'error')
    ).length;
    const resolvedShiftsCount = dayDiags.filter(
      (d) => d.resolutionStatus === 'resolved_soft_shift'
    ).length;
    const relevantUnscheduledCount = getRelevantUnscheduledForDate(
      dayDate,
      preview.unscheduledTasks,
      targets
    ).length;

    return {
      dayDate,
      weekday: short.weekday,
      dayNum: short.dayNum,
      label: short.label,
      scheduledMinutes,
      availableCapacityMinutes,
      utilizationPercent,
      taskCount,
      remainingMinutes,
      recoveryBufferMinutes,
      fixedCommitmentMinutes,
      classMinutes,
      calendarMinutes,
      blockedMinutes,
      lockedTaskMinutes,
      sleepMinutes,
      zeroCapacityReason: base?.zeroCapacityReason ?? comp?.zeroCapacityReason,
      capacityStatus: base?.capacityStatus ?? comp?.capacityStatus,
      status,
      unresolvedConflictsCount,
      resolvedShiftsCount,
      relevantUnscheduledCount,
    };
  });
}

export function deriveLiveOverviewMetrics(
  preview: DistributionPreviewData,
  daySummaries: LiveDaySummary[]
): LiveOverviewMetrics {
  const scheduledSessionsCount = preview.tasks.length;
  const totalScheduledMinutes = daySummaries.reduce((s, d) => s + d.scheduledMinutes, 0);
  const totalAvailableCapacityMinutes = daySummaries.reduce(
    (s, d) => s + d.availableCapacityMinutes,
    0
  );
  const utilizationPercent =
    totalAvailableCapacityMinutes > 0
      ? Math.round((totalScheduledMinutes / totalAvailableCapacityMinutes) * 100)
      : 0;

  const activeUtils = daySummaries
    .filter((d) => d.availableCapacityMinutes > 0)
    .map((d) => d.utilizationPercent);
  const utilizationSpreadPercent =
    activeUtils.length > 1
      ? Math.max(...activeUtils) - Math.min(...activeUtils)
      : 0;

  const unscheduledStepsCount = preview.unscheduledTasks.length;
  const totalUnscheduledMinutes = preview.unscheduledTasks.reduce(
    (s, u) => s + (u.estimatedMinutes || 0),
    0
  );
  const recoveryBufferMinutes = daySummaries.reduce((s, d) => s + d.recoveryBufferMinutes, 0);
  const fixedCommitmentsMinutes = daySummaries.reduce(
    (s, d) => s + d.fixedCommitmentMinutes,
    0
  );
  const sleepMinutes = daySummaries.reduce((s, d) => s + d.sleepMinutes, 0);

  const resolvedShiftsCount = preview.conflictDiagnostics.filter(
    (d) => d.resolutionStatus === 'resolved_soft_shift'
  ).length;
  const unresolvedConflictsCount = preview.conflictDiagnostics.filter(
    (d) => d.resolutionStatus === 'unresolved' || (!d.resolutionStatus && d.severity === 'error')
  ).length;

  const deadlineIssueCount =
    preview.unscheduledTasks.filter(
      (u) =>
        u.isOverdue ||
        mapConflictReasonToConditionCode(u.reasonCode || 'WEEKLY_CAPACITY_EXCEEDED') ===
          'DEADLINE_WINDOW_EXHAUSTED'
    ).length +
    preview.conflictDiagnostics.filter(
      (d) =>
        d.isOverdue ||
        mapConflictReasonToConditionCode(d.reasonCode) === 'DEADLINE_WINDOW_EXHAUSTED'
    ).length;

  const capacityIssueCount = preview.unscheduledTasks.filter((u) => {
    const c = u.conditionCode || (u.reasonCode ? mapConflictReasonToConditionCode(u.reasonCode) : undefined);
    return c === 'WEEKLY_CAPACITY_EXCEEDED' || c === 'DAILY_CAPACITY_EXCEEDED';
  }).length;

  const activeDaysCount = daySummaries.filter((d) => d.taskCount > 0).length;
  const totalRequestedMinutes = totalScheduledMinutes + totalUnscheduledMinutes;
  const totalRemainingCapacityMinutes = Math.max(
    0,
    totalAvailableCapacityMinutes - totalScheduledMinutes
  );
  const totalOverloadMinutes = Math.max(
    0,
    totalRequestedMinutes - totalAvailableCapacityMinutes
  );

  return {
    scheduledSessionsCount,
    totalScheduledMinutes,
    totalAvailableCapacityMinutes,
    totalRemainingCapacityMinutes,
    totalRequestedMinutes,
    totalOverloadMinutes,
    utilizationPercent,
    utilizationSpreadPercent,
    unscheduledStepsCount,
    totalUnscheduledMinutes,
    recoveryBufferMinutes,
    fixedCommitmentsMinutes,
    sleepMinutes,
    resolvedShiftsCount,
    unresolvedConflictsCount,
    deadlineIssueCount,
    capacityIssueCount,
    activeDaysCount,
    totalDaysCount: daySummaries.length,
  };
}

export function buildDailyTimelineItems(params: {
  dayDate: string;
  preview: DistributionPreviewData;
  targets: MonthlyTarget[];
  tasks: DailyTask[];
  environmentCategories: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  availableMinutes: number;
  weekendMinutes: number;
  availabilityMode: AvailabilityMode;
  dailyOverrides?: Record<string, number>;
  customRecoveryEnabled?: boolean;
  recoveryBufferMinutes?: number;
  externalBusyBlocks?: CalendarBusyBlockInput[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
}): DailyTimelineEntry[] {
  const {
    dayDate,
    preview,
    targets,
    tasks,
    environmentCategories,
    externalBusyBlocks = [],
    classRoutines = [],
    classExceptions = [],
  } = params;

  const capMap = resolveCapacityMapForPreview(params);
  const dayCap = capMap.get(dayDate);
  const dayBreakdown = preview.weeklySummary?.dailyBreakdown.find((d) => d.dayDate === dayDate);
  const entries: DailyTimelineEntry[] = [];

  // 1. Sleep / protected rest intervals
  const sleepIntervals = dayCap?.sleepIntervals ?? [];
  sleepIntervals.forEach(([s, e], idx) => {
    if (e <= s) return;
    entries.push({
      id: `sleep-${dayDate}-${idx}`,
      kind: 'sleep',
      startMin: s,
      endMin: e,
      startTime: minToHHMM(s),
      endTime: minToHHMM(e),
      durationMinutes: e - s,
      title: 'Protected Sleep & Wind-Down',
      subtitle: 'Sleep boundary · scheduling protected',
    });
  });

  // 2. Class sessions
  const dayClasses = computeEffectiveClassSessions({
    routines: classRoutines,
    exceptions: classExceptions,
    dates: [dayDate],
    includeCancelled: false,
  });
  dayClasses.forEach((cls, idx) => {
    const s = hhmmToMin(cls.blockedStartTime || cls.classStartTime);
    const e = Math.max(s + 5, hhmmToMin(cls.blockedEndTime || cls.classEndTime));
    entries.push({
      id: `class-${cls.routineId || idx}-${dayDate}`,
      kind: 'class',
      startMin: s,
      endMin: e,
      startTime: minToHHMM(s),
      endTime: minToHHMM(e),
      durationMinutes: e - s,
      title: cls.courseCode ? `${cls.courseCode} · ${cls.courseName}` : cls.courseName,
      subtitle: [
        `Class ${formatTime12h(cls.classStartTime)}–${formatTime12h(cls.classEndTime)}`,
        cls.location,
        cls.prepBufferMinutes || cls.travelBufferMinutes
          ? `incl. ${(cls.prepBufferMinutes || 0) + (cls.travelBufferMinutes || 0)}m prep/travel`
          : undefined,
      ]
        .filter(Boolean)
        .join(' · '),
    });
  });

  // 3. Google Calendar / external busy blocks
  externalBusyBlocks
    .filter((b) => b.dayDate === dayDate)
    .forEach((b, idx) => {
      const s = hhmmToMin(b.startTime);
      const e = Math.max(s + 5, hhmmToMin(b.endTime));
      entries.push({
        id: `cal-${dayDate}-${idx}`,
        kind: 'calendar',
        startMin: s,
        endMin: e,
        startTime: minToHHMM(s),
        endTime: minToHHMM(e),
        durationMinutes: e - s,
        title: b.title || 'Calendar Commitment',
        subtitle: 'External calendar busy block',
      });
    });

  // 4. Existing locked or completed tasks on this day
  tasks
    .filter(
      (t) =>
        t.dayDate === dayDate &&
        t.status !== 'unscheduled' &&
        t.status !== 'cancelled' &&
        (t.locked || t.isDone)
    )
    .forEach((t) => {
      const startTime = getTaskScheduledTime(t);
      const s = hhmmToMin(startTime);
      const dur = Math.max(5, t.estimatedMinutes || 30);
      const e = Math.min(1440, s + dur);
      entries.push({
        id: `locked-${t.id}`,
        kind: 'locked_task',
        startMin: s,
        endMin: e,
        startTime: minToHHMM(s),
        endTime: minToHHMM(e),
        durationMinutes: e - s,
        title: t.title,
        subtitle: t.isDone ? 'Already completed on schedule' : 'Manually locked commitment',
      });
    });

  // 5. Scheduled draft tasks from preview.tasks
  const scheduledTaskIntervals: Array<[number, number]> = [];
  const modeLabel: 'Manual / Smart' | 'AI' =
    (preview.distributionMode ?? 'manual') === 'manual' ? 'Manual / Smart' : 'AI';

  preview.tasks.forEach((task, rawIdx) => {
    if (task.dayDate !== dayDate) return;
    const startTime = getTaskScheduledTime(task);
    const s = hhmmToMin(startTime);
    const dur = Math.max(5, task.estimatedMinutes || 15);
    const e = Math.min(1440, s + dur);
    const endTime = task.endTime || addMinutesToHHMM(startTime, dur);
    scheduledTaskIntervals.push([s, e]);

    const parentTarget = targets.find((t) => t.id === task.targetId);
    const envCat = resolveEnvironmentCategoryForTask(
      {
        environmentCategoryId: task.environmentCategoryId,
        category: task.category,
        title: task.title,
        targetId: task.targetId,
      },
      targets,
      environmentCategories
    );
    const brandTag = detectDistinctBrandTag([
      task.title,
      parentTarget?.title,
      task.subcategory,
      envCat?.name,
    ]);
    const categoryLabel = envCat?.name || CATEGORY_LABELS[task.category];
    const subcategoryLabel = task.subcategory || parentTarget?.subcategory;
    const actualWindow = classifyTimeWindowFromMinutes(s).label;

    entries.push({
      id: `draft-${dayDate}-${rawIdx}`,
      kind: 'scheduled_task',
      startMin: s,
      endMin: e,
      startTime,
      endTime,
      durationMinutes: dur,
      title: task.title,
      rawIdx,
      task,
      targetTitle: parentTarget?.title,
      stepLabel: formatStepLabel(task),
      categoryLabel,
      subcategoryLabel,
      brandTag,
      priority: task.priority || parentTarget?.priority,
      preferredWindowLabel: formatPreferredWindowLabel(task),
      actualWindowLabel: actualWindow,
      schedulingModeLabel: modeLabel,
      placementExplanation:
        task.scheduleExplanation?.summary || task.aiRationale || undefined,
      preferenceMatch:
        task.scheduleExplanation?.preferenceMatch || task.preferenceCompatibility,
    });
  });

  // 6. Scheduled recovery / transition breaks
  const breakIntervals: Array<[number, number]> = [];
  (dayBreakdown?.scheduledBreaks ?? []).forEach((br, idx) => {
    const s = hhmmToMin(br.startTime);
    const e = Math.max(s + 5, hhmmToMin(br.endTime));
    breakIntervals.push([s, e]);
    entries.push({
      id: `break-${dayDate}-${idx}`,
      kind: 'break',
      startMin: s,
      endMin: e,
      startTime: br.startTime,
      endTime: br.endTime,
      durationMinutes: br.durationMinutes || e - s,
      title: br.label || (br.kind === 'transition_break' ? 'Transition Break' : 'Recovery Break'),
      subtitle:
        br.kind === 'transition_break'
          ? 'Context switch & transition buffer'
          : 'Rest & energy recovery buffer',
    });
  });

  // 7. Open free time intervals inside awake free windows (excluding scheduled draft tasks & breaks)
  const occupiedDraft = mergeMinuteTuples([...scheduledTaskIntervals, ...breakIntervals]);
  const awakeFree = dayCap?.freeWindowIntervals ?? [[7 * 60, 23 * 60]];
  const openIntervals = subtractMinuteTuples(awakeFree, occupiedDraft);
  openIntervals.forEach(([s, e], idx) => {
    const dur = e - s;
    if (dur < 15) return; // keep timeline calm by skipping tiny <15m slivers
    entries.push({
      id: `free-${dayDate}-${idx}`,
      kind: 'free',
      startMin: s,
      endMin: e,
      startTime: minToHHMM(s),
      endTime: minToHHMM(e),
      durationMinutes: dur,
      title: 'Open Free Time',
      subtitle: `${formatMinutes(dur)} available outside commitments`,
    });
  });

  const kindOrder: Record<DailyTimelineEntryKind, number> = {
    sleep: 0,
    class: 1,
    calendar: 2,
    locked_task: 3,
    scheduled_task: 4,
    break: 5,
    free: 6,
  };

  return entries.sort((a, b) => {
    if (a.startMin !== b.startMin) return a.startMin - b.startMin;
    if (kindOrder[a.kind] !== kindOrder[b.kind]) {
      return kindOrder[a.kind] - kindOrder[b.kind];
    }
    return a.endMin - b.endMin;
  });
}

export function deriveDailyConflictsAndAdjustments(params: {
  dayDate: string;
  preview: DistributionPreviewData;
  targets: MonthlyTarget[];
  daySummary?: LiveDaySummary;
}): DailyConflictsAndAdjustments {
  const { dayDate, preview, targets, daySummary } = params;

  const dayDiags = preview.conflictDiagnostics.filter((d) => {
    if (d.dayDate === dayDate) return true;
    return d.alternatives?.some((a) => a.suggestedDayDate === dayDate);
  });

  const unresolvedConflicts = dayDiags.filter(
    (d) => d.resolutionStatus === 'unresolved' || (!d.resolutionStatus && d.severity === 'error')
  );
  const resolvedAdjustments = dayDiags.filter(
    (d) => !(d.resolutionStatus === 'unresolved' || (!d.resolutionStatus && d.severity === 'error'))
  );

  const unscheduledForDay = getRelevantUnscheduledForDate(
    dayDate,
    preview.unscheduledTasks,
    targets
  );

  let dayEmptyReason: string | undefined;
  if (daySummary && daySummary.taskCount === 0) {
    if (daySummary.zeroCapacityReason) {
      dayEmptyReason = daySummary.zeroCapacityReason;
    } else if (daySummary.availableCapacityMinutes <= 0) {
      dayEmptyReason =
        daySummary.fixedCommitmentMinutes > 0
          ? `Fixed commitments (${formatMinutes(daySummary.fixedCommitmentMinutes)}) and sleep boundaries fill this day's window.`
          : 'No net focus capacity is configured for this day.';
    } else if (unscheduledForDay.length > 0) {
      dayEmptyReason =
        unscheduledForDay[0].item.reason ||
        'Eligible tasks for this day were blocked by recurrence, dependencies, or window constraints.';
    } else if (preview.tasks.length > 0) {
      dayEmptyReason =
        'Scheduled tasks fit comfortably on earlier or preferred days within the horizon, leaving this day open as buffer.';
    } else {
      dayEmptyReason = 'No sessions were scheduled on this date.';
    }
  }

  return {
    resolvedAdjustments,
    unresolvedConflicts,
    unscheduledForDay,
    dayEmptyReason,
  };
}

export const CONFLICT_GROUP_META: Record<
  ConflictGroupKey,
  { label: string; description: string; order: number }
> = {
  DEADLINE_WINDOW_EXHAUSTED: {
    label: 'Deadline Window Exhausted',
    description: 'Tasks whose target deadline fell before or inside unavailable windows.',
    order: 0,
  },
  DEPENDENCY_BLOCKED: {
    label: 'Dependency Blocked',
    description: 'Sequential steps waiting on an earlier prerequisite step or target order.',
    order: 1,
  },
  NO_ELIGIBLE_RECURRENCE_DATE: {
    label: 'Recurrence Conflict',
    description: 'Tasks with weekday, date, or subcategory rules that had no eligible dates in range.',
    order: 2,
  },
  FIXED_COMMITMENT_CONFLICT: {
    label: 'Fixed Commitment Conflict',
    description: 'Overlaps with university classes, Google Calendar events, or locked slots.',
    order: 3,
  },
  SLEEP_SCHEDULE_CONFLICT: {
    label: 'Sleep Schedule Conflict',
    description: 'Requests intersecting protected sleep, wind-down, or wake-prep boundaries.',
    order: 4,
  },
  PREFERRED_WINDOW_UNAVAILABLE: {
    label: 'Preferred Window Unavailable',
    description: 'Tasks shifted to an alternate time window or unable to fit preferred hours.',
    order: 5,
  },
  DAILY_CAPACITY_EXCEEDED: {
    label: 'Daily Capacity Exceeded',
    description: 'Tasks exceeding remaining usable focus capacity on their eligible day(s).',
    order: 6,
  },
  WEEKLY_CAPACITY_EXCEEDED: {
    label: 'Weekly Capacity Exceeded',
    description: 'Remaining workload exceeds total net focus capacity across the selected horizon.',
    order: 7,
  },
  OTHER: {
    label: 'Other Scheduling Notes',
    description: 'Additional configuration or duration constraints requiring review.',
    order: 8,
  },
};

function mapConditionToGroupKey(code?: StandardConflictConditionCode): ConflictGroupKey {
  switch (code) {
    case 'WEEKLY_CAPACITY_EXCEEDED':
      return 'WEEKLY_CAPACITY_EXCEEDED';
    case 'DAILY_CAPACITY_EXCEEDED':
      return 'DAILY_CAPACITY_EXCEEDED';
    case 'DEPENDENCY_BLOCKED':
      return 'DEPENDENCY_BLOCKED';
    case 'DEADLINE_WINDOW_EXHAUSTED':
      return 'DEADLINE_WINDOW_EXHAUSTED';
    case 'NO_ELIGIBLE_RECURRENCE_DATE':
      return 'NO_ELIGIBLE_RECURRENCE_DATE';
    case 'PREFERRED_WINDOW_UNAVAILABLE':
      return 'PREFERRED_WINDOW_UNAVAILABLE';
    case 'FIXED_COMMITMENT_CONFLICT':
      return 'FIXED_COMMITMENT_CONFLICT';
    case 'SLEEP_SCHEDULE_CONFLICT':
      return 'SLEEP_SCHEDULE_CONFLICT';
    default:
      return 'OTHER';
  }
}

export function groupConflictsAndUnscheduled(
  preview: DistributionPreviewData
): {
  totalAttentionCount: number;
  unresolvedCount: number;
  resolvedShiftCount: number;
  groups: GroupedConflictSection[];
} {
  const buckets = new Map<ConflictGroupKey, ConflictGroupItem[]>();

  const pushItem = (key: ConflictGroupKey, item: ConflictGroupItem) => {
    const arr = buckets.get(key) ?? [];
    arr.push(item);
    buckets.set(key, arr);
  };

  for (const u of preview.unscheduledTasks) {
    const cond =
      u.conditionCode ||
      (u.reasonCode ? mapConflictReasonToConditionCode(u.reasonCode) : 'WEEKLY_CAPACITY_EXCEEDED');
    const groupKey = mapConditionToGroupKey(cond);
    const isOverdue = Boolean(u.isOverdue || cond === 'DEADLINE_WINDOW_EXHAUSTED');

    pushItem(groupKey, {
      id: `unsched-${u.id}`,
      source: 'unscheduled',
      targetId: u.targetId,
      title: u.title,
      reasonTitle: CONFLICT_GROUP_META[groupKey].label,
      explanation: u.reason,
      dayDate: u.dayDate,
      dueDate: u.dueDate,
      estimatedMinutes: u.estimatedMinutes,
      priority: u.priority,
      isOverdue,
      severity: isOverdue ? 'error' : 'warning',
      resolutionStatus: 'unresolved',
      dependencyChain: u.dependencyChain,
      blockedByStepTitle: u.blockedByStepTitle,
      unscheduledItem: u,
    });
  }

  for (const d of preview.conflictDiagnostics) {
    const cond = d.conditionCode || mapConflictReasonToConditionCode(d.reasonCode);
    const groupKey = mapConditionToGroupKey(cond);
    const isOverdue = Boolean(d.isOverdue || cond === 'DEADLINE_WINDOW_EXHAUSTED');
    const isResolved = d.resolutionStatus === 'resolved_soft_shift';

    pushItem(groupKey, {
      id: `diag-${d.id}`,
      source: 'diagnostic',
      targetId: d.targetId,
      title: d.title,
      reasonTitle: CONFLICT_GROUP_META[groupKey].label,
      explanation: d.explanation,
      dayDate: d.dayDate,
      isOverdue,
      severity: isResolved ? 'info' : d.severity === 'error' ? 'error' : 'warning',
      resolutionStatus: d.resolutionStatus,
      dependencyChain: d.dependencyChain,
      blockedByStepTitle: d.blockedByStepTitle || d.blockingEntityTitle,
      requestedWindow: d.requestedWindow,
      resolvedTimeWindow: d.resolvedTimeWindow,
      diagnostic: d,
    });
  }

  const groups: GroupedConflictSection[] = Array.from(buckets.entries())
    .map(([key, items]) => {
      const meta = CONFLICT_GROUP_META[key];
      const hasError = items.some((it) => it.severity === 'error');
      const hasWarning = items.some((it) => it.severity === 'warning');
      return {
        key,
        label: meta.label,
        description: meta.description,
        severity: hasError ? ('error' as const) : hasWarning ? ('warning' as const) : ('info' as const),
        items,
      };
    })
    .sort((a, b) => CONFLICT_GROUP_META[a.key].order - CONFLICT_GROUP_META[b.key].order);

  const unresolvedCount =
    preview.unscheduledTasks.length +
    preview.conflictDiagnostics.filter(
      (d) => d.resolutionStatus === 'unresolved' || (!d.resolutionStatus && d.severity === 'error')
    ).length;

  const resolvedShiftCount = preview.conflictDiagnostics.filter(
    (d) => d.resolutionStatus === 'resolved_soft_shift'
  ).length;

  return {
    totalAttentionCount: preview.unscheduledTasks.length + preview.conflictDiagnostics.length,
    unresolvedCount,
    resolvedShiftCount,
    groups,
  };
}

export function classifyOverallScheduleStatus(params: {
  preview: DistributionPreviewData;
  metrics: LiveOverviewMetrics;
  canApply: boolean;
  blockingErrorsCount: number;
}): OverallScheduleStatus {
  const { preview, metrics, canApply, blockingErrorsCount } = params;
  if (!canApply && blockingErrorsCount > 0) {
    return {
      kind: 'hard_violation',
      headline: `Apply Blocked · ${blockingErrorsCount} Hard Constraint Violation${blockingErrorsCount === 1 ? '' : 's'}`,
      summary:
        'A scheduled session overlaps a protected sleep boundary, class/calendar block, or violates step order. Adjust the conflicting task before applying.',
    };
  }
  if (
    metrics.unscheduledStepsCount > 0 ||
    metrics.unresolvedConflictsCount > 0 ||
    preview.tasks.length === 0
  ) {
    return {
      kind: 'valid_partial',
      headline:
        preview.tasks.length === 0
          ? 'No Sessions Could Be Scheduled Within Current Constraints'
          : `Valid Partial Schedule · ${metrics.scheduledSessionsCount} Session${metrics.scheduledSessionsCount === 1 ? '' : 's'} Ready`,
      summary:
        metrics.unscheduledStepsCount > 0
          ? `${metrics.unscheduledStepsCount} step${metrics.unscheduledStepsCount === 1 ? '' : 's'} (${formatMinutes(metrics.totalUnscheduledMinutes)}) could not fit inside remaining capacity or recurrence/deadline windows. Scheduled sessions remain conflict-free.`
          : 'All scheduled sessions respect hard constraints; review the flagged notes below before applying.',
    };
  }
  return {
    kind: 'complete',
    headline: `Schedule Ready · ${metrics.scheduledSessionsCount} Session${metrics.scheduledSessionsCount === 1 ? '' : 's'} Planned`,
    summary:
      metrics.resolvedShiftsCount > 0
        ? `All eligible work is scheduled cleanly with ${metrics.resolvedShiftsCount} automatic time-window adjustment${metrics.resolvedShiftsCount === 1 ? '' : 's'}.`
        : 'All eligible work fits cleanly inside your net capacity, sleep boundaries, and commitments.',
  };
}

export function deriveComparisonMetricsRows(
  comparisonData: CompareDistributionResponse
): ComparisonDimensionRow[] {
  const manualRes = comparisonData.manual.result;
  const manualM = comparisonData.manual.metrics;
  const aiEntry = comparisonData.ai;

  const countDeadlineIssues = (res: {
    unscheduledTasks?: UnscheduledTaskItem[];
    conflictDiagnostics?: SchedulingConflictDiagnostic[];
    validationReport?: { deadlineWarnings?: string[] };
  }) => {
    const unsched = (res.unscheduledTasks ?? []).filter(
      (u) => u.isOverdue || u.reasonCode === 'DEADLINE_WINDOW_EXHAUSTED'
    ).length;
    const diags = (res.conflictDiagnostics ?? []).filter(
      (d) => d.isOverdue || d.reasonCode === 'DEADLINE_WINDOW_EXHAUSTED'
    ).length;
    return unsched + diags;
  };

  const countActiveDays = (res: {
    tasks: AIDistributedTaskDraft[];
    weeklySummary?: WeeklyBalanceSummary;
  }) => {
    const active = new Set(res.tasks.map((t) => t.dayDate)).size;
    const total = res.weeklySummary?.dailyBreakdown.length || active;
    return total > 0 ? `${active}/${total} days` : `${active} days`;
  };

  const manualDeadlineIssues = countDeadlineIssues(manualRes);
  const aiDeadlineIssues = aiEntry ? countDeadlineIssues(aiEntry.result) : 0;

  const manualUnschedMins =
    manualRes.weeklySummary?.totalUnscheduledMinutes ??
    (manualRes.unscheduledTasks ?? []).reduce((s, u) => s + (u.estimatedMinutes || 0), 0);
  const aiUnschedMins = aiEntry
    ? aiEntry.result.weeklySummary?.totalUnscheduledMinutes ??
      (aiEntry.result.unscheduledTasks ?? []).reduce((s, u) => s + (u.estimatedMinutes || 0), 0)
    : 0;

  const manualExactPrefs =
    manualM.preferenceMatchCounts.exact_preferred + manualM.preferenceMatchCounts.fixed_locked;
  const aiExactPrefs = aiEntry
    ? aiEntry.metrics.preferenceMatchCounts.exact_preferred +
      aiEntry.metrics.preferenceMatchCounts.fixed_locked
    : 0;

  return [
    {
      key: 'sessions',
      label: 'Scheduled sessions',
      manualDisplay: `${manualM.scheduledTaskCount} sessions`,
      aiDisplay: aiEntry ? `${aiEntry.metrics.scheduledTaskCount} sessions` : 'Not run / unavailable',
    },
    {
      key: 'duration',
      label: 'Scheduled duration',
      manualDisplay: formatMinutes(manualM.scheduledMinutes),
      aiDisplay: aiEntry ? formatMinutes(aiEntry.metrics.scheduledMinutes) : '—',
    },
    {
      key: 'utilization',
      label: 'Capacity utilization',
      manualDisplay: `${manualM.utilizationPercent}%`,
      aiDisplay: aiEntry ? `${aiEntry.metrics.utilizationPercent}%` : '—',
    },
    {
      key: 'unscheduled',
      label: 'Unscheduled workload',
      manualDisplay: `${manualM.unscheduledCount} (${formatMinutes(manualUnschedMins)})`,
      aiDisplay: aiEntry
        ? `${aiEntry.metrics.unscheduledCount} (${formatMinutes(aiUnschedMins)})`
        : '—',
    },
    {
      key: 'preferences',
      label: 'Preference compatibility',
      manualDisplay: `${manualExactPrefs} preferred · ${manualM.preferenceMatchCounts.fallback_window} shifted`,
      aiDisplay: aiEntry
        ? `${aiExactPrefs} preferred · ${aiEntry.metrics.preferenceMatchCounts.fallback_window} shifted`
        : '—',
    },
    {
      key: 'deadlines',
      label: 'Deadline compatibility',
      manualDisplay:
        manualDeadlineIssues === 0 ? 'All in window' : `${manualDeadlineIssues} deadline issue${manualDeadlineIssues === 1 ? '' : 's'}`,
      aiDisplay: aiEntry
        ? aiDeadlineIssues === 0
          ? 'All in window'
          : `${aiDeadlineIssues} deadline issue${aiDeadlineIssues === 1 ? '' : 's'}`
        : '—',
    },
    {
      key: 'distribution',
      label: 'Distribution across days',
      manualDisplay: countActiveDays(manualRes),
      aiDisplay: aiEntry ? countActiveDays(aiEntry.result) : '—',
    },
    {
      key: 'conflicts',
      label: 'Conflicts & unresolved work',
      manualDisplay: `${manualM.conflictCount} conflict${manualM.conflictCount === 1 ? '' : 's'}`,
      aiDisplay: aiEntry
        ? `${aiEntry.metrics.conflictCount} conflict${aiEntry.metrics.conflictCount === 1 ? '' : 's'}`
        : '—',
    },
  ];
}
