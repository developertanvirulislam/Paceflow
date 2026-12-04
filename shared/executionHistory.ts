import type { DailyTask, EnergyLevel, TargetCategory } from '../src/types.ts';
import type { EnvironmentCategory } from './environments.ts';
import type { RecurrenceType, SubcategoryEntity } from './recurrenceEngine.ts';

export type TaskExecutionOutcome =
  | 'started'
  | 'paused'
  | 'resumed'
  | 'completed'
  | 'partial'
  | 'missed'
  | 'rescheduled'
  | 'split'
  | 'cancelled'
  | 'uncompleted';

export interface TaskExecutionLog {
  id: string;
  ownerId: string;
  taskId: string;
  taskTitle: string;
  targetId: string;
  targetTitle?: string;
  category: TargetCategory;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategoryName?: string;
  recurrenceType?: RecurrenceType | string;
  preferredTimeWindow?: string;
  actualExecutionWindow?: string;
  dayDate: string;
  plannedDurationMinutes: number;
  actualDurationMinutes: number;
  pausedDurationMinutes?: number;
  plannedUnits: number;
  completedUnits: number;
  unitLabel: string;
  outcome: TaskExecutionOutcome;
  startedAtIso?: string;
  completedAtIso?: string;
  energyLevelSnapshot?: EnergyLevel;
  scheduleRevision: number;
  eventId: string;
  note?: string;
  createdAtIso: string;
}

export interface DailyReview {
  id: string;
  ownerId: string;
  reviewDate: string;
  completionScore: number;
  energyEnd: EnergyLevel;
  focusRating: number;
  wins: string;
  blockers: string;
  notes: string;
  plannedMinutes: number;
  completedMinutes: number;
  plannedTasksCount: number;
  completedTasksCount: number;
  createdAtIso: string;
  updatedAtIso: string;
}

export interface DailyReviewComputedStats {
  plannedMinutes: number;
  completedMinutes: number;
  plannedTasksCount: number;
  completedTasksCount: number;
  partialTasksCount: number;
  missedOrPendingCount: number;
  completionScore: number;
}

export function computeDailyReviewSummaryStats(params: {
  tasks: DailyTask[];
  dayDate: string;
  logs?: TaskExecutionLog[];
}): DailyReviewComputedStats {
  const dayTasks = params.tasks.filter(
    (t) => t.dayDate === params.dayDate && t.status !== 'unscheduled' && t.status !== 'cancelled'
  );
  const plannedTasksCount = dayTasks.length;
  const completedTasks = dayTasks.filter((t) => t.isDone || t.status === 'done');
  const partialTasks = dayTasks.filter((t) => !t.isDone && t.status === 'partially_complete');

  const plannedMinutes = dayTasks.reduce(
    (sum, t) => sum + Math.max(0, Math.round(t.estimatedMinutes || 0)),
    0
  );

  // Prefer real logged actual minutes if recorded for this day; otherwise count completed task estimates proportionally
  const logsForDay = (params.logs ?? []).filter(
    (l) => l.dayDate === params.dayDate && (l.outcome === 'completed' || l.outcome === 'partial')
  );
  const actualMinutesByTaskId = new Map<string, number>();
  for (const log of logsForDay) {
    if (log.actualDurationMinutes > 0) {
      actualMinutesByTaskId.set(
        log.taskId,
        Math.max(actualMinutesByTaskId.get(log.taskId) ?? 0, log.actualDurationMinutes)
      );
    }
  }

  let completedMinutes = 0;
  for (const task of dayTasks) {
    const logged = actualMinutesByTaskId.get(task.id);
    if (logged !== undefined && logged > 0) {
      completedMinutes += logged;
    } else if (task.isDone || task.status === 'done') {
      completedMinutes += Math.max(0, Math.round(task.estimatedMinutes || 0));
    } else if (task.status === 'partially_complete' && task.plannedUnits > 0) {
      const ratio = Math.min(1, Math.max(0, task.completedUnits / task.plannedUnits));
      completedMinutes += Math.round((task.estimatedMinutes || 0) * ratio);
    }
  }

  const completionScore =
    plannedTasksCount > 0
      ? Math.round(
          ((completedTasks.length + partialTasks.length * 0.5) / plannedTasksCount) * 100
        )
      : 0;

  return {
    plannedMinutes,
    completedMinutes,
    plannedTasksCount,
    completedTasksCount: completedTasks.length,
    partialTasksCount: partialTasks.length,
    missedOrPendingCount: Math.max(
      0,
      plannedTasksCount - completedTasks.length - partialTasks.length
    ),
    completionScore: Math.max(0, Math.min(100, completionScore)),
  };
}

export function exportExecutionHistoryToJson(params: {
  logs: TaskExecutionLog[];
  reviews: DailyReview[];
}): string {
  return JSON.stringify(
    {
      exportedAtIso: new Date().toISOString(),
      logCount: params.logs.length,
      reviewCount: params.reviews.length,
      taskExecutionLogs: params.logs,
      dailyReviews: params.reviews,
    },
    null,
    2
  );
}

function escapeCsvCell(value: unknown): string {
  const s = value === undefined || value === null ? '' : String(value);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportExecutionHistoryToCsv(logs: TaskExecutionLog[]): string {
  const headers = [
    'id',
    'dayDate',
    'taskId',
    'taskTitle',
    'targetId',
    'targetTitle',
    'category',
    'environmentCategoryId',
    'subcategoryId',
    'subcategoryName',
    'recurrenceType',
    'preferredTimeWindow',
    'actualExecutionWindow',
    'outcome',
    'plannedDurationMinutes',
    'actualDurationMinutes',
    'pausedDurationMinutes',
    'plannedUnits',
    'completedUnits',
    'unitLabel',
    'energyLevelSnapshot',
    'scheduleRevision',
    'startedAtIso',
    'completedAtIso',
    'createdAtIso',
    'note',
  ];
  const rows = [headers.join(',')];
  for (const log of logs) {
    rows.push(
      [
        log.id,
        log.dayDate,
        log.taskId,
        log.taskTitle,
        log.targetId,
        log.targetTitle ?? '',
        log.category,
        log.environmentCategoryId ?? '',
        log.subcategoryId ?? '',
        log.subcategoryName ?? '',
        log.recurrenceType ?? '',
        log.preferredTimeWindow ?? '',
        log.actualExecutionWindow ?? '',
        log.outcome,
        log.plannedDurationMinutes,
        log.actualDurationMinutes,
        log.pausedDurationMinutes ?? 0,
        log.plannedUnits,
        log.completedUnits,
        log.unitLabel,
        log.energyLevelSnapshot ?? '',
        log.scheduleRevision,
        log.startedAtIso ?? '',
        log.completedAtIso ?? '',
        log.createdAtIso,
        log.note ?? '',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  return rows.join('\n');
}

export interface SubcategoryExecutionAnalytics {
  subcategoryId: string;
  subcategoryName: string;
  categoryId: string;
  categoryName: string;
  recurrenceType: RecurrenceType | 'flexible';
  status: string;
  scheduledCount: number;
  completedCount: number;
  partialCount: number;
  missedCount: number;
  postponedCount: number;
  plannedMinutes: number;
  actualMinutes: number;
  completionRatePercent: number;
  durationAccuracyPercent: number | null;
}

export interface CategoryExecutionAnalytics {
  categoryId: string;
  categoryName: string;
  scheduledCount: number;
  completedCount: number;
  missedCount: number;
  postponedCount: number;
  plannedMinutes: number;
  actualMinutes: number;
  completionRatePercent: number;
  durationAccuracyPercent: number | null;
  subcategories: SubcategoryExecutionAnalytics[];
}

export function computeCategorySubcategoryAnalytics(params: {
  tasks: DailyTask[];
  logs: TaskExecutionLog[];
  categories: EnvironmentCategory[];
  subcategories: SubcategoryEntity[];
  todayDate?: string;
}): {
  byCategory: CategoryExecutionAnalytics[];
  bySubcategory: SubcategoryExecutionAnalytics[];
} {
  const catById = new Map(params.categories.map((c) => [c.id, c]));
  const subById = new Map(params.subcategories.map((s) => [s.id, s]));
  const subByKey = new Map(
    params.subcategories.map((s) => [`${s.categoryId}::${s.name.trim().toLowerCase()}`, s])
  );
  const subByName = new Map(
    params.subcategories.map((s) => [s.name.trim().toLowerCase(), s])
  );

  const subAccMap = new Map<string, SubcategoryExecutionAnalytics>();

  const ensureSubAcc = (
    catId: string,
    subId: string | undefined,
    subNameRaw: string | undefined
  ): SubcategoryExecutionAnalytics => {
    const matchedSub =
      (subId ? subById.get(subId) : undefined) ||
      (subNameRaw ? subByKey.get(`${catId}::${subNameRaw.trim().toLowerCase()}`) : undefined) ||
      (subNameRaw ? subByName.get(subNameRaw.trim().toLowerCase()) : undefined);

    const resolvedCatId = matchedSub?.categoryId || catId || 'uncategorized';
    const resolvedCatName = catById.get(resolvedCatId)?.name || resolvedCatId;
    const resolvedSubId =
      matchedSub?.id || (subNameRaw ? `name::${resolvedCatId}::${subNameRaw.trim().toLowerCase()}` : `${resolvedCatId}::__none`);
    const resolvedSubName = matchedSub?.name || subNameRaw?.trim() || 'General (No Subcategory)';

    let acc = subAccMap.get(resolvedSubId);
    if (!acc) {
      acc = {
        subcategoryId: resolvedSubId,
        subcategoryName: resolvedSubName,
        categoryId: resolvedCatId,
        categoryName: resolvedCatName,
        recurrenceType: matchedSub?.recurrenceType ?? 'flexible',
        status: matchedSub?.status ?? 'active',
        scheduledCount: 0,
        completedCount: 0,
        partialCount: 0,
        missedCount: 0,
        postponedCount: 0,
        plannedMinutes: 0,
        actualMinutes: 0,
        completionRatePercent: 0,
        durationAccuracyPercent: null,
      };
      subAccMap.set(resolvedSubId, acc);
    }
    return acc;
  };

  for (const task of params.tasks) {
    if (task.status === 'cancelled' || task.status === 'unscheduled') continue;
    const catId = task.environmentCategoryId || 'uncategorized';
    const acc = ensureSubAcc(catId, task.subcategoryId, task.subcategory);
    acc.scheduledCount += 1;
    acc.plannedMinutes += Math.max(0, Math.round(task.estimatedMinutes || 0));
    if (task.isDone || task.status === 'done') {
      acc.completedCount += 1;
    } else if (task.status === 'partially_complete') {
      acc.partialCount += 1;
    } else if (params.todayDate && task.dayDate < params.todayDate) {
      acc.missedCount += 1;
    }
  }

  for (const log of params.logs) {
    const catId = log.environmentCategoryId || 'uncategorized';
    const acc = ensureSubAcc(catId, log.subcategoryId, log.subcategoryName);
    if (log.outcome === 'completed' || log.outcome === 'partial') {
      acc.actualMinutes += Math.max(0, Math.round(log.actualDurationMinutes || 0));
    } else if (log.outcome === 'rescheduled') {
      acc.postponedCount += 1;
    } else if (log.outcome === 'missed') {
      // Avoid double counting if task wasn't in current task list
      const hasTask = params.tasks.some((t) => t.id === log.taskId);
      if (!hasTask) acc.missedCount += 1;
    }
  }

  const bySubcategory = Array.from(subAccMap.values()).map((acc) => {
    const completionRatePercent =
      acc.scheduledCount > 0
        ? Math.min(100, Math.round(((acc.completedCount + acc.partialCount * 0.5) / acc.scheduledCount) * 100))
        : 0;
    const durationAccuracyPercent =
      acc.plannedMinutes > 0 && acc.actualMinutes > 0
        ? Math.round((acc.actualMinutes / acc.plannedMinutes) * 100)
        : null;
    return {
      ...acc,
      completionRatePercent,
      durationAccuracyPercent,
    };
  });

  const catAccMap = new Map<string, CategoryExecutionAnalytics>();
  for (const sub of bySubcategory) {
    let catAcc = catAccMap.get(sub.categoryId);
    if (!catAcc) {
      catAcc = {
        categoryId: sub.categoryId,
        categoryName: sub.categoryName,
        scheduledCount: 0,
        completedCount: 0,
        missedCount: 0,
        postponedCount: 0,
        plannedMinutes: 0,
        actualMinutes: 0,
        completionRatePercent: 0,
        durationAccuracyPercent: null,
        subcategories: [],
      };
      catAccMap.set(sub.categoryId, catAcc);
    }
    catAcc.scheduledCount += sub.scheduledCount;
    catAcc.completedCount += sub.completedCount;
    catAcc.missedCount += sub.missedCount;
    catAcc.postponedCount += sub.postponedCount;
    catAcc.plannedMinutes += sub.plannedMinutes;
    catAcc.actualMinutes += sub.actualMinutes;
    catAcc.subcategories.push(sub);
  }

  const byCategory = Array.from(catAccMap.values()).map((c) => ({
    ...c,
    completionRatePercent:
      c.scheduledCount > 0 ? Math.min(100, Math.round((c.completedCount / c.scheduledCount) * 100)) : 0,
    durationAccuracyPercent:
      c.plannedMinutes > 0 && c.actualMinutes > 0
        ? Math.round((c.actualMinutes / c.plannedMinutes) * 100)
        : null,
  }));

  return {
    byCategory: byCategory.sort((a, b) => b.scheduledCount - a.scheduledCount),
    bySubcategory: bySubcategory.sort((a, b) => b.scheduledCount - a.scheduledCount),
  };
}
