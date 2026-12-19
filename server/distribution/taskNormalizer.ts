import {
  DEFAULT_ENVIRONMENT_CATEGORIES,
  type EnvironmentCategory,
  inferEnvironmentIdForTask,
  normalizePriorityTier,
  resolveSubcategoryForItem,
} from '../../shared/environments.ts';
import { addDaysIso, isIsoDate } from '../../shared/dailyHabitGoal.ts';
import { isHourUnit, planDeadlinePace } from '../../shared/deadlinePace.ts';
import {
  evaluateDateEligibilityForScheduling,
  mergeRecurrenceWithPreferences,
  type SubcategoryEntity,
} from '../../shared/recurrenceEngine.ts';
import {
  resolveEffectivePreferences,
  type SchedulingPreferences,
  type WorkFrequency,
} from '../../shared/schedulingPreferences.ts';
import { DEFAULT_USER_TIMEZONE } from '../../shared/classRoutine.ts';
import { hhmmToMinutes } from '../../shared/sleepSchedule.ts';
import type {
  EnergyRequirement,
  TargetCategory,
  TaskRecurrence,
} from '../../src/types.ts';
import { isSessionCountUnit } from './sessionLengths.ts';
import type {
  AICandidateTaskProposal,
  DistributionEngineRequest,
  DistributionTargetInput,
  DistributionTaskInput,
  EnginePriority,
  NormalizationResult,
  NormalizedWorkItem,
} from './types.ts';

const MAX_PACE_DAYS = 1100;

export function getTodayDateInTimeZone(timeZone = DEFAULT_USER_TIMEZONE): string {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback below
  }
  return new Date().toISOString().slice(0, 10);
}

export function normalizeEnginePriority(raw?: string): EnginePriority {
  const lower = String(raw || '').trim().toLowerCase();
  if (lower === 'normal') return 'medium';
  return normalizePriorityTier(lower);
}

function clampMinutes(val: number, min = 5, max = 720): number {
  if (!Number.isFinite(val)) return 30;
  return Math.min(max, Math.max(min, Math.round(val)));
}

function estimateTargetUnitMinutes(
  target: DistributionTargetInput,
  categoryDefaultMinutes: number
): number {
  if (
    typeof target.estimatedMinutesPerUnit === 'number' &&
    Number.isFinite(target.estimatedMinutesPerUnit) &&
    target.estimatedMinutesPerUnit > 0
  ) {
    return target.estimatedMinutesPerUnit;
  }
  const unit = String(target.unitLabel || '').trim().toLowerCase();
  if (/\b(min|mins|minute|minutes)\b/.test(unit)) return 1;
  if (/\b(hr|hrs|hour|hours)\b/.test(unit)) return 60;
  if (/\b(page|pages)\b/.test(unit)) return 4;
  if (typeof target.defaultSessionMinutes === 'number' && target.defaultSessionMinutes > 0) {
    return target.defaultSessionMinutes;
  }
  return Math.max(15, Math.min(90, categoryDefaultMinutes || 45));
}

/** How often the target itself says that it happens; null = as its subcategory or category says. */
function ownFrequency(target: DistributionTargetInput | undefined): WorkFrequency | null {
  const prefs = target?.schedulingPreferences;
  if (prefs?.mustHappenDaily) return 'daily';
  if (prefs?.workFrequency && prefs.workFrequency !== 'flexible') return prefs.workFrequency;
  return target?.selectedDays?.length ? 'selected_days' : null;
}

/**
 * The category and subcategory settings that apply to a target. One that says itself how often it
 * happens is planned that way: their days are only the default for targets without a plan.
 */
function inheritedSettings(
  target: DistributionTargetInput | undefined,
  category: EnvironmentCategory | undefined,
  subcategory: SubcategoryEntity | undefined
) {
  const categoryPreferences = category?.defaultSchedulingPreferences;
  const subcategoryPreferences =
    subcategory && mergeRecurrenceWithPreferences(subcategory.schedulingPreferences, subcategory);
  const frequency = ownFrequency(target);
  if (!frequency) return { categoryPreferences, subcategoryPreferences, subcategory };

  const withoutDays = (prefs: SchedulingPreferences | undefined) => {
    const rest = { ...prefs };
    delete rest.workFrequency;
    delete rest.mustHappenDaily;
    delete rest.selectedDays;
    delete rest.specificDates;
    if (frequency === 'daily') delete rest.excludedDays;
    return rest;
  };
  return {
    categoryPreferences: withoutDays(categoryPreferences),
    subcategoryPreferences: withoutDays(subcategoryPreferences),
    subcategory: subcategory && {
      ...subcategory,
      recurrenceType: 'flexible' as const,
      recurrenceConfig: {},
    },
  };
}

/**
 * How a target makes its own sessions, so that planning again refreshes them instead of adding more:
 * 'every_date' = one on each recurring date, 'paced' = spread evenly up to the target date.
 */
function sessionPlanOf(
  target: DistributionTargetInput,
  prefs: SchedulingPreferences,
  sub?: SubcategoryEntity
): 'every_date' | 'paced' | null {
  if (target.paused) return null;
  if ((Number(target.totalUnits) || 0) - (Number(target.completedUnits) || 0) <= 0) return null;
  if (sub?.recurrenceType === 'weekly_frequency') return null;
  if (isMandatoryFrequencyOrRecurrence(prefs, sub)) return 'every_date';
  return prefs.workFrequency === 'deadline_based' && (prefs.deadlineDate || target.dueDate) ? 'paced' : null;
}

function hasOwnRecurrence(task: DistributionTaskInput): boolean {
  return Boolean(task.recurrence?.frequency && task.recurrence.frequency !== 'none');
}

/** An untouched session that the engine made from the target itself (its title, no own settings). */
function isGeneratedSession(
  task: DistributionTaskInput,
  target: DistributionTargetInput,
  targetIdByTaskId: Map<string, string>
): boolean {
  const title = task.title.replace(/\s*\(\d+\/\d+\)\s*$/, '').trim();
  // The reason quotes the title the target had then, so sessions are still found after a rename.
  const titleWhenPlanned = /\bfor "(.+)"\.$/.exec(task.aiRationale?.trim() ?? '')?.[1].trim();
  return (
    (title === target.title.trim() || title === titleWhenPlanned) &&
    task.status !== 'partially_complete' &&
    !(Number(task.completedUnits) > 0) &&
    !hasOwnRecurrence(task) &&
    !task.modules?.length &&
    task.schedulingPreferences?.preferenceSource !== 'task_explicit' &&
    (task.dependsOnTaskIds ?? []).every((id) => targetIdByTaskId.get(id) === target.id)
  );
}

function isMandatoryFrequencyOrRecurrence(
  prefs: SchedulingPreferences,
  sub?: SubcategoryEntity,
  taskRecurrence?: TaskRecurrence
): boolean {
  if (prefs.mustHappenDaily) return true;
  if (
    prefs.workFrequency === 'daily' ||
    prefs.workFrequency === 'selected_days' ||
    prefs.workFrequency === 'specific_dates'
  ) {
    return true;
  }
  if (sub && sub.recurrenceType && sub.recurrenceType !== 'flexible') {
    return true;
  }
  if (taskRecurrence && taskRecurrence.frequency && taskRecurrence.frequency !== 'none') {
    return true;
  }
  return false;
}

function computePartialRemainingWork(task: DistributionTaskInput): {
  remainingMinutes: number;
  remainingUnits: number;
  alreadyCompletedMinutes: number;
  preservedCompletedUnits: number;
} {
  const origMinutes = clampMinutes(Number(task.estimatedMinutes) || 30, 5, 720);
  const plannedUnits = Math.max(0, Number(task.plannedUnits) || 0);
  const completedUnits = Math.max(0, Number(task.completedUnits) || 0);

  if (task.status !== 'partially_complete' && completedUnits <= 0) {
    return {
      remainingMinutes: origMinutes,
      remainingUnits: plannedUnits > 0 ? plannedUnits : 1,
      alreadyCompletedMinutes: 0,
      preservedCompletedUnits: 0,
    };
  }

  // Prefer unfinished modules when modules are present
  if (Array.isArray(task.modules) && task.modules.length > 0) {
    const pendingModules = task.modules.filter((m) => m.status !== 'done');
    if (pendingModules.length === 0) {
      return {
        remainingMinutes: 0,
        remainingUnits: 0,
        alreadyCompletedMinutes: origMinutes,
        preservedCompletedUnits: Math.max(completedUnits, plannedUnits),
      };
    }
    const pendingMin = pendingModules.reduce(
      (sum, m) => sum + Math.max(5, Math.round(Number(m.estimatedMinutes) || 0)),
      0
    );
    const doneMin = Math.max(0, origMinutes - pendingMin);
    const remUnits =
      plannedUnits > 0
        ? Math.max(1, Math.round((pendingModules.length / task.modules.length) * plannedUnits))
        : pendingModules.length;
    return {
      remainingMinutes: clampMinutes(pendingMin, 5, 720),
      remainingUnits: remUnits,
      alreadyCompletedMinutes: doneMin,
      preservedCompletedUnits: completedUnits,
    };
  }

  if (plannedUnits > 0) {
    const remUnits = Math.max(0, Number((plannedUnits - completedUnits).toFixed(2)));
    if (remUnits <= 0) {
      return {
        remainingMinutes: 0,
        remainingUnits: 0,
        alreadyCompletedMinutes: origMinutes,
        preservedCompletedUnits: completedUnits,
      };
    }
    const ratio = Math.min(1, Math.max(0, remUnits / plannedUnits));
    const remMin = clampMinutes(Math.round(origMinutes * ratio), 5, 720);
    return {
      remainingMinutes: remMin,
      remainingUnits: remUnits,
      alreadyCompletedMinutes: Math.max(0, origMinutes - remMin),
      preservedCompletedUnits: completedUnits,
    };
  }

  return {
    remainingMinutes: origMinutes,
    remainingUnits: 1,
    alreadyCompletedMinutes: 0,
    preservedCompletedUnits: completedUnits,
  };
}

function getAdaptiveMultiplier(
  category: TargetCategory,
  request: DistributionEngineRequest
): number {
  const profile = request.performanceProfile;
  if (!profile || profile.confidenceStage === 'initial' || profile.sampleSize < 5) {
    return 1;
  }
  if (profile.disabledCategories?.includes(category)) {
    return 1;
  }
  const metric = profile.categoryMetrics?.[category];
  if (!metric || metric.disabled) return 1;
  const mult = metric.userOverrideMultiplier ?? metric.boundedDurationMultiplier;
  if (!Number.isFinite(mult) || mult <= 0) return 1;
  return Math.min(1.35, Math.max(0.75, mult));
}

/** Days a paced target can use: planned days inside the horizon, every day after it. */
function listEligibleDays(params: {
  from: string;
  to: string;
  horizonSet: Set<string>;
  lastHorizonDate: string;
  isEligible: (dayDate: string) => boolean;
}): string[] {
  const days: string[] = [];
  if (!isIsoDate(params.from) || !isIsoDate(params.to)) return days;
  for (let d = params.from, n = 0; d <= params.to && n < MAX_PACE_DAYS; d = addDaysIso(d, 1), n++) {
    if (d <= params.lastHorizonDate && !params.horizonSet.has(d)) continue;
    if (params.isEligible(d)) days.push(d);
  }
  return days;
}

export function normalizeWorkItems(
  request: DistributionEngineRequest,
  aiProposalsByTargetId?: Map<string, AICandidateTaskProposal[]>
): NormalizationResult {
  const todayDate = request.todayDate || getTodayDateInTimeZone(request.timeZone);
  const fallbackMonthKey = request.monthKey || todayDate.slice(0, 7);
  const horizonSet = new Set(request.datesToPlan);
  const orderedHorizon = [...horizonSet].sort();

  const categories: EnvironmentCategory[] = request.environmentCategories?.length
    ? request.environmentCategories
    : DEFAULT_ENVIRONMENT_CATEGORIES.map((c) => ({ ...c, ownerId: 'default', archived: false }));
  const envMap = new Map(categories.map((c) => [c.id, c]));
  const subcategories = request.subcategories ?? [];
  const targetMap = new Map((request.targets ?? []).map((t) => [t.id, t]));

  const preservedCompletedTasks: DistributionTaskInput[] = [];
  const preservedLockedTasks: DistributionTaskInput[] = [];
  const preservedInProgressTasks: DistributionTaskInput[] = [];
  const replacedTaskIds: string[] = [];
  const completedSourceIds = new Set<string>();
  const cancelledSourceIds = new Set<string>();
  const normalizationWarnings: string[] = [];

  const lockedOrInProgressUnitsByTarget = new Map<string, number>();
  const existingTaskIdToWorkKey = new Map<string, string>();
  const rawTaskDependencies = new Map<string, string[]>();
  const workItems: NormalizedWorkItem[] = [];
  let orderCounter = 0;

  const resolveTarget = (target: DistributionTargetInput) => {
    const envId = inferEnvironmentIdForTask({
      environmentCategoryId: target.environmentCategoryId,
      category: target.category,
      title: target.title,
    });
    const matchedCategory = envMap.get(envId);
    const inherited = inheritedSettings(
      target,
      matchedCategory,
      resolveSubcategoryForItem({
        subcategoryId: target.subcategoryId,
        subcategoryName: target.subcategory,
        categoryId: envId,
        subcategories,
      })
    );
    const matchedSubcategory = inherited.subcategory;
    const prefResult = resolveEffectivePreferences({
      categoryPreferences: inherited.categoryPreferences,
      subcategoryPreferences: inherited.subcategoryPreferences,
      targetPreferences: target.schedulingPreferences,
      targetSelectedDays: target.selectedDays,
    });
    return {
      envId,
      matchedCategory,
      matchedSubcategory,
      prefResult,
      sessionPlan: sessionPlanOf(target, prefResult.effective, matchedSubcategory),
    };
  };
  const sessionPlanByTargetId = new Map(
    [...targetMap].map(([id, target]) => [id, resolveTarget(target).sessionPlan])
  );
  /** Old generated sessions, to be refreshed from their target. */
  const oldSessionsByTarget = new Map<string, DistributionTaskInput[]>();
  /** Days of the horizon on which a target already has a session that stays. */
  const keptDaysByTarget = new Map<string, Set<string>>();
  const keepDay = (task: DistributionTaskInput) => {
    if (!task.targetId || !horizonSet.has(task.dayDate)) return;
    const days = keptDaysByTarget.get(task.targetId) ?? new Set<string>();
    days.add(task.dayDate);
    keptDaysByTarget.set(task.targetId, days);
  };
  const keepAsItIs = (kept: DistributionTaskInput[], task: DistributionTaskInput) => {
    kept.push(task);
    keepDay(task);
    if (horizonSet.has(task.dayDate)) {
      lockedOrInProgressUnitsByTarget.set(
        task.targetId,
        (lockedOrInProgressUnitsByTarget.get(task.targetId) ?? 0) + Math.max(0, Number(task.plannedUnits) || 0)
      );
    }
  };

  const existingTasks = [...(request.existingTasks ?? [])].sort((a, b) =>
    `${a.dayDate}:${a.id}`.localeCompare(`${b.dayDate}:${b.id}`)
  );

  const targetIdByTaskId = new Map(existingTasks.map((t) => [t.id, t.targetId]));

  for (const task of existingTasks) {
    if (!task || !task.id) continue;

    // Preserve cancelled tasks, but do not treat them as satisfied prerequisites.
    if (task.status === 'cancelled') {
      preservedCompletedTasks.push(task);
      completedSourceIds.add(task.id);
      cancelledSourceIds.add(task.id);
      keepDay(task);
      continue;
    }

    // Only completed tasks satisfy dependencies.
    if (task.isDone || task.status === 'done') {
      preservedCompletedTasks.push(task);
      completedSourceIds.add(task.id);
      keepDay(task);
      continue;
    }

    // Register every unfinished existing task before horizon/preservation filters.
    // A dependent must remain blocked when its prerequisite is outside the horizon,
    // locked, or currently in progress instead of silently dropping that dependency.
    existingTaskIdToWorkKey.set(task.id, `task:${task.id}`);

    // Preserve locked or actively running in_progress tasks unconditionally
    if (task.locked) {
      keepAsItIs(preservedLockedTasks, task);
      continue;
    }
    if (task.status === 'in_progress') {
      keepAsItIs(preservedInProgressTasks, task);
      continue;
    }

    const inHorizon = horizonSet.has(task.dayDate);
    const isBacklog = task.status === 'unscheduled';
    const isOverduePending =
      request.mode === 'rebalance' && Boolean(task.dayDate) && task.dayDate < todayDate;

    // Tasks outside the horizon (e.g. later in the month during a 7-day plan) are untouched
    if (!inHorizon && !isBacklog && !isOverduePending) {
      continue;
    }
    if (isBacklog && request.includeBacklog === false) continue;

    const partialInfo = computePartialRemainingWork(task);
    if (partialInfo.remainingMinutes <= 0) {
      preservedCompletedTasks.push(task);
      completedSourceIds.add(task.id);
      continue;
    }

    const parentTarget = targetMap.get(task.targetId);
    const sessionPlan = sessionPlanByTargetId.get(task.targetId) ?? null;
    const generated = Boolean(parentTarget && isGeneratedSession(task, parentTarget, targetIdByTaskId));
    if (sessionPlan && generated) {
      // A missed daily session stays on its day as missed; its work is still part of the target.
      if (sessionPlan === 'every_date' && isOverduePending && !inHorizon) continue;
      const list = oldSessionsByTarget.get(task.targetId) ?? [];
      list.push(task);
      oldSessionsByTarget.set(task.targetId, list);
      replacedTaskIds.push(task.id);
      continue;
    }
    const envId = inferEnvironmentIdForTask({
      environmentCategoryId: task.environmentCategoryId || parentTarget?.environmentCategoryId,
      category: task.category || parentTarget?.category,
      title: task.title,
    });
    const matchedCategory = envMap.get(envId);
    const inherited = inheritedSettings(
      parentTarget,
      matchedCategory,
      resolveSubcategoryForItem({
        subcategoryId: task.subcategoryId || parentTarget?.subcategoryId,
        subcategoryName: task.subcategory || parentTarget?.subcategory,
        categoryId: envId,
        subcategories,
      })
    );
    const matchedSubcategory = inherited.subcategory;

    const prefResult = resolveEffectivePreferences({
      categoryPreferences: inherited.categoryPreferences,
      subcategoryPreferences: inherited.subcategoryPreferences,
      targetPreferences: parentTarget?.schedulingPreferences,
      targetSelectedDays: parentTarget?.selectedDays,
      // Generated sessions carry a copy of their target's old preferences; the target decides now.
      taskPreferences: generated ? undefined : task.schedulingPreferences,
      legacyPreferredTimeOfDay: task.preferredTimeOfDay,
      legacyFlexibility: task.flexibility,
    });

    const effPrefs = prefResult.effective;
    const isFixedTime = effPrefs.timeFlexibility === 'fixed_time' || task.flexibility === 'fixed';
    const isRegularMust = isMandatoryFrequencyOrRecurrence(
      effPrefs,
      matchedSubcategory,
      task.recurrence
    );
    const isRecurring =
      Boolean(task.recurrence && task.recurrence.frequency !== 'none') ||
      Boolean(matchedSubcategory && matchedSubcategory.recurrenceType !== 'flexible') ||
      effPrefs.workFrequency === 'daily' ||
      effPrefs.workFrequency === 'selected_days' ||
      effPrefs.workFrequency === 'specific_dates';

    const multiplier = isFixedTime ? 1 : getAdaptiveMultiplier(task.category, request);
    const adjustedRemainingMinutes =
      task.status === 'partially_complete' || multiplier === 1
        ? partialInfo.remainingMinutes
        : clampMinutes(Math.round(partialInfo.remainingMinutes * multiplier), 5, 720);

    const explicitMin = effPrefs.minSessionMinutes;
    const explicitMax = effPrefs.maxSessionMinutes;
    const minSessionMinutes = clampMinutes(explicitMin ?? 25, 5, 360);
    const maxSessionMinutes = Math.max(
      minSessionMinutes,
      clampMinutes(explicitMax ?? Math.max(45, matchedCategory?.defaultSessionMinutes ?? 60), 5, 720)
    );

    // A session of a recurring or paced target happens once. Only a task with its own recurrence repeats.
    const isSingleSession =
      Boolean(parentTarget) &&
      !hasOwnRecurrence(task) &&
      matchedSubcategory?.recurrenceType !== 'weekly_frequency' &&
      (isRegularMust || sessionPlan === 'paced');

    const ownDay =
      inHorizon && !isBacklog && !generated && !isSingleSession && !isRegularMust && !hasOwnRecurrence(task)
        ? task.dayDate
        : undefined;
    // An appointment that has begun stays as it is, and nothing else is planned on its time.
    if (
      ownDay === todayDate &&
      isFixedTime &&
      task.scheduledTime &&
      hhmmToMinutes(task.scheduledTime) < (request.elapsedTodayMinutes ?? 0)
    ) {
      keepAsItIs(preservedLockedTasks, task);
      continue;
    }

    const workKey = `task:${task.id}`;
    if (Array.isArray(task.dependsOnTaskIds) && task.dependsOnTaskIds.length > 0) {
      rawTaskDependencies.set(workKey, [...task.dependsOnTaskIds]);
    }
    replacedTaskIds.push(task.id);

    const effectivePriority = normalizeEnginePriority(
      task.priority ?? parentTarget?.priority ?? matchedSubcategory?.priority
    );

    const effectiveDueDate =
      task.dueDate || effPrefs.deadlineDate || parentTarget?.dueDate;

    workItems.push({
      workKey,
      sourceKind: 'existing_task',
      sourceTaskId: task.id,
      parentTaskId: task.parentTaskId,
      targetId: task.targetId || 'general',
      monthKey: task.monthKey || parentTarget?.monthKey || fallbackMonthKey,
      title: task.title.trim() || parentTarget?.title || 'Scheduled Task',
      category: task.category || parentTarget?.category || 'personal',
      environmentCategoryId: envId,
      subcategoryId: matchedSubcategory?.id ?? task.subcategoryId ?? parentTarget?.subcategoryId,
      subcategory: matchedSubcategory?.name ?? task.subcategory ?? parentTarget?.subcategory,
      matchedCategory,
      matchedSubcategory,
      environmentArchived: Boolean(matchedCategory?.archived),
      priority: effectivePriority,
      isRegularMust,
      isOneTime: !isRecurring && !isRegularMust,
      isRecurring,
      isFixedTime,
      remainingMinutes: adjustedRemainingMinutes,
      originalEstimatedMinutes: clampMinutes(task.estimatedMinutes || adjustedRemainingMinutes),
      alreadyCompletedMinutes: partialInfo.alreadyCompletedMinutes,
      plannedUnits: partialInfo.remainingUnits,
      preservedCompletedUnits: partialInfo.preservedCompletedUnits,
      unitLabel: task.unitLabel || parentTarget?.unitLabel || 'session',
      startDate: matchedSubcategory?.startDate || parentTarget?.startDate,
      dueDate: effectiveDueDate,
      dependsOnWorkKeys: [],
      effectivePrefs: effPrefs,
      provenance: prefResult.provenance,
      splittable: task.splittable ?? !isFixedTime,
      explicitMinSessionMinutes: explicitMin,
      explicitMaxSessionMinutes: explicitMax,
      minSessionMinutes,
      maxSessionMinutes,
      requiredBreakMinutes: clampMinutes(effPrefs.requiredBreakMinutes ?? 0, 0, 120),
      maxSessionsPerDay: Math.max(1, Math.min(12, effPrefs.maxSessionsPerDay ?? 4)),
      energyRequirement:
        task.energyRequirement ?? parentTarget?.energyRequirement ?? matchedCategory?.defaultEnergyTier,
      taskRecurrence: task.recurrence,
      existingDayDate: task.dayDate,
      ...(isSingleSession
        ? { pinnedDate: inHorizon ? task.dayDate : orderedHorizon[0] }
        : {}),
      ...(ownDay ? { ownDay } : {}),
      existingScheduledTime: task.scheduledTime,
      aiRationale:
        task.aiRationale?.trim() ||
        (partialInfo.alreadyCompletedMinutes > 0
          ? `Rescheduled remaining ${adjustedRemainingMinutes}m (${partialInfo.preservedCompletedUnits} ${task.unitLabel} already completed).`
          : `Scheduled deterministically within daily capacity and constraints.`),
      stableOrderIndex: orderCounter++,
    });
  }

  // Track units already covered by normalized existing tasks for each target
  const coveredUnitsByTarget = new Map<string, number>();
  for (const item of workItems) {
    if (item.targetId && item.targetId !== 'general') {
      coveredUnitsByTarget.set(
        item.targetId,
        (coveredUnitsByTarget.get(item.targetId) ?? 0) + item.plannedUnits
      );
    }
  }

  // Generate work items for active Targets (using validated AI proposals when supplied, otherwise deterministic target breakdown)
  const sortedTargets = [...(request.targets ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  const workKeysByTargetId = new Map<string, string[]>();
  for (const item of workItems) {
    const list = workKeysByTargetId.get(item.targetId) ?? [];
    list.push(item.workKey);
    workKeysByTargetId.set(item.targetId, list);
  }

  for (const target of sortedTargets) {
    if (!target || !target.id || target.paused) continue;
    const totalTargetRemainingUnits = Math.max(
      0,
      (Number(target.totalUnits) || 0) - (Number(target.completedUnits) || 0)
    );
    const alreadyLockedUnits = lockedOrInProgressUnitsByTarget.get(target.id) ?? 0;
    const alreadyExistingTaskUnits = coveredUnitsByTarget.get(target.id) ?? 0;
    const uncoveredUnits = Math.max(
      0,
      Number((totalTargetRemainingUnits - alreadyLockedUnits - alreadyExistingTaskUnits).toFixed(2))
    );

    const aiProps = aiProposalsByTargetId?.get(target.id);
    if (uncoveredUnits <= 0 && (!aiProps || aiProps.length === 0 || alreadyExistingTaskUnits > 0)) {
      continue;
    }

    const { envId, matchedCategory, matchedSubcategory, prefResult, sessionPlan } = resolveTarget(target);
    const effPrefs = prefResult.effective;
    const isFixedTime = effPrefs.timeFlexibility === 'fixed_time';
    const isRegularMust = isMandatoryFrequencyOrRecurrence(effPrefs, matchedSubcategory);
    const isRecurring =
      isRegularMust ||
      Boolean(matchedSubcategory && matchedSubcategory.recurrenceType !== 'flexible');

    const effectivePriority = normalizeEnginePriority(
      target.priority ?? matchedSubcategory?.priority
    );
    const effectiveDueDate = effPrefs.deadlineDate || target.dueDate;
    const explicitMin = effPrefs.minSessionMinutes;
    const explicitMax = effPrefs.maxSessionMinutes;
    const categoryDefaultMin = matchedCategory?.defaultSessionMinutes ?? 45;
    const minSessionMinutes = clampMinutes(explicitMin ?? 25, 5, 360);
    const maxSessionMinutes = Math.max(
      minSessionMinutes,
      clampMinutes(explicitMax ?? Math.max(45, categoryDefaultMin), 5, 720)
    );
    const multiplier = isFixedTime ? 1 : getAdaptiveMultiplier(target.category, request);

    // Daily habits and target-date work are paced from the target itself; AI steps would add extra sessions.
    const pacedFromTarget =
      sessionPlan === 'paced' || (sessionPlan === 'every_date' && isSessionCountUnit(target.unitLabel));
    const oldSessions = oldSessionsByTarget.get(target.id) ?? [];

    if (
      !pacedFromTarget &&
      oldSessions.length === 0 &&
      aiProps &&
      aiProps.length > 0 &&
      alreadyExistingTaskUnits === 0 &&
      uncoveredUnits > 0
    ) {
      // Map AI proposals into NormalizedWorkItems with zero AI-invented clock slots or IDs
      const proposalWorkKeys: string[] = aiProps.map((_, idx) => `ai:${target.id}:${idx}`);
      aiProps.forEach((prop, idx) => {
        const workKey = proposalWorkKeys[idx];
        const deps: string[] = [];
        for (const depIdx of prop.dependsOnIndices ?? []) {
          if (
            Number.isInteger(depIdx) &&
            depIdx >= 0 &&
            depIdx < idx &&
            proposalWorkKeys[depIdx]
          ) {
            deps.push(proposalWorkKeys[depIdx]);
          }
        }
        // Also chain sequentially when stepProgressionMode asks for sequential steps
        if (
          idx > 0 &&
          (effPrefs.stepProgressionMode === 'sequential_steps' ||
            effPrefs.stepProgressionMode === 'daily_sequential') &&
          !deps.includes(proposalWorkKeys[idx - 1])
        ) {
          deps.push(proposalWorkKeys[idx - 1]);
        }

        const estMin = clampMinutes(
          Math.round(clampMinutes(prop.estimatedMinutes, 5, 720) * multiplier),
          5,
          720
        );

        workItems.push({
          workKey,
          sourceKind: 'ai_proposal',
          targetId: target.id,
          monthKey: target.monthKey || fallbackMonthKey,
          title: prop.title.trim().slice(0, 200) || target.title,
          category: target.category,
          environmentCategoryId: envId,
          subcategoryId: matchedSubcategory?.id ?? target.subcategoryId,
          subcategory: matchedSubcategory?.name ?? target.subcategory,
          matchedCategory,
          matchedSubcategory,
          environmentArchived: Boolean(matchedCategory?.archived),
          priority: effectivePriority,
          isRegularMust,
          isOneTime: !isRecurring && !isRegularMust,
          isRecurring,
          isFixedTime,
          remainingMinutes: estMin,
          originalEstimatedMinutes: estMin,
          alreadyCompletedMinutes: 0,
          plannedUnits: Math.max(0.1, Number(prop.plannedUnits) || 1),
          preservedCompletedUnits: 0,
          unitLabel: prop.unitLabel || target.unitLabel || 'step',
          startDate: target.startDate || matchedSubcategory?.startDate,
          dueDate: effectiveDueDate,
          dependsOnWorkKeys: deps,
          effectivePrefs: effPrefs,
          provenance: prefResult.provenance,
          splittable: prop.splittable ?? (target.splittable ?? !isFixedTime),
          explicitMinSessionMinutes: explicitMin,
          explicitMaxSessionMinutes: explicitMax,
          minSessionMinutes,
          maxSessionMinutes,
          requiredBreakMinutes: clampMinutes(effPrefs.requiredBreakMinutes ?? 0, 0, 120),
          maxSessionsPerDay: Math.max(1, Math.min(12, effPrefs.maxSessionsPerDay ?? 4)),
          energyRequirement: target.energyRequirement ?? matchedCategory?.defaultEnergyTier,
          aiRationale:
            prop.rationale.trim().slice(0, 400) ||
            `Actionable step for ${target.title}.`,
          stableOrderIndex: orderCounter++,
        });
        const list = workKeysByTargetId.get(target.id) ?? [];
        list.push(workKey);
        workKeysByTargetId.set(target.id, list);
      });
      continue;
    }

    if (uncoveredUnits <= 0) continue;

    // Deterministic work item generation from Target
    const minPerUnit = estimateTargetUnitMinutes(target, categoryDefaultMin);
    const rawTotalMinutes = Math.max(15, Math.round(uncoveredUnits * minPerUnit * multiplier));

    if (sessionPlan === 'paced') {
      const keptDays = keptDaysByTarget.get(target.id) ?? new Set<string>();
      for (const item of workItems) {
        if (item.targetId === target.id && item.pinnedDate) keptDays.add(item.pinnedDate);
      }
      const eligibleDays = listEligibleDays({
        from: [orderedHorizon[0] ?? todayDate, todayDate, target.startDate ?? ''].sort().pop()!,
        to: effectiveDueDate!,
        horizonSet,
        lastHorizonDate: orderedHorizon[orderedHorizon.length - 1] ?? todayDate,
        isEligible: (dayDate) =>
          evaluateDateEligibilityForScheduling({
            dayDate,
            effectivePrefs: effPrefs,
            subcategory: matchedSubcategory,
            environmentArchived: Boolean(matchedCategory?.archived),
            effectiveDueDate,
            todayDate,
          }).eligible,
      });
      const freeDays = eligibleDays.filter((d) => !keptDays.has(d));
      const days = freeDays.length > 0 ? freeDays : eligibleDays;
      // With a chosen session length each session keeps it; hours always follow from the amount.
      const timeFromAmount = isHourUnit(target.unitLabel) || explicitMin === undefined;
      const sessions = planDeadlinePace({
        remainingUnits: uncoveredUnits,
        availableDays: days.length,
        sessionMinutes: explicitMin ?? target.defaultSessionMinutes ?? categoryDefaultMin,
        ...(timeFromAmount ? { minutesPerUnit: minPerUnit * multiplier } : {}),
      })
        .map((s) => ({ ...s, dayDate: days[s.dayIndex] }))
        .filter((s) => horizonSet.has(s.dayDate));

      if (sessions.length > 0) {
        const unused = [...oldSessions];
        const takeOld = (match: (t: DistributionTaskInput) => boolean) => {
          const idx = unused.findIndex(match);
          return idx === -1 ? undefined : unused.splice(idx, 1)[0];
        };
        // Same-day tasks first, so that each keeps its details; then the others in date order.
        const sources = sessions.map((s) => takeOld((t) => t.dayDate === s.dayDate));
        const keys: string[] = [];
        sessions.forEach((session, idx) => {
          const source = sources[idx] ?? takeOld(() => true);
          const workKey = `target:${target.id}:${session.dayDate}`;
          keys.push(workKey);
          if (source) existingTaskIdToWorkKey.set(source.id, workKey);
          workItems.push({
            workKey,
            sourceKind: 'target_work',
            ...(source ? { sourceTaskId: source.id } : {}),
            pinnedDate: session.dayDate,
            isPacedSession: true,
            targetId: target.id,
            monthKey: target.monthKey || fallbackMonthKey,
            title: target.title,
            category: target.category,
            environmentCategoryId: envId,
            subcategoryId: matchedSubcategory?.id ?? target.subcategoryId,
            subcategory: matchedSubcategory?.name ?? target.subcategory,
            matchedCategory,
            matchedSubcategory,
            environmentArchived: Boolean(matchedCategory?.archived),
            priority: effectivePriority,
            isRegularMust: false,
            isOneTime: true,
            isRecurring: false,
            isFixedTime,
            remainingMinutes: session.minutes,
            originalEstimatedMinutes: session.minutes,
            alreadyCompletedMinutes: 0,
            plannedUnits: session.units,
            preservedCompletedUnits: 0,
            unitLabel: target.unitLabel || 'unit',
            startDate: target.startDate || matchedSubcategory?.startDate,
            dueDate: effectiveDueDate,
            dependsOnWorkKeys: [],
            effectivePrefs: effPrefs,
            provenance: prefResult.provenance,
            splittable: target.splittable ?? !isFixedTime,
            explicitMinSessionMinutes: explicitMin,
            explicitMaxSessionMinutes: explicitMax,
            minSessionMinutes,
            maxSessionMinutes,
            requiredBreakMinutes: clampMinutes(effPrefs.requiredBreakMinutes ?? 0, 0, 120),
            maxSessionsPerDay: Math.max(1, Math.min(12, effPrefs.maxSessionsPerDay ?? 4)),
            energyRequirement: target.energyRequirement ?? matchedCategory?.defaultEnergyTier,
            aiRationale: `${session.units} of ${uncoveredUnits} ${target.unitLabel || 'units'} left, spread evenly until ${effectiveDueDate}, for "${target.title}".`,
            stableOrderIndex: orderCounter++,
          });
        });
        for (const surplus of unused) existingTaskIdToWorkKey.set(surplus.id, keys[keys.length - 1]);
        workKeysByTargetId.set(target.id, [...(workKeysByTargetId.get(target.id) ?? []), ...keys]);
        continue;
      }
      // No possible day in this horizon: the item below reports why.
    }

    if (isRegularMust) {
      // Recurring must-do target: each required date runs a focused session of target/category size
      const perOccurrenceMinutes = clampMinutes(
        target.defaultSessionMinutes ??
          explicitMin ??
          (rawTotalMinutes <= 60 ? rawTotalMinutes : categoryDefaultMin),
        15,
        240
      );
      const baseMinPerUnit = minPerUnit > 0 ? minPerUnit : 1;
      const rawOccurrenceUnits = Number((perOccurrenceMinutes / baseMinPerUnit).toFixed(2));
      const perOccurrenceUnits = isSessionCountUnit(target.unitLabel)
        ? Math.min(1, uncoveredUnits)
        : uncoveredUnits >= 1
          ? Math.max(1, Math.min(uncoveredUnits, rawOccurrenceUnits))
          : Math.max(0.1, uncoveredUnits);
      const workKey = `target:${target.id}`;
      const sourceTaskIdByDate: Record<string, string> = {};
      for (const old of oldSessions) {
        sourceTaskIdByDate[old.dayDate] ??= old.id;
        existingTaskIdToWorkKey.set(old.id, workKey);
      }
      workItems.push({
        workKey,
        sourceKind: 'target_work',
        ...(sessionPlan === 'every_date'
          ? { skipDates: [...(keptDaysByTarget.get(target.id) ?? [])], sourceTaskIdByDate }
          : {}),
        targetId: target.id,
        monthKey: target.monthKey || fallbackMonthKey,
        title: target.title,
        category: target.category,
        environmentCategoryId: envId,
        subcategoryId: matchedSubcategory?.id ?? target.subcategoryId,
        subcategory: matchedSubcategory?.name ?? target.subcategory,
        matchedCategory,
        matchedSubcategory,
        environmentArchived: Boolean(matchedCategory?.archived),
        priority: effectivePriority,
        isRegularMust: true,
        isOneTime: false,
        isRecurring: true,
        isFixedTime,
        remainingMinutes: perOccurrenceMinutes,
        originalEstimatedMinutes: perOccurrenceMinutes,
        alreadyCompletedMinutes: 0,
        plannedUnits: perOccurrenceUnits,
        ...(isSessionCountUnit(target.unitLabel)
          ? { maxOccurrences: Math.ceil(uncoveredUnits) }
          : { unitsLeft: uncoveredUnits }),
        preservedCompletedUnits: 0,
        unitLabel: target.unitLabel || 'session',
        startDate: target.startDate || matchedSubcategory?.startDate,
        dueDate: effectiveDueDate,
        dependsOnWorkKeys: [],
        effectivePrefs: effPrefs,
        provenance: prefResult.provenance,
        splittable: target.splittable ?? !isFixedTime,
        explicitMinSessionMinutes: explicitMin,
        explicitMaxSessionMinutes: explicitMax,
        minSessionMinutes,
        maxSessionMinutes,
        requiredBreakMinutes: clampMinutes(effPrefs.requiredBreakMinutes ?? 0, 0, 120),
        maxSessionsPerDay: Math.max(1, Math.min(12, effPrefs.maxSessionsPerDay ?? 4)),
        energyRequirement: target.energyRequirement ?? matchedCategory?.defaultEnergyTier,
        aiRationale: `Recurring required work for "${target.title}".`,
        stableOrderIndex: orderCounter++,
      });
      const list = workKeysByTargetId.get(target.id) ?? [];
      list.push(workKey);
      workKeysByTargetId.set(target.id, list);
    } else {
      // Non-recurring target work: single NormalizedWorkItem carrying remaining minutes across horizon
      const boundedTotalMinutes = Math.min(720 * 14, Math.max(15, rawTotalMinutes));
      const workKey = `target:${target.id}`;
      workItems.push({
        workKey,
        sourceKind: 'target_work',
        targetId: target.id,
        monthKey: target.monthKey || fallbackMonthKey,
        title: target.title,
        category: target.category,
        environmentCategoryId: envId,
        subcategoryId: matchedSubcategory?.id ?? target.subcategoryId,
        subcategory: matchedSubcategory?.name ?? target.subcategory,
        matchedCategory,
        matchedSubcategory,
        environmentArchived: Boolean(matchedCategory?.archived),
        priority: effectivePriority,
        isRegularMust: false,
        isOneTime: true,
        isRecurring: false,
        isFixedTime,
        remainingMinutes: boundedTotalMinutes,
        originalEstimatedMinutes: boundedTotalMinutes,
        alreadyCompletedMinutes: 0,
        plannedUnits: uncoveredUnits,
        preservedCompletedUnits: 0,
        unitLabel: target.unitLabel || 'unit',
        startDate: target.startDate || matchedSubcategory?.startDate,
        dueDate: effectiveDueDate,
        dependsOnWorkKeys: [],
        effectivePrefs: effPrefs,
        provenance: prefResult.provenance,
        splittable: target.splittable ?? !isFixedTime,
        explicitMinSessionMinutes: explicitMin,
        explicitMaxSessionMinutes: explicitMax,
        minSessionMinutes,
        maxSessionMinutes,
        requiredBreakMinutes: clampMinutes(effPrefs.requiredBreakMinutes ?? 0, 0, 120),
        maxSessionsPerDay: Math.max(1, Math.min(12, effPrefs.maxSessionsPerDay ?? 4)),
        energyRequirement: target.energyRequirement ?? matchedCategory?.defaultEnergyTier,
        aiRationale: `Remaining target work (${uncoveredUnits} ${target.unitLabel}) for "${target.title}".`,
        stableOrderIndex: orderCounter++,
      });
      const list = workKeysByTargetId.get(target.id) ?? [];
      list.push(workKey);
      workKeysByTargetId.set(target.id, list);
    }
  }

  // Resolve existing task ID dependencies onto workKeys.
  // Only genuinely completed prerequisites are satisfied; cancelled or missing prerequisites
  // receive an unresolved work key so downstream validation keeps the dependent blocked.
  for (const item of workItems) {
    const depIds = rawTaskDependencies.get(item.workKey) ?? [];
    for (const depId of depIds) {
      if (completedSourceIds.has(depId) && !cancelledSourceIds.has(depId)) continue;
      const depWorkKey = existingTaskIdToWorkKey.get(depId) ?? `task:${depId}`;
      if (!item.dependsOnWorkKeys.includes(depWorkKey)) {
        item.dependsOnWorkKeys.push(depWorkKey);
      }
    }
  }

  // Apply Target-level ordering constraints (mustHappenBeforeTargetId / mustHappenAfterTargetId) safely
  const itemByKey = new Map(workItems.map((w) => [w.workKey, w]));
  const createsCycle = (fromKey: string, prereqKey: string): boolean => {
    if (fromKey === prereqKey) return true;
    const visited = new Set<string>();
    const stack = [prereqKey];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === fromKey) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const node = itemByKey.get(cur);
      if (node) {
        for (const dep of node.dependsOnWorkKeys) stack.push(dep);
      }
    }
    return false;
  };

  for (const item of workItems) {
    const afterTargetId = item.effectivePrefs.mustHappenAfterTargetId;
    if (afterTargetId && afterTargetId !== item.targetId) {
      for (const prereqKey of workKeysByTargetId.get(afterTargetId) ?? []) {
        if (!item.dependsOnWorkKeys.includes(prereqKey) && !createsCycle(item.workKey, prereqKey)) {
          item.dependsOnWorkKeys.push(prereqKey);
        } else if (createsCycle(item.workKey, prereqKey)) {
          normalizationWarnings.push(
            `Skipped cyclic target dependency between "${item.title}" and target ${afterTargetId}.`
          );
        }
      }
    }

    const beforeTargetId = item.effectivePrefs.mustHappenBeforeTargetId;
    if (beforeTargetId && beforeTargetId !== item.targetId) {
      for (const downstreamKey of workKeysByTargetId.get(beforeTargetId) ?? []) {
        const downstream = itemByKey.get(downstreamKey);
        if (
          downstream &&
          !downstream.dependsOnWorkKeys.includes(item.workKey) &&
          !createsCycle(downstream.workKey, item.workKey)
        ) {
          downstream.dependsOnWorkKeys.push(item.workKey);
        }
      }
    }
  }

  return {
    workItems,
    preservedCompletedTasks,
    preservedLockedTasks,
    preservedInProgressTasks,
    replacedTaskIds,
    completedSourceIds,
    normalizationWarnings,
  };
}
