import assert from 'node:assert/strict';
import test from 'node:test';
import type { ClassRoutine } from '../../shared/classRoutine.ts';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import type { DailyTask } from '../../src/types.ts';
import {
  buildDayTimeline,
  type DayRoutineInputs,
  type DayTimelineData,
  type DayWork,
  findNowAndNext,
  passedMinutesOf,
  sumDayMinutes,
  tasksAsDayWork,
} from '../../src/utils/dayTimeline.ts';

const MONDAY = '2026-12-21';
const minuteOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const work = (title: string, startTime: string, minutes: number): DayWork<string> => ({ title, startTime, minutes, item: title });

const morningClass: ClassRoutine = {
  id: 'c1', ownerId: 'u1', courseName: 'Data Structures', courseCode: 'CSE 203', dayOfWeek: 1,
  startTime: '09:00', endTime: '10:30', location: '', semesterStartDate: '2026-09-01',
  semesterEndDate: '2027-01-31', prepBufferMinutes: 15, travelBufferMinutes: 30, enabled: true,
};
const routine: DayRoutineInputs = {
  classRoutines: [morningClass],
  classExceptions: [],
  sleepSchedules: createDefaultSleepSchedule('u1'),
  sleepOverrides: [],
  externalBusyBlocks: [
    { dayDate: MONDAY, startTime: '13:00', endTime: '14:00', title: 'Lunch', durationMinutes: 60 },
    { dayDate: '2026-12-22', startTime: '13:00', endTime: '14:00', title: 'Other day', durationMinutes: 60 },
  ],
};
const rows = (timeline: DayTimelineData) =>
  timeline.entries.map((e) => `${e.startTime}-${e.endTime} ${e.kind}${e.title ? ` ${e.title}` : ''}`);
const sumOf = (minutes: object) => Object.values(minutes).reduce((a: number, b: number) => a + b, 0);

test('a day shows sleep, classes, calendar, work and the free time between them in order', () => {
  const timeline = buildDayTimeline({
    dayDate: MONDAY,
    routine,
    work: [work('Video', '20:00', 60), work('C++', '11:00', 120)],
  });
  const classRow = timeline.entries.find((e) => e.kind === 'class')!;
  assert.deepEqual(rows(timeline), [
    '00:00-06:30 sleep',
    '06:30-06:50 wake_prep',
    `06:50-${classRow.startTime} free`,
    `${classRow.startTime}-${classRow.endTime} class CSE 203 Data Structures`,
    ...(classRow.endTime < '11:00' ? [`${classRow.endTime}-11:00 free`] : []),
    '11:00-13:00 work C++',
    '13:00-14:00 calendar Lunch',
    '14:00-20:00 free',
    '20:00-21:00 work Video',
    '21:00-23:00 free',
    '23:00-23:30 wind_down',
    '23:30-24:00 sleep',
  ]);
  // The class row covers getting ready and travel; the class itself is named.
  assert.ok(classRow.startTime < '09:00' && classRow.endTime >= '10:30');
  assert.deepEqual(classRow.classTime, { startTime: '09:00', endTime: '10:30' });

  assert.equal(timeline.minutes.sleep, 6 * 60 + 30 + 20 + 30 + 30);
  assert.equal(timeline.minutes.work, 180);
  assert.equal(timeline.minutes.calendar, 60);
  assert.equal(timeline.minutes.class, classRow.endMin - classRow.startMin);
  assert.equal(sumOf(timeline.minutes), 1440);
});

test('every minute counts once, also when work lies on a class or on sleep', () => {
  const timeline = buildDayTimeline({
    dayDate: MONDAY,
    routine,
    work: [work('Emergency', '09:00', 60), work('Late', '23:30', 90), work('Double', '09:30', 60)],
  });
  assert.equal(timeline.minutes.work, 90 + 30, 'two overlapping sessions count once, and midnight ends the day');
  assert.equal(sumOf(timeline.minutes), 1440);
  assert.ok(timeline.entries.every((e) => e.startMin < e.endMin && e.endMin <= 1440));
});

test('a day without a sleep time shows the hours that the planner assumes', () => {
  const timeline = buildDayTimeline({
    dayDate: MONDAY,
    routine: { ...routine, classRoutines: [], sleepSchedules: [], externalBusyBlocks: [] },
    work: [],
  });
  assert.deepEqual(rows(timeline), ['00:00-07:00 sleep', '07:00-23:00 free', '23:00-24:00 sleep']);
  assert.ok(timeline.entries.filter((e) => e.kind === 'sleep').every((e) => e.isAssumed));
});

test('a cancelled class and tasks of other days take no time', () => {
  const tasks = [
    { id: 'a', title: 'Mine', dayDate: MONDAY, status: 'pending', scheduledTime: '10:00', estimatedMinutes: 30, timeBlock: 'morning' },
    { id: 'b', title: 'Backlog', dayDate: MONDAY, status: 'unscheduled', scheduledTime: '10:00', estimatedMinutes: 30, timeBlock: 'morning' },
    { id: 'c', title: 'Cancelled', dayDate: MONDAY, status: 'cancelled', scheduledTime: '10:00', estimatedMinutes: 30, timeBlock: 'morning' },
    { id: 'd', title: 'Tomorrow', dayDate: '2026-12-22', status: 'pending', scheduledTime: '10:00', estimatedMinutes: 30, timeBlock: 'morning' },
  ] as unknown as DailyTask[];
  const timeline = buildDayTimeline({
    dayDate: MONDAY,
    routine: {
      ...routine,
      classExceptions: [{ id: 'x', ownerId: 'u1', routineId: 'c1', date: MONDAY, action: 'cancel' }],
    },
    work: tasksAsDayWork(tasks, MONDAY),
  });
  assert.equal(timeline.minutes.class, 0);
  assert.deepEqual(timeline.entries.filter((e) => e.kind === 'work').map((e) => e.title), ['Mine']);
});

test('empty hours that are over are not free time', () => {
  const day = { dayDate: MONDAY, routine: { ...routine, classRoutines: [], externalBusyBlocks: [] } };
  // A plan made at 16:26 starts at 16:30; the hours before it were not left free.
  const timeline = buildDayTimeline({ ...day, work: [work('Video', '16:30', 90)], passedMin: 16 * 60 + 26 });
  assert.deepEqual(rows(timeline).slice(1, 6), [
    '06:30-06:50 wake_prep',
    '06:50-16:26 passed',
    '16:26-16:30 free',
    '16:30-18:00 work Video',
    '18:00-23:00 free',
  ]);
  assert.equal(timeline.minutes.passed, 576);
  assert.equal(timeline.minutes.free, 304);
  assert.equal(sumOf(timeline.minutes), 1440);
  assert.equal(findNowAndNext(timeline, 16 * 60 + 26).now?.kind, 'free');

  // Work of the past stays work, and without a clock nothing is over.
  const done = buildDayTimeline({ ...day, work: [work('Video', '09:00', 60)], passedMin: 12 * 60 });
  assert.equal(done.minutes.work, 60);
  assert.equal(buildDayTimeline({ ...day, work: [] }).minutes.passed, 0);

  assert.equal(passedMinutesOf('2026-12-18', '2026-12-19', 600), 1440);
  assert.equal(passedMinutesOf('2026-12-19', '2026-12-19', 600), 600);
  assert.equal(passedMinutesOf('2026-12-20', '2026-12-19', 600), 0);
});

test('days together add up to 24 hours each', () => {
  const tuesday = buildDayTimeline({ dayDate: '2026-12-22', routine, work: [work('C++', '15:00', 120)] });
  const monday = buildDayTimeline({ dayDate: MONDAY, routine, work: [work('Video', '20:00', 60)] });
  const both = sumDayMinutes([monday.minutes, tuesday.minutes]);
  assert.equal(both.work, 180);
  assert.equal(both.calendar, 120);
  assert.equal(sumOf(both), 2 * 1440);
});

test('now and next follow the clock', () => {
  const timeline = buildDayTimeline({ dayDate: MONDAY, routine, work: [work('Video', '20:00', 60)] });
  const at = (hhmm: string) => {
    const { now, next } = findNowAndNext(timeline, minuteOf(hhmm));
    return [now?.kind, next?.title ?? next?.kind];
  };
  assert.deepEqual(at('03:00'), ['sleep', 'wake_prep']);
  assert.deepEqual(at('09:30'), ['class', 'Lunch']);
  assert.deepEqual(at('15:00'), ['free', 'Video']);
  assert.deepEqual(at('20:59'), ['work', 'wind_down']);
  assert.deepEqual(at('23:45'), ['sleep', undefined]);
});
