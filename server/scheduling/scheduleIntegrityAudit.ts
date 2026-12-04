import {
  type AvailabilityMode,
  computeDailyCapacitySchedule,
  isValidIsoDateStr,
  type RecurringWeekdayAvailability,
} from '../../shared/capacityEngine.ts';
import type {
  BlockedTimeWindow,
  ClassRoutine,
  ClassScheduleException,
  EffectiveClassSession,
  WeekdayNumber,
} from '../../shared/classRoutine.ts';
import {
  type EnvironmentCategory,
  inferEnvironmentIdForTask,
  resolveSubcategoryForItem,
} from '../../shared/environments.ts';
import {
  evaluateDateEligibilityForScheduling,
  getWeekdayFromYYYYMMDD,
  mergeRecurrenceWithPreferences,
  type SubcategoryEntity,
} from '../../shared/recurrenceEngine.ts';
import {
  allowsLateNightPreDawnSlots,
  classifyTimeWindowFromMinutes,
  type ConflictReasonCode,
  hhmmToMinutesSafe,
  mapConflictReasonToConditionCode,
  resolveEffectivePreferences,
  sanitizeSchedulingPreferences,
  type SchedulingConflictDiagnostic,
  type SchedulingPreferences,
  STANDARD_DAYTIME_START_MIN,
  TIME_WINDOW_BOUNDS,
} from '../../shared/schedulingPreferences.ts';
import type { SleepOverride, SleepScheduleDay } from '../../shared/sleepSchedule.ts';

export interface AuditTaskCandidate {
  internalId: string;
  sourceTaskId?: string;
  parentTaskId?: string;
  splitGroupId?: string;
  partIndex?: number;
  partTotal?: number;
  stepNumber?: number;
  stepTotal?: number;
  prereqIds: string[];
  targetId: string;
  dayDate: string;
  title: string;
  category: string;
  environmentCategoryId: string;
  subcategoryId?: string;
  subcategory?: string;
  matchedCategory?: EnvironmentCategory;
  matchedSubcategory?: SubcategoryEntity;
  plannedUnits: number;
  unitLabel: string;
  estimatedMinutes: number;
  scheduledTime: string;
  timeBlock: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  dueDate?: string;
  isFixedTime: boolean;
  effectivePrefs: SchedulingPreferences;
  orderedWindows: Array<{ key: string; startMin: number; endMin: number; label: string }>;
}

export interface ScheduleAccountingSummary {
  activeTargetsCount: number;
  uniqueTargetsCount: number;
  uniqueTasksCount: number;
  logicalStepsCount: number;
  targetStepsCount: number;
  fullyScheduledStepsCount: number;
  partiallyScheduledStepsCount: number;
  scheduledSessionsCount: number;
  unscheduledStepsCount: number;
  overdueItemsCount: number;
  resolvedSoftShiftsCount: number;
  unresolvedConflictsCount: number;
  rejectedByAuditCount: number;
  dataIntegrityStatus: 'passed' | 'failed';
  constraintValidationStatus: 'passed' | 'failed';
  schedulingCompleteness: 'complete' | 'partial' | 'incomplete';
  dailyAccountingClean: boolean;
  integrityPassed: boolean;
  auditViolations: string[];
}

export interface AuditRejection {
  internalId: string;
  reasonCode: ConflictReasonCode;
  reason: string;
  blockerTitle?: string;
}

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseHHMM(hhmm: string): number | null {
  if (!HHMM_RE.test(String(hhmm || '').trim())) return null;
  const [h, m] = hhmm.trim().split(':').map(Number);
  return h * 60 + m;
}

function getCalendarWeekDates(dayDate: string): string[] {
  const dow = getWeekdayFromYYYYMMDD(dayDate);
  if (dow === null) return [dayDate];
  const baseMs = Date.parse(`${dayDate}T12:00:00Z`);
  if (!Number.isFinite(baseMs)) return [dayDate];
  const startMs = baseMs - dow * 86_400_000;
  return Array.from({ length: 7 }, (_, i) =>
    new Date(startMs + i * 86_400_000).toISOString().slice(0, 10)
  );
}

/**
 * Deterministic Schedule Integrity Audit Gate.
 * Runs BEFORE returning any schedule output: validates all 12 hard invariants and
 * strictly rejects violating sessions (plus cascades dependent steps) instead of
 * emitting silent warnings over an invalid schedule.
 */
export function runScheduleIntegrityAudit(params: {
  scheduled: AuditTaskCandidate[];
  datesToPlan: string[];
  todayDate: string;
  sleepIntervalsByDay: Map<string, Array<[number, number]>>;
  externalIntervalsByDay: Map<string, Array<[number, number]>>;
  lockedIntervalsByDay: Map<string, Array<[number, number]>>;
  availableCapacityByDay: Map<string, number>;
  completedSourceIds: Set<string>;
  preservedWeeklyCountsBySubId: Map<string, Map<string, number>>; // subId -> weekKey -> count
}): {
  accepted: AuditTaskCandidate[];
  rejected: AuditRejection[];
  auditViolations: string[];
} {
  const {
    scheduled,
    datesToPlan,
    todayDate,
    sleepIntervalsByDay,
    externalIntervalsByDay,
    lockedIntervalsByDay,
    availableCapacityByDay,
    completedSourceIds,
    preservedWeeklyCountsBySubId,
  } = params;

  const dateIndexMap = new Map(datesToPlan.map((d, i) => [d, i]));
  const rejectedMap = new Map<string, AuditRejection>();
  const auditViolations: string[] = [];

  const reject = (
    node: AuditTaskCandidate,
    reasonCode: ConflictReasonCode,
    reason: string,
    blockerTitle?: string
  ) => {
    if (rejectedMap.has(node.internalId)) return;
    rejectedMap.set(node.internalId, {
      internalId: node.internalId,
      reasonCode,
      reason,
      blockerTitle,
    });
    auditViolations.push(`[${reasonCode}] ${node.title} (${node.dayDate} ${node.scheduledTime}): ${reason}`);
  };

  // Sort chronologically for deterministic interval / capacity / step-order checking
  const ordered = [...scheduled].sort((a, b) => {
    const dCmp = (dateIndexMap.get(a.dayDate) ?? 999) - (dateIndexMap.get(b.dayDate) ?? 999);
    if (dCmp !== 0) return dCmp;
    const ta = parseHHMM(a.scheduledTime) ?? 9999;
    const tb = parseHHMM(b.scheduledTime) ?? 9999;
    if (ta !== tb) return ta - tb;
    return a.internalId.localeCompare(b.internalId);
  });

  const usedCapByDay = new Map<string, number>();
  const occupiedSlotsByDay = new Map<string, Array<{ start: number; end: number; title: string }>>();
  const seenIdentityKeys = new Set<string>();
  const seenStepKeys = new Set<string>();
  const weeklyFreqLogicalSeen = new Map<string, Set<string>>(); // `${subId}::${weekKey}` -> Set(logicalKey)

  for (const node of ordered) {
    // 1. Completed task regeneration guard
    if (node.sourceTaskId && completedSourceIds.has(node.sourceTaskId)) {
      reject(node, 'impossible_constraint', 'Completed task must not be regenerated.');
      continue;
    }

    // 2. Duration & clock time validity
    const startMin = parseHHMM(node.scheduledTime);
    if (
      startMin === null ||
      !Number.isFinite(node.estimatedMinutes) ||
      node.estimatedMinutes < 5 ||
      node.estimatedMinutes > 720
    ) {
      reject(
        node,
        'INVALID_DURATION',
        `Invalid session start/duration (${node.scheduledTime}, ${node.estimatedMinutes}m).`
      );
      continue;
    }
    const endMin = startMin + node.estimatedMinutes;
    if (endMin > 1440) {
      reject(
        node,
        'INVALID_DURATION',
        `Session ends past midnight (${node.scheduledTime} + ${node.estimatedMinutes}m).`
      );
      continue;
    }

    // 3. Time-of-day / late-night guard (00:00–04:59 forbidden unless explicit pre-dawn custom range)
    const classified = classifyTimeWindowFromMinutes(startMin);
    if (startMin < STANDARD_DAYTIME_START_MIN && !allowsLateNightPreDawnSlots(node.effectivePrefs)) {
      reject(
        node,
        'PREFERRED_WINDOW_UNAVAILABLE',
        `Rejected post-midnight slot (${node.scheduledTime}) outside standard daytime bounds because no pre-dawn custom range was requested.`
      );
      continue;
    }
    if (startMin < STANDARD_DAYTIME_START_MIN && node.timeBlock === 'morning') {
      node.timeBlock = classified.timeBlock;
    }

    // 4. Fixed-time strict window containment
    if (node.isFixedTime && node.orderedWindows.length > 0) {
      const fitsFixedWin = node.orderedWindows.some(
        (w) => startMin >= w.startMin && endMin <= w.endMin
      );
      if (!fitsFixedWin) {
        reject(
          node,
          'fixed_time_unavailable',
          `Fixed-time task placed at ${node.scheduledTime} outside requested fixed window.`
        );
        continue;
      }
    }

    // 5. Authoritative recurrence & deadline eligibility
    const elig = evaluateDateEligibilityForScheduling({
      dayDate: node.dayDate,
      effectivePrefs: node.effectivePrefs,
      subcategory: node.matchedSubcategory,
      environmentArchived: node.matchedCategory?.archived,
      effectiveDueDate: node.dueDate,
      todayDate,
    });
    if (!elig.eligible) {
      reject(
        node,
        elig.reasonCode ?? 'NO_ELIGIBLE_RECURRENCE_DATE',
        elig.reason ?? `Date ${node.dayDate} violates active recurrence/deadline rules.`
      );
      continue;
    }

    // 6. Protected sleep overlap check (hard constraint)
    const sleepHit = (sleepIntervalsByDay.get(node.dayDate) ?? []).find(
      ([bs, be]) => startMin < be && bs < endMin
    );
    if (sleepHit) {
      reject(
        node,
        'sleep_protected_overlap',
        `Overlaps protected sleep/recovery window on ${node.dayDate}.`,
        'Protected Sleep / Wind-down'
      );
      continue;
    }

    // 7. Class / Google Calendar / Blocked / Locked overlap check
    const extHit = (externalIntervalsByDay.get(node.dayDate) ?? []).find(
      ([bs, be]) => startMin < be && bs < endMin
    );
    if (extHit) {
      reject(
        node,
        'FIXED_COMMITMENT_CONFLICT',
        `Overlaps class routine, calendar event, or blocked window on ${node.dayDate}.`
      );
      continue;
    }
    const lockedHit = (lockedIntervalsByDay.get(node.dayDate) ?? []).find(
      ([bs, be]) => startMin < be && bs < endMin
    );
    if (lockedHit) {
      reject(
        node,
        'FIXED_COMMITMENT_CONFLICT',
        `Overlaps locked existing task on ${node.dayDate}.`
      );
      continue;
    }

    // 8. Same-day overlap & duplicate step/session check
    const daySlots = occupiedSlotsByDay.get(node.dayDate) ?? [];
    const slotOverlap = daySlots.find((s) => startMin < s.end && s.start < endMin);
    if (slotOverlap) {
      reject(
        node,
        'DAILY_CAPACITY_EXCEEDED',
        `Overlaps already scheduled task "${slotOverlap.title}" on ${node.dayDate}.`,
        slotOverlap.title
      );
      continue;
    }

    const identityKey = `${node.internalId}`;
    if (seenIdentityKeys.has(identityKey)) {
      reject(node, 'impossible_constraint', 'Duplicate scheduled task instance detected.');
      continue;
    }

    if (typeof node.stepNumber === 'number' && !node.splitGroupId) {
      const stepKey = `${node.targetId}::step::${node.stepNumber}`;
      if (seenStepKeys.has(stepKey)) {
        reject(
          node,
          'impossible_constraint',
          `Duplicate Target Step ${node.stepNumber} for target ${node.targetId}.`
        );
        continue;
      }
      seenStepKeys.add(stepKey);
    }

    // 9. Daily capacity enforcement
    const cap = availableCapacityByDay.get(node.dayDate) ?? 0;
    const used = usedCapByDay.get(node.dayDate) ?? 0;
    if (used + node.estimatedMinutes > cap) {
      reject(
        node,
        'DAILY_CAPACITY_EXCEEDED',
        `Day ${node.dayDate} capacity exceeded (${used + node.estimatedMinutes}m > ${cap}m net).`
      );
      continue;
    }

    // 10. Weekly frequency enforcement (counting logical sessions, not split parts)
    if (node.matchedSubcategory?.recurrenceType === 'weekly_frequency') {
      const subId = node.matchedSubcategory.id;
      const limit = node.matchedSubcategory.recurrenceConfig?.sessionsPerWeek ?? 3;
      const weekDates = getCalendarWeekDates(node.dayDate);
      const weekKey = weekDates[0];
      const preserved = preservedWeeklyCountsBySubId.get(subId)?.get(weekKey) ?? 0;
      const freqKey = `${subId}::${weekKey}`;
      const seenSet = weeklyFreqLogicalSeen.get(freqKey) ?? new Set<string>();
      const logicalKey = node.splitGroupId || node.parentTaskId || node.internalId;
      if (!seenSet.has(logicalKey) && preserved + seenSet.size >= limit) {
        reject(
          node,
          'REQUIRED_RECURRENCE_CAPACITY_CONFLICT',
          `Weekly frequency limit (${limit}/week for "${node.matchedSubcategory.name}") already reached.`
        );
        continue;
      }
      seenSet.add(logicalKey);
      weeklyFreqLogicalSeen.set(freqKey, seenSet);
    }

    seenIdentityKeys.add(identityKey);
    usedCapByDay.set(node.dayDate, used + node.estimatedMinutes);
    daySlots.push({ start: startMin, end: endMin, title: node.title });
    occupiedSlotsByDay.set(node.dayDate, daySlots);
  }

  // 11. Prerequisite / sequential step order verification (iterative closure)
  let changed = true;
  while (changed) {
    changed = false;
    const acceptedNow = ordered.filter((n) => !rejectedMap.has(n.internalId));
    const acceptedById = new Map(acceptedNow.map((n) => [n.internalId, n]));
    for (const node of acceptedNow) {
      for (const pid of node.prereqIds) {
        const p = acceptedById.get(pid);
        if (!p) {
          const origPrereq = ordered.find((o) => o.internalId === pid);
          reject(
            node,
            'dependency_blocked',
            `Prerequisite step "${origPrereq?.title || pid}" was unscheduled or rejected by audit.`,
            origPrereq?.title || pid
          );
          changed = true;
          break;
        }
        const pDateIdx = dateIndexMap.get(p.dayDate) ?? -1;
        const nDateIdx = dateIndexMap.get(node.dayDate) ?? -1;
        const pStart = parseHHMM(p.scheduledTime) ?? 0;
        const pEnd = pStart + p.estimatedMinutes;
        const nStart = parseHHMM(node.scheduledTime) ?? 0;
        if (nDateIdx < pDateIdx || (nDateIdx === pDateIdx && nStart < pEnd)) {
          reject(
            node,
            'dependency_blocked',
            `Scheduled (${node.dayDate} ${node.scheduledTime}) before prerequisite "${p.title}" finishes (${p.dayDate} ${p.scheduledTime}).`,
            p.title
          );
          changed = true;
          break;
        }
      }
    }
  }

  const accepted = ordered.filter((n) => !rejectedMap.has(n.internalId));
  return {
    accepted,
    rejected: Array.from(rejectedMap.values()),
    auditViolations,
  };
}

export function buildScheduleAccountingSummary(params: {
  targetsCount: number;
  scheduledNodes: Array<{
    internalId: string;
    targetId: string;
    title: string;
    sourceTaskId?: string;
    parentTaskId?: string;
    splitGroupId?: string;
  }>;
  unscheduledNodes: Array<{
    internalId: string;
    targetId: string;
    title: string;
    sourceTaskId?: string;
    parentTaskId?: string;
    splitGroupId?: string;
    isOverdue?: boolean;
    reasonCode?: ConflictReasonCode;
    conditionCode?: string;
  }>;
  conflictDiagnostics: SchedulingConflictDiagnostic[];
  rejectedByAuditCount: number;
  auditViolations: string[];
  postAuditClean?: boolean;
  dailyAccountingClean?: boolean;
}): ScheduleAccountingSummary {
  const scheduledLogical = new Set<string>();
  const unscheduledLogical = new Set<string>();
  const scheduledSplitGroups = new Set<string>();
  const unscheduledSplitGroups = new Set<string>();

  const logicalKeyOf = (n: {
    internalId: string;
    targetId: string;
    sourceTaskId?: string;
    parentTaskId?: string;
    splitGroupId?: string;
  }) => n.splitGroupId || n.parentTaskId || n.sourceTaskId || n.internalId;

  for (const s of params.scheduledNodes) {
    scheduledLogical.add(logicalKeyOf(s));
    if (s.splitGroupId) scheduledSplitGroups.add(s.splitGroupId);
  }
  for (const u of params.unscheduledNodes) {
    unscheduledLogical.add(logicalKeyOf(u));
    if (u.splitGroupId) unscheduledSplitGroups.add(u.splitGroupId);
  }

  let partiallyScheduledStepsCount = 0;
  for (const gid of scheduledSplitGroups) {
    if (unscheduledSplitGroups.has(gid)) {
      partiallyScheduledStepsCount += 1;
    }
  }

  const allLogical = new Set([...scheduledLogical, ...unscheduledLogical]);
  let fullyScheduledStepsCount = 0;
  for (const key of scheduledLogical) {
    if (!unscheduledLogical.has(key)) {
      fullyScheduledStepsCount += 1;
    }
  }

  const overdueItemsCount = params.unscheduledNodes.filter(
    (u) =>
      Boolean(u.isOverdue) ||
      u.reasonCode === 'DEADLINE_WINDOW_EXHAUSTED' ||
      u.conditionCode === 'DEADLINE_WINDOW_EXHAUSTED'
  ).length;

  const resolvedSoftShiftsCount = params.conflictDiagnostics.filter(
    (d) => d.resolutionStatus === 'resolved_soft_shift'
  ).length;
  const unresolvedConflictsCount = params.conflictDiagnostics.filter(
    (d) => d.resolutionStatus === 'unresolved' || (!d.resolutionStatus && d.severity === 'error')
  ).length;

  const constraintClean =
    typeof params.postAuditClean === 'boolean'
      ? params.postAuditClean
      : params.auditViolations.length === 0;
  const countsConsistent =
    fullyScheduledStepsCount +
      partiallyScheduledStepsCount +
      unscheduledLogical.size -
      partiallyScheduledStepsCount ===
      allLogical.size &&
    (params.unscheduledNodes.length === 0 || unresolvedConflictsCount > 0);
  const dataIntegrityStatus: 'passed' | 'failed' =
    constraintClean && countsConsistent && params.dailyAccountingClean !== false
      ? 'passed'
      : 'failed';
  const constraintValidationStatus: 'passed' | 'failed' =
    constraintClean && params.rejectedByAuditCount === 0 ? 'passed' : 'failed';

  const schedulingCompleteness: 'complete' | 'partial' | 'incomplete' =
    params.scheduledNodes.length === 0
      ? 'incomplete'
      : params.unscheduledNodes.length === 0 &&
        unresolvedConflictsCount === 0 &&
        overdueItemsCount === 0
      ? 'complete'
      : 'partial';

  return {
    activeTargetsCount: params.targetsCount,
    uniqueTargetsCount: params.targetsCount,
    uniqueTasksCount: allLogical.size,
    logicalStepsCount: allLogical.size,
    targetStepsCount: allLogical.size,
    fullyScheduledStepsCount,
    partiallyScheduledStepsCount,
    scheduledSessionsCount: params.scheduledNodes.length,
    unscheduledStepsCount: params.unscheduledNodes.length,
    overdueItemsCount,
    resolvedSoftShiftsCount,
    unresolvedConflictsCount,
    rejectedByAuditCount: params.rejectedByAuditCount,
    dataIntegrityStatus,
    constraintValidationStatus,
    schedulingCompleteness,
    dailyAccountingClean: params.dailyAccountingClean !== false,
    integrityPassed: dataIntegrityStatus === 'passed' && constraintValidationStatus === 'passed',
    auditViolations: params.auditViolations,
  };
}

export function annotateDiagnosticFields(
  diag: SchedulingConflictDiagnostic
): SchedulingConflictDiagnostic {
  const conditionCode =
    diag.conditionCode ?? mapConflictReasonToConditionCode(diag.reasonCode);
  const resolutionStatus =
    diag.resolutionStatus ?? (diag.severity === 'error' ? 'unresolved' : 'warning');
  return {
    ...diag,
    conditionCode,
    resolutionStatus,
  };
}

export interface ApplyValidationIssue {
  code: ConflictReasonCode | 'EMPTY_SCHEDULE' | 'DUPLICATE_SESSION' | 'STEP_ORDER_VIOLATION';
  severity: 'error' | 'warning';
  taskTitle?: string;
  dayDate?: string;
  message: string;
}

export interface DraftPlanApplyValidationResult {
  canApply: boolean;
  requiresPartialConfirmation: boolean;
  blockingErrors: ApplyValidationIssue[];
  warnings: ApplyValidationIssue[];
  hasUnresolvedConflicts: boolean;
  unresolvedConflictsCount: number;
  unscheduledStepsCount: number;
  unscheduledMinutes: number;
}

/**
 * Deterministic Pre-Apply Validation Gate (runs on live edited Preview before saving).
 * Re-validates every session against sleep, university classes, Google Calendar busy blocks,
 * locked existing tasks, same-day overlaps, daily net capacity, recurrence eligibility,
 * expired hard deadlines, completed task regeneration, duplicate sourceTaskIds, and step order.
 */
export function validateDraftPlanForApply(params: {
  draftTasks: Array<{
    targetId: string;
    dayDate: string;
    title: string;
    category: string;
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
    plannedUnits: number;
    unitLabel?: string;
    estimatedMinutes: number;
    timeBlock: string;
    scheduledTime?: string;
    priority?: string;
    dueDate?: string;
    sourceTaskId?: string;
    parentTaskId?: string;
    splitGroupId?: string;
    partIndex?: number;
    partTotal?: number;
    flexibility?: 'fixed' | 'flexible';
    schedulingPreferences?: SchedulingPreferences;
  }>;
  daysCovered: string[];
  todayDate: string;
  availableMinutes: number;
  weekendMinutes?: number;
  availabilityMode?: AvailabilityMode;
  dailyAvailabilityOverrides?: Record<string, number>;
  recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
  recoveryBufferMinutes?: number;
  targets?: Array<{
    id: string;
    title: string;
    category?: string;
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
    dueDate?: string;
    selectedDays?: number[];
    schedulingPreferences?: SchedulingPreferences;
  }>;
  existingTasks?: Array<{
    id?: string;
    dayDate: string;
    title: string;
    targetId: string;
    estimatedMinutes?: number;
    scheduledTime?: string;
    timeBlock?: string;
    isDone?: boolean;
    status?: string;
    locked?: boolean;
    subcategoryId?: string;
    subcategory?: string;
  }>;
  externalBusyBlocks?: Array<{ dayDate: string; startTime: string; endTime: string; title: string }>;
  classSessions?: EffectiveClassSession[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  unscheduledTasks?: Array<{ id: string; title: string; estimatedMinutes: number }>;
  conflictDiagnostics?: SchedulingConflictDiagnostic[];
}): DraftPlanApplyValidationResult {
  const blockingErrors: ApplyValidationIssue[] = [];
  const warnings: ApplyValidationIssue[] = [];
  const datesToPlan = Array.from(
    new Set([
      ...(params.daysCovered ?? []).filter((d) => isValidIsoDateStr(d)),
      ...(params.draftTasks ?? []).map((t) => t.dayDate).filter((d) => isValidIsoDateStr(d)),
    ])
  ).sort();

  const unresolvedConflictsCount = (params.conflictDiagnostics ?? []).filter(
    (d) => d.resolutionStatus === 'unresolved' || (!d.resolutionStatus && d.severity === 'error')
  ).length;
  const unscheduledStepsCount = params.unscheduledTasks?.length ?? 0;
  const unscheduledMinutes = (params.unscheduledTasks ?? []).reduce(
    (sum, u) => sum + (Number(u.estimatedMinutes) || 0),
    0
  );
  const hasUnresolvedConflicts = unresolvedConflictsCount > 0 || unscheduledStepsCount > 0;

  if (!params.draftTasks || params.draftTasks.length === 0) {
    blockingErrors.push({
      code: 'EMPTY_SCHEDULE',
      severity: 'error',
      message:
        'There are no scheduled sessions in the preview to apply. Adjust capacity or resolve conflicts before applying.',
    });
    return {
      canApply: false,
      requiresPartialConfirmation: false,
      blockingErrors,
      warnings,
      hasUnresolvedConflicts,
      unresolvedConflictsCount,
      unscheduledStepsCount,
      unscheduledMinutes,
    };
  }

  const targetMap = new Map((params.targets ?? []).map((t) => [t.id, t]));
  const envMap = new Map((params.environmentCategories ?? []).map((e) => [e.id, e]));
  const subs = params.subcategories ?? [];

  const completedSourceIds = new Set<string>();
  const lockedExisting = (params.existingTasks ?? []).filter((t) => Boolean(t?.locked));
  for (const ex of params.existingTasks ?? []) {
    if (ex?.id && (ex.isDone || ex.status === 'done')) {
      completedSourceIds.add(ex.id);
    }
  }

  const capacityMap = computeDailyCapacitySchedule({
    dates: datesToPlan,
    availabilityMode: params.availabilityMode,
    availableMinutes: params.availableMinutes,
    weekendMinutes: params.weekendMinutes,
    dailyAvailabilityOverrides: params.dailyAvailabilityOverrides,
    recurringWeeklyAvailability: params.recurringWeeklyAvailability,
    recoveryBufferMinutes: params.recoveryBufferMinutes,
    classSessions: params.classSessions,
    classRoutines: params.classRoutines,
    classExceptions: params.classExceptions,
    externalBusyBlocks: params.externalBusyBlocks,
    blockedWindows: params.blockedWindows,
    sleepSchedules: params.sleepSchedules,
    sleepOverrides: params.sleepOverrides,
    lockedTasks: lockedExisting.map((t) => ({
      id: t.id,
      dayDate: t.dayDate,
      scheduledTime: t.scheduledTime,
      timeBlock: t.timeBlock,
      estimatedMinutes: t.estimatedMinutes,
      locked: true,
      isDone: t.isDone,
      status: t.status,
    })),
  });

  const sleepIntervalsByDay = new Map<string, Array<[number, number]>>();
  const externalIntervalsByDay = new Map<string, Array<[number, number]>>();
  const lockedIntervalsByDay = new Map<string, Array<[number, number]>>();
  const availableCapacityByDay = new Map<string, number>();

  for (const d of datesToPlan) {
    const cap = capacityMap.get(d);
    if (!cap) continue;
    sleepIntervalsByDay.set(d, cap.sleepIntervals);
    externalIntervalsByDay.set(d, cap.externalBusyIntervals);
    lockedIntervalsByDay.set(d, cap.lockedIntervals);
    availableCapacityByDay.set(d, cap.availableCapacityMinutes);
  }

  // Duplicate sourceTaskId & explicit Step k/N sequence checks
  const seenSourceIds = new Set<string>();
  const stepPositionsByTarget = new Map<string, Array<{ step: number; dayDate: string; startMin: number; title: string }>>();

  const auditCandidates: AuditTaskCandidate[] = [];
  for (let idx = 0; idx < params.draftTasks.length; idx++) {
    const t = params.draftTasks[idx];
    if (!isValidIsoDateStr(t.dayDate)) {
      blockingErrors.push({
        code: 'INVALID_DURATION',
        severity: 'error',
        taskTitle: t.title,
        dayDate: t.dayDate,
        message: `"${t.title}" has an invalid date "${t.dayDate}".`,
      });
      continue;
    }

    if (t.sourceTaskId) {
      if (seenSourceIds.has(t.sourceTaskId)) {
        blockingErrors.push({
          code: 'DUPLICATE_SESSION',
          severity: 'error',
          taskTitle: t.title,
          dayDate: t.dayDate,
          message: `Duplicate session detected for source task "${t.title}" (${t.sourceTaskId}).`,
        });
        continue;
      }
      seenSourceIds.add(t.sourceTaskId);
    }

    const parent = targetMap.get(t.targetId);
    const envId = inferEnvironmentIdForTask({
      environmentCategoryId: t.environmentCategoryId || parent?.environmentCategoryId,
      category: t.category,
      title: t.title,
    });
    const matchedCat = envMap.get(envId);
    const matchedSub = resolveSubcategoryForItem({
      subcategoryId: t.subcategoryId || parent?.subcategoryId,
      subcategoryName: t.subcategory || parent?.subcategory,
      categoryId: envId,
      subcategories: subs,
    });
    const mergedSubPrefs = matchedSub
      ? mergeRecurrenceWithPreferences(matchedSub.schedulingPreferences, matchedSub)
      : undefined;
    const effPrefs = resolveEffectivePreferences({
      categoryPreferences: matchedCat?.defaultSchedulingPreferences,
      subcategoryPreferences: mergedSubPrefs,
      targetPreferences: parent?.schedulingPreferences,
      targetSelectedDays: parent?.selectedDays,
      taskPreferences: t.schedulingPreferences,
      legacyFlexibility: t.flexibility,
    }).effective;

    const orderedWindows: AuditTaskCandidate['orderedWindows'] = [];
    for (const w of effPrefs.preferredTimeWindows ?? []) {
      if (w === 'custom_range' && effPrefs.customTimeRange) {
        const sMin = hhmmToMinutesSafe(effPrefs.customTimeRange.startHHMM);
        const eMin = hhmmToMinutesSafe(effPrefs.customTimeRange.endHHMM);
        if (eMin > sMin) {
          orderedWindows.push({
            key: 'custom_range',
            startMin: sMin,
            endMin: eMin,
            label: `${effPrefs.customTimeRange.startHHMM}–${effPrefs.customTimeRange.endHHMM}`,
          });
        }
      } else {
        const b = TIME_WINDOW_BOUNDS[w];
        if (b) {
          orderedWindows.push({ key: w, startMin: b.startMin, endMin: b.endMin, label: b.shortLabel });
        }
      }
    }

    const stepMatch = /\bStep\s+(\d+)\/(\d+)\b/i.exec(t.title);
    const stepNum = stepMatch ? Number(stepMatch[1]) : t.partIndex;
    const stepTotal = stepMatch ? Number(stepMatch[2]) : t.partTotal;

    const scheduledHHMM = String(t.scheduledTime || '').trim();
    const startMin = parseHHMM(scheduledHHMM) ?? -1;

    if (stepMatch && stepNum && !t.splitGroupId) {
      const list = stepPositionsByTarget.get(t.targetId) ?? [];
      list.push({ step: stepNum, dayDate: t.dayDate, startMin, title: t.title });
      stepPositionsByTarget.set(t.targetId, list);
    }

    const effDue = t.dueDate || parent?.dueDate || effPrefs.deadlineDate;
    const isFixedTime = effPrefs.timeFlexibility === 'fixed_time' || t.flexibility === 'fixed';

    auditCandidates.push({
      internalId: `apply_${idx}`,
      sourceTaskId: t.sourceTaskId,
      parentTaskId: t.parentTaskId,
      splitGroupId: t.splitGroupId,
      partIndex: t.partIndex,
      partTotal: t.partTotal,
      stepNumber: stepNum,
      stepTotal,
      prereqIds: [],
      targetId: t.targetId,
      dayDate: t.dayDate,
      title: t.title,
      category: t.category,
      environmentCategoryId: envId,
      subcategoryId: matchedSub?.id ?? t.subcategoryId,
      subcategory: matchedSub?.name ?? t.subcategory,
      matchedCategory: matchedCat,
      matchedSubcategory: matchedSub,
      plannedUnits: t.plannedUnits,
      unitLabel: t.unitLabel || 'step',
      estimatedMinutes: t.estimatedMinutes,
      scheduledTime: scheduledHHMM,
      timeBlock: t.timeBlock,
      priority:
        t.priority === 'critical' || t.priority === 'high' || t.priority === 'low'
          ? t.priority
          : 'medium',
      dueDate: effDue,
      isFixedTime,
      effectivePrefs: effPrefs,
      orderedWindows,
    });
  }

  // Enforce sequential step ordering across multi-step previews if user edited dates/times inline
  for (const [, list] of stepPositionsByTarget.entries()) {
    const byStep = [...list].sort((a, b) => a.step - b.step);
    for (let i = 1; i < byStep.length; i++) {
      const prev = byStep[i - 1];
      const curr = byStep[i];
      if (
        curr.dayDate < prev.dayDate ||
        (curr.dayDate === prev.dayDate && curr.startMin >= 0 && prev.startMin >= 0 && curr.startMin < prev.startMin)
      ) {
        blockingErrors.push({
          code: 'STEP_ORDER_VIOLATION',
          severity: 'error',
          taskTitle: curr.title,
          dayDate: curr.dayDate,
          message: `"${curr.title}" (${curr.dayDate}) cannot run before "${prev.title}" (${prev.dayDate}).`,
        });
      }
    }
  }

  const auditRes = runScheduleIntegrityAudit({
    scheduled: auditCandidates,
    datesToPlan,
    todayDate: params.todayDate,
    sleepIntervalsByDay,
    externalIntervalsByDay,
    lockedIntervalsByDay,
    availableCapacityByDay,
    completedSourceIds,
    preservedWeeklyCountsBySubId: new Map(),
  });

  for (const rej of auditRes.rejected) {
    const cand = auditCandidates.find((c) => c.internalId === rej.internalId);
    blockingErrors.push({
      code: rej.reasonCode,
      severity: 'error',
      taskTitle: cand?.title,
      dayDate: cand?.dayDate,
      message: cand ? `${cand.title} (${cand.dayDate} ${cand.scheduledTime}): ${rej.reason}` : rej.reason,
    });
  }

  if (hasUnresolvedConflicts && blockingErrors.length === 0) {
    warnings.push({
      code: 'DAILY_CAPACITY_EXCEEDED',
      severity: 'warning',
      message: `${unscheduledStepsCount} step(s) (${unscheduledMinutes}m) remain unscheduled with ${unresolvedConflictsCount} unresolved conflict(s). Confirm if you want to apply this partial schedule.`,
    });
  }

  return {
    canApply: blockingErrors.length === 0,
    requiresPartialConfirmation: blockingErrors.length === 0 && hasUnresolvedConflicts,
    blockingErrors,
    warnings,
    hasUnresolvedConflicts,
    unresolvedConflictsCount,
    unscheduledStepsCount,
    unscheduledMinutes,
  };
}
