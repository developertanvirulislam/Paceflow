import { useMemo, useState } from 'react';
import { ArrowRight, Calendar, Minus, Pause, Pencil, Play, Plus, Trash2, Wand2 } from 'lucide-react';
import {
  type AvailabilityMode,
  computeDailyCapacitySchedule,
} from '../../shared/capacityEngine';
import { formatPreferenceSummary } from '../../shared/schedulingPreferences';
import { getTranslatedCategoryLabel, useI18n, type TranslationKey } from '../i18n';
import {
  type CalendarBusyBlockInput,
  type ClassRoutine,
  type ClassScheduleException,
  DailyTask,
  EnvironmentCategory,
  MonthlyTarget,
  type SleepOverride,
  type SleepScheduleDay,
  TargetCategory,
} from '../types';
import {
  computeDailyPace,
  formatMinutes,
  getDaysInMonth,
  getDaysRemainingInMonth,
  getDhakaTodayDate,
  getMonthLabel,
} from '../utils/dateUtils';
import { getEnvironmentStyle } from '../utils/environmentStyles';
import { Milestones } from './Milestones';
import { MonthlyCompletionChart } from './MonthlyCompletionChart';

interface MonthlyViewProps {
  todayDate?: string;
  monthKey: string;
  targets: MonthlyTarget[];
  tasks?: DailyTask[];
  dailyCapacityMinutes?: number;
  weekendCapacityMinutes?: number;
  availabilityMode?: AvailabilityMode;
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  externalBusyBlocks?: CalendarBusyBlockInput[];
  environmentCategories?: EnvironmentCategory[];
  loading: boolean;
  onAddTarget: () => void;
  onEditTarget: (target: MonthlyTarget) => void;
  onAdjustProgress: (target: MonthlyTarget, delta: number) => Promise<void>;
  onTogglePause: (target: MonthlyTarget) => Promise<void>;
  onToggleGate?: (
    target: MonthlyTarget,
    gate: 'practiceCompleted' | 'assignmentCompleted',
    value: boolean
  ) => Promise<void>;
  onCarryOverToNextMonth?: (target: MonthlyTarget, nextMonthKey: string) => Promise<string | null | void>;
  onDeleteTarget: (targetId: string) => Promise<void>;
  onSeedStarters: () => Promise<void>;
  onOpenAIPlanner: () => void;
  onOpenCustomWorkload?: (dayDate: string) => void;
}

function getNextMonthKey(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  if (!y || !m) return monthKey;
  if (m === 12) return `${y + 1}-01`;
  return `${y}-${String(m + 1).padStart(2, '0')}`;
}

const FILTER_OPTIONS: Array<{ value: 'all' | TargetCategory; labelKey: TranslationKey }> = [
  { value: 'all', labelKey: 'month.filterAll' },
  { value: 'reading', labelKey: 'month.filterReading' },
  { value: 'skills', labelKey: 'month.filterSkills' },
  { value: 'business', labelKey: 'month.filterBusiness' },
  { value: 'civic', labelKey: 'month.filterCivic' },
  { value: 'personal', labelKey: 'month.filterPersonal' },
];

export function MonthlyView({
  todayDate,
  monthKey,
  targets,
  tasks = [],
  dailyCapacityMinutes = 240,
  weekendCapacityMinutes = 300,
  availabilityMode = 'focus_budget',
  classRoutines = [],
  classExceptions = [],
  sleepSchedules = [],
  sleepOverrides = [],
  externalBusyBlocks = [],
  environmentCategories = [],
  loading,
  onAddTarget,
  onEditTarget,
  onAdjustProgress,
  onTogglePause,
  onToggleGate,
  onCarryOverToNextMonth,
  onDeleteTarget,
  onSeedStarters,
  onOpenAIPlanner,
  onOpenCustomWorkload,
}: MonthlyViewProps) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<'all' | TargetCategory>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [seeding, setSeeding] = useState(false);
  const [gateErrorById, setGateErrorById] = useState<Record<string, string>>({});
  const targetTitleById = useMemo(
    () => new Map(targets.map((t) => [t.id, t.title])),
    [targets]
  );
  const [rollingOverId, setRollingOverId] = useState<string | null>(null);
  const nextMonthKey = useMemo(() => getNextMonthKey(monthKey), [monthKey]);
  const resolvedToday = todayDate || getDhakaTodayDate();
  const [quickDate, setQuickDate] = useState<string>(() =>
    resolvedToday.startsWith(monthKey) ? resolvedToday : `${monthKey}-01`
  );

  const daysRemaining = useMemo(
    () => getDaysRemainingInMonth(resolvedToday, monthKey),
    [resolvedToday, monthKey]
  );
  const totalDaysInMonth = useMemo(() => getDaysInMonth(monthKey), [monthKey]);

  const monthTargets = useMemo(() => {
    return targets
      .filter((t) => t.monthKey === monthKey)
      .filter((t) => (filter === 'all' ? true : t.category === filter));
  }, [targets, monthKey, filter]);

  const allMonthTargets = useMemo(
    () => targets.filter((t) => t.monthKey === monthKey),
    [targets, monthKey]
  );

  const backlogCount = useMemo(
    () => tasks.filter((t) => t.status === 'unscheduled' && !t.isDone).length,
    [tasks]
  );

  const weeklyWorkloadBuckets = useMemo(() => {
    const scheduledTasks = tasks.filter(
      (t) =>
        t.monthKey === monthKey &&
        t.status !== 'unscheduled' &&
        t.status !== 'cancelled'
    );
    const allMonthDates: string[] = [];
    for (let d = 1; d <= totalDaysInMonth; d++) {
      allMonthDates.push(`${monthKey}-${String(d).padStart(2, '0')}`);
    }
    const monthCapacityMap = computeDailyCapacitySchedule({
      dates: allMonthDates,
      availabilityMode,
      availableMinutes: dailyCapacityMinutes,
      weekendMinutes: weekendCapacityMinutes,
      classRoutines,
      classExceptions,
      externalBusyBlocks,
      sleepSchedules,
      sleepOverrides,
    });

    const buckets: Array<{
      weekIndex: number;
      label: string;
      daysCount: number;
      scheduledMinutes: number;
      doneMinutes: number;
      estimatedCapacityMinutes: number;
      taskCount: number;
    }> = [];

    for (let startDay = 1, weekIdx = 1; startDay <= totalDaysInMonth; startDay += 7, weekIdx++) {
      const endDay = Math.min(totalDaysInMonth, startDay + 6);
      let cap = 0;
      const dateSet = new Set<string>();
      for (let d = startDay; d <= endDay; d++) {
        const iso = `${monthKey}-${String(d).padStart(2, '0')}`;
        dateSet.add(iso);
        cap += monthCapacityMap.get(iso)?.availableCapacityMinutes ?? dailyCapacityMinutes;
      }
      const weekTasks = scheduledTasks.filter((t) => dateSet.has(t.dayDate));
      const scheduledMinutes = weekTasks.reduce((s, t) => s + t.estimatedMinutes, 0);
      const doneMinutes = weekTasks
        .filter((t) => t.isDone)
        .reduce((s, t) => s + t.estimatedMinutes, 0);
      buckets.push({
        weekIndex: weekIdx,
        label: t('month.weekLabel', {
          index: weekIdx,
          start: String(startDay).padStart(2, '0'),
          end: String(endDay).padStart(2, '0'),
        }),
        daysCount: endDay - startDay + 1,
        scheduledMinutes,
        doneMinutes,
        estimatedCapacityMinutes: cap,
        taskCount: weekTasks.length,
      });
    }
    return buckets;
  }, [
    tasks,
    monthKey,
    totalDaysInMonth,
    availabilityMode,
    dailyCapacityMinutes,
    weekendCapacityMinutes,
    classRoutines,
    classExceptions,
    externalBusyBlocks,
    sleepSchedules,
    sleepOverrides,
    t,
  ]);

  const summary = useMemo(() => {
    const active = allMonthTargets.filter((t) => !t.paused);
    const completedCount = active.filter(
      (t) =>
        t.completedUnits >= t.totalUnits &&
        !(t.requiresPractice && !t.practiceCompleted) &&
        !(t.hasAssignment && !t.assignmentCompleted)
    ).length;
    const avgPct =
      active.length === 0
        ? 0
        : Math.round(
            active.reduce((acc, t) => acc + Math.min(1, t.completedUnits / t.totalUnits), 0) /
              active.length *
              100
          );
    return { total: allMonthTargets.length, activeCount: active.length, completedCount, avgPct };
  }, [allMonthTargets]);

  const handleSeed = async () => {
    setSeeding(true);
    try {
      await onSeedStarters();
    } finally {
      setSeeding(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-20 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
        <div className="h-64 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 lg:grid-cols-4 border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        <div className="p-4 sm:p-5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">{t('month.activeMonth')}</p>
          <p className="mt-1 font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
            {getMonthLabel(monthKey)}
          </p>
        </div>
        <div className="p-4 sm:p-5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">{t('month.overallCompletion')}</p>
          <p className="mt-1 font-mono tabular-nums text-lg font-semibold text-slate-900 dark:text-slate-100">
            {summary.avgPct}%
          </p>
        </div>
        <div className="p-4 sm:p-5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">{t('month.targetsFinished')}</p>
          <p className="mt-1 font-mono tabular-nums text-lg font-semibold text-slate-900 dark:text-slate-100">
            {summary.completedCount} / {summary.total}
          </p>
        </div>
        <div className="p-4 sm:p-5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">{t('month.daysLeftInMonth')}</p>
          <p className="mt-1 font-mono tabular-nums text-lg font-semibold text-slate-900 dark:text-slate-100">
            {t('month.daysCount', { count: daysRemaining })}
          </p>
        </div>
      </div>

      {allMonthTargets.length > 0 && (
        <MonthlyCompletionChart
          targets={allMonthTargets}
          activeFilter={filter}
          onSelectCategory={setFilter}
        />
      )}

      {/* Monthly Workload Overview & Week-by-Week Pacing */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              {t('month.workloadOverviewTitle')}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {t('month.workloadOverviewDesc', { month: getMonthLabel(monthKey) })}
              {backlogCount > 0 ? ` · ${t('month.unscheduledBacklogCount', { count: backlogCount })}` : ''}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {onOpenCustomWorkload && (
              <div className="flex items-center gap-1.5">
                <div className="relative flex items-center">
                  <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 pointer-events-none" />
                  <input
                    type="date"
                    value={quickDate}
                    min={`${monthKey}-01`}
                    max={`${monthKey}-${String(totalDaysInMonth).padStart(2, '0')}`}
                    onChange={(e) => setQuickDate(e.target.value)}
                    aria-label="Pick date in month for custom workload"
                    className="pl-8 pr-2.5 py-1.5 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => onOpenCustomWorkload(quickDate || `${monthKey}-01`)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('month.addWorkload')}</span>
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={onOpenAIPlanner}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Wand2 className="w-3.5 h-3.5" />
              <span>{t('month.planFullMonthAi')}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
          {weeklyWorkloadBuckets.map((wk) => {
            const util =
              wk.estimatedCapacityMinutes > 0
                ? Math.min(100, Math.round((wk.scheduledMinutes / wk.estimatedCapacityMinutes) * 100))
                : 0;
            return (
              <div
                key={wk.weekIndex}
                className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-slate-800 dark:text-slate-200">{wk.label}</span>
                  <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {util}%
                  </span>
                </div>
                <div className="h-1.5 w-full rounded-sm bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full rounded-sm ${
                      util >= 90 ? 'bg-amber-500' : 'bg-blue-600'
                    }`}
                    style={{ width: `${util}%` }}
                  />
                </div>
                <p className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {formatMinutes(wk.scheduledMinutes)} / {formatMinutes(wk.estimatedCapacityMinutes)} ·{' '}
                  {t('app.tasksCount', { count: wk.taskCount })}
                </p>
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
          {FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setFilter(opt.value)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                filter === opt.value
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              {t(opt.labelKey)}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {allMonthTargets.length > 0 && (
            <button
              type="button"
              onClick={onOpenAIPlanner}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {t('month.autoDistributeAi')}
            </button>
          )}
          <button
            type="button"
            onClick={onAddTarget}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t('month.addTarget')}</span>
          </button>
        </div>
      </div>

      {allMonthTargets.length === 0 ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 sm:p-12 text-center space-y-4">
          <div className="max-w-md mx-auto space-y-2">
            <h3 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
              {t('month.noTargetsForMonth', { month: getMonthLabel(monthKey) })}
            </h3>
            <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
              {t('month.noTargetsPrompt')}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <button
              type="button"
              onClick={handleSeed}
              disabled={seeding}
              className="px-4 py-2.5 text-sm font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap"
            >
              {seeding ? t('month.loadingPlan') : t('month.loadStarterPlan')}
            </button>
            <button
              type="button"
              onClick={onAddTarget}
              className="px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
            >
              {t('month.createCustomTarget')}
            </button>
          </div>
        </div>
      ) : monthTargets.length === 0 ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 text-center">
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {t('month.noTargetsInCategory', { month: getMonthLabel(monthKey) })}
          </p>
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-200 dark:divide-slate-800">
          {monthTargets.map((target) => {
            const pct = Math.min(100, Math.round((target.completedUnits / target.totalUnits) * 100));
            const remaining = Math.max(0, target.totalUnits - target.completedUnits);
            const dailyPace = computeDailyPace(target.totalUnits, target.completedUnits, daysRemaining);
            const pendingPractice = Boolean(target.requiresPractice && !target.practiceCompleted);
            const pendingAssignment = Boolean(target.hasAssignment && !target.assignmentCompleted);
            const hasPendingGates = pendingPractice || pendingAssignment;
            const isComplete = remaining === 0 && !hasPendingGates;
            const alreadyCarriedOver = targets.some(
              (t) => t.monthKey === nextMonthKey && t.carriedOverTargetId === target.id
            );
            const quickStep = target.totalUnits >= 200 ? 25 : target.totalUnits >= 20 ? 1 : 1;

            return (
              <div
                key={target.id}
                className={`p-5 sm:p-6 transition-colors ${
                  target.paused ? 'opacity-65' : ''
                }`}
              >
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                      {(() => {
                        const envCat = target.environmentCategoryId
                          ? environmentCategories.find((c) => c.id === target.environmentCategoryId)
                          : undefined;
                        const envStyle = getEnvironmentStyle(envCat?.color);
                        return envCat ? (
                          <span className={`inline-flex items-center gap-1.5 ${envStyle.textClass}`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${envStyle.dotClass}`} />
                            <span>{envCat.name}</span>
                          </span>
                        ) : (
                          <span>{getTranslatedCategoryLabel(target.category, t)}</span>
                        );
                      })()}
                      <span aria-hidden="true">·</span>
                      <span className="capitalize">
                        {t(
                          target.priority === 'critical'
                            ? 'week.priorityCritical'
                            : target.priority === 'high'
                            ? 'week.priorityHigh'
                            : target.priority === 'medium'
                            ? 'week.priorityMedium'
                            : 'week.priorityLow'
                        )}
                      </span>
                      {target.difficultyLevel && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="capitalize">{target.difficultyLevel}</span>
                        </>
                      )}
                      {target.dueDate && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">{t('month.duePrefix', { date: target.dueDate })}</span>
                        </>
                      )}
                      {target.carriedOverFromMonth && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono">{t('month.carriedFrom', { month: target.carriedOverFromMonth })}</span>
                        </>
                      )}
                      {(target.schedulingPreferences || target.selectedDays?.length) && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-slate-600 dark:text-slate-300">
                            {formatPreferenceSummary(
                              target.schedulingPreferences ?? {
                                workFrequency: 'selected_days',
                                selectedDays: target.selectedDays,
                              },
                              targetTitleById
                            )}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span
                        className={
                          isComplete
                            ? 'text-green-600 dark:text-green-400 font-medium'
                            : hasPendingGates && remaining === 0
                            ? 'text-amber-600 dark:text-amber-400 font-medium'
                            : target.paused
                            ? 'text-amber-600 dark:text-amber-400 font-medium'
                            : 'text-slate-600 dark:text-slate-300'
                        }
                      >
                        {isComplete
                          ? t('month.statusCompleted')
                          : hasPendingGates && remaining === 0
                          ? t('month.gatesPending')
                          : target.paused
                          ? t('month.statusPaused')
                          : t('month.statusActive')}
                      </span>
                    </div>

                    <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {target.title}
                    </h3>

                    {target.notes && (
                      <p className="text-xs text-slate-500 dark:text-slate-400 line-clamp-2 max-w-2xl">
                        {target.notes}
                      </p>
                    )}

                    {(target.requiresPractice || target.hasAssignment || target.learningStrategy) && (
                      <div className="flex flex-wrap items-center gap-3 pt-1 text-xs">
                        {target.requiresPractice && (
                          <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-300">
                            <input
                              type="checkbox"
                              checked={Boolean(target.practiceCompleted)}
                              onChange={(e) => {
                                setGateErrorById((prev) => ({ ...prev, [target.id]: '' }));
                                void onToggleGate?.(
                                  target,
                                  'practiceCompleted',
                                  e.target.checked
                                );
                              }}
                              className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700"
                            />
                            <span>
                              {t('month.practiceGateStatus', {
                                status: target.practiceCompleted ? t('month.gateDone') : t('month.gateRequired'),
                              })}
                            </span>
                          </label>
                        )}
                        {target.hasAssignment && (
                          <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-300">
                            <input
                              type="checkbox"
                              checked={Boolean(target.assignmentCompleted)}
                              onChange={(e) => {
                                setGateErrorById((prev) => ({ ...prev, [target.id]: '' }));
                                void onToggleGate?.(
                                  target,
                                  'assignmentCompleted',
                                  e.target.checked
                                );
                              }}
                              className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700"
                            />
                            <span>
                              {t('month.assignmentGateStatus', {
                                status: target.assignmentCompleted ? t('month.gateDone') : t('month.gateRequired'),
                              })}
                              {target.assignmentDeadline ? ` (${target.assignmentDeadline})` : ''}
                            </span>
                          </label>
                        )}
                        {target.learningStrategy && (
                          <span className="text-[11px] text-slate-500 dark:text-slate-400">
                            {t('month.strategyPrefix', { strategy: target.learningStrategy })}
                          </span>
                        )}
                      </div>
                    )}

                    {gateErrorById[target.id] && (
                      <p className="text-xs text-amber-700 dark:text-amber-300">
                        {gateErrorById[target.id]}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <div className="flex items-center border border-slate-200 dark:border-slate-700 rounded-lg overflow-hidden">
                      <button
                        type="button"
                        onClick={() => {
                          setGateErrorById((prev) => ({ ...prev, [target.id]: '' }));
                          void onAdjustProgress(target, -quickStep);
                        }}
                        disabled={target.completedUnits <= 0}
                        className="px-2.5 py-2 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors cursor-pointer"
                        aria-label={`Decrease ${target.title} by ${quickStep}`}
                      >
                        <Minus className="w-3.5 h-3.5" />
                      </button>
                      <span className="px-3 py-1.5 font-mono tabular-nums text-xs font-medium text-slate-900 dark:text-slate-100 border-x border-slate-200 dark:border-slate-700">
                        {target.completedUnits} / {target.totalUnits} {target.unitLabel}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setGateErrorById((prev) => ({ ...prev, [target.id]: '' }));
                          void onAdjustProgress(target, quickStep).catch((err: unknown) => {
                            setGateErrorById((prev) => ({
                              ...prev,
                              [target.id]:
                                err instanceof Error
                                  ? err.message
                                  : 'Complete required gates first.',
                            }));
                          });
                        }}
                        disabled={target.completedUnits >= target.totalUnits}
                        className="px-2.5 py-2 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors cursor-pointer"
                        aria-label={`Increase ${target.title} by ${quickStep}`}
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {remaining > 0 && onCarryOverToNextMonth && (
                      <button
                        type="button"
                        disabled={alreadyCarriedOver || rollingOverId === target.id}
                        onClick={async () => {
                          setRollingOverId(target.id);
                          setGateErrorById((prev) => ({ ...prev, [target.id]: '' }));
                          try {
                            await onCarryOverToNextMonth(target, nextMonthKey);
                          } catch (err: unknown) {
                            setGateErrorById((prev) => ({
                              ...prev,
                              [target.id]:
                                err instanceof Error ? err.message : 'Rollover failed.',
                            }));
                          } finally {
                            setRollingOverId(null);
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
                        title={`Carry remaining ${remaining} ${target.unitLabel} into ${nextMonthKey}`}
                      >
                        <ArrowRight className="w-3 h-3" />
                        <span>
                          {alreadyCarriedOver
                            ? t('month.carriedTo', { month: nextMonthKey })
                            : rollingOverId === target.id
                            ? t('month.carrying')
                            : t('month.carryTo', { month: nextMonthKey })}
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onEditTarget(target)}
                      className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                      aria-label={`Edit ${target.title}`}
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => onTogglePause(target)}
                      className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                      aria-label={target.paused ? `Resume ${target.title}` : `Pause ${target.title}`}
                    >
                      {target.paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                    </button>

                    {confirmDeleteId === target.id ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={async () => {
                            await onDeleteTarget(target.id);
                            setConfirmDeleteId(null);
                          }}
                          className="px-2.5 py-1.5 text-xs font-medium rounded-lg bg-red-600 text-white hover:bg-red-700 transition-colors cursor-pointer whitespace-nowrap"
                        >
                          {t('app.confirm')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer whitespace-nowrap"
                        >
                          {t('app.cancel')}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(target.id)}
                        className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                        aria-label={`Delete ${target.title}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="mt-4 space-y-1.5">
                  <div className="h-1.5 w-full rounded-sm bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full transition-all duration-200 ${
                        isComplete ? 'bg-green-600' : 'bg-blue-600'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    <span>{t('month.pctComplete', { pct })}</span>
                    <span>
                      {isComplete
                        ? t('month.targetReached')
                        : remaining === 0 && hasPendingGates
                        ? t('month.unitsReachedGatesPending')
                        : t('month.remainingPace', { remaining, unit: target.unitLabel, pace: dailyPace })}
                    </span>
                  </div>
                  <Milestones
                    completedUnits={target.completedUnits}
                    totalUnits={target.totalUnits}
                    targetTitle={target.title}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
