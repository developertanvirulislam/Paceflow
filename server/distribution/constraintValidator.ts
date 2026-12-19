import { evaluateDateEligibilityForScheduling } from '../../shared/recurrenceEngine.ts';
import {
  allowsLateNightPreDawnSlots,
  type ConflictReasonCode,
  hhmmToMinutesSafe,
  STANDARD_DAYTIME_START_MIN,
  TIME_WINDOW_BOUNDS,
} from '../../shared/schedulingPreferences.ts';
import type {
  ConstraintValidationResult,
  DayAvailability,
  NormalizedWorkItem,
  PlacedSession,
  ValidationRejection,
} from './types.ts';

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && aEnd > bStart;
}

function sessionFitsRequestedFixedWindow(
  session: PlacedSession,
  item?: NormalizedWorkItem
): boolean {
  const prefs = session.effectivePrefs;
  if (prefs.customTimeRange) {
    const reqStart = hhmmToMinutesSafe(prefs.customTimeRange.startHHMM);
    const reqEnd = hhmmToMinutesSafe(prefs.customTimeRange.endHHMM);
    return session.startMin >= reqStart && session.endMin <= reqEnd;
  }

  if (prefs.preferredTimeWindows && prefs.preferredTimeWindows.length > 0) {
    return prefs.preferredTimeWindows.some((w) => {
      if (w === 'anytime') return true;
      const bounds = TIME_WINDOW_BOUNDS[w];
      if (!bounds) return false;
      return session.startMin >= bounds.startMin && session.endMin <= bounds.endMin;
    });
  }

  if (item?.existingScheduledTime && HHMM_RE.test(item.existingScheduledTime)) {
    const expectedStart = hhmmToMinutesSafe(item.existingScheduledTime);
    return session.startMin === expectedStart;
  }

  return true;
}

export function validateSchedule(params: {
  placedSessions: PlacedSession[];
  daysByDate: Map<string, DayAvailability>;
  completedSourceIds: Set<string>;
  todayDate: string;
  horizonDates: string[];
  itemsByWorkKey?: Map<string, NormalizedWorkItem>;
}): ConstraintValidationResult {
  const {
    placedSessions,
    daysByDate,
    completedSourceIds,
    todayDate,
    horizonDates,
    itemsByWorkKey,
  } = params;

  const horizonSet = new Set(horizonDates);
  const sorted = [...placedSessions].sort(
    (a, b) =>
      a.dayDate.localeCompare(b.dayDate) ||
      a.startMin - b.startMin ||
      a.sessionKey.localeCompare(b.sessionKey)
  );

  const acceptedSessions: PlacedSession[] = [];
  const rejectedSessions: ValidationRejection[] = [];
  const violations: string[] = [];

  const acceptedMinutesByDate = new Map<string, number>();
  const acceptedIntervalsByDate = new Map<
    string,
    Array<{ startMin: number; endMin: number; title: string; sessionKey: string }>
  >();
  const acceptedBySessionKey = new Map<string, PlacedSession>();
  const acceptedSessionsByWorkKey = new Map<string, PlacedSession[]>();
  const rejectedSessionKeys = new Set<string>();
  const rejectedWorkKeys = new Set<string>();

  const reject = (
    session: PlacedSession,
    reasonCode: ConflictReasonCode,
    reason: string,
    extra?: { blockerTitle?: string; blockedByStepTitle?: string }
  ) => {
    rejectedSessionKeys.add(session.sessionKey);
    rejectedWorkKeys.add(session.workKey);
    rejectedSessions.push({
      sessionKey: session.sessionKey,
      workKey: session.workKey,
      targetId: session.targetId,
      title: session.title,
      dayDate: session.dayDate,
      scheduledTime: session.scheduledTime,
      reasonCode,
      reason,
      blockerTitle: extra?.blockerTitle,
      blockedByStepTitle: extra?.blockedByStepTitle,
    });
    violations.push(`${session.dayDate} ${session.scheduledTime} [${session.title}]: ${reason}`);
  };

  for (const session of sorted) {
    const item = itemsByWorkKey?.get(session.workKey);

    // 1. Completed / cancelled preservation guard
    if (session.sourceTaskId && completedSourceIds.has(session.sourceTaskId)) {
      reject(
        session,
        'impossible_constraint',
        `Completed or cancelled source task (${session.sourceTaskId}) must never be rescheduled.`
      );
      continue;
    }

    // 2. Duration & time bounds validation
    if (
      !Number.isFinite(session.estimatedMinutes) ||
      session.estimatedMinutes < 5 ||
      session.estimatedMinutes > 720 ||
      !HHMM_RE.test(session.scheduledTime) ||
      !HHMM_RE.test(session.endTime) ||
      session.startMin < 0 ||
      session.endMin > 1440 ||
      session.endMin <= session.startMin ||
      session.endMin - session.startMin !== session.estimatedMinutes
    ) {
      reject(
        session,
        'INVALID_DURATION',
        `Invalid session time bounds (${session.scheduledTime}–${session.endTime}, ${session.estimatedMinutes}m).`
      );
      continue;
    }

    // 3. Pre-dawn protection guard (00:00-04:59 forbidden unless explicitly configured, or when
    // the sleep schedule says that the user is awake then)
    const dayComputation = daysByDate.get(session.dayDate)?.computation;
    const isKnownAwakeTime =
      dayComputation?.availabilityMode === 'full_day' &&
      dayComputation.freeWindowIntervals.some(
        ([s, e]) => session.startMin >= s && session.endMin <= e
      );
    if (
      session.startMin < STANDARD_DAYTIME_START_MIN &&
      !allowsLateNightPreDawnSlots(session.effectivePrefs) &&
      !isKnownAwakeTime
    ) {
      reject(
        session,
        'sleep_protected_overlap',
        `Slot ${session.scheduledTime} falls in pre-dawn hours (00:00–04:59) without an explicit pre-dawn preference.`
      );
      continue;
    }

    // 4. Horizon & date eligibility check (recurrence, excluded days, archived category, deadline)
    if (!horizonSet.has(session.dayDate)) {
      reject(
        session,
        'NO_ELIGIBLE_RECURRENCE_DATE',
        `Date ${session.dayDate} is outside the requested planning horizon.`
      );
      continue;
    }

    const day = daysByDate.get(session.dayDate);
    if (!day) {
      reject(
        session,
        'INSUFFICIENT_AVAILABILITY_DATA',
        `No capacity model available for ${session.dayDate}.`
      );
      continue;
    }

    if (item?.startDate && session.dayDate < item.startDate) {
      reject(
        session,
        'RECURRENCE_DATE_MISMATCH',
        `Date ${session.dayDate} precedes configured start date (${item.startDate}).`
      );
      continue;
    }

    const elig = evaluateDateEligibilityForScheduling({
      dayDate: session.dayDate,
      effectivePrefs: session.effectivePrefs,
      subcategory: session.matchedSubcategory,
      environmentArchived: item?.environmentArchived,
      effectiveDueDate: session.dueDate,
      todayDate,
    });
    if (!elig.eligible) {
      reject(
        session,
        elig.reasonCode ?? 'NO_ELIGIBLE_RECURRENCE_DATE',
        elig.reason || `Date ${session.dayDate} violates scheduling eligibility.`
      );
      continue;
    }

    if (item?.taskRecurrence?.endDate && session.dayDate > item.taskRecurrence.endDate) {
      reject(
        session,
        'DEADLINE_WINDOW_EXHAUSTED',
        `Date ${session.dayDate} is past task recurrence end date (${item.taskRecurrence.endDate}).`
      );
      continue;
    }

    // 5. Fixed-time strict adherence
    if (session.isFixedTime && !sessionFitsRequestedFixedWindow(session, item)) {
      reject(
        session,
        'fixed_time_unavailable',
        `Fixed-time task "${session.title}" was placed outside its required time window.`
      );
      continue;
    }

    // 6. Hard block overlap checks (sleep, classes, Google Calendar, custom blocks, locked tasks)
    const comp = day.computation;
    let overlapError: { reasonCode: ConflictReasonCode; reason: string; blockerTitle: string } | null =
      null;

    for (const [s, e] of comp.sleepIntervals) {
      if (intervalsOverlap(session.startMin, session.endMin, s, e)) {
        overlapError = {
          reasonCode: 'sleep_protected_overlap',
          reason: `Overlaps protected sleep/recovery window.`,
          blockerTitle: 'Sleep / Recovery',
        };
        break;
      }
    }
    if (!overlapError) {
      for (const [s, e] of comp.classIntervals) {
        if (intervalsOverlap(session.startMin, session.endMin, s, e)) {
          overlapError = {
            reasonCode: 'class_overlap',
            reason: `Overlaps class routine or travel buffer.`,
            blockerTitle: 'Class & Buffer',
          };
          break;
        }
      }
    }
    if (!overlapError) {
      for (const [s, e] of comp.gcalIntervals) {
        if (intervalsOverlap(session.startMin, session.endMin, s, e)) {
          overlapError = {
            reasonCode: 'google_calendar_overlap',
            reason: `Overlaps Google Calendar busy commitment.`,
            blockerTitle: 'Google Calendar Event',
          };
          break;
        }
      }
    }
    if (!overlapError) {
      for (const [s, e] of comp.blockedIntervals) {
        if (intervalsOverlap(session.startMin, session.endMin, s, e)) {
          overlapError = {
            reasonCode: 'FIXED_COMMITMENT_CONFLICT',
            reason: `Overlaps user-blocked time window.`,
            blockerTitle: 'Blocked Window',
          };
          break;
        }
      }
    }
    if (!overlapError) {
      for (const [s, e] of comp.lockedIntervals) {
        if (intervalsOverlap(session.startMin, session.endMin, s, e)) {
          overlapError = {
            reasonCode: 'FIXED_COMMITMENT_CONFLICT',
            reason: `Overlaps locked or in-progress task.`,
            blockerTitle: 'Locked Task',
          };
          break;
        }
      }
    }
    if (!overlapError) {
      for (const existing of acceptedIntervalsByDate.get(session.dayDate) ?? []) {
        if (intervalsOverlap(session.startMin, session.endMin, existing.startMin, existing.endMin)) {
          overlapError = {
            reasonCode: 'FIXED_COMMITMENT_CONFLICT',
            reason: `Overlaps another scheduled session ("${existing.title}").`,
            blockerTitle: existing.title,
          };
          break;
        }
      }
    }

    if (overlapError) {
      reject(session, overlapError.reasonCode, overlapError.reason, {
        blockerTitle: overlapError.blockerTitle,
      });
      continue;
    }

    // 7. Usable daily capacity ceiling
    const usedSoFar = acceptedMinutesByDate.get(session.dayDate) ?? 0;
    if (usedSoFar + session.estimatedMinutes > day.usableCapacityMinutes) {
      reject(
        session,
        session.isRegularMust ? 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT' : 'DAILY_CAPACITY_EXCEEDED',
        `Adding ${session.estimatedMinutes}m would reach ${usedSoFar + session.estimatedMinutes}m and exceed ${session.dayDate} usable capacity (${day.usableCapacityMinutes}m).`
      );
      continue;
    }

    // 8. Prerequisite session & workKey chronological order check
    let dependencyFailure: { reason: string; blockerTitle?: string } | null = null;
    for (const depSessionKey of session.dependsOnSessionKeys) {
      if (rejectedSessionKeys.has(depSessionKey)) {
        dependencyFailure = {
          reason: `Prerequisite session (${depSessionKey}) failed validation.`,
        };
        break;
      }
      const depPlaced = acceptedBySessionKey.get(depSessionKey);
      if (!depPlaced) {
        dependencyFailure = {
          reason: `Prerequisite session (${depSessionKey}) is not scheduled before ${session.dayDate} ${session.scheduledTime}.`,
        };
        break;
      }
      if (
        depPlaced.dayDate > session.dayDate ||
        (depPlaced.dayDate === session.dayDate && depPlaced.endMin > session.startMin)
      ) {
        dependencyFailure = {
          reason: `Scheduled before prerequisite "${depPlaced.title}" finishes (${depPlaced.dayDate} ${depPlaced.endTime}).`,
          blockerTitle: depPlaced.title,
        };
        break;
      }
    }

    if (!dependencyFailure && session.dependsOnWorkKeys.length > 0) {
      for (const depWorkKey of session.dependsOnWorkKeys) {
        if (rejectedWorkKeys.has(depWorkKey)) {
          const depItem = itemsByWorkKey?.get(depWorkKey);
          dependencyFailure = {
            reason: `Prerequisite "${depItem?.title || depWorkKey}" failed schedule validation.`,
            blockerTitle: depItem?.title,
          };
          break;
        }
        const depAccepted = acceptedSessionsByWorkKey.get(depWorkKey) ?? [];
        if (depAccepted.length === 0) {
          const depItem = itemsByWorkKey?.get(depWorkKey);
          dependencyFailure = {
            reason: `Prerequisite "${depItem?.title || depWorkKey}" was not scheduled earlier.`,
            blockerTitle: depItem?.title,
          };
          break;
        }
      }
    }

    if (dependencyFailure) {
      reject(session, 'DEPENDENCY_BLOCKED', dependencyFailure.reason, {
        blockedByStepTitle: dependencyFailure.blockerTitle,
      });
      continue;
    }

    // Passed every independent constraint
    acceptedSessions.push(session);
    acceptedBySessionKey.set(session.sessionKey, session);
    acceptedMinutesByDate.set(session.dayDate, usedSoFar + session.estimatedMinutes);

    const dayIntervals = acceptedIntervalsByDate.get(session.dayDate) ?? [];
    dayIntervals.push({
      startMin: session.startMin,
      endMin: session.endMin,
      title: session.title,
      sessionKey: session.sessionKey,
    });
    acceptedIntervalsByDate.set(session.dayDate, dayIntervals);

    const wkList = acceptedSessionsByWorkKey.get(session.workKey) ?? [];
    wkList.push(session);
    acceptedSessionsByWorkKey.set(session.workKey, wkList);
  }

  return {
    valid: rejectedSessions.length === 0 && violations.length === 0,
    acceptedSessions,
    rejectedSessions,
    violations,
  };
}
