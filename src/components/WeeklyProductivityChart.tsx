import { useMemo } from 'react';
import {
  CartesianGrid,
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

interface WeeklyProductivityChartProps {
  todayDate: string;
  tasks: DailyTask[];
}

interface TrendPoint {
  dayDate: string;
  shortLabel: string;
  fullLabel: string;
  score: number | null;
  doneCount: number;
  totalCount: number;
  overdueIncluded: number;
}

interface CustomTooltipProps {
  active?: boolean;
  payload?: Array<{
    payload?: TrendPoint;
  }>;
}

function TrendTooltip({ active, payload }: CustomTooltipProps) {
  const { t } = useI18n();
  if (!active || !payload || payload.length === 0 || !payload[0].payload) {
    return null;
  }
  const pt = payload[0].payload;
  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 shadow-sm text-xs">
      <p className="font-medium text-slate-900 dark:text-slate-100">{pt.fullLabel}</p>
      {pt.score === null ? (
        <p className="font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5">
          {t('chart.weeklyTrend.noTasks')}
        </p>
      ) : (
        <p className="font-mono tabular-nums text-slate-600 dark:text-slate-300 mt-0.5">
          {t('chart.weeklyTrend.tooltipScore', {
            score: pt.score,
            done: pt.doneCount,
            total: pt.totalCount,
          })}
          {pt.overdueIncluded > 0
            ? t('chart.weeklyTrend.overdueSuffix', { count: pt.overdueIncluded })
            : ''}
        </p>
      )}
    </div>
  );
}

export function WeeklyProductivityChart({
  todayDate,
  tasks,
}: WeeklyProductivityChartProps) {
  const { language, t, formatDate } = useI18n();
  const { points, avgScore, activeDaysCount, latestScore } = useMemo(() => {
    const [y, m, d] = todayDate.split('-').map(Number);
    const anchor = new Date(y, (m || 1) - 1, d || 1);
    const overdueCount = tasks.filter((tItem) => tItem.dayDate < todayDate && !tItem.isDone).length;

    const series: TrendPoint[] = [];
    for (let offset = -6; offset <= 0; offset++) {
      const dt = new Date(anchor);
      dt.setDate(anchor.getDate() + offset);
      const dayDate = formatLocalDate(dt);
      const info = formatDayShort(dayDate);

      const dayTasks = tasks.filter((tItem) => tItem.dayDate === dayDate);
      const doneCount = dayTasks.filter((tItem) => tItem.isDone).length;
      const totalCount = dayTasks.length;
      const overdueIncluded = dayDate === todayDate ? overdueCount : 0;
      const denominator = totalCount + overdueIncluded;

      const score =
        denominator > 0 ? Math.round((doneCount / denominator) * 100) : null;

      series.push({
        dayDate,
        shortLabel:
          language === 'bn'
            ? formatDate(dayDate, { weekday: 'short', day: 'numeric' })
            : `${info.weekday} ${info.dayNum}`,
        fullLabel:
          language === 'bn'
            ? formatDate(dayDate, { weekday: 'short', month: 'short', day: 'numeric' })
            : info.label,
        score,
        doneCount,
        totalCount,
        overdueIncluded,
      });
    }

    const scoredPoints = series.filter((p) => p.score !== null);
    const avg =
      scoredPoints.length > 0
        ? Math.round(
            scoredPoints.reduce((sum, p) => sum + (p.score ?? 0), 0) / scoredPoints.length
          )
        : null;
    const todayPt = series[series.length - 1];

    return {
      points: series,
      avgScore: avg,
      activeDaysCount: scoredPoints.length,
      latestScore: todayPt?.score ?? null,
    };
  }, [tasks, todayDate, language, formatDate]);

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            {t('chart.weeklyTrend.title')}
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {t('chart.weeklyTrend.subtitle')}
          </p>
        </div>

        <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300 shrink-0">
          <span>
            {t('chart.weeklyTrend.avg7d')}{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {avgScore !== null ? `${avgScore}%` : '—'}
            </strong>
          </span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
            ·
          </span>
          <span>
            {t('chart.weeklyTrend.today')}{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {latestScore !== null ? `${latestScore}%` : '—'}
            </strong>
          </span>
        </div>
      </div>

      {activeDaysCount === 0 ? (
        <div className="h-[190px] flex items-center justify-center rounded-lg border border-dashed border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
          {t('chart.weeklyTrend.empty')}
        </div>
      ) : (
        <div className="h-[210px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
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
                domain={[0, 100]}
                ticks={[0, 25, 50, 75, 100]}
                tickFormatter={(v) => `${v}%`}
                tick={{ fontSize: 11, fill: '#64748B' }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip content={<TrendTooltip />} />
              <Line
                type="monotone"
                dataKey="score"
                stroke="#2563EB"
                strokeWidth={2.5}
                connectNulls={true}
                dot={{ r: 4, fill: '#2563EB', strokeWidth: 2, stroke: '#FFFFFF' }}
                activeDot={{ r: 6, fill: '#2563EB', strokeWidth: 2, stroke: '#FFFFFF' }}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
