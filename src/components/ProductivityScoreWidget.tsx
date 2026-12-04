import { useMemo, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { DailyTask } from '../types';
import { useI18n } from '../i18n';

interface ProductivityScoreWidgetProps {
  todayDate: string;
  tasks: DailyTask[];
  onRescheduleToToday: (task: DailyTask, newDayDate: string) => Promise<void>;
}

export function ProductivityScoreWidget({
  todayDate,
  tasks,
  onRescheduleToToday,
}: ProductivityScoreWidgetProps) {
  const { t } = useI18n();
  const [pullingOverdue, setPullingOverdue] = useState(false);

  const stats = useMemo(() => {
    const todayTasks = tasks.filter((tItem) => tItem.dayDate === todayDate);
    const todayDone = todayTasks.filter((tItem) => tItem.isDone).length;
    const todayTotal = todayTasks.length;
    const overdueTasks = tasks.filter((tItem) => tItem.dayDate < todayDate && !tItem.isDone);
    const overdueCount = overdueTasks.length;
    const totalCompletedAllTime = tasks.filter((tItem) => tItem.isDone).length;

    const denominator = todayTotal + overdueCount;
    const hasData = denominator > 0;
    const score = hasData ? Math.round((todayDone / denominator) * 100) : 0;

    let statusLabel = t('prodScore.noTasks');
    let strokeClass = 'stroke-slate-300 dark:stroke-slate-700';
    let statusTextClass = 'text-slate-500 dark:text-slate-400';

    if (hasData) {
      if (score >= 75) {
        statusLabel = t('prodScore.highEff');
        strokeClass = 'stroke-green-600 dark:stroke-green-500';
        statusTextClass = 'text-green-600 dark:text-green-400';
      } else if (score >= 40) {
        statusLabel = t('prodScore.steadyPace');
        strokeClass = 'stroke-blue-600 dark:stroke-blue-500';
        statusTextClass = 'text-blue-600 dark:text-blue-400';
      } else if (overdueCount > 0) {
        statusLabel = t('prodScore.overdueDrag');
        strokeClass = 'stroke-amber-600 dark:stroke-amber-500';
        statusTextClass = 'text-amber-600 dark:text-amber-400';
      } else {
        statusLabel = t('prodScore.readyToStart');
        strokeClass = 'stroke-slate-400 dark:stroke-slate-500';
        statusTextClass = 'text-slate-600 dark:text-slate-300';
      }
    }

    return {
      todayDone,
      todayTotal,
      overdueTasks,
      overdueCount,
      totalCompletedAllTime,
      hasData,
      score,
      statusLabel,
      strokeClass,
      statusTextClass,
    };
  }, [tasks, todayDate, t]);

  const handlePullOverdueToToday = async () => {
    if (stats.overdueTasks.length === 0) return;
    setPullingOverdue(true);
    try {
      for (const task of stats.overdueTasks) {
        await onRescheduleToToday(task, todayDate);
      }
    } finally {
      setPullingOverdue(false);
    }
  };

  // Semi-circular gauge geometry: radius = 56, circumference of half-circle = Math.PI * 56 ≈ 175.93
  const radius = 56;
  const arcLength = Math.PI * radius;
  const dashOffset = arcLength - (stats.score / 100) * arcLength;

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
        {/* Semi-circular Gauge */}
        <div className="flex items-center gap-5 shrink-0">
          <div className="relative w-36 h-20 flex items-end justify-center">
            <svg
              viewBox="0 0 140 80"
              className="w-full h-full overflow-visible"
              role="img"
              aria-label={t('prodScore.gaugeAria', {
                value: stats.hasData ? `${stats.score}%` : t('prodScore.notAvailable'),
              })}
            >
              {/* Track arc */}
              <path
                d="M 14 70 A 56 56 0 0 1 126 70"
                fill="none"
                strokeWidth="10"
                strokeLinecap="round"
                className="stroke-slate-100 dark:stroke-slate-800"
              />
              {/* Progress arc */}
              <path
                d="M 14 70 A 56 56 0 0 1 126 70"
                fill="none"
                strokeWidth="10"
                strokeLinecap="round"
                strokeDasharray={arcLength}
                strokeDashoffset={dashOffset}
                className={`${stats.strokeClass} transition-[stroke-dashoffset] duration-300 ease-out`}
              />
            </svg>
            <div className="absolute bottom-0 inset-x-0 text-center">
              <span className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100">
                {stats.hasData ? `${stats.score}%` : '—'}
              </span>
            </div>
          </div>

          <div className="space-y-1">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              {t('prodScore.title')}
            </p>
            <p className={`text-sm font-semibold ${stats.statusTextClass}`}>
              {stats.statusLabel}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t('prodScore.subtitle')}
            </p>
          </div>
        </div>

        {/* Efficiency Breakdown */}
        <div className="flex-1 grid grid-cols-3 gap-4 border-t md:border-t-0 md:border-l border-slate-200 dark:border-slate-800 pt-4 md:pt-0 md:pl-6">
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t('prodScore.completedToday')}</p>
            <p className="mt-1 font-mono tabular-nums text-base font-semibold text-slate-900 dark:text-slate-100">
              {stats.todayDone} / {stats.todayTotal}
            </p>
          </div>
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t('prodScore.overdueTasks')}</p>
            <p
              className={`mt-1 font-mono tabular-nums text-base font-semibold ${
                stats.overdueCount > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {stats.overdueCount}
            </p>
          </div>
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t('prodScore.totalCompleted')}</p>
            <p className="mt-1 font-mono tabular-nums text-base font-semibold text-slate-900 dark:text-slate-100">
              {stats.totalCompletedAllTime}
            </p>
          </div>
        </div>

        {stats.overdueCount > 0 && (
          <div className="shrink-0">
            <button
              type="button"
              onClick={handlePullOverdueToToday}
              disabled={pullingOverdue}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950/70 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60"
            >
              <span>
                {pullingOverdue
                  ? t('app.movingBtn')
                  : t('prodScore.moveOverdueBtn', { count: stats.overdueCount })}
              </span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
