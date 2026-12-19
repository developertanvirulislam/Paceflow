import { sumMinuteTuples } from '../../shared/capacityEngine.ts';
import {
  fitRequiredSessions,
  isPlannedAsOneBlock,
  SHORTEST_SESSION_MINUTES,
  shortestTotal,
  unitsAfterShortening,
  unitsOfFirstPiece,
} from './sessionLengths.ts';
import type {
  AllocatedWorkChunk,
  DayAvailability,
  EnginePriority,
  FlexibleWorkItem,
  MandatoryOccurrence,
  NormalizedWorkItem,
  PriorityAllocationResult,
  UnallocatedWorkRecord,
} from './types.ts';

const PRIORITY_RANK: Record<EnginePriority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const URGENCY_RANK: Record<string, number> = {
  must_finish_today: 0,
  must_finish_this_week: 1,
  must_finish_before_deadline: 2,
  gradual: 3,
  no_strict_deadline: 4,
};

function comparePriorityAndUrgency(a: NormalizedWorkItem, b: NormalizedWorkItem): number {
  const pCmp = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (pCmp !== 0) return pCmp;

  const uA = URGENCY_RANK[a.effectivePrefs.completionUrgency ?? 'no_strict_deadline'] ?? 4;
  const uB = URGENCY_RANK[b.effectivePrefs.completionUrgency ?? 'no_strict_deadline'] ?? 4;
  if (uA !== uB) return uA - uB;

  const dueA = a.dueDate || '9999-12-31';
  const dueB = b.dueDate || '9999-12-31';
  if (dueA !== dueB) return dueA.localeCompare(dueB);

  return a.stableOrderIndex - b.stableOrderIndex;
}

function compareRequired(a: NormalizedWorkItem, b: NormalizedWorkItem): number {
  const pCmp = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (pCmp !== 0) return pCmp;
  if (a.isFixedTime !== b.isFixedTime) return a.isFixedTime ? -1 : 1;
  return a.stableOrderIndex - b.stableOrderIndex;
}

/** Orders work by `compare`, but always after the work that it depends on. */
function sortByPrerequisites<T extends { item: NormalizedWorkItem }>(
  items: T[],
  compare: (a: NormalizedWorkItem, b: NormalizedWorkItem) => number
): T[] {
  const byKey = new Map(items.map((f) => [f.item.workKey, f]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const f of items) {
    inDegree.set(f.item.workKey, 0);
  }

  for (const f of items) {
    for (const depKey of f.item.dependsOnWorkKeys) {
      if (byKey.has(depKey)) {
        inDegree.set(f.item.workKey, (inDegree.get(f.item.workKey) ?? 0) + 1);
        const list = dependents.get(depKey) ?? [];
        list.push(f.item.workKey);
        dependents.set(depKey, list);
      }
    }
  }

  const ready: T[] = items
    .filter((f) => (inDegree.get(f.item.workKey) ?? 0) === 0)
    .sort((a, b) => compare(a.item, b.item));

  const sorted: T[] = [];
  const visited = new Set<string>();

  while (ready.length > 0) {
    const next = ready.shift()!;
    if (visited.has(next.item.workKey)) continue;
    visited.add(next.item.workKey);
    sorted.push(next);

    for (const depTargetKey of dependents.get(next.item.workKey) ?? []) {
      const rem = (inDegree.get(depTargetKey) ?? 0) - 1;
      inDegree.set(depTargetKey, rem);
      if (rem <= 0 && !visited.has(depTargetKey)) {
        const depItem = byKey.get(depTargetKey);
        if (depItem) {
          ready.push(depItem);
          ready.sort((a, b) => compare(a.item, b.item));
        }
      }
    }
  }

  // Fallback for any remaining disconnected/cyclic nodes in deterministic order
  if (sorted.length < items.length) {
    const remaining = items
      .filter((f) => !visited.has(f.item.workKey))
      .sort((a, b) => compare(a.item, b.item));
    sorted.push(...remaining);
  }

  return sorted;
}

/** Minutes of the day still open for work that may also go to another day. */
function movableRoom(day: DayAvailability): number {
  return Math.min(
    day.remainingCapacityMinutes,
    (day.movableWorkLimitMinutes ?? Infinity) - day.allocatedMinutes
  );
}

/** The reserve of a day that is planned as a whole: only for work that has to happen on that day. */
function reserveOf(day: DayAvailability): number {
  return day.computation.availabilityMode === 'full_day' ? day.computation.recoveryBufferMinutes : 0;
}

/** Counts the part of the reserve that the work of the day needs as usable time. */
function borrowFromReserve(day: DayAvailability): void {
  const borrowed = day.allocatedMinutes - day.usableCapacityMinutes;
  if (borrowed <= 0) return;
  day.usableCapacityMinutes += borrowed;
  day.computation.availableCapacityMinutes += borrowed;
  day.computation.recoveryBufferMinutes -= borrowed;
}

/** A day first, then the days after it, then the days before it, the closest ones first. */
function byCloseness(dates: string[], dayDate: string): string[] {
  return [
    ...dates.filter((d) => d >= dayDate),
    ...dates.filter((d) => d < dayDate).reverse(),
  ];
}

function longestGap(day: DayAvailability): number {
  return day.baseFreeIntervals.reduce((max, [s, e]) => Math.max(max, e - s), 0);
}

function describeWork(item: NormalizedWorkItem) {
  return {
    workKey: item.workKey,
    sourceTaskId: item.sourceTaskId,
    targetId: item.targetId,
    title: item.title,
    priority: item.priority,
    unitLabel: item.unitLabel,
    dueDate: item.dueDate,
    environmentCategoryId: item.environmentCategoryId,
    subcategoryId: item.subcategoryId,
    subcategory: item.subcategory,
  };
}

export function allocateByPriorityAndUrgency(params: {
  mandatoryByDate: Map<string, MandatoryOccurrence[]>;
  flexibleItems: FlexibleWorkItem[];
  daysByDate: Map<string, DayAvailability>;
  orderedDates: string[];
}): PriorityAllocationResult {
  const { mandatoryByDate, flexibleItems, daysByDate, orderedDates } = params;

  const allocationsByDate = new Map<string, AllocatedWorkChunk[]>();
  const unallocatedRecords: UnallocatedWorkRecord[] = [];
  const allocatedMinutesByWorkKey = new Map<string, number>();
  const allocatedDatesByWorkKey = new Map<string, string[]>();
  const failedWorkKeys = new Map<string, UnallocatedWorkRecord>();
  const fullyAllocatedWorkKeys = new Set<string>();

  const recordAllocation = (chunk: AllocatedWorkChunk) => {
    const day = daysByDate.get(chunk.dayDate);
    if (day) {
      day.allocatedMinutes += chunk.allocatedMinutes;
      day.remainingCapacityMinutes = Math.max(0, day.usableCapacityMinutes - day.allocatedMinutes);
    }
    const list = allocationsByDate.get(chunk.dayDate) ?? [];
    list.push(chunk);
    allocationsByDate.set(chunk.dayDate, list);

    allocatedMinutesByWorkKey.set(
      chunk.workKey,
      (allocatedMinutesByWorkKey.get(chunk.workKey) ?? 0) + chunk.allocatedMinutes
    );
    const dList = allocatedDatesByWorkKey.get(chunk.workKey) ?? [];
    dList.push(chunk.dayDate);
    allocatedDatesByWorkKey.set(chunk.workKey, dList);
  };

  // PASS 0: Appointments have their own day and time, so the rest is planned around them
  for (const { item, eligibleDates } of flexibleItems) {
    const day = item.isFixedTime && item.ownDay ? daysByDate.get(item.ownDay) : undefined;
    if (
      !day ||
      !eligibleDates.includes(day.dayDate) ||
      item.dependsOnWorkKeys.length > 0 ||
      item.remainingMinutes > day.remainingCapacityMinutes + reserveOf(day)
    ) {
      continue;
    }
    recordAllocation({
      chunkKey: `chk_${item.workKey}_${day.dayDate}`,
      workKey: item.workKey,
      dayDate: day.dayDate,
      item,
      allocatedMinutes: item.remainingMinutes,
      plannedUnits: item.plannedUnits,
      isRegularMust: false,
      allocationReason: `Appointment on ${day.dayDate}.`,
    });
    borrowFromReserve(day);
    fullyAllocatedWorkKeys.add(item.workKey);
  }

  // PASS 1: Regular Must Tasks FIRST on every required recurrence date
  for (const dayDate of orderedDates) {
    const day = daysByDate.get(dayDate);
    if (!day) continue;

    let open = sortByPrerequisites(mandatoryByDate.get(dayDate) ?? [], compareRequired);
    if (open.length === 0) continue;
    const dueToday = new Set(open.map((occ) => occ.workKey));
    const missingToday = new Map<string, UnallocatedWorkRecord>();

    const leaveOut = (
      occ: MandatoryOccurrence,
      why: Pick<UnallocatedWorkRecord, 'reasonCode' | 'reason' | 'blockedByWorkKey' | 'blockedByStepTitle'>
    ) => {
      const rec: UnallocatedWorkRecord = {
        ...describeWork(occ.item),
        dayDate,
        unallocatedMinutes: occ.estimatedMinutes,
        unallocatedUnits: occ.plannedUnits,
        ...why,
      };
      unallocatedRecords.push(rec);
      missingToday.set(occ.workKey, rec);
      // A day that is already partly over says nothing about the days after it.
      if (!day.isPartlyOver) failedWorkKeys.set(occ.workKey, rec);
    };

    /** A prerequisite that is due today must be in today's plan; any other must have come earlier. */
    const leaveOutBlocked = () => {
      open = open.filter((occ) => {
        const blockingDep = occ.item.dependsOnWorkKeys.find((depKey) =>
          dueToday.has(depKey)
            ? missingToday.has(depKey)
            : (allocatedDatesByWorkKey.get(depKey) ?? []).length === 0
        );
        if (!blockingDep) return true;
        const blocker = missingToday.get(blockingDep) ?? failedWorkKeys.get(blockingDep);
        leaveOut(occ, {
          reasonCode: 'DEPENDENCY_BLOCKED',
          reason: blocker
            ? `Blocked because prerequisite "${blocker.title}" could not be scheduled.`
            : `Blocked by unscheduled prerequisite on ${dayDate}.`,
          blockedByWorkKey: blockingDep,
          blockedByStepTitle: blocker?.title,
        });
        return false;
      });
    };

    // Required work happens every day: on a crowded day the sessions get shorter, and they may use
    // the day's reserve. A session is left out only when even the shortest ones do not all fit.
    const room = Math.min(
      day.remainingCapacityMinutes + reserveOf(day),
      sumMinuteTuples(day.baseFreeIntervals) - day.allocatedMinutes
    );
    const fitOpen = () => {
      const sessions = open.map((occ) => ({ minutes: occ.estimatedMinutes, priority: occ.item.priority }));
      // Gaps that are too short make the sessions shorter, but never leave one out here.
      const limit = Math.max(day.requiredWorkLimitMinutes ?? Infinity, shortestTotal(sessions));
      return fitRequiredSessions(sessions, Math.min(room, limit));
    };

    leaveOutBlocked();
    let lengths = fitOpen();
    while (lengths.includes(null)) {
      const tooMany = open.filter((_, i) => lengths[i] === null);
      open = open.filter((_, i) => lengths[i] !== null);
      for (const occ of tooMany) {
        leaveOut(occ, {
          reasonCode: day.isPartlyOver
            ? 'DAILY_CAPACITY_EXCEEDED'
            : 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT',
          reason:
            room <= 0
              ? day.computation.zeroCapacityReason ||
                `No remaining usable capacity on ${dayDate} for mandatory recurring task "${occ.item.title}" (${occ.estimatedMinutes}m).`
              : `Only ${room}m can be used on ${dayDate}, too little for every required session.`,
        });
      }
      leaveOutBlocked();
      lengths = fitOpen();
    }

    open.forEach((occ, i) => {
      const minutes = lengths[i]!;
      recordAllocation({
        chunkKey: `chk_${occ.occurrenceKey}`,
        occurrenceKey: occ.occurrenceKey,
        workKey: occ.workKey,
        dayDate,
        item: occ.item,
        allocatedMinutes: minutes,
        ...(minutes < occ.estimatedMinutes ? { shortenedFromMinutes: occ.estimatedMinutes } : {}),
        plannedUnits: unitsAfterShortening(
          occ.plannedUnits,
          occ.item.unitLabel,
          minutes / occ.estimatedMinutes
        ),
        isRegularMust: true,
        allocationReason: occ.reason,
      });
      fullyAllocatedWorkKeys.add(occ.occurrenceKey);
    });

    borrowFromReserve(day);
  }

  // Mark mandatory workKeys fully allocated if every occurrence succeeded
  for (const occList of mandatoryByDate.values()) {
    for (const occ of occList) {
      const hasUnalloc = unallocatedRecords.some(
        (u) => u.workKey === occ.workKey && u.dayDate === occ.dayDate
      );
      if (!hasUnalloc) {
        fullyAllocatedWorkKeys.add(occ.workKey);
      }
    }
  }

  // PASS 2: Ordinary / Flexible work items in strict priority -> urgency -> deadline order, carrying unfinished work forward
  const sortedFlexible = sortByPrerequisites(flexibleItems, comparePriorityAndUrgency);
  /** Sessions with their own day, by target and day: the planned ones, and later the placed ones. */
  const pinnedSessions = new Map<string, number>();
  const countPinned = (targetId: string, dayDate: string, change: 1 | -1) => {
    const key = `${targetId}@${dayDate}`;
    pinnedSessions.set(key, (pinnedSessions.get(key) ?? 0) + change);
  };
  for (const { item } of sortedFlexible) {
    if (item.pinnedDate) countPinned(item.targetId, item.pinnedDate, 1);
  }

  for (const flex of sortedFlexible) {
    const item = flex.item;
    if (fullyAllocatedWorkKeys.has(item.workKey)) continue;

    // Check prerequisite status
    let blockedByFailure: UnallocatedWorkRecord | undefined;
    let earliestAllowedDate = orderedDates[0] || '';
    for (const depKey of item.dependsOnWorkKeys) {
      const failedDep = failedWorkKeys.get(depKey);
      if (failedDep) {
        blockedByFailure = failedDep;
        break;
      }
      const depDates = allocatedDatesByWorkKey.get(depKey) ?? [];
      if (depDates.length === 0) {
        blockedByFailure = {
          workKey: depKey,
          targetId: item.targetId,
          title: depKey,
          priority: item.priority,
          unallocatedMinutes: 0,
          unallocatedUnits: 0,
          unitLabel: item.unitLabel,
          reasonCode: 'DEPENDENCY_BLOCKED',
          reason: 'Prerequisite task was not scheduled.',
        };
        break;
      }
      const lastDepDate = depDates[depDates.length - 1];
      if (lastDepDate > earliestAllowedDate) {
        earliestAllowedDate = lastDepDate;
      }
    }

    if (blockedByFailure) {
      const rec: UnallocatedWorkRecord = {
        workKey: item.workKey,
        sourceTaskId: item.sourceTaskId,
        targetId: item.targetId,
        title: item.title,
        priority: item.priority,
        unallocatedMinutes: item.remainingMinutes,
        unallocatedUnits: item.plannedUnits,
        unitLabel: item.unitLabel,
        dueDate: item.dueDate,
        reasonCode: 'DEPENDENCY_BLOCKED',
        reason: `Blocked by unscheduled prerequisite "${blockedByFailure.title}".`,
        blockedByWorkKey: blockedByFailure.workKey,
        blockedByStepTitle: blockedByFailure.title,
        dependencyChain: [
          ...(blockedByFailure.dependencyChain ?? [blockedByFailure.title]),
          item.title,
        ],
        environmentCategoryId: item.environmentCategoryId,
        subcategoryId: item.subcategoryId,
        subcategory: item.subcategory,
      };
      unallocatedRecords.push(rec);
      failedWorkKeys.set(item.workKey, rec);
      continue;
    }

    const openDates = flex.eligibleDates.filter(
      (d) => d >= earliestAllowedDate && (!item.ownDay || !item.isFixedTime || d === item.ownDay)
    );
    const candidateDates = item.ownDay ? byCloseness(openDates, item.ownDay) : openDates;
    if (candidateDates.length === 0) {
      const rec: UnallocatedWorkRecord = {
        workKey: item.workKey,
        sourceTaskId: item.sourceTaskId,
        targetId: item.targetId,
        title: item.title,
        priority: item.priority,
        unallocatedMinutes: item.remainingMinutes,
        unallocatedUnits: item.plannedUnits,
        unitLabel: item.unitLabel,
        dueDate: item.dueDate,
        reasonCode: item.dueDate ? 'DEADLINE_WINDOW_EXHAUSTED' : 'DEPENDENCY_BLOCKED',
        reason: item.dueDate
          ? `No eligible dates remain on or before deadline (${item.dueDate}) after prerequisite completion (${earliestAllowedDate}).`
          : `No eligible dates remain after prerequisite (${earliestAllowedDate}).`,
        environmentCategoryId: item.environmentCategoryId,
        subcategoryId: item.subcategoryId,
        subcategory: item.subcategory,
      };
      unallocatedRecords.push(rec);
      failedWorkKeys.set(item.workKey, rec);
      continue;
    }

    // One session with its own day: that day, else the one with room that has the fewest sessions
    // of this target, later days before earlier ones. Without room for the whole session anywhere,
    // it is cut into pieces that fill what is free.
    if (item.pinnedDate) {
      const pinned = item.pinnedDate;
      countPinned(item.targetId, pinned, -1);
      const sessionsOn = (d: string) => pinnedSessions.get(`${item.targetId}@${d}`) ?? 0;
      const closestDates = byCloseness(candidateDates, pinned);
      const hasRoom = (d: string) => {
        const day = daysByDate.get(d);
        if (!day || movableRoom(day) < item.remainingMinutes) return false;
        return item.splittable
          ? sumMinuteTuples(day.baseFreeIntervals) >= item.remainingMinutes
          : longestGap(day) >= item.remainingMinutes;
      };
      const dayDate = closestDates
        .filter((d) => hasRoom(d))
        .sort((a, b) => sessionsOn(a) - sessionsOn(b))[0];
      if (dayDate) {
        countPinned(item.targetId, dayDate, 1);
        recordAllocation({
          chunkKey: `chk_${item.workKey}_${dayDate}`,
          workKey: item.workKey,
          dayDate,
          item,
          allocatedMinutes: item.remainingMinutes,
          plannedUnits: item.plannedUnits,
          isRegularMust: false,
          allocationReason:
            dayDate === pinned
              ? `Planned for ${dayDate}.`
              : `Moved from ${pinned} to ${dayDate}, which has room for ${item.remainingMinutes}m.`,
        });
        fullyAllocatedWorkKeys.add(item.workKey);
        continue;
      }

      let minutesLeft = item.remainingMinutes;
      let unitsLeft = item.plannedUnits;
      for (const d of item.splittable && !item.isFixedTime ? closestDates : []) {
        const day = daysByDate.get(d);
        if (!day || minutesLeft <= 0) continue;
        const free = Math.min(movableRoom(day), longestGap(day));
        const tail = minutesLeft - free;
        const minutes =
          tail <= 0
            ? minutesLeft
            : tail < SHORTEST_SESSION_MINUTES
              ? minutesLeft - SHORTEST_SESSION_MINUTES
              : free;
        if (minutes < SHORTEST_SESSION_MINUTES && minutes < minutesLeft) continue;
        const units =
          minutes >= minutesLeft
            ? unitsLeft
            : unitsOfFirstPiece(unitsLeft, item.unitLabel, minutes / minutesLeft);
        countPinned(item.targetId, d, 1);
        recordAllocation({
          chunkKey: `chk_${item.workKey}_${d}`,
          workKey: item.workKey,
          dayDate: d,
          item,
          allocatedMinutes: minutes,
          plannedUnits: units,
          isRegularMust: false,
          allocationReason: `${minutes}m of the ${item.remainingMinutes}m planned for ${pinned}; no day has room for all of it.`,
        });
        minutesLeft -= minutes;
        unitsLeft = Number((unitsLeft - units).toFixed(2));
      }
      if (minutesLeft <= 0) {
        fullyAllocatedWorkKeys.add(item.workKey);
        continue;
      }

      const rec: UnallocatedWorkRecord = {
        ...describeWork(item),
        dayDate: pinned,
        unallocatedMinutes: minutesLeft,
        unallocatedUnits: unitsLeft,
        reasonCode: 'DAILY_CAPACITY_EXCEEDED',
        reason: `No planned day has ${minutesLeft}m free for "${item.title}"${item.dueDate ? ` (target date ${item.dueDate})` : ''}.`,
      };
      unallocatedRecords.push(rec);
      failedWorkKeys.set(item.workKey, rec);
      continue;
    }

    // Small one-time tasks (<= 45m) and the ones that cannot be cut: ONE session on a single day.
    // A longer task that already has its time stays in one piece on its day, if there is a gap for it.
    const staysWhole =
      item.isOneTime && (item.remainingMinutes <= 45 || !item.splittable || item.isFixedTime);
    const staysWholeOnOwnDay =
      isPlannedAsOneBlock(item) &&
      item.remainingMinutes <= (item.explicitMaxSessionMinutes ?? Infinity);
    const wholeFitDate = candidateDates.find((d) => {
      if (!staysWhole && !(staysWholeOnOwnDay && d === item.ownDay)) return false;
      const day = daysByDate.get(d);
      return Boolean(
        day && movableRoom(day) >= item.remainingMinutes && longestGap(day) >= item.remainingMinutes
      );
    });

    if (wholeFitDate) {
      recordAllocation({
        chunkKey: `chk_${item.workKey}_${wholeFitDate}`,
        workKey: item.workKey,
        dayDate: wholeFitDate,
        item,
        allocatedMinutes: item.remainingMinutes,
        plannedUnits: item.plannedUnits,
        isRegularMust: false,
        allocationReason: `Task of ${item.remainingMinutes}m kept intact in one session on ${wholeFitDate}.`,
      });
      fullyAllocatedWorkKeys.add(item.workKey);
      continue;
    }

    if (staysWhole) {
      // If cannot fit intact anywhere and not splittable (or <= explicitMin), cannot place
      const minAllowed = item.explicitMinSessionMinutes ?? item.remainingMinutes;
      if (!item.splittable || item.isFixedTime || minAllowed >= item.remainingMinutes) {
        const rec: UnallocatedWorkRecord = {
          workKey: item.workKey,
          sourceTaskId: item.sourceTaskId,
          targetId: item.targetId,
          title: item.title,
          priority: item.priority,
          unallocatedMinutes: item.remainingMinutes,
          unallocatedUnits: item.plannedUnits,
          unitLabel: item.unitLabel,
          dueDate: item.dueDate,
          reasonCode: item.dueDate ? 'DEADLINE_WINDOW_EXHAUSTED' : 'DAILY_CAPACITY_EXCEEDED',
          reason: `Insufficient single-day usable capacity (${item.remainingMinutes}m needed) across eligible dates.`,
          environmentCategoryId: item.environmentCategoryId,
          subcategoryId: item.subcategoryId,
          subcategory: item.subcategory,
        };
        unallocatedRecords.push(rec);
        failedWorkKeys.set(item.workKey, rec);
        continue;
      }
    }

    // Multi-day carry-forward allocation across eligible dates in the horizon
    let remainingMinutes = item.remainingMinutes;
    let remainingUnits = item.plannedUnits;
    const minChunk = Math.min(remainingMinutes, item.explicitMinSessionMinutes ?? item.minSessionMinutes);

    for (let idx = 0; idx < candidateDates.length && remainingMinutes > 0; idx++) {
      const dayDate = candidateDates[idx];
      const day = daysByDate.get(dayDate);
      if (!day) continue;

      const clockFree = sumMinuteTuples(day.baseFreeIntervals);
      const dayCap = Math.min(movableRoom(day), clockFree);
      if (dayCap <= 0) continue;

      // Keep the allocated daily chunk within the same per-session ceiling used by
      // session splitting, even when maxSessionMinutes comes from category defaults.
      const maxContiguousGap = longestGap(day);
      const effectiveMinSession = Math.max(5, item.explicitMinSessionMinutes ?? 30);
      const defaultMaxSession =
        item.explicitMaxSessionMinutes ??
        Math.max(40, item.matchedCategory?.defaultSessionMinutes ?? 60);
      const effectiveMaxSession = Math.max(
        effectiveMinSession,
        Math.min(defaultMaxSession, maxContiguousGap || defaultMaxSession)
      );
      const dailyItemCap = effectiveMaxSession * item.maxSessionsPerDay;

      let take = Math.min(remainingMinutes, dayCap, dailyItemCap);
      if (take <= 0) continue;

      // Avoid tiny unschedulable slivers unless it's the final remainder of the task
      if (take < remainingMinutes && take < minChunk) {
        continue;
      }

      // Avoid leaving a tiny tail < minChunk on the next day when carrying forward
      const leftover = remainingMinutes - take;
      if (leftover > 0 && leftover < minChunk) {
        const adjustedTake = remainingMinutes - minChunk;
        if (adjustedTake >= minChunk) {
          take = adjustedTake;
        } else if (dayCap < remainingMinutes) {
          // Wait for a later day if one has capacity for the whole remainingMinutes, unless this is the last day
          const laterDayCanHoldAll = candidateDates.slice(idx + 1).some((laterD) => {
            const laterDay = daysByDate.get(laterD);
            return Boolean(laterDay && movableRoom(laterDay) >= remainingMinutes);
          });
          if (laterDayCanHoldAll) continue;
        }
      }

      const ratio = item.remainingMinutes > 0 ? take / item.remainingMinutes : 1;
      const chunkUnits =
        take >= remainingMinutes
          ? remainingUnits
          : Math.max(0.1, Number((item.plannedUnits * ratio).toFixed(2)));

      recordAllocation({
        chunkKey: `chk_${item.workKey}_${dayDate}`,
        workKey: item.workKey,
        dayDate,
        item,
        allocatedMinutes: take,
        plannedUnits: chunkUnits,
        isRegularMust: false,
        allocationReason:
          take >= item.remainingMinutes
            ? `Allocated ${take}m on ${dayDate} (${item.priority} priority).`
            : `Allocated ${take}m on ${dayDate}; carrying remaining work forward across horizon.`,
      });

      remainingMinutes -= take;
      remainingUnits = Math.max(0, Number((remainingUnits - chunkUnits).toFixed(2)));
    }

    if (remainingMinutes <= 0) {
      fullyAllocatedWorkKeys.add(item.workKey);
    } else {
      const rec: UnallocatedWorkRecord = {
        workKey: item.workKey,
        sourceTaskId: item.sourceTaskId,
        targetId: item.targetId,
        title: item.title,
        priority: item.priority,
        unallocatedMinutes: remainingMinutes,
        unallocatedUnits: remainingUnits,
        unitLabel: item.unitLabel,
        dueDate: item.dueDate,
        reasonCode: item.dueDate ? 'DEADLINE_WINDOW_EXHAUSTED' : 'DAILY_CAPACITY_EXCEEDED',
        reason: item.dueDate
          ? `${remainingMinutes}m of "${item.title}" could not fit before deadline (${item.dueDate}) within daily capacity.`
          : `${remainingMinutes}m of "${item.title}" exceeded total usable capacity across the planning horizon.`,
        environmentCategoryId: item.environmentCategoryId,
        subcategoryId: item.subcategoryId,
        subcategory: item.subcategory,
      };
      unallocatedRecords.push(rec);
      failedWorkKeys.set(item.workKey, rec);
    }
  }

  return {
    allocationsByDate,
    unallocatedRecords,
    allocatedMinutesByWorkKey,
    fullyAllocatedWorkKeys,
  };
}
