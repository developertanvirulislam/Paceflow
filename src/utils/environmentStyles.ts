import type { EnvironmentCategory, EnvironmentColorToken } from '../../shared/environments';
import { inferEnvironmentIdForTask } from '../../shared/environments';
import type { DailyTask, MonthlyTarget } from '../types';

export interface EnvironmentStyleTokens {
  dotClass: string;
  textClass: string;
  surfaceClass: string;
  barClass: string;
  label: string;
}

export const ENVIRONMENT_COLOR_TOKENS: Record<EnvironmentColorToken, EnvironmentStyleTokens> = {
  indigo: {
    dotClass: 'bg-indigo-600 dark:bg-indigo-400',
    textClass: 'text-indigo-700 dark:text-indigo-300',
    surfaceClass: 'bg-indigo-50/70 dark:bg-indigo-950/30 border-indigo-200 dark:border-indigo-900',
    barClass: 'bg-indigo-500/80 dark:bg-indigo-400/80',
    label: 'Indigo',
  },
  sky: {
    dotClass: 'bg-sky-600 dark:bg-sky-400',
    textClass: 'text-sky-700 dark:text-sky-300',
    surfaceClass: 'bg-sky-50/70 dark:bg-sky-950/30 border-sky-200 dark:border-sky-900',
    barClass: 'bg-sky-500/80 dark:bg-sky-400/80',
    label: 'Sky',
  },
  amber: {
    dotClass: 'bg-amber-600 dark:bg-amber-400',
    textClass: 'text-amber-700 dark:text-amber-300',
    surfaceClass: 'bg-amber-50/70 dark:bg-amber-950/30 border-amber-200 dark:border-amber-900',
    barClass: 'bg-amber-500/80 dark:bg-amber-400/80',
    label: 'Amber',
  },
  emerald: {
    dotClass: 'bg-emerald-600 dark:bg-emerald-400',
    textClass: 'text-emerald-700 dark:text-emerald-300',
    surfaceClass: 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900',
    barClass: 'bg-emerald-500/80 dark:bg-emerald-400/80',
    label: 'Emerald',
  },
  violet: {
    dotClass: 'bg-violet-600 dark:bg-violet-400',
    textClass: 'text-violet-700 dark:text-violet-300',
    surfaceClass: 'bg-violet-50/70 dark:bg-violet-950/30 border-violet-200 dark:border-violet-900',
    barClass: 'bg-violet-500/80 dark:bg-violet-400/80',
    label: 'Violet',
  },
  rose: {
    dotClass: 'bg-rose-600 dark:bg-rose-400',
    textClass: 'text-rose-700 dark:text-rose-300',
    surfaceClass: 'bg-rose-50/70 dark:bg-rose-950/30 border-rose-200 dark:border-rose-900',
    barClass: 'bg-rose-500/80 dark:bg-rose-400/80',
    label: 'Rose',
  },
  teal: {
    dotClass: 'bg-teal-600 dark:bg-teal-400',
    textClass: 'text-teal-700 dark:text-teal-300',
    surfaceClass: 'bg-teal-50/70 dark:bg-teal-950/30 border-teal-200 dark:border-teal-900',
    barClass: 'bg-teal-500/80 dark:bg-teal-400/80',
    label: 'Teal',
  },
  lime: {
    dotClass: 'bg-lime-600 dark:bg-lime-400',
    textClass: 'text-lime-700 dark:text-lime-300',
    surfaceClass: 'bg-lime-50/70 dark:bg-lime-950/30 border-lime-200 dark:border-lime-900',
    barClass: 'bg-lime-500/80 dark:bg-lime-400/80',
    label: 'Lime',
  },
  slate: {
    dotClass: 'bg-slate-600 dark:bg-slate-400',
    textClass: 'text-slate-700 dark:text-slate-300',
    surfaceClass: 'bg-slate-50/70 dark:bg-slate-900/60 border-slate-200 dark:border-slate-800',
    barClass: 'bg-slate-500/80 dark:bg-slate-400/80',
    label: 'Slate',
  },
};

export function getEnvironmentStyle(color?: EnvironmentColorToken): EnvironmentStyleTokens {
  if (!color || !ENVIRONMENT_COLOR_TOKENS[color]) {
    return ENVIRONMENT_COLOR_TOKENS.slate;
  }
  return ENVIRONMENT_COLOR_TOKENS[color];
}

export function resolveEnvironmentCategoryForTask(
  task: Pick<DailyTask, 'environmentCategoryId' | 'category' | 'title' | 'targetId'>,
  targets: MonthlyTarget[],
  environmentCategories: EnvironmentCategory[]
): EnvironmentCategory | undefined {
  const parentTarget = targets.find((t) => t.id === task.targetId);
  const resolvedId =
    task.environmentCategoryId ||
    parentTarget?.environmentCategoryId ||
    inferEnvironmentIdForTask({
      category: task.category,
      title: task.title,
    });
  return environmentCategories.find((c) => c.id === resolvedId);
}
