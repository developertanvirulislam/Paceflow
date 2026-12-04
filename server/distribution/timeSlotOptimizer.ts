import { intersectMinuteTuples, subtractMinuteTuples } from '../../shared/capacityEngine.ts';
import {
  allowsLateNightPreDawnSlots,
  classifyTimeWindowFromMinutes,
  type ConflictReasonCode,
  hhmmToMinutesSafe,
  inferTimeBlockFromMinutesShared,
  STANDARD_DAYTIME_START_MIN,
  TIME_WINDOW_BOUNDS,
  type TimeWindowKeyExtended,
} from '../../shared/schedulingPreferences.ts';
import type {
  DayAvailability,
  EnginePriority,
  OrderedTimeWindow,
  PlacedSession,
  SessionCandidate,
  SoftShiftRecord,
  TimeSlotOptimizationResult,
  UnplacedSessionRecord,
} from './types.ts';

const PRIORITY_RANK: Record<EnginePriority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const FALLBACK_WINDOW_ORDER: Array<Exclude<TimeWindowKeyExtended, 'custom_range' | 'anytime'>> = [
  'morning',
  'afternoon',
  'early_morning',
  'evening',
  'night',
];

function minutesToHHMM(min: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.round(min)));
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

function buildOrderedWindows(candidate: SessionCandidate): {
  preferred: OrderedTimeWindow[];
  fallback: OrderedTimeWindow[];
} {
  const prefs = candidate.item.effectivePrefs;
  const allowPreDawn = allowsLateNightPreDawnSlots(prefs);
  const minAllowedStart = allowPreDawn ? 0 : STANDARD_DAYTIME_START_MIN;

  const preferred: OrderedTimeWindow[] = [];
  const seenKeys = new Set<string>();

  for (const w of prefs.preferredTimeWindows ?? []) {
    if (w === 'custom_range' && prefs.customTimeRange) {
      const s = hhmmToMinutesSafe(prefs.customTimeRange.startHHMM);
      const e = hhmmToMinutesSafe(prefs.customTimeRange.endHHMM);
      if (e > s) {
        preferred.push({
          key: 'custom_range',
          startMin: s,
          endMin: e,
          label: `${prefs.customTimeRange.startHHMM}–${prefs.customTimeRange.endHHMM}`,
          isPreferred: true,
        });
        seenKeys.add('custom_range');
      }
      continue;
    }

    if (w === 'anytime') {
      preferred.push({
        key: 'anytime',
        startMin: Math.max(minAllowedStart, TIME_WINDOW_BOUNDS.anytime.startMin),
        endMin: TIME_WINDOW_BOUNDS.anytime.endMin,
        label: TIME_WINDOW_BOUNDS.anytime.label,
        isPreferred: true,
      });
      seenKeys.add('anytime');
      continue;
    }

    const bounds = TIME_WINDOW_BOUNDS[w];
    if (bounds) {
      preferred.push({
        key: w,
        startMin: Math.max(minAllowedStart, bounds.startMin),
        endMin: bounds.endMin,
        label: bounds.label,
        isPreferred: true,
      });
      seenKeys.add(w);
    }
  }

  // If no preferredTimeWindows were set, check customTimeRange alone
  if (preferred.length === 0 && prefs.customTimeRange) {
    const s = hhmmToMinutesSafe(prefs.customTimeRange.startHHMM);
    const e = hhmmToMinutesSafe(prefs.customTimeRange.endHHMM);
    if (e > s) {
      preferred.push({
        key: 'custom_range',
        startMin: s,
        endMin: e,
        label: `${prefs.customTimeRange.startHHMM}–${prefs.customTimeRange.endHHMM}`,
        isPreferred: true,
      });
      seenKeys.add('custom_range');
    }
  }

  // If fixed_time has an existingScheduledTime and no window bounds, pin around existingScheduledTime
  if (
    preferred.length === 0 &&
    candidate.item.isFixedTime &&
    candidate.item.existingScheduledTime &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(candidate.item.existingScheduledTime)
  ) {
    const s = hhmmToMinutesSafe(candidate.item.existingScheduledTime);
    preferred.push({
      key: 'fixed_slot',
      startMin: s,
      endMin: Math.min(1440, s + candidate.estimatedMinutes),
      label: candidate.item.existingScheduledTime,
      isPreferred: true,
    });
  }

  // Default anytime when nothing specified
  if (preferred.length === 0) {
    preferred.push({
      key: 'anytime',
      startMin: Math.max(minAllowedStart, TIME_WINDOW_BOUNDS.anytime.startMin),
      endMin: TIME_WINDOW_BOUNDS.anytime.endMin,
      label: TIME_WINDOW_BOUNDS.anytime.label,
      isPreferred: true,
    });
    seenKeys.add('anytime');
  }

  // Fallback windows: all other valid daytime windows + full daytime sweep
  const fallback: OrderedTimeWindow[] = [];
  if (!candidate.item.isFixedTime) {
    for (const w of FALLBACK_WINDOW_ORDER) {
      if (seenKeys.has(w)) continue;
      const b = TIME_WINDOW_BOUNDS[w];
      fallback.push({
        key: w,
        startMin: Math.max(minAllowedStart, b.startMin),
        endMin: b.endMin,
        label: b.label,
        isPreferred: false,
      });
    }
    fallback.push({
      key: 'daytime_open',
      startMin: minAllowedStart,
      endMin: 23 * 60 + 30,
      label: 'Open Daytime Window (05:00–23:30)',
      isPreferred: false,
    });
  }

  return { preferred, fallback };
}

function findFirstSlotInWindow(params: {
  freeIntervals: Array<[number, number]>;
  window: OrderedTimeWindow;
  durationMinutes: number;
  earliestStartMin: number;
}): { startMin: number; endMin: number } | null {
  const { freeIntervals, window, durationMinutes, earliestStartMin } = params;
  const winIntervals = intersectMinuteTuples(freeIntervals, [
    [Math.max(window.startMin, earliestStartMin), window.endMin],
  ]);

  for (const [ivStart, ivEnd] of winIntervals) {
    if (ivEnd - ivStart >= durationMinutes) {
      return {
        startMin: ivStart,
        endMin: ivStart + durationMinutes,
      };
    }
  }
  return null;
}

function diagnoseWindowBlocker(params: {
  day: DayAvailability;
  window: OrderedTimeWindow;
}): { reasonCode: ConflictReasonCode; blockerTitle?: string } {
  const { day, window } = params;
  for (const occ of day.occupiedIntervals) {
    if (occ.startMin < window.endMin && occ.endMin > window.startMin) {
      if (occ.kind === 'sleep') {
        return { reasonCode: 'sleep_protected_overlap', blockerTitle: occ.title };
      }
      if (occ.kind === 'class') {
        return { reasonCode: 'class_overlap', blockerTitle: occ.title };
      }
      if (occ.kind === 'gcal') {
        return { reasonCode: 'google_calendar_overlap', blockerTitle: occ.title };
      }
      if (occ.kind === 'locked' || occ.kind === 'task') {
        return { reasonCode: 'preferred_window_unavailable', blockerTitle: occ.title };
      }
    }
  }
  return { reasonCode: 'preferred_window_unavailable' };
}

export function optimizeTimeSlots(params: {
  sessionsByDate: Map<string, SessionCandidate[]>;
  daysByDate: Map<string, DayAvailability>;
  orderedDates: string[];
}): TimeSlotOptimizationResult {
  const { sessionsByDate, daysByDate, orderedDates } = params;
  const placedSessions: PlacedSession[] = [];
  const unplacedSessions: UnplacedSessionRecord[] = [];
  const softShifts: SoftShiftRecord[] = [];

  const placedBySessionKey = new Map<string, PlacedSession>();

  for (const dayDate of orderedDates) {
    const day = daysByDate.get(dayDate);
    if (!day) continue;

    const candidates = [...(sessionsByDate.get(dayDate) ?? [])];

    // Topological ordering inside day + fixed-time first + Regular Must first + Priority
    const candMap = new Map(candidates.map((c) => [c.sessionKey, c]));
    const inDeg = new Map<string, number>();
    const children = new Map<string, string[]>();
    for (const c of candidates) inDeg.set(c.sessionKey, 0);
    for (const c of candidates) {
      for (const dep of c.dependsOnSessionKeys) {
        if (candMap.has(dep)) {
          inDeg.set(c.sessionKey, (inDeg.get(c.sessionKey) ?? 0) + 1);
          const list = children.get(dep) ?? [];
          list.push(c.sessionKey);
          children.set(dep, list);
        }
      }
    }

    const sortReady = (a: SessionCandidate, b: SessionCandidate) => {
      if (a.item.isFixedTime !== b.item.isFixedTime) return a.item.isFixedTime ? -1 : 1;
      if (a.isRegularMust !== b.isRegularMust) return a.isRegularMust ? -1 : 1;
      const pCmp = PRIORITY_RANK[a.item.priority] - PRIORITY_RANK[b.item.priority];
      if (pCmp !== 0) return pCmp;
      return a.item.stableOrderIndex - b.item.stableOrderIndex || (a.partIndex ?? 0) - (b.partIndex ?? 0);
    };

    const readyQueue = candidates
      .filter((c) => (inDeg.get(c.sessionKey) ?? 0) === 0)
      .sort(sortReady);
    const orderedCandidates: SessionCandidate[] = [];
    const seen = new Set<string>();

    while (readyQueue.length > 0) {
      const next = readyQueue.shift()!;
      if (seen.has(next.sessionKey)) continue;
      seen.add(next.sessionKey);
      orderedCandidates.push(next);

      for (const childKey of children.get(next.sessionKey) ?? []) {
        const rem = (inDeg.get(childKey) ?? 0) - 1;
        inDeg.set(childKey, rem);
        if (rem <= 0 && !seen.has(childKey)) {
          const child = candMap.get(childKey);
          if (child) {
            readyQueue.push(child);
            readyQueue.sort(sortReady);
          }
        }
      }
    }
    if (orderedCandidates.length < candidates.length) {
      orderedCandidates.push(
        ...candidates.filter((c) => !seen.has(c.sessionKey)).sort(sortReady)
      );
    }

    for (const cand of orderedCandidates) {
      const item = cand.item;

      // Determine earliestStartMin on dayDate from same-day dependencies and required breaks
      let earliestStartMin = allowsLateNightPreDawnSlots(item.effectivePrefs)
        ? 0
        : STANDARD_DAYTIME_START_MIN;

      let blockedByDep: string | undefined;
      for (const depKey of cand.dependsOnSessionKeys) {
        const depPlaced = placedBySessionKey.get(depKey);
        if (!depPlaced) {
          blockedByDep = depKey;
          break;
        }
        if (depPlaced.dayDate > dayDate) {
          blockedByDep = depKey;
          break;
        }
        if (depPlaced.dayDate === dayDate) {
          const minNext = depPlaced.endMin + item.requiredBreakMinutes;
          if (minNext > earliestStartMin) {
            earliestStartMin = minNext;
          }
        }
      }

      if (blockedByDep) {
        unplacedSessions.push({
          session: cand,
          reasonCode: 'DEPENDENCY_BLOCKED',
          reason: `Cannot schedule "${item.title}" on ${dayDate} because prerequisite session was not placed earlier.`,
        });
        continue;
      }

      const { preferred, fallback } = buildOrderedWindows(cand);

      let chosenSlot: { startMin: number; endMin: number; window: OrderedTimeWindow } | null = null;
      for (const win of preferred) {
        const hit = findFirstSlotInWindow({
          freeIntervals: day.freeIntervals,
          window: win,
          durationMinutes: cand.estimatedMinutes,
          earliestStartMin,
        });
        if (hit) {
          chosenSlot = { ...hit, window: win };
          break;
        }
      }

      // Soft preferred-window fallback when preferred windows are unavailable
      if (!chosenSlot && !item.isFixedTime) {
        for (const win of fallback) {
          const hit = findFirstSlotInWindow({
            freeIntervals: day.freeIntervals,
            window: win,
            durationMinutes: cand.estimatedMinutes,
            earliestStartMin,
          });
          if (hit) {
            chosenSlot = { ...hit, window: win };
            const primaryPref = preferred[0];
            const blocker = primaryPref
              ? diagnoseWindowBlocker({ day, window: primaryPref })
              : { reasonCode: 'preferred_window_unavailable' as const };
            const resolvedClass = classifyTimeWindowFromMinutes(hit.startMin);
            softShifts.push({
              sessionKey: cand.sessionKey,
              workKey: item.workKey,
              targetId: item.targetId,
              title: item.title,
              dayDate,
              requestedWindow: primaryPref?.label || 'Preferred window',
              resolvedWindow: `${resolvedClass.label} (${minutesToHHMM(hit.startMin)}–${minutesToHHMM(hit.endMin)})`,
              blockerTitle: blocker.blockerTitle,
              reason: blocker.blockerTitle
                ? `Preferred window blocked by "${blocker.blockerTitle}"; placed in ${resolvedClass.label}.`
                : `Preferred window unavailable on ${dayDate}; shifted to ${resolvedClass.label}.`,
            });
            break;
          }
        }
      }

      if (!chosenSlot) {
        const primaryPref = preferred[0];
        const blocker = primaryPref
          ? diagnoseWindowBlocker({ day, window: primaryPref })
          : { reasonCode: 'insufficient_daily_capacity' as const };
        const reasonCode: ConflictReasonCode = item.isFixedTime
          ? blocker.reasonCode === 'preferred_window_unavailable'
            ? 'fixed_time_unavailable'
            : blocker.reasonCode
          : 'insufficient_daily_capacity';

        unplacedSessions.push({
          session: cand,
          reasonCode,
          blockerTitle: blocker.blockerTitle,
          requestedWindow: primaryPref?.label,
          reason: item.isFixedTime
            ? `Fixed window (${primaryPref?.label || 'requested time'}) is blocked on ${dayDate}${blocker.blockerTitle ? ` by "${blocker.blockerTitle}"` : ''}.`
            : `No contiguous ${cand.estimatedMinutes}m slot open on ${dayDate} after existing commitments.`,
        });
        continue;
      }

      // Reserve slot (plus optional requiredBreakMinutes buffer) in day's freeIntervals
      const reserveEnd = Math.min(
        1440,
        chosenSlot.endMin + (item.requiredBreakMinutes > 0 ? item.requiredBreakMinutes : 0)
      );
      day.freeIntervals = subtractMinuteTuples(day.freeIntervals, [[chosenSlot.startMin, reserveEnd]]);
      day.occupiedIntervals.push({
        startMin: chosenSlot.startMin,
        endMin: chosenSlot.endMin,
        kind: 'task',
        title: item.title,
        workKey: item.workKey,
      });
      day.occupiedIntervals.sort((a, b) => a.startMin - b.startMin);

      const scheduledTime = minutesToHHMM(chosenSlot.startMin);
      const endTime = minutesToHHMM(chosenSlot.endMin);
      const timeBlock = inferTimeBlockFromMinutesShared(chosenSlot.startMin);

      const preferenceMatch = item.isFixedTime
        ? 'fixed_locked'
        : chosenSlot.window.key === 'anytime'
        ? 'flexible_fit'
        : chosenSlot.window.isPreferred
        ? 'exact_preferred'
        : 'fallback_window';

      const appliedConstraints: string[] = [
        item.isRegularMust ? 'Regular Must Recurrence' : `Priority: ${item.priority}`,
        `Preference Source: ${item.provenance}`,
      ];
      if (chosenSlot.window.isPreferred) {
        appliedConstraints.push(`Window: ${chosenSlot.window.label}`);
      } else {
        appliedConstraints.push(`Fallback Window: ${chosenSlot.window.label}`);
      }
      if (cand.partTotal && cand.partTotal > 1) {
        appliedConstraints.push(`Session Part ${cand.partIndex}/${cand.partTotal}`);
      }

      const placed: PlacedSession = {
        sessionKey: cand.sessionKey,
        workKey: item.workKey,
        sourceTaskId: item.sourceTaskId,
        targetId: item.targetId,
        monthKey: item.monthKey,
        dayDate,
        startMin: chosenSlot.startMin,
        endMin: chosenSlot.endMin,
        scheduledTime,
        endTime,
        timeBlock,
        estimatedMinutes: cand.estimatedMinutes,
        plannedUnits: cand.plannedUnits,
        preservedCompletedUnits: item.preservedCompletedUnits,
        alreadyCompletedMinutes: item.alreadyCompletedMinutes,
        unitLabel: item.unitLabel,
        title:
          cand.partTotal && cand.partTotal > 1
            ? `${item.title} (${cand.partIndex}/${cand.partTotal})`
            : item.title,
        category: item.category,
        environmentCategoryId: item.environmentCategoryId,
        subcategoryId: item.subcategoryId,
        subcategory: item.subcategory,
        matchedCategory: item.matchedCategory,
        matchedSubcategory: item.matchedSubcategory,
        priority: item.priority,
        dueDate: item.dueDate,
        isRegularMust: cand.isRegularMust,
        isFixedTime: item.isFixedTime,
        splitGroupId: cand.splitGroupId,
        partIndex: cand.partIndex,
        partTotal: cand.partTotal,
        dependsOnSessionKeys: cand.dependsOnSessionKeys,
        dependsOnWorkKeys: item.dependsOnWorkKeys,
        effectivePrefs: item.effectivePrefs,
        energyRequirement: item.energyRequirement,
        aiRationale: item.aiRationale,
        preferenceMatch,
        scheduleExplanation: {
          preferenceMatch,
          summary:
            preferenceMatch === 'fallback_window'
              ? `Placed in open ${timeBlock} slot (${scheduledTime}–${endTime}) after preferred window conflict.`
              : `Placed in ${timeBlock} slot (${scheduledTime}–${endTime}) respecting capacity and constraints.`,
          appliedConstraints: appliedConstraints.slice(0, 12),
          preferenceSource: item.provenance,
        },
      };

      placedSessions.push(placed);
      placedBySessionKey.set(cand.sessionKey, placed);
    }
  }

  return {
    placedSessions,
    unplacedSessions,
    softShifts,
  };
}
