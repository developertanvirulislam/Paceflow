import { useMemo } from 'react';
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts';
import { MonthlyTarget, TargetCategory } from '../types';
import { getTranslatedCategoryLabel, useI18n } from '../i18n';

const CATEGORY_COLORS: Record<TargetCategory, string> = {
  reading: '#2563EB',
  skills: '#0D9488',
  business: '#D97706',
  civic: '#4F46E5',
  personal: '#16A34A',
  health: '#0284C7',
};

const REMAINING_COLOR = 'rgba(148, 163, 184, 0.22)';

interface CategoryBreakdownItem {
  category: TargetCategory;
  label: string;
  color: string;
  targetCount: number;
  completionPct: number;
  ringShare: number;
}

interface RingDatum {
  name: string;
  value: number;
  color: string;
  isRemaining?: boolean;
  categoryCompletionPct?: number;
}

interface MonthlyCompletionChartProps {
  targets: MonthlyTarget[];
  activeFilter: 'all' | TargetCategory;
  onSelectCategory: (category: 'all' | TargetCategory) => void;
}

interface CustomTooltipProps {
  active?: boolean;
  payload?: Array<{
    payload?: RingDatum;
  }>;
}

function RingTooltip({ active, payload }: CustomTooltipProps) {
  const { t } = useI18n();
  if (!active || !payload || payload.length === 0 || !payload[0].payload) {
    return null;
  }
  const item = payload[0].payload;
  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 shadow-sm text-xs">
      <p className="font-medium text-slate-900 dark:text-slate-100">{item.name}</p>
      <p className="font-mono tabular-nums text-slate-600 dark:text-slate-300 mt-0.5">
        {item.isRemaining
          ? t('chart.monthly.tooltipRemaining', { pct: item.value.toFixed(1) })
          : t('chart.monthly.tooltipCatAvg', {
              catPct: item.categoryCompletionPct ?? 0,
              sharePct: item.value.toFixed(1),
            })}
      </p>
    </div>
  );
}

export function MonthlyCompletionChart({
  targets,
  activeFilter,
  onSelectCategory,
}: MonthlyCompletionChartProps) {
  const { t } = useI18n();
  const { totalPct, breakdown, ringData } = useMemo(() => {
    const activeTargets = targets.filter((tItem) => !tItem.paused);
    if (activeTargets.length === 0) {
      return {
        totalPct: 0,
        breakdown: [] as CategoryBreakdownItem[],
        ringData: [
          {
            name: t('chart.monthly.remaining'),
            value: 100,
            color: REMAINING_COLOR,
            isRemaining: true,
          },
        ],
      };
    }

    const perTargetWeight = 100 / activeTargets.length;
    const grouped = new Map<
      TargetCategory,
      { count: number; sumRatio: number; ringShare: number }
    >();

    for (const tItem of activeTargets) {
      const ratio = Math.min(1, Math.max(0, tItem.completedUnits / Math.max(1, tItem.totalUnits)));
      const prev = grouped.get(tItem.category) || { count: 0, sumRatio: 0, ringShare: 0 };
      grouped.set(tItem.category, {
        count: prev.count + 1,
        sumRatio: prev.sumRatio + ratio,
        ringShare: prev.ringShare + ratio * perTargetWeight,
      });
    }

    const items: CategoryBreakdownItem[] = Array.from(grouped.entries()).map(([cat, stats]) => ({
      category: cat,
      label: getTranslatedCategoryLabel(cat, t),
      color: CATEGORY_COLORS[cat],
      targetCount: stats.count,
      completionPct: Math.round((stats.sumRatio / stats.count) * 100),
      ringShare: Number(stats.ringShare.toFixed(2)),
    }));

    items.sort((a, b) => b.completionPct - a.completionPct || b.targetCount - a.targetCount);

    const completedSum = items.reduce((s, item) => s + item.ringShare, 0);
    const overallPct = Math.min(100, Math.round(completedSum));
    const remaining = Math.max(0, Number((100 - completedSum).toFixed(2)));

    const slices: RingDatum[] = items
      .filter((item) => item.ringShare > 0)
      .map((item) => ({
        name: item.label,
        value: item.ringShare,
        color: item.color,
        categoryCompletionPct: item.completionPct,
      }));

    if (remaining > 0.05 || slices.length === 0) {
      slices.push({
        name: t('chart.monthly.remaining'),
        value: slices.length === 0 ? 100 : remaining,
        color: REMAINING_COLOR,
        isRemaining: true,
      });
    }

    return { totalPct: overallPct, breakdown: items, ringData: slices };
  }, [targets, t]);

  if (targets.length === 0) {
    return null;
  }

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6">
      <div className="flex flex-col md:flex-row md:items-center gap-6">
        {/* Progress Ring */}
        <div className="relative w-full md:w-[210px] h-[190px] shrink-0 flex items-center justify-center">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie
                data={ringData}
                dataKey="value"
                nameKey="name"
                cx="50%"
                cy="50%"
                innerRadius={58}
                outerRadius={82}
                startAngle={90}
                endAngle={-270}
                paddingAngle={ringData.length > 1 ? 2 : 0}
                stroke="none"
                isAnimationActive={true}
              >
                {ringData.map((entry, idx) => (
                  <Cell key={`${entry.name}-${idx}`} fill={entry.color} />
                ))}
              </Pie>
              <Tooltip content={<RingTooltip />} />
            </PieChart>
          </ResponsiveContainer>
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
            <span className="font-mono tabular-nums text-2xl font-bold text-slate-900 dark:text-slate-100">
              {totalPct}%
            </span>
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              {t('chart.monthly.totalPace')}
            </span>
          </div>
        </div>

        {/* Category Breakdown */}
        <div className="flex-1 min-w-0 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                {t('chart.monthly.title')}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('chart.monthly.subtitle')}
              </p>
            </div>
            {activeFilter !== 'all' && (
              <button
                type="button"
                onClick={() => onSelectCategory('all')}
                className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer whitespace-nowrap"
              >
                {t('chart.monthly.showAll')}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2.5">
            {breakdown.map((item) => {
              const isSelected = activeFilter === item.category;
              return (
                <button
                  key={item.category}
                  type="button"
                  onClick={() =>
                    onSelectCategory(isSelected ? 'all' : item.category)
                  }
                  className={`text-left rounded-lg px-2.5 py-2 transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-slate-100 dark:bg-slate-800'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex items-center gap-2 font-medium text-slate-800 dark:text-slate-200 truncate">
                      <span
                        className="w-2.5 h-2.5 rounded-xs shrink-0"
                        style={{ backgroundColor: item.color }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300 shrink-0">
                      {item.completionPct}% ·{' '}
                      {item.targetCount === 1
                        ? t('chart.monthly.goalSingle', { count: item.targetCount })
                        : t('chart.monthly.goalPlural', { count: item.targetCount })}
                    </span>
                  </div>
                  <div className="mt-1.5 h-1 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div
                      className="h-full transition-all duration-200"
                      style={{
                        width: `${item.completionPct}%`,
                        backgroundColor: item.color,
                      }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
