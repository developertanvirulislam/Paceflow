import {
  intersectMinuteTuples,
  mergeMinuteTuples,
  subtractMinuteTuples,
  sumMinuteTuples,
} from '../../shared/capacityEngine.ts';
import {
  type ClassRoutine,
  type ClassScheduleException,
  computeEffectiveClassSessions,
} from '../../shared/classRoutine.ts';
import {
  expandSleepWindowsForDates,
  hhmmToMinutes,
  minutesToHHMM,
  type SleepOverride,
  type SleepProtectedInterval,
  type SleepScheduleDay,
} from '../../shared/sleepSchedule.ts';
import type {
  DistributionDraftTask,
  DistributionPreviewResult,
} from '../services/distributionApiCore.ts';
import type { CalendarBusyBlockInput, DailyTask } from '../types.ts';
import { getTaskScheduledTime } from './alarmUtils.ts';

export const DAY_MINUTES = 1440;
/** Nights when no sleep time is set, the same as in the planner. */
const ASSUMED_NIGHT: Array<[number, number]> = [
  [0, 7 * 60],
  [23 * 60, DAY_MINUTES],
];

/** What fixes the shape of a day before any work is planned. */
export interface DayRoutineInputs {
  classRoutines: ClassRoutine[];
  classExceptions: ClassScheduleException[];
  sleepSchedules: SleepScheduleDay[];
  sleepOverrides: SleepOverride[];
  externalBusyBlocks: CalendarBusyBlockInput[];
}

export interface DayWork<W> {
  title: string;
  startTime: string;
  minutes: number;
  item: W;
}

export type DayEntryKind =
  | 'sleep'
  | 'wind_down'
  | 'wake_prep'
  | 'class'
  | 'calendar'
  | 'work'
  | 'free'
  /** Time without anything in it that is already over. */
  | 'passed';

export interface DayEntry<W = unknown> {
  key: string;
  kind: DayEntryKind;
  startMin: number;
  endMin: number;
  startTime: string;
  endTime: string;
  title?: string;
  /** The class itself, when its row also covers getting ready and travel. */
  classTime?: { startTime: string; endTime: string };
  /** Sleep hours that nobody set. */
  isAssumed?: boolean;
  work?: W;
}

export interface DayTimelineData<W = unknown> {
  entries: DayEntry<W>[];
  /** Every minute of the day once; the values add up to 1440. */
  minutes: {
    sleep: number;
    class: number;
    calendar: number;
    work: number;
    free: number;
    passed: number;
  };
}

/** Several days together; the values add up to 24 hours for each of them. */
export function sumDayMinutes(days: DayTimelineData['minutes'][]): DayTimelineData['minutes'] {
  const total = { sleep: 0, class: 0, calendar: 0, work: 0, free: 0, passed: 0 };
  for (const day of days) {
    for (const kind of Object.keys(total) as Array<keyof typeof total>) total[kind] += day[kind];
  }
  return total;
}

/** How much of a day is over: all of an earlier day, none of a later one. */
export function passedMinutesOf(dayDate: string, todayDate: string, nowMin: number): number {
  if (dayDate === todayDate) return nowMin;
  return dayDate < todayDate ? DAY_MINUTES : 0;
}

/** Everything that happens on one day in order of time, with the free time in between. */
export function buildDayTimeline<W>(params: {
  dayDate: string;
  routine: DayRoutineInputs;
  work: DayWork<W>[];
  /** The minutes of this day that are over. An empty gap in them is not free time any more. */
  passedMin?: number;
}): DayTimelineData<W> {
  const { dayDate, routine, work, passedMin = 0 } = params;
  const entries: DayEntry<W>[] = [];
  const add = (
    kind: DayEntryKind,
    startMin: number,
    endMin: number,
    details: Partial<DayEntry<W>> = {}
  ) => {
    const start = Math.max(0, Math.min(DAY_MINUTES, startMin));
    const end = Math.max(0, Math.min(DAY_MINUTES, endMin));
    if (end <= start) return;
    entries.push({
      key: `${kind}_${start}_${entries.length}`,
      kind,
      startMin: start,
      endMin: end,
      startTime: minutesToHHMM(start),
      endTime: minutesToHHMM(end),
      ...details,
    });
  };

  const hasSleepSetup = routine.sleepSchedules.length > 0 || routine.sleepOverrides.length > 0;
  if (hasSleepSetup) {
    const night = expandSleepWindowsForDates({
      dates: [dayDate],
      schedules: routine.sleepSchedules,
      overrides: routine.sleepOverrides,
    }).get(dayDate);
    const partsOf = (kind: SleepProtectedInterval['kind']) =>
      mergeMinuteTuples(
        (night?.protectedIntervals ?? [])
          .filter((iv) => iv.kind === kind)
          .map((iv) => [iv.startMinutes, iv.endMinutes])
      );
    // Two nights can meet on one day, so a part may lie inside the sleep of the other night.
    const sleep = partsOf('sleep');
    const windDown = subtractMinuteTuples(partsOf('wind_down'), sleep);
    const wakePrep = subtractMinuteTuples(partsOf('wake_prep'), [...sleep, ...windDown]);
    for (const [start, end] of sleep) add('sleep', start, end);
    for (const [start, end] of windDown) add('wind_down', start, end);
    for (const [start, end] of wakePrep) add('wake_prep', start, end);
  } else {
    for (const [start, end] of ASSUMED_NIGHT) add('sleep', start, end, { isAssumed: true });
  }

  for (const session of computeEffectiveClassSessions({
    routines: routine.classRoutines,
    exceptions: routine.classExceptions,
    dates: [dayDate],
  })) {
    if (session.isCancelled) continue;
    const hasBuffer =
      session.blockedStartTime !== session.classStartTime ||
      session.blockedEndTime !== session.classEndTime;
    add('class', hhmmToMinutes(session.blockedStartTime), toEndMinutes(session.blockedEndTime), {
      title: [session.courseCode, session.courseName].filter(Boolean).join(' '),
      ...(hasBuffer
        ? { classTime: { startTime: session.classStartTime, endTime: session.classEndTime } }
        : {}),
    });
  }

  for (const block of routine.externalBusyBlocks) {
    if (block.dayDate !== dayDate) continue;
    add('calendar', hhmmToMinutes(block.startTime), toEndMinutes(block.endTime), {
      title: block.title,
    });
  }

  for (const session of work) {
    const start = hhmmToMinutes(session.startTime);
    add('work', start, start + session.minutes, { title: session.title, work: session.item });
  }

  const tuplesOf = (...kinds: DayEntryKind[]) =>
    entries
      .filter((e) => kinds.includes(e.kind))
      .map((e): [number, number] => [e.startMin, e.endMin]);

  // Work on the time of a class or of sleep takes that time away, so it counts as work.
  let open: Array<[number, number]> = [[0, DAY_MINUTES]];
  const claim = (...kinds: DayEntryKind[]) => {
    const taken = tuplesOf(...kinds);
    const minutes = sumMinuteTuples(intersectMinuteTuples(open, taken));
    open = subtractMinuteTuples(open, taken);
    return minutes;
  };
  const minutes = {
    work: claim('work'),
    class: claim('class'),
    calendar: claim('calendar'),
    sleep: claim('sleep', 'wind_down', 'wake_prep'),
  };
  const passed = intersectMinuteTuples(open, [[0, passedMin]]);
  const free = subtractMinuteTuples(open, passed);
  for (const [start, end] of passed) add('passed', start, end);
  for (const [start, end] of free) add('free', start, end);

  entries.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  return {
    entries,
    minutes: { ...minutes, free: sumMinuteTuples(free), passed: sumMinuteTuples(passed) },
  };
}

/** An end at midnight may be written as 00:00 or 24:00. */
function toEndMinutes(hhmm: string): number {
  if (hhmm === '24:00' || hhmm === '00:00') return DAY_MINUTES;
  return hhmmToMinutes(hhmm);
}

/** The tasks of a day that take time on it, as work for the timeline. */
export function tasksAsDayWork(tasks: DailyTask[], dayDate: string): DayWork<DailyTask>[] {
  return tasks
    .filter(
      (task) =>
        task.dayDate === dayDate && task.status !== 'unscheduled' && task.status !== 'cancelled'
    )
    .map((task) => ({
      title: task.title,
      startTime: getTaskScheduledTime(task),
      minutes: task.estimatedMinutes || 0,
      item: task,
    }));
}

/** One thing on a day of a preview: a planned session, or a task that stays as it is. */
export type PreviewDayWork =
  | { session: DistributionDraftTask; kept?: undefined }
  | { session?: undefined; kept: DailyTask };

/** The work of a day as it is with a new plan. */
export function previewAsDayWork(params: {
  dayDate: string;
  result: Pick<DistributionPreviewResult, 'tasks' | 'replacedTaskIds'>;
  tasks: DailyTask[];
  /** Tasks that this plan has created, once it is applied. */
  createdTaskIds?: string[];
}): DayWork<PreviewDayWork>[] {
  const replacedOrNew = new Set([...params.result.replacedTaskIds, ...(params.createdTaskIds ?? [])]);
  const keptTasks = params.tasks.filter((task) => !replacedOrNew.has(task.id));
  return [
    ...params.result.tasks
      .filter((session) => session.dayDate === params.dayDate)
      .map((session) => ({
        title: session.title,
        startTime: getTaskScheduledTime(session),
        minutes: session.estimatedMinutes,
        item: { session },
      })),
    ...tasksAsDayWork(keptTasks, params.dayDate).map((work) => ({
      ...work,
      item: { kept: work.item },
    })),
  ];
}

/** What happens at a time of the day, and the next thing after it that is not free time. */
export function findNowAndNext<W>(
  timeline: DayTimelineData<W>,
  nowMin: number
): { now: DayEntry<W> | null; next: DayEntry<W> | null } {
  const running = timeline.entries.filter((e) => e.startMin <= nowMin && nowMin < e.endMin);
  const now = running.find((e) => e.kind === 'work') ?? running[0] ?? null;
  const next = timeline.entries.find((e) => e.kind !== 'free' && e.startMin > nowMin) ?? null;
  return { now, next };
}
