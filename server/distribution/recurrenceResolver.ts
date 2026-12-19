import {
  inferEnvironmentIdForTask,
  resolveSubcategoryForItem,
} from '../../shared/environments.ts';
import {
  calendarDayDiff,
  evaluateDateEligibilityForScheduling,
  evaluateWeeklyFrequencyAllocation,
  getWeekdayFromYYYYMMDD,
  type SubcategoryEntity,
} from '../../shared/recurrenceEngine.ts';
import {
  type ConflictReasonCode,
  validatePreferenceContradictions,
} from '../../shared/schedulingPreferences.ts';
import type { TaskRecurrence } from '../../src/types.ts';
import type {
  DistributionTaskInput,
  FlexibleWorkItem,
  IneligibleWorkDiagnostic,
  MandatoryOccurrence,
  NormalizedWorkItem,
  RecurrenceResolutionResult,
} from './types.ts';

function getWeekStartSunday(dayDate: string): string {
  const dow = getWeekdayFromYYYYMMDD(dayDate);
  if (dow === null) return dayDate;
  const baseMs = Date.parse(`${dayDate}T12:00:00Z`);
  if (!Number.isFinite(baseMs)) return dayDate;
  return new Date(baseMs - dow * 86_400_000).toISOString().slice(0, 10);
}

function matchesTaskLevelRecurrence(
  rec: TaskRecurrence,
  dayDate: string,
  anchorDate: string
): { matches: boolean; reason: string } {
  if (rec.endDate && dayDate > rec.endDate) {
    return { matches: false, reason: `${dayDate} is past task recurrence end date (${rec.endDate}).` };
  }
  const dow = getWeekdayFromYYYYMMDD(dayDate);
  switch (rec.frequency) {
    case 'daily':
      return { matches: true, reason: `Daily task recurrence on ${dayDate}.` };
    case 'weekdays': {
      // JavaScript weekday numbering is Sunday=0, so the default workweek is Monday-Friday.
      const allowed = rec.daysOfWeek?.length ? rec.daysOfWeek : [1, 2, 3, 4, 5];
      const matches = dow !== null && allowed.includes(dow);
      return {
        matches,
        reason: matches ? `Matches recurring weekday on ${dayDate}.` : `${dayDate} is outside recurring weekdays.`,
      };
    }
    case 'weekly': {
      const allowed = rec.daysOfWeek?.length
        ? rec.daysOfWeek
        : [getWeekdayFromYYYYMMDD(anchorDate) ?? 0];
      const matches = dow !== null && allowed.includes(dow);
      return {
        matches,
        reason: matches ? `Matches weekly recurrence on ${dayDate}.` : `${dayDate} is off-day for weekly recurrence.`,
      };
    }
    case 'custom': {
      const interval = Math.max(1, rec.interval ?? 2);
      const diff = calendarDayDiff(anchorDate, dayDate);
      const matches = diff >= 0 && diff % interval === 0;
      return {
        matches,
        reason: matches
          ? `Matches custom ${interval}-day cadence from ${anchorDate}.`
          : `${dayDate} is off-cadence for custom ${interval}-day interval.`,
      };
    }
    default:
      return { matches: true, reason: 'No strict recurrence rule.' };
  }
}

export function resolveRecurrenceSchedule(params: {
  workItems: NormalizedWorkItem[];
  horizonDates: string[];
  todayDate: string;
  subcategories?: SubcategoryEntity[];
  existingTasks?: DistributionTaskInput[];
}): RecurrenceResolutionResult {
  const orderedDates = [...new Set(params.horizonDates)].sort();
  const mandatoryByDate = new Map<string, MandatoryOccurrence[]>();
  const flexibleItems: FlexibleWorkItem[] = [];
  const ineligibleDiagnostics: IneligibleWorkDiagnostic[] = [];
  let resolvedRecurrenceCount = 0;

  const subcategories = params.subcategories ?? [];
  const preservedWeeklyCandidates = (params.existingTasks ?? [])
    .filter(
      (t): t is DistributionTaskInput =>
        Boolean(t) &&
        typeof t.dayDate === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(t.dayDate) &&
        t.status !== 'cancelled' &&
        Boolean(t.isDone || t.status === 'done' || t.locked || t.status === 'in_progress')
    )
    .map((task) => {
      const matchedSub = resolveSubcategoryForItem({
        subcategoryId: task.subcategoryId,
        subcategoryName: task.subcategory,
        categoryId: inferEnvironmentIdForTask({
          environmentCategoryId: task.environmentCategoryId,
          category: task.category,
          title: task.title,
        }),
        subcategories,
      });
      return {
        task,
        dayDate: task.dayDate,
        matchedSubcategoryId: matchedSub?.id ?? task.subcategoryId,
      };
    });
  const generatedWeeklyEntries: Array<{
    targetId: string;
    matchedSubcategoryId?: string;
    dayDate: string;
  }> = [];

  /** Days taken by a target's own single sessions, so that its recurrence does not add a second one. */
  const usedDaysByTarget = new Map<string, Set<string>>();

  for (const item of params.workItems) {
    // 1. Validate preference contradictions upfront
    const contradictions = validatePreferenceContradictions(item.effectivePrefs, {
      selfTargetId: item.targetId,
    }).filter((c) => c.severity === 'error');

    if (contradictions.length > 0) {
      ineligibleDiagnostics.push({
        workKey: item.workKey,
        sourceTaskId: item.sourceTaskId,
        targetId: item.targetId,
        title: item.title,
        priority: item.priority,
        estimatedMinutes: item.remainingMinutes,
        plannedUnits: item.plannedUnits,
        unitLabel: item.unitLabel,
        dueDate: item.dueDate,
        reasonCode: 'INVALID_RECURRENCE_CONFIGURATION',
        reason: contradictions[0].message,
        environmentCategoryId: item.environmentCategoryId,
        subcategoryId: item.subcategoryId,
        subcategory: item.subcategory,
      });
      continue;
    }

    // 2. Evaluate date-by-date eligibility across horizon
    const eligibleDates: string[] = [];
    const rejectionReasons: Array<{ dayDate: string; reasonCode: ConflictReasonCode; reason: string }> = [];

    for (const dayDate of orderedDates) {
      if (item.startDate && dayDate < item.startDate) {
        rejectionReasons.push({
          dayDate,
          reasonCode: 'RECURRENCE_DATE_MISMATCH',
          reason: `${dayDate} is before start date (${item.startDate}).`,
        });
        continue;
      }

      const elig = evaluateDateEligibilityForScheduling({
        dayDate,
        effectivePrefs: item.effectivePrefs,
        subcategory: item.matchedSubcategory,
        environmentArchived: item.environmentArchived,
        effectiveDueDate: item.dueDate,
        todayDate: params.todayDate,
      });

      if (!elig.eligible) {
        rejectionReasons.push({
          dayDate,
          reasonCode: elig.reasonCode ?? 'NO_ELIGIBLE_RECURRENCE_DATE',
          reason: elig.reason || `Ineligible on ${dayDate}.`,
        });
        continue;
      }

      if (item.taskRecurrence && item.taskRecurrence.frequency !== 'none') {
        const anchor = item.existingDayDate || item.startDate || params.todayDate;
        const taskRecRes = matchesTaskLevelRecurrence(item.taskRecurrence, dayDate, anchor);
        if (!taskRecRes.matches) {
          rejectionReasons.push({
            dayDate,
            reasonCode: 'RECURRENCE_DATE_MISMATCH',
            reason: taskRecRes.reason,
          });
          continue;
        }
      }

      eligibleDates.push(dayDate);
    }

    // 3. No eligible dates anywhere in horizon -> emit explicit diagnostic (never silently drop)
    if (eligibleDates.length === 0) {
      const primary = rejectionReasons[0];
      ineligibleDiagnostics.push({
        workKey: item.workKey,
        sourceTaskId: item.sourceTaskId,
        targetId: item.targetId,
        title: item.title,
        priority: item.priority,
        estimatedMinutes: item.remainingMinutes,
        plannedUnits: item.plannedUnits,
        unitLabel: item.unitLabel,
        dueDate: item.dueDate,
        reasonCode: primary?.reasonCode ?? 'NO_ELIGIBLE_RECURRENCE_DATE',
        reason: primary?.reason ?? 'No eligible dates found inside the planning horizon.',
        environmentCategoryId: item.environmentCategoryId,
        subcategoryId: item.subcategoryId,
        subcategory: item.subcategory,
      });
      continue;
    }

    // 4. Weekly-frequency subcategory recurrence (N sessions per calendar week)
    if (item.matchedSubcategory?.recurrenceType === 'weekly_frequency') {
      const sessionsPerWeek = Math.max(
        1,
        Math.min(7, item.matchedSubcategory.recurrenceConfig?.sessionsPerWeek ?? 3)
      );
      const preferredWeekdays =
        item.matchedSubcategory.recurrenceConfig?.weekdays ?? item.effectivePrefs.selectedDays;
      const datesByWeek = new Map<string, string[]>();
      for (const d of eligibleDates) {
        const wk = getWeekStartSunday(d);
        const list = datesByWeek.get(wk) ?? [];
        list.push(d);
        datesByWeek.set(wk, list);
      }

      const preservedDatesByWeek = new Map<string, string[]>();
      for (const entry of preservedWeeklyCandidates) {
        const matchesItem =
          (Boolean(item.targetId) &&
            item.targetId !== 'general' &&
            entry.task.targetId === item.targetId) ||
          (Boolean(item.matchedSubcategory?.id) &&
            entry.matchedSubcategoryId === item.matchedSubcategory!.id);
        if (!matchesItem) continue;
        const wk = getWeekStartSunday(entry.dayDate);
        const list = preservedDatesByWeek.get(wk) ?? [];
        list.push(entry.dayDate);
        preservedDatesByWeek.set(wk, list);
      }
      for (const prevGen of generatedWeeklyEntries) {
        const matchesItem =
          (Boolean(item.targetId) &&
            item.targetId !== 'general' &&
            prevGen.targetId === item.targetId) ||
          (Boolean(item.matchedSubcategory?.id) &&
            prevGen.matchedSubcategoryId === item.matchedSubcategory!.id);
        if (!matchesItem) continue;
        const wk = getWeekStartSunday(prevGen.dayDate);
        const list = preservedDatesByWeek.get(wk) ?? [];
        list.push(prevGen.dayDate);
        preservedDatesByWeek.set(wk, list);
      }

      let generatedAny = false;
      let satisfiedByExisting = false;
      for (const [wk, weekDates] of Array.from(datesByWeek.entries()).sort((a, b) =>
        a[0].localeCompare(b[0])
      )) {
        const existingInWeek = preservedDatesByWeek.get(wk) ?? [];
        const weekDateSet = new Set(weekDates);
        const inHorizonExistingCount = existingInWeek.filter((d) => weekDateSet.has(d)).length;
        const offHorizonExistingCount = existingInWeek.length - inHorizonExistingCount;
        const effectiveTargetSessions = Math.max(0, sessionsPerWeek - offHorizonExistingCount);

        if (effectiveTargetSessions <= 0) {
          satisfiedByExisting = true;
          continue;
        }

        const weeklyAlloc = evaluateWeeklyFrequencyAllocation({
          datesInWeek: weekDates,
          sessionsPerWeek: effectiveTargetSessions,
          preferredWeekdays,
          existingScheduledDates: existingInWeek,
        });

        if (weeklyAlloc.remainingNeeded === 0) {
          satisfiedByExisting = true;
        }

        for (const chosenDate of weeklyAlloc.candidateDates) {
          const list = mandatoryByDate.get(chosenDate) ?? [];
          list.push({
            occurrenceKey: `${item.workKey}@${chosenDate}`,
            workKey: item.workKey,
            dayDate: chosenDate,
            item,
            estimatedMinutes: item.remainingMinutes,
            plannedUnits: item.plannedUnits,
            reason: `Weekly frequency (${sessionsPerWeek}x/week) required occurrence on ${chosenDate}.`,
          });
          mandatoryByDate.set(chosenDate, list);
          generatedWeeklyEntries.push({
            targetId: item.targetId,
            matchedSubcategoryId: item.matchedSubcategory?.id ?? item.subcategoryId,
            dayDate: chosenDate,
          });
          resolvedRecurrenceCount++;
          generatedAny = true;
        }
      }

      if (!generatedAny && !satisfiedByExisting) {
        ineligibleDiagnostics.push({
          workKey: item.workKey,
          sourceTaskId: item.sourceTaskId,
          targetId: item.targetId,
          title: item.title,
          priority: item.priority,
          estimatedMinutes: item.remainingMinutes,
          plannedUnits: item.plannedUnits,
          unitLabel: item.unitLabel,
          dueDate: item.dueDate,
          reasonCode: 'NO_ELIGIBLE_RECURRENCE_DATE',
          reason: `Could not select any weekly-frequency dates for "${item.title}".`,
          environmentCategoryId: item.environmentCategoryId,
          subcategoryId: item.subcategoryId,
          subcategory: item.subcategory,
        });
      }
      continue;
    }

    // 5. Regular Must / Mandatory recurring items: create required occurrence on EVERY eligible date
    if (item.isRegularMust) {
      const usedDays = usedDaysByTarget.get(item.targetId) ?? new Set<string>();
      let occurrenceDates: string[];
      if (item.pinnedDate) {
        const day = eligibleDates.includes(item.pinnedDate)
          ? item.pinnedDate
          : eligibleDates.find((d) => !usedDays.has(d)) ?? eligibleDates[0];
        occurrenceDates = [day];
        usedDaysByTarget.set(item.targetId, usedDays.add(day));
      } else {
        const skip = new Set(item.skipDates ?? []);
        const openDates = item.skipDates
          ? eligibleDates.filter((d) => !skip.has(d) && !usedDays.has(d))
          : eligibleDates;
        occurrenceDates =
          item.maxOccurrences !== undefined
            ? [...openDates].sort().slice(0, Math.max(0, item.maxOccurrences))
            : openDates;
      }
      let unitsLeft = item.unitsLeft ?? Infinity;
      for (const dayDate of occurrenceDates) {
        const plannedUnits = Math.min(item.plannedUnits, unitsLeft);
        unitsLeft = Number((unitsLeft - plannedUnits).toFixed(2));
        const sourceTaskId = item.sourceTaskIdByDate?.[dayDate] ?? item.sourceTaskId;
        const list = mandatoryByDate.get(dayDate) ?? [];
        list.push({
          occurrenceKey: `${item.workKey}@${dayDate}`,
          workKey: item.workKey,
          dayDate,
          item: sourceTaskId === item.sourceTaskId ? item : { ...item, sourceTaskId },
          estimatedMinutes: item.remainingMinutes,
          plannedUnits,
          reason: `Mandatory recurring occurrence on ${dayDate}.`,
        });
        mandatoryByDate.set(dayDate, list);
        resolvedRecurrenceCount++;
      }
      continue;
    }

    // 6. Ordinary / flexible / one-time work: carry eligible dates forward across horizon
    flexibleItems.push({
      item,
      eligibleDates,
      rejectionReasons,
    });
  }

  return {
    mandatoryByDate,
    flexibleItems,
    ineligibleDiagnostics,
    resolvedRecurrenceCount,
  };
}
