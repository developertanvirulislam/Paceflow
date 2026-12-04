import React, { useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  CalendarCheck,
  Check,
  Download,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import {
  applyAdaptiveDurationMultiplier,
  clampDurationMultiplier,
  type PerformanceProfile,
  type PerformanceSnapshot,
  type SchedulingFeedback,
  type TimeWindowKey,
} from '../../shared/adaptiveLearning';
import {
  type AvailabilityMode,
  type CapacityBusyBlockInput,
  computeDailyCapacitySchedule,
} from '../../shared/capacityEngine';
import {
  addDaysToDateStr,
  DEFAULT_USER_TIMEZONE,
} from '../../shared/classRoutine';
import {
  computeCategorySubcategoryAnalytics,
  computeDailyReviewSummaryStats,
  type DailyReview,
  exportExecutionHistoryToCsv,
  exportExecutionHistoryToJson,
  type TaskExecutionLog,
  type TaskExecutionOutcome,
} from '../../shared/executionHistory';
import type { EnvironmentCategory } from '../../shared/environments';
import {
  RECURRENCE_TYPE_LABELS,
  type RecurrenceType,
  type SubcategoryEntity,
} from '../../shared/recurrenceEngine';
import {
  CATEGORY_LABELS,
  ClassRoutine,
  ClassScheduleException,
  DailyTask,
  EnergyLevel,
  MonthlyTarget,
  SleepOverride,
  SleepScheduleDay,
  TargetCategory,
} from '../types';
import { formatMinutes, getCalendarWeekDates } from '../utils/dateUtils';

interface ExecutionHistoryInsightsViewProps {
  todayDate: string;
  monthKey: string;
  targets: MonthlyTarget[];
  tasks: DailyTask[];
  taskExecutionLogs: TaskExecutionLog[];
  dailyReviews: DailyReview[];
  performanceProfile: PerformanceProfile | null;
  performanceSnapshots: PerformanceSnapshot[];
  schedulingFeedback: SchedulingFeedback[];
  dailyCapacityMinutes: number;
  weekendCapacityMinutes: number;
  availabilityMode: AvailabilityMode;
  classRoutines: ClassRoutine[];
  classExceptions: ClassScheduleException[];
  sleepSchedules: SleepScheduleDay[];
  sleepOverrides: SleepOverride[];
  externalBusyBlocks: CapacityBusyBlockInput[];
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  onSaveDailyReview: (input: {
    reviewDate: string;
    completionScore: number;
    energyEnd: EnergyLevel;
    focusRating: number;
    wins: string;
    blockers: string;
    notes: string;
    plannedMinutes: number;
    completedMinutes: number;
    plannedTasksCount: number;
    completedTasksCount: number;
  }) => Promise<void>;
  onRecomputeProfile: () => Promise<void>;
  onToggleAdaptiveCategory: (category: TargetCategory, enabled: boolean) => Promise<void>;
  onSubmitFeedback: (input: {
    feedbackType: 'duration_override' | 'window_preference';
    category?: TargetCategory;
    targetMultiplier?: number;
    preferredWindow?: TimeWindowKey;
    reason: string;
  }) => Promise<void>;
  onResetPerformanceProfile: (reason?: string) => Promise<void>;
  onRecordPeriodSnapshot: (input: {
    periodKey: string;
    periodType: 'weekly' | 'monthly';
    sampleSize: number;
    completionRate: number;
    overallDurationRatio: number;
    confidenceStage: PerformanceProfile['confidenceStage'];
    summaryNote: string;
  }) => Promise<void>;
}

type InsightsSubTab = 'history' | 'reviews' | 'adaptive' | 'analytics';

const ALL_OUTCOMES: TaskExecutionOutcome[] = [
  'completed',
  'partial',
  'missed',
  'rescheduled',
  'split',
  'started',
  'paused',
  'resumed',
  'cancelled',
  'uncompleted',
];

const OUTCOME_LABELS: Record<TaskExecutionOutcome, string> = {
  completed: 'Completed',
  partial: 'Partial',
  missed: 'Missed',
  rescheduled: 'Rescheduled',
  split: 'Split',
  started: 'Started',
  paused: 'Paused',
  resumed: 'Resumed',
  cancelled: 'Moved to Backlog',
  uncompleted: 'Reopened',
};

const ALL_CATEGORIES: TargetCategory[] = [
  'reading',
  'skills',
  'business',
  'civic',
  'personal',
  'health',
];

function triggerTextDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export const ExecutionHistoryInsightsView: React.FC<ExecutionHistoryInsightsViewProps> = ({
  todayDate,
  monthKey,
  targets,
  tasks,
  taskExecutionLogs,
  dailyReviews,
  performanceProfile,
  performanceSnapshots,
  schedulingFeedback,
  dailyCapacityMinutes,
  weekendCapacityMinutes,
  availabilityMode,
  classRoutines,
  classExceptions,
  sleepSchedules,
  sleepOverrides,
  externalBusyBlocks,
  environmentCategories = [],
  subcategories = [],
  onSaveDailyReview,
  onRecomputeProfile,
  onToggleAdaptiveCategory,
  onSubmitFeedback,
  onResetPerformanceProfile,
  onRecordPeriodSnapshot,
}) => {
  const [subTab, setSubTab] = useState<InsightsSubTab>('history');

  // --- Execution History filters ---
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | TaskExecutionOutcome>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | TargetCategory>('all');
  const [envFilter, setEnvFilter] = useState<string>('all');
  const [subcategoryFilter, setSubcategoryFilter] = useState<string>('all');
  const [fromDate, setFromDate] = useState<string>(() => addDaysToDateStr(todayDate, -30));
  const [toDate, setToDate] = useState<string>(todayDate);
  const [searchText, setSearchText] = useState('');

  const subcategoryMap = useMemo(
    () => new Map(subcategories.map((s) => [s.id, s])),
    [subcategories]
  );

  const availableFilterSubcategories = useMemo(() => {
    const list =
      envFilter === 'all'
        ? subcategories
        : subcategories.filter((s) => s.categoryId === envFilter);
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [subcategories, envFilter]);

  const filteredLogs = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return [...taskExecutionLogs]
      .filter((log) => {
        if (outcomeFilter !== 'all' && log.outcome !== outcomeFilter) return false;
        if (categoryFilter !== 'all' && log.category !== categoryFilter) return false;
        if (envFilter !== 'all' && log.environmentCategoryId !== envFilter) return false;
        if (subcategoryFilter !== 'all') {
          const selectedSub = subcategoryMap.get(subcategoryFilter);
          const matchesId = log.subcategoryId === subcategoryFilter;
          const matchesName =
            selectedSub &&
            log.subcategoryName?.trim().toLowerCase() === selectedSub.name.trim().toLowerCase();
          if (!matchesId && !matchesName) return false;
        }
        if (fromDate && log.dayDate < fromDate) return false;
        if (toDate && log.dayDate > toDate) return false;
        if (q) {
          const hay =
            `${log.taskTitle} ${log.targetTitle || ''} ${log.subcategoryName || ''} ${log.note || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => (b.createdAtIso || b.dayDate).localeCompare(a.createdAtIso || a.dayDate));
  }, [
    taskExecutionLogs,
    outcomeFilter,
    categoryFilter,
    envFilter,
    subcategoryFilter,
    subcategoryMap,
    fromDate,
    toDate,
    searchText,
  ]);

  const historySummary = useMemo(() => {
    let completed = 0;
    let partial = 0;
    let missedOrRescheduled = 0;
    let totalActualMinutes = 0;
    for (const log of filteredLogs) {
      if (log.outcome === 'completed') completed += 1;
      else if (log.outcome === 'partial') partial += 1;
      else if (log.outcome === 'missed' || log.outcome === 'rescheduled') {
        missedOrRescheduled += 1;
      }
      if (log.outcome === 'completed' || log.outcome === 'partial') {
        totalActualMinutes += log.actualDurationMinutes || 0;
      }
    }
    return {
      total: filteredLogs.length,
      completed,
      partial,
      missedOrRescheduled,
      totalActualMinutes,
    };
  }, [filteredLogs]);

  // --- Daily & Period Reviews state ---
  const [reviewDate, setReviewDate] = useState<string>(todayDate);
  const existingReviewForDate = useMemo(
    () => dailyReviews.find((r) => r.reviewDate === reviewDate) ?? null,
    [dailyReviews, reviewDate]
  );

  const [focusRating, setFocusRating] = useState<number>(3);
  const [energyEnd, setEnergyEnd] = useState<EnergyLevel>('balanced');
  const [wins, setWins] = useState<string>('');
  const [blockers, setBlockers] = useState<string>('');
  const [reviewNotes, setReviewNotes] = useState<string>('');
  const [savingReview, setSavingReview] = useState(false);
  const [reviewMessage, setReviewMessage] = useState<string | null>(null);
  const [snapshotBusy, setSnapshotBusy] = useState<'weekly' | 'monthly' | null>(null);
  const [snapshotMessage, setSnapshotMessage] = useState<string | null>(null);

  const loadReviewDate = (nextDate: string) => {
    setReviewDate(nextDate);
    setReviewMessage(null);
    const match = dailyReviews.find((r) => r.reviewDate === nextDate);
    if (match) {
      setFocusRating(match.focusRating);
      setEnergyEnd(match.energyEnd);
      setWins(match.wins);
      setBlockers(match.blockers);
      setReviewNotes(match.notes);
    } else {
      setFocusRating(3);
      setEnergyEnd('balanced');
      setWins('');
      setBlockers('');
      setReviewNotes('');
    }
  };

  const liveDayStats = useMemo(
    () =>
      computeDailyReviewSummaryStats({
        tasks,
        dayDate: reviewDate,
        logs: taskExecutionLogs,
      }),
    [tasks, reviewDate, taskExecutionLogs]
  );

  const handleSaveReview = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingReview(true);
    setReviewMessage(null);
    try {
      await onSaveDailyReview({
        reviewDate,
        completionScore: liveDayStats.completionScore,
        energyEnd,
        focusRating,
        wins,
        blockers,
        notes: reviewNotes,
        plannedMinutes: liveDayStats.plannedMinutes,
        completedMinutes: liveDayStats.completedMinutes,
        plannedTasksCount: liveDayStats.plannedTasksCount,
        completedTasksCount: liveDayStats.completedTasksCount,
      });
      setReviewMessage(`Saved daily review for ${reviewDate}.`);
    } catch (err: unknown) {
      setReviewMessage(err instanceof Error ? err.message : 'Unable to save daily review.');
    } finally {
      setSavingReview(false);
    }
  };

  const weekDates = useMemo(() => getCalendarWeekDates(reviewDate), [reviewDate]);
  const weeklyAggregation = useMemo(() => {
    const weekSet = new Set(weekDates);
    const weekTasks = tasks.filter(
      (t) => weekSet.has(t.dayDate) && t.status !== 'unscheduled' && t.status !== 'cancelled'
    );
    const completed = weekTasks.filter((t) => t.isDone || t.status === 'done');
    const partial = weekTasks.filter((t) => !t.isDone && t.status === 'partially_complete');
    const plannedMinutes = weekTasks.reduce((s, t) => s + (t.estimatedMinutes || 0), 0);

    const logsInWeek = taskExecutionLogs.filter((l) => weekSet.has(l.dayDate));
    let completedMinutes = 0;
    const actualByTask = new Map<string, number>();
    for (const l of logsInWeek) {
      if ((l.outcome === 'completed' || l.outcome === 'partial') && l.actualDurationMinutes > 0) {
        actualByTask.set(l.taskId, Math.max(actualByTask.get(l.taskId) ?? 0, l.actualDurationMinutes));
      }
    }
    for (const t of weekTasks) {
      const logged = actualByTask.get(t.id);
      if (logged !== undefined && logged > 0) completedMinutes += logged;
      else if (t.isDone || t.status === 'done') completedMinutes += t.estimatedMinutes || 0;
      else if (t.status === 'partially_complete' && t.plannedUnits > 0) {
        completedMinutes += Math.round(
          (t.estimatedMinutes || 0) * Math.min(1, t.completedUnits / t.plannedUnits)
        );
      }
    }

    const weekReviews = dailyReviews.filter((r) => weekSet.has(r.reviewDate));
    const avgScore =
      weekReviews.length > 0
        ? Math.round(weekReviews.reduce((s, r) => s + r.completionScore, 0) / weekReviews.length)
        : null;
    const completionRate =
      weekTasks.length > 0
        ? (completed.length + partial.length * 0.5) / weekTasks.length
        : 0;

    return {
      start: weekDates[0],
      end: weekDates[6],
      periodKey: `${weekDates[0]}_${weekDates[6]}`,
      taskCount: weekTasks.length,
      completedCount: completed.length,
      partialCount: partial.length,
      plannedMinutes,
      completedMinutes,
      completionRate,
      reviewCount: weekReviews.length,
      avgScore,
    };
  }, [weekDates, tasks, taskExecutionLogs, dailyReviews]);

  const monthlyAggregation = useMemo(() => {
    const monthTargets = targets.filter((t) => t.monthKey === monthKey);
    const monthTasks = tasks.filter(
      (t) =>
        (t.monthKey === monthKey || t.dayDate.startsWith(monthKey)) &&
        t.status !== 'unscheduled' &&
        t.status !== 'cancelled'
    );
    const completed = monthTasks.filter((t) => t.isDone || t.status === 'done');
    const partial = monthTasks.filter((t) => !t.isDone && t.status === 'partially_complete');
    const plannedMinutes = monthTasks.reduce((s, t) => s + (t.estimatedMinutes || 0), 0);
    const completedMinutes = completed.reduce((s, t) => s + (t.estimatedMinutes || 0), 0);
    const totalTargetUnits = monthTargets.reduce((s, t) => s + t.totalUnits, 0);
    const completedTargetUnits = monthTargets.reduce((s, t) => s + t.completedUnits, 0);
    const completionRate =
      monthTasks.length > 0
        ? (completed.length + partial.length * 0.5) / monthTasks.length
        : 0;

    return {
      monthKey,
      targetCount: monthTargets.length,
      totalTargetUnits,
      completedTargetUnits,
      taskCount: monthTasks.length,
      completedCount: completed.length,
      plannedMinutes,
      completedMinutes,
      completionRate,
    };
  }, [targets, tasks, monthKey]);

  const handleCaptureSnapshot = async (periodType: 'weekly' | 'monthly') => {
    setSnapshotBusy(periodType);
    setSnapshotMessage(null);
    try {
      if (periodType === 'weekly') {
        await onRecordPeriodSnapshot({
          periodKey: weeklyAggregation.periodKey,
          periodType: 'weekly',
          sampleSize: weeklyAggregation.taskCount,
          completionRate: weeklyAggregation.completionRate,
          overallDurationRatio: performanceProfile?.overallDurationMultiplier ?? 1,
          confidenceStage: performanceProfile?.confidenceStage ?? 'initial',
          summaryNote: `Week ${weeklyAggregation.start} to ${weeklyAggregation.end}: ${weeklyAggregation.completedCount}/${weeklyAggregation.taskCount} tasks (${formatMinutes(
            weeklyAggregation.completedMinutes
          )} completed of ${formatMinutes(weeklyAggregation.plannedMinutes)} planned).`,
        });
        setSnapshotMessage(`Weekly snapshot saved for ${weeklyAggregation.start} to ${weeklyAggregation.end}.`);
      } else {
        await onRecordPeriodSnapshot({
          periodKey: monthlyAggregation.monthKey,
          periodType: 'monthly',
          sampleSize: monthlyAggregation.taskCount,
          completionRate: monthlyAggregation.completionRate,
          overallDurationRatio: performanceProfile?.overallDurationMultiplier ?? 1,
          confidenceStage: performanceProfile?.confidenceStage ?? 'initial',
          summaryNote: `Month ${monthlyAggregation.monthKey}: ${monthlyAggregation.completedCount}/${monthlyAggregation.taskCount} tasks, ${monthlyAggregation.completedTargetUnits}/${monthlyAggregation.totalTargetUnits} target units.`,
        });
        setSnapshotMessage(`Monthly snapshot saved for ${monthlyAggregation.monthKey}.`);
      }
    } catch (err: unknown) {
      setSnapshotMessage(err instanceof Error ? err.message : 'Unable to save period snapshot.');
    } finally {
      setSnapshotBusy(null);
    }
  };

  // --- Adaptive AI controls ---
  const [recomputing, setRecomputing] = useState(false);
  const [adaptiveMessage, setAdaptiveMessage] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [overrideDrafts, setOverrideDrafts] = useState<Partial<Record<TargetCategory, string>>>({});
  const [savingCategory, setSavingCategory] = useState<TargetCategory | null>(null);

  const stageProgressInfo = useMemo(() => {
    const n = performanceProfile?.completedSampleSize ?? 0;
    const stage = performanceProfile?.confidenceStage ?? 'initial';
    const nextThreshold = n < 5 ? 5 : n < 15 ? 15 : n < 30 ? 30 : 30;
    const nextLabel =
      n < 5 ? 'Learning (5)' : n < 15 ? 'Developing (15)' : n < 30 ? 'Established (30)' : 'Established';
    return { n, stage, nextThreshold, nextLabel };
  }, [performanceProfile]);

  const handleApplyCategoryOverride = async (cat: TargetCategory) => {
    const raw = Number(overrideDrafts[cat]);
    if (!Number.isFinite(raw)) return;
    const bounded = clampDurationMultiplier(raw, 0.75, 1.35);
    setSavingCategory(cat);
    setAdaptiveMessage(null);
    try {
      await onSubmitFeedback({
        feedbackType: 'duration_override',
        category: cat,
        targetMultiplier: bounded,
        reason: `Manual multiplier calibration for ${CATEGORY_LABELS[cat]} set to ${bounded.toFixed(2)}x`,
      });
      setAdaptiveMessage(`${CATEGORY_LABELS[cat]} duration multiplier set to ${bounded.toFixed(2)}x.`);
    } catch (err: unknown) {
      setAdaptiveMessage(err instanceof Error ? err.message : 'Unable to save override.');
    } finally {
      setSavingCategory(null);
    }
  };

  // --- Phase 7: 6 Deterministic Progress Analytics ---
  const [analyticsWindow, setAnalyticsWindow] = useState<'7d' | '30d' | 'all'>('30d');

  const analyticsMetrics = useMemo(() => {
    const windowDaysCount = analyticsWindow === '7d' ? 7 : analyticsWindow === '30d' ? 30 : 90;
    const startWindowDate = addDaysToDateStr(todayDate, -(windowDaysCount - 1));
    const inRange = (d: string) =>
      analyticsWindow === 'all' ? d <= todayDate : d >= startWindowDate && d <= todayDate;

    const scheduledTasks = tasks.filter(
      (t) =>
        inRange(t.dayDate) &&
        t.status !== 'unscheduled' &&
        t.status !== 'cancelled'
    );

    const windowDates = Array.from({ length: analyticsWindow === '7d' ? 7 : 30 }, (_, idx) =>
      addDaysToDateStr(todayDate, -idx)
    );
    const capacityByDate = computeDailyCapacitySchedule({
      dates: windowDates,
      timeZone: DEFAULT_USER_TIMEZONE,
      availabilityMode,
      availableMinutes: dailyCapacityMinutes,
      weekendMinutes: weekendCapacityMinutes,
      classRoutines,
      classExceptions,
      sleepSchedules,
      sleepOverrides,
      externalBusyBlocks,
      lockedTasks: tasks.filter((t) => t.locked),
    });

    // 1. Capacity Accuracy: planned task minutes vs net daily capacity on active days
    const activeScheduledDates: string[] = Array.from(
      new Set<string>(scheduledTasks.map((t) => t.dayDate))
    ).filter((d) => capacityByDate.has(d));
    const plannedOnCapDays = scheduledTasks
      .filter((t) => capacityByDate.has(t.dayDate))
      .reduce((s, t) => s + (t.estimatedMinutes || 0), 0);
    const netCapTotal = activeScheduledDates.reduce(
      (s, d) => s + (capacityByDate.get(d)?.availableCapacityMinutes || 0),
      0
    );
    const capacityAccuracyPct =
      activeScheduledDates.length >= 1 && netCapTotal > 0
        ? Math.round((plannedOnCapDays / netCapTotal) * 100)
        : null;

    // 2. Allocation Efficiency: completed minutes / planned scheduled minutes
    const logsInRange = taskExecutionLogs.filter((l) => inRange(l.dayDate));
    const actualByTask = new Map<string, number>();
    for (const l of logsInRange) {
      if ((l.outcome === 'completed' || l.outcome === 'partial') && l.actualDurationMinutes > 0) {
        actualByTask.set(l.taskId, Math.max(actualByTask.get(l.taskId) ?? 0, l.actualDurationMinutes));
      }
    }
    const totalPlannedMins = scheduledTasks.reduce((s, t) => s + (t.estimatedMinutes || 0), 0);
    let totalCompletedMins = 0;
    for (const t of scheduledTasks) {
      const logged = actualByTask.get(t.id);
      if (logged !== undefined && logged > 0) totalCompletedMins += logged;
      else if (t.isDone || t.status === 'done') totalCompletedMins += t.estimatedMinutes || 0;
      else if (t.status === 'partially_complete' && t.plannedUnits > 0) {
        totalCompletedMins += Math.round(
          (t.estimatedMinutes || 0) * Math.min(1, t.completedUnits / t.plannedUnits)
        );
      }
    }
    const allocationEfficiencyPct =
      totalPlannedMins > 0 ? Math.round((totalCompletedMins / totalPlannedMins) * 100) : null;

    // 3. Deadline Reliability: due-dated tasks completed on or before dueDate
    const dueDatedTasks = scheduledTasks.filter((t) => Boolean(t.dueDate));
    const onTimeTasks = dueDatedTasks.filter(
      (t) => (t.isDone || t.status === 'done') && t.dayDate <= (t.dueDate || '')
    );
    const deadlineReliabilityPct =
      dueDatedTasks.length >= 1
        ? Math.round((onTimeTasks.length / dueDatedTasks.length) * 100)
        : null;

    // 4. Duration Accuracy: mean actual/planned ratio on completed/partial logs excluding outliers
    const validDurationRatios = logsInRange
      .filter(
        (l) =>
          (l.outcome === 'completed' || l.outcome === 'partial') &&
          l.actualDurationMinutes > 0 &&
          l.plannedDurationMinutes > 0
      )
      .map((l) => l.actualDurationMinutes / l.plannedDurationMinutes)
      .filter((r) => r >= 0.25 && r <= 2.5);
    const avgDurationRatio =
      validDurationRatios.length >= 2
        ? Number(
            (
              validDurationRatios.reduce((s, r) => s + r, 0) / validDurationRatios.length
            ).toFixed(2)
          )
        : null;

    // 5. Schedule Stability: tasks completed without rescheduling or missed logs
    const rescheduledOrMissedIds = new Set(
      logsInRange
        .filter((l) => l.outcome === 'rescheduled' || l.outcome === 'missed')
        .map((l) => l.taskId)
    );
    const completedWithoutSlip = scheduledTasks.filter(
      (t) => (t.isDone || t.status === 'done') && !rescheduledOrMissedIds.has(t.id)
    ).length;
    const scheduleStabilityPct =
      scheduledTasks.length >= 2
        ? Math.round((completedWithoutSlip / scheduledTasks.length) * 100)
        : null;

    // 6. Execution Sustainability: consistency across active review days + energy balance
    const reviewsInRange = dailyReviews.filter((r) => inRange(r.reviewDate));
    const avgReviewScore =
      reviewsInRange.length >= 1
        ? Math.round(
            reviewsInRange.reduce((s, r) => s + r.completionScore, 0) / reviewsInRange.length
          )
        : null;
    const highOrBalancedEnergyReviews = reviewsInRange.filter(
      (r) => r.energyEnd === 'balanced' || r.energyEnd === 'high'
    ).length;

    return {
      scheduledCount: scheduledTasks.length,
      activeScheduledDays: activeScheduledDates.length,
      plannedOnCapDays,
      netCapTotal,
      capacityAccuracyPct,
      totalPlannedMins,
      totalCompletedMins,
      allocationEfficiencyPct,
      dueDatedCount: dueDatedTasks.length,
      onTimeCount: onTimeTasks.length,
      deadlineReliabilityPct,
      validDurationSampleCount: validDurationRatios.length,
      avgDurationRatio,
      completedWithoutSlip,
      scheduleStabilityPct,
      reviewCount: reviewsInRange.length,
      avgReviewScore,
      highOrBalancedEnergyReviews,
    };
  }, [
    analyticsWindow,
    todayDate,
    tasks,
    taskExecutionLogs,
    dailyReviews,
    availabilityMode,
    dailyCapacityMinutes,
    weekendCapacityMinutes,
    classRoutines,
    classExceptions,
    sleepSchedules,
    sleepOverrides,
    externalBusyBlocks,
  ]);

  const catSubAnalytics = useMemo(
    () =>
      computeCategorySubcategoryAnalytics({
        tasks,
        logs: taskExecutionLogs,
        categories: environmentCategories,
        subcategories,
        todayDate,
      }),
    [tasks, taskExecutionLogs, environmentCategories, subcategories, todayDate]
  );

  return (
    <div className="space-y-6">
      {/* Header & Sub-Navigation */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div>
          <h1 className="font-display text-xl font-bold text-slate-900 dark:text-slate-100">
            Execution History &amp; Adaptive Insights
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Immutable task logs · Daily &amp; period reviews · Bounded AI pacing calibration · Verified analytics
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shrink-0">
          {(
            [
              { id: 'history', label: 'Execution History', icon: Activity },
              { id: 'reviews', label: 'Reviews', icon: CalendarCheck },
              { id: 'adaptive', label: 'Adaptive AI', icon: SlidersHorizontal },
              { id: 'analytics', label: 'Analytics', icon: BarChart3 },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = subTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSubTab(item.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 1. EXECUTION HISTORY */}
      {subTab === 'history' && (
        <div className="space-y-5">
          {/* Summary Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">Logged Events</p>
              <p className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100 mt-1">
                {historySummary.total}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">Completed</p>
              <p className="font-mono tabular-nums text-2xl font-bold text-emerald-700 dark:text-emerald-400 mt-1">
                {historySummary.completed}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">Partial Progress</p>
              <p className="font-mono tabular-nums text-2xl font-bold text-amber-700 dark:text-amber-400 mt-1">
                {historySummary.partial}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">Actual Time Logged</p>
              <p className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100 mt-1">
                {formatMinutes(historySummary.totalActualMinutes)}
              </p>
            </div>
          </div>

          {/* Filter & Export Controls */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-end gap-3 flex-1 min-w-[260px]">
              <label className="text-xs space-y-1">
                <span className="block text-slate-500 dark:text-slate-400">Outcome</span>
                <select
                  value={outcomeFilter}
                  onChange={(e) => setOutcomeFilter(e.target.value as 'all' | TaskExecutionOutcome)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200"
                >
                  <option value="all">All outcomes</option>
                  {ALL_OUTCOMES.map((o) => (
                    <option key={o} value={o}>
                      {OUTCOME_LABELS[o]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs space-y-1">
                <span className="block text-slate-500 dark:text-slate-400">Category</span>
                <select
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value as 'all' | TargetCategory)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200"
                >
                  <option value="all">All categories</option>
                  {ALL_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {CATEGORY_LABELS[c]}
                    </option>
                  ))}
                </select>
              </label>

              {environmentCategories.length > 0 && (
                <label className="text-xs space-y-1">
                  <span className="block text-slate-500 dark:text-slate-400">Environment</span>
                  <select
                    value={envFilter}
                    onChange={(e) => {
                      setEnvFilter(e.target.value);
                      setSubcategoryFilter('all');
                    }}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200"
                  >
                    <option value="all">All environments</option>
                    {environmentCategories.map((env) => (
                      <option key={env.id} value={env.id}>
                        {env.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {availableFilterSubcategories.length > 0 && (
                <label className="text-xs space-y-1">
                  <span className="block text-slate-500 dark:text-slate-400">Subcategory</span>
                  <select
                    value={subcategoryFilter}
                    onChange={(e) => setSubcategoryFilter(e.target.value)}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200"
                  >
                    <option value="all">All subcategories</option>
                    {availableFilterSubcategories.map((sub) => (
                      <option key={sub.id} value={sub.id}>
                        {sub.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <label className="text-xs space-y-1">
                <span className="block text-slate-500 dark:text-slate-400">From</span>
                <input
                  type="date"
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono text-slate-800 dark:text-slate-200"
                />
              </label>

              <label className="text-xs space-y-1">
                <span className="block text-slate-500 dark:text-slate-400">To</span>
                <input
                  type="date"
                  value={toDate}
                  onChange={(e) => setToDate(e.target.value)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono text-slate-800 dark:text-slate-200"
                />
              </label>

              <label className="text-xs space-y-1 flex-1 min-w-[160px]">
                <span className="block text-slate-500 dark:text-slate-400">Search</span>
                <input
                  type="text"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="Task, target, or note..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200"
                />
              </label>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() =>
                  triggerTextDownload(
                    `paceflow-execution-history-${todayDate}.json`,
                    exportExecutionHistoryToJson({ logs: filteredLogs, reviews: dailyReviews }),
                    'application/json'
                  )
                }
                disabled={filteredLogs.length === 0 && dailyReviews.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export JSON</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  triggerTextDownload(
                    `paceflow-execution-history-${todayDate}.csv`,
                    exportExecutionHistoryToCsv(filteredLogs),
                    'text/csv;charset=utf-8'
                  )
                }
                disabled={filteredLogs.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </button>
            </div>
          </div>

          {/* History Table */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            {filteredLogs.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  No execution logs match this filter
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Start, pause, complete, partially complete, or reschedule a task in Today View to build your immutable execution history.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/60">
                      <th className="py-2.5 px-4 font-medium">Date</th>
                      <th className="py-2.5 px-4 font-medium">Task &amp; Target</th>
                      <th className="py-2.5 px-4 font-medium">Outcome</th>
                      <th className="py-2.5 px-4 font-medium text-right">Planned / Actual</th>
                      <th className="py-2.5 px-4 font-medium text-right">Units</th>
                      <th className="py-2.5 px-4 font-medium">Note</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {filteredLogs.slice(0, 150).map((log) => (
                      <tr
                        key={log.id}
                        className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                      >
                        <td className="py-2.5 px-4 font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {log.dayDate}
                        </td>
                        <td className="py-2.5 px-4 min-w-[200px]">
                          <p className="font-medium text-slate-900 dark:text-slate-100">
                            {log.taskTitle}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                            <span>{CATEGORY_LABELS[log.category]}</span>
                            {(log.subcategoryName || (log.subcategoryId && subcategoryMap.get(log.subcategoryId)?.name)) && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded-sm bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-medium">
                                {log.subcategoryName || subcategoryMap.get(log.subcategoryId || '')?.name}
                              </span>
                            )}
                            {log.recurrenceType && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded-sm border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400">
                                {RECURRENCE_TYPE_LABELS[log.recurrenceType as RecurrenceType] ||
                                  log.recurrenceType}
                              </span>
                            )}
                            {log.targetTitle ? <span>· {log.targetTitle}</span> : null}
                            {log.energyLevelSnapshot ? (
                              <span>· Energy: {log.energyLevelSnapshot}</span>
                            ) : null}
                          </div>
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap font-medium text-slate-800 dark:text-slate-200">
                          {OUTCOME_LABELS[log.outcome]}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          {formatMinutes(log.plannedDurationMinutes)} /{' '}
                          {log.actualDurationMinutes > 0
                            ? formatMinutes(log.actualDurationMinutes)
                            : '—'}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          {log.completedUnits}/{log.plannedUnits} {log.unitLabel}
                        </td>
                        <td className="py-2.5 px-4 text-slate-500 dark:text-slate-400 max-w-[240px] truncate">
                          {log.note || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 2. DAILY & PERIOD REVIEWS */}
      {subTab === 'reviews' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Daily Review Form */}
            <form
              onSubmit={handleSaveReview}
              className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div>
                  <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                    Daily Reflection &amp; Sign-Off
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {existingReviewForDate
                      ? `Editing saved review from ${reviewDate}`
                      : `Auto-computed execution totals for ${reviewDate}`}
                  </p>
                </div>
                <input
                  type="date"
                  value={reviewDate}
                  onChange={(e) => loadReviewDate(e.target.value)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono text-slate-800 dark:text-slate-200"
                />
              </div>

              {/* Live Day Stats */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs border-b border-slate-100 dark:border-slate-800 pb-4">
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Completion Score</span>
                  <p className="font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                    {liveDayStats.completionScore}%
                  </p>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Tasks Done</span>
                  <p className="font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                    {liveDayStats.completedTasksCount}/{liveDayStats.plannedTasksCount}
                  </p>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Completed Time</span>
                  <p className="font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                    {formatMinutes(liveDayStats.completedMinutes)}
                  </p>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Planned Time</span>
                  <p className="font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                    {formatMinutes(liveDayStats.plannedMinutes)}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Focus Rating (1–5)
                  </span>
                  <div className="flex items-center gap-1.5">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setFocusRating(n)}
                        className={`w-9 h-9 rounded-lg border text-xs font-mono font-semibold cursor-pointer transition-colors ${
                          focusRating === n
                            ? 'bg-slate-900 dark:bg-blue-600 text-white border-slate-900 dark:border-blue-600'
                            : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    End-of-Day Energy
                  </span>
                  <div className="flex items-center gap-1.5">
                    {(['low', 'balanced', 'high'] as const).map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => setEnergyEnd(lvl)}
                        className={`px-3 py-2 rounded-lg border text-xs font-medium capitalize cursor-pointer transition-colors ${
                          energyEnd === lvl
                            ? 'bg-slate-900 dark:bg-blue-600 text-white border-slate-900 dark:border-blue-600'
                            : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                        }`}
                      >
                        {lvl}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <label className="block text-xs space-y-1">
                <span className="font-medium text-slate-700 dark:text-slate-300">Key Wins</span>
                <textarea
                  rows={2}
                  value={wins}
                  onChange={(e) => setWins(e.target.value)}
                  placeholder="What meaningful work moved forward today?"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-800 dark:text-slate-200"
                />
              </label>

              <label className="block text-xs space-y-1">
                <span className="font-medium text-slate-700 dark:text-slate-300">Blockers / Friction</span>
                <textarea
                  rows={2}
                  value={blockers}
                  onChange={(e) => setBlockers(e.target.value)}
                  placeholder="What interrupted pacing or caused underestimation?"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-800 dark:text-slate-200"
                />
              </label>

              <label className="block text-xs space-y-1">
                <span className="font-medium text-slate-700 dark:text-slate-300">Adjustment Notes</span>
                <textarea
                  rows={2}
                  value={reviewNotes}
                  onChange={(e) => setReviewNotes(e.target.value)}
                  placeholder="Plan adjustments for tomorrow..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-800 dark:text-slate-200"
                />
              </label>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <p className="text-xs text-slate-600 dark:text-slate-300">{reviewMessage || ''}</p>
                <button
                  type="submit"
                  disabled={savingReview}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{savingReview ? 'Saving...' : 'Save Daily Review'}</span>
                </button>
              </div>
            </form>

            {/* Weekly & Monthly Rollups + Snapshot Capture */}
            <div className="lg:col-span-5 space-y-4">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Weekly Summary ({weeklyAggregation.start} to {weeklyAggregation.end})
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {weeklyAggregation.completedCount}/{weeklyAggregation.taskCount} tasks completed ·{' '}
                      {weeklyAggregation.reviewCount} daily reviews saved
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={snapshotBusy === 'weekly'}
                    onClick={() => void handleCaptureSnapshot('weekly')}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {snapshotBusy === 'weekly' ? 'Saving...' : 'Save Snapshot'}
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">Planned</span>
                    <p className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {formatMinutes(weeklyAggregation.plannedMinutes)}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">Completed</span>
                    <p className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {formatMinutes(weeklyAggregation.completedMinutes)}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">Avg Review</span>
                    <p className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {weeklyAggregation.avgScore !== null ? `${weeklyAggregation.avgScore}%` : '—'}
                    </p>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Monthly Summary ({monthlyAggregation.monthKey})
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {monthlyAggregation.targetCount} targets · {monthlyAggregation.completedTargetUnits}/
                      {monthlyAggregation.totalTargetUnits} units achieved
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={snapshotBusy === 'monthly'}
                    onClick={() => void handleCaptureSnapshot('monthly')}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {snapshotBusy === 'monthly' ? 'Saving...' : 'Save Snapshot'}
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">Tasks Done</span>
                    <p className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {monthlyAggregation.completedCount}/{monthlyAggregation.taskCount}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">Planned</span>
                    <p className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {formatMinutes(monthlyAggregation.plannedMinutes)}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">Completed</span>
                    <p className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {formatMinutes(monthlyAggregation.completedMinutes)}
                    </p>
                  </div>
                </div>
                {snapshotMessage && (
                  <p className="text-[11px] text-emerald-700 dark:text-emerald-400">{snapshotMessage}</p>
                )}
              </div>

              {/* Saved Daily Reviews & Snapshots List */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Saved Reviews ({dailyReviews.length})
                </h3>
                {dailyReviews.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    No daily reviews saved yet. Save today&apos;s reflection to start tracking daily execution consistency.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-64 overflow-y-auto">
                    {dailyReviews.slice(0, 20).map((rev) => (
                      <button
                        key={rev.id}
                        type="button"
                        onClick={() => loadReviewDate(rev.reviewDate)}
                        className="w-full text-left py-2.5 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 px-2 rounded-md cursor-pointer"
                      >
                        <div className="min-w-0">
                          <p className="text-xs font-mono font-medium text-slate-900 dark:text-slate-100">
                            {rev.reviewDate}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            {rev.wins || rev.notes || `Focus ${rev.focusRating}/5 · Energy ${rev.energyEnd}`}
                          </p>
                        </div>
                        <span className="text-xs font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300 shrink-0">
                          {rev.completionScore}%
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {performanceSnapshots.length > 0 && (
                  <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                    <h4 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Captured Period Snapshots ({performanceSnapshots.length})
                    </h4>
                    <div className="space-y-1.5 max-h-40 overflow-y-auto">
                      {performanceSnapshots.slice(0, 8).map((snap) => (
                        <div
                          key={snap.id}
                          className="text-[11px] text-slate-600 dark:text-slate-400 border-b border-slate-100 dark:border-slate-800/60 pb-1.5"
                        >
                          <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                            {snap.periodType} · {snap.periodKey}
                          </span>{' '}
                          — {snap.summaryNote}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 3. ADAPTIVE AI INSIGHTS */}
      {subTab === 'adaptive' && (
        <div className="space-y-5">
          {/* Top Overview Row */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Confidence Stage · {stageProgressInfo.n} completed/partial session(s)
                </p>
                <h2 className="font-display text-lg font-bold capitalize text-slate-900 dark:text-slate-100">
                  {stageProgressInfo.stage} Stage
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-300">
                  Multipliers are strictly bounded between <span className="font-mono">0.75x</span> and{' '}
                  <span className="font-mono">1.35x</span>, and apply only to newly proposed AI tasks when confidence reaches Learning (5+ sessions).
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={recomputing}
                  onClick={async () => {
                    setRecomputing(true);
                    setAdaptiveMessage(null);
                    try {
                      await onRecomputeProfile();
                      setAdaptiveMessage('Recomputed adaptive profile from execution history.');
                    } finally {
                      setRecomputing(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${recomputing ? 'animate-spin' : ''}`} />
                  <span>{recomputing ? 'Recomputing...' : 'Recompute Profile'}</span>
                </button>

                {!confirmReset ? (
                  <button
                    type="button"
                    onClick={() => setConfirmReset(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset Weights</span>
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={async () => {
                        await onResetPerformanceProfile();
                        setConfirmReset(false);
                        setAdaptiveMessage(
                          'Adaptive weights reset to neutral 1.00x. Raw execution history preserved.'
                        );
                      }}
                      className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-medium hover:bg-red-700 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Confirm Reset (Keeps Logs)
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmReset(false)}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            </div>

            {adaptiveMessage && (
              <p className="text-xs text-emerald-700 dark:text-emerald-400">{adaptiveMessage}</p>
            )}

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
              <div>
                <span className="text-slate-500 dark:text-slate-400">Overall Multiplier</span>
                <p className="font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                  {(performanceProfile?.overallDurationMultiplier ?? 1).toFixed(2)}x
                </p>
              </div>
              <div>
                <span className="text-slate-500 dark:text-slate-400">Preferred Session</span>
                <p className="font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                  {performanceProfile?.preferredSessionMinutes ?? 45}m
                </p>
              </div>
              <div>
                <span className="text-slate-500 dark:text-slate-400">Outliers Excluded</span>
                <p className="font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                  {performanceProfile?.outlierExcludedCount ?? 0}
                </p>
              </div>
              <div>
                <span className="text-slate-500 dark:text-slate-400">Next Stage Target</span>
                <p className="font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                  {Math.min(stageProgressInfo.n, stageProgressInfo.nextThreshold)}/
                  {stageProgressInfo.nextThreshold} ({stageProgressInfo.nextLabel})
                </p>
              </div>
            </div>

            {/* Preferred Focus Window Selector */}
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-medium text-slate-800 dark:text-slate-200">
                  Preferred Focus Window
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Current best window: {performanceProfile?.bestTimeWindow ?? 'Auto-detecting from session starts'}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                {(['morning', 'afternoon', 'evening'] as const).map((win) => (
                  <button
                    key={win}
                    type="button"
                    onClick={() =>
                      void onSubmitFeedback({
                        feedbackType: 'window_preference',
                        preferredWindow: win,
                        reason: `Preferred focus window manually set to ${win}`,
                      })
                    }
                    className={`px-3 py-1.5 rounded-lg border text-xs font-medium capitalize cursor-pointer ${
                      performanceProfile?.bestTimeWindow === win
                        ? 'bg-slate-900 dark:bg-blue-600 text-white border-slate-900 dark:border-blue-600'
                        : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    {win}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Per-Category Calibration Table */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Per-Category Duration Calibration
              </h3>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Example impact on 60m new AI task shown per row
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/60">
                    <th className="py-2.5 px-4 font-medium">Category</th>
                    <th className="py-2.5 px-4 font-medium text-right">Samples</th>
                    <th className="py-2.5 px-4 font-medium text-right">Completion</th>
                    <th className="py-2.5 px-4 font-medium text-right">Avg Planned / Actual</th>
                    <th className="py-2.5 px-4 font-medium text-right">Multiplier (60m →)</th>
                    <th className="py-2.5 px-4 font-medium">Manual Override</th>
                    <th className="py-2.5 px-4 font-medium text-right">Adaptive</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {ALL_CATEGORIES.map((cat) => {
                    const metric = performanceProfile?.categoryMetrics?.[cat];
                    const mult = metric?.boundedDurationMultiplier ?? 1;
                    const disabled = metric?.disabled ?? false;
                    const sample60 = applyAdaptiveDurationMultiplier({
                      estimatedMinutes: 60,
                      category: cat,
                      profile: performanceProfile,
                    });

                    return (
                      <tr key={cat} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30">
                        <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          {CATEGORY_LABELS[cat]}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                          {metric?.sampleCount ?? 0}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {metric && metric.sampleCount > 0
                            ? `${Math.round(metric.completionRate * 100)}%`
                            : '—'}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {metric && metric.avgPlannedMinutes > 0
                            ? `${metric.avgPlannedMinutes}m / ${metric.avgActualMinutes || '—'}m`
                            : '—'}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          {mult.toFixed(2)}x ({sample60.adjustedMinutes}m)
                        </td>
                        <td className="py-2.5 px-4">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              step="0.05"
                              min="0.75"
                              max="1.35"
                              value={
                                overrideDrafts[cat] ??
                                String(metric?.userOverrideMultiplier ?? mult.toFixed(2))
                              }
                              onChange={(e) =>
                                setOverrideDrafts((prev) => ({ ...prev, [cat]: e.target.value }))
                              }
                              aria-label={`${CATEGORY_LABELS[cat]} multiplier override`}
                              className="w-20 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-xs font-mono tabular-nums"
                            />
                            <button
                              type="button"
                              disabled={savingCategory === cat}
                              onClick={() => void handleApplyCategoryOverride(cat)}
                              className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 text-[11px] font-medium hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              Apply
                            </button>
                          </div>
                        </td>
                        <td className="py-2.5 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => void onToggleAdaptiveCategory(cat, disabled)}
                            className={`px-2.5 py-1 rounded-md border text-[11px] font-medium cursor-pointer ${
                              disabled
                                ? 'border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400'
                                : 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            {disabled ? 'Paused' : 'Active'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Transparent Explanations & Feedback History */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2.5">
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Why These Weights Are Active
              </h3>
              <ul className="space-y-1.5 text-xs text-slate-600 dark:text-slate-300 list-disc pl-4">
                {(performanceProfile?.explanations ?? [
                  'No adaptive profile saved yet. Complete tasks in Today View to generate evidence-based insights.',
                ]).map((exp, i) => (
                  <li key={i}>{exp}</li>
                ))}
              </ul>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2.5">
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Manual Overrides &amp; Feedback Log ({schedulingFeedback.length})
              </h3>
              {schedulingFeedback.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  No manual overrides or resets recorded.
                </p>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-48 overflow-y-auto text-xs">
                  {schedulingFeedback.slice(0, 15).map((fb) => (
                    <div key={fb.id} className="py-2 flex items-start justify-between gap-2">
                      <span className="text-slate-700 dark:text-slate-300">{fb.reason}</span>
                      <span className="font-mono text-[11px] text-slate-400 shrink-0">
                        {fb.createdAtIso.slice(0, 10)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 4. PROGRESS ANALYTICS (PHASE 7) */}
      {subTab === 'analytics' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              All 6 metrics are calculated strictly from recorded tasks, sleep/class capacity windows, execution logs, and daily reviews. Missing samples show &ldquo;Insufficient data&rdquo;.
            </p>
            <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              {(['7d', '30d', 'all'] as const).map((win) => (
                <button
                  key={win}
                  type="button"
                  onClick={() => setAnalyticsWindow(win)}
                  className={`px-3 py-1 rounded-md text-xs font-medium uppercase cursor-pointer ${
                    analyticsWindow === win
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {win === 'all' ? 'All Time' : win}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {/* 1. Capacity Accuracy */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                1. Capacity Accuracy
              </p>
              <p className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100">
                {analyticsMetrics.capacityAccuracyPct !== null
                  ? `${analyticsMetrics.capacityAccuracyPct}%`
                  : 'Insufficient data'}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Planned {formatMinutes(analyticsMetrics.plannedOnCapDays)} vs{' '}
                {formatMinutes(analyticsMetrics.netCapTotal)} net capacity across{' '}
                {analyticsMetrics.activeScheduledDays} active day(s).
              </p>
            </div>

            {/* 2. Allocation Efficiency */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                2. Allocation Efficiency
              </p>
              <p className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100">
                {analyticsMetrics.allocationEfficiencyPct !== null
                  ? `${analyticsMetrics.allocationEfficiencyPct}%`
                  : 'Insufficient data'}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Completed {formatMinutes(analyticsMetrics.totalCompletedMins)} out of{' '}
                {formatMinutes(analyticsMetrics.totalPlannedMins)} scheduled across{' '}
                {analyticsMetrics.scheduledCount} task(s).
              </p>
            </div>

            {/* 3. Deadline Reliability */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                3. Deadline Reliability
              </p>
              <p className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100">
                {analyticsMetrics.deadlineReliabilityPct !== null
                  ? `${analyticsMetrics.deadlineReliabilityPct}%`
                  : 'Insufficient data'}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {analyticsMetrics.dueDatedCount > 0
                  ? `${analyticsMetrics.onTimeCount} of ${analyticsMetrics.dueDatedCount} due-dated tasks finished on or before deadline.`
                  : 'No tasks with explicit due dates in this period.'}
              </p>
            </div>

            {/* 4. Duration Accuracy */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                4. Duration Accuracy (Actual / Planned)
              </p>
              <p className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100">
                {analyticsMetrics.avgDurationRatio !== null
                  ? `${analyticsMetrics.avgDurationRatio.toFixed(2)}x`
                  : 'Insufficient data'}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Based on {analyticsMetrics.validDurationSampleCount} timed execution log(s) excluding extreme outliers (&lt;0.25x or &gt;2.5x).
              </p>
            </div>

            {/* 5. Schedule Stability */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                5. Schedule Stability
              </p>
              <p className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100">
                {analyticsMetrics.scheduleStabilityPct !== null
                  ? `${analyticsMetrics.scheduleStabilityPct}%`
                  : 'Insufficient data'}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {analyticsMetrics.scheduledCount >= 2
                  ? `${analyticsMetrics.completedWithoutSlip} of ${analyticsMetrics.scheduledCount} scheduled tasks completed without missed or rescheduled logs.`
                  : 'Need at least 2 scheduled tasks to compute stability.'}
              </p>
            </div>

            {/* 6. Execution Sustainability */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                6. Execution Sustainability
              </p>
              <p className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100">
                {analyticsMetrics.avgReviewScore !== null
                  ? `${analyticsMetrics.avgReviewScore}%`
                  : 'Insufficient data'}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {analyticsMetrics.reviewCount > 0
                  ? `Average completion across ${analyticsMetrics.reviewCount} daily review(s); ${analyticsMetrics.highOrBalancedEnergyReviews} ended with balanced/high energy.`
                  : 'Save daily reviews in the Reviews tab to measure multi-day sustainability.'}
              </p>
            </div>
          </div>

          {/* Category & Subcategory Breakdown (keeps Fabricode & Tara separate) */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Category &amp; Subcategory Execution Breakdown
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Completion rate, planned vs actual time, missed &amp; postponed counts per environment category and subcategory (Fabricode &amp; Tara tracked separately).
                </p>
              </div>
              <span className="font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400">
                {catSubAnalytics.byCategory.length} categories · {catSubAnalytics.bySubcategory.length} subcategories
              </span>
            </div>

            {catSubAnalytics.byCategory.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400 py-4">
                Insufficient data — schedule and complete tasks across categories or subcategories to populate breakdown metrics.
              </p>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                  {catSubAnalytics.byCategory.map((cat) => (
                    <div
                      key={cat.categoryId}
                      className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-3.5 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {cat.categoryName}
                        </span>
                        <span className="font-mono tabular-nums text-xs font-bold text-slate-800 dark:text-slate-200 shrink-0">
                          {cat.completionRatePercent}% done
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300">
                        <div>
                          <span className="block text-slate-400">Tasks</span>
                          {cat.completedCount}/{cat.scheduledCount}
                        </div>
                        <div>
                          <span className="block text-slate-400">Planned/Act</span>
                          {cat.plannedMinutes}m / {cat.actualMinutes}m
                        </div>
                        <div>
                          <span className="block text-slate-400">Miss / Post</span>
                          {cat.missedCount} / {cat.postponedCount}
                        </div>
                      </div>
                      {cat.durationAccuracyPercent !== null && (
                        <p className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          Duration accuracy: {cat.durationAccuracyPercent}%
                        </p>
                      )}
                    </div>
                  ))}
                </div>

                <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/60">
                        <th className="py-2 px-3 font-medium">Subcategory</th>
                        <th className="py-2 px-3 font-medium">Environment</th>
                        <th className="py-2 px-3 font-medium">Recurrence</th>
                        <th className="py-2 px-3 font-medium text-right">Done / Sched</th>
                        <th className="py-2 px-3 font-medium text-right">Rate</th>
                        <th className="py-2 px-3 font-medium text-right">Planned / Actual</th>
                        <th className="py-2 px-3 font-medium text-right">Missed / Postponed</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {catSubAnalytics.bySubcategory.map((sub) => (
                        <tr
                          key={sub.subcategoryId}
                          className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors"
                        >
                          <td className="py-2 px-3 font-medium text-slate-900 dark:text-slate-100">
                            {sub.subcategoryName}
                          </td>
                          <td className="py-2 px-3 text-slate-600 dark:text-slate-300">
                            {sub.categoryName}
                          </td>
                          <td className="py-2 px-3 text-slate-500 dark:text-slate-400">
                            {RECURRENCE_TYPE_LABELS[sub.recurrenceType]}
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                            {sub.completedCount}/{sub.scheduledCount}
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                            {sub.completionRatePercent}%
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                            {sub.plannedMinutes}m / {sub.actualMinutes}m
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                            {sub.missedCount} / {sub.postponedCount}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
