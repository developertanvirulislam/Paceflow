import { useMemo } from 'react';
import { AlertCircle, CalendarArrowUp, Check, Clock, Flame, Layers, Sparkles } from 'lucide-react';
import { DailyTask, MonthlyTarget } from '../types';
import { useWallClock } from '../hooks/useWallClock';
import { formatTime12h, getTaskScheduledTime, isTaskOverdue } from '../utils/alarmUtils';
import { formatMinutes, getDaysInMonth, getDaysRemainingInMonth } from '../utils/dateUtils';
import {
  getTranslatedCategoryLabel,
  getTranslatedTimeBlockLabel,
  useI18n,
  type TranslationKey,
} from '../i18n';

interface PriorityMatrixProps {
  todayDate: string;
  monthKey: string;
  targets: MonthlyTarget[];
  tasks: DailyTask[];
  tomorrowDate: string;
  onToggleTask: (task: DailyTask) => Promise<void>;
  onRescheduleTask: (task: DailyTask, newDayDate: string) => Promise<void>;
}

type QuadrantKey = 'do_first' | 'schedule' | 'quick_wins' | 'defer';

interface QuadrantMeta {
  key: QuadrantKey;
  titleKey: TranslationKey;
  subtitleKey: TranslationKey;
  guidanceKey: TranslationKey;
  accentTextClass: string;
  icon: typeof Flame;
}

const QUADRANTS: QuadrantMeta[] = [
  {
    key: 'do_first',
    titleKey: 'matrix.do_first.title',
    subtitleKey: 'matrix.do_first.subtitle',
    guidanceKey: 'matrix.do_first.guidance',
    accentTextClass: 'text-red-600 dark:text-red-400',
    icon: Flame,
  },
  {
    key: 'schedule',
    titleKey: 'matrix.schedule.title',
    subtitleKey: 'matrix.schedule.subtitle',
    guidanceKey: 'matrix.schedule.guidance',
    accentTextClass: 'text-blue-600 dark:text-blue-400',
    icon: Layers,
  },
  {
    key: 'quick_wins',
    titleKey: 'matrix.quick_wins.title',
    subtitleKey: 'matrix.quick_wins.subtitle',
    guidanceKey: 'matrix.quick_wins.guidance',
    accentTextClass: 'text-amber-600 dark:text-amber-400',
    icon: Clock,
  },
  {
    key: 'defer',
    titleKey: 'matrix.defer.title',
    subtitleKey: 'matrix.defer.subtitle',
    guidanceKey: 'matrix.defer.guidance',
    accentTextClass: 'text-slate-600 dark:text-slate-400',
    icon: Sparkles,
  },
];

function parseMinutesFromHHMM(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 12 * 60;
  return h * 60 + m;
}

export function PriorityMatrix({
  todayDate,
  monthKey,
  targets,
  tasks,
  tomorrowDate,
  onToggleTask,
  onRescheduleTask,
}: PriorityMatrixProps) {
  const { t } = useI18n();
  const now = useWallClock();

  const grouped = useMemo(() => {
    const targetMap = new Map(targets.map((t) => [t.id, t]));
    const totalDays = getDaysInMonth(monthKey);
    const daysLeft = getDaysRemainingInMonth(now, monthKey);
    const expectedMonthRatio = Math.max(0.05, (totalDays - daysLeft + 1) / Math.max(1, totalDays));

    const nowMinutes = now.getHours() * 60 + now.getMinutes();

    const buckets: Record<QuadrantKey, Array<{ task: DailyTask; reason: string; isOverdue: boolean }>> = {
      do_first: [],
      schedule: [],
      quick_wins: [],
      defer: [],
    };

    for (const task of tasks) {
      const parent = targetMap.get(task.targetId);
      const isOverdue = isTaskOverdue(task, now);
      const schedHHMM = getTaskScheduledTime(task);
      const schedMinutes = parseMinutesFromHHMM(schedHHMM);

      const parentRatio = parent
        ? Math.min(1, parent.completedUnits / Math.max(1, parent.totalUnits))
        : 0.5;
      const isLagging = parent ? parentRatio < expectedMonthRatio * 0.75 : false;
      const isImportant =
        parent?.priority === 'high' ||
        isLagging ||
        (!parent && (task.category === 'reading' || task.category === 'skills' || task.category === 'business'));

      const dueSoon = schedMinutes <= nowMinutes + 180;
      const isUrgent =
        isOverdue ||
        task.timeBlock === 'morning' ||
        dueSoon ||
        (daysLeft <= 5 && parent ? parent.completedUnits < parent.totalUnits : false);

      let key: QuadrantKey;
      let reason: string;
      if (isImportant && isUrgent) {
        key = 'do_first';
        reason = isOverdue
          ? t('matrix.reason.overdueHigh')
          : parent?.priority === 'high'
          ? t('matrix.reason.highPrioritySoon')
          : t('matrix.reason.laggingSoon');
      } else if (isImportant && !isUrgent) {
        key = 'schedule';
        reason =
          parent?.priority === 'high'
            ? t('matrix.reason.highPriorityLater')
            : t('matrix.reason.steadyProgress');
      } else if (!isImportant && isUrgent) {
        key = 'quick_wins';
        reason = isOverdue ? t('matrix.reason.overdueRoutine') : t('matrix.reason.timeAnchored');
      } else {
        key = 'defer';
        reason = t('matrix.reason.flexible');
      }

      buckets[key].push({ task, reason, isOverdue });
    }

    for (const key of Object.keys(buckets) as QuadrantKey[]) {
      buckets[key].sort((a, b) => {
        if (a.task.isDone !== b.task.isDone) return a.task.isDone ? 1 : -1;
        return getTaskScheduledTime(a.task).localeCompare(getTaskScheduledTime(b.task));
      });
    }

    return buckets;
  }, [targets, tasks, monthKey, now, t]);

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      {QUADRANTS.map((quad) => {
        const Icon = quad.icon;
        const items = grouped[quad.key];
        const pendingCount = items.filter((i) => !i.task.isDone).length;

        return (
          <div
            key={quad.key}
            className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden flex flex-col"
          >
            <div className="px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Icon className={`w-4 h-4 shrink-0 ${quad.accentTextClass}`} />
                  <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {t(quad.titleKey)}
                  </h3>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  {t(quad.subtitleKey)} · {t(quad.guidanceKey)}
                </p>
              </div>
              <span className="font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400 shrink-0">
                {pendingCount}/{items.length}
              </span>
            </div>

            {items.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-slate-400 dark:text-slate-500">
                {t('matrix.emptyQuadrant')}
              </div>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-slate-800 flex-1">
                {items.map(({ task, reason, isOverdue }) => (
                  <div
                    key={task.id}
                    data-task-status={task.isDone ? 'done' : isOverdue ? 'overdue' : 'upcoming'}
                    className={`px-4 py-3 flex items-start justify-between gap-3 transition-colors ${
                      isOverdue
                        ? 'border-l-2 border-l-red-500/80 dark:border-l-red-500/70 bg-red-50/30 dark:bg-red-950/15 hover:bg-red-50/60 dark:hover:bg-red-950/25'
                        : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <button
                        type="button"
                        onClick={() => void onToggleTask(task)}
                        aria-label={
                          task.isDone
                            ? t('matrix.markPendingAria', { title: task.title })
                            : t('matrix.completeAria', { title: task.title })
                        }
                        className={`mt-0.5 w-5 h-5 rounded border flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
                          task.isDone
                            ? 'bg-green-600 border-green-600 text-white'
                            : isOverdue
                            ? 'border-red-300 dark:border-red-700/80 hover:border-red-500'
                            : 'border-slate-300 dark:border-slate-600 hover:border-slate-900 dark:hover:border-slate-400'
                        }`}
                      >
                        {task.isDone && <Check className="w-3 h-3 stroke-[2.5]" />}
                      </button>

                      <div className="min-w-0 flex-1">
                        <p
                          className={`text-sm font-medium leading-snug ${
                            task.isDone
                              ? 'line-through text-slate-400 dark:text-slate-500'
                              : 'text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {task.title}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5 flex flex-wrap items-center gap-1">
                          <span>{getTranslatedCategoryLabel(task.category, t)}</span>
                          <span>·</span>
                          <span
                            className={`inline-flex items-center gap-1 ${
                              isOverdue ? 'text-red-600 dark:text-red-400 font-medium' : ''
                            }`}
                          >
                            {isOverdue && (
                              <AlertCircle
                                className="w-3 h-3 shrink-0"
                                aria-label={t('matrix.overdueAria')}
                              />
                            )}
                            <span>{formatTime12h(getTaskScheduledTime(task))}</span>
                          </span>
                          <span>·</span>
                          <span>{formatMinutes(task.estimatedMinutes)}</span>
                          <span>·</span>
                          <span>{getTranslatedTimeBlockLabel(task.timeBlock, t)}</span>
                        </p>
                        <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5">
                          {reason}
                        </p>
                      </div>
                    </div>

                    {!task.isDone && quad.key === 'defer' && (
                      <button
                        type="button"
                        onClick={() => void onRescheduleTask(task, tomorrowDate)}
                        title={t('matrix.shiftTomorrowTitle')}
                        aria-label={t('matrix.shiftTomorrowAria', { title: task.title })}
                        className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
                      >
                        <CalendarArrowUp className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
