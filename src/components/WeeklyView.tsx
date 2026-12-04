import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowLeftRight,
  ArrowRight,
  BookOpen,
  CalendarArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileEdit,
  GripVertical,
  Moon,
  MoreHorizontal,
  Play,
  Plus,
  Trash2,
} from 'lucide-react';
import {
  computeEffectiveClassSessions,
  detectTasksAffectedByClassSessions,
} from '../../shared/classRoutine';
import {
  addDaysToIsoDate,
  expandSleepWindowsForDates,
  hhmmToMinutes,
  isTimeInSleepProtectedWindow,
} from '../../shared/sleepSchedule';
import { getTranslatedCategoryLabel, getTranslatedTimeBlockLabel, useI18n } from '../i18n';
import {
  ClassRoutine,
  ClassScheduleException,
  DailyTask,
  EnvironmentCategory,
  MonthlyTarget,
  SleepOverride,
  SleepScheduleDay,
} from '../types';
import { useWallClock } from '../hooks/useWallClock';
import { formatTime12h, getTaskScheduledTime, isTaskOverdue } from '../utils/alarmUtils';
import {
  formatDayShort,
  formatMinutes,
  getCalendarWeekDates,
  getDaysRemainingInMonth,
} from '../utils/dateUtils';
import {
  getEnvironmentStyle,
  resolveEnvironmentCategoryForTask,
} from '../utils/environmentStyles';
import { WeeklyProductivityChart } from './WeeklyProductivityChart';

interface WeeklyViewProps {
  todayDate: string;
  monthKey: string;
  targets: MonthlyTarget[];
  tasks: DailyTask[];
  loading: boolean;
  onToggleTask: (task: DailyTask) => Promise<void>;
  onRescheduleTask: (task: DailyTask, newDayDate: string) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onOpenAIPlanner: () => void;
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  environmentCategories?: EnvironmentCategory[];
  onStartTaskSession?: (task: DailyTask) => Promise<void>;
  onOpenRescheduleModal?: (task: DailyTask) => void;
  onOpenCustomWorkload?: (dayDate: string) => void;
  onOpenTaskDetail?: (task: DailyTask) => void;
  onDropTaskToDay?: (task: DailyTask, targetDayDate: string) => Promise<void>;
  onMoveToNextDay?: (task: DailyTask) => Promise<void>;
  onSendToBacklog?: (task: DailyTask) => Promise<void>;
  onOpenSwapPicker?: (task: DailyTask) => void;
}

export function WeeklyView({
  todayDate,
  monthKey,
  targets,
  tasks,
  loading,
  onToggleTask,
  onRescheduleTask,
  onDeleteTask,
  onOpenAIPlanner,
  classRoutines = [],
  classExceptions = [],
  sleepSchedules = [],
  sleepOverrides = [],
  environmentCategories = [],
  onStartTaskSession,
  onOpenRescheduleModal,
  onOpenCustomWorkload,
  onOpenTaskDetail,
  onDropTaskToDay,
  onMoveToNextDay,
  onSendToBacklog,
  onOpenSwapPicker,
}: WeeklyViewProps) {
  const { t } = useI18n();
  const now = useWallClock();
  const [weekOffset, setWeekOffset] = useState(0);
  const anchorDate = useMemo(
    () => (weekOffset === 0 ? todayDate : addDaysToIsoDate(todayDate, weekOffset * 7)),
    [todayDate, weekOffset]
  );
  const weekDates = useMemo(() => getCalendarWeekDates(anchorDate), [anchorDate]);
  const [selectedDay, setSelectedDay] = useState<string>(todayDate);
  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);
  const [dropTargetDay, setDropTargetDay] = useState<string | null>(null);
  const [openActionMenuTaskId, setOpenActionMenuTaskId] = useState<string | null>(null);
  const [showUnscheduled, setShowUnscheduled] = useState(true);

  const activeSelectedDay = weekDates.includes(selectedDay)
    ? selectedDay
    : weekDates.includes(todayDate)
    ? todayDate
    : weekDates[0];

  useEffect(() => {
    if (!openActionMenuTaskId || typeof document === 'undefined') return;
    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-weekly-action-menu-root="true"]')) return;
      setOpenActionMenuTaskId(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenActionMenuTaskId(null);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openActionMenuTaskId]);

  const navigateWeek = (nextOffset: number) => {
    const nextAnchor = nextOffset === 0 ? todayDate : addDaysToIsoDate(todayDate, nextOffset * 7);
    const nextDates = getCalendarWeekDates(nextAnchor);
    setWeekOffset(nextOffset);
    setSelectedDay(nextOffset === 0 ? todayDate : nextDates[0]);
    setOpenActionMenuTaskId(null);
  };

  const weekTaskMap = useMemo(() => {
    const map = new Map<string, DailyTask[]>();
    for (const d of weekDates) {
      map.set(d, []);
    }
    for (const t of tasks) {
      if (t.status === 'unscheduled' || t.status === 'cancelled') continue;
      if (map.has(t.dayDate)) {
        map.get(t.dayDate)!.push(t);
      }
    }
    return map;
  }, [tasks, weekDates]);

  const unscheduledTasks = useMemo(
    () => tasks.filter((t) => t.status === 'unscheduled' && !t.isDone),
    [tasks]
  );

  const weekClassMap = useMemo(() => {
    const sessions = computeEffectiveClassSessions({
      routines: classRoutines,
      exceptions: classExceptions,
      dates: weekDates,
    });
    const map = new Map<string, typeof sessions>();
    for (const d of weekDates) map.set(d, []);
    for (const s of sessions) {
      if (map.has(s.date)) map.get(s.date)!.push(s);
    }
    return map;
  }, [classRoutines, classExceptions, weekDates]);

  const weekSleepMap = useMemo(() => {
    if (!sleepSchedules.length && !sleepOverrides.length) return null;
    return expandSleepWindowsForDates({
      dates: weekDates,
      schedules: sleepSchedules,
      overrides: sleepOverrides,
    });
  }, [weekDates, sleepSchedules, sleepOverrides]);

  const weekSummary = useMemo(() => {
    let totalTasks = 0;
    let doneTasks = 0;
    let totalMinutes = 0;
    let doneMinutes = 0;
    for (const d of weekDates) {
      for (const t of weekTaskMap.get(d) ?? []) {
        totalTasks++;
        totalMinutes += t.estimatedMinutes;
        if (t.isDone) {
          doneTasks++;
          doneMinutes += t.estimatedMinutes;
        }
      }
    }
    return { totalTasks, doneTasks, totalMinutes, doneMinutes };
  }, [weekDates, weekTaskMap]);

  const weeklyTargetPacing = useMemo(() => {
    const daysLeft = getDaysRemainingInMonth(todayDate, monthKey);
    const remainingDaysThisWeek = Math.max(
      1,
      weekDates.filter((d) => d >= todayDate).length
    );

    return targets
      .filter((t) => t.monthKey === monthKey && !t.paused)
      .map((t) => {
        const remaining = Math.max(0, t.totalUnits - t.completedUnits);
        const weeklyNeed =
          remaining === 0
            ? 0
            : Math.min(
                remaining,
                Math.ceil((remaining / daysLeft) * remainingDaysThisWeek)
              );
        const scheduledThisWeek = weekDates.reduce((sum, d) => {
          const dayTasks = weekTaskMap.get(d) ?? [];
          return (
            sum +
            dayTasks
              .filter((task) => task.targetId === t.id)
              .reduce((s, task) => s + task.plannedUnits, 0)
          );
        }, 0);
        const doneThisWeek = weekDates.reduce((sum, d) => {
          const dayTasks = weekTaskMap.get(d) ?? [];
          return (
            sum +
            dayTasks
              .filter((task) => task.targetId === t.id && task.isDone)
              .reduce((s, task) => s + task.completedUnits, 0)
          );
        }, 0);

        return {
          target: t,
          weeklyNeed,
          scheduledThisWeek,
          doneThisWeek,
        };
      });
  }, [targets, monthKey, weekDates, todayDate, weekTaskMap]);

  const selectedDayTasks = useMemo(
    () =>
      [...(weekTaskMap.get(activeSelectedDay) ?? [])].sort((a, b) => {
        if (a.isDone !== b.isDone) return a.isDone ? 1 : -1;
        return getTaskScheduledTime(a).localeCompare(getTaskScheduledTime(b));
      }),
    [weekTaskMap, activeSelectedDay]
  );
  const selectedDayClasses = weekClassMap.get(activeSelectedDay) ?? [];
  const selectedDaySleep = weekSleepMap?.get(activeSelectedDay) ?? null;

  const selectedDayConflicts = useMemo(() => {
    const messagesByTaskId = new Map<string, string[]>();
    const allWarnings: Array<{ key: string; message: string }> = [];

    const pushWarning = (taskId: string, key: string, message: string) => {
      const existing = messagesByTaskId.get(taskId) ?? [];
      existing.push(message);
      messagesByTaskId.set(taskId, existing);
      allWarnings.push({ key, message });
    };

    // 1. Class overlaps
    const classOverlaps = detectTasksAffectedByClassSessions(
      selectedDayTasks,
      selectedDayClasses
    );
    for (const o of classOverlaps) {
      pushWarning(
        o.taskId,
        `cls_${o.taskId}_${o.sessionKey}`,
        `"${o.taskTitle}" overlaps class "${o.courseLabel}" (${formatTime12h(
          o.blockedStartTime
        )}–${formatTime12h(o.blockedEndTime)})`
      );
    }

    // 2. Sleep / wind-down window overlaps
    if (weekSleepMap && selectedDaySleep) {
      for (const task of selectedDayTasks) {
        if (task.isDone) continue;
        const startHHMM = getTaskScheduledTime(task);
        const sleepHit = isTimeInSleepProtectedWindow({
          dayDate: activeSelectedDay,
          startTime: startHHMM,
          durationMinutes: Math.max(5, task.estimatedMinutes || 30),
          sleepSummaries: weekSleepMap,
        });
        if (sleepHit.blocked) {
          const intervalKind = sleepHit.matchingInterval?.kind;
          pushWarning(
            task.id,
            `sleep_${task.id}`,
            `"${task.title}" (${formatTime12h(startHHMM)}) overlaps ${
              intervalKind === 'wind_down'
                ? 'wind-down window'
                : intervalKind === 'wake_prep'
                ? 'wake prep window'
                : 'sleep schedule'
            }`
          );
        }
      }
    }

    // 3. Task-to-task time overlaps on the selected day
    const pendingSorted = selectedDayTasks
      .filter((t) => !t.isDone)
      .map((t) => {
        const startStr = getTaskScheduledTime(t);
        const startMins = hhmmToMinutes(startStr);
        const endMins = startMins + Math.max(5, t.estimatedMinutes || 30);
        return { task: t, startStr, startMins, endMins };
      })
      .sort((a, b) => a.startMins - b.startMins);

    for (let i = 0; i < pendingSorted.length; i++) {
      for (let j = i + 1; j < pendingSorted.length; j++) {
        const a = pendingSorted[i];
        const b = pendingSorted[j];
        if (b.startMins >= a.endMins) break;
        const msgA = `Overlaps "${b.task.title}" (${formatTime12h(b.startStr)})`;
        const msgB = `Overlaps "${a.task.title}" (${formatTime12h(a.startStr)})`;
        const existingA = messagesByTaskId.get(a.task.id) ?? [];
        existingA.push(msgA);
        messagesByTaskId.set(a.task.id, existingA);
        const existingB = messagesByTaskId.get(b.task.id) ?? [];
        existingB.push(msgB);
        messagesByTaskId.set(b.task.id, existingB);
        allWarnings.push({
          key: `pair_${a.task.id}_${b.task.id}`,
          message: `"${a.task.title}" (${formatTime12h(a.startStr)}) overlaps "${b.task.title}" (${formatTime12h(b.startStr)})`,
        });
      }
    }

    return { messagesByTaskId, allWarnings };
  }, [activeSelectedDay, selectedDayTasks, selectedDayClasses, selectedDaySleep, weekSleepMap]);

  const weekConflictsByDay = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of weekDates) {
      const dayTasks = weekTaskMap.get(d) ?? [];
      const dayClasses = weekClassMap.get(d) ?? [];
      const classHits = detectTasksAffectedByClassSessions(dayTasks, dayClasses).length;
      const pending = dayTasks
        .filter((t) => !t.isDone)
        .map((t) => {
          const s = hhmmToMinutes(getTaskScheduledTime(t));
          return { s, e: s + Math.max(5, t.estimatedMinutes || 30) };
        })
        .sort((a, b) => a.s - b.s);
      let pairHits = 0;
      for (let i = 0; i < pending.length - 1; i++) {
        if (pending[i + 1].s < pending[i].e) pairHits++;
      }
      counts.set(d, classHits + pairHits);
    }
    return counts;
  }, [weekDates, weekTaskMap, weekClassMap]);

  const nextDayFor = (dayDate: string) => addDaysToIsoDate(dayDate, 1);

  const weekRangeLabel = useMemo(() => {
    if (weekDates.length === 0) return '';
    const start = formatDayShort(weekDates[0]).label;
    const end = formatDayShort(weekDates[weekDates.length - 1]).label;
    return `${start} – ${end}`;
  }, [weekDates]);

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-24 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
        <div className="h-64 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-6 min-w-0">
      {/* Header: Week Date Range, Navigation Controls & Weekly Summary */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 min-w-0">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
              {t('week.cadenceTitle')}
            </h2>
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              {weekRangeLabel}
            </span>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {t('week.summaryLine', {
              done: weekSummary.doneTasks,
              total: weekSummary.totalTasks,
              doneMin: formatMinutes(weekSummary.doneMinutes),
              totalMin: formatMinutes(weekSummary.totalMinutes),
            })}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div
            className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-0.5"
            role="group"
            aria-label={t('week.navAria')}
          >
            <button
              type="button"
              onClick={() => navigateWeek(weekOffset - 1)}
              aria-label={t('week.prevWeek')}
              className="min-w-[36px] min-h-[36px] inline-flex items-center justify-center rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => navigateWeek(0)}
              disabled={weekOffset === 0}
              className={`min-h-[36px] px-2.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                weekOffset === 0
                  ? 'text-slate-900 dark:text-slate-100 bg-slate-100 dark:bg-slate-800 cursor-default'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {t('week.thisWeekBtn')}
            </button>
            <button
              type="button"
              onClick={() => navigateWeek(weekOffset + 1)}
              aria-label={t('week.nextWeek')}
              className="min-w-[36px] min-h-[36px] inline-flex items-center justify-center rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={onOpenAIPlanner}
            className="min-h-[40px] px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {t('week.distributeWeekAi')}
          </button>
        </div>
      </div>

      {/* Mobile Compact Horizontal 7-Day Selector (md:hidden) */}
      <div className="md:hidden space-y-2 min-w-0">
        <div
          role="tablist"
          aria-label={t('week.selectDayAria')}
          className="flex items-stretch gap-2 overflow-x-auto pb-1 snap-x snap-mandatory"
        >
          {weekDates.map((d) => {
            const info = formatDayShort(d);
            const dayTasks = weekTaskMap.get(d) ?? [];
            const done = dayTasks.filter((tsk) => tsk.isDone).length;
            const dayConflictCount = weekConflictsByDay.get(d) ?? 0;
            const isSelected = d === activeSelectedDay;
            const isToday = d === todayDate;

            return (
              <button
                key={d}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-label={`${info.label}, ${dayTasks.length === 0 ? 'open day' : `${done} of ${dayTasks.length} tasks done`}`}
                onClick={() => {
                  setSelectedDay(d);
                  setOpenActionMenuTaskId(null);
                }}
                className={`shrink-0 snap-start min-w-[70px] min-h-[68px] px-2.5 py-2 rounded-xl border text-left transition-colors cursor-pointer flex flex-col justify-between ${
                  isSelected
                    ? 'border-slate-900 dark:border-blue-500 bg-slate-900 dark:bg-blue-600 text-white'
                    : isToday
                    ? 'border-blue-300 dark:border-blue-800 bg-blue-50/40 dark:bg-blue-950/20 text-slate-900 dark:text-slate-100'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <div className="flex items-center justify-between gap-1 text-[11px]">
                  <span
                    className={
                      isSelected
                        ? 'text-slate-200 dark:text-blue-100 font-medium'
                        : 'text-slate-500 dark:text-slate-400 font-medium'
                    }
                  >
                    {info.weekday}
                  </span>
                  {isToday ? (
                    <span
                      className={`text-[10px] font-semibold ${
                        isSelected ? 'text-blue-200 dark:text-white' : 'text-blue-600 dark:text-blue-400'
                      }`}
                    >
                      {t('week.todayBadge')}
                    </span>
                  ) : dayConflictCount > 0 ? (
                    <AlertTriangle
                      className={`w-3 h-3 shrink-0 ${
                        isSelected ? 'text-amber-300' : 'text-amber-600 dark:text-amber-400'
                      }`}
                      aria-label="Has scheduling conflict"
                    />
                  ) : null}
                </div>

                <p className="font-mono tabular-nums text-base font-semibold leading-tight mt-0.5">
                  {info.dayNum}
                </p>

                <p
                  className={`font-mono tabular-nums text-[11px] leading-tight mt-0.5 ${
                    isSelected
                      ? 'text-slate-200 dark:text-blue-100'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {dayTasks.length === 0 ? t('week.openLabel') : `${done}/${dayTasks.length}`}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Desktop 7-Day Selector Grid (Preserved for md+ viewports, Drag & Drop Enabled) */}
      <div className="hidden md:grid md:grid-cols-4 lg:grid-cols-7 gap-2.5">
        {weekDates.map((d) => {
          const info = formatDayShort(d);
          const dayTasks = weekTaskMap.get(d) ?? [];
          const dayClasses = weekClassMap.get(d) ?? [];
          const daySleep = weekSleepMap?.get(d);
          const done = dayTasks.filter((t) => t.isDone).length;
          const totalMins = dayTasks.reduce((s, t) => s + t.estimatedMinutes, 0);
          const isSelected = d === activeSelectedDay;
          const isToday = d === todayDate;
          const isDropTarget = dropTargetDay === d && draggedTaskId !== null;

          return (
            <button
              key={d}
              type="button"
              onClick={() => setSelectedDay(d)}
              onDragOver={(e) => {
                if (!draggedTaskId) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dropTargetDay !== d) setDropTargetDay(d);
              }}
              onDragLeave={() => {
                if (dropTargetDay === d) setDropTargetDay(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const droppedId = draggedTaskId || e.dataTransfer.getData('text/plain');
                setDropTargetDay(null);
                setDraggedTaskId(null);
                const task = tasks.find((t) => t.id === droppedId);
                if (!task || task.dayDate === d) return;
                if (onDropTaskToDay) {
                  void onDropTaskToDay(task, d);
                } else {
                  void onRescheduleTask(task, d);
                }
              }}
              className={`text-left p-3.5 rounded-xl border transition-colors cursor-pointer ${
                isDropTarget
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-950/50 ring-2 ring-blue-500/40'
                  : isSelected
                  ? 'border-slate-900 dark:border-blue-500 bg-slate-900 dark:bg-blue-600 text-white'
                  : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800/60'
              }`}
            >
              <div className="flex items-center justify-between text-xs">
                <span
                  className={
                    isSelected
                      ? 'text-slate-300 dark:text-blue-100'
                      : 'text-slate-500 dark:text-slate-400'
                  }
                >
                  {info.weekday}
                </span>
                {isToday && (
                  <span
                    className={`text-[11px] font-medium ${
                      isSelected ? 'text-blue-300 dark:text-white' : 'text-blue-600 dark:text-blue-400'
                    }`}
                  >
                    {t('week.todayBadge')}
                  </span>
                )}
              </div>
              <p className="mt-1 font-mono tabular-nums text-lg font-semibold">{info.dayNum}</p>
              <p
                className={`mt-1.5 font-mono tabular-nums text-xs ${
                  isSelected ? 'text-slate-200 dark:text-blue-100' : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {dayTasks.length === 0
                  ? t('week.openDay')
                  : `${done}/${dayTasks.length} · ${formatMinutes(totalMinutesSafe(totalMins))}`}
              </p>
              {dayClasses.length > 0 && (
                <p
                  className={`mt-0.5 font-mono tabular-nums text-[11px] ${
                    isSelected ? 'text-blue-200' : 'text-slate-400 dark:text-slate-500'
                  }`}
                >
                  {t('week.classesCountShort', { count: dayClasses.length })}
                </p>
              )}
              {daySleep && (
                <p
                  className={`mt-0.5 font-mono tabular-nums text-[10px] inline-flex items-center gap-1 ${
                    isSelected ? 'text-blue-100/80' : 'text-slate-400 dark:text-slate-500'
                  }`}
                >
                  <Moon className="w-2.5 h-2.5" />
                  <span>{t('week.awakeShort', { time: formatMinutes(daySleep.totalAwakeWindowMinutes) })}</span>
                </p>
              )}
            </button>
          );
        })}
      </div>

      {/* Selected Day Tasks (Prioritized before trend chart on mobile via natural DOM order or kept clean) */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="px-4 py-3.5 sm:px-5 sm:py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              {t('week.scheduleFor', { day: formatDayShort(activeSelectedDay).label })}
            </h3>
            <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5">
              {t('week.dayProgress', {
                done: selectedDayTasks.filter((tsk) => tsk.isDone).length,
                total: selectedDayTasks.length,
              })}
              {selectedDayTasks.length > 0
                ? ` · ${formatMinutes(
                    selectedDayTasks.reduce((sum, tsk) => sum + tsk.estimatedMinutes, 0)
                  )}`
                : ''}
              {selectedDayClasses.length > 0
                ? ` · ${t('week.classesInline', { count: selectedDayClasses.length })}`
                : ''}
              {selectedDaySleep
                ? ` · ${t('week.awakeWindowInline', { time: formatMinutes(selectedDaySleep.totalAwakeWindowMinutes) })}`
                : ''}
            </p>
          </div>
          {onOpenCustomWorkload && (
            <button
              type="button"
              onClick={() => onOpenCustomWorkload(activeSelectedDay)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t('week.addWorkloadToDay')}</span>
            </button>
          )}
        </div>

        {/* Scheduling Conflicts Notice for Selected Day */}
        {selectedDayConflicts.allWarnings.length > 0 && (
          <div
            role="status"
            className="px-4 py-3 sm:px-5 border-b border-amber-200 dark:border-amber-900/50 bg-amber-50/70 dark:bg-amber-950/25 space-y-1.5"
          >
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>
                {t('week.conflictsOnDay', {
                  count: selectedDayConflicts.allWarnings.length,
                  day: formatDayShort(activeSelectedDay).label,
                })}
              </span>
            </div>
            <ul className="space-y-1 text-xs text-amber-800 dark:text-amber-300">
              {selectedDayConflicts.allWarnings.map((w) => (
                <li key={w.key} className="break-words [word-break:normal]">
                  {w.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        {selectedDayClasses.length > 0 && (
          <div className="px-4 py-3 sm:px-5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 space-y-1.5">
            <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 inline-flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5 shrink-0" />
              <span>{t('week.universityClasses')}</span>
            </p>
            <div className="flex flex-wrap gap-2">
              {selectedDayClasses.map((cls) => (
                <div
                  key={cls.sessionKey}
                  className="max-w-full text-xs rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-mono tabular-nums text-slate-700 dark:text-slate-200 break-words [word-break:normal]"
                >
                  <span className="font-sans font-semibold">{cls.courseCode || cls.courseName}</span>{' '}
                  · {formatTime12h(cls.classStartTime)}–{formatTime12h(cls.classEndTime)} ({cls.location})
                </div>
              ))}
            </div>
          </div>
        )}

        {selectedDayTasks.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            <p className="text-sm text-slate-600 dark:text-slate-400">
              {t('week.noTasksForDay', { day: formatDayShort(activeSelectedDay).label })}
            </p>
            <button
              type="button"
              onClick={onOpenAIPlanner}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
            >
              {t('week.generateWeekAi')}
            </button>
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {selectedDayTasks.map((task) => {
              const overdue = isTaskOverdue(task, now);
              const envCat = resolveEnvironmentCategoryForTask(
                task,
                targets,
                environmentCategories
              );
              const envStyle = getEnvironmentStyle(envCat?.color);
              const parentTarget = targets.find((tgt) => tgt.id === task.targetId);
              const resolvedSubcategory =
                task.subcategory?.trim() || parentTarget?.subcategory?.trim() || '';
              const scheduledTime = getTaskScheduledTime(task);
              const taskConflicts = selectedDayConflicts.messagesByTaskId.get(task.id) ?? [];
              const priorityLabel =
                task.priority === 'critical'
                  ? t('week.priorityCritical')
                  : task.priority === 'high'
                  ? t('week.priorityHigh')
                  : task.priority === 'medium'
                  ? t('week.priorityMedium')
                  : task.priority === 'low'
                  ? t('week.priorityLow')
                  : null;
              const descriptionText =
                task.description?.trim() || task.aiRationale?.trim() || task.notes?.trim() || '';
              const isActionMenuOpen = openActionMenuTaskId === task.id;

              return (
                <div
                  key={task.id}
                  draggable={!task.isDone}
                  onDragStart={(e) => {
                    if (task.isDone) return;
                    setDraggedTaskId(task.id);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', task.id);
                  }}
                  onDragEnd={() => {
                    setDraggedTaskId(null);
                    setDropTargetDay(null);
                  }}
                  data-task-status={task.isDone ? 'done' : overdue ? 'overdue' : 'upcoming'}
                  className={`p-4 md:px-5 md:py-3.5 flex flex-col gap-2.5 md:flex-row md:items-center md:justify-between md:gap-4 transition-colors ${
                    draggedTaskId === task.id
                      ? 'opacity-50'
                      : overdue
                      ? 'md:border-l-2 md:border-l-red-500/80 dark:md:border-l-red-500/70 bg-red-50/35 dark:bg-red-950/15 hover:bg-red-50/60 dark:hover:bg-red-950/25'
                      : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/40'
                  }`}
                >
                  {/* Main Task Info (Full-width mobile rows; compact desktop left column) */}
                  <div className="min-w-0 flex-1 space-y-1.5 md:space-y-1">
                    {/* Row 1: Drag handle + Checkbox + Title + Status indicator */}
                    <div className="flex items-start gap-2.5 sm:gap-3 min-w-0 w-full">
                      {!task.isDone && (
                        <span
                          className="mt-0.5 shrink-0 cursor-grab hidden md:inline-flex"
                          title="Drag onto another day card above to move"
                        >
                          <GripVertical className="w-4 h-4 text-slate-400" />
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => onToggleTask(task)}
                        aria-label={task.isDone ? `Uncheck ${task.title}` : `Check ${task.title}`}
                        className={`relative mt-0.5 w-5 h-5 rounded border flex items-center justify-center shrink-0 transition-colors cursor-pointer before:content-[''] before:absolute before:-inset-2 md:before:hidden ${
                          task.isDone
                            ? 'bg-green-600 border-green-600 text-white'
                            : overdue
                            ? 'border-red-300 dark:border-red-700/80 hover:border-red-500'
                            : 'border-slate-300 dark:border-slate-600 hover:border-slate-900'
                        }`}
                      >
                        {task.isDone && <Check className="w-3.5 h-3.5 stroke-[2.5]" />}
                      </button>

                      <div className="min-w-0 flex-1 flex items-start justify-between gap-2">
                        <p
                          className={`min-w-0 flex-1 text-sm font-medium leading-snug break-words [word-break:normal] md:truncate ${
                            task.isDone
                              ? 'line-through text-slate-400 dark:text-slate-500'
                              : 'text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {task.title}
                        </p>

                        {task.isDone ? (
                          <span className="md:hidden shrink-0 pt-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                            {t('week.doneBadge')}
                          </span>
                        ) : overdue ? (
                          <span
                            className="md:hidden shrink-0 pt-0.5 inline-flex items-center gap-1 text-[11px] font-semibold text-red-600 dark:text-red-400 whitespace-nowrap"
                            title={t('week.overdueBadge')}
                          >
                            <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span className="hidden min-[360px]:inline">{t('week.overdueBadge')}</span>
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {/* Metadata Row: Category / Subcategory · Block · Time · Units · Duration · Priority */}
                    <div className="w-full min-w-0 md:pl-8 text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-1.5 gap-y-1 break-words [word-break:normal]">
                      {envCat ? (
                        <span className={`inline-flex items-center gap-1 font-sans ${envStyle.textClass}`}>
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${envStyle.dotClass}`} />
                          <span>{envCat.name}</span>
                        </span>
                      ) : (
                        <span>{getTranslatedCategoryLabel(task.category, t)}</span>
                      )}
                      {resolvedSubcategory && (
                        <>
                          <span aria-hidden="true">/</span>
                          <span className="text-slate-600 dark:text-slate-300">
                            {resolvedSubcategory}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>{getTranslatedTimeBlockLabel(task.timeBlock, t)}</span>
                      <span aria-hidden="true">·</span>
                      <span
                        className={`inline-flex items-center gap-1 font-mono tabular-nums ${
                          overdue ? 'text-red-600 dark:text-red-400 font-medium' : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {overdue && (
                          <AlertCircle className="w-3 h-3 shrink-0" aria-label="Overdue" />
                        )}
                        <span>{formatTime12h(scheduledTime)}</span>
                        {overdue && <span className="font-sans text-[11px]">{t('week.overdueBadge')}</span>}
                      </span>
                      {priorityLabel && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            className={`font-medium ${
                              task.priority === 'critical'
                                ? 'text-red-600 dark:text-red-400'
                                : task.priority === 'high'
                                ? 'text-amber-700 dark:text-amber-400'
                                : 'text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            {priorityLabel}
                          </span>
                        </>
                      )}
                      {task.plannedUnits > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {task.plannedUnits} {task.unitLabel}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {formatMinutes(task.estimatedMinutes)}
                      </span>
                      {(task.flexibility === 'fixed' ||
                        task.schedulingPreferences?.timeFlexibility === 'fixed_time') && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-sans font-medium text-slate-600 dark:text-slate-300">
                            {t('week.fixedBadge')}
                          </span>
                        </>
                      )}
                      {task.modules && task.modules.length > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums text-blue-600 dark:text-blue-400">
                            {t('week.modsCount', {
                              done: task.modules.filter((m) => m.status === 'done').length,
                              total: task.modules.length,
                            })}
                          </span>
                        </>
                      )}
                    </div>

                    {/* Description, Explanation & Per-Task Conflict Warning */}
                    {descriptionText && (
                      <p className="w-full min-w-0 md:pl-8 text-xs text-slate-600 dark:text-slate-300 leading-relaxed break-words [word-break:normal] md:truncate">
                        {descriptionText}
                      </p>
                    )}

                    {task.scheduleExplanation?.summary && (
                      <p className="w-full min-w-0 md:pl-8 text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed break-words [word-break:normal] md:truncate">
                        {task.scheduleExplanation.summary}
                      </p>
                    )}

                    {taskConflicts.length > 0 && (
                      <div className="w-full min-w-0 md:pl-8 space-y-1">
                        {taskConflicts.map((msg, idx) => (
                          <p
                            key={idx}
                            className="inline-flex items-start gap-1 max-w-full text-[11px] font-medium text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded px-2 py-0.5 break-words [word-break:normal]"
                          >
                            <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                            <span className="min-w-0">{msg}</span>
                          </p>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Mobile Compact Action Bar (md:hidden) */}
                  <div
                    data-weekly-action-menu-root="true"
                    className="md:hidden pt-2 border-t border-slate-100 dark:border-slate-800/80 flex items-center justify-between gap-2 w-full"
                  >
                    {!task.isDone ? (
                      <>
                        <div className="flex flex-wrap items-center gap-1 min-w-0">
                          {onStartTaskSession && (
                            <button
                              type="button"
                              onClick={() => void onStartTaskSession(task)}
                              title="Start task session"
                              aria-label={`Start ${task.title}`}
                              className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-lg text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 transition-colors cursor-pointer"
                            >
                              <Play className="w-4 h-4" />
                            </button>
                          )}
                          {onOpenTaskDetail && (
                            <button
                              type="button"
                              onClick={() => onOpenTaskDetail(task)}
                              title="Edit details, modules & units"
                              aria-label={`Edit details for ${task.title}`}
                              className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                              <FileEdit className="w-4 h-4" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              onOpenRescheduleModal
                                ? onOpenRescheduleModal(task)
                                : onRescheduleTask(task, nextDayFor(task.dayDate))
                            }
                            title={onOpenRescheduleModal ? 'Reschedule time slot' : 'Shift to next day'}
                            aria-label={`Reschedule ${task.title}`}
                            className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                          >
                            <CalendarArrowUp className="w-4 h-4" />
                          </button>
                          {onMoveToNextDay && (
                            <button
                              type="button"
                              onClick={() => void onMoveToNextDay(task)}
                              title="Move to next day (with validation)"
                              aria-label={`Move ${task.title} to next day`}
                              className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                              <ArrowRight className="w-4 h-4" />
                            </button>
                          )}
                        </div>

                        <div className="relative shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setOpenActionMenuTaskId((prev) => (prev === task.id ? null : task.id))
                            }
                            aria-haspopup="menu"
                            aria-expanded={isActionMenuOpen}
                            aria-label={`More actions for ${task.title}`}
                            className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                          >
                            <MoreHorizontal className="w-4 h-4" />
                          </button>

                          {isActionMenuOpen && (
                            <div
                              role="menu"
                              aria-label={`Secondary actions for ${task.title}`}
                              className="absolute right-0 bottom-full mb-1.5 z-30 w-52 max-w-[calc(100vw-3rem)] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl py-1.5"
                            >
                              {onOpenSwapPicker && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenActionMenuTaskId(null);
                                    onOpenSwapPicker(task);
                                  }}
                                  className="w-full min-h-[44px] px-3.5 py-2 flex items-center gap-2.5 text-left text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                >
                                  <ArrowLeftRight className="w-4 h-4 text-slate-500 shrink-0" />
                                  <span>{t('week.swapSwitchSlot')}</span>
                                </button>
                              )}
                              {onSendToBacklog && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenActionMenuTaskId(null);
                                    void onSendToBacklog(task);
                                  }}
                                  className="w-full min-h-[44px] px-3.5 py-2 flex items-center gap-2.5 text-left text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                >
                                  <Archive className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                                  <span>{t('week.moveToBacklog')}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenActionMenuTaskId(null);
                                  void onDeleteTask(task.id);
                                }}
                                className="w-full min-h-[44px] px-3.5 py-2 flex items-center gap-2.5 text-left text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                              >
                                <Trash2 className="w-4 h-4 shrink-0" />
                                <span>{t('week.deleteTask')}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      </>
                    ) : (
                      <div className="w-full flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          {t('today.completed')}
                        </span>
                        <button
                          type="button"
                          onClick={() => onDeleteTask(task.id)}
                          title="Delete task"
                          aria-label={`Delete ${task.title}`}
                          className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Desktop Action Toolbar (Preserved for md+ viewports) */}
                  <div className="hidden md:flex items-center gap-1 shrink-0">
                    {!task.isDone && (
                      <>
                        {onOpenTaskDetail && (
                          <button
                            type="button"
                            onClick={() => onOpenTaskDetail(task)}
                            title="Edit details, modules & units"
                            aria-label={`Edit details for ${task.title}`}
                            className="p-2 rounded-lg text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                          >
                            <FileEdit className="w-4 h-4" />
                          </button>
                        )}
                        {onStartTaskSession && (
                          <button
                            type="button"
                            onClick={() => void onStartTaskSession(task)}
                            title="Start task session"
                            aria-label={`Start ${task.title}`}
                            className="p-2 rounded-lg text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 transition-colors cursor-pointer"
                          >
                            <Play className="w-4 h-4" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            onOpenRescheduleModal
                              ? onOpenRescheduleModal(task)
                              : onRescheduleTask(task, nextDayFor(task.dayDate))
                          }
                          title={onOpenRescheduleModal ? 'Reschedule time slot' : 'Shift to next day'}
                          aria-label={`Reschedule ${task.title}`}
                          className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                        >
                          <CalendarArrowUp className="w-4 h-4" />
                        </button>
                        {onMoveToNextDay && (
                          <button
                            type="button"
                            onClick={() => void onMoveToNextDay(task)}
                            title="Move to next day (with validation)"
                            aria-label={`Move ${task.title} to next day`}
                            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                          >
                            <ArrowRight className="w-4 h-4" />
                          </button>
                        )}
                        {onOpenSwapPicker && (
                          <button
                            type="button"
                            onClick={() => onOpenSwapPicker(task)}
                            title="Swap or switch with another task / backlog"
                            aria-label={`Swap ${task.title}`}
                            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                          >
                            <ArrowLeftRight className="w-4 h-4" />
                          </button>
                        )}
                        {onSendToBacklog && (
                          <button
                            type="button"
                            onClick={() => void onSendToBacklog(task)}
                            title="Move to backlog (unschedule without deleting)"
                            aria-label={`Send ${task.title} to backlog`}
                            className="p-2 rounded-lg text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                          >
                            <Archive className="w-4 h-4" />
                          </button>
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => onDeleteTask(task.id)}
                      title="Delete task"
                      aria-label={`Delete ${task.title}`}
                      className="p-2 rounded-lg text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Unscheduled Tasks Queue */}
      {unscheduledTasks.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <button
            type="button"
            onClick={() => setShowUnscheduled((v) => !v)}
            className="w-full px-4 py-3 sm:px-5 flex items-center justify-between gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer"
          >
            <span>{t('week.unscheduledHeading', { count: unscheduledTasks.length })}</span>
            {showUnscheduled ? (
              <ChevronUp className="w-4 h-4 text-slate-500 shrink-0" />
            ) : (
              <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" />
            )}
          </button>

          {showUnscheduled && (
            <div className="divide-y divide-slate-200 dark:divide-slate-800 border-t border-slate-200 dark:border-slate-800">
              {unscheduledTasks.map((ut) => (
                <div
                  key={ut.id}
                  className="px-4 py-3 sm:px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-sm font-medium text-slate-900 dark:text-slate-100 break-words [word-break:normal]">
                      {ut.title}
                    </p>
                    <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                      <span className="font-sans">{getTranslatedCategoryLabel(ut.category, t)}</span>
                      <span>·</span>
                      <span>{formatMinutes(ut.estimatedMinutes)}</span>
                      {ut.plannedUnits > 0 && (
                        <>
                          <span>·</span>
                          <span>
                            {ut.plannedUnits} {ut.unitLabel}
                          </span>
                        </>
                      )}
                      {ut.priority && (
                        <>
                          <span>·</span>
                          <span className="font-sans capitalize">
                            {t(
                              ut.priority === 'critical'
                                ? 'week.priorityCritical'
                                : ut.priority === 'high'
                                ? 'week.priorityHigh'
                                : ut.priority === 'medium'
                                ? 'week.priorityMedium'
                                : 'week.priorityLow'
                            )}
                          </span>
                        </>
                      )}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {onOpenTaskDetail && (
                      <button
                        type="button"
                        onClick={() => onOpenTaskDetail(ut)}
                        className="min-h-[36px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        {t('app.edit')}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        void (onDropTaskToDay
                          ? onDropTaskToDay(ut, activeSelectedDay)
                          : onRescheduleTask(ut, activeSelectedDay))
                      }
                      className="min-h-[36px] px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer whitespace-nowrap"
                    >
                      {t('week.scheduleOnDay', { day: formatDayShort(activeSelectedDay).weekday })}
                    </button>
                    {onOpenSwapPicker && (
                      <button
                        type="button"
                        onClick={() => onOpenSwapPicker(ut)}
                        className="min-h-[36px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        {t('week.switchSlot')}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 7-Day Productivity Score Trend */}
      <WeeklyProductivityChart todayDate={todayDate} tasks={tasks} />

      {/* Weekly Target Quota Table (Responsive card list on mobile; full table preserved on md+) */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-4 py-3.5 sm:px-5 sm:py-4 border-b border-slate-200 dark:border-slate-800">
          <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            {t('week.quotaTitle')}
          </h3>
        </div>
        {weeklyTargetPacing.length === 0 ? (
          <div className="p-6 text-sm text-slate-500 dark:text-slate-400">
            {t('week.noActiveTargets')}
          </div>
        ) : (
          <>
            {/* Mobile Compact Card List (md:hidden) */}
            <div className="md:hidden divide-y divide-slate-200 dark:divide-slate-800">
              {weeklyTargetPacing.map(({ target, weeklyNeed, scheduledThisWeek, doneThisWeek }) => (
                <div key={target.id} className="p-4 space-y-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-slate-900 dark:text-slate-100 break-words [word-break:normal]">
                      {target.title}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {getTranslatedCategoryLabel(target.category, t)}
                    </p>
                  </div>
                  <div className="grid grid-cols-3 gap-2 pt-1 text-xs">
                    <div className="min-w-0">
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('week.quotaCol')}</p>
                      <p className="font-mono tabular-nums font-medium text-slate-700 dark:text-slate-300">
                        {weeklyNeed} {target.unitLabel}
                      </p>
                    </div>
                    <div className="min-w-0">
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('week.scheduledCol')}</p>
                      <p className="font-mono tabular-nums font-medium text-slate-700 dark:text-slate-300">
                        {scheduledThisWeek} {target.unitLabel}
                      </p>
                    </div>
                    <div className="min-w-0">
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('week.doneCol')}</p>
                      <p className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                        {doneThisWeek} {target.unitLabel}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Desktop Table (Preserved for md+ viewports) */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-5">{t('week.targetCol')}</th>
                    <th className="py-3 px-4 text-right">{t('week.weeklyQuotaCol')}</th>
                    <th className="py-3 px-4 text-right">{t('week.scheduledCol')}</th>
                    <th className="py-3 px-5 text-right">{t('week.doneThisWeekCol')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                  {weeklyTargetPacing.map(({ target, weeklyNeed, scheduledThisWeek, doneThisWeek }) => (
                    <tr
                      key={target.id}
                      className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="py-3 px-5">
                        <p className="font-medium text-slate-900 dark:text-slate-100">{target.title}</p>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          {getTranslatedCategoryLabel(target.category, t)}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {weeklyNeed} {target.unitLabel}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {scheduledThisWeek} {target.unitLabel}
                      </td>
                      <td className="py-3 px-5 text-right font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                        {doneThisWeek} {target.unitLabel}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function totalMinutesSafe(mins: number): number {
  return Number.isFinite(mins) ? mins : 0;
}
