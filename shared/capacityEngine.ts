import {
  type BlockedTimeWindow,
  type ClassRoutine,
  type ClassScheduleException,
  computeEffectiveClassSessions,
  DEFAULT_USER_TIMEZONE,
  type EffectiveClassSession,
  getDayOfWeekFromDateStr,
  hhmmToMinutes,
  isValidHHMM,
  type WeekdayNumber,
} from './classRoutine.ts';
import {
  type DaySleepSummary,
  expandSleepWindowsForDates,
  type SleepOverride,
  type SleepScheduleDay,
} from './sleepSchedule.ts';

export type AvailabilityMode = 'focus_budget' | 'raw_window';

/**
 * How the minutes of a day are counted. 'full_day' counts all awake time outside classes, calendar
 * events and locked tasks. The app chooses it when it plans; it is never saved in a profile.
 */
export type CapacityMode = AvailabilityMode | 'full_day';

export type AvailabilitySource =
  | 'daily_override'
  | 'recurring_weekday'
  | 'weekend_rule'
  | 'weekday_rule'
  | 'missing_fallback';

export type DayCapacityStatus =
  | 'ok'
  | 'rest_day'
  | 'no_availability_configured'
  | 'unavailable_override'
  | 'fully_blocked_by_commitments'
  | 'sleep_constrained'
  | 'locked_out';

export interface RecurringWeekdayAvailability {
  enabled: boolean;
  minutes: number;
  startTime?: string; // Optional working window start HH:MM
  endTime?: string; // Optional working window end HH:MM
}

export interface CapacityBusyBlockInput {
  dayDate: string;
  startTime: string;
  endTime: string;
  title?: string;
  durationMinutes?: number;
}

export interface CapacityLockedTaskInput {
  dayDate: string;
  estimatedMinutes?: number;
  scheduledTime?: string;
  timeBlock?: string;
  isDone?: boolean;
  status?: string;
  locked?: boolean;
}

export interface DailyCapacityRequest {
  dates: string[];
  timeZone?: string;
  availabilityMode?: CapacityMode;
  availableMinutes?: number | null;
  weekendMinutes?: number | null;
  weekendDays?: WeekdayNumber[];
  dailyAvailabilityOverrides?: Record<string, number>;
  recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
  recoveryBufferMinutes?: number;
  classSessions?: EffectiveClassSession[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  externalBusyBlocks?: CapacityBusyBlockInput[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  lockedTasks?: CapacityLockedTaskInput[];
  /** Minutes of this date that have already passed; nothing can be planned in them. */
  elapsedToday?: { dayDate: string; minutes: number };
}

export interface DayCapacityComputation {
  dayDate: string;
  dayOfWeek: WeekdayNumber;
  isWeekend: boolean;
  availabilityMode: CapacityMode;
  availabilitySource: AvailabilitySource;
  configuredBudgetMinutes: number;
  rawAvailabilityMinutes: number;
  sleepMinutes: number;
  windDownMinutes: number;
  wakePrepMinutes: number;
  totalProtectedSleepMinutes: number;
  totalAwakeWindowMinutes: number;
  classMinutes: number;
  fixedCalendarMinutes: number;
  blockedMinutes: number;
  totalNonTaskBlockedMinutes: number;
  freeAwakeMinutes: number;
  recoveryBufferMinutes: number;
  lockedTaskMinutes: number;
  availableCapacityMinutes: number;
  capacityStatus: DayCapacityStatus;
  zeroCapacityReason?: string;
  isRestDay: boolean;
  warnings: string[];
  classIntervals: Array<[number, number]>;
  gcalIntervals: Array<[number, number]>;
  blockedIntervals: Array<[number, number]>;
  externalBusyIntervals: Array<[number, number]>;
  sleepIntervals: Array<[number, number]>;
  lockedIntervals: Array<[number, number]>;
  freeWindowIntervals: Array<[number, number]>;
  sleepSummary?: DaySleepSummary;
}

export const DEFAULT_WEEKEND_DAYS: WeekdayNumber[] = [5, 6]; // Friday & Saturday (Asia/Dhaka default)
const DEFAULT_WAKE_START_MIN = 7 * 60;
const DEFAULT_WAKE_END_MIN = 23 * 60;
/** Hours before this are used only when the sleep schedule says the user is awake then. */
const DAYTIME_START_MIN = 5 * 60;
const LAST_USABLE_MIN = 23 * 60 + 55;
const BLOCK_DEFAULT_START_MIN: Record<string, number> = {
  morning: 8 * 60 + 30,
  afternoon: 14 * 60 + 30,
  evening: 20 * 60,
  anytime: 11 * 60 + 30,
};

export function isWeekendIsoDateUTC(
  dayDate: string,
  weekendDays: WeekdayNumber[] = DEFAULT_WEEKEND_DAYS
): boolean {
  const dow = getDayOfWeekFromDateStr(dayDate);
  return weekendDays.includes(dow);
}

export function isValidIsoDateStr(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (!y || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function buildCustomDateRange(
  startDate: string,
  endDate: string,
  maxDays = 60
): { dates: string[]; error?: string } {
  const start = String(startDate || '').trim();
  const end = String(endDate || '').trim();
  if (!isValidIsoDateStr(start) || !isValidIsoDateStr(end)) {
    return { dates: [], error: 'Start and end dates must be valid YYYY-MM-DD dates.' };
  }
  if (start > end) {
    return { dates: [], error: 'End date must be on or after start date.' };
  }

  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  const startMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  const dayCount = Math.round((endMs - startMs) / 86400000) + 1;
  if (dayCount > maxDays) {
    return {
      dates: [],
      error: `Custom date range cannot exceed ${maxDays} days (selected ${dayCount} days).`,
    };
  }

  const dates: string[] = [];
  for (let i = 0; i < dayCount; i++) {
    const dt = new Date(startMs + i * 86400000);
    dates.push(
      `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
        dt.getUTCDate()
      ).padStart(2, '0')}`
    );
  }
  return { dates };
}

export function mergeMinuteTuples(intervals: Array<[number, number]>): Array<[number, number]> {
  if (intervals.length === 0) return [];
  const clean = intervals
    .map(([s, e]): [number, number] => [Math.max(0, Math.min(1440, s)), Math.max(0, Math.min(1440, e))])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  if (clean.length === 0) return [];

  const merged: Array<[number, number]> = [[clean[0][0], clean[0][1]]];
  for (let i = 1; i < clean.length; i++) {
    const [start, end] = clean[i];
    const last = merged[merged.length - 1];
    if (start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

export function sumMinuteTuples(intervals: Array<[number, number]>): number {
  return intervals.reduce((sum, [s, e]) => sum + Math.max(0, e - s), 0);
}

export function subtractMinuteTuples(
  baseIntervals: Array<[number, number]>,
  blockedIntervals: Array<[number, number]>
): Array<[number, number]> {
  const base = mergeMinuteTuples(baseIntervals);
  const blocked = mergeMinuteTuples(blockedIntervals);
  if (base.length === 0) return [];
  if (blocked.length === 0) return base;

  const result: Array<[number, number]> = [];
  for (const [bStart, bEnd] of base) {
    let cursor = bStart;
    for (const [xStart, xEnd] of blocked) {
      if (xEnd <= cursor) continue;
      if (xStart >= bEnd) break;
      if (xStart > cursor) {
        result.push([cursor, Math.min(bEnd, xStart)]);
      }
      cursor = Math.max(cursor, Math.min(bEnd, xEnd));
      if (cursor >= bEnd) break;
    }
    if (cursor < bEnd) {
      result.push([cursor, bEnd]);
    }
  }
  return result;
}

export function intersectMinuteTuples(
  a: Array<[number, number]>,
  b: Array<[number, number]>
): Array<[number, number]> {
  const ma = mergeMinuteTuples(a);
  const mb = mergeMinuteTuples(b);
  const out: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < ma.length && j < mb.length) {
    const start = Math.max(ma[i][0], mb[j][0]);
    const end = Math.min(ma[i][1], mb[j][1]);
    if (end > start) out.push([start, end]);
    if (ma[i][1] < mb[j][1]) i++;
    else j++;
  }
  return out;
}

export function computeDefaultRecoveryBuffer(netMinutes: number): number {
  if (netMinutes <= 15) return 0;
  if (netMinutes <= 60) return Math.min(10, Math.floor(netMinutes * 0.1));
  return Math.min(45, Math.round((netMinutes * 0.1) / 5) * 5);
}

function parseMinutesClamped(hhmm: string): number {
  const [hStr, mStr] = String(hhmm || '').split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 9 * 60;
  return Math.max(0, Math.min(1440, h * 60 + m));
}

export function computeDailyCapacitySchedule(
  request: DailyCapacityRequest
): Map<string, DayCapacityComputation> {
  const uniqueDates = Array.from(new Set((request.dates ?? []).filter(Boolean))).sort();
  const weekendDays = request.weekendDays?.length ? request.weekendDays : DEFAULT_WEEKEND_DAYS;
  const availabilityMode: CapacityMode =
    request.availabilityMode ??
    (request.recurringWeeklyAvailability && Object.keys(request.recurringWeeklyAvailability).length > 0
      ? 'focus_budget'
      : 'raw_window');

  const hasSleepConfig = Boolean(
    (request.sleepSchedules && request.sleepSchedules.length > 0) ||
      (request.sleepOverrides && request.sleepOverrides.length > 0)
  );
  const sleepSummaries = hasSleepConfig
    ? expandSleepWindowsForDates({
        dates: uniqueDates,
        schedules: request.sleepSchedules ?? [],
        overrides: request.sleepOverrides ?? [],
      })
    : new Map<string, DaySleepSummary>();

  const resolvedClassSessions: EffectiveClassSession[] =
    Array.isArray(request.classSessions) && request.classSessions.length > 0
      ? request.classSessions.filter((s) => !s.isCancelled)
      : request.classRoutines || request.classExceptions
      ? computeEffectiveClassSessions({
          routines: request.classRoutines ?? [],
          exceptions: request.classExceptions ?? [],
          dates: uniqueDates,
          includeCancelled: false,
        })
      : [];

  const classByDay = new Map<string, Array<[number, number]>>();
  for (const s of resolvedClassSessions) {
    if (!s || s.isCancelled || !s.date) continue;
    const st = parseMinutesClamped(s.blockedStartTime);
    const en = Math.max(st + 5, parseMinutesClamped(s.blockedEndTime));
    const list = classByDay.get(s.date) ?? [];
    list.push([st, en]);
    classByDay.set(s.date, list);
  }

  const gcalByDay = new Map<string, Array<[number, number]>>();
  for (const block of request.externalBusyBlocks ?? []) {
    if (!block?.dayDate || !block?.startTime || !block?.endTime) continue;
    const st = parseMinutesClamped(block.startTime);
    const en = Math.max(st + 5, parseMinutesClamped(block.endTime));
    const list = gcalByDay.get(block.dayDate) ?? [];
    list.push([st, en]);
    gcalByDay.set(block.dayDate, list);
  }

  const blockedByDay = new Map<string, Array<[number, number]>>();
  for (const w of request.blockedWindows ?? []) {
    if (!w?.dayDate || !w?.startTime || !w?.endTime) continue;
    const st = parseMinutesClamped(w.startTime);
    const en = Math.max(st + 5, parseMinutesClamped(w.endTime));
    const list = blockedByDay.get(w.dayDate) ?? [];
    list.push([st, en]);
    blockedByDay.set(w.dayDate, list);
  }

  const lockedMinutesByDay = new Map<string, number>();
  const lockedIntervalsByDay = new Map<string, Array<[number, number]>>();
  for (const task of request.lockedTasks ?? []) {
    if (!task || !task.locked) continue;
    if (task.isDone || task.status === 'done' || task.status === 'cancelled' || task.status === 'unscheduled') {
      continue;
    }
    const dur = Math.min(720, Math.max(5, Math.round(Number(task.estimatedMinutes) || 30)));
    const start =
      task.scheduledTime && isValidHHMM(task.scheduledTime)
        ? hhmmToMinutes(task.scheduledTime)
        : BLOCK_DEFAULT_START_MIN[task.timeBlock || 'anytime'] ?? 9 * 60;
    lockedMinutesByDay.set(task.dayDate, (lockedMinutesByDay.get(task.dayDate) ?? 0) + dur);
    const list = lockedIntervalsByDay.get(task.dayDate) ?? [];
    list.push([start, start + dur]);
    lockedIntervalsByDay.set(task.dayDate, list);
  }

  const out = new Map<string, DayCapacityComputation>();

  for (const dayDate of uniqueDates) {
    const dow = getDayOfWeekFromDateStr(dayDate);
    const isWeekend = isWeekendIsoDateUTC(dayDate, weekendDays);
    const warnings: string[] = [];

    const classIntervals = mergeMinuteTuples(classByDay.get(dayDate) ?? []);
    const gcalIntervals = mergeMinuteTuples(gcalByDay.get(dayDate) ?? []);
    const blockedIntervals = mergeMinuteTuples(blockedByDay.get(dayDate) ?? []);
    const externalBusyIntervals = mergeMinuteTuples([
      ...classIntervals,
      ...gcalIntervals,
      ...blockedIntervals,
    ]);
    const lockedIntervals = mergeMinuteTuples(lockedIntervalsByDay.get(dayDate) ?? []);
    const lockedTaskMinutes = lockedMinutesByDay.get(dayDate) ?? 0;

    const sleepDay = sleepSummaries.get(dayDate);
    const sleepIntervals = sleepDay
      ? mergeMinuteTuples(sleepDay.protectedIntervals.map((iv) => [iv.startMinutes, iv.endMinutes]))
      : [];
    const sleepMinutes = sleepDay?.sleepMinutes ?? 0;
    const windDownMinutes = sleepDay?.windDownMinutes ?? 0;
    const wakePrepMinutes = sleepDay?.wakePrepMinutes ?? 0;
    const totalProtectedSleepMinutes = sumMinuteTuples(sleepIntervals);
    const totalAwakeWindowMinutes = sleepDay
      ? sleepDay.totalAwakeWindowMinutes
      : DEFAULT_WAKE_END_MIN - DEFAULT_WAKE_START_MIN;

    // Determine configured availability source & base value
    const override = request.dailyAvailabilityOverrides?.[dayDate];
    const recurringEntry = request.recurringWeeklyAvailability?.[dow];
    const hasWeekdayDefault =
      typeof request.availableMinutes === 'number' && Number.isFinite(request.availableMinutes);
    const hasWeekendDefault =
      typeof request.weekendMinutes === 'number' && Number.isFinite(request.weekendMinutes);

    let availabilitySource: AvailabilitySource = 'weekday_rule';
    let configuredBudgetMinutes = 0;
    let isMissingConfig = false;

    if (typeof override === 'number' && Number.isFinite(override)) {
      availabilitySource = 'daily_override';
      configuredBudgetMinutes = Math.max(0, Math.min(960, Math.round(override)));
    } else if (recurringEntry) {
      availabilitySource = 'recurring_weekday';
      configuredBudgetMinutes = recurringEntry.enabled
        ? Math.max(0, Math.min(960, Math.round(Number(recurringEntry.minutes) || 0)))
        : 0;
    } else if (isWeekend) {
      if (hasWeekendDefault) {
        availabilitySource = 'weekend_rule';
        configuredBudgetMinutes = Math.max(0, Math.min(960, Math.round(Number(request.weekendMinutes))));
      } else if (hasWeekdayDefault) {
        availabilitySource = 'weekday_rule';
        configuredBudgetMinutes = Math.max(0, Math.min(960, Math.round(Number(request.availableMinutes))));
      } else {
        availabilitySource = 'missing_fallback';
        isMissingConfig = true;
      }
    } else {
      if (hasWeekdayDefault) {
        availabilitySource = 'weekday_rule';
        configuredBudgetMinutes = Math.max(0, Math.min(960, Math.round(Number(request.availableMinutes))));
      } else {
        availabilitySource = 'missing_fallback';
        isMissingConfig = true;
      }
    }

    // Working window base intervals (used for commitment clipping & focus_budget mode)
    const hasCustomWorkingWindow = Boolean(
      recurringEntry?.enabled &&
        recurringEntry.startTime &&
        recurringEntry.endTime &&
        isValidHHMM(recurringEntry.startTime) &&
        isValidHHMM(recurringEntry.endTime) &&
        hhmmToMinutes(recurringEntry.endTime) > hhmmToMinutes(recurringEntry.startTime)
    );
    const baseWorkingIntervals: Array<[number, number]> = hasCustomWorkingWindow
      ? [[hhmmToMinutes(recurringEntry!.startTime!), hhmmToMinutes(recurringEntry!.endTime!)]]
      : hasSleepConfig
      ? (sleepDay?.freeAwakeIntervals ?? []).map((iv) => [iv.startMinutes, iv.endMinutes])
      : [[DEFAULT_WAKE_START_MIN, DEFAULT_WAKE_END_MIN]];

    let awakeWorkingIntervals = hasSleepConfig
      ? subtractMinuteTuples(baseWorkingIntervals, sleepIntervals)
      : baseWorkingIntervals;
    if (availabilityMode === 'full_day') {
      const nightIsKnown = sleepIntervals.some(([start]) => start < DAYTIME_START_MIN);
      awakeWorkingIntervals = intersectMinuteTuples(awakeWorkingIntervals, [
        [nightIsKnown ? 0 : DAYTIME_START_MIN, LAST_USABLE_MIN],
      ]);
    }
    if (request.elapsedToday?.dayDate === dayDate) {
      awakeWorkingIntervals = subtractMinuteTuples(awakeWorkingIntervals, [
        [0, Math.max(0, Math.min(1440, Math.round(request.elapsedToday.minutes)))],
      ]);
    }

    const freeWindowIntervals = subtractMinuteTuples(awakeWorkingIntervals, externalBusyIntervals);
    const freeAwakeMinutes = sumMinuteTuples(freeWindowIntervals);

    // Commitments count only inside the awake window, except in 'raw_window' mode
    const effectiveBusyInWorkingWindow =
      availabilityMode === 'raw_window'
        ? externalBusyIntervals
        : intersectMinuteTuples(awakeWorkingIntervals, externalBusyIntervals);

    const classMinutes = sumMinuteTuples(classIntervals);
    const fixedCalendarMinutes = sumMinuteTuples(gcalIntervals);
    const blockedMinutes = sumMinuteTuples(blockedIntervals);
    const totalNonTaskBlockedMinutes = sumMinuteTuples(effectiveBusyInWorkingWindow);

    let rawAvailabilityMinutes = configuredBudgetMinutes;
    let recoveryBufferMinutes = 0;
    let availableCapacityMinutes = 0;
    let capacityStatus: DayCapacityStatus = 'ok';
    let zeroCapacityReason: string | undefined;

    if (isMissingConfig && availabilityMode !== 'full_day') {
      rawAvailabilityMinutes = 0;
      availableCapacityMinutes = 0;
      capacityStatus = 'no_availability_configured';
      zeroCapacityReason = 'No availability rule configured for this date.';
      warnings.push(`${dayDate}: ${zeroCapacityReason}`);
    } else if (
      (availabilitySource === 'daily_override' && configuredBudgetMinutes === 0) ||
      (availabilitySource === 'recurring_weekday' && (!recurringEntry?.enabled || configuredBudgetMinutes === 0)) ||
      (availabilityMode === 'full_day' && !isMissingConfig && configuredBudgetMinutes === 0)
    ) {
      rawAvailabilityMinutes = 0;
      availableCapacityMinutes = 0;
      capacityStatus = 'unavailable_override';
      zeroCapacityReason =
        availabilitySource === 'daily_override'
          ? 'Daily availability override was explicitly set to 0m.'
          : availabilitySource === 'recurring_weekday'
            ? 'Day is disabled in recurring weekly availability.'
            : 'Configured daily availability is 0m.';
    } else if (availabilityMode === 'full_day') {
      // Only minutes set for this very date limit the day; a general daily budget does not.
      const limitMinutes = availabilitySource === 'daily_override' ? configuredBudgetMinutes : Infinity;
      rawAvailabilityMinutes = sumMinuteTuples(awakeWorkingIntervals);
      configuredBudgetMinutes = Math.min(rawAvailabilityMinutes, limitMinutes);
      const openMinutes = Math.min(
        limitMinutes,
        sumMinuteTuples(subtractMinuteTuples(freeWindowIntervals, lockedIntervals))
      );

      recoveryBufferMinutes =
        typeof request.recoveryBufferMinutes === 'number' &&
        Number.isFinite(request.recoveryBufferMinutes)
          ? Math.min(openMinutes, Math.max(0, Math.round(request.recoveryBufferMinutes)))
          : computeDefaultRecoveryBuffer(openMinutes);
      availableCapacityMinutes = openMinutes - recoveryBufferMinutes;
      if (sleepDay?.isRestDay) {
        availableCapacityMinutes = Math.round(availableCapacityMinutes * 0.6);
      }

      if (availableCapacityMinutes === 0) {
        if (rawAvailabilityMinutes === 0) {
          capacityStatus = 'sleep_constrained';
          zeroCapacityReason =
            request.elapsedToday?.dayDate === dayDate
              ? 'No awake time is left today.'
              : 'Sleep schedule and protected buffers cover the entire day.';
        } else if (freeAwakeMinutes > 0 && lockedTaskMinutes > 0) {
          capacityStatus = 'locked_out';
          zeroCapacityReason = `Free time (${freeAwakeMinutes}m) is filled by locked tasks.`;
        } else {
          capacityStatus = 'fully_blocked_by_commitments';
          zeroCapacityReason = `Awake time (${rawAvailabilityMinutes}m) is filled by ${totalNonTaskBlockedMinutes}m of classes and calendar events.`;
        }
      } else if (sleepDay?.isRestDay) {
        capacityStatus = 'rest_day';
      }
    } else if (availabilityMode === 'focus_budget') {
      rawAvailabilityMinutes = sumMinuteTuples(awakeWorkingIntervals);
      const effectiveCandidateBeforeLock = Math.min(configuredBudgetMinutes, freeAwakeMinutes);

      recoveryBufferMinutes =
        typeof request.recoveryBufferMinutes === 'number' &&
        Number.isFinite(request.recoveryBufferMinutes)
          ? Math.min(effectiveCandidateBeforeLock, Math.max(0, Math.round(request.recoveryBufferMinutes)))
          : computeDefaultRecoveryBuffer(effectiveCandidateBeforeLock);

      let usableBeforeLocked = Math.max(0, effectiveCandidateBeforeLock - recoveryBufferMinutes);
      if (sleepDay?.isRestDay) {
        usableBeforeLocked = Math.round(usableBeforeLocked * 0.6);
      }
      availableCapacityMinutes = Math.max(0, usableBeforeLocked - lockedTaskMinutes);

      if (availableCapacityMinutes === 0) {
        if (rawAvailabilityMinutes === 0) {
          capacityStatus = 'sleep_constrained';
          zeroCapacityReason = 'Sleep schedule and protected buffers cover the entire day.';
        } else if (freeAwakeMinutes <= recoveryBufferMinutes) {
          capacityStatus = 'fully_blocked_by_commitments';
          zeroCapacityReason = `Awake window (${rawAvailabilityMinutes}m) is fully blocked by ${totalNonTaskBlockedMinutes}m of classes/calendar commitments and ${recoveryBufferMinutes}m recovery buffer.`;
        } else if (lockedTaskMinutes > 0 && usableBeforeLocked <= lockedTaskMinutes) {
          capacityStatus = 'locked_out';
          zeroCapacityReason = `Available focus capacity (${usableBeforeLocked}m) is filled by ${lockedTaskMinutes}m of locked tasks.`;
        } else {
          capacityStatus = 'unavailable_override';
          zeroCapacityReason = 'Configured focus budget is 0m.';
        }
      } else if (sleepDay?.isRestDay) {
        capacityStatus = 'rest_day';
      }
    } else {
      // 'raw_window': direct budget minus merged non-overlapping commitments, bounded by true awake free time
      rawAvailabilityMinutes = configuredBudgetMinutes;
      const busyInDayTotal = sumMinuteTuples(externalBusyIntervals);
      const netBeforeBuffer = Math.max(0, configuredBudgetMinutes - busyInDayTotal - lockedTaskMinutes);

      recoveryBufferMinutes =
        typeof request.recoveryBufferMinutes === 'number' &&
        Number.isFinite(request.recoveryBufferMinutes)
          ? Math.min(netBeforeBuffer, Math.max(0, Math.round(request.recoveryBufferMinutes)))
          : computeDefaultRecoveryBuffer(netBeforeBuffer);

      let availableCap = Math.max(0, netBeforeBuffer - recoveryBufferMinutes);

      if (sleepDay) {
        const mergedDayBlocked = mergeMinuteTuples([...sleepIntervals, ...externalBusyIntervals]);
        const trueAwakeFree = Math.max(0, 1440 - sumMinuteTuples(mergedDayBlocked));
        const awakeNet = Math.max(0, trueAwakeFree - lockedTaskMinutes - recoveryBufferMinutes);
        availableCap = Math.min(availableCap, awakeNet);
        if (sleepDay.isRestDay) {
          availableCap = Math.min(availableCap, Math.round(availableCap * 0.6));
        }
      }

      availableCapacityMinutes = availableCap;

      if (availableCapacityMinutes === 0) {
        if (sleepDay && totalAwakeWindowMinutes === 0) {
          capacityStatus = 'sleep_constrained';
          zeroCapacityReason = 'Sleep schedule covers the entire day.';
        } else if (busyInDayTotal >= configuredBudgetMinutes) {
          capacityStatus = 'fully_blocked_by_commitments';
          zeroCapacityReason = `Configured window (${configuredBudgetMinutes}m) is fully consumed by ${busyInDayTotal}m of classes/calendar commitments.`;
        } else if (lockedTaskMinutes > 0 && lockedTaskMinutes >= Math.max(0, configuredBudgetMinutes - busyInDayTotal)) {
          capacityStatus = 'locked_out';
          zeroCapacityReason = `Remaining window after commitments is consumed by ${lockedTaskMinutes}m of locked tasks.`;
        } else if (configuredBudgetMinutes === 0) {
          capacityStatus = 'unavailable_override';
          zeroCapacityReason = 'Configured daily availability is 0m.';
        } else {
          capacityStatus = 'fully_blocked_by_commitments';
          zeroCapacityReason = 'Remaining time after commitments and recovery buffer is 0m.';
        }
      } else if (sleepDay?.isRestDay) {
        capacityStatus = 'rest_day';
      }
    }

    if (sleepDay?.warnings?.length) {
      warnings.push(...sleepDay.warnings);
    }
    if (zeroCapacityReason && availableCapacityMinutes === 0 && capacityStatus !== 'no_availability_configured') {
      warnings.push(`${dayDate}: ${zeroCapacityReason}`);
    }

    out.set(dayDate, {
      dayDate,
      dayOfWeek: dow,
      isWeekend,
      availabilityMode,
      availabilitySource,
      configuredBudgetMinutes,
      rawAvailabilityMinutes,
      sleepMinutes,
      windDownMinutes,
      wakePrepMinutes,
      totalProtectedSleepMinutes,
      totalAwakeWindowMinutes,
      classMinutes,
      fixedCalendarMinutes,
      blockedMinutes,
      totalNonTaskBlockedMinutes,
      freeAwakeMinutes,
      recoveryBufferMinutes,
      lockedTaskMinutes,
      availableCapacityMinutes,
      capacityStatus,
      ...(zeroCapacityReason ? { zeroCapacityReason } : {}),
      isRestDay: Boolean(sleepDay?.isRestDay),
      warnings,
      classIntervals,
      gcalIntervals,
      blockedIntervals,
      externalBusyIntervals,
      sleepIntervals,
      lockedIntervals,
      freeWindowIntervals,
      sleepSummary: sleepDay,
    });
  }

  return out;
}
