import {
  type ConflictAlternativeOption,
  type ConflictReasonCode,
  mapConflictReasonToConditionCode,
  type SchedulingConflictDiagnostic,
  type StandardConflictConditionCode,
} from '../../shared/schedulingPreferences.ts';
import type {
  DailyCapacityBreakdown,
  ScheduleAccountingSummary,
  TargetCategory,
  UnscheduledTaskItem,
  WeeklyBalanceSummary,
} from '../../src/types.ts';
import type {
  BrandAnalyticsEntry,
  CapacityCalculationResult,
  ConflictAnalysisResult,
  DistributionEngineRequest,
  NormalizationResult,
  PendingWorkItem,
  PriorityAllocationResult,
  RecurrenceResolutionResult,
  SessionSplittingResult,
  TimeSlotOptimizationResult,
  ConstraintValidationResult,
} from './types.ts';

function isHardConstraintBlocker(
  reasonCode: ConflictReasonCode,
  conditionCode: StandardConflictConditionCode
): boolean {
  if (
    conditionCode === 'DEADLINE_WINDOW_EXHAUSTED' ||
    conditionCode === 'DEPENDENCY_BLOCKED' ||
    conditionCode === 'FIXED_COMMITMENT_CONFLICT' ||
    conditionCode === 'SLEEP_SCHEDULE_CONFLICT'
  ) {
    return true;
  }
  return (
    reasonCode === 'sleep_protected_overlap' ||
    reasonCode === 'class_overlap' ||
    reasonCode === 'google_calendar_overlap' ||
    reasonCode === 'fixed_time_unavailable' ||
    reasonCode === 'impossible_constraint' ||
    reasonCode === 'SUBCATEGORY_INACTIVE' ||
    reasonCode === 'CATEGORY_OR_SUBCATEGORY_ARCHIVED' ||
    reasonCode === 'INVALID_RECURRENCE_CONFIGURATION'
  );
}

function resolveBrandBucket(params: {
  subcategoryId?: string;
  subcategory?: string;
  title?: string;
  targetTitle?: string;
}): { brandKey: string; subcategoryId?: string; subcategoryName: string } {
  const combined = `${params.subcategory || ''} ${params.title || ''} ${params.targetTitle || ''}`.toLowerCase();
  if (/\bfabricode\b/.test(combined) && !/\btara\b|\btarar\b/.test(combined)) {
    return {
      brandKey: params.subcategoryId || 'brand:fabricode',
      subcategoryId: params.subcategoryId,
      subcategoryName: params.subcategory?.trim() || 'Fabricode',
    };
  }
  if (/\btara\b|\btarar\b/.test(combined) && !/\bfabricode\b/.test(combined)) {
    return {
      brandKey: params.subcategoryId || 'brand:tara',
      subcategoryId: params.subcategoryId,
      subcategoryName: params.subcategory?.trim() || 'Tara',
    };
  }
  if (params.subcategoryId) {
    return {
      brandKey: `sub:${params.subcategoryId}`,
      subcategoryId: params.subcategoryId,
      subcategoryName: params.subcategory?.trim() || params.subcategoryId,
    };
  }
  if (params.subcategory?.trim()) {
    return {
      brandKey: `name:${params.subcategory.trim().toLowerCase()}`,
      subcategoryName: params.subcategory.trim(),
    };
  }
  return {
    brandKey: 'general',
    subcategoryName: 'General',
  };
}

function buildAlternativesForReason(
  reasonCode: ConflictReasonCode,
  dayDate?: string
): ConflictAlternativeOption[] {
  const condition = mapConflictReasonToConditionCode(reasonCode);
  switch (condition) {
    case 'FIXED_COMMITMENT_CONFLICT':
    case 'PREFERRED_WINDOW_UNAVAILABLE':
      return [
        {
          actionType: 'shift_time_window',
          label: 'Switch to flexible preferred window',
          description: 'Allow placement in another open daytime slot when the preferred window is busy.',
          suggestedDayDate: dayDate,
        },
        {
          actionType: 'relax_fixed_time',
          label: 'Relax fixed-time lock',
          description: 'Change flexibility from Fixed Time to Preferred Window so the engine can move it.',
        },
      ];
    case 'DAILY_CAPACITY_EXCEEDED':
    case 'WEEKLY_CAPACITY_EXCEEDED':
      return [
        {
          actionType: 'split_across_days',
          label: 'Carry forward across additional days',
          description: 'Allow multi-day carry-forward or increase daily focus budget.',
        },
        {
          actionType: 'move_lower_priority_task',
          label: 'Defer lower-priority items',
          description: 'Lower priority on competing items to reserve daily capacity.',
        },
      ];
    case 'DEADLINE_WINDOW_EXHAUSTED':
      return [
        {
          actionType: 'adjust_deadline',
          label: 'Extend target deadline',
          description: 'Move the due date later to give remaining tasks enough daily capacity.',
        },
        {
          actionType: 'split_across_days',
          label: 'Increase daily availability',
          description: 'Add available hours before the deadline so remaining units fit cleanly.',
        },
      ];
    case 'SLEEP_SCHEDULE_CONFLICT':
      return [
        {
          actionType: 'shift_time_window',
          label: 'Move into awake daytime hours',
          description: 'Select an awake daytime window outside protected sleep/recovery hours.',
        },
      ];
    default:
      return [
        {
          actionType: 'shift_time_window',
          label: 'Review scheduling preferences',
          description: 'Adjust recurrence rules, excluded days, or prerequisite order.',
        },
      ];
  }
}

export function analyzeConflictsAndAccounting(params: {
  request: DistributionEngineRequest;
  normalization: NormalizationResult;
  recurrence: RecurrenceResolutionResult;
  capacity: CapacityCalculationResult;
  allocation: PriorityAllocationResult;
  splitting: SessionSplittingResult;
  optimization: TimeSlotOptimizationResult;
  validation: ConstraintValidationResult;
  aiWarnings?: string[];
  safetyLimitReached?: boolean;
  maxHorizonDays?: number;
}): ConflictAnalysisResult {
  const {
    request,
    normalization,
    recurrence,
    capacity,
    allocation,
    splitting,
    optimization,
    validation,
    aiWarnings = [],
    safetyLimitReached = false,
    maxHorizonDays,
  } = params;

  const todayDate = request.todayDate;
  const targetById = new Map(request.targets.map((t) => [t.id, t]));
  const itemsByWorkKey = new Map(normalization.workItems.map((w) => [w.workKey, w]));

  const conflicts: SchedulingConflictDiagnostic[] = [];
  const unscheduledItems: UnscheduledTaskItem[] = [];
  const pendingItems: PendingWorkItem[] = [];
  const seenUnresolvedKeys = new Set<string>();
  const isUnlimited = Boolean(request.unlimitedHorizon);

  const addUnscheduled = (entry: {
    dedupeKey: string;
    id: string;
    workKey: string;
    sourceTaskId?: string;
    targetId: string;
    dayDate?: string;
    title: string;
    category: TargetCategory;
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
    estimatedMinutes: number;
    plannedUnits: number;
    unitLabel: string;
    priority: UnscheduledTaskItem['priority'];
    dueDate?: string;
    reasonCode: ConflictReasonCode;
    reason: string;
    blockerTitle?: string;
    blockedByStepTitle?: string;
    dependencyChain?: string[];
    requestedWindow?: string;
  }) => {
    if (seenUnresolvedKeys.has(entry.dedupeKey)) return;
    seenUnresolvedKeys.add(entry.dedupeKey);

    const conditionCode: StandardConflictConditionCode = mapConflictReasonToConditionCode(
      entry.reasonCode
    );
    const isOverdue = Boolean(entry.dueDate && entry.dueDate < todayDate);
    const hardConstraint = isHardConstraintBlocker(entry.reasonCode, conditionCode);
    const isCapacityDeferral =
      !hardConstraint &&
      (entry.reasonCode === 'DAILY_CAPACITY_EXCEEDED' ||
        entry.reasonCode === 'WEEKLY_CAPACITY_EXCEEDED' ||
        entry.reasonCode === 'insufficient_daily_capacity');
    const treatAsPendingNotConflict =
      isCapacityDeferral || (isUnlimited && (hardConstraint || safetyLimitReached));

    const effectiveReason =
      safetyLimitReached && !hardConstraint && maxHorizonDays
        ? `${entry.reason} Reached configurable horizon safety limit (${maxHorizonDays} days).`
        : entry.reason;

    pendingItems.push({
      workKey: entry.workKey,
      sourceTaskId: entry.sourceTaskId,
      targetId: entry.targetId,
      dayDate: entry.dayDate,
      title: entry.title,
      category: entry.category,
      environmentCategoryId: entry.environmentCategoryId,
      subcategoryId: entry.subcategoryId,
      subcategory: entry.subcategory,
      estimatedMinutes: entry.estimatedMinutes,
      plannedUnits: entry.plannedUnits,
      unitLabel: entry.unitLabel,
      priority: entry.priority,
      dueDate: entry.dueDate,
      status: safetyLimitReached && !hardConstraint ? 'incomplete' : 'pending',
      reasonCode: entry.reasonCode,
      conditionCode,
      reason: effectiveReason,
      hardConstraint,
    });

    if (!treatAsPendingNotConflict) {
      conflicts.push({
        id: `conf_${entry.id}`,
        taskId: entry.sourceTaskId,
        targetId: entry.targetId,
        title: entry.title,
        dayDate: entry.dayDate,
        requestedWindow: entry.requestedWindow,
        reasonCode: entry.reasonCode,
        conditionCode,
        resolutionStatus: 'unresolved',
        severity: 'error',
        explanation: effectiveReason,
        blockingEntityTitle: entry.blockerTitle,
        blockedByStepTitle: entry.blockedByStepTitle,
        rootCauseStepTitle: entry.dependencyChain?.[0] ?? entry.blockedByStepTitle,
        rootCauseConditionCode: conditionCode,
        dependencyChain: entry.dependencyChain,
        isOverdue,
        alternatives: buildAlternativesForReason(entry.reasonCode, entry.dayDate),
      });
    }

    unscheduledItems.push({
      id: entry.id,
      sourceTaskId: entry.sourceTaskId,
      targetId: entry.targetId,
      dayDate: entry.dayDate,
      title: entry.title,
      category: entry.category,
      environmentCategoryId: entry.environmentCategoryId,
      subcategoryId: entry.subcategoryId,
      subcategory: entry.subcategory,
      estimatedMinutes: entry.estimatedMinutes,
      plannedUnits: entry.plannedUnits,
      unitLabel: entry.unitLabel,
      priority: entry.priority,
      dueDate: entry.dueDate,
      isOverdue,
      reasonCode: entry.reasonCode,
      conditionCode,
      reason: effectiveReason,
      blockedByStepTitle: entry.blockedByStepTitle,
      rootCauseStepTitle: entry.dependencyChain?.[0] ?? entry.blockedByStepTitle,
      rootCauseConditionCode: conditionCode,
      dependencyChain: entry.dependencyChain,
    });
  };

  // 1. Ineligible recurrence / archived / contradiction items
  for (const diag of recurrence.ineligibleDiagnostics) {
    const item = itemsByWorkKey.get(diag.workKey);
    const target = targetById.get(diag.targetId);
    addUnscheduled({
      dedupeKey: `inelig:${diag.workKey}:${diag.dayDate ?? 'all'}`,
      id: `inelig_${diag.workKey}_${diag.dayDate ?? 'all'}`,
      workKey: diag.workKey,
      sourceTaskId: diag.sourceTaskId,
      targetId: diag.targetId,
      dayDate: diag.dayDate,
      title: diag.title,
      category: item?.category ?? target?.category ?? 'personal',
      environmentCategoryId: diag.environmentCategoryId,
      subcategoryId: diag.subcategoryId,
      subcategory: diag.subcategory,
      estimatedMinutes: diag.estimatedMinutes,
      plannedUnits: diag.plannedUnits,
      unitLabel: diag.unitLabel,
      priority: diag.priority,
      dueDate: diag.dueDate,
      reasonCode: diag.reasonCode,
      reason: diag.reason,
    });
  }

  // 2. Priority / capacity unallocated work records
  for (const rec of allocation.unallocatedRecords) {
    const item = itemsByWorkKey.get(rec.workKey);
    const target = targetById.get(rec.targetId);
    addUnscheduled({
      dedupeKey: `unalloc:${rec.workKey}:${rec.dayDate ?? 'horizon'}`,
      id: `unalloc_${rec.workKey}_${rec.dayDate ?? 'horizon'}`,
      workKey: rec.workKey,
      sourceTaskId: rec.sourceTaskId,
      targetId: rec.targetId,
      dayDate: rec.dayDate,
      title: rec.title,
      category: item?.category ?? target?.category ?? 'personal',
      environmentCategoryId: rec.environmentCategoryId,
      subcategoryId: rec.subcategoryId,
      subcategory: rec.subcategory,
      estimatedMinutes: rec.unallocatedMinutes,
      plannedUnits: rec.unallocatedUnits,
      unitLabel: rec.unitLabel,
      priority: rec.priority,
      dueDate: rec.dueDate,
      reasonCode: rec.reasonCode,
      reason: rec.reason,
      blockedByStepTitle: rec.blockedByStepTitle,
      dependencyChain: rec.dependencyChain,
    });
  }

  // 3. Time-slot optimizer unplaced sessions
  for (const up of optimization.unplacedSessions) {
    const item = up.session.item;
    addUnscheduled({
      dedupeKey: `unplaced:${up.session.sessionKey}`,
      id: `unplaced_${up.session.sessionKey}`,
      workKey: item.workKey,
      sourceTaskId: item.sourceTaskId,
      targetId: item.targetId,
      dayDate: up.session.dayDate,
      title:
        up.session.partTotal && up.session.partTotal > 1
          ? `${item.title} (${up.session.partIndex}/${up.session.partTotal})`
          : item.title,
      category: item.category,
      environmentCategoryId: item.environmentCategoryId,
      subcategoryId: item.subcategoryId,
      subcategory: item.subcategory,
      estimatedMinutes: up.session.estimatedMinutes,
      plannedUnits: up.session.plannedUnits,
      unitLabel: item.unitLabel,
      priority: item.priority,
      dueDate: item.dueDate,
      reasonCode: up.reasonCode,
      reason: up.reason,
      blockerTitle: up.blockerTitle,
      requestedWindow: up.requestedWindow,
    });
  }

  // 4. Constraint validator rejected sessions
  for (const rej of validation.rejectedSessions) {
    const item = itemsByWorkKey.get(rej.workKey);
    const target = targetById.get(rej.targetId);
    addUnscheduled({
      dedupeKey: `rejected:${rej.sessionKey}`,
      id: `rejected_${rej.sessionKey}`,
      workKey: rej.workKey,
      sourceTaskId: item?.sourceTaskId,
      targetId: rej.targetId,
      dayDate: rej.dayDate,
      title: rej.title,
      category: item?.category ?? target?.category ?? 'personal',
      environmentCategoryId: item?.environmentCategoryId,
      subcategoryId: item?.subcategoryId,
      subcategory: item?.subcategory,
      estimatedMinutes: item?.remainingMinutes ?? 30,
      plannedUnits: item?.plannedUnits ?? 1,
      unitLabel: item?.unitLabel ?? 'session',
      priority: item?.priority ?? 'medium',
      dueDate: item?.dueDate,
      reasonCode: rej.reasonCode,
      reason: rej.reason,
      blockerTitle: rej.blockerTitle,
      blockedByStepTitle: rej.blockedByStepTitle,
    });
  }

  // 5. Soft preference shifts (warnings, resolved without failing)
  for (const shift of optimization.softShifts) {
    conflicts.push({
      id: `soft_${shift.sessionKey}`,
      targetId: shift.targetId,
      title: shift.title,
      dayDate: shift.dayDate,
      requestedWindow: shift.requestedWindow,
      resolvedTimeWindow: shift.resolvedWindow,
      reasonCode: 'preferred_window_unavailable',
      conditionCode: 'PREFERRED_WINDOW_UNAVAILABLE',
      resolutionStatus: 'resolved_soft_shift',
      severity: 'warning',
      explanation: shift.reason,
      blockingEntityTitle: shift.blockerTitle,
      alternatives: [],
    });
  }

  // 6. DailyCapacityBreakdown computation from validated accepted sessions
  const acceptedByDate = new Map<string, typeof validation.acceptedSessions>();
  for (const s of validation.acceptedSessions) {
    const list = acceptedByDate.get(s.dayDate) ?? [];
    list.push(s);
    acceptedByDate.set(s.dayDate, list);
  }

  const dailyBreakdown: DailyCapacityBreakdown[] = [];
  let totalScheduledMinutes = 0;
  let totalUserAvailabilityMinutes = 0;
  let totalSleepMinutes = 0;
  let totalClassMinutes = 0;
  let totalFixedCalendarMinutes = 0;
  let totalBlockedMinutes = 0;
  let totalRecoveryBufferMinutes = 0;
  let totalAvailableCapacityMinutes = 0;
  let contextSwitchesCount = 0;

  for (const dayDate of capacity.orderedDates) {
    const day = capacity.daysByDate.get(dayDate)!;
    const comp = day.computation;
    const daySessions = [...(acceptedByDate.get(dayDate) ?? [])].sort(
      (a, b) => a.startMin - b.startMin
    );
    const scheduledMinutes = daySessions.reduce((sum, s) => sum + s.estimatedMinutes, 0);
    const available = comp.availableCapacityMinutes;
    const remainingMinutes = Math.max(0, available - scheduledMinutes);
    const utilizationPercent =
      available > 0 ? Math.min(100, Math.round((scheduledMinutes / available) * 100)) : 0;

    const envBreakdown: Record<string, number> = {};
    let prevEnv: string | undefined;
    for (const s of daySessions) {
      envBreakdown[s.environmentCategoryId] =
        (envBreakdown[s.environmentCategoryId] ?? 0) + s.estimatedMinutes;
      if (prevEnv && prevEnv !== s.environmentCategoryId) {
        contextSwitchesCount++;
      }
      prevEnv = s.environmentCategoryId;
    }

    const userAvail =
      comp.configuredBudgetMinutes > 0
        ? comp.configuredBudgetMinutes
        : comp.rawAvailabilityMinutes;

    let status: DailyCapacityBreakdown['status'] = 'balanced';
    if (available <= 0) {
      status = 'unavailable';
    } else if (utilizationPercent >= 85) {
      status = 'near_limit';
    } else if (utilizationPercent < 45) {
      status = 'light';
    }

    dailyBreakdown.push({
      dayDate,
      userAvailabilityMinutes: userAvail,
      configuredBudgetMinutes: comp.configuredBudgetMinutes,
      rawAvailabilityMinutes: comp.rawAvailabilityMinutes,
      availabilityMode: comp.availabilityMode,
      availabilitySource: comp.availabilitySource,
      sleepMinutes: comp.sleepMinutes,
      windDownMinutes: comp.windDownMinutes,
      wakePrepMinutes: comp.wakePrepMinutes,
      totalAwakeWindowMinutes: comp.totalAwakeWindowMinutes,
      classMinutes: comp.classMinutes,
      fixedCalendarMinutes: comp.fixedCalendarMinutes,
      blockedMinutes: comp.blockedMinutes,
      totalNonTaskBlockedMinutes: comp.totalNonTaskBlockedMinutes,
      freeAwakeMinutes: comp.freeAwakeMinutes,
      recoveryBufferMinutes: comp.recoveryBufferMinutes,
      lockedTaskMinutes: comp.lockedTaskMinutes,
      availableCapacityMinutes: available,
      scheduledMinutes,
      remainingMinutes,
      utilizationPercent,
      taskCount: daySessions.length,
      environmentBreakdown: envBreakdown,
      capacityStatus: comp.capacityStatus,
      zeroCapacityReason: comp.zeroCapacityReason,
      status,
    });

    totalScheduledMinutes += scheduledMinutes;
    totalUserAvailabilityMinutes += userAvail;
    totalSleepMinutes += comp.sleepMinutes;
    totalClassMinutes += comp.classMinutes;
    totalFixedCalendarMinutes += comp.fixedCalendarMinutes;
    totalBlockedMinutes += comp.blockedMinutes;
    totalRecoveryBufferMinutes += comp.recoveryBufferMinutes;
    totalAvailableCapacityMinutes += available;
  }

  const totalUnscheduledMinutes = unscheduledItems.reduce(
    (sum, item) => sum + item.estimatedMinutes,
    0
  );
  const totalEstimatedMinutes = totalScheduledMinutes + totalUnscheduledMinutes;
  const activeDayUtils = dailyBreakdown
    .filter((d) => d.availableCapacityMinutes > 0)
    .map((d) => d.utilizationPercent);
  const minUtil = activeDayUtils.length > 0 ? Math.min(...activeDayUtils) : 0;
  const maxUtil = activeDayUtils.length > 0 ? Math.max(...activeDayUtils) : 0;

  const balanceWarnings: string[] = [...aiWarnings];
  if (safetyLimitReached && totalUnscheduledMinutes > 0) {
    balanceWarnings.push(
      `Scheduling horizon safety limit (${maxHorizonDays ?? capacity.orderedDates.length} days) reached; ${unscheduledItems.length} item(s) (${totalUnscheduledMinutes}m) remain pending.`
    );
  } else if (totalUnscheduledMinutes > 0 && !isUnlimited) {
    balanceWarnings.push(
      `${unscheduledItems.length} task(s) (${totalUnscheduledMinutes}m) could not fit within the current horizon constraints.`
    );
  }

  const weeklyBalance: WeeklyBalanceSummary = {
    horizonDays: capacity.orderedDates.length,
    totalEstimatedMinutes,
    totalScheduledMinutes,
    totalUnscheduledMinutes,
    totalUserAvailabilityMinutes,
    totalSleepMinutes,
    totalClassMinutes,
    totalFixedCalendarMinutes,
    totalBlockedMinutes,
    totalRecoveryBufferMinutes,
    totalAvailableCapacityMinutes,
    totalRemainingCapacityMinutes: Math.max(
      0,
      totalAvailableCapacityMinutes - totalScheduledMinutes
    ),
    overallUtilizationPercent:
      totalAvailableCapacityMinutes > 0
        ? Math.min(
            100,
            Math.round((totalScheduledMinutes / totalAvailableCapacityMinutes) * 100)
          )
        : 0,
    utilizationSpreadPercent: maxUtil - minUtil,
    splitTasksCount: splitting.splitGroupCount,
    contextSwitchesCount,
    dailyBreakdown,
    balanceWarnings,
  };

  // Separate Brand / Subcategory analytics (never merges Fabricode & Tara)
  const brandAnalytics: Record<string, BrandAnalyticsEntry> = {};
  const ensureBrandEntry = (bucket: {
    brandKey: string;
    subcategoryId?: string;
    subcategoryName: string;
  }) => {
    if (!brandAnalytics[bucket.brandKey]) {
      brandAnalytics[bucket.brandKey] = {
        brandKey: bucket.brandKey,
        ...(bucket.subcategoryId ? { subcategoryId: bucket.subcategoryId } : {}),
        subcategoryName: bucket.subcategoryName,
        scheduledMinutes: 0,
        pendingMinutes: 0,
        taskCount: 0,
        targetIds: [],
      };
    }
    return brandAnalytics[bucket.brandKey];
  };

  for (const s of validation.acceptedSessions) {
    const target = targetById.get(s.targetId);
    const bucket = resolveBrandBucket({
      subcategoryId: s.subcategoryId ?? target?.subcategoryId,
      subcategory: s.subcategory ?? target?.subcategory,
      title: s.title,
      targetTitle: target?.title,
    });
    const entry = ensureBrandEntry(bucket);
    entry.scheduledMinutes += s.estimatedMinutes;
    entry.taskCount += 1;
    if (s.targetId && !entry.targetIds.includes(s.targetId)) {
      entry.targetIds.push(s.targetId);
    }
  }
  for (const p of pendingItems) {
    const target = targetById.get(p.targetId);
    const bucket = resolveBrandBucket({
      subcategoryId: p.subcategoryId ?? target?.subcategoryId,
      subcategory: p.subcategory ?? target?.subcategory,
      title: p.title,
      targetTitle: target?.title,
    });
    const entry = ensureBrandEntry(bucket);
    entry.pendingMinutes += p.estimatedMinutes;
    if (p.targetId && !entry.targetIds.includes(p.targetId)) {
      entry.targetIds.push(p.targetId);
    }
  }

  // 7. Schedule Accounting Summary
  const activeTargets = request.targets.filter((t) => !t.paused);
  const scheduledWorkKeys = new Set(validation.acceptedSessions.map((s) => s.workKey));
  const unscheduledWorkKeys = new Set([
    ...recurrence.ineligibleDiagnostics.map((d) => d.workKey),
    ...allocation.unallocatedRecords.map((u) => u.workKey),
    ...optimization.unplacedSessions.map((u) => u.session.workKey),
    ...validation.rejectedSessions.map((r) => r.workKey),
  ]);

  let fullyScheduledStepsCount = 0;
  let partiallyScheduledStepsCount = 0;
  for (const wk of scheduledWorkKeys) {
    if (unscheduledWorkKeys.has(wk)) {
      partiallyScheduledStepsCount++;
    } else {
      fullyScheduledStepsCount++;
    }
  }

  const unresolvedConflictsCount = conflicts.filter(
    (c) => c.resolutionStatus === 'unresolved'
  ).length;
  const overdueItemsCount = unscheduledItems.filter((u) => u.isOverdue).length;
  const completeness: ScheduleAccountingSummary['schedulingCompleteness'] = safetyLimitReached
    ? 'incomplete'
    : unresolvedConflictsCount === 0 &&
      (validation.acceptedSessions.length > 0 || normalization.workItems.length === 0 || pendingItems.every((p) => p.hardConstraint))
    ? 'complete'
    : validation.acceptedSessions.length > 0
    ? 'partial'
    : 'incomplete';

  const accounting: ScheduleAccountingSummary = {
    activeTargetsCount: activeTargets.length,
    uniqueTargetsCount: new Set(validation.acceptedSessions.map((s) => s.targetId)).size,
    uniqueTasksCount: scheduledWorkKeys.size,
    logicalStepsCount: normalization.workItems.length,
    targetStepsCount: normalization.workItems.filter((w) => w.sourceKind !== 'existing_task').length,
    fullyScheduledStepsCount,
    scheduledSessionsCount: validation.acceptedSessions.length,
    unscheduledStepsCount: unscheduledItems.length,
    partiallyScheduledStepsCount,
    overdueItemsCount,
    resolvedSoftShiftsCount: optimization.softShifts.length,
    unresolvedConflictsCount,
    rejectedByAuditCount: validation.rejectedSessions.length,
    dataIntegrityStatus: validation.valid ? 'passed' : 'failed',
    constraintValidationStatus: validation.valid ? 'passed' : 'failed',
    schedulingCompleteness: completeness,
    dailyAccountingClean: dailyBreakdown.every(
      (d) => d.scheduledMinutes <= d.availableCapacityMinutes
    ),
    integrityPassed: validation.valid,
    auditViolations: validation.violations,
  };

  return {
    conflicts,
    unscheduledItems,
    pendingItems,
    brandAnalytics,
    dailyBreakdown,
    weeklyBalance,
    accounting,
  };
}
