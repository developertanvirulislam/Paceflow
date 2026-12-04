import React from 'react';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { getTranslatedCategoryLabel, translateKey, useI18n, type I18nContextValue } from '../i18n';
import { type DailyTask, type EnvironmentCategory, type MonthlyTarget } from '../types';
import { addMinutesToHHMM, formatTime12h } from '../utils/alarmUtils';
import { formatMinutes } from '../utils/dateUtils';
import { detectDistinctBrandTag } from '../utils/distributionPreviewHelpers';
import { resolveEnvironmentCategoryForTask } from '../utils/environmentStyles';

export interface MinimalTaskCardCategoryInput {
  brandTag?: 'Fabricode' | 'Tara';
  environmentName?: string;
  categoryLabel?: string;
  subcategoryLabel?: string;
}

export function formatMinimalTaskCategoryLine({
  brandTag,
  environmentName,
  categoryLabel,
  subcategoryLabel,
}: MinimalTaskCardCategoryInput): string {
  const parts: string[] = [];
  const pushUnique = (val?: string) => {
    const trimmed = val?.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (parts.some((existing) => existing.toLowerCase() === lower)) return;
    if (
      brandTag &&
      trimmed.toLowerCase() !== brandTag.toLowerCase() &&
      trimmed.toLowerCase().includes(brandTag.toLowerCase()) &&
      parts.some((existing) => existing.toLowerCase() === brandTag.toLowerCase())
    ) {
      // Avoid repeating brand inside environment label when brand is already shown distinctly
      return;
    }
    parts.push(trimmed);
  };

  pushUnique(brandTag);
  pushUnique(environmentName);
  pushUnique(categoryLabel);
  if (parts.length < 2) {
    pushUnique(subcategoryLabel);
  } else if (
    subcategoryLabel?.trim() &&
    !parts.some((p) => p.toLowerCase() === subcategoryLabel.trim().toLowerCase()) &&
    parts.length < 3
  ) {
    pushUnique(subcategoryLabel);
  }

  return parts.join(' · ');
}

export function resolveDailyTaskCategoryLine(
  task: Pick<
    DailyTask,
    'title' | 'category' | 'environmentCategoryId' | 'subcategory' | 'targetId'
  >,
  targets: MonthlyTarget[],
  environmentCategories: EnvironmentCategory[],
  t: I18nContextValue['t'] = (key, vars) => translateKey('en', key, vars)
): string {
  const parentTarget = targets.find((tgt) => tgt.id === task.targetId);
  const envCat = resolveEnvironmentCategoryForTask(task, targets, environmentCategories);
  const subcategory = task.subcategory?.trim() || parentTarget?.subcategory?.trim() || '';
  const brandTag = detectDistinctBrandTag([
    task.title,
    parentTarget?.title,
    envCat?.name,
    subcategory,
  ]);

  return formatMinimalTaskCategoryLine({
    brandTag,
    environmentName: envCat?.name,
    categoryLabel: getTranslatedCategoryLabel(task.category, t),
    subcategoryLabel: subcategory,
  });
}

export interface MinimalTaskCardProps {
  title: string;
  startTimeHHMM: string;
  endTimeHHMM?: string;
  durationMinutes: number;
  categoryLine: string;
  variant?: 'running' | 'up_next' | 'standard' | 'completed';
  liveTimingLabel?: string;
  isDone?: boolean;
  isOverdue?: boolean;
  statusDataAttr?: string;
  expanded: boolean;
  onToggleExpand: () => void;
  onToggleDone?: () => void;
  primaryAction?: React.ReactNode;
  expandedContent?: React.ReactNode;
}

export function MinimalTaskCard({
  title,
  startTimeHHMM,
  endTimeHHMM,
  durationMinutes,
  categoryLine,
  variant = 'standard',
  liveTimingLabel,
  isDone = false,
  isOverdue = false,
  statusDataAttr,
  expanded,
  onToggleExpand,
  onToggleDone,
  primaryAction,
  expandedContent,
}: MinimalTaskCardProps) {
  const { t } = useI18n();
  const safeDuration = Math.max(5, Math.round(durationMinutes || 30));
  const resolvedEnd = endTimeHHMM || addMinutesToHHMM(startTimeHHMM, safeDuration);
  const timeRangeLabel = `${formatTime12h(startTimeHHMM)} – ${formatTime12h(resolvedEnd)}`;
  const durationLabel = formatMinutes(safeDuration);

  const isRunning = variant === 'running';
  const isUpNext = variant === 'up_next';
  const isFeatured = isRunning || isUpNext;
  const isCompleted = variant === 'completed' || isDone;

  const containerClasses = isRunning
    ? 'rounded-2xl border border-emerald-300/90 dark:border-emerald-800/80 bg-white dark:bg-slate-900 shadow-xs transition-all duration-200'
    : isUpNext
    ? 'rounded-2xl border border-slate-300/90 dark:border-slate-700/90 bg-white dark:bg-slate-900 shadow-xs transition-all duration-200'
    : isCompleted
    ? 'rounded-xl border border-slate-200/70 dark:border-slate-800/70 bg-slate-50/70 dark:bg-slate-900/50 transition-all duration-200'
    : 'rounded-xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-700 transition-all duration-200';

  const padClasses = isFeatured ? 'p-5 sm:p-6' : 'px-4 py-3.5 sm:px-5 sm:py-4';

  return (
    <article
      data-task-status={statusDataAttr}
      data-card-variant={variant}
      className={containerClasses}
    >
      <div className={`${padClasses} flex items-start gap-2.5 sm:gap-3.5 min-w-0`}>
        {onToggleDone && (
          <button
            type="button"
            onClick={onToggleDone}
            aria-label={isDone ? t('taskCard.markPendingAria', { title }) : t('taskCard.completeAria', { title })}
            className="min-w-[44px] min-h-[44px] -ml-2 -mt-2 flex items-center justify-center shrink-0 rounded-xl hover:bg-slate-100/70 dark:hover:bg-slate-800/60 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
          >
            <span
              className={`w-5 h-5 rounded-full border flex items-center justify-center transition-colors ${
                isDone
                  ? 'bg-emerald-600 border-emerald-600 text-white'
                  : isRunning
                  ? 'border-emerald-500 dark:border-emerald-400 hover:bg-emerald-600/10'
                  : isUpNext
                  ? 'border-slate-400 dark:border-slate-500 hover:border-emerald-600 dark:hover:border-emerald-400'
                  : 'border-slate-300 dark:border-slate-600 hover:border-slate-700 dark:hover:border-slate-400'
              }`}
            >
              {isDone && <Check className="w-3 h-3 stroke-[2.5]" />}
            </span>
          </button>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
            <button
              type="button"
              onClick={onToggleExpand}
              aria-expanded={expanded}
              className="min-w-0 flex-1 text-left cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 rounded-lg"
            >
              {/* Line 1: Scheduled Time Range + Subtle Duration */}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums font-mono text-slate-500 dark:text-slate-400">
                <span>{timeRangeLabel}</span>
                <span aria-hidden="true">·</span>
                <span>{durationLabel}</span>
                {liveTimingLabel && !isDone && !isOverdue && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-sans text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      {liveTimingLabel}
                    </span>
                  </>
                )}
                {isOverdue && !isDone && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span
                      aria-label={t('taskCard.overdueAria')}
                      className="font-sans text-[11px] font-medium text-amber-700 dark:text-amber-400"
                    >
                      {t('taskCard.pastScheduledTime')}
                    </span>
                  </>
                )}
              </div>

              {/* Line 2: Task Name */}
              <p
                className={`mt-1.5 leading-snug break-words [word-break:normal] ${
                  isFeatured
                    ? 'font-display text-lg sm:text-xl font-semibold tracking-tight'
                    : 'text-[15px] font-medium'
                } ${
                  isDone
                    ? 'line-through text-slate-400 dark:text-slate-500'
                    : 'text-slate-900 dark:text-slate-100 group-hover:text-slate-700 dark:group-hover:text-white'
                }`}
              >
                {title}
              </p>

              {/* Line 3: Category / Subcategory (Unboxed, separated by ·) */}
              {categoryLine && (
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 break-words [word-break:normal]">
                  {categoryLine}
                </p>
              )}
            </button>

            <div className="flex items-center gap-2 shrink-0 self-start sm:pt-0.5">
              {primaryAction}
              <button
                type="button"
                onClick={onToggleExpand}
                aria-expanded={expanded}
                aria-label={expanded ? t('taskCard.hideDetailsAria', { title }) : t('taskCard.showDetailsAria', { title })}
                className="min-h-[40px] inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800/80 transition-colors cursor-pointer whitespace-nowrap"
              >
                <span>{t('taskCard.details')}</span>
                {expanded ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          {expanded && expandedContent && (
            <div className="mt-4 pt-4 border-t border-slate-200/80 dark:border-slate-800/80 space-y-3 text-xs text-slate-600 dark:text-slate-300">
              {expandedContent}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}
