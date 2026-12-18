import { HABIT_MAX_SESSION_MINUTES, HABIT_MIN_SESSION_MINUTES, habitTimeRange, isIsoDate } from './dailyHabitGoal.ts';
import type { SchedulingPreferences } from './schedulingPreferences.ts';

/**
 * A "finish by a target date" goal: the remaining work is spread evenly from today (or the start
 * date) to the target date, and re-spread over the days left each time a schedule is made.
 *
 * Stored with existing fields: schedulingPreferences.workFrequency 'deadline_based' +
 * deadlineDate (the last day), min/maxSessionMinutes (one sitting) and, when a daily time is
 * given, timeFlexibility 'fixed_time' + customTimeRange.
 */

export interface DeadlineGoal {
  targetDate: string;
  sessionMinutes: number;
  /** HH:MM; absent means any time of day. */
  dailyTime?: string;
}

export type DeadlineGoalProblem =
  | 'invalid_date'
  | 'date_passed'
  | 'invalid_minutes'
  | 'invalid_time'
  | 'crosses_midnight';

export function checkDeadlineGoal(goal: DeadlineGoal, firstDay: string): DeadlineGoalProblem | null {
  if (!isIsoDate(goal.targetDate)) return 'invalid_date';
  if (goal.targetDate < firstDay) return 'date_passed';
  if (
    !Number.isInteger(goal.sessionMinutes) ||
    goal.sessionMinutes < HABIT_MIN_SESSION_MINUTES ||
    goal.sessionMinutes > HABIT_MAX_SESSION_MINUTES
  ) {
    return 'invalid_minutes';
  }
  if (goal.dailyTime !== undefined) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(goal.dailyTime)) return 'invalid_time';
    if (!habitTimeRange(goal.dailyTime, goal.sessionMinutes)) return 'crosses_midnight';
  }
  return null;
}

/** Writes a target-date goal into scheduling preferences, keeping the target's other preferences. */
export function applyDeadlineGoal(
  prefs: SchedulingPreferences | undefined,
  goal: DeadlineGoal
): SchedulingPreferences {
  const next: SchedulingPreferences = {
    ...(prefs ?? {}),
    workFrequency: 'deadline_based',
    completionUrgency: 'must_finish_before_deadline',
    deadlineDate: goal.targetDate,
    minSessionMinutes: goal.sessionMinutes,
    maxSessionMinutes: goal.sessionMinutes,
  };
  // Left over from a daily goal or from day lists of another frequency.
  delete next.mustHappenDaily;
  delete next.maxSessionsPerDay;
  delete next.selectedDays;
  delete next.specificDates;

  const range = goal.dailyTime ? habitTimeRange(goal.dailyTime, goal.sessionMinutes) : null;
  if (range) {
    next.timeFlexibility = 'fixed_time';
    next.preferredTimeWindows = ['custom_range'];
    next.customTimeRange = range;
  } else {
    if (next.timeFlexibility === 'fixed_time') delete next.timeFlexibility;
    delete next.customTimeRange;
    if (next.preferredTimeWindows) {
      const windows = next.preferredTimeWindows.filter((w) => w !== 'custom_range');
      if (windows.length) next.preferredTimeWindows = windows;
      else delete next.preferredTimeWindows;
    }
  }
  return next;
}

export function isHourUnit(unitLabel: string | undefined): boolean {
  return /^(h|hr|hrs|hour|hours|ঘণ্টা|ঘন্টা)$/u.test(String(unitLabel || '').trim().toLowerCase());
}

export interface PacedSession {
  /** Position in the list of available days, 0 = the first one. */
  dayIndex: number;
  units: number;
  minutes: number;
}

/**
 * Spreads the remaining units evenly over the available days, at most one session a day.
 * - Fewer units than days (40 videos in 100 days): one unit per session, with gaps between them.
 * - More units than days (600 pages in 60 days): every day, several units per session.
 * - Time-based work (hours, or `minutesPerUnit` given): sessions grow when the days run short.
 */
export function planDeadlinePace(params: {
  remainingUnits: number;
  availableDays: number;
  sessionMinutes: number;
  /** Only when the time is known from the amount; otherwise each session lasts `sessionMinutes`. */
  minutesPerUnit?: number;
}): PacedSession[] {
  const units = Number(params.remainingUnits) || 0;
  const days = Math.floor(params.availableDays);
  if (units <= 0 || days <= 0) return [];

  const size = Math.max(5, Math.round(params.sessionMinutes));
  const totalMinutes = params.minutesPerUnit ? units * params.minutesPerUnit : undefined;
  const wanted = totalMinutes !== undefined ? Math.ceil(totalMinutes / size) : Math.ceil(units);
  const count = Math.max(1, Math.min(days, wanted));
  const minutes =
    totalMinutes !== undefined
      ? Math.min(720, Math.max(15, Math.ceil(totalMinutes / count / 5) * 5))
      : size;

  const whole = Number.isInteger(units) && units >= count;
  const upTo = (i: number) => (whole ? Math.round((units * i) / count) : Number(((units * i) / count).toFixed(2)));
  return Array.from({ length: count }, (_, i) => ({
    dayIndex: Math.floor((i * days) / count),
    units: Number((upTo(i + 1) - upTo(i)).toFixed(2)),
    minutes,
  }));
}
