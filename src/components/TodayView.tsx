import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  Bell,
  BellOff,
  Calendar,
  CalendarArrowUp,
  ChevronDown,
  CheckCircle2,
  ChevronUp,
  Clock,
  Combine,
  FileEdit,
  LayoutGrid,
  List,
  MapPin,
  MessageCircle,
  Moon,
  Play,
  Plus,
  RotateCcw,
  Siren,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import {
  computeEffectiveClassSessions,
  DEFAULT_USER_TIMEZONE,
  detectTasksAffectedByClassSessions,
  getCurrentHHMMInTimeZone,
} from '../../shared/classRoutine';
import { inferEnvironmentIdForTask } from '../../shared/environments';
import {
  addDaysToIsoDate,
  expandSleepWindowsForDates,
  hhmmToMinutes,
} from '../../shared/sleepSchedule';
import { getTranslatedCategoryLabel, getTranslatedTimeBlockLabel, useI18n } from '../i18n';
import {
  AIDistributedTaskDraft,
  CalendarBusyBlockInput,
  CalendarConflict,
  ClassRoutine,
  ClassScheduleException,
  DailyTask,
  EnergyLevel,
  EnvironmentCategory,
  FIELD_LIMITS,
  MonthlyTarget,
  PlaceAlarm,
  SituationLog,
  SleepOverride,
  SleepScheduleDay,
  TargetCategory,
  TimeBlock,
} from '../types';
import { useWallClock } from '../hooks/useWallClock';
import { applyDistribution, previewDistribution } from '../services/distributionApi';
import {
  formatTime12h,
  getTaskLiveTimingStatus,
  getTaskScheduledTime,
  markOverdueTasks,
} from '../utils/alarmUtils';
import {
  formatDayShort,
  formatMinutes,
  getDaysRemainingInMonth,
} from '../utils/dateUtils';
import { buildDayTimeline, findNowAndNext, tasksAsDayWork } from '../utils/dayTimeline';
import { formatClockRange, formatDurationCompact } from '../utils/distributionViewHelpers';
import { AITaskBatchingPanel } from './AITaskBatchingPanel';
import { DailyJournal } from './DailyJournal';
import { DayTimeline, DayTotals, DayWorkRow, describeDayEntry } from './DayTimeline';
import { MinimalTaskCard, resolveDailyTaskCategoryLine } from './MinimalTaskCard';
import { PriorityMatrix } from './PriorityMatrix';
import { ProductivityScoreWidget } from './ProductivityScoreWidget';
import { TodayCompletionRateChart } from './TodayCompletionRateChart';

interface TodayViewProps {
  todayDate: string;
  monthKey: string;
  targets: MonthlyTarget[];
  tasks: DailyTask[];
  situationLogs: SituationLog[];
  defaultMinutes: number;
  loading: boolean;
  onToggleTask: (task: DailyTask) => Promise<void>;
  onUpdateTaskAlarm: (taskId: string, scheduledTime: string, alarmEnabled: boolean) => Promise<void>;
  onKnockWhatsApp: (task: DailyTask) => Promise<void>;
  onRescheduleTask: (task: DailyTask, newDayDate: string, newTimeBlock?: TimeBlock) => Promise<void>;
  onReorderTasks?: (orderedTasks: DailyTask[]) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onCreateTask: (input: {
    targetId: string;
    monthKey: string;
    dayDate: string;
    title: string;
    category: TargetCategory;
    plannedUnits: number;
    unitLabel: string;
    estimatedMinutes: number;
    timeBlock: TimeBlock;
    scheduledTime?: string;
  }) => Promise<void>;
  onSaveAIDistribution?: (params: {
    dayDate: string;
    monthKey: string;
    energyLevel: EnergyLevel;
    availableMinutes: number;
    situationNote: string;
    strategySummary: string;
    weeklyPacingNote: string;
    draftTasks: AIDistributedTaskDraft[];
    replacePendingForDays: string[];
  }) => Promise<void>;
  onSeedStarters: () => Promise<void>;
  onSaveJournal: (params: {
    dayDate: string;
    journalNote: string;
    energyLevel: EnergyLevel;
    availableMinutes?: number;
    tags?: string[];
    existingLogId?: string;
  }) => Promise<void>;
  onDeleteLog: (logId: string) => Promise<void>;
  onOpenWeeklyReflection: () => void;
  onGoToMonthly: () => void;
  onGoToAlarms: () => void;
  onOpenDistributionPlanner?: () => void;
  onAddEmergency?: () => void;
  calendarConnected?: boolean;
  calendarConnecting?: boolean;
  todayBusyMinutes?: number;
  externalBusyBlocks?: CalendarBusyBlockInput[];
  conflicts?: CalendarConflict[];
  onConnectCalendar?: () => Promise<void>;
  onGoToCalendar?: () => void;
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  onGoToClasses?: () => void;
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  environmentCategories?: EnvironmentCategory[];
  onGoToSleep?: () => void;
  onStartTaskSession?: (task: DailyTask) => Promise<void>;
  onOpenRescheduleModal?: (task: DailyTask) => void;
  onOpenCustomWorkload?: (date?: string) => void;
  onOpenTaskDetail?: (task: DailyTask) => void;
  onSendToBacklog?: (task: DailyTask) => Promise<void>;
  onMoveToNextDay?: (task: DailyTask) => Promise<void>;
  onOpenSwapPicker?: (task: DailyTask) => void;
  onScheduleBacklogTask?: (task: DailyTask, dayDate: string, scheduledTime: string) => Promise<void>;
  onMergeCompatible?: (primary: DailyTask, secondary: DailyTask) => Promise<void>;
  placeAlarms?: PlaceAlarm[];
  onOpenPlaceAlarmForTask?: (task: DailyTask, existingAlarm?: PlaceAlarm) => void;
  undoLabel?: string | null;
  onUndo?: () => Promise<void>;
  timeZone?: string;
  nowOverride?: Date;
}

function sortChronologically(list: DailyTask[]): DailyTask[] {
  return [...list].sort((a, b) => {
    if (a.isDone !== b.isDone) return a.isDone ? 1 : -1;
    const timeCmp = getTaskScheduledTime(a).localeCompare(getTaskScheduledTime(b));
    if (timeCmp !== 0) return timeCmp;
    const aPrio = typeof a.priorityOrder === 'number' ? a.priorityOrder : Number.MAX_SAFE_INTEGER;
    const bPrio = typeof b.priorityOrder === 'number' ? b.priorityOrder : Number.MAX_SAFE_INTEGER;
    if (aPrio !== bPrio) return aPrio - bPrio;
    return a.title.localeCompare(b.title);
  });
}

function formatTodayHeaderDate(todayDate: string, language: 'bn' | 'en'): string {
  const [y, m, d] = todayDate.split('-').map(Number);
  if (!y || !m || !d) return formatDayShort(todayDate).label;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString(language === 'bn' ? 'bn-BD' : 'en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function TodayView({
  todayDate,
  monthKey,
  targets,
  tasks,
  situationLogs,
  defaultMinutes,
  loading,
  onToggleTask,
  onUpdateTaskAlarm,
  onKnockWhatsApp,
  onRescheduleTask,
  onReorderTasks,
  onDeleteTask,
  onCreateTask,
  onSaveAIDistribution: _onSaveAIDistribution,
  onSeedStarters,
  onSaveJournal,
  onDeleteLog,
  onOpenWeeklyReflection,
  onGoToMonthly,
  onGoToAlarms,
  onOpenDistributionPlanner,
  onAddEmergency,
  calendarConnected = false,
  calendarConnecting = false,
  todayBusyMinutes = 0,
  externalBusyBlocks = [],
  conflicts = [],
  onConnectCalendar,
  onGoToCalendar,
  classRoutines = [],
  classExceptions = [],
  onGoToClasses,
  sleepSchedules = [],
  sleepOverrides = [],
  environmentCategories = [],
  onGoToSleep,
  onStartTaskSession,
  onOpenRescheduleModal,
  onOpenCustomWorkload,
  onOpenTaskDetail,
  onSendToBacklog,
  onMoveToNextDay,
  onOpenSwapPicker,
  onScheduleBacklogTask,
  onMergeCompatible,
  placeAlarms = [],
  onOpenPlaceAlarmForTask,
  undoLabel,
  onUndo,
  timeZone = DEFAULT_USER_TIMEZONE,
  nowOverride,
}: TodayViewProps) {
  const { language, t } = useI18n();
  const wallNow = useWallClock(15000);
  const now = nowOverride ?? wallNow;
  const dhakaNowHHMM = useMemo(
    () => getCurrentHHMMInTimeZone(timeZone, now),
    [timeZone, now]
  );

  // Quiet UI expansion states (all secondary surfaces collapsed by default)
  const [expandedTaskIds, setExpandedTaskIds] = useState<Record<string, boolean>>({});
  const [showWholeDay, setShowWholeDay] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const [showAttentionDrawer, setShowAttentionDrawer] = useState(false);
  const [showBacklogQueue, setShowBacklogQueue] = useState(false);
  const [showWorkspaceTools, setShowWorkspaceTools] = useState(false);
  const [queueViewMode, setQueueViewMode] = useState<'list' | 'matrix'>('list');

  // AI situation check-in inside workspace tools
  const [energy, setEnergy] = useState<EnergyLevel>('balanced');
  const [situationNote, setSituationNote] = useState('');
  const [distributing, setDistributing] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [showSituationForm, setShowSituationForm] = useState(false);
  const [reordering, setReordering] = useState(false);

  // Quick manual task state
  const [showAddTask, setShowAddTask] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newTargetId, setNewTargetId] = useState('');
  const [newUnits, setNewUnits] = useState('1');
  const [newMinutes, setNewMinutes] = useState('30');
  const [newBlock, setNewBlock] = useState<TimeBlock>('morning');
  const [newTime, setNewTime] = useState('08:30');
  const [creatingTask, setCreatingTask] = useState(false);

  const toggleExpandedTask = (taskId: string) => {
    setExpandedTaskIds((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  };

  const latestPlanLog = useMemo(
    () => situationLogs.find((l) => l.entryType !== 'journal') ?? null,
    [situationLogs]
  );

  const monthTargets = useMemo(
    () => targets.filter((t) => t.monthKey === monthKey),
    [targets, monthKey]
  );

  const activeTargets = useMemo(
    () => monthTargets.filter((t) => !t.paused && t.completedUnits < t.totalUnits),
    [monthTargets]
  );

  // Source of truth: tasks scheduled strictly for todayDate (never unscheduled or cancelled)
  const allTodayTasks = useMemo(
    () =>
      markOverdueTasks(
        sortChronologically(
          tasks.filter(
            (t) =>
              t.dayDate === todayDate &&
              t.status !== 'unscheduled' &&
              t.status !== 'cancelled'
          )
        ),
        now,
        timeZone
      ),
    [tasks, todayDate, now, timeZone]
  );

  const pendingTodayTasks = useMemo(
    () => allTodayTasks.filter((t) => !t.isDone),
    [allTodayTasks]
  );

  const completedTodayTasks = useMemo(
    () => allTodayTasks.filter((t) => t.isDone),
    [allTodayTasks]
  );

  const nowMin = hhmmToMinutes(dhakaNowHHMM);
  const dayTimeline = useMemo(
    () =>
      buildDayTimeline({
        dayDate: todayDate,
        routine: {
          classRoutines,
          classExceptions,
          sleepSchedules,
          sleepOverrides,
          externalBusyBlocks,
        },
        work: tasksAsDayWork(allTodayTasks, todayDate),
        passedMin: nowMin,
      }),
    [
      allTodayTasks,
      classExceptions,
      classRoutines,
      externalBusyBlocks,
      nowMin,
      sleepOverrides,
      sleepSchedules,
      todayDate,
    ]
  );
  const { now: nowEntry, next: nextEntry } = findNowAndNext(dayTimeline, nowMin);

  const liveTimingByTaskId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getTaskLiveTimingStatus>>();
    for (const task of pendingTodayTasks) {
      map.set(task.id, getTaskLiveTimingStatus(task, now, timeZone));
    }
    return map;
  }, [pendingTodayTasks, now, timeZone]);

  const runningTodayTasks = useMemo(
    () =>
      pendingTodayTasks.filter(
        (t) => liveTimingByTaskId.get(t.id)?.status === 'running'
      ),
    [pendingTodayTasks, liveTimingByTaskId]
  );

  const upcomingTodayTasks = useMemo(
    () =>
      pendingTodayTasks.filter(
        (t) => liveTimingByTaskId.get(t.id)?.status === 'upcoming'
      ),
    [pendingTodayTasks, liveTimingByTaskId]
  );

  const overdueTodayTasks = useMemo(
    () =>
      pendingTodayTasks.filter(
        (t) => liveTimingByTaskId.get(t.id)?.status === 'overdue' || t.isOverdue
      ),
    [pendingTodayTasks, liveTimingByTaskId]
  );

  const nextUpcomingTask = upcomingTodayTasks[0] ?? null;
  const laterUpcomingTasks = useMemo(
    () => upcomingTodayTasks.slice(1),
    [upcomingTodayTasks]
  );
  const featuredOverdueTask =
    runningTodayTasks.length === 0 && !nextUpcomingTask
      ? overdueTodayTasks[0] ?? null
      : null;
  const displayedOverdueTodayTasks = useMemo(
    () =>
      featuredOverdueTask
        ? overdueTodayTasks.filter((t) => t.id !== featuredOverdueTask.id)
        : overdueTodayTasks,
    [overdueTodayTasks, featuredOverdueTask]
  );

  const backlogTasks = useMemo(
    () => tasks.filter((t) => t.status === 'unscheduled' && !t.isDone),
    [tasks]
  );

  const taskLookupMap = useMemo(
    () => new Map(tasks.map((t) => [t.id, t])),
    [tasks]
  );

  const targetLookupMap = useMemo(
    () => new Map(targets.map((t) => [t.id, t])),
    [targets]
  );

  const dependentsByTaskId = useMemo(() => {
    const map = new Map<string, DailyTask[]>();
    for (const t of tasks) {
      if (t.status === 'cancelled' || !t.dependsOnTaskIds?.length) continue;
      for (const prereqId of t.dependsOnTaskIds) {
        const list = map.get(prereqId) ?? [];
        list.push(t);
        map.set(prereqId, list);
      }
    }
    return map;
  }, [tasks]);

  const todaySleepSummary = useMemo(() => {
    if (!sleepSchedules.length && !sleepOverrides.length) return null;
    const map = expandSleepWindowsForDates({
      dates: [todayDate],
      schedules: sleepSchedules,
      overrides: sleepOverrides,
    });
    return map.get(todayDate) ?? null;
  }, [todayDate, sleepSchedules, sleepOverrides]);

  const priorOverdueTasks = useMemo(
    () =>
      tasks.filter(
        (t) =>
          t.dayDate < todayDate &&
          !t.isDone &&
          t.status !== 'unscheduled' &&
          t.status !== 'cancelled'
      ),
    [tasks, todayDate]
  );

  const matrixTasks = useMemo(() => {
    const seen = new Set(allTodayTasks.map((t) => t.id));
    return [...allTodayTasks, ...priorOverdueTasks.filter((t) => !seen.has(t.id))];
  }, [allTodayTasks, priorOverdueTasks]);

  const metrics = useMemo(() => {
    const doneCount = completedTodayTasks.length;
    const totalCount = allTodayTasks.length;
    const pendingCount = pendingTodayTasks.length;
    const progressPercent = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
    const daysLeft = getDaysRemainingInMonth(todayDate, monthKey);
    return {
      doneCount,
      totalCount,
      pendingCount,
      progressPercent,
      daysLeft,
    };
  }, [allTodayTasks.length, completedTodayTasks.length, pendingTodayTasks.length, todayDate, monthKey]);

  const todayClassSessions = useMemo(
    () =>
      computeEffectiveClassSessions({
        routines: classRoutines,
        exceptions: classExceptions,
        dates: [todayDate],
      }),
    [classRoutines, classExceptions, todayDate]
  );

  const todayClassOverlaps = useMemo(
    () => detectTasksAffectedByClassSessions(allTodayTasks, todayClassSessions),
    [allTodayTasks, todayClassSessions]
  );

  const todayCalendarConflicts = useMemo(
    () => conflicts.filter((c) => c.dayDate === todayDate),
    [conflicts, todayDate]
  );

  const unresolvedAttentionCount =
    priorOverdueTasks.length + todayClassOverlaps.length + todayCalendarConflicts.length;

  const tomorrowDate = useMemo(() => addDaysToIsoDate(todayDate, 1), [todayDate]);

  const handleDistributeToday = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (activeTargets.length === 0) {
      setAiError('Add at least one active monthly target first.');
      return;
    }

    setDistributing(true);
    setAiError(null);
    try {
      const preview = await previewDistribution({
        horizon: 'today',
        mode: 'rebalance',
        distributionMode: 'ai',
        todayDate,
        monthKey,
        timeZone,
        energyLevel: energy,
        situationNote: situationNote.trim(),
        loadFromFirestore: true,
        unlimitedHorizon: false,
        forceRefresh: true,
      });

      if (preview.result.tasks.length === 0) {
        setAiError(
          preview.result.pendingItems?.[0]?.reason ||
            preview.result.conflicts?.[0]?.explanation ||
            'No tasks could be scheduled into today’s available focus window.'
        );
        return;
      }

      await applyDistribution({
        jobId: preview.jobId,
        revisionId: preview.revisionId,
        triggerReason: 'Today focus adjustment (ai)',
        rollbackOnFailure: true,
      });

      setShowSituationForm(false);
    } catch (err: unknown) {
      setAiError(
        err instanceof Error && err.message ? err.message : 'Unable to distribute workload.'
      );
    } finally {
      setDistributing(false);
    }
  };

  const handleCreateManualTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    const selectedTarget = monthTargets.find((t) => t.id === newTargetId) || monthTargets[0];

    setCreatingTask(true);
    try {
      await onCreateTask({
        targetId: selectedTarget ? selectedTarget.id : 'general',
        monthKey,
        dayDate: todayDate,
        title: newTitle.trim(),
        category: selectedTarget ? selectedTarget.category : 'personal',
        plannedUnits: Math.max(0, Number(newUnits) || 0),
        unitLabel: selectedTarget ? selectedTarget.unitLabel : 'step',
        estimatedMinutes: Math.max(5, Number(newMinutes) || 30),
        timeBlock: newBlock,
        scheduledTime: newTime,
      });
      setNewTitle('');
      setShowAddTask(false);
    } finally {
      setCreatingTask(false);
    }
  };

  const commitPriorityReorder = async (nextOrderedPending: DailyTask[]) => {
    if (!onReorderTasks || nextOrderedPending.length === 0) return;
    setReordering(true);
    try {
      await onReorderTasks(nextOrderedPending);
    } finally {
      setReordering(false);
    }
  };

  const handleMovePendingTask = async (taskId: string, direction: -1 | 1) => {
    const currentIdx = pendingTodayTasks.findIndex((t) => t.id === taskId);
    if (currentIdx === -1) return;
    const nextIdx = currentIdx + direction;
    if (nextIdx < 0 || nextIdx >= pendingTodayTasks.length) return;
    const copy = [...pendingTodayTasks];
    const [moved] = copy.splice(currentIdx, 1);
    copy.splice(nextIdx, 0, moved);
    await commitPriorityReorder(copy);
  };

  if (loading) {
    return (
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="h-20 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
        <div className="h-44 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
        <div className="h-28 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
      </div>
    );
  }

  const renderTaskExpandedDetails = (task: (typeof allTodayTasks)[number]) => {
    const pendingIndex = !task.isDone
      ? pendingTodayTasks.findIndex((p) => p.id === task.id)
      : -1;
    const canReorder = !task.isDone && Boolean(onReorderTasks) && pendingTodayTasks.length > 1;
    const linkedPlaceAlarms = placeAlarms.filter((a) => a.linkedTaskId === task.id);
    const primaryPlaceAlarm =
      linkedPlaceAlarms.find((a) => a.active) ?? linkedPlaceAlarms[0];
    const prereqTasks = (task.dependsOnTaskIds ?? [])
      .map((id) => taskLookupMap.get(id))
      .filter((p): p is DailyTask => Boolean(p && p.status !== 'cancelled'));
    const unmetPrereqs = prereqTasks.filter((p) => !p.isDone);
    const taskTime = getTaskScheduledTime(task);
    const outOfOrderPrereqs = !task.isDone
      ? unmetPrereqs.filter(
          (p) =>
            p.status === 'unscheduled' ||
            p.dayDate > task.dayDate ||
            (p.dayDate === task.dayDate && getTaskScheduledTime(p) > taskTime)
        )
      : [];
    const unlockedDependents = (dependentsByTaskId.get(task.id) ?? []).filter(
      (d) => !d.isDone
    );
    const parentTarget = targetLookupMap.get(task.targetId);
    const pendingPracticeGate = Boolean(
      parentTarget?.requiresPractice && !parentTarget.practiceCompleted
    );
    const pendingAssignmentGate = Boolean(
      parentTarget?.hasAssignment && !parentTarget.assignmentCompleted
    );
    const descriptionLines = [
      task.description?.trim() || '',
      task.aiRationale?.trim() || '',
      task.notes?.trim() || '',
    ].filter((line, idx, arr) => Boolean(line) && arr.indexOf(line) === idx);

    const mergeCompatibleMatch =
      !task.isDone && onMergeCompatible
        ? (() => {
            const taskEnv = inferEnvironmentIdForTask(task);
            return (
              pendingTodayTasks.find(
                (other) =>
                  other.id !== task.id &&
                  (other.category === task.category ||
                    inferEnvironmentIdForTask(other) === taskEnv)
              ) ?? null
            );
          })()
        : null;

    return (
      <div className="space-y-3">
        {descriptionLines.length > 0 && (
          <div className="space-y-1">
            {descriptionLines.map((line, idx) => (
              <p
                key={idx}
                className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed break-words [word-break:normal]"
              >
                {line}
              </p>
            ))}
          </div>
        )}

        {task.scheduleExplanation?.summary && (
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed break-words [word-break:normal]">
            {task.scheduleExplanation.summary}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
          {parentTarget?.title && (
            <span>{t('today.goalPrefix', { title: parentTarget.title })}</span>
          )}
          {task.priority && (
            <>
              {parentTarget?.title && <span aria-hidden="true">·</span>}
              <span className="capitalize">
                {t(
                  task.priority === 'critical'
                    ? 'week.priorityCritical'
                    : task.priority === 'high'
                    ? 'week.priorityHigh'
                    : task.priority === 'medium'
                    ? 'week.priorityMedium'
                    : 'week.priorityLow'
                )}
              </span>
            </>
          )}
          {task.plannedUnits > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {task.completedUnits > 0 && !task.isDone
                  ? `${task.completedUnits}/${task.plannedUnits}`
                  : task.plannedUnits}{' '}
                {task.unitLabel}
              </span>
            </>
          )}
          {task.modules && task.modules.length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {t('today.modulesCount', {
                  done: task.modules.filter((m) => m.status === 'done').length,
                  total: task.modules.length,
                })}
              </span>
            </>
          )}
          {task.dueDate && task.dueDate !== task.dayDate && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{t('month.duePrefix', { date: task.dueDate })}</span>
            </>
          )}
        </div>

        {(pendingPracticeGate || pendingAssignmentGate) && !task.isDone && (
          <p className="text-xs text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>
              {[
                pendingPracticeGate ? t('today.practiceGatePending') : null,
                pendingAssignmentGate ? t('today.assignmentGatePending') : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </p>
        )}

        {(prereqTasks.length > 0 || unlockedDependents.length > 0) && (
          <div className="space-y-1 text-xs text-slate-500 dark:text-slate-400">
            {prereqTasks.length > 0 && (
              <p>
                <span>{unmetPrereqs.length > 0 ? t('today.afterPrereq') : t('today.prereqsDone')}</span>
                {prereqTasks.map((p, idx) => (
                  <React.Fragment key={p.id}>
                    {idx > 0 && ', '}
                    <button
                      type="button"
                      onClick={() => onOpenTaskDetail?.(p)}
                      className="underline decoration-dotted underline-offset-2 text-slate-700 dark:text-slate-200 cursor-pointer"
                    >
                      {p.title}
                    </button>
                  </React.Fragment>
                ))}
                {outOfOrderPrereqs.length > 0 && (
                  <span className="ml-1 text-amber-700 dark:text-amber-400">
                    {t('today.scheduledBefore', { title: outOfOrderPrereqs[0].title })}
                  </span>
                )}
              </p>
            )}
            {unlockedDependents.length > 0 && (
              <p>
                <span>{t('today.unlocksPrefix')}</span>
                {unlockedDependents.slice(0, 2).map((d, idx) => (
                  <React.Fragment key={d.id}>
                    {idx > 0 && ', '}
                    <button
                      type="button"
                      onClick={() => onOpenTaskDetail?.(d)}
                      className="underline decoration-dotted underline-offset-2 text-slate-700 dark:text-slate-200 cursor-pointer"
                    >
                      {d.title}
                    </button>
                  </React.Fragment>
                ))}
              </p>
            )}
          </div>
        )}

        {conflicts
          .filter((c) => c.taskId === task.id)
          .slice(0, 1)
          .map((c) => (
            <p key={c.eventId} className="text-xs text-amber-700 dark:text-amber-300">
              {t('today.overlapsCalEvent', {
                title: c.eventTitle,
                start: formatTime12h(c.eventStart),
                end: formatTime12h(c.eventEnd),
              })}
            </p>
          ))}

        {todayClassOverlaps
          .filter((o) => o.taskId === task.id)
          .slice(0, 1)
          .map((o) => (
            <p key={o.sessionKey} className="text-xs text-amber-700 dark:text-amber-300">
              {t('today.overlapsClassSession', {
                title: o.courseLabel,
                start: formatTime12h(o.blockedStartTime),
                end: formatTime12h(o.blockedEndTime),
              })}
            </p>
          ))}

        {/* Action controls tucked cleanly inside the expanded Details panel */}
        <div className="pt-1 flex flex-wrap items-center gap-2">
          {!task.isDone && onStartTaskSession && (
            <button
              type="button"
              onClick={() => void onStartTaskSession(task)}
              aria-label={`Start ${task.title}`}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-white transition-colors cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{t('today.startFocus')}</span>
            </button>
          )}
          {!task.isDone && onOpenTaskDetail && (
            <button
              type="button"
              onClick={() => onOpenTaskDetail(task)}
              aria-label={`Edit details for ${task.title}`}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <FileEdit className="w-3.5 h-3.5" />
              <span>{t('today.editDetails')}</span>
            </button>
          )}
          {!task.isDone && (
            <button
              type="button"
              onClick={() =>
                onOpenRescheduleModal
                  ? onOpenRescheduleModal(task)
                  : onRescheduleTask(task, tomorrowDate)
              }
              aria-label={`Reschedule ${task.title}`}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <CalendarArrowUp className="w-3.5 h-3.5" />
              <span>{t('today.reschedule')}</span>
            </button>
          )}
          {!task.isDone && (
            <button
              type="button"
              onClick={() =>
                onUpdateTaskAlarm(task.id, taskTime, task.alarmEnabled === false)
              }
              aria-label={
                task.alarmEnabled === false
                  ? `Enable alarm for ${task.title}`
                  : `Mute alarm for ${task.title}`
              }
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              {task.alarmEnabled === false ? (
                <>
                  <BellOff className="w-3.5 h-3.5" />
                  <span>{t('today.alarmMuted')}</span>
                </>
              ) : (
                <>
                  <Bell className="w-3.5 h-3.5" />
                  <span>{t('today.alarmActive')}</span>
                </>
              )}
            </button>
          )}
          {!task.isDone && onOpenPlaceAlarmForTask && (
            <button
              type="button"
              onClick={() => onOpenPlaceAlarmForTask(task, primaryPlaceAlarm)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <MapPin className="w-3.5 h-3.5" />
              <span>{primaryPlaceAlarm ? primaryPlaceAlarm.locationName : t('today.placeAlarm')}</span>
            </button>
          )}
          {!task.isDone && (
            <button
              type="button"
              onClick={() => void onKnockWhatsApp(task)}
              aria-label={`Send WhatsApp knock for ${task.title}`}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <MessageCircle className="w-3.5 h-3.5" />
              <span>{t('today.whatsapp')}</span>
            </button>
          )}
          {!task.isDone && onMoveToNextDay && (
            <button
              type="button"
              onClick={() => void onMoveToNextDay(task)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <ArrowRight className="w-3.5 h-3.5" />
              <span>{t('today.nextDay')}</span>
            </button>
          )}
          {!task.isDone && onOpenSwapPicker && (
            <button
              type="button"
              onClick={() => onOpenSwapPicker(task)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <ArrowLeftRight className="w-3.5 h-3.5" />
              <span>{t('today.swap')}</span>
            </button>
          )}
          {!task.isDone && mergeCompatibleMatch && onMergeCompatible && (
            <button
              type="button"
              onClick={() => void onMergeCompatible(task, mergeCompatibleMatch)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <Combine className="w-3.5 h-3.5" />
              <span className="truncate max-w-[160px]">{t('today.merge')}</span>
            </button>
          )}
          {!task.isDone && onSendToBacklog && (
            <button
              type="button"
              onClick={() => void onSendToBacklog(task)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <Archive className="w-3.5 h-3.5" />
              <span>{t('today.backlog')}</span>
            </button>
          )}
          {canReorder && (
            <>
              <button
                type="button"
                disabled={reordering || pendingIndex <= 0}
                onClick={() => void handleMovePendingTask(task.id, -1)}
                aria-label={`Move ${task.title} up in priority`}
                className="min-h-[38px] inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-40 cursor-pointer"
              >
                <ArrowUp className="w-3.5 h-3.5" />
                <span>{t('today.earlier')}</span>
              </button>
              <button
                type="button"
                disabled={reordering || pendingIndex >= pendingTodayTasks.length - 1}
                onClick={() => void handleMovePendingTask(task.id, 1)}
                aria-label={`Move ${task.title} down in priority`}
                className="min-h-[38px] inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-40 cursor-pointer"
              >
                <ArrowDown className="w-3.5 h-3.5" />
                <span>{t('today.later')}</span>
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void onDeleteTask(task.id)}
            aria-label={`Delete ${task.title}`}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>{t('app.delete')}</span>
          </button>
        </div>
      </div>
    );
  };

  const situationPanel = (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            {t('today.situationHeading')}
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t('today.situationSubtitle')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onOpenDistributionPlanner && (
            <button
              type="button"
              onClick={onOpenDistributionPlanner}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>{t('nav.distribution.label')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowSituationForm((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>{showSituationForm ? t('today.hideControls') : t('today.adjustToday')}</span>
          </button>
        </div>
      </div>

      {latestPlanLog && !showSituationForm && (
        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>{t('today.latestPlan', { date: latestPlanLog.dayDate })}</span>
            <span aria-hidden="true">·</span>
            <span className="capitalize">
              {t('today.energyMeta', {
                energy: t(
                  latestPlanLog.energyLevel === 'low'
                    ? 'energy.low'
                    : latestPlanLog.energyLevel === 'high'
                    ? 'energy.high'
                    : 'energy.balanced'
                ),
              })}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {t('today.budgetMeta', { budget: formatMinutes(latestPlanLog.availableMinutes) })}
            </span>
          </div>
          <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
            {latestPlanLog.strategySummary}
          </p>
        </div>
      )}

      {showSituationForm && (
        <form
          onSubmit={handleDistributeToday}
          className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-4"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('today.energyToday')}
              </label>
              <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                {(['low', 'balanced', 'high'] as EnergyLevel[]).map((lvl) => (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => setEnergy(lvl)}
                    className={`py-1.5 text-xs font-medium rounded-md capitalize transition-colors cursor-pointer ${
                      energy === lvl
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {t(`energy.${lvl}`)}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('today.availableFocusTime')}
              </label>
              <div
                data-testid="today-server-capacity"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs text-slate-700 dark:text-slate-300"
              >
                <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                  {t('today.openTimeMeta', {
                    time: formatDurationCompact(
                      dayTimeline.minutes.work + dayTimeline.minutes.free,
                      language
                    ),
                  })}
                </span>
                {onOpenCustomWorkload && (
                  <button
                    type="button"
                    onClick={() => onOpenCustomWorkload(todayDate)}
                    className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                  >
                    {t('today.customWorkload')}
                  </button>
                )}
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
              {t('today.currentSituationLabel')}
            </label>
            <input
              type="text"
              maxLength={FIELD_LIMITS.SITUATION_NOTE_MAX}
              value={situationNote}
              onChange={(e) => setSituationNote(e.target.value)}
              placeholder={t('today.currentSituationPlaceholder')}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          {aiError && (
            <p className="text-sm text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
              {aiError}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            {monthTargets.length === 0 ? (
              <button
                type="button"
                onClick={onSeedStarters}
                className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
              >
                {t('today.loadStartersFirst')}
              </button>
            ) : (
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {t('today.replacesPendingHint')}
              </span>
            )}

            <button
              type="submit"
              disabled={distributing || activeTargets.length === 0}
              className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {distributing ? t('today.distributingBtn') : t('today.distributeWithAiBtn')}
            </button>
          </div>
        </form>
      )}
    </div>
  );

  return (
    <div className="max-w-3xl mx-auto space-y-8 pb-6">
      {/* 1. Minimal Today's Overview */}
      <header className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h1 className="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              {formatTodayHeaderDate(todayDate, language)}
            </h1>
            <p className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
              {t('today.dhakaClockLine', { time: formatTime12h(dhakaNowHHMM) })}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {onAddEmergency && (
              <button
                type="button"
                onClick={onAddEmergency}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-slate-300 dark:hover:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/70 transition-colors whitespace-nowrap cursor-pointer"
              >
                <Siren className="w-3.5 h-3.5 text-red-600 dark:text-red-400" />
                <span>{t('emergency.button')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowAddTask((v) => !v)}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-slate-300 dark:hover:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/70 transition-colors whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t('today.quickTaskBtn')}</span>
            </button>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
            <span className="font-medium text-slate-800 dark:text-slate-200">
              {t('today.completedCounter', { completed: metrics.doneCount, total: metrics.totalCount })}
            </span>
            <span>{t('today.remainingCount', { count: metrics.pendingCount })}</span>
          </div>

          <div
            role="progressbar"
            aria-label={t('today.progressAria')}
            aria-valuemin={0}
            aria-valuemax={Math.max(1, metrics.totalCount)}
            aria-valuenow={metrics.doneCount}
            className="h-1.5 w-full rounded-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden"
          >
            <div
              className="h-full rounded-full bg-emerald-600/85 dark:bg-emerald-500/85 transition-all duration-300"
              style={{ width: `${metrics.progressPercent}%` }}
            />
          </div>
        </div>

        {undoLabel && onUndo && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/70 px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
            <span className="text-slate-700 dark:text-slate-200">{undoLabel}</span>
            <button
              type="button"
              onClick={() => void onUndo()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 font-medium cursor-pointer shrink-0"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{t('today.undo')}</span>
            </button>
          </div>
        )}

        {showAddTask && (
          <form
            onSubmit={handleCreateManualTask}
            className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5 space-y-3"
          >
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
              <input
                type="text"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                maxLength={FIELD_LIMITS.TASK_TITLE_MAX}
                placeholder={t('today.quickTaskPlaceholder')}
                className="sm:col-span-6 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400"
              />
              <select
                value={newTargetId || monthTargets[0]?.id || 'general'}
                onChange={(e) => setNewTargetId(e.target.value)}
                aria-label={t('today.quickTaskTargetAria')}
                className="sm:col-span-4 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
              >
                {monthTargets.length === 0 ? (
                  <option value="general">{t('today.generalTask')}</option>
                ) : (
                  monthTargets.map((tgt) => (
                    <option key={tgt.id} value={tgt.id}>
                      {tgt.title}
                    </option>
                  ))
                )}
              </select>
              <select
                value={newBlock}
                onChange={(e) => setNewBlock(e.target.value as TimeBlock)}
                aria-label={t('today.timeBlockAria')}
                className="sm:col-span-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-sm text-slate-900 dark:text-slate-100"
              >
                <option value="morning">{getTranslatedTimeBlockLabel('morning', t)}</option>
                <option value="afternoon">{getTranslatedTimeBlockLabel('afternoon', t)}</option>
                <option value="evening">{getTranslatedTimeBlockLabel('evening', t)}</option>
                <option value="anytime">{getTranslatedTimeBlockLabel('anytime', t)}</option>
              </select>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
                <label className="inline-flex items-center gap-1.5">
                  <span>{t('today.startLabel')}</span>
                  <input
                    type="time"
                    value={newTime}
                    onChange={(e) => setNewTime(e.target.value)}
                    className="font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  />
                </label>
                <label className="inline-flex items-center gap-1.5">
                  <span>{t('today.minutesLabel')}</span>
                  <input
                    type="number"
                    min={5}
                    max={720}
                    value={newMinutes}
                    onChange={(e) => setNewMinutes(e.target.value)}
                    className="w-16 font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  />
                </label>
                <label className="inline-flex items-center gap-1.5">
                  <span>{t('today.unitsLabel')}</span>
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    value={newUnits}
                    onChange={(e) => setNewUnits(e.target.value)}
                    className="w-16 font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  />
                </label>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddTask(false)}
                  className="min-h-[38px] px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
                >
                  {t('app.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={creatingTask || !newTitle.trim()}
                  className="min-h-[38px] px-4 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 disabled:opacity-50 cursor-pointer"
                >
                  {creatingTask ? t('today.addingTask') : t('today.addQuickTask')}
                </button>
              </div>
            </div>
          </form>
        )}
      </header>

      {/* The whole day: sleep, classes, calendar, work and free time */}
      <section
        aria-labelledby="today-day-heading"
        data-testid="today-whole-day"
        className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2
            id="today-day-heading"
            className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
          >
            {t('today.dayTitle')}
          </h2>
          <button
            type="button"
            aria-expanded={showWholeDay}
            onClick={() => setShowWholeDay((v) => !v)}
            className="min-h-[36px] inline-flex items-center gap-1 text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
          >
            <span>{t(showWholeDay ? 'today.dayHide' : 'today.dayShow')}</span>
            {showWholeDay ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        </div>

        <div className="space-y-1 text-sm text-slate-800 dark:text-slate-200">
          {nowEntry && (
            <p>
              {t('today.dayNow', {
                what: describeDayEntry(nowEntry, t),
                time: formatClockRange(nowEntry.endTime, undefined, language),
              })}
            </p>
          )}
          {nextEntry && (
            <p className="text-slate-600 dark:text-slate-300">
              {t('today.dayNext', {
                what: describeDayEntry(nextEntry, t),
                time: formatClockRange(nextEntry.startTime, undefined, language),
              })}
            </p>
          )}
        </div>
        <DayTotals minutes={dayTimeline.minutes} />

        {showWholeDay && (
          <DayTimeline
            timeline={dayTimeline}
            nowMin={nowMin}
            renderWork={({ startTime, endTime, work: task }) => (
              <button
                type="button"
                onClick={() => onOpenTaskDetail?.(task)}
                className="w-full flex cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/60"
              >
                <DayWorkRow
                  startTime={startTime}
                  endTime={endTime}
                  title={task.title}
                  minutes={task.estimatedMinutes}
                  icon={task.isDone ? CheckCircle2 : Clock}
                  isDone={task.isDone}
                />
              </button>
            )}
          />
        )}
      </section>

      {/* 2. Live Execution Flow: Currently Running & Next Upcoming */}
      {runningTodayTasks.length > 0 && (
        <section aria-labelledby="today-running-heading" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2
              id="today-running-heading"
              className="text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400"
            >
              {t('today.currentlyRunning')}
            </h2>
            <span className="text-xs text-slate-400 dark:text-slate-500">
              {t('today.oneTaskAtATime')}
            </span>
          </div>

          <div className="space-y-3">
            {runningTodayTasks.map((task) => {
              const liveState = liveTimingByTaskId.get(task.id);
              const liveLabel = liveState
                ? t('today.liveTimingLabel', {
                    elapsed: liveState.elapsedMinutes,
                    remaining: liveState.remainingMinutes,
                  })
                : undefined;
              return (
                <MinimalTaskCard
                  key={task.id}
                  title={task.title}
                  startTimeHHMM={getTaskScheduledTime(task)}
                  durationMinutes={task.estimatedMinutes}
                  categoryLine={resolveDailyTaskCategoryLine(
                    task,
                    targets,
                    environmentCategories,
                    t
                  )}
                  variant="running"
                  liveTimingLabel={liveLabel}
                  isDone={task.isDone}
                  isOverdue={false}
                  statusDataAttr="running"
                  expanded={Boolean(expandedTaskIds[task.id])}
                  onToggleExpand={() => toggleExpandedTask(task.id)}
                  onToggleDone={() => void onToggleTask(task)}
                  primaryAction={
                    onStartTaskSession ? (
                      <button
                        type="button"
                        onClick={() => void onStartTaskSession(task)}
                        aria-label={`Start ${task.title}`}
                        className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-white transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>{t('today.focusBtn')}</span>
                      </button>
                    ) : undefined
                  }
                  expandedContent={renderTaskExpandedDetails(task)}
                />
              );
            })}
          </div>
        </section>
      )}

      {/* Next Upcoming / Primary Focus Slot */}
      {(() => {
        const focusTask = nextUpcomingTask ?? featuredOverdueTask;
        if (focusTask) {
          const isPrimarySlot = runningTodayTasks.length === 0;
          return (
            <section aria-labelledby="today-up-next-heading" className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2
                  id="today-up-next-heading"
                  className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
                >
                  {nextUpcomingTask ? t('today.nextUpcoming') : t('today.upNext')}
                </h2>
                {isPrimarySlot && (
                  <span className="text-xs text-slate-400 dark:text-slate-500">
                    {t('today.oneTaskAtATime')}
                  </span>
                )}
              </div>

              <MinimalTaskCard
                title={focusTask.title}
                startTimeHHMM={getTaskScheduledTime(focusTask)}
                durationMinutes={focusTask.estimatedMinutes}
                categoryLine={resolveDailyTaskCategoryLine(
                  focusTask,
                  targets,
                  environmentCategories,
                  t
                )}
                variant={isPrimarySlot ? 'up_next' : 'standard'}
                isDone={focusTask.isDone}
                isOverdue={focusTask.isOverdue}
                statusDataAttr={focusTask.isOverdue ? 'overdue' : focusTask.status}
                expanded={Boolean(expandedTaskIds[focusTask.id])}
                onToggleExpand={() => toggleExpandedTask(focusTask.id)}
                onToggleDone={() => void onToggleTask(focusTask)}
                primaryAction={
                  onStartTaskSession && isPrimarySlot ? (
                    <button
                      type="button"
                      onClick={() => void onStartTaskSession(focusTask)}
                      aria-label={`Start ${focusTask.title}`}
                      className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-white transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>{t('today.focusBtn')}</span>
                    </button>
                  ) : undefined
                }
                expandedContent={renderTaskExpandedDetails(focusTask)}
              />
            </section>
          );
        }

        if (runningTodayTasks.length === 0) {
          return (
            <section aria-labelledby="today-up-next-heading" className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2
                  id="today-up-next-heading"
                  className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
                >
                  {t('today.upNext')}
                </h2>
              </div>
              <div className="rounded-2xl border border-slate-200/80 dark:border-slate-800/80 bg-white dark:bg-slate-900 p-7 sm:p-8 text-center space-y-2.5">
                <p className="font-display text-base sm:text-lg font-medium text-slate-900 dark:text-slate-100">
                  {completedTodayTasks.length > 0
                    ? t('today.allDoneTitle')
                    : t('today.clearScheduleTitle')}
                </p>
                <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
                  {completedTodayTasks.length > 0
                    ? t('today.allDoneBody')
                    : monthTargets.length === 0
                    ? t('today.noTargetsHint')
                    : t('today.hasTargetsHint')}
                </p>
                <div className="pt-2 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddTask(true)}
                    className="min-h-[40px] px-4 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    {t('today.addQuickTaskBtn')}
                  </button>
                  {monthTargets.length === 0 && (
                    <button
                      type="button"
                      onClick={onGoToMonthly}
                      className="min-h-[40px] px-4 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                      {t('today.goToMonthlyGoals')}
                    </button>
                  )}
                </div>
              </div>
            </section>
          );
        }

        return null;
      })()}

      {/* 3. Upcoming Tasks (Strict AM -> PM Chronological Order) */}
      {laterUpcomingTasks.length > 0 && (
        <section aria-labelledby="today-remaining-heading" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2
              id="today-remaining-heading"
              className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
            >
              {t('today.upcomingHeading')}{' '}
              <span className="ml-1 font-mono tabular-nums font-normal text-slate-400 dark:text-slate-500">
                {laterUpcomingTasks.length}
              </span>
            </h2>
          </div>

          <div className="space-y-2.5">
            {laterUpcomingTasks.map((task) => (
              <MinimalTaskCard
                key={task.id}
                title={task.title}
                startTimeHHMM={getTaskScheduledTime(task)}
                durationMinutes={task.estimatedMinutes}
                categoryLine={resolveDailyTaskCategoryLine(
                  task,
                  targets,
                  environmentCategories,
                  t
                )}
                variant="standard"
                isDone={task.isDone}
                isOverdue={task.isOverdue}
                statusDataAttr={task.status}
                expanded={Boolean(expandedTaskIds[task.id])}
                onToggleExpand={() => toggleExpandedTask(task.id)}
                onToggleDone={() => void onToggleTask(task)}
                expandedContent={renderTaskExpandedDetails(task)}
              />
            ))}
          </div>
        </section>
      )}

      {/* 3b. Overdue / Incomplete Today Tasks (Past End Time) */}
      {displayedOverdueTodayTasks.length > 0 && (
        <section aria-labelledby="today-overdue-incomplete-heading" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2
              id="today-overdue-incomplete-heading"
              className="text-xs font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-400"
            >
              {t('today.overdueIncompleteHeading')}{' '}
              <span className="ml-1 font-mono tabular-nums font-normal text-amber-600/80 dark:text-amber-400/80">
                {displayedOverdueTodayTasks.length}
              </span>
            </h2>
          </div>

          <div className="space-y-2.5">
            {displayedOverdueTodayTasks.map((task) => (
              <MinimalTaskCard
                key={task.id}
                title={task.title}
                startTimeHHMM={getTaskScheduledTime(task)}
                durationMinutes={task.estimatedMinutes}
                categoryLine={resolveDailyTaskCategoryLine(
                  task,
                  targets,
                  environmentCategories,
                  t
                )}
                variant="standard"
                isDone={task.isDone}
                isOverdue={true}
                statusDataAttr="overdue"
                expanded={Boolean(expandedTaskIds[task.id])}
                onToggleExpand={() => toggleExpandedTask(task.id)}
                onToggleDone={() => void onToggleTask(task)}
                expandedContent={renderTaskExpandedDetails(task)}
              />
            ))}
          </div>
        </section>
      )}

      {/* 4. Completed Tasks (Separate Collapsible Section, Collapsed by Default) */}
      {completedTodayTasks.length > 0 && (
        <section aria-labelledby="today-completed-heading" className="space-y-2.5">
          <button
            type="button"
            id="today-completed-heading"
            aria-expanded={showCompleted}
            onClick={() => setShowCompleted((v) => !v)}
            className="w-full min-h-[44px] px-4 py-2.5 rounded-xl border border-slate-200/80 dark:border-slate-800/80 bg-slate-50/70 dark:bg-slate-900/50 flex items-center justify-between gap-2 text-left hover:bg-slate-100/70 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
          >
            <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300">
              <span>{t('today.completed')}</span>
              <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                {completedTodayTasks.length}
              </span>
            </span>
            {showCompleted ? (
              <ChevronUp className="w-4 h-4 text-slate-400" />
            ) : (
              <ChevronDown className="w-4 h-4 text-slate-400" />
            )}
          </button>

          {showCompleted && (
            <div className="space-y-2">
              {completedTodayTasks.map((task) => (
                <MinimalTaskCard
                  key={task.id}
                  title={task.title}
                  startTimeHHMM={getTaskScheduledTime(task)}
                  durationMinutes={task.estimatedMinutes}
                  categoryLine={resolveDailyTaskCategoryLine(
                    task,
                    targets,
                    environmentCategories,
                    t
                  )}
                  variant="completed"
                  isDone={task.isDone}
                  statusDataAttr={task.status}
                  expanded={Boolean(expandedTaskIds[task.id])}
                  onToggleExpand={() => toggleExpandedTask(task.id)}
                  onToggleDone={() => void onToggleTask(task)}
                  expandedContent={renderTaskExpandedDetails(task)}
                />
              ))}
            </div>
          )}
        </section>
      )}

      {/* 5. Quiet Background Section (Unresolved Notes, Unscheduled Backlog & Workspace Tools) */}
      <section
        aria-label={t('today.backgroundToolsAria')}
        className="pt-4 border-t border-slate-200/80 dark:border-slate-800/80 space-y-2.5"
      >
        {unresolvedAttentionCount > 0 && (
          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800/80 bg-white dark:bg-slate-900 overflow-hidden">
            <button
              type="button"
              aria-expanded={showAttentionDrawer}
              onClick={() => setShowAttentionDrawer((v) => !v)}
              className="w-full min-h-[44px] px-4 py-2.5 flex items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="font-medium truncate">
                  {t('today.unfinishedNotes')}
                </span>
                <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {unresolvedAttentionCount}
                </span>
              </span>
              {showAttentionDrawer ? (
                <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
              )}
            </button>

            {showAttentionDrawer && (
              <div className="px-4 pb-4 pt-2 border-t border-slate-200/70 dark:border-slate-800/70 space-y-3 text-xs">
                {overdueTodayTasks.length > 0 && (
                  <p className="text-slate-600 dark:text-slate-300">
                    {t('today.earlierTodayPending', { count: overdueTodayTasks.length })}
                  </p>
                )}

                {priorOverdueTasks.length > 0 && (
                  <div className="space-y-2">
                    <p className="font-medium text-slate-700 dark:text-slate-200">
                      {t('today.unfinishedEarlierDays', { count: priorOverdueTasks.length })}
                    </p>
                    <div className="divide-y divide-slate-100 dark:divide-slate-800">
                      {priorOverdueTasks.map((pt) => (
                        <div
                          key={pt.id}
                          className="py-2 flex flex-wrap items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <p className="text-slate-800 dark:text-slate-200 break-words [word-break:normal]">
                              {pt.title}
                            </p>
                            <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              {pt.dayDate} · {formatMinutes(pt.estimatedMinutes)}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void onRescheduleTask(pt, todayDate)}
                            className="min-h-[36px] px-2.5 py-1 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                          >
                            {t('today.moveToToday')}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {todayCalendarConflicts.map((c) => (
                  <p key={`${c.taskId}-${c.eventId}`} className="text-amber-700 dark:text-amber-300">
                    {t('today.calendarOverlap', {
                      title: c.eventTitle,
                      start: formatTime12h(c.eventStart),
                      end: formatTime12h(c.eventEnd),
                    })}
                  </p>
                ))}

                {todayClassOverlaps.map((o) => (
                  <p key={`${o.taskId}-${o.sessionKey}`} className="text-amber-700 dark:text-amber-300">
                    {t('today.classOverlap', {
                      title: o.courseLabel,
                      start: formatTime12h(o.blockedStartTime),
                      end: formatTime12h(o.blockedEndTime),
                    })}
                  </p>
                ))}
              </div>
            )}
          </div>
        )}

        {backlogTasks.length > 0 && (
          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800/80 bg-white dark:bg-slate-900 overflow-hidden">
            <button
              type="button"
              aria-expanded={showBacklogQueue}
              onClick={() => setShowBacklogQueue((v) => !v)}
              className="w-full min-h-[44px] px-4 py-2.5 flex items-center justify-between gap-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors cursor-pointer"
            >
              <span>
                {t('today.backlogSection')}{' '}
                <span className="ml-1 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {backlogTasks.length}
                </span>
              </span>
              {showBacklogQueue ? (
                <ChevronUp className="w-4 h-4 text-slate-400" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-400" />
              )}
            </button>
            {showBacklogQueue && (
              <div className="divide-y divide-slate-200/80 dark:divide-slate-800/80 border-t border-slate-200/80 dark:border-slate-800/80">
                {backlogTasks.map((bt) => (
                  <div
                    key={bt.id}
                    className="px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-slate-900 dark:text-slate-100 break-words [word-break:normal]">
                        {bt.title}
                      </p>
                      <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        {getTranslatedCategoryLabel(bt.category, t)} · {formatMinutes(bt.estimatedMinutes)}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {onOpenTaskDetail && (
                        <button
                          type="button"
                          onClick={() => onOpenTaskDetail(bt)}
                          className="min-h-[36px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
                        >
                          {t('today.editBtn')}
                        </button>
                      )}
                      {onScheduleBacklogTask && (
                        <button
                          type="button"
                          onClick={() =>
                            void onScheduleBacklogTask(bt, todayDate, getTaskScheduledTime(bt))
                          }
                          className="min-h-[36px] px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 cursor-pointer"
                        >
                          {t('today.scheduleTodayBtn')}
                        </button>
                      )}
                      {onOpenSwapPicker && (
                        <button
                          type="button"
                          onClick={() => onOpenSwapPicker(bt)}
                          className="min-h-[36px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
                        >
                          {t('today.switchSlotBtn')}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Workspace Tools, Diagnostics & Reflection (Accessible, Kept Quietly in Background) */}
        <div className="rounded-xl border border-slate-200/80 dark:border-slate-800/80 bg-white dark:bg-slate-900 overflow-hidden">
          <button
            type="button"
            aria-expanded={showWorkspaceTools}
            onClick={() => setShowWorkspaceTools((v) => !v)}
            className="w-full min-h-[44px] px-4 py-2.5 flex items-center justify-between gap-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors cursor-pointer"
          >
            <span>{t('today.workspaceToolsHeader')}</span>
            {showWorkspaceTools ? (
              <ChevronUp className="w-4 h-4 text-slate-400" />
            ) : (
              <ChevronDown className="w-4 h-4 text-slate-400" />
            )}
          </button>

          {showWorkspaceTools && (
            <div className="p-4 sm:p-5 border-t border-slate-200/80 dark:border-slate-800/80 space-y-6 bg-slate-50/40 dark:bg-slate-950/30">
              {/* Quick workspace actions & integrations */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                  <button
                    type="button"
                    onClick={onGoToAlarms}
                    className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <Bell className="w-3.5 h-3.5" />
                    <span>{t('today.alarmsWhatsapp')}</span>
                  </button>
                  {onOpenCustomWorkload && (
                    <button
                      type="button"
                      onClick={() => onOpenCustomWorkload(todayDate)}
                      className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>{t('today.customWorkload')}</span>
                    </button>
                  )}
                  {onGoToCalendar && (
                    <button
                      type="button"
                      onClick={onGoToCalendar}
                      className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <Calendar className="w-3.5 h-3.5" />
                      <span>
                        {calendarConnected
                          ? t('today.calendarBusy', { busy: formatMinutes(todayBusyMinutes) })
                          : t('today.calendarLabel')}
                      </span>
                    </button>
                  )}
                  {!calendarConnected && onConnectCalendar && (
                    <button
                      type="button"
                      disabled={calendarConnecting}
                      onClick={() => void onConnectCalendar()}
                      className="min-h-[36px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 cursor-pointer disabled:opacity-50"
                    >
                      {calendarConnecting ? t('today.connectingCalendar') : t('today.connectCalendar')}
                    </button>
                  )}
                  {onGoToClasses && (
                    <button
                      type="button"
                      onClick={onGoToClasses}
                      className="min-h-[36px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      {t('today.classesCount', { count: todayClassSessions.length })}
                    </button>
                  )}
                  {onGoToSleep && todaySleepSummary && (
                    <button
                      type="button"
                      onClick={onGoToSleep}
                      className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <Moon className="w-3.5 h-3.5" />
                      <span>{t('today.sleepLabel')}</span>
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setQueueViewMode('list')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md cursor-pointer ${
                      queueViewMode === 'list'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <List className="w-3.5 h-3.5" />
                    <span>{t('today.standardView')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setQueueViewMode('matrix')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md cursor-pointer ${
                      queueViewMode === 'matrix'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                    <span>{t('today.priorityMatrix')}</span>
                  </button>
                </div>
              </div>

              {queueViewMode === 'matrix' && (
                <PriorityMatrix
                  todayDate={todayDate}
                  monthKey={monthKey}
                  targets={monthTargets}
                  tasks={matrixTasks}
                  tomorrowDate={tomorrowDate}
                  onToggleTask={onToggleTask}
                  onRescheduleTask={onRescheduleTask}
                />
              )}

              {situationPanel}

              <AITaskBatchingPanel
                todayDate={todayDate}
                pendingTasks={pendingTodayTasks}
                onRescheduleTask={onRescheduleTask}
                onUpdateTaskAlarm={onUpdateTaskAlarm}
              />

              <DailyJournal
                todayDate={todayDate}
                logs={situationLogs}
                defaultAvailableMinutes={defaultMinutes}
                onSaveJournal={onSaveJournal}
                onDeleteLog={onDeleteLog}
                onOpenWeeklyReflection={onOpenWeeklyReflection}
              />

              <div className="grid grid-cols-1 gap-6">
                <ProductivityScoreWidget
                  todayDate={todayDate}
                  tasks={tasks}
                  onRescheduleToToday={onRescheduleTask}
                />
                <TodayCompletionRateChart todayDate={todayDate} tasks={tasks} />
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
