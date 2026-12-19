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
import { SHORTEST_SESSION_MINUTES, unitsAfterShortening } from './sessionLengths.ts';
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

/** 'full_day' plans may use every awake hour, also the ones outside the usual daytime. */
const AWAKE_HOURS: OrderedTimeWindow = {
  key: 'awake_hours',
  startMin: 0,
  endMin: 1440,
  label: 'Awake hours',
  isPreferred: false,
};

/** The time that a task of its own already has, when it is still planned as one session. */
function ownTimeOf({ item, estimatedMinutes, partTotal }: SessionCandidate): OrderedTimeWindow | null {
  const time = item.existingScheduledTime ?? '';
  if (!item.ownDay || (partTotal ?? 1) > 1 || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const startMin = Math.min(hhmmToMinutesSafe(time), 1440 - estimatedMinutes);
  return {
    key: 'own_time',
    startMin,
    endMin: startMin + estimatedMinutes,
    label: time,
    isPreferred: true,
  };
}

/** Only a one-time appointment is bound to its time; daily and target-date work can leave it. */
function isBoundToTime({ item, isRegularMust }: SessionCandidate): boolean {
  return item.isFixedTime && !isRegularMust && !item.isPacedSession;
}

/** Appointments choose their time first, then usual times, then the times that tasks already have. */
function placementRank(candidate: SessionCandidate): number {
  if (candidate.item.isFixedTime) return isBoundToTime(candidate) ? 0 : 1;
  if (ownTimeOf(candidate)) return 2;
  return candidate.isRegularMust ? 3 : 4;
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

  // A task keeps its time as long as the time suits its preferences
  const ownTime = ownTimeOf(candidate);
  if (
    ownTime &&
    (preferred.length === 0 ||
      preferred.some((w) => ownTime.startMin >= w.startMin && ownTime.endMin <= w.endMin))
  ) {
    preferred.unshift(ownTime);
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

interface FreeSlot {
  startMin: number;
  endMin: number;
}

/** The free slot closest to a wanted start time; of two equally close ones the later. */
function findNearestSlot(
  freeIntervals: Array<[number, number]>,
  wantedStartMin: number,
  durationMinutes: number
): FreeSlot | null {
  let best: FreeSlot | null = null;
  for (const [ivStart, ivEnd] of freeIntervals) {
    if (ivEnd - ivStart < durationMinutes) continue;
    const startMin = Math.min(Math.max(wantedStartMin, ivStart), ivEnd - durationMinutes);
    if (!best || Math.abs(startMin - wantedStartMin) <= Math.abs(best.startMin - wantedStartMin)) {
      best = { startMin, endMin: startMin + durationMinutes };
    }
  }
  return best;
}

/** The longest free stretch, cut to the session's length; null when only short slivers are free. */
function findLongestSlot(
  freeIntervals: Array<[number, number]>,
  durationMinutes: number
): FreeSlot | null {
  let best: [number, number] | null = null;
  for (const iv of freeIntervals) {
    if (!best || iv[1] - iv[0] > best[1] - best[0]) best = iv;
  }
  if (!best || best[1] - best[0] < Math.min(SHORTEST_SESSION_MINUTES, durationMinutes)) return null;
  return { startMin: best[0], endMin: Math.min(best[1], best[0] + durationMinutes) };
}

function shorteningNote(fromMinutes: number, toMinutes: number): string {
  return ` Shortened from ${fromMinutes} to ${toMinutes} minutes so that every daily task fits into the day.`;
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

    // Topological ordering inside day + given times first + Regular Must first + Priority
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
      const rankCmp = placementRank(a) - placementRank(b);
      if (rankCmp !== 0) return rankCmp;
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

    const isFullDay = day.computation.availabilityMode === 'full_day';

    /**
     * Last way to give a daily session its time: the longest flexible daily session of the day ends
     * earlier, and the new one takes the freed end.
     */
    const takeFromLongestSession = (minutes: number, notBeforeMin: number): FreeSlot | null => {
      const halfOf = (p: PlacedSession) => Math.floor(p.estimatedMinutes / 10) * 5;
      const donor = placedSessions
        .filter((p) => p.dayDate === dayDate && p.isRegularMust && !p.isFixedTime)
        .filter((p) => halfOf(p) >= SHORTEST_SESSION_MINUTES)
        .filter((p) => p.endMin - Math.min(minutes, halfOf(p)) >= notBeforeMin)
        .sort(
          (a, b) =>
            b.estimatedMinutes - a.estimatedMinutes ||
            PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority]
        )[0];
      if (!donor) return null;
      const given = Math.min(minutes, halfOf(donor));
      const slot = { startMin: donor.endMin - given, endMin: donor.endMin };

      const before = donor.estimatedMinutes;
      const occupied = day.occupiedIntervals.find(
        (o) => o.kind === 'task' && o.workKey === donor.workKey && o.startMin === donor.startMin
      );
      if (occupied) occupied.endMin = slot.startMin;
      donor.endMin = slot.startMin;
      donor.endTime = minutesToHHMM(slot.startMin);
      donor.estimatedMinutes = before - given;
      donor.plannedUnits = unitsAfterShortening(
        donor.plannedUnits,
        donor.unitLabel,
        donor.estimatedMinutes / before
      );
      donor.shortenedFromMinutes ??= before;
      donor.scheduleExplanation = {
        ...donor.scheduleExplanation,
        summary: `Placed in ${donor.timeBlock} slot (${donor.scheduledTime}–${donor.endTime}).${shorteningNote(donor.shortenedFromMinutes, donor.estimatedMinutes)}`,
      };
      return slot;
    };

    for (const [candIndex, cand] of orderedCandidates.entries()) {
      const item = cand.item;

      // Determine earliestStartMin on dayDate from same-day dependencies and required breaks
      let earliestStartMin = allowsLateNightPreDawnSlots(item.effectivePrefs)
        ? 0
        : STANDARD_DAYTIME_START_MIN;
      let afterPrerequisitesMin = 0;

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
          afterPrerequisitesMin = Math.max(afterPrerequisitesMin, minNext);
          earliestStartMin = Math.max(earliestStartMin, minNext);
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
      // Work happens on its day even when its usual time is taken or over: then as close to that
      // time as possible. Only a one-time appointment is bound to its time.
      const wantedTime = isBoundToTime(cand)
        ? null
        : item.isFixedTime
          ? preferred[0]
          : ownTimeOf(cand);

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
      if (!chosenSlot && !item.isFixedTime && !wantedTime) {
        for (const win of fallback) {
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
      }

      if (!chosenSlot) {
        const openTime = intersectMinuteTuples(day.freeIntervals, [
          isFullDay ? [afterPrerequisitesMin, 1440] : [earliestStartMin, 23 * 60 + 30],
        ]);
        const minutes = cand.estimatedMinutes;
        let hit: FreeSlot | null = null;
        if (wantedTime) {
          const timesOfOthers = orderedCandidates
            .slice(candIndex + 1)
            .map((c) => buildOrderedWindows(c).preferred[0])
            .filter((w) => ['custom_range', 'fixed_slot', 'own_time'].includes(w.key))
            .map((w): [number, number] => [w.startMin, w.endMin]);
          hit =
            findNearestSlot(subtractMinuteTuples(openTime, timesOfOthers), wantedTime.startMin, minutes) ??
            findNearestSlot(openTime, wantedTime.startMin, minutes);
        } else if (isFullDay && !item.isFixedTime) {
          hit = findNearestSlot(openTime, 0, minutes);
        }
        if (!hit && cand.isRegularMust) {
          hit =
            findLongestSlot(openTime, minutes) ??
            takeFromLongestSession(minutes, isFullDay ? afterPrerequisitesMin : earliestStartMin);
        }
        if (hit) chosenSlot = { ...hit, window: AWAKE_HOURS };
      }

      if (chosenSlot && !chosenSlot.window.isPreferred) {
        const primaryPref = preferred[0];
        const blocker = primaryPref
          ? diagnoseWindowBlocker({ day, window: primaryPref })
          : { reasonCode: 'preferred_window_unavailable' as const };
        const resolvedClass = classifyTimeWindowFromMinutes(chosenSlot.startMin);
        // That the old time of a task is over needs no warning; that something else took it does.
        const isWorthAWarning = primaryPref?.key !== 'own_time' || Boolean(blocker.blockerTitle);
        if (isWorthAWarning) softShifts.push({
          sessionKey: cand.sessionKey,
          workKey: item.workKey,
          targetId: item.targetId,
          title: item.title,
          dayDate,
          requestedWindow: primaryPref?.label || 'Preferred window',
          resolvedWindow: `${resolvedClass.label} (${minutesToHHMM(chosenSlot.startMin)}–${minutesToHHMM(chosenSlot.endMin)})`,
          blockerTitle: blocker.blockerTitle,
          reason: blocker.blockerTitle
            ? `Preferred window blocked by "${blocker.blockerTitle}"; placed in ${resolvedClass.label}.`
            : `Preferred window unavailable on ${dayDate}; shifted to ${resolvedClass.label}.`,
        });
      }

      if (!chosenSlot) {
        const primaryPref = preferred[0];
        const blocker = primaryPref
          ? diagnoseWindowBlocker({ day, window: primaryPref })
          : { reasonCode: 'insufficient_daily_capacity' as const };
        const isBound = isBoundToTime(cand);
        const reasonCode: ConflictReasonCode = isBound
          ? blocker.reasonCode === 'preferred_window_unavailable'
            ? 'fixed_time_unavailable'
            : blocker.reasonCode
          : 'insufficient_daily_capacity';

        unplacedSessions.push({
          session: cand,
          reasonCode,
          blockerTitle: blocker.blockerTitle,
          requestedWindow: primaryPref?.label,
          reason: isBound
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
      const estimatedMinutes = chosenSlot.endMin - chosenSlot.startMin;
      const wantedMinutes = cand.shortenedFromMinutes ?? cand.estimatedMinutes;
      const atFixedTime = item.isFixedTime && chosenSlot.window.isPreferred;

      const preferenceMatch = atFixedTime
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
        estimatedMinutes,
        ...(estimatedMinutes < wantedMinutes ? { shortenedFromMinutes: wantedMinutes } : {}),
        plannedUnits: unitsAfterShortening(
          cand.plannedUnits,
          item.unitLabel,
          estimatedMinutes / cand.estimatedMinutes
        ),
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
        isFixedTime: atFixedTime,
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
            (preferenceMatch === 'fallback_window'
              ? `Placed in open ${timeBlock} slot (${scheduledTime}–${endTime}) after preferred window conflict.`
              : `Placed in ${timeBlock} slot (${scheduledTime}–${endTime}) respecting capacity and constraints.`) +
            (estimatedMinutes < wantedMinutes ? shorteningNote(wantedMinutes, estimatedMinutes) : ''),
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
