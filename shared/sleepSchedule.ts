import type { WeekdayNumber } from './classRoutine.ts';

export const DEFAULT_SLEEP_TIMEZONE = 'Asia/Dhaka';

/** An earlier bedtime than this belongs to the night before, not to a sleep during the day. */
const LATEST_AFTER_MIDNIGHT_BEDTIME = 6 * 60;

export interface SleepScheduleDay {
  id: string;
  ownerId: string;
  dayOfWeek: WeekdayNumber; // 0 = Sun ... 6 = Sat
  sleepStartHHMM: string; // e.g., "23:30" (bedtime)
  wakeUpHHMM: string; // e.g., "06:30"
  targetSleepMinutes?: number;
  windDownMinutes: number; // default 30
  wakePrepMinutes: number; // default 20
  enabled: boolean;
  updatedAtIso?: string;
}

export interface SleepOverride {
  id: string;
  ownerId: string;
  date: string; // YYYY-MM-DD (sleep night starting on `date` unless overnight carryover handles morning)
  sleepStartHHMM: string;
  wakeUpHHMM: string;
  windDownMinutes: number;
  wakePrepMinutes: number;
  isRestDay?: boolean;
  note?: string;
  updatedAtIso?: string;
}

export interface SleepProtectedInterval {
  dayDate: string;
  startMinutes: number; // 0..1440 on `dayDate`
  endMinutes: number; // 0..1440 on `dayDate`
  startTime: string;
  endTime: string;
  kind: 'sleep' | 'wind_down' | 'wake_prep';
  label: string;
  sourceDate: string; // Which night's rule created this interval
  crossesMidnight: boolean;
}

export interface DaySleepSummary {
  dayDate: string;
  dayOfWeek: WeekdayNumber;
  sleepMinutes: number;
  windDownMinutes: number;
  wakePrepMinutes: number;
  totalProtectedMinutes: number;
  totalAwakeWindowMinutes: number;
  sleepStartHHMM: string;
  wakeUpHHMM: string;
  hasOverride: boolean;
  isRestDay: boolean;
  protectedIntervals: SleepProtectedInterval[];
  freeAwakeIntervals: Array<{ startMinutes: number; endMinutes: number; startTime: string; endTime: string }>;
  warnings: string[];
}

export function isValidHHMM(raw: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(raw || '').trim());
}

export function hhmmToMinutes(hhmm: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || '').trim());
  if (!m) return 0;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function minutesToHHMM(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(totalMinutes)));
  if (clamped === 1440) return '24:00';
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

export function addDaysToIsoDate(dayDate: string, deltaDays: number): string {
  const [y, m, d] = dayDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
}

export function getDayOfWeekFromIsoDate(dayDate: string): WeekdayNumber {
  const [y, m, d] = dayDate.split('-').map(Number);
  return new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1)).getUTCDay() as WeekdayNumber;
}

export const WEEKDAY_NAMES_SHORT: Record<WeekdayNumber, string> = {
  0: 'Sun',
  1: 'Mon',
  2: 'Tue',
  3: 'Wed',
  4: 'Thu',
  5: 'Fri',
  6: 'Sat',
};

export function createDefaultSleepSchedule(ownerId: string): SleepScheduleDay[] {
  const days: WeekdayNumber[] = [1, 2, 3, 4, 5, 6, 0];
  return days.map((dayOfWeek) => ({
    id: `sleep_day_${dayOfWeek}`,
    ownerId,
    dayOfWeek,
    sleepStartHHMM: dayOfWeek === 5 || dayOfWeek === 6 ? '00:00' : '23:30',
    wakeUpHHMM: dayOfWeek === 5 || dayOfWeek === 6 ? '07:30' : '06:30',
    targetSleepMinutes: 420,
    windDownMinutes: 30,
    wakePrepMinutes: 20,
    enabled: true,
  }));
}

export function validateSleepScheduleEntry(entry: {
  sleepStartHHMM: string;
  wakeUpHHMM: string;
  windDownMinutes: number;
  wakePrepMinutes: number;
}): { valid: boolean; error?: string; sleepDurationMinutes: number } {
  if (!isValidHHMM(entry.sleepStartHHMM) || !isValidHHMM(entry.wakeUpHHMM)) {
    return {
      valid: false,
      error: 'Bedtime and wake-up time must use valid 24-hour HH:MM format.',
      sleepDurationMinutes: 0,
    };
  }
  const start = hhmmToMinutes(entry.sleepStartHHMM);
  const wake = hhmmToMinutes(entry.wakeUpHHMM);
  const windDown = Math.max(0, Math.min(180, Number(entry.windDownMinutes) || 0));
  const wakePrep = Math.max(0, Math.min(180, Number(entry.wakePrepMinutes) || 0));

  const sleepDurationMinutes = start < wake ? wake - start : 1440 - start + wake;
  if (sleepDurationMinutes < 60) {
    return {
      valid: false,
      error: 'Sleep duration cannot be less than 1 hour.',
      sleepDurationMinutes,
    };
  }
  if (sleepDurationMinutes + windDown + wakePrep >= 1410) {
    return {
      valid: false,
      error: 'Sleep + wind-down + wake-prep leaves almost zero awake hours.',
      sleepDurationMinutes,
    };
  }
  return { valid: true, sleepDurationMinutes };
}

function mergeMinuteIntervals(
  intervals: Array<{ startMinutes: number; endMinutes: number }>
): Array<{ startMinutes: number; endMinutes: number }> {
  const clean = intervals
    .map((iv) => ({
      startMinutes: Math.max(0, Math.min(1440, iv.startMinutes)),
      endMinutes: Math.max(0, Math.min(1440, iv.endMinutes)),
    }))
    .filter((iv) => iv.endMinutes > iv.startMinutes)
    .sort((a, b) => a.startMinutes - b.startMinutes);

  const merged: Array<{ startMinutes: number; endMinutes: number }> = [];
  for (const iv of clean) {
    const prev = merged[merged.length - 1];
    if (!prev || iv.startMinutes > prev.endMinutes) {
      merged.push({ ...iv });
    } else {
      prev.endMinutes = Math.max(prev.endMinutes, iv.endMinutes);
    }
  }
  return merged;
}

function resolveNightRule(
  nightDate: string,
  schedulesByDay: Map<WeekdayNumber, SleepScheduleDay>,
  overridesByDate: Map<string, SleepOverride>
): {
  active: boolean;
  hasOverride: boolean;
  isRestDay: boolean;
  sleepStart: number;
  wakeUp: number;
  windDown: number;
  wakePrep: number;
  sleepStartHHMM: string;
  wakeUpHHMM: string;
} | null {
  const override = overridesByDate.get(nightDate);
  if (override) {
    if (!isValidHHMM(override.sleepStartHHMM) || !isValidHHMM(override.wakeUpHHMM)) {
      return null;
    }
    return {
      active: true,
      hasOverride: true,
      isRestDay: Boolean(override.isRestDay),
      sleepStart: hhmmToMinutes(override.sleepStartHHMM),
      wakeUp: hhmmToMinutes(override.wakeUpHHMM),
      windDown: Math.max(0, Math.min(180, Number(override.windDownMinutes) || 0)),
      wakePrep: Math.max(0, Math.min(180, Number(override.wakePrepMinutes) || 0)),
      sleepStartHHMM: override.sleepStartHHMM,
      wakeUpHHMM: override.wakeUpHHMM,
    };
  }

  const dow = getDayOfWeekFromIsoDate(nightDate);
  const sched = schedulesByDay.get(dow);
  if (!sched || !sched.enabled) return null;
  if (!isValidHHMM(sched.sleepStartHHMM) || !isValidHHMM(sched.wakeUpHHMM)) return null;

  return {
    active: true,
    hasOverride: false,
    isRestDay: false,
    sleepStart: hhmmToMinutes(sched.sleepStartHHMM),
    wakeUp: hhmmToMinutes(sched.wakeUpHHMM),
    windDown: Math.max(0, Math.min(180, Number(sched.windDownMinutes) || 0)),
    wakePrep: Math.max(0, Math.min(180, Number(sched.wakePrepMinutes) || 0)),
    sleepStartHHMM: sched.sleepStartHHMM,
    wakeUpHHMM: sched.wakeUpHHMM,
  };
}

function projectRuleAcrossDates(
  sourceDate: string,
  rule: NonNullable<ReturnType<typeof resolveNightRule>>
): Map<string, SleepProtectedInterval[]> {
  const byDate = new Map<string, SleepProtectedInterval[]>();
  const addSegment = (
    targetDate: string,
    startMin: number,
    endMin: number,
    kind: SleepProtectedInterval['kind'],
    label: string,
    crossesMidnight: boolean
  ) => {
    const s = Math.max(0, Math.min(1440, startMin));
    const e = Math.max(0, Math.min(1440, endMin));
    if (e <= s) return;
    const list = byDate.get(targetDate) ?? [];
    list.push({
      dayDate: targetDate,
      startMinutes: s,
      endMinutes: e,
      startTime: minutesToHHMM(s),
      endTime: minutesToHHMM(e),
      kind,
      label,
      sourceDate,
      crossesMidnight,
    });
    byDate.set(targetDate, list);
  };

  const nextDate = addDaysToIsoDate(sourceDate, 1);
  const prevDate = addDaysToIsoDate(sourceDate, -1);

  if (rule.sleepStart >= rule.wakeUp) {
    // Overnight sleep (e.g., 23:30 on sourceDate -> 06:30 on nextDate, OR 00:00 -> 07:30 on sourceDate)
    if (rule.sleepStart === 0) {
      // Midnight bedtime (00:00) logically starts wind-down at prevDate 23:30 and sleeps 00:00..wakeUp on sourceDate
      if (rule.windDown > 0) {
        addSegment(prevDate, 1440 - rule.windDown, 1440, 'wind_down', 'Wind-Down Buffer', false);
      }
      addSegment(sourceDate, 0, rule.wakeUp, 'sleep', 'Sleep Schedule', false);
      if (rule.wakePrep > 0) {
        addSegment(
          sourceDate,
          rule.wakeUp,
          Math.min(1440, rule.wakeUp + rule.wakePrep),
          'wake_prep',
          'Wake-Up & Morning Prep',
          false
        );
      }
    } else {
      // Standard evening bedtime (e.g., 23:30 on sourceDate -> 06:30 on nextDate)
      const windStart = rule.sleepStart - rule.windDown;
      if (rule.windDown > 0) {
        if (windStart < 0) {
          addSegment(prevDate, 1440 + windStart, 1440, 'wind_down', 'Wind-Down Buffer', true);
          addSegment(sourceDate, 0, rule.sleepStart, 'wind_down', 'Wind-Down Buffer', true);
        } else {
          addSegment(sourceDate, windStart, rule.sleepStart, 'wind_down', 'Wind-Down Buffer', false);
        }
      }
      addSegment(sourceDate, rule.sleepStart, 1440, 'sleep', 'Sleep Schedule', true);
      addSegment(nextDate, 0, rule.wakeUp, 'sleep', 'Sleep Schedule', true);
      if (rule.wakePrep > 0) {
        addSegment(
          nextDate,
          rule.wakeUp,
          Math.min(1440, rule.wakeUp + rule.wakePrep),
          'wake_prep',
          'Wake-Up & Morning Prep',
          false
        );
      }
    }
  } else {
    // Same-day daytime/early-morning rule inside sourceDate (e.g., 01:00 -> 08:00)
    const windStart = rule.sleepStart - rule.windDown;
    if (rule.windDown > 0) {
      if (windStart < 0) {
        addSegment(prevDate, 1440 + windStart, 1440, 'wind_down', 'Wind-Down Buffer', true);
        addSegment(sourceDate, 0, rule.sleepStart, 'wind_down', 'Wind-Down Buffer', true);
      } else {
        addSegment(sourceDate, windStart, rule.sleepStart, 'wind_down', 'Wind-Down Buffer', false);
      }
    }
    addSegment(sourceDate, rule.sleepStart, rule.wakeUp, 'sleep', 'Sleep Schedule', false);
    if (rule.wakePrep > 0) {
      const prepEnd = rule.wakeUp + rule.wakePrep;
      if (prepEnd > 1440) {
        addSegment(sourceDate, rule.wakeUp, 1440, 'wake_prep', 'Wake-Up & Morning Prep', true);
        addSegment(nextDate, 0, prepEnd - 1440, 'wake_prep', 'Wake-Up & Morning Prep', true);
      } else {
        addSegment(sourceDate, rule.wakeUp, prepEnd, 'wake_prep', 'Wake-Up & Morning Prep', false);
      }
    }
  }

  return byDate;
}

/**
 * Expands weekly sleep schedules + date-specific overrides across target dates,
 * properly projecting overnight midnight-crossing sleep from D-1 into D's morning
 * and D's night into D+1.
 */
export function expandSleepWindowsForDates(params: {
  dates: string[];
  schedules?: SleepScheduleDay[];
  overrides?: SleepOverride[];
}): Map<string, DaySleepSummary> {
  const uniqueDates = Array.from(new Set(params.dates.filter(Boolean))).sort();
  const schedulesByDay = new Map<WeekdayNumber, SleepScheduleDay>();
  for (const s of params.schedules ?? []) {
    schedulesByDay.set(s.dayOfWeek, s);
  }
  const overridesByDate = new Map<string, SleepOverride>();
  for (const ov of params.overrides ?? []) {
    if (ov.date) overridesByDate.set(ov.date, ov);
  }

  const candidateNightDates = new Set<string>();
  for (const d of uniqueDates) {
    candidateNightDates.add(addDaysToIsoDate(d, -1));
    candidateNightDates.add(d);
    candidateNightDates.add(addDaysToIsoDate(d, 1));
  }

  const intervalsByDate = new Map<string, SleepProtectedInterval[]>();
  const ruleByDate = new Map<string, ReturnType<typeof resolveNightRule>>();

  for (const nightDate of candidateNightDates) {
    ruleByDate.set(nightDate, resolveNightRule(nightDate, schedulesByDay, overridesByDate));
  }
  const addNight = (
    sourceDate: string,
    rule: NonNullable<ReturnType<typeof resolveNightRule>>
  ) => {
    for (const [targetDate, segs] of projectRuleAcrossDates(sourceDate, rule)) {
      intervalsByDate.set(targetDate, [...(intervalsByDate.get(targetDate) ?? []), ...segs]);
    }
  };
  for (const [nightDate, rule] of ruleByDate) {
    if (!rule) continue;
    addNight(nightDate, rule);

    // A bedtime after midnight covers the morning of its own day. When the next day's bedtime is in
    // the evening again, the night between the two would have no sleep: it gets the same hours.
    const nextDate = addDaysToIsoDate(nightDate, 1);
    const nextRule = ruleByDate.get(nextDate);
    const isAfterMidnight =
      rule.sleepStart < LATEST_AFTER_MIDNIGHT_BEDTIME && rule.sleepStart < rule.wakeUp;
    if (isAfterMidnight && nextRule && nextRule.sleepStart >= nextRule.wakeUp) {
      addNight(nextDate, rule);
    }
  }

  const result = new Map<string, DaySleepSummary>();
  for (const dayDate of uniqueDates) {
    const segs = (intervalsByDate.get(dayDate) ?? []).sort(
      (a, b) => a.startMinutes - b.startMinutes
    );
    const mergedSleep = mergeMinuteIntervals(
      segs.filter((s) => s.kind === 'sleep').map((s) => ({ startMinutes: s.startMinutes, endMinutes: s.endMinutes }))
    );
    const mergedAll = mergeMinuteIntervals(
      segs.map((s) => ({ startMinutes: s.startMinutes, endMinutes: s.endMinutes }))
    );

    const sleepMinutes = mergedSleep.reduce((sum, iv) => sum + (iv.endMinutes - iv.startMinutes), 0);
    const windDownMinutes = mergeMinuteIntervals(
      segs.filter((s) => s.kind === 'wind_down').map((s) => ({ startMinutes: s.startMinutes, endMinutes: s.endMinutes }))
    ).reduce((sum, iv) => sum + (iv.endMinutes - iv.startMinutes), 0);
    const wakePrepMinutes = mergeMinuteIntervals(
      segs.filter((s) => s.kind === 'wake_prep').map((s) => ({ startMinutes: s.startMinutes, endMinutes: s.endMinutes }))
    ).reduce((sum, iv) => sum + (iv.endMinutes - iv.startMinutes), 0);

    const totalProtectedMinutes = mergedAll.reduce(
      (sum, iv) => sum + (iv.endMinutes - iv.startMinutes),
      0
    );
    const totalAwakeWindowMinutes = Math.max(0, 1440 - totalProtectedMinutes);

    const freeAwakeIntervals: DaySleepSummary['freeAwakeIntervals'] = [];
    let cursor = 0;
    for (const iv of mergedAll) {
      if (iv.startMinutes > cursor) {
        freeAwakeIntervals.push({
          startMinutes: cursor,
          endMinutes: iv.startMinutes,
          startTime: minutesToHHMM(cursor),
          endTime: minutesToHHMM(iv.startMinutes),
        });
      }
      cursor = Math.max(cursor, iv.endMinutes);
    }
    if (cursor < 1440) {
      freeAwakeIntervals.push({
        startMinutes: cursor,
        endMinutes: 1440,
        startTime: minutesToHHMM(cursor),
        endTime: '24:00',
      });
    }

    const nightRule = ruleByDate.get(dayDate);
    const warnings: string[] = [];
    if (totalAwakeWindowMinutes === 0 && (params.schedules?.length || params.overrides?.length)) {
      warnings.push(`No awake scheduling window available on ${dayDate}.`);
    }
    if (nightRule?.hasOverride && nightRule.isRestDay) {
      warnings.push(`Marked as low-load / rest sleep override on ${dayDate}.`);
    }

    result.set(dayDate, {
      dayDate,
      dayOfWeek: getDayOfWeekFromIsoDate(dayDate),
      sleepMinutes,
      windDownMinutes,
      wakePrepMinutes,
      totalProtectedMinutes,
      totalAwakeWindowMinutes,
      sleepStartHHMM: nightRule?.sleepStartHHMM || '',
      wakeUpHHMM: nightRule?.wakeUpHHMM || '',
      hasOverride: Boolean(nightRule?.hasOverride),
      isRestDay: Boolean(nightRule?.isRestDay),
      protectedIntervals: segs,
      freeAwakeIntervals,
      warnings,
    });
  }

  return result;
}

export function isTimeInSleepProtectedWindow(params: {
  dayDate: string;
  startTime: string;
  durationMinutes?: number;
  sleepSummaries: Map<string, DaySleepSummary>;
}): { blocked: boolean; matchingInterval?: SleepProtectedInterval } {
  const summary = params.sleepSummaries.get(params.dayDate);
  if (!summary || summary.protectedIntervals.length === 0) {
    return { blocked: false };
  }
  const startMin = hhmmToMinutes(params.startTime);
  const endMin = Math.min(1440, startMin + Math.max(1, params.durationMinutes ?? 1));
  for (const iv of summary.protectedIntervals) {
    if (startMin < iv.endMinutes && endMin > iv.startMinutes) {
      return { blocked: true, matchingInterval: iv };
    }
  }
  return { blocked: false };
}

export function checkDeadlineDuringSleep(params: {
  dueDate?: string;
  dueTimeHHMM?: string;
  sleepSummaries: Map<string, DaySleepSummary>;
}): { duringSleep: boolean; message?: string } {
  if (!params.dueDate || !params.dueTimeHHMM || !isValidHHMM(params.dueTimeHHMM)) {
    return { duringSleep: false };
  }
  const hit = isTimeInSleepProtectedWindow({
    dayDate: params.dueDate,
    startTime: params.dueTimeHHMM,
    durationMinutes: 1,
    sleepSummaries: params.sleepSummaries,
  });
  if (!hit.blocked || !hit.matchingInterval) {
    return { duringSleep: false };
  }
  return {
    duringSleep: true,
    message: `Deadline (${params.dueDate} ${params.dueTimeHHMM}) falls inside ${hit.matchingInterval.label} (${hit.matchingInterval.startTime}–${hit.matchingInterval.endTime}). Schedule preparation earlier.`,
  };
}
