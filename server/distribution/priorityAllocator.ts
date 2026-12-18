import { sumMinuteTuples } from '../../shared/capacityEngine.ts';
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

function topologicalSortFlexible(items: FlexibleWorkItem[]): FlexibleWorkItem[] {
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

  const ready: FlexibleWorkItem[] = items
    .filter((f) => (inDegree.get(f.item.workKey) ?? 0) === 0)
    .sort((a, b) => comparePriorityAndUrgency(a.item, b.item));

  const sorted: FlexibleWorkItem[] = [];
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
          ready.sort((a, b) => comparePriorityAndUrgency(a.item, b.item));
        }
      }
    }
  }

  // Fallback for any remaining disconnected/cyclic nodes in deterministic order
  if (sorted.length < items.length) {
    const remaining = items
      .filter((f) => !visited.has(f.item.workKey))
      .sort((a, b) => comparePriorityAndUrgency(a.item, b.item));
    sorted.push(...remaining);
  }

  return sorted;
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

  // PASS 1: Regular Must Tasks FIRST on every required recurrence date
  for (const dayDate of orderedDates) {
    const day = daysByDate.get(dayDate);
    if (!day) continue;

    const occurrences = [...(mandatoryByDate.get(dayDate) ?? [])].sort((a, b) => {
      const pCmp = PRIORITY_RANK[a.item.priority] - PRIORITY_RANK[b.item.priority];
      if (pCmp !== 0) return pCmp;
      if (a.item.isFixedTime !== b.item.isFixedTime) return a.item.isFixedTime ? -1 : 1;
      return a.item.stableOrderIndex - b.item.stableOrderIndex;
    });

    for (const occ of occurrences) {
      const item = occ.item;
      const clockFree = sumMinuteTuples(day.baseFreeIntervals);
      const effectiveFree = Math.min(day.remainingCapacityMinutes, clockFree);

      // Check prerequisite completion before or on this date
      const blockingDep = item.dependsOnWorkKeys.find((depKey) => {
        if (failedWorkKeys.has(depKey)) return true;
        const depDates = allocatedDatesByWorkKey.get(depKey) ?? [];
        return depDates.length === 0 || depDates.every((d) => d > dayDate);
      });

      if (blockingDep) {
        const blocker = failedWorkKeys.get(blockingDep);
        const rec: UnallocatedWorkRecord = {
          workKey: item.workKey,
          sourceTaskId: item.sourceTaskId,
          targetId: item.targetId,
          dayDate,
          title: item.title,
          priority: item.priority,
          unallocatedMinutes: occ.estimatedMinutes,
          unallocatedUnits: occ.plannedUnits,
          unitLabel: item.unitLabel,
          dueDate: item.dueDate,
          reasonCode: 'DEPENDENCY_BLOCKED',
          reason: blocker
            ? `Blocked because prerequisite "${blocker.title}" could not be scheduled.`
            : `Blocked by unscheduled prerequisite on ${dayDate}.`,
          blockedByWorkKey: blockingDep,
          blockedByStepTitle: blocker?.title,
          environmentCategoryId: item.environmentCategoryId,
          subcategoryId: item.subcategoryId,
          subcategory: item.subcategory,
        };
        unallocatedRecords.push(rec);
        failedWorkKeys.set(item.workKey, rec);
        continue;
      }

      if (effectiveFree <= 0) {
        const rec: UnallocatedWorkRecord = {
          workKey: item.workKey,
          sourceTaskId: item.sourceTaskId,
          targetId: item.targetId,
          dayDate,
          title: item.title,
          priority: item.priority,
          unallocatedMinutes: occ.estimatedMinutes,
          unallocatedUnits: occ.plannedUnits,
          unitLabel: item.unitLabel,
          dueDate: item.dueDate,
          reasonCode: 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT',
          reason:
            day.computation.zeroCapacityReason ||
            `No remaining usable capacity on ${dayDate} for mandatory recurring task "${item.title}" (${occ.estimatedMinutes}m).`,
          environmentCategoryId: item.environmentCategoryId,
          subcategoryId: item.subcategoryId,
          subcategory: item.subcategory,
        };
        unallocatedRecords.push(rec);
        failedWorkKeys.set(item.workKey, rec);
        continue;
      }

      const minFit = item.isFixedTime
        ? occ.estimatedMinutes
        : Math.min(occ.estimatedMinutes, item.explicitMinSessionMinutes ?? item.minSessionMinutes);

      if (effectiveFree < occ.estimatedMinutes) {
        if (!item.splittable || item.isFixedTime || effectiveFree < minFit) {
          const rec: UnallocatedWorkRecord = {
            workKey: item.workKey,
            sourceTaskId: item.sourceTaskId,
            targetId: item.targetId,
            dayDate,
            title: item.title,
            priority: item.priority,
            unallocatedMinutes: occ.estimatedMinutes,
            unallocatedUnits: occ.plannedUnits,
            unitLabel: item.unitLabel,
            dueDate: item.dueDate,
            reasonCode: 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT',
            reason: `Only ${effectiveFree}m usable capacity left on ${dayDate}; mandatory recurring task "${item.title}" requires ${occ.estimatedMinutes}m (min ${minFit}m).`,
            environmentCategoryId: item.environmentCategoryId,
            subcategoryId: item.subcategoryId,
            subcategory: item.subcategory,
          };
          unallocatedRecords.push(rec);
          failedWorkKeys.set(item.workKey, rec);
          continue;
        }

        // Partial fit on mandatory day without exceeding capacity
        const partialRatio = effectiveFree / occ.estimatedMinutes;
        const partialUnits = Math.max(0.1, Number((occ.plannedUnits * partialRatio).toFixed(2)));
        recordAllocation({
          chunkKey: `chk_${occ.occurrenceKey}`,
          occurrenceKey: occ.occurrenceKey,
          workKey: item.workKey,
          dayDate,
          item,
          allocatedMinutes: effectiveFree,
          plannedUnits: partialUnits,
          isRegularMust: true,
          allocationReason: `${occ.reason} Partial fit (${effectiveFree}m of ${occ.estimatedMinutes}m within capacity).`,
        });

        const rec: UnallocatedWorkRecord = {
          workKey: item.workKey,
          sourceTaskId: item.sourceTaskId,
          targetId: item.targetId,
          dayDate,
          title: item.title,
          priority: item.priority,
          unallocatedMinutes: occ.estimatedMinutes - effectiveFree,
          unallocatedUnits: Math.max(0, Number((occ.plannedUnits - partialUnits).toFixed(2))),
          unitLabel: item.unitLabel,
          dueDate: item.dueDate,
          reasonCode: 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT',
          reason: `Remaining ${occ.estimatedMinutes - effectiveFree}m of mandatory task "${item.title}" exceeded ${dayDate} usable capacity.`,
          environmentCategoryId: item.environmentCategoryId,
          subcategoryId: item.subcategoryId,
          subcategory: item.subcategory,
        };
        unallocatedRecords.push(rec);
        failedWorkKeys.set(item.workKey, rec);
        continue;
      }

      recordAllocation({
        chunkKey: `chk_${occ.occurrenceKey}`,
        occurrenceKey: occ.occurrenceKey,
        workKey: item.workKey,
        dayDate,
        item,
        allocatedMinutes: occ.estimatedMinutes,
        plannedUnits: occ.plannedUnits,
        isRegularMust: true,
        allocationReason: occ.reason,
      });
      fullyAllocatedWorkKeys.add(occ.occurrenceKey);
    }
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
  const sortedFlexible = topologicalSortFlexible(flexibleItems);
  const sessionDaysByTarget = new Map<string, Set<string>>();

  for (const flex of sortedFlexible) {
    const item = flex.item;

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

    const candidateDates = flex.eligibleDates.filter((d) => d >= earliestAllowedDate);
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

    // One session with its own day: that day, else the next day with room, else an earlier one.
    // Days on which the target already has a session come last.
    if (item.pinnedDate) {
      const pinned = item.pinnedDate;
      const taken = sessionDaysByTarget.get(item.targetId) ?? new Set<string>();
      const byCloseness = [
        ...candidateDates.filter((d) => d >= pinned),
        ...candidateDates.filter((d) => d < pinned).reverse(),
      ];
      const hasRoom = (d: string) => {
        const day = daysByDate.get(d);
        if (!day || day.remainingCapacityMinutes < item.remainingMinutes) return false;
        return item.splittable
          ? sumMinuteTuples(day.baseFreeIntervals) >= item.remainingMinutes
          : day.baseFreeIntervals.some(([s, e]) => e - s >= item.remainingMinutes);
      };
      const dayDate =
        byCloseness.find((d) => !taken.has(d) && hasRoom(d)) ?? byCloseness.find((d) => hasRoom(d));
      if (dayDate) {
        sessionDaysByTarget.set(item.targetId, taken.add(dayDate));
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
      const rec: UnallocatedWorkRecord = {
        workKey: item.workKey,
        sourceTaskId: item.sourceTaskId,
        targetId: item.targetId,
        dayDate: pinned,
        title: item.title,
        priority: item.priority,
        unallocatedMinutes: item.remainingMinutes,
        unallocatedUnits: item.plannedUnits,
        unitLabel: item.unitLabel,
        dueDate: item.dueDate,
        reasonCode: 'DAILY_CAPACITY_EXCEEDED',
        reason: `No planned day has ${item.remainingMinutes}m free for "${item.title}"${item.dueDate ? ` (target date ${item.dueDate})` : ''}.`,
        environmentCategoryId: item.environmentCategoryId,
        subcategoryId: item.subcategoryId,
        subcategory: item.subcategory,
      };
      unallocatedRecords.push(rec);
      failedWorkKeys.set(item.workKey, rec);
      continue;
    }

    // Small one-time tasks (<= 45m): prefer keeping completely in ONE session on a single day
    if (item.isOneTime && item.remainingMinutes <= 45) {
      const wholeFitDate = candidateDates.find((d) => {
        const day = daysByDate.get(d);
        if (!day || day.remainingCapacityMinutes < item.remainingMinutes) return false;
        return day.baseFreeIntervals.some(([s, e]) => e - s >= item.remainingMinutes);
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
          allocationReason: `One-time task (${item.remainingMinutes}m <= 45m) kept intact in one session on ${wholeFitDate}.`,
        });
        fullyAllocatedWorkKeys.add(item.workKey);
        continue;
      }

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
      const dayCap = Math.min(day.remainingCapacityMinutes, clockFree);
      if (dayCap <= 0) continue;

      // Keep the allocated daily chunk within the same per-session ceiling used by
      // session splitting, even when maxSessionMinutes comes from category defaults.
      const maxContiguousGap = day.baseFreeIntervals.reduce(
        (max, [start, end]) => Math.max(max, end - start),
        0
      );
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
          const laterDayCanHoldAll = candidateDates
            .slice(idx + 1)
            .some((laterD) => (daysByDate.get(laterD)?.remainingCapacityMinutes ?? 0) >= remainingMinutes);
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
