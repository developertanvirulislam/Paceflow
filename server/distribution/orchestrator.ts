import type { AvailabilitySource, DayCapacityStatus } from '../../shared/capacityEngine.ts';
import { DEFAULT_USER_TIMEZONE, hhmmToMinutes } from '../../shared/classRoutine.ts';
import { formatRecurrenceSummary } from '../../shared/recurrenceEngine.ts';
import { formatPreferenceSummary } from '../../shared/schedulingPreferences.ts';
import { generateAIProposals, type ProposalAIService } from './aiProposalAdapter.ts';
import { calculateHorizonCapacity } from './capacityCalculator.ts';
import { analyzeConflictsAndAccounting } from './conflictAnalyzer.ts';
import { validateSchedule } from './constraintValidator.ts';
import { allocateByPriorityAndUrgency } from './priorityAllocator.ts';
import { resolveRecurrenceSchedule } from './recurrenceResolver.ts';
import { shortestTotal } from './sessionLengths.ts';
import { splitIntoSchedulableSessions } from './sessionSplitter.ts';
import { getTodayDateInTimeZone, normalizeWorkItems } from './taskNormalizer.ts';
import { optimizeTimeSlots } from './timeSlotOptimizer.ts';
import type {
  AICandidateTaskProposal,
  AIProposalAdapterResult,
  CapacityCalculationResult,
  DayAvailability,
  DistributionDraftOutput,
  DistributionEngineRequest,
  DistributionEngineResult,
  NormalizationResult,
  PlacedSession,
  RecurrenceResolutionResult,
} from './types.ts';

/** How often work may be planned again when the free gaps of its days are too short. */
const MAX_FIT_ROUNDS = 8;

/** Lower ceilings for the work of a day, in minutes by date. */
interface DayLimits {
  required: Map<string, number>;
  movable: Map<string, number>;
}

function groupProposalsByTargetId(
  proposals?: AICandidateTaskProposal[]
): Map<string, AICandidateTaskProposal[]> | undefined {
  if (!proposals || proposals.length === 0) return undefined;
  const map = new Map<string, AICandidateTaskProposal[]>();
  for (const prop of proposals) {
    if (!prop || !prop.targetId) continue;
    const list = map.get(prop.targetId) ?? [];
    list.push(prop);
    map.set(prop.targetId, list);
  }
  return map.size > 0 ? map : undefined;
}

function addDaysYYYYMMDD(dayDate: string, days: number): string {
  const ms = Date.parse(`${dayDate}T12:00:00Z`);
  if (!Number.isFinite(ms)) return dayDate;
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

function generateNextDates(afterDate: string, count: number): string[] {
  const out: string[] = [];
  for (let i = 1; i <= count; i++) {
    out.push(addDaysYYYYMMDD(afterDate, i));
  }
  return out;
}

function freshDays(
  days: Map<string, DayAvailability>,
  limits: DayLimits
): Map<string, DayAvailability> {
  return new Map(
    [...days].map(([dayDate, day]) => [
      dayDate,
      {
        ...day,
        computation: { ...day.computation },
        occupiedIntervals: day.occupiedIntervals.map((o) => ({ ...o })),
        requiredWorkLimitMinutes: limits.required.get(dayDate),
        movableWorkLimitMinutes: limits.movable.get(dayDate),
      },
    ])
  );
}

/**
 * Divides the work over the days, cuts it into sessions and gives each session its time.
 * A day of 'full_day' planning can be filled up to its last minutes, so a session can find only gaps
 * that are too short. The work is then planned again: with shorter daily sessions on that day, and
 * with less of the work that may move to another day.
 */
function placeWork(recurrence: RecurrenceResolutionResult, capacity: CapacityCalculationResult) {
  const { orderedDates } = capacity;
  const limits: DayLimits = { required: new Map(), movable: new Map() };

  for (let round = 1; ; round++) {
    const daysByDate = freshDays(capacity.daysByDate, limits);

    // 4. Priority-First & Capacity-Aware Allocation (Regular Must -> Critical -> High -> Medium -> Low)
    const allocation = allocateByPriorityAndUrgency({
      mandatoryByDate: recurrence.mandatoryByDate,
      flexibleItems: recurrence.flexibleItems,
      daysByDate,
      orderedDates,
    });

    // 5. Session Splitting & Consolidation
    const splitting = splitIntoSchedulableSessions({
      allocationsByDate: allocation.allocationsByDate,
      daysByDate,
      orderedDates,
    });

    // 6. Time Slot Optimization (Soft Preferred Windows + Deterministic Fallback)
    const optimization = optimizeTimeSlots({
      sessionsByDate: splitting.sessionsByDate,
      daysByDate,
      orderedDates,
    });

    const tooFull: DayLimits = { required: new Map(), movable: new Map() };
    for (const { session, reasonCode } of optimization.unplacedSessions) {
      const { dayDate, isRegularMust, estimatedMinutes } = session;
      const day = daysByDate.get(dayDate);
      if (
        reasonCode !== 'insufficient_daily_capacity' ||
        day?.computation.availabilityMode !== 'full_day'
      ) {
        continue;
      }
      if (!isRegularMust) {
        const limit = tooFull.movable.get(dayDate) ?? day.allocatedMinutes;
        tooFull.movable.set(dayDate, limit - estimatedMinutes);
        continue;
      }
      const required = (allocation.allocationsByDate.get(dayDate) ?? [])
        .filter((chunk) => chunk.isRegularMust)
        .map((chunk) => ({ minutes: chunk.allocatedMinutes }));
      const planned = required.reduce((sum, { minutes }) => sum + minutes, 0);
      if (planned <= shortestTotal(required)) continue;
      tooFull.required.set(
        dayDate,
        (tooFull.required.get(dayDate) ?? planned) - estimatedMinutes
      );
    }
    if (tooFull.required.size + tooFull.movable.size === 0 || round >= MAX_FIT_ROUNDS) {
      return { capacity: { ...capacity, daysByDate }, allocation, splitting, optimization };
    }
    for (const [dayDate, limit] of tooFull.required) limits.required.set(dayDate, limit);
    for (const [dayDate, limit] of tooFull.movable) limits.movable.set(dayDate, limit);
  }
}

/**
 * Old tasks that Apply must not remove, because the new plan has no session in their place:
 * a user's own task that found no time, and a daily session of today whose time is already over
 * (to be marked done or missed).
 */
function findTasksToKeep(
  request: DistributionEngineRequest,
  normalization: NormalizationResult,
  acceptedSessions: PlacedSession[]
): Set<string> {
  const placedSourceIds = new Set(acceptedSessions.map((s) => s.sourceTaskId));
  const placedWorkKeys = new Set(acceptedSessions.map((s) => s.workKey));
  const keep = new Set<string>();

  for (const item of normalization.workItems) {
    if (item.sourceKind === 'existing_task' && item.sourceTaskId && !placedWorkKeys.has(item.workKey)) {
      keep.add(item.sourceTaskId);
    }
    const oldSessionOfToday = item.isRegularMust && item.sourceTaskIdByDate?.[request.todayDate];
    if (oldSessionOfToday && !placedSourceIds.has(oldSessionOfToday)) {
      const task = request.existingTasks?.find((t) => t.id === oldSessionOfToday);
      const endMin = hhmmToMinutes(task?.scheduledTime ?? '24:00') + (task?.estimatedMinutes ?? 0);
      if (endMin <= (request.elapsedTodayMinutes ?? 0)) keep.add(oldSessionOfToday);
    }
  }
  return keep;
}

function runSingleHorizonPass(params: {
  request: DistributionEngineRequest;
  aiProposalsByTargetId?: Map<string, AICandidateTaskProposal[]>;
  aiResult?: AIProposalAdapterResult;
  safetyLimitReached: boolean;
  maxHorizonDays?: number;
  initialHorizonDays: number;
}) {
  const {
    request,
    aiProposalsByTargetId,
    aiResult,
    safetyLimitReached,
    maxHorizonDays,
    initialHorizonDays,
  } = params;
  const timeZone = request.timeZone || DEFAULT_USER_TIMEZONE;
  const todayDate = request.todayDate || getTodayDateInTimeZone(timeZone);
  const targetTitleById = new Map(request.targets.map((t) => [t.id, t.title]));

  // 1. Normalize Targets, Existing Pending/Partial Tasks, and AI Proposals
  const normalization = normalizeWorkItems(
    {
      ...request,
      todayDate,
      timeZone,
    },
    aiProposalsByTargetId
  );

  // 2. Calculate Daily Usable Capacity & Free Intervals across Horizon
  const horizonCapacity = calculateHorizonCapacity({
    request: {
      ...request,
      todayDate,
      timeZone,
    },
    preservedLockedTasks: normalization.preservedLockedTasks,
    preservedInProgressTasks: normalization.preservedInProgressTasks,
  });

  // 3. Resolve Recurrence Rules, Eligibility & Regular Must Occurrences
  const recurrence = resolveRecurrenceSchedule({
    workItems: normalization.workItems,
    horizonDates: horizonCapacity.orderedDates,
    todayDate,
    subcategories: request.subcategories,
    existingTasks: request.existingTasks,
  });

  // 4-6. Allocation, Session Splitting & Time Slots
  const { capacity, allocation, splitting, optimization } = placeWork(recurrence, horizonCapacity);

  // 7. Independent Constraint Validation Gate
  const itemsByWorkKey = new Map(normalization.workItems.map((w) => [w.workKey, w]));
  const validation = validateSchedule({
    placedSessions: optimization.placedSessions,
    daysByDate: capacity.daysByDate,
    completedSourceIds: normalization.completedSourceIds,
    todayDate,
    horizonDates: capacity.orderedDates,
    itemsByWorkKey,
  });

  // 8. Conflict Diagnostics, Capacity Breakdown & Accounting Summary
  const analysis = analyzeConflictsAndAccounting({
    request: {
      ...request,
      todayDate,
      timeZone,
    },
    normalization,
    recurrence,
    capacity,
    allocation,
    splitting,
    optimization,
    validation,
    aiWarnings: aiResult?.warnings,
    safetyLimitReached,
    maxHorizonDays,
  });

  const tasksToKeep = findTasksToKeep({ ...request, todayDate }, normalization, validation.acceptedSessions);
  const replacedTaskIds = normalization.replacedTaskIds.filter((id) => !tasksToKeep.has(id));

  const sessionIndexByKey = new Map<string, number>();
  validation.acceptedSessions.forEach((s, idx) => {
    sessionIndexByKey.set(s.sessionKey, idx);
  });

  const tasks: DistributionDraftOutput[] = validation.acceptedSessions.map((s) => {
    const depIndices = s.dependsOnSessionKeys
      .map((dk) => sessionIndexByKey.get(dk))
      .filter((idx): idx is number => idx !== undefined);
    const normItem = itemsByWorkKey.get(s.workKey);

    const recurrenceSummary = s.matchedSubcategory && s.matchedSubcategory.recurrenceType !== 'flexible'
      ? formatRecurrenceSummary(
          s.matchedSubcategory.recurrenceType,
          s.matchedSubcategory.recurrenceConfig,
          {
            startDate: s.matchedSubcategory.startDate,
            endDate: s.matchedSubcategory.endDate,
          }
        )
      : formatPreferenceSummary(s.effectivePrefs, targetTitleById);

    return {
      workKey: s.workKey,
      targetId: s.targetId,
      dayDate: s.dayDate,
      title: s.title,
      category: s.category,
      environmentCategoryId: s.environmentCategoryId,
      subcategoryId: s.subcategoryId,
      subcategory: s.subcategory,
      plannedUnits: s.plannedUnits,
      ...(s.preservedCompletedUnits > 0 ? { completedUnits: s.preservedCompletedUnits } : {}),
      ...(s.alreadyCompletedMinutes > 0
        ? { alreadyCompletedMinutes: s.alreadyCompletedMinutes }
        : {}),
      unitLabel: s.unitLabel,
      estimatedMinutes: s.estimatedMinutes,
      timeBlock: s.timeBlock,
      scheduledTime: s.scheduledTime,
      endTime: s.endTime,
      aiRationale: s.aiRationale,
      priority: s.priority,
      dueDate: s.dueDate,
      energyRequirement: s.energyRequirement,
      recurrenceSummary,
      ...(normItem?.taskRecurrence ? { recurrence: normItem.taskRecurrence } : {}),
      preferenceCompatibility: s.preferenceMatch,
      sourceTaskId: s.sourceTaskId,
      splitGroupId: s.splitGroupId,
      partIndex: s.partIndex,
      partTotal: s.partTotal,
      stepNumber: s.partIndex,
      stepTotal: s.partTotal,
      ...(depIndices.length > 0 ? { dependencyIndex: depIndices } : {}),
      ...(s.dependsOnSessionKeys.length > 0
        ? { dependsOnSessionKeys: s.dependsOnSessionKeys }
        : {}),
      isRegularMust: s.isRegularMust,
      ...(s.shortenedFromMinutes ? { shortenedFromMinutes: s.shortenedFromMinutes } : {}),
      schedulingPreferences: s.effectivePrefs,
      scheduleExplanation: s.scheduleExplanation,
    };
  });

  const availabilitySourceSummary: Record<AvailabilitySource, number> = {
    daily_override: 0,
    recurring_weekday: 0,
    weekend_rule: 0,
    weekday_rule: 0,
    missing_fallback: 0,
  };
  const dayCapacityStatusByDate: Record<string, DayCapacityStatus> = {};

  for (const dayDate of capacity.orderedDates) {
    const day = capacity.daysByDate.get(dayDate)!;
    availabilitySourceSummary[day.computation.availabilitySource]++;
    dayCapacityStatusByDate[dayDate] = day.computation.capacityStatus;
  }

  const missedTasksConsideredCount = normalization.workItems.filter(
    (w) => w.sourceKind === 'existing_task' && w.existingDayDate && w.existingDayDate < todayDate
  ).length;

  const usingAI =
    request.distributionMode === 'ai' &&
    Boolean(aiProposalsByTargetId && aiProposalsByTargetId.size > 0) &&
    !aiResult?.usedFallbackToManual;

  const effectiveHorizonDays = capacity.orderedDates.length;
  const extendedDatesCount = Math.max(0, effectiveHorizonDays - initialHorizonDays);

  const horizonStatus: DistributionEngineResult['horizonStatus'] = safetyLimitReached
    ? 'incomplete'
    : analysis.pendingItems.length > 0
    ? 'complete_with_pending'
    : 'complete';

  const strategySummary =
    aiResult?.strategySummary ||
    `Scheduled ${tasks.length} session(s), ${Math.floor(analysis.weeklyBalance.totalScheduledMinutes / 60)}h ${analysis.weeklyBalance.totalScheduledMinutes % 60}m of work, across ${effectiveHorizonDays} day(s).`;

  const weeklyPacingNote =
    aiResult?.weeklyPacingNote ||
    (safetyLimitReached
      ? `Reached horizon safety limit (${maxHorizonDays} days); ${analysis.pendingItems.length} item(s) remain incomplete.`
      : extendedDatesCount > 0 && analysis.pendingItems.length === 0
      ? `Extended horizon by ${extendedDatesCount} day(s) to schedule all eligible work within daily capacity.`
      : analysis.unscheduledItems.length > 0
      ? `${analysis.unscheduledItems.length} item(s) remain pending due to hard constraints or horizon bounds.`
      : `Remaining capacity across horizon: ${analysis.weeklyBalance.totalRemainingCapacityMinutes ?? 0}m.`);

  const result: DistributionEngineResult = {
    tasks,
    dailyBreakdown: analysis.dailyBreakdown,
    weeklyBalance: analysis.weeklyBalance,
    conflicts: analysis.conflicts,
    unscheduledItems: analysis.unscheduledItems,
    pendingItems: analysis.pendingItems,
    brandAnalytics: analysis.brandAnalytics,
    accounting: analysis.accounting,
    rebalanceSummary: {
      mode: request.mode,
      preservedCompletedCount: normalization.preservedCompletedTasks.length,
      preservedLockedCount: normalization.preservedLockedTasks.length,
      missedTasksConsideredCount,
      rescheduledPendingCount: replacedTaskIds.length,
      replacedTaskIds,
    },
    replacedTaskIds,
    preservedCompletedCount: normalization.preservedCompletedTasks.length,
    preservedLockedCount: normalization.preservedLockedTasks.length,
    preservedInProgressCount: normalization.preservedInProgressTasks.length,
    strategySummary,
    weeklyPacingNote,
    distributionMode: request.distributionMode,
    generationMethod: usingAI ? 'ai' : 'deterministic',
    modelId: aiResult?.aiMeta?.model,
    aiMeta: aiResult?.aiMeta,
    availabilitySourceSummary,
    dayCapacityStatusByDate,
    validationViolations: validation.violations,
    normalizationWarnings: normalization.normalizationWarnings,
    horizonStatus,
    safetyLimitReached,
    initialHorizonDays,
    effectiveHorizonDays,
    extendedDatesCount,
    ...(maxHorizonDays !== undefined ? { maxHorizonDays } : {}),
  };

  return {
    result,
    normalization,
    recurrence,
    allocation,
    optimization,
    validation,
    orderedDates: capacity.orderedDates,
  };
}

export function hasExtendableUnscheduledWork(params: {
  pass: ReturnType<typeof runSingleHorizonPass>;
  lastHorizonDate: string;
}): boolean {
  const { pass, lastHorizonDate } = params;
  const itemsByWorkKey = new Map(pass.normalization.workItems.map((w) => [w.workKey, w]));

  const unplacedOrRejectedWorkKeys = new Set<string>([
    ...pass.allocation.unallocatedRecords
      .filter((r) => {
        const item = itemsByWorkKey.get(r.workKey);
        return item && !item.isRegularMust && !item.isPacedSession;
      })
      .map((r) => r.workKey),
    ...pass.optimization.unplacedSessions
      .filter((u) => !u.session.isRegularMust && !itemsByWorkKey.get(u.session.workKey)?.isPacedSession)
      .map((u) => u.session.workKey),
    ...pass.validation.rejectedSessions
      .filter((r) => {
        const item = itemsByWorkKey.get(r.workKey);
        return item && !item.isRegularMust;
      })
      .map((r) => r.workKey),
  ]);

  if (unplacedOrRejectedWorkKeys.size === 0) {
    return false;
  }

  // Index diagnostics once per pass so classifying many unresolved tasks does not
  // repeatedly scan the full diagnostics/session arrays.
  const ineligibleReasonByWorkKey = new Map<string, string>();
  for (const diagnostic of pass.recurrence.ineligibleDiagnostics) {
    if (!ineligibleReasonByWorkKey.has(diagnostic.workKey)) {
      ineligibleReasonByWorkKey.set(diagnostic.workKey, diagnostic.reasonCode);
    }
  }
  const fixedSleepCollisionWorkKeys = new Set(
    pass.optimization.unplacedSessions
      .filter((unplaced) => unplaced.reasonCode === 'sleep_protected_overlap')
      .map((unplaced) => unplaced.session.workKey)
  );

  // Classify each unresolved non-recurring work item: is it permanently hard-blocked or potentially schedulable on future dates?
  const hardBlockedCache = new Map<string, boolean>();
  const isPermanentlyHardBlocked = (workKey: string, visiting = new Set<string>()): boolean => {
    if (hardBlockedCache.has(workKey)) return hardBlockedCache.get(workKey)!;
    if (visiting.has(workKey)) return true;
    visiting.add(workKey);

    const item = itemsByWorkKey.get(workKey);
    if (!item) {
      hardBlockedCache.set(workKey, true);
      return true;
    }

    // Ineligible diagnostics (contradiction, archived, inactive, exhausted specific_dates, past dueDate)
    const ineligibleReason = ineligibleReasonByWorkKey.get(workKey);
    if (ineligibleReason) {
      if (
        ineligibleReason === 'INVALID_RECURRENCE_CONFIGURATION' ||
        ineligibleReason === 'SUBCATEGORY_INACTIVE' ||
        ineligibleReason === 'CATEGORY_OR_SUBCATEGORY_ARCHIVED' ||
        ineligibleReason === 'DEADLINE_WINDOW_EXHAUSTED'
      ) {
        hardBlockedCache.set(workKey, true);
        return true;
      }
    }

    if (item.environmentArchived || (item.matchedSubcategory && item.matchedSubcategory.status !== 'active')) {
      hardBlockedCache.set(workKey, true);
      return true;
    }

    // Deadline already reached or passed
    if (item.dueDate && item.dueDate <= lastHorizonDate) {
      hardBlockedCache.set(workKey, true);
      return true;
    }

    // Specific dates with no future dates remaining
    if (item.effectivePrefs.workFrequency === 'specific_dates') {
      const hasFutureSpecific = (item.effectivePrefs.specificDates ?? []).some(
        (d) => d > lastHorizonDate
      );
      if (!hasFutureSpecific) {
        hardBlockedCache.set(workKey, true);
        return true;
      }
    }

    // Task recurrence endDate reached
    if (item.taskRecurrence?.endDate && item.taskRecurrence.endDate <= lastHorizonDate) {
      hardBlockedCache.set(workKey, true);
      return true;
    }

    // Fixed-time item colliding with protected sleep window
    const fixedSleepCollision = item.isFixedTime && fixedSleepCollisionWorkKeys.has(workKey);
    if (fixedSleepCollision) {
      hardBlockedCache.set(workKey, true);
      return true;
    }

    // Dependency on a permanently hard-blocked prerequisite
    for (const depKey of item.dependsOnWorkKeys) {
      if (isPermanentlyHardBlocked(depKey, visiting)) {
        hardBlockedCache.set(workKey, true);
        return true;
      }
    }

    hardBlockedCache.set(workKey, false);
    return false;
  };

  for (const wk of unplacedOrRejectedWorkKeys) {
    if (!isPermanentlyHardBlocked(wk)) {
      return true;
    }
  }
  return false;
}

function executeDeterministicPipeline(params: {
  request: DistributionEngineRequest;
  aiProposalsByTargetId?: Map<string, AICandidateTaskProposal[]>;
  aiResult?: AIProposalAdapterResult;
}): DistributionEngineResult {
  const { request, aiProposalsByTargetId, aiResult } = params;
  const initialDates = [...new Set(request.datesToPlan)].sort();
  const initialHorizonDays = initialDates.length;

  if (!request.unlimitedHorizon || initialDates.length === 0) {
    return runSingleHorizonPass({
      request: {
        ...request,
        datesToPlan: initialDates,
      },
      aiProposalsByTargetId,
      aiResult,
      safetyLimitReached: false,
      initialHorizonDays,
    }).result;
  }

  const maxHorizonDays = Math.max(
    initialHorizonDays,
    Math.min(365, Math.round(Number(request.maxHorizonDays) || 180))
  );
  const chunkDays = Math.max(1, Math.min(30, Math.round(Number(request.horizonChunkDays) || 30)));

  let currentDates = [...initialDates];
  let pass = runSingleHorizonPass({
    request: {
      ...request,
      datesToPlan: currentDates,
    },
    aiProposalsByTargetId,
    aiResult,
    safetyLimitReached: false,
    maxHorizonDays,
    initialHorizonDays,
  });

  while (
    hasExtendableUnscheduledWork({
      pass,
      lastHorizonDate: currentDates[currentDates.length - 1],
    }) &&
    currentDates.length < maxHorizonDays
  ) {
    const remainingBudget = maxHorizonDays - currentDates.length;
    const step = Math.min(chunkDays, remainingBudget);
    const nextChunk = generateNextDates(currentDates[currentDates.length - 1], step);
    currentDates = [...currentDates, ...nextChunk];

    pass = runSingleHorizonPass({
      request: {
        ...request,
        datesToPlan: currentDates,
      },
      aiProposalsByTargetId,
      aiResult,
      safetyLimitReached: false,
      maxHorizonDays,
      initialHorizonDays,
    });
  }

  const stillHasExtendableWork = hasExtendableUnscheduledWork({
    pass,
    lastHorizonDate: currentDates[currentDates.length - 1],
  });
  const safetyLimitReached = stillHasExtendableWork && currentDates.length >= maxHorizonDays;

  // Trim trailing unused extended dates (beyond the last date carrying any non-recurring task) so we do not spawn extra trailing recurring tasks
  const initialLastDate = initialDates[initialDates.length - 1];
  if (!safetyLimitReached && currentDates.length > initialDates.length) {
    let maxNonRecurringDate = initialLastDate;
    for (const t of pass.result.tasks) {
      if (!t.isRegularMust && t.dayDate > maxNonRecurringDate) {
        maxNonRecurringDate = t.dayDate;
      }
    }
    const trimmedDates = currentDates.filter((d) => d <= maxNonRecurringDate);
    if (trimmedDates.length >= initialDates.length && trimmedDates.length < currentDates.length) {
      pass = runSingleHorizonPass({
        request: {
          ...request,
          datesToPlan: trimmedDates,
        },
        aiProposalsByTargetId,
        aiResult,
        safetyLimitReached: false,
        maxHorizonDays,
        initialHorizonDays,
      });
      return pass.result;
    }
  }

  if (safetyLimitReached) {
    pass = runSingleHorizonPass({
      request: {
        ...request,
        datesToPlan: currentDates,
      },
      aiProposalsByTargetId,
      aiResult,
      safetyLimitReached: true,
      maxHorizonDays,
      initialHorizonDays,
    });
  }

  return pass.result;
}

export function runDeterministicDistribution(
  request: DistributionEngineRequest
): DistributionEngineResult {
  return executeDeterministicPipeline({
    request,
    aiProposalsByTargetId: groupProposalsByTargetId(request.aiProposalsOverride),
  });
}

export async function runDistributionEngine(
  request: DistributionEngineRequest,
  deps?: { aiService?: ProposalAIService }
): Promise<DistributionEngineResult> {
  const overrideMap = groupProposalsByTargetId(request.aiProposalsOverride);
  if (request.distributionMode !== 'ai' || overrideMap) {
    return executeDeterministicPipeline({
      request,
      aiProposalsByTargetId: overrideMap,
    });
  }

  const aiResult = await generateAIProposals(request, deps?.aiService);
  return executeDeterministicPipeline({
    request,
    aiProposalsByTargetId: aiResult.proposalsByTargetId,
    aiResult,
  });
}
