import type { SchedulingPreferences } from './schedulingPreferences';

/**
 * A "daily habit goal": one session every day from a start date for a fixed number of days
 * ("edit video daily for 120 days"), optionally at the same clock time each day.
 *
 * It is stored with fields that already exist, so no schema or rules change is needed:
 * - target.startDate: first day
 * - schedulingPreferences.deadlineDate: last day (start + goalDays - 1)
 * - schedulingPreferences.workFrequency 'daily' + mustHappenDaily: one session every day
 * - min/maxSessionMinutes + maxSessionsPerDay 1: session length, one per day
 * - timeFlexibility 'fixed_time' + customTimeRange: the daily clock time, when given
 * - target.totalUnits = goalDays with unitLabel 'days': progress counts days done
 */

export const HABIT_MAX_DAYS = 730;
export const HABIT_MIN_SESSION_MINUTES = 15;
export const HABIT_MAX_SESSION_MINUTES = 240;
export const HABIT_DEFAULT_SESSION_MINUTES = 30;
export const HABIT_UNIT_LABEL = 'days';

export interface DailyHabitGoal {
  startDate: string;
  goalDays: number;
  sessionMinutes: number;
  /** HH:MM; absent means any time of day. */
  dailyTime?: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Inclusive day count from start to end (same day = 1). */
export function daysInclusive(startIso: string, endIso: string): number {
  const ms = Date.parse(`${endIso}T00:00:00Z`) - Date.parse(`${startIso}T00:00:00Z`);
  return Math.round(ms / 86_400_000) + 1;
}

export function goalEndDate(startIso: string, goalDays: number): string {
  return addDaysIso(startIso, Math.max(1, Math.round(goalDays)) - 1);
}

/** Daily time window for a session, or null when the time is invalid or the session would cross midnight. */
export function habitTimeRange(
  dailyTime: string,
  sessionMinutes: number
): { startHHMM: string; endHHMM: string } | null {
  if (!HHMM.test(dailyTime)) return null;
  const [h, m] = dailyTime.split(':').map(Number);
  const end = h * 60 + m + Math.round(sessionMinutes);
  if (end > 23 * 60 + 59) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return { startHHMM: dailyTime, endHHMM: `${pad(Math.floor(end / 60))}:${pad(end % 60)}` };
}

export type DailyHabitGoalProblem =
  | 'invalid_start'
  | 'invalid_days'
  | 'invalid_minutes'
  | 'invalid_time'
  | 'crosses_midnight';

export function checkDailyHabitGoal(goal: DailyHabitGoal): DailyHabitGoalProblem | null {
  if (!isIsoDate(goal.startDate)) return 'invalid_start';
  if (!Number.isInteger(goal.goalDays) || goal.goalDays < 1 || goal.goalDays > HABIT_MAX_DAYS) {
    return 'invalid_days';
  }
  if (
    !Number.isInteger(goal.sessionMinutes) ||
    goal.sessionMinutes < HABIT_MIN_SESSION_MINUTES ||
    goal.sessionMinutes > HABIT_MAX_SESSION_MINUTES
  ) {
    return 'invalid_minutes';
  }
  if (goal.dailyTime !== undefined) {
    if (!HHMM.test(goal.dailyTime)) return 'invalid_time';
    if (!habitTimeRange(goal.dailyTime, goal.sessionMinutes)) return 'crosses_midnight';
  }
  return null;
}

/** Reads a saved daily habit goal back from a target, or null when the target is not one. */
export function readDailyHabitGoal(
  prefs: SchedulingPreferences | undefined,
  targetStartDate: string | undefined
): DailyHabitGoal | null {
  if (!prefs || prefs.workFrequency !== 'daily' || !isIsoDate(prefs.deadlineDate)) return null;
  if (!isIsoDate(targetStartDate)) return null;
  const goalDays = daysInclusive(targetStartDate, prefs.deadlineDate);
  if (goalDays < 1 || goalDays > HABIT_MAX_DAYS) return null;
  const range = prefs.timeFlexibility === 'fixed_time' ? prefs.customTimeRange : undefined;
  const rangeMinutes = range
    ? hhmmToMinutes(range.endHHMM) - hhmmToMinutes(range.startHHMM)
    : undefined;
  const sessionMinutes =
    prefs.minSessionMinutes ?? (rangeMinutes && rangeMinutes > 0 ? rangeMinutes : HABIT_DEFAULT_SESSION_MINUTES);
  return {
    startDate: targetStartDate,
    goalDays,
    sessionMinutes,
    ...(range ? { dailyTime: range.startHHMM } : {}),
  };
}

function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** Writes a daily habit goal into scheduling preferences, keeping the target's other preferences. */
export function applyDailyHabitGoal(
  prefs: SchedulingPreferences | undefined,
  goal: DailyHabitGoal
): SchedulingPreferences {
  const next: SchedulingPreferences = {
    ...(prefs ?? {}),
    workFrequency: 'daily',
    mustHappenDaily: true,
    deadlineDate: goalEndDate(goal.startDate, goal.goalDays),
    minSessionMinutes: goal.sessionMinutes,
    maxSessionMinutes: goal.sessionMinutes,
    maxSessionsPerDay: 1,
  };
  // Every day means no excluded weekdays and no day lists from another frequency.
  delete next.excludedDays;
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
