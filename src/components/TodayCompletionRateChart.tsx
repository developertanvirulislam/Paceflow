import { useMemo } from 'react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { DailyTask } from '../types';
import { formatDayShort, formatLocalDate } from '../utils/dateUtils';
import { useI18n } from '../i18n';

interface TodayCompletionRateChartProps {
  todayDate: string;
  tasks: DailyTask[];
}

interface DayCompletionPoint {
  dayDate: string;
  shortLabel: string;
  fullLabel: string;
  plannedCount: number;
  completedCount: number;
  completionRate: number | null;
  plannedBaseline: number;
}

interface ChartTooltipProps {
  active?: boolean;
  payload?: Array<{
    payload?: DayCompletionPoint;
  }>;
}

function CompletionChartTooltip({ active, payload }: ChartTooltipProps) {
  const { t } = useI18n();
  if (!active || !payload || payload.length === 0 || !payload[0].payload) {
    return null;
  }
  const pt = payload[0].payload;
  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 shadow-sm text-xs space-y-1">
      <p className="font-semibold text-slate-900 dark:text-slate-100">{pt.fullLabel}</p>
      <div className="font-mono tabular-nums space-y-0.5">
        <p className="text-blue-600 dark:text-blue-400">
          {t('chart.todayRate.tooltipRate', {
            value: pt.completionRate !== null ? `${pt.completionRate}%` : t('chart.todayRate.noTasks'),
          })}
        </p>
        <p className="text-emerald-600 dark:text-emerald-400">
          {t('chart.todayRate.tooltipDone', { count: pt.completedCount })}
        </p>
        <p className="text-slate-600 dark:text-slate-300">
          {t('chart.todayRate.tooltipPlanned', { count: pt.plannedCount })}
        </p>
      </div>
    </div>
  );
}

export function TodayCompletionRateChart({
  todayDate,
  tasks,
}: TodayCompletionRateChartProps) {
  const { language, t, formatDate } = useI18n();
  const { points, avgRate, totalDone7d, totalPlanned7d } = useMemo(() => {
    const [y, m, d] = todayDate.split('-').map(Number);
    const anchor = new Date(y, (m || 1) - 1, d || 1);

    const series: DayCompletionPoint[] = [];
    let sumDone = 0;
    let sumPlanned = 0;

    for (let offset = -6; offset <= 0; offset++) {
      const dt = new Date(anchor);
      dt.setDate(anchor.getDate() + offset);
      const dayDate = formatLocalDate(dt);
      const info = formatDayShort(dayDate);

      const dayTasks = tasks.filter((tItem) => tItem.dayDate === dayDate);
      const plannedCount = dayTasks.length;
      const completedCount = dayTasks.filter((tItem) => tItem.isDone).length;
      const completionRate =
        plannedCount > 0 ? Math.round((completedCount / plannedCount) * 100) : null;

      sumDone += completedCount;
      sumPlanned += plannedCount;

      const shortLabel =
        offset === 0
          ? t('customWork.todayBtn')
          : language === 'bn'
          ? formatDate(dayDate, { weekday: 'short', day: 'numeric' })
          : `${info.weekday} ${info.dayNum}`;
      const fullLabel =
        language === 'bn'
          ? formatDate(dayDate, { weekday: 'short', month: 'short', day: 'numeric' })
          : info.label;

      series.push({
        dayDate,
        shortLabel,
        fullLabel,
        plannedCount,
        completedCount,
        completionRate,
        plannedBaseline: plannedCount > 0 ? 100 : 0,
      });
    }

    const overallRate = sumPlanned > 0 ? Math.round((sumDone / sumPlanned) * 100) : null;

    return {
      points: series,
      avgRate: overallRate,
      totalDone7d: sumDone,
      totalPlanned7d: sumPlanned,
    };
  }, [tasks, todayDate, language, t, formatDate]);

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            {t('chart.todayRate.title')}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {t('chart.todayRate.subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300 shrink-0">
          <span>
            {t('chart.todayRate.rate7d')}{' '}
            <strong className="text-blue-600 dark:text-blue-400">
              {avgRate !== null ? `${avgRate}%` : '—'}
            </strong>
          </span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
            ·
          </span>
          <span>
            {t('chart.todayRate.donePrefix')}{' '}
            <strong className="text-emerald-600 dark:text-emerald-400">{totalDone7d}</strong> /{' '}
            <strong className="text-slate-900 dark:text-slate-100">{totalPlanned7d}</strong>{' '}
            {t('chart.todayRate.plannedSuffix')}
          </span>
        </div>
      </div>

      {totalPlanned7d === 0 ? (
        <div className="h-[190px] flex items-center justify-center rounded-lg border border-dashed border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 px-4 text-center">
          {t('chart.todayRate.empty')}
        </div>
      ) : (
        <div className="h-[220px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points} margin={{ top: 10, right: 12, left: -12, bottom: 0 }}>
              <CartesianGrid
                strokeDasharray="3 3"
                vertical={false}
                stroke="rgba(148, 163, 184, 0.22)"
              />
              <XAxis
                dataKey="shortLabel"
                tick={{ fontSize: 11, fill: '#64748B' }}
                axisLine={false}
                tickLine={false}
                dy={6}
              />
              <YAxis
                yAxisId="rate"
                domain={[0, 100]}
                ticks={[0, 25, 50, 75, 100]}
                tickFormatter={(v) => `${v}%`}
                tick={{ fontSize: 11, fill: '#64748B' }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                yAxisId="count"
                orientation="right"
                allowDecimals={false}
                tick={{ fontSize: 11, fill: '#94A3B8' }}
                axisLine={false}
                tickLine={false}
                width={32}
              />
              <Tooltip content={<CompletionChartTooltip />} />
              <Legend
                wrapperStyle={{ fontSize: '11px', paddingTop: '8px' }}
                iconType="circle"
                iconSize={8}
              />
              <Line
                yAxisId="rate"
                type="monotone"
                dataKey="completionRate"
                name={t('chart.todayRate.legendRate')}
                stroke="#2563EB"
                strokeWidth={2.5}
                connectNulls={true}
                dot={{ r: 4, fill: '#2563EB', strokeWidth: 2, stroke: '#FFFFFF' }}
                activeDot={{ r: 6, fill: '#2563EB', strokeWidth: 2, stroke: '#FFFFFF' }}
              />
              <Line
                yAxisId="count"
                type="monotone"
                dataKey="completedCount"
                name={t('chart.todayRate.legendDone')}
                stroke="#10B981"
                strokeWidth={2}
                dot={{ r: 3, fill: '#10B981', strokeWidth: 1.5, stroke: '#FFFFFF' }}
                activeDot={{ r: 5 }}
              />
              <Line
                yAxisId="count"
                type="monotone"
                dataKey="plannedCount"
                name={t('chart.todayRate.legendPlanned')}
                stroke="#64748B"
                strokeWidth={1.75}
                strokeDasharray="4 4"
                dot={{ r: 3, fill: '#64748B', strokeWidth: 1.5, stroke: '#FFFFFF' }}
                activeDot={{ r: 5 }}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
