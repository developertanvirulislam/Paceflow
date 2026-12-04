import {
  type AvailabilityMode,
  computeDailyCapacitySchedule,
  type DayCapacityStatus,
  type RecurringWeekdayAvailability,
} from '../../shared/capacityEngine.ts';
import {
  type BlockedTimeWindow,
  type ClassRoutine,
  type ClassScheduleException,
  computeEffectiveClassSessions,
  type EffectiveClassSession,
  hhmmToMinutes,
  isValidDateStr,
  isValidHHMM,
  minutesToHHMM,
  validateTaskTimeSlot,
  type WeekdayNumber,
} from '../../shared/classRoutine.ts';
import {
  type EnvironmentCategory,
  resolveSubcategoryForItem,
} from '../../shared/environments.ts';
import {
  doesDateMatchRecurrence,
  formatRecurrenceSummary,
  getNextMatchingDates,
  isSubcategoryActiveOnDate,
  mergeRecurrenceWithPreferences,
  type SubcategoryEntity,
} from '../../shared/recurrenceEngine.ts';
import {
  hhmmToMinutesSafe,
  resolveEffectivePreferences,
  type SchedulingPreferences,
  TIME_WINDOW_BOUNDS,
} from '../../shared/schedulingPreferences.ts';
import {
  addDaysToIsoDate,
  type SleepOverride,
  type SleepScheduleDay,
} from '../../shared/sleepSchedule.ts';
import type { ExternalBusyBlock } from './weeklyOptimizer.ts';

export interface ManualTaskSnapshot {
  id: string;
  title: string;
  targetId: string;
  dayDate: string;
  scheduledTime?: string;
  timeBlock?: string;
  estimatedMinutes: number;
  plannedUnits?: number;
  completedUnits?: number;
  unitLabel?: string;
  category?: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  priority?: string;
  dueDate?: string;
  dependsOnTaskIds?: string[];
  preferredTimeOfDay?: 'morning' | 'afternoon' | 'evening' | 'any';
  flexibility?: 'fixed' | 'flexible';
  schedulingPreferences?: SchedulingPreferences;
  locked?: boolean;
  isDone?: boolean;
  status?: string;
}

export interface SchedulingContextInput {
  todayDate: string;
  availableMinutes?: number;
  weekendMinutes?: number;
  availabilityMode?: AvailabilityMode;
  dailyAvailabilityOverrides?: Record<string, number>;
  recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
  recoveryBufferMinutes?: number;
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  classSessions?: EffectiveClassSession[];
  externalBusyBlocks?: ExternalBusyBlock[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  existingTasks?: ManualTaskSnapshot[];
}

function priorityRank(priority?: string): number {
  if (priority === 'critical') return 4;
  if (priority === 'high') return 3;
  if (priority === 'medium') return 2;
  return 1;
}

function defaultStartForBlock(block?: string): string {
  if (block === 'morning') return '08:30';
  if (block === 'afternoon') return '14:30';
  if (block === 'evening') return '20:00';
  return '10:00';
}

function resolveMatchedCategoryAndSubcategory(
  item: {
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
  } | undefined,
  ctx?: SchedulingContextInput
): {
  category?: EnvironmentCategory;
  subcategory?: SubcategoryEntity;
} {
  if (!item || !ctx) return {};
  const subcategory = ctx.subcategories?.length
    ? resolveSubcategoryForItem({
        subcategoryId: item.subcategoryId,
        subcategoryName: item.subcategory,
        categoryId: item.environmentCategoryId,
        subcategories: ctx.subcategories,
      })
    : undefined;
  const catId = item.environmentCategoryId || subcategory?.categoryId;
  const category = catId
    ? ctx.environmentCategories?.find((c) => c.id === catId)
    : undefined;
  return { category, subcategory };
}

function getEffectiveTaskPrefs(
  task?: {
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
    schedulingPreferences?: SchedulingPreferences;
    preferredTimeOfDay?: 'morning' | 'afternoon' | 'evening' | 'any';
    flexibility?: 'fixed' | 'flexible';
  },
  ctx?: SchedulingContextInput
): SchedulingPreferences {
  const { category, subcategory } = resolveMatchedCategoryAndSubcategory(task, ctx);
  const subMergedPrefs = subcategory
    ? mergeRecurrenceWithPreferences(subcategory.schedulingPreferences, subcategory)
    : undefined;
  return resolveEffectivePreferences({
    categoryPreferences: category?.defaultSchedulingPreferences,
    subcategoryPreferences: subMergedPrefs,
    taskPreferences: task?.schedulingPreferences,
    legacyPreferredTimeOfDay: task?.preferredTimeOfDay,
    legacyFlexibility: task?.flexibility,
  }).effective;
}

function checkDayMatchesPreferences(
  dayDate: string,
  prefs?: SchedulingPreferences,
  subcategory?: SubcategoryEntity,
  category?: EnvironmentCategory
): { allowed: boolean; reason?: string; nextMatchingDates?: string[] } {
  if (category?.archived) {
    return {
      allowed: false,
      reason: `Environment category "${category.name}" is archived.`,
    };
  }
  if (subcategory) {
    const activeCheck = isSubcategoryActiveOnDate(subcategory, dayDate);
    if (!activeCheck.active) {
      return {
        allowed: false,
        reason: activeCheck.reason || `Subcategory "${subcategory.name}" is inactive on ${dayDate}.`,
      };
    }
    const recCheck = doesDateMatchRecurrence({
      recurrenceType: subcategory.recurrenceType,
      recurrenceConfig: subcategory.recurrenceConfig,
      dayDate,
      anchorDate: subcategory.startDate || subcategory.recurrenceConfig?.startDate,
      endDate: subcategory.endDate || subcategory.recurrenceConfig?.endDate,
    });
    if (!recCheck.matches) {
      const nextMatchingDates = getNextMatchingDates({
        recurrenceType: subcategory.recurrenceType,
        recurrenceConfig: subcategory.recurrenceConfig,
        fromDate: addDaysToIsoDate(dayDate, 1),
        count: 3,
        endDate: subcategory.endDate || subcategory.recurrenceConfig?.endDate,
      });
      return {
        allowed: false,
        reason: `${recCheck.reason} (${subcategory.name}: ${formatRecurrenceSummary(
          subcategory.recurrenceType,
          subcategory.recurrenceConfig,
          { startDate: subcategory.startDate, endDate: subcategory.endDate }
        )})`,
        nextMatchingDates,
      };
    }
  }
  if (!prefs) return { allowed: true };
  const dt = new Date(`${dayDate}T12:00:00Z`);
  if (Number.isNaN(dt.getTime())) return { allowed: true };
  const weekday = dt.getUTCDay();
  if (prefs.excludedDays?.includes(weekday)) {
    return { allowed: false, reason: `${dayDate} falls on an excluded weekday.` };
  }
  if (
    prefs.workFrequency === 'selected_days' &&
    prefs.selectedDays?.length &&
    !prefs.selectedDays.includes(weekday)
  ) {
    return { allowed: false, reason: `${dayDate} is outside selected weekdays.` };
  }
  if (
    prefs.workFrequency === 'specific_dates' &&
    prefs.specificDates?.length &&
    !prefs.specificDates.includes(dayDate)
  ) {
    return { allowed: false, reason: `${dayDate} is not in the task's specific allowed dates.` };
  }
  return { allowed: true };
}

function getOrderedPreferredWindowRanges(
  prefs?: SchedulingPreferences
): Array<{ startMin: number; endMin: number }> {
  if (!prefs) return [];
  const ranges: Array<{ startMin: number; endMin: number }> = [];
  if (prefs.preferredTimeWindows?.length) {
    for (const w of prefs.preferredTimeWindows) {
      if (w === 'custom_range' && prefs.customTimeRange) {
        const s = hhmmToMinutesSafe(prefs.customTimeRange.startHHMM);
        const e = hhmmToMinutesSafe(prefs.customTimeRange.endHHMM);
        if (e > s) ranges.push({ startMin: s, endMin: e });
      } else {
        const b = TIME_WINDOW_BOUNDS[w];
        ranges.push({ startMin: b.startMin, endMin: b.endMin });
      }
    }
  } else if (prefs.customTimeRange) {
    const s = hhmmToMinutesSafe(prefs.customTimeRange.startHHMM);
    const e = hhmmToMinutesSafe(prefs.customTimeRange.endHHMM);
    if (e > s) ranges.push({ startMin: s, endMin: e });
  }
  return ranges;
}

function computeDayEffectiveCapacity(
  dayDate: string,
  ctx: SchedulingContextInput,
  classSessionsForDay: EffectiveClassSession[]
): {
  capacityMinutes: number;
  usedMinutes: number;
  capacityStatus: DayCapacityStatus;
  zeroCapacityReason?: string;
  sleepProtectedIntervals: Array<{ dayDate: string; startMinutes: number; endMinutes: number; label: string }>;
} {
  const capMap = computeDailyCapacitySchedule({
    dates: [dayDate],
    availabilityMode: ctx.availabilityMode ?? 'focus_budget',
    availableMinutes: ctx.availableMinutes ?? 240,
    weekendMinutes: ctx.weekendMinutes ?? ctx.availableMinutes ?? 300,
    dailyAvailabilityOverrides: ctx.dailyAvailabilityOverrides,
    recurringWeeklyAvailability: ctx.recurringWeeklyAvailability,
    recoveryBufferMinutes: ctx.recoveryBufferMinutes,
    classSessions: classSessionsForDay,
    classRoutines: ctx.classRoutines,
    classExceptions: ctx.classExceptions,
    externalBusyBlocks: ctx.externalBusyBlocks,
    blockedWindows: ctx.blockedWindows,
    sleepSchedules: ctx.sleepSchedules,
    sleepOverrides: ctx.sleepOverrides,
    // Keep all-task total in usedMinutes below (so locked aren't subtracted twice)
    lockedTasks: [],
  });
  const dayCap = capMap.get(dayDate);

  const sleepProtectedIntervals = (dayCap?.sleepSummary?.protectedIntervals ?? []).map((iv) => ({
    dayDate: iv.dayDate,
    startMinutes: iv.startMinutes,
    endMinutes: iv.endMinutes,
    label: iv.label,
  }));

  const usedMinutes = (ctx.existingTasks ?? [])
    .filter(
      (t) =>
        t &&
        t.dayDate === dayDate &&
        !t.isDone &&
        t.status !== 'done' &&
        t.status !== 'cancelled' &&
        t.status !== 'unscheduled'
    )
    .reduce((sum, t) => sum + Math.max(5, Number(t.estimatedMinutes) || 30), 0);

  return {
    capacityMinutes: dayCap?.availableCapacityMinutes ?? 0,
    usedMinutes,
    capacityStatus: dayCap?.capacityStatus ?? 'ok',
    zeroCapacityReason: dayCap?.zeroCapacityReason,
    sleepProtectedIntervals,
  };
}

function getEffectiveSessionsForDates(dates: string[], ctx: SchedulingContextInput): EffectiveClassSession[] {
  if (Array.isArray(ctx.classSessions) && ctx.classSessions.length > 0) {
    const dateSet = new Set(dates);
    return ctx.classSessions.filter((s) => !s.isCancelled && dateSet.has(s.date));
  }
  return computeEffectiveClassSessions({
    routines: ctx.classRoutines ?? [],
    exceptions: ctx.classExceptions ?? [],
    dates,
    includeCancelled: false,
  });
}

function findBestSlotOnDate(params: {
  dayDate: string;
  durationMinutes: number;
  preferredStartTime?: string;
  schedulingPreferences?: SchedulingPreferences;
  ignoreTaskIds?: string[];
  environmentCategoryId?: string;
  ctx: SchedulingContextInput;
  classSessions: EffectiveClassSession[];
  sleepProtectedIntervals: Array<{ dayDate: string; startMinutes: number; endMinutes: number; label: string }>;
}): {
  valid: boolean;
  chosenStartTime: string;
  conflicts: Array<{ type: string; title: string; startTime: string; endTime: string; overlapMinutes: number }>;
  suggestedFreeSlots: Array<{ startTime: string; endTime: string }>;
} {
  const ignoreSet = new Set(params.ignoreTaskIds ?? []);
  const filteredTasks = (params.ctx.existingTasks ?? []).filter((t) => !ignoreSet.has(t.id));
  const preferredRanges = getOrderedPreferredWindowRanges(params.schedulingPreferences);
  const candidateStart =
    params.preferredStartTime && isValidHHMM(params.preferredStartTime)
      ? params.preferredStartTime
      : preferredRanges.length > 0
      ? minutesToHHMM(preferredRanges[0].startMin)
      : '09:00';

  const initial = validateTaskTimeSlot({
    dayDate: params.dayDate,
    startTime: candidateStart,
    durationMinutes: params.durationMinutes,
    classSessions: params.classSessions,
    externalBusyBlocks: params.ctx.externalBusyBlocks,
    blockedWindows: params.ctx.blockedWindows,
    sleepProtectedIntervals: params.sleepProtectedIntervals,
    existingTasks: filteredTasks,
  });

  if (initial.valid) {
    return {
      valid: true,
      chosenStartTime: candidateStart,
      conflicts: [],
      suggestedFreeSlots: initial.suggestedFreeSlots,
    };
  }

  // If fixed_time and an explicit preferredStartTime was given, never silently shift to another slot
  if (params.schedulingPreferences?.timeFlexibility === 'fixed_time' && params.preferredStartTime) {
    return {
      valid: false,
      chosenStartTime: candidateStart,
      conflicts: initial.conflicts.map((c) => ({
        type: c.source,
        title: c.title,
        startTime: c.startTime,
        endTime: c.endTime,
        overlapMinutes: c.overlapMinutes,
      })),
      suggestedFreeSlots: initial.suggestedFreeSlots,
    };
  }

  // Honor ordered preferred time windows when no explicit startTime was locked
  if (!params.preferredStartTime && preferredRanges.length > 0) {
    for (const range of preferredRanges) {
      for (
        let m = range.startMin;
        m + params.durationMinutes <= range.endMin;
        m += 15
      ) {
        const hhmm = minutesToHHMM(m);
        if (!isValidHHMM(hhmm)) continue;
        const check = validateTaskTimeSlot({
          dayDate: params.dayDate,
          startTime: hhmm,
          durationMinutes: params.durationMinutes,
          classSessions: params.classSessions,
          externalBusyBlocks: params.ctx.externalBusyBlocks,
          blockedWindows: params.ctx.blockedWindows,
          sleepProtectedIntervals: params.sleepProtectedIntervals,
          existingTasks: filteredTasks,
        });
        if (check.valid) {
          return {
            valid: true,
            chosenStartTime: hhmm,
            conflicts: [],
            suggestedFreeSlots: check.suggestedFreeSlots,
          };
        }
      }
    }
    if (params.schedulingPreferences?.timeFlexibility === 'fixed_time') {
      return {
        valid: false,
        chosenStartTime: candidateStart,
        conflicts: initial.conflicts.map((c) => ({
          type: c.source,
          title: c.title,
          startTime: c.startTime,
          endTime: c.endTime,
          overlapMinutes: c.overlapMinutes,
        })),
        suggestedFreeSlots: initial.suggestedFreeSlots,
      };
    }
  }

  // Try environment-adjacent slot first when user did not lock an explicit startTime
  if (!params.preferredStartTime && params.environmentCategoryId) {
    const sameEnvTasks = filteredTasks
      .filter(
        (t) =>
          t.dayDate === params.dayDate &&
          !t.isDone &&
          t.status !== 'unscheduled' &&
          t.environmentCategoryId === params.environmentCategoryId
      )
      .sort((a, b) =>
        hhmmToMinutes(a.scheduledTime || defaultStartForBlock(a.timeBlock)) -
        hhmmToMinutes(b.scheduledTime || defaultStartForBlock(b.timeBlock))
      );

    for (const anchor of sameEnvTasks) {
      const anchorEnd = minutesToHHMM(
        hhmmToMinutes(anchor.scheduledTime || defaultStartForBlock(anchor.timeBlock)) +
          Math.max(5, anchor.estimatedMinutes || 30) +
          5
      );
      if (isValidHHMM(anchorEnd)) {
        const check = validateTaskTimeSlot({
          dayDate: params.dayDate,
          startTime: anchorEnd,
          durationMinutes: params.durationMinutes,
          classSessions: params.classSessions,
          externalBusyBlocks: params.ctx.externalBusyBlocks,
          blockedWindows: params.ctx.blockedWindows,
          sleepProtectedIntervals: params.sleepProtectedIntervals,
          existingTasks: filteredTasks,
        });
        if (check.valid) {
          return {
            valid: true,
            chosenStartTime: anchorEnd,
            conflicts: [],
            suggestedFreeSlots: check.suggestedFreeSlots,
          };
        }
      }
    }
  }

  // Fallback to first free suggested slot when explicit time was NOT strictly requested
  if (!params.preferredStartTime && initial.suggestedFreeSlots.length > 0) {
    return {
      valid: true,
      chosenStartTime: initial.suggestedFreeSlots[0].startTime,
      conflicts: [],
      suggestedFreeSlots: initial.suggestedFreeSlots,
    };
  }

  return {
    valid: false,
    chosenStartTime: candidateStart,
    conflicts: initial.conflicts.map((c) => ({
      type: c.source,
      title: c.title,
      startTime: c.startTime,
      endTime: c.endTime,
      overlapMinutes: c.overlapMinutes,
    })),
    suggestedFreeSlots: initial.suggestedFreeSlots,
  };
}

export function validateCustomWorkloadPlacement(
  params: SchedulingContextInput & {
    dayDate: string;
    title: string;
    estimatedMinutes: number;
    plannedUnits?: number;
    startTime?: string;
    priority?: string;
    dueDate?: string;
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
    dependsOnTaskIds?: string[];
    schedulingPreferences?: SchedulingPreferences;
    ignoreTaskId?: string;
  }
) {
  const dayDate = isValidDateStr(params.dayDate) ? params.dayDate : params.todayDate;
  const dur = Math.max(5, Math.min(720, Math.round(params.estimatedMinutes || 30)));
  const scanDates: string[] = [];
  for (let i = 0; i <= 14; i++) {
    scanDates.push(addDaysToIsoDate(dayDate, i));
  }
  const allSessions = getEffectiveSessionsForDates(scanDates, params);
  const daySessions = allSessions.filter((s) => s.date === dayDate);

  const ignoreExisting = (params.existingTasks ?? []).filter((t) => t.id !== params.ignoreTaskId);
  const ctxIgnoring: SchedulingContextInput = { ...params, existingTasks: ignoreExisting };

  const resolvedItemContext = resolveMatchedCategoryAndSubcategory(
    {
      environmentCategoryId: params.environmentCategoryId,
      subcategoryId: params.subcategoryId,
      subcategory: params.subcategory,
    },
    params
  );
  const effectivePrefs = getEffectiveTaskPrefs(
    {
      environmentCategoryId: params.environmentCategoryId,
      subcategoryId: params.subcategoryId,
      subcategory: params.subcategory,
      schedulingPreferences: params.schedulingPreferences,
    },
    params
  );

  const cap = computeDayEffectiveCapacity(dayDate, ctxIgnoring, daySessions);
  const slotCheck = findBestSlotOnDate({
    dayDate,
    durationMinutes: dur,
    preferredStartTime: params.startTime,
    schedulingPreferences: effectivePrefs,
    environmentCategoryId: params.environmentCategoryId || resolvedItemContext.subcategory?.categoryId,
    ctx: ctxIgnoring,
    classSessions: daySessions,
    sleepProtectedIntervals: cap.sleepProtectedIntervals,
  });

  const usedMinutesAfter = cap.usedMinutes + dur;
  const overloadMinutes = Math.max(0, usedMinutesAfter - cap.capacityMinutes);
  const remainingMinutesAfter = Math.max(0, cap.capacityMinutes - usedMinutesAfter);

  const dependencyWarnings: string[] = [];
  const deadlineWarnings: string[] = [];
  const recurrenceWarnings: string[] = [];

  if (params.dueDate && isValidDateStr(params.dueDate) && dayDate > params.dueDate) {
    deadlineWarnings.push(`Selected date (${dayDate}) is after task deadline (${params.dueDate}).`);
  }

  const dayPrefCheck = checkDayMatchesPreferences(
    dayDate,
    effectivePrefs,
    resolvedItemContext.subcategory,
    resolvedItemContext.category
  );
  if (!dayPrefCheck.allowed && dayPrefCheck.reason) {
    const nextHint = dayPrefCheck.nextMatchingDates?.length
      ? ` Next valid dates: ${dayPrefCheck.nextMatchingDates.join(', ')}.`
      : '';
    const msg = `${dayPrefCheck.reason}${nextHint}`;
    deadlineWarnings.push(msg);
    recurrenceWarnings.push(msg);
  }

  for (const depId of params.dependsOnTaskIds ?? []) {
    const dep = (params.existingTasks ?? []).find((t) => t.id === depId);
    if (!dep || dep.isDone || dep.status === 'done') continue;
    if (dep.status === 'unscheduled') {
      dependencyWarnings.push(`Prerequisite "${dep.title}" is still in Backlog (unscheduled).`);
    } else if (dep.dayDate > dayDate) {
      dependencyWarnings.push(`Prerequisite "${dep.title}" is scheduled later (${dep.dayDate}).`);
    }
  }

  const canScheduleDirectly =
    slotCheck.valid &&
    overloadMinutes === 0 &&
    dependencyWarnings.length === 0 &&
    dayPrefCheck.allowed;

  const alternatives: Array<{
    kind:
      | 'move_other_task'
      | 'move_new_to_another_day'
      | 'split_new_task'
      | 'swap_with_existing'
      | 'save_as_backlog';
    label: string;
    description: string;
    suggestedDate?: string;
    suggestedStartTime?: string;
    targetTaskId?: string;
    targetTaskTitle?: string;
    targetTaskNewDate?: string;
    targetTaskNewTime?: string;
    splitSessions?: Array<{
      dayDate: string;
      startTime: string;
      estimatedMinutes: number;
      plannedUnits: number;
    }>;
  }> = [];

  if (!canScheduleDirectly) {
    // 1. Find an upcoming day where the new task fits cleanly
    for (let i = 1; i <= 14; i++) {
      const candDate = addDaysToIsoDate(dayDate, i);
      if (params.dueDate && candDate > params.dueDate) break;
      if (
        !checkDayMatchesPreferences(
          candDate,
          effectivePrefs,
          resolvedItemContext.subcategory,
          resolvedItemContext.category
        ).allowed
      ) {
        continue;
      }
      const candSessions = allSessions.filter((s) => s.date === candDate);
      const candCap = computeDayEffectiveCapacity(candDate, ctxIgnoring, candSessions);
      if (candCap.usedMinutes + dur > candCap.capacityMinutes) continue;
      const candSlot = findBestSlotOnDate({
        dayDate: candDate,
        durationMinutes: dur,
        schedulingPreferences: effectivePrefs,
        environmentCategoryId: params.environmentCategoryId || resolvedItemContext.subcategory?.categoryId,
        ctx: ctxIgnoring,
        classSessions: candSessions,
        sleepProtectedIntervals: candCap.sleepProtectedIntervals,
      });
      if (candSlot.valid) {
        alternatives.push({
          kind: 'move_new_to_another_day',
          label: `Schedule on ${candDate} at ${candSlot.chosenStartTime}`,
          description: `Next open day with ${candCap.capacityMinutes - candCap.usedMinutes}m free capacity matching recurrence and avoiding sleep/class conflicts.`,
          suggestedDate: candDate,
          suggestedStartTime: candSlot.chosenStartTime,
        });
        break;
      }
    }

    // 2. Propose moving a lower-priority flexible task off `dayDate` to make room
    const movableOnDay = ignoreExisting
      .filter((t) => {
        if (
          t.dayDate !== dayDate ||
          t.isDone ||
          t.locked ||
          t.status === 'unscheduled' ||
          t.status === 'cancelled' ||
          priorityRank(t.priority) > priorityRank(params.priority)
        ) {
          return false;
        }
        const tPrefs = getEffectiveTaskPrefs(t, params);
        return tPrefs.timeFlexibility !== 'fixed_time';
      })
      .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority));

    for (const candidateMove of movableOnDay.slice(0, 3)) {
      const mDur = Math.max(5, candidateMove.estimatedMinutes || 30);
      if (cap.usedMinutes - mDur + dur > cap.capacityMinutes) continue;
      const movePrefs = getEffectiveTaskPrefs(candidateMove, params);
      const moveCtx = resolveMatchedCategoryAndSubcategory(candidateMove, params);
      for (let i = 1; i <= 7; i++) {
        const destDate = addDaysToIsoDate(dayDate, i);
        if (candidateMove.dueDate && destDate > candidateMove.dueDate) break;
        if (
          !checkDayMatchesPreferences(destDate, movePrefs, moveCtx.subcategory, moveCtx.category)
            .allowed
        ) {
          continue;
        }
        const destSessions = allSessions.filter((s) => s.date === destDate);
        const destCap = computeDayEffectiveCapacity(destDate, ctxIgnoring, destSessions);
        if (destCap.usedMinutes + mDur > destCap.capacityMinutes) continue;
        const destSlot = findBestSlotOnDate({
          dayDate: destDate,
          durationMinutes: mDur,
          schedulingPreferences: movePrefs,
          environmentCategoryId: candidateMove.environmentCategoryId,
          ctx: ctxIgnoring,
          classSessions: destSessions,
          sleepProtectedIntervals: destCap.sleepProtectedIntervals,
        });
        if (destSlot.valid) {
          alternatives.push({
            kind: 'move_other_task',
            label: `Move "${candidateMove.title}" → ${destDate}`,
            description: `Frees ${mDur}m on ${dayDate} by moving "${candidateMove.title}" to ${destDate} at ${destSlot.chosenStartTime}.`,
            targetTaskId: candidateMove.id,
            targetTaskTitle: candidateMove.title,
            targetTaskNewDate: destDate,
            targetTaskNewTime: destSlot.chosenStartTime,
            suggestedDate: dayDate,
            suggestedStartTime: slotCheck.suggestedFreeSlots[0]?.startTime || slotCheck.chosenStartTime,
          });
          break;
        }
      }
      if (alternatives.some((a) => a.kind === 'move_other_task')) break;
    }

    // 3. Split large task (>= 45m) into 2 sessions
    if (dur >= 45) {
      const halfA = Math.max(15, Math.floor(dur / 2 / 5) * 5);
      const halfB = Math.max(15, dur - halfA);
      const totalUnits = Math.max(1, Number(params.plannedUnits) || 1);
      const unitsA = Math.max(1, Math.round(totalUnits / 2));
      const unitsB = Math.max(0, totalUnits - unitsA);
      const splitSessions: Array<{
        dayDate: string;
        startTime: string;
        estimatedMinutes: number;
        plannedUnits: number;
      }> = [];

      const slotA = findBestSlotOnDate({
        dayDate,
        durationMinutes: halfA,
        environmentCategoryId: params.environmentCategoryId,
        ctx: ctxIgnoring,
        classSessions: daySessions,
        sleepProtectedIntervals: cap.sleepProtectedIntervals,
      });
      if (slotA.valid && cap.usedMinutes + halfA <= cap.capacityMinutes) {
        splitSessions.push({
          dayDate,
          startTime: slotA.chosenStartTime,
          estimatedMinutes: halfA,
          plannedUnits: unitsA,
        });
      }
      for (let i = 1; i <= 7 && splitSessions.length < 2; i++) {
        const dNext = addDaysToIsoDate(dayDate, i);
        const sNext = allSessions.filter((s) => s.date === dNext);
        const cNext = computeDayEffectiveCapacity(dNext, ctxIgnoring, sNext);
        const needed = splitSessions.length === 0 ? halfA : halfB;
        if (cNext.usedMinutes + needed > cNext.capacityMinutes) continue;
        const slotNext = findBestSlotOnDate({
          dayDate: dNext,
          durationMinutes: needed,
          environmentCategoryId: params.environmentCategoryId,
          ctx: ctxIgnoring,
          classSessions: sNext,
          sleepProtectedIntervals: cNext.sleepProtectedIntervals,
        });
        if (slotNext.valid) {
          splitSessions.push({
            dayDate: dNext,
            startTime: slotNext.chosenStartTime,
            estimatedMinutes: needed,
            plannedUnits: splitSessions.length === 0 ? unitsA : unitsB || 1,
          });
        }
      }
      if (splitSessions.length >= 2) {
        alternatives.push({
          kind: 'split_new_task',
          label: `Split into ${splitSessions.length} sessions (${halfA}m + ${halfB}m)`,
          description: `Places ${splitSessions[0].estimatedMinutes}m on ${splitSessions[0].dayDate} and ${splitSessions[1].estimatedMinutes}m on ${splitSessions[1].dayDate}.`,
          splitSessions,
        });
      }
    }

    // 4. Always offer saving to unscheduled Backlog cleanly
    alternatives.push({
      kind: 'save_as_backlog',
      label: 'Save to Backlog (Unscheduled)',
      description: 'Stores this task safely in your Backlog without overloading any day.',
    });
  }

  return {
    canScheduleDirectly,
    dayDate,
    suggestedStartTime: slotCheck.chosenStartTime,
    dailyCapacityMinutes: cap.capacityMinutes,
    usedMinutesBefore: cap.usedMinutes,
    usedMinutesAfter,
    remainingMinutesAfter,
    overloadMinutes,
    conflicts: slotCheck.conflicts,
    dependencyWarnings,
    deadlineWarnings,
    recurrenceWarnings,
    alternatives,
  };
}

export function proposeMoveToNextDay(
  params: SchedulingContextInput & { taskId: string }
) {
  const task = (params.existingTasks ?? []).find((t) => t.id === params.taskId);
  if (!task) {
    throw new Error('Task not found.');
  }
  const taskPrefs = getEffectiveTaskPrefs(task, params);
  const taskCtx = resolveMatchedCategoryAndSubcategory(task, params);
  const fromDate = task.dayDate;
  const toDate = addDaysToIsoDate(fromDate, 1);
  const dur = Math.max(5, Math.min(720, Math.round(task.estimatedMinutes || 30)));
  const scanDates = [toDate];
  for (let i = 2; i <= 14; i++) scanDates.push(addDaysToIsoDate(fromDate, i));

  const sessions = getEffectiveSessionsForDates(scanDates, params);
  const nextDaySessions = sessions.filter((s) => s.date === toDate);
  const cap = computeDayEffectiveCapacity(toDate, params, nextDaySessions);
  const toDateAllowed = checkDayMatchesPreferences(
    toDate,
    taskPrefs,
    taskCtx.subcategory,
    taskCtx.category
  );

  const recurrenceWarnings: string[] = [];
  if (!toDateAllowed.allowed && toDateAllowed.reason) {
    const nextHint = toDateAllowed.nextMatchingDates?.length
      ? ` Next matching dates: ${toDateAllowed.nextMatchingDates.join(', ')}.`
      : '';
    recurrenceWarnings.push(`${toDateAllowed.reason}${nextHint}`);
  }

  const slotCheck = findBestSlotOnDate({
    dayDate: toDate,
    durationMinutes: dur,
    preferredStartTime: task.scheduledTime,
    schedulingPreferences: taskPrefs,
    ignoreTaskIds: [task.id],
    environmentCategoryId: task.environmentCategoryId || taskCtx.subcategory?.categoryId,
    ctx: params,
    classSessions: nextDaySessions,
    sleepProtectedIntervals: cap.sleepProtectedIntervals,
  });

  const overloadMinutes = Math.max(0, cap.usedMinutes + dur - cap.capacityMinutes);
  let chosenStart: string | undefined = slotCheck.valid && toDateAllowed.allowed ? slotCheck.chosenStartTime : undefined;
  if (!chosenStart && toDateAllowed.allowed && taskPrefs.timeFlexibility !== 'fixed_time' && slotCheck.suggestedFreeSlots.length > 0) {
    // Re-check without preferredStartTime so we still get best free slot on D+1
    const autoSlot = findBestSlotOnDate({
      dayDate: toDate,
      durationMinutes: dur,
      schedulingPreferences: taskPrefs,
      ignoreTaskIds: [task.id],
      environmentCategoryId: task.environmentCategoryId || taskCtx.subcategory?.categoryId,
      ctx: params,
      classSessions: nextDaySessions,
      sleepProtectedIntervals: cap.sleepProtectedIntervals,
    });
    if (autoSlot.valid) chosenStart = autoSlot.chosenStartTime;
  }

  const alternativeDates: Array<{ dayDate: string; startTime: string; remainingMinutes: number }> = [];
  for (let i = 2; i <= 14 && alternativeDates.length < 3; i++) {
    const cand = addDaysToIsoDate(fromDate, i);
    if (task.dueDate && cand > task.dueDate) break;
    if (
      !checkDayMatchesPreferences(cand, taskPrefs, taskCtx.subcategory, taskCtx.category).allowed
    ) {
      continue;
    }
    const cSessions = sessions.filter((s) => s.date === cand);
    const cCap = computeDayEffectiveCapacity(cand, params, cSessions);
    if (cCap.usedMinutes + dur > cCap.capacityMinutes) continue;
    const cSlot = findBestSlotOnDate({
      dayDate: cand,
      durationMinutes: dur,
      preferredStartTime: taskPrefs.timeFlexibility === 'fixed_time' ? task.scheduledTime : undefined,
      schedulingPreferences: taskPrefs,
      ignoreTaskIds: [task.id],
      environmentCategoryId: task.environmentCategoryId || taskCtx.subcategory?.categoryId,
      ctx: params,
      classSessions: cSessions,
      sleepProtectedIntervals: cCap.sleepProtectedIntervals,
    });
    if (cSlot.valid) {
      alternativeDates.push({
        dayDate: cand,
        startTime: cSlot.chosenStartTime,
        remainingMinutes: Math.max(0, cCap.capacityMinutes - (cCap.usedMinutes + dur)),
      });
    }
  }

  const canMoveDirectly = Boolean(chosenStart) && overloadMinutes === 0 && toDateAllowed.allowed;
  const requiresConfirmation =
    !canMoveDirectly || chosenStart !== task.scheduledTime || taskPrefs.timeFlexibility === 'fixed_time';
  const summary = !toDateAllowed.allowed
    ? `${toDateAllowed.reason || `${toDate} violates task day/recurrence preferences.`} ${alternativeDates.length > 0 ? `Next valid day: ${alternativeDates[0].dayDate} at ${alternativeDates[0].startTime}.` : ''}`
    : canMoveDirectly
    ? chosenStart === task.scheduledTime
      ? `Fits on ${toDate} at ${chosenStart} (${Math.max(0, cap.capacityMinutes - cap.usedMinutes - dur)}m free afterward).`
      : `Original time ${task.scheduledTime || 'slot'} is busy on ${toDate}; auto-adjusted to ${chosenStart} (${Math.max(0, cap.capacityMinutes - cap.usedMinutes - dur)}m free afterward).`
    : overloadMinutes > 0
    ? `Moving to ${toDate} exceeds daily capacity by ${overloadMinutes}m.`
    : taskPrefs.timeFlexibility === 'fixed_time'
    ? `Fixed time ${task.scheduledTime || 'slot'} is blocked on ${toDate}; review alternative dates below.`
    : `No conflict-free time slot on ${toDate} outside sleep, classes, or calendar commitments.`;

  return {
    canMoveDirectly,
    fromDate,
    toDate,
    suggestedStartTime: chosenStart,
    nextDayUsedMinutes: cap.usedMinutes,
    nextDayCapacityMinutes: cap.capacityMinutes,
    overloadMinutes,
    conflicts: slotCheck.conflicts,
    recurrenceWarnings,
    alternativeDates,
    requiresConfirmation,
    summary,
  };
}

export function validateTaskSwap(
  params: SchedulingContextInput & { taskAId: string; taskBId: string }
) {
  const all = params.existingTasks ?? [];
  const taskA = all.find((t) => t.id === params.taskAId);
  const taskB = all.find((t) => t.id === params.taskBId);
  if (!taskA || !taskB) {
    return {
      valid: false,
      errors: ['Both tasks must exist to swap schedules.'],
      warnings: [] as string[],
      taskANewDate: '',
      taskANewTime: '',
      taskBNewDate: '',
      taskBNewTime: '',
    };
  }
  if (taskA.id === taskB.id) {
    return {
      valid: false,
      errors: ['Select two different tasks to swap.'],
      warnings: [] as string[],
      taskANewDate: taskA.dayDate,
      taskANewTime: taskA.scheduledTime || defaultStartForBlock(taskA.timeBlock),
      taskBNewDate: taskB.dayDate,
      taskBNewTime: taskB.scheduledTime || defaultStartForBlock(taskB.timeBlock),
    };
  }

  const aNewDate = taskB.dayDate;
  const aNewTime = taskB.scheduledTime || defaultStartForBlock(taskB.timeBlock);
  const bNewDate = taskA.dayDate;
  const bNewTime = taskA.scheduledTime || defaultStartForBlock(taskA.timeBlock);
  const aDur = Math.max(5, Math.min(720, Math.round(taskA.estimatedMinutes || 30)));
  const bDur = Math.max(5, Math.min(720, Math.round(taskB.estimatedMinutes || 30)));

  const uniqueDates = Array.from(new Set([aNewDate, bNewDate]));
  const sessions = getEffectiveSessionsForDates(uniqueDates, params);
  const others = all.filter((t) => t.id !== taskA.id && t.id !== taskB.id);
  const ctxOthers: SchedulingContextInput = { ...params, existingTasks: others };

  const errors: string[] = [];
  const warnings: string[] = [];

  if (taskA.dueDate && aNewDate > taskA.dueDate) {
    errors.push(`"${taskA.title}" cannot move to ${aNewDate} (after deadline ${taskA.dueDate}).`);
  }
  if (taskB.dueDate && bNewDate > taskB.dueDate) {
    errors.push(`"${taskB.title}" cannot move to ${bNewDate} (after deadline ${taskB.dueDate}).`);
  }

  const prefsA = getEffectiveTaskPrefs(taskA, params);
  const prefsB = getEffectiveTaskPrefs(taskB, params);
  const ctxA = resolveMatchedCategoryAndSubcategory(taskA, params);
  const ctxB = resolveMatchedCategoryAndSubcategory(taskB, params);
  const recurrenceWarnings: string[] = [];

  const aDayCheck = checkDayMatchesPreferences(aNewDate, prefsA, ctxA.subcategory, ctxA.category);
  if (!aDayCheck.allowed && aDayCheck.reason) {
    errors.push(`"${taskA.title}": ${aDayCheck.reason}`);
    if (ctxA.subcategory) {
      recurrenceWarnings.push(`"${taskA.title}": ${aDayCheck.reason}`);
    }
  }
  const bDayCheck = checkDayMatchesPreferences(bNewDate, prefsB, ctxB.subcategory, ctxB.category);
  if (!bDayCheck.allowed && bDayCheck.reason) {
    errors.push(`"${taskB.title}": ${bDayCheck.reason}`);
    if (ctxB.subcategory) {
      recurrenceWarnings.push(`"${taskB.title}": ${bDayCheck.reason}`);
    }
  }
  if (prefsA.timeFlexibility === 'fixed_time' && aNewTime !== bNewTime) {
    warnings.push(`"${taskA.title}" is marked Fixed Time (${bNewTime}); swapping shifts its clock window.`);
  }
  if (prefsB.timeFlexibility === 'fixed_time' && bNewTime !== aNewTime) {
    warnings.push(`"${taskB.title}" is marked Fixed Time (${aNewTime}); swapping shifts its clock window.`);
  }

  // Dependency validation
  for (const depId of taskA.dependsOnTaskIds ?? []) {
    if (depId === taskB.id && aNewDate < bNewDate) {
      errors.push(`"${taskA.title}" depends on "${taskB.title}" and cannot move before it.`);
    }
    const dep = others.find((t) => t.id === depId);
    if (dep && !dep.isDone && dep.dayDate > aNewDate) {
      errors.push(`"${taskA.title}" depends on "${dep.title}" (${dep.dayDate}).`);
    }
  }
  for (const depId of taskB.dependsOnTaskIds ?? []) {
    if (depId === taskA.id && bNewDate < aNewDate) {
      errors.push(`"${taskB.title}" depends on "${taskA.title}" and cannot move before it.`);
    }
    const dep = others.find((t) => t.id === depId);
    if (dep && !dep.isDone && dep.dayDate > bNewDate) {
      errors.push(`"${taskB.title}" depends on "${dep.title}" (${dep.dayDate}).`);
    }
  }

  // Slot + sleep + class + GCal validation for Task A in Task B's slot
  const capA = computeDayEffectiveCapacity(aNewDate, ctxOthers, sessions.filter((s) => s.date === aNewDate));
  const checkA = validateTaskTimeSlot({
    dayDate: aNewDate,
    startTime: aNewTime,
    durationMinutes: aDur,
    classSessions: sessions.filter((s) => s.date === aNewDate),
    externalBusyBlocks: params.externalBusyBlocks,
    blockedWindows: params.blockedWindows,
    sleepProtectedIntervals: capA.sleepProtectedIntervals,
    existingTasks: others,
  });
  for (const c of checkA.conflicts) {
    errors.push(`"${taskA.title}" at ${aNewDate} ${aNewTime} overlaps ${c.title} (${c.startTime}–${c.endTime}).`);
  }

  // Slot + sleep + class + GCal validation for Task B in Task A's slot
  const capB = computeDayEffectiveCapacity(bNewDate, ctxOthers, sessions.filter((s) => s.date === bNewDate));
  const checkB = validateTaskTimeSlot({
    dayDate: bNewDate,
    startTime: bNewTime,
    durationMinutes: bDur,
    classSessions: sessions.filter((s) => s.date === bNewDate),
    externalBusyBlocks: params.externalBusyBlocks,
    blockedWindows: params.blockedWindows,
    sleepProtectedIntervals: capB.sleepProtectedIntervals,
    existingTasks: others,
  });
  for (const c of checkB.conflicts) {
    errors.push(`"${taskB.title}" at ${bNewDate} ${bNewTime} overlaps ${c.title} (${c.startTime}–${c.endTime}).`);
  }

  // Capacity checks across both dates (handling same-day swap seamlessly)
  if (aNewDate === bNewDate) {
    if (capA.usedMinutes + aDur + bDur > capA.capacityMinutes) {
      warnings.push(
        `Combined duration on ${aNewDate} exceeds target capacity by ${capA.usedMinutes + aDur + bDur - capA.capacityMinutes}m.`
      );
    }
  } else {
    if (capA.usedMinutes + aDur > capA.capacityMinutes) {
      warnings.push(
        `Moving "${taskA.title}" (${aDur}m) onto ${aNewDate} exceeds daily budget by ${capA.usedMinutes + aDur - capA.capacityMinutes}m.`
      );
    }
    if (capB.usedMinutes + bDur > capB.capacityMinutes) {
      warnings.push(
        `Moving "${taskB.title}" (${bDur}m) onto ${bNewDate} exceeds daily budget by ${capB.usedMinutes + bDur - capB.capacityMinutes}m.`
      );
    }
  }

  const sameEnv = taskA.environmentCategoryId && taskA.environmentCategoryId === taskB.environmentCategoryId;
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    recurrenceWarnings,
    taskANewDate: aNewDate,
    taskANewTime: aNewTime,
    taskBNewDate: bNewDate,
    taskBNewTime: bNewTime,
    environmentCoherenceNote: sameEnv
      ? 'Both tasks share the same environment category — context grouping preserved.'
      : 'Environments differ across swapped slots; review adjacent tasks for context grouping.',
  };
}

export function validateSwitchWithBacklog(
  params: SchedulingContextInput & {
    scheduledTaskId: string;
    backlogTaskId: string;
    displacedAction?: 'backlog' | 'reschedule';
  }
) {
  const all = params.existingTasks ?? [];
  const scheduled = all.find((t) => t.id === params.scheduledTaskId);
  const incoming = all.find((t) => t.id === params.backlogTaskId);
  if (!scheduled || !incoming) {
    return {
      valid: false,
      warnings: [] as string[],
      errors: ['Both the scheduled task and backlog task must exist.'],
      incomingTaskDate: '',
      incomingTaskTime: '',
      displacedAction: 'backlog' as const,
    };
  }

  const targetDate = scheduled.dayDate;
  const targetTime = scheduled.scheduledTime || defaultStartForBlock(scheduled.timeBlock);
  const inDur = Math.max(5, Math.min(720, Math.round(incoming.estimatedMinutes || 30)));
  const outDur = Math.max(5, Math.min(720, Math.round(scheduled.estimatedMinutes || 30)));

  const scanDates = [targetDate];
  for (let i = 1; i <= 7; i++) scanDates.push(addDaysToIsoDate(targetDate, i));
  const sessions = getEffectiveSessionsForDates(scanDates, params);

  const others = all.filter((t) => t.id !== scheduled.id && t.id !== incoming.id);
  const ctxOthers: SchedulingContextInput = { ...params, existingTasks: others };
  const targetSessions = sessions.filter((s) => s.date === targetDate);
  const cap = computeDayEffectiveCapacity(targetDate, ctxOthers, targetSessions);

  const inPrefs = getEffectiveTaskPrefs(incoming, params);
  const outPrefs = getEffectiveTaskPrefs(scheduled, params);
  const inCtx = resolveMatchedCategoryAndSubcategory(incoming, params);
  const slotCheck = findBestSlotOnDate({
    dayDate: targetDate,
    durationMinutes: inDur,
    preferredStartTime: targetTime,
    schedulingPreferences: inPrefs,
    environmentCategoryId: incoming.environmentCategoryId || inCtx.subcategory?.categoryId,
    ctx: ctxOthers,
    classSessions: targetSessions,
    sleepProtectedIntervals: cap.sleepProtectedIntervals,
  });

  const errors: string[] = [];
  const warnings: string[] = [];
  const recurrenceWarnings: string[] = [];

  const inDayCheck = checkDayMatchesPreferences(
    targetDate,
    inPrefs,
    inCtx.subcategory,
    inCtx.category
  );
  if (!inDayCheck.allowed && inDayCheck.reason) {
    errors.push(`"${incoming.title}": ${inDayCheck.reason}`);
    if (inCtx.subcategory) recurrenceWarnings.push(`"${incoming.title}": ${inDayCheck.reason}`);
  }
  if (outPrefs.timeFlexibility === 'fixed_time') {
    warnings.push(`"${scheduled.title}" is marked Fixed Time — replacing it overrides its pinned time.`);
  }

  if (!slotCheck.valid) {
    if (slotCheck.suggestedFreeSlots.length > 0) {
      warnings.push(
        `"${incoming.title}" (${inDur}m) overlapped at ${targetTime}; using ${slotCheck.suggestedFreeSlots[0].startTime} instead.`
      );
    } else {
      for (const c of slotCheck.conflicts) {
        errors.push(`Overlaps ${c.title} (${c.startTime}–${c.endTime}).`);
      }
    }
  }

  const resolvedTime = slotCheck.valid
    ? slotCheck.chosenStartTime
    : slotCheck.suggestedFreeSlots[0]?.startTime || targetTime;

  if (cap.usedMinutes + inDur > cap.capacityMinutes) {
    warnings.push(
      `Replacing "${scheduled.title}" (${outDur}m) with "${incoming.title}" (${inDur}m) exceeds ${targetDate} budget by ${cap.usedMinutes + inDur - cap.capacityMinutes}m.`
    );
  }

  let displacedSuggestedDate: string | undefined;
  let displacedSuggestedTime: string | undefined;
  if (params.displacedAction === 'reschedule') {
    for (let i = 1; i <= 7; i++) {
      const dCand = addDaysToIsoDate(targetDate, i);
      const sCand = sessions.filter((s) => s.date === dCand);
      const cCap = computeDayEffectiveCapacity(dCand, ctxOthers, sCand);
      if (cCap.usedMinutes + outDur > cCap.capacityMinutes) continue;
      const dSlot = findBestSlotOnDate({
        dayDate: dCand,
        durationMinutes: outDur,
        environmentCategoryId: scheduled.environmentCategoryId,
        ctx: ctxOthers,
        classSessions: sCand,
        sleepProtectedIntervals: cCap.sleepProtectedIntervals,
      });
      if (dSlot.valid) {
        displacedSuggestedDate = dCand;
        displacedSuggestedTime = dSlot.chosenStartTime;
        break;
      }
    }
  }

  return {
    valid: errors.length === 0,
    warnings,
    recurrenceWarnings,
    errors,
    incomingTaskDate: targetDate,
    incomingTaskTime: resolvedTime,
    displacedAction: params.displacedAction === 'reschedule' && displacedSuggestedDate ? ('reschedule' as const) : ('backlog' as const),
    displacedSuggestedDate,
    displacedSuggestedTime,
  };
}
