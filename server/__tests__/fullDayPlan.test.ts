import assert from 'node:assert/strict';
import test from 'node:test';
import { computeDailyCapacitySchedule } from '../../shared/capacityEngine.ts';
import type { ClassRoutine, WeekdayNumber } from '../../shared/classRoutine.ts';
import { addDaysIso, applyDailyHabitGoal } from '../../shared/dailyHabitGoal.ts';
import { applyDeadlineGoal } from '../../shared/deadlinePace.ts';
import type { SubcategoryEntity } from '../../shared/recurrenceEngine.ts';
import { createDefaultSleepSchedule, expandSleepWindowsForDates } from '../../shared/sleepSchedule.ts';
import { runDeterministicDistribution } from '../distribution/orchestrator.ts';
import {
  fitRequiredSessions,
  unitsAfterShortening,
  unitsOfFirstPiece,
} from '../distribution/sessionLengths.ts';
import type {
  DistributionEngineRequest,
  DistributionTargetInput,
  DistributionTaskInput,
} from '../distribution/types.ts';

// A Friday. 13 days later is the 30th.
const TODAY = '2026-12-18';
const DATES = Array.from({ length: 13 }, (_, i) => addDaysIso(TODAY, i));
const total = (values: number[]) => Number(values.reduce((a, b) => a + b, 0).toFixed(2));
const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function makeTarget(id: string, overrides: Partial<DistributionTargetInput>): DistributionTargetInput {
  return { id, title: `Goal ${id}`, category: 'business', unitLabel: 'days', totalUnits: 120, completedUnits: 0, priority: 'high', startDate: TODAY, ...overrides };
}
const habit = (id: string, sessionMinutes: number, options: { dailyTime?: string; priority?: string } = {}) =>
  makeTarget(id, {
    priority: options.priority ?? 'high',
    schedulingPreferences: applyDailyHabitGoal(undefined, { startDate: TODAY, goalDays: 120, sessionMinutes, dailyTime: options.dailyTime }),
  } as Partial<DistributionTargetInput>);

function classOn(dayOfWeek: WeekdayNumber, startTime: string, endTime: string): ClassRoutine {
  return { id: `class_${dayOfWeek}`, ownerId: 'u1', courseName: 'Class', courseCode: 'CSE', dayOfWeek, startTime, endTime, location: '', semesterStartDate: '2026-09-01', semesterEndDate: '2027-01-31', prepBufferMinutes: 0, travelBufferMinutes: 0, enabled: true };
}
function subcategory(id: string, recurrenceType: SubcategoryEntity['recurrenceType'], weekdays?: WeekdayNumber[]): SubcategoryEntity {
  return { id, ownerId: 'u1', categoryId: 'env_business', name: id, slug: id, sortOrder: 1, status: 'active', recurrenceType, recurrenceConfig: weekdays ? { weekdays } : {} };
}
function task(overrides: Partial<DistributionTaskInput>): DistributionTaskInput {
  return { id: 'task', targetId: 'general', dayDate: TODAY, title: 'Task', category: 'business', plannedUnits: 1, completedUnits: 0, unitLabel: 'session', estimatedMinutes: 60, isDone: false, status: 'pending', ...overrides } as DistributionTaskInput;
}

/** Plans whole days, as the app does: the 480 minutes stand for the budget stored in a profile. */
function plan(targets: DistributionTargetInput[], overrides: Partial<DistributionEngineRequest> = {}) {
  return runDeterministicDistribution({
    horizon: 'custom',
    mode: 'plan',
    distributionMode: 'manual',
    todayDate: TODAY,
    datesToPlan: DATES,
    timeZone: 'Asia/Dhaka',
    availabilityMode: 'full_day',
    availableMinutes: 480,
    weekendMinutes: 480,
    weekendDays: [5, 6],
    sleepSchedules: createDefaultSleepSchedule('u1'),
    existingTasks: [],
    targets,
    ...overrides,
  } as DistributionEngineRequest);
}
type Plan = ReturnType<typeof plan>;
const daysOf = (result: Plan, targetId: string) =>
  result.tasks.filter((t) => t.targetId === targetId).map((t) => t.dayDate).sort();
const unitsOf = (result: Plan, targetId: string) =>
  total(result.tasks.filter((t) => t.targetId === targetId).map((t) => t.plannedUnits));
const placesOf = (result: Plan, sourceTaskId: string) =>
  result.tasks
    .filter((t) => t.sourceTaskId === sourceTaskId)
    .map((t) => `${t.dayDate} ${t.scheduledTime} ${t.estimatedMinutes}`);
const saved = (result: Plan): DistributionTaskInput[] =>
  result.tasks.map((t, i) => ({ ...t, id: `saved_${i}`, status: 'pending', isDone: false, completedUnits: 0 }) as unknown as DistributionTaskInput);

/** Every session lies outside sleep, classes and the other sessions of its day. */
function assertNoOverlap(result: Plan, busy: Array<{ dayDate: string; start: string; end: string }> = []) {
  const nights = expandSleepWindowsForDates({ dates: DATES, schedules: createDefaultSleepSchedule('u1') });
  for (const dayDate of DATES) {
    const taken = [
      ...nights.get(dayDate)!.protectedIntervals.map((iv) => [iv.startMinutes, iv.endMinutes, iv.label] as const),
      ...busy.filter((b) => b.dayDate === dayDate).map((b) => [toMin(b.start), toMin(b.end), 'busy'] as const),
    ];
    for (const t of result.tasks.filter((x) => x.dayDate === dayDate)) {
      const start = toMin(t.scheduledTime!);
      const end = start + t.estimatedMinutes;
      for (const [s, e, label] of taken) {
        assert.ok(end <= s || start >= e, `${dayDate} ${t.scheduledTime} "${t.title}" overlaps ${label}`);
      }
      taken.push([start, end, t.title]);
    }
  }
}

test('class days are not empty: daily work is there every day, target dates are met', () => {
  const classes = [classOn(0, '09:00', '17:30'), classOn(1, '09:00', '17:30'), classOn(3, '09:00', '17:30'), classOn(2, '09:00', '15:50')];
  const result = plan(
    [
      habit('reading', 30),
      habit('collection', 120),
      // No plan of its own: daily because its subcategory is.
      makeTarget('campaigns', { unitLabel: 'campaigns', totalUnits: 2, environmentCategoryId: 'env_business', subcategoryId: 'brand' }),
      // Their own target date counts, not the days of their subcategories.
      makeTarget('cpp', { unitLabel: 'module', totalUnits: 50, completedUnits: 3, environmentCategoryId: 'env_business', subcategoryId: 'brand', schedulingPreferences: applyDeadlineGoal(undefined, { targetDate: '2026-12-30', sessionMinutes: 120 }) }),
      makeTarget('academic', { unitLabel: 'pages', totalUnits: 100, environmentCategoryId: 'env_business', subcategoryId: 'study', schedulingPreferences: applyDeadlineGoal(undefined, { targetDate: '2026-12-30', sessionMinutes: 60 }) }),
    ],
    { classRoutines: classes, subcategories: [subcategory('brand', 'daily'), subcategory('study', 'selected_weekdays', [0, 1, 2, 3, 4])] }
  );

  for (const id of ['reading', 'collection', 'campaigns']) assert.deepEqual(daysOf(result, id), DATES, id);
  assert.equal(unitsOf(result, 'cpp'), 47);
  assert.equal(unitsOf(result, 'academic'), 100);
  assert.equal(unitsOf(result, 'campaigns'), 2, 'not more campaigns than are left');
  assert.ok(daysOf(result, 'academic').includes('2026-12-18'), 'also on the Friday that its subcategory leaves out');
  assert.equal(result.unscheduledItems.length, 0);
  assert.deepEqual(result.validationViolations, []);
  assertNoOverlap(
    result,
    DATES.flatMap((dayDate) =>
      classes
        .filter((c) => c.dayOfWeek === new Date(`${dayDate}T00:00:00Z`).getUTCDay())
        .map((c) => ({ dayDate, start: c.startTime, end: c.endTime }))
    )
  );
});

test('a crowded day makes daily sessions shorter, the least important first, and leaves none out', () => {
  // Friday: awake 07:50-23:30. The event leaves 07:50-09:20.
  const crowded = plan(
    [habit('low', 60, { priority: 'low' }), habit('high', 60), habit('critical', 30, { priority: 'critical' })],
    { datesToPlan: [TODAY], blockedWindows: [{ dayDate: TODAY, startTime: '09:20', endTime: '23:30', title: 'Event' }] } as Partial<DistributionEngineRequest>
  );
  const byId = new Map(crowded.tasks.map((t) => [t.targetId, t]));
  assert.equal(byId.size, 3);
  assert.equal(byId.get('critical')!.estimatedMinutes, 30);
  assert.equal(byId.get('critical')!.shortenedFromMinutes, undefined);
  assert.equal(byId.get('low')!.estimatedMinutes, 15);
  assert.equal(byId.get('low')!.shortenedFromMinutes, 60);
  assert.equal(byId.get('high')!.estimatedMinutes, 45);
  assert.equal(total(crowded.tasks.map((t) => t.estimatedMinutes)), 90, 'the whole free time, with the reserve');
  assert.ok(crowded.tasks.every((t) => t.plannedUnits === 1), 'a short session still counts as that day');
  assert.equal(crowded.unscheduledItems.length, 0);
  assert.deepEqual(crowded.validationViolations, []);
});

test('only a day without 15 free minutes leaves a daily session out, and it says so', () => {
  const result = plan([habit('book', 30), habit('video', 60, { priority: 'critical' })], {
    datesToPlan: [TODAY],
    blockedWindows: [{ dayDate: TODAY, startTime: '08:10', endTime: '23:30', title: 'Event' }],
  } as Partial<DistributionEngineRequest>);
  assert.deepEqual(result.tasks.map((t) => [t.targetId, t.estimatedMinutes]), [['video', 20]]);
  assert.deepEqual(result.unscheduledItems.map((u) => [u.title, u.reasonCode]), [['Goal book', 'REQUIRED_RECURRENCE_CAPACITY_CONFLICT']]);
});

test('an emergency on the time of daily work moves that work to the nearest free time of the same day', () => {
  const emergency = task({ id: 'emergency', title: 'Emergency', locked: true, scheduledTime: '20:00', estimatedMinutes: 90 });
  const targets = [habit('video', 60, { dailyTime: '20:00' }), habit('book', 30, { dailyTime: '21:30' })];
  const result = plan(targets, { datesToPlan: DATES.slice(0, 2), existingTasks: [emergency], mode: 'rebalance' });
  const at = (id: string, dayDate: string) =>
    result.tasks.filter((t) => t.targetId === id && t.dayDate === dayDate).map((t) => [t.scheduledTime, t.estimatedMinutes]);

  assert.deepEqual(at('video', DATES[0]), [['19:00', 60]]);
  assert.deepEqual(at('book', DATES[0]), [['21:30', 30]], 'work with a free time of its own stays there');
  assert.deepEqual(at('video', DATES[1]), [['20:00', 60]], 'the next day is as always');
  assert.ok(!result.replacedTaskIds.includes('emergency'));
  assert.deepEqual(result.validationViolations, []);
});

test('an emergency on a full day: daily work stays, work with a target date goes to other days', () => {
  const evening = { dayDate: TODAY, startTime: '07:50', endTime: '19:00', title: 'Event' };
  const targets = [
    habit('video', 60),
    makeTarget('cpp', { unitLabel: 'hours', totalUnits: 13, schedulingPreferences: applyDeadlineGoal(undefined, { targetDate: DATES[12], sessionMinutes: 60 }) }),
  ];
  const blocked = { blockedWindows: [evening] } as Partial<DistributionEngineRequest>;
  const calm = plan(targets, blocked);
  assert.ok(daysOf(calm, 'cpp').includes(TODAY));

  const emergency = task({ id: 'emergency', title: 'Emergency', locked: true, scheduledTime: '19:30', estimatedMinutes: 150 });
  const after = plan(targets, { ...blocked, existingTasks: [...saved(calm), emergency], mode: 'rebalance' });
  assert.deepEqual(daysOf(after, 'video'), DATES);
  assert.ok(!daysOf(after, 'cpp').includes(TODAY));
  assert.equal(unitsOf(after, 'cpp'), 13, 'nothing is lost');
  assertNoOverlap(after, [{ dayDate: TODAY, start: '07:50', end: '19:00' }, { dayDate: TODAY, start: '19:30', end: '22:00' }]);
});

test('ten daily targets stay on every day, also with classes and a five-hour emergency', () => {
  const ten = Array.from({ length: 10 }, (_, i) =>
    habit(`daily${i}`, 60, {
      dailyTime: i === 0 ? '20:00' : undefined,
      priority: ['critical', 'high', 'medium', 'low'][i % 4],
    })
  );
  // This Monday only 06:50-08:30 and 22:00-23:00 are free: ten sessions of 15 minutes fit.
  const monday = '2026-12-21';
  const emergency = task({ id: 'emergency', title: 'Emergency', dayDate: monday, locked: true, scheduledTime: '17:00', estimatedMinutes: 300 });
  const result = plan(ten, { classRoutines: [classOn(1, '08:30', '17:00')], existingTasks: [emergency], mode: 'rebalance' });

  for (const target of ten) assert.deepEqual(daysOf(result, target.id), DATES, target.id);
  assert.deepEqual(result.tasks.filter((t) => t.dayDate === monday).map((t) => t.estimatedMinutes), Array(10).fill(15));
  assert.equal(result.unscheduledItems.length, 0);
  assert.deepEqual(result.validationViolations, []);
  assertNoOverlap(result, [
    { dayDate: monday, start: '08:30', end: '22:00' },
    { dayDate: '2026-12-28', start: '08:30', end: '17:00' },
  ]);
});

test('a one-time appointment is never moved from its time', () => {
  const lunch = task({ id: 'lunch', title: 'Lunch with a client', scheduledTime: '13:00', flexibility: 'fixed' } as Partial<DistributionTaskInput>);
  const emergency = task({ id: 'emergency', title: 'Emergency', locked: true, scheduledTime: '13:00' });
  const result = plan([], { datesToPlan: [TODAY], existingTasks: [lunch, emergency] });
  assert.equal(result.tasks.length, 0);
  assert.equal(result.unscheduledItems.length, 1);
  assert.ok(!result.replacedTaskIds.includes('lunch'), 'Apply must not remove it');
});

test('a task that already has its day and time keeps them when the days are planned again', () => {
  const own = [
    task({ id: 'dentist', dayDate: '2026-12-23', scheduledTime: '16:00', flexibility: 'fixed' }),
    task({ id: 'call', dayDate: '2026-12-24', scheduledTime: '18:00', estimatedMinutes: 90, priority: 'low' }),
    task({ id: 'report', scheduledTime: '15:00' }),
  ];
  const result = plan([habit('video', 60, { dailyTime: '20:00' }), habit('book', 30)], { existingTasks: own });
  assert.deepEqual(placesOf(result, 'dentist'), ['2026-12-23 16:00 60']);
  assert.deepEqual(placesOf(result, 'call'), ['2026-12-24 18:00 90']);
  assert.deepEqual(placesOf(result, 'report'), [`${TODAY} 15:00 60`]);
  assert.deepEqual(daysOf(result, 'video'), DATES);
  assert.deepEqual(result.validationViolations, []);
});

test('a task that loses its time gets the nearest free one, and on a full day the next day', () => {
  const report = task({ id: 'report', scheduledTime: '15:00' });
  const call = task({ id: 'call', scheduledTime: '17:30' });
  const emergency = (scheduledTime: string, estimatedMinutes: number) =>
    task({ id: `emergency-${scheduledTime}`, locked: true, scheduledTime, estimatedMinutes });

  const result = plan([], { existingTasks: [report, call, emergency('15:00', 120)] });
  assert.deepEqual(placesOf(result, 'report'), [`${TODAY} 14:00 60`]);
  assert.deepEqual(placesOf(result, 'call'), [`${TODAY} 17:30 60`]);

  // At 14:30 the time before the emergency is too short, and 17:30 belongs to the call.
  const later = plan([], { existingTasks: [report, call, emergency('15:00', 120)], elapsedTodayMinutes: toMin('14:30') });
  assert.deepEqual(placesOf(later, 'report'), [`${TODAY} 18:30 60`]);
  assert.deepEqual(placesOf(later, 'call'), [`${TODAY} 17:30 60`]);

  const fullDay = plan([], { existingTasks: [report, emergency('07:30', 480), emergency('15:30', 480)] });
  assert.deepEqual(placesOf(fullDay, 'report'), [`${DATES[1]} 15:00 60`]);
  for (const r of [result, later, fullDay]) assert.deepEqual(r.validationViolations, []);
});

test('an appointment comes before daily work, which is planned around it', () => {
  // This Monday only 06:50-08:30 and 22:00-23:00 are free.
  const monday = '2026-12-21';
  const meeting = task({ id: 'meeting', dayDate: monday, scheduledTime: '22:00', flexibility: 'fixed', priority: 'low' });
  const daily = [habit('video', 60, { dailyTime: '22:00' }), ...['a', 'b', 'c', 'd'].map((id) => habit(id, 60))];
  const result = plan(daily, { classRoutines: [classOn(1, '08:30', '22:00')], existingTasks: [meeting] });

  assert.deepEqual(placesOf(result, 'meeting'), [`${monday} 22:00 60`]);
  for (const target of daily) assert.deepEqual(daysOf(result, target.id), DATES, target.id);
  const sessions = result.tasks.filter((t) => t.dayDate === monday && t.targetId !== 'general');
  assert.deepEqual(sessions.map((t) => t.estimatedMinutes), [20, 20, 20, 20, 20]);
  assert.deepEqual(result.validationViolations, []);
  assertNoOverlap(result, [{ dayDate: monday, start: '08:30', end: '22:00' }]);
});

test('an appointment that has begun stays, and nothing else is planned on its time', () => {
  const meeting = task({ id: 'meeting', scheduledTime: '14:00', flexibility: 'fixed' });
  const result = plan([habit('book', 30)], { existingTasks: [meeting], elapsedTodayMinutes: toMin('14:10') });
  assert.ok(!result.replacedTaskIds.includes('meeting'));
  assert.equal(result.unscheduledItems.length, 0);
  assert.equal(result.tasks.find((t) => t.dayDate === TODAY)?.scheduledTime, '15:00');
});

test('nothing is planned in the part of today that is over', () => {
  const targets = [habit('video', 60, { dailyTime: '10:00' }), habit('book', 30)];
  const result = plan(targets, { elapsedTodayMinutes: toMin('14:10') });
  const today = result.tasks.filter((t) => t.dayDate === TODAY);
  assert.deepEqual(today.map((t) => t.targetId).sort(), ['book', 'video']);
  assert.ok(today.every((t) => toMin(t.scheduledTime!) >= toMin('14:10')));
  assert.ok(result.tasks.filter((t) => t.targetId === 'video' && t.dayDate > TODAY).every((t) => t.scheduledTime === '10:00'));

  // Ten minutes before the wind-down there is no room left today. The sessions of this morning stay,
  // to be marked done or missed.
  const late = plan(targets, { elapsedTodayMinutes: toMin('23:20'), existingTasks: saved(plan(targets)), mode: 'rebalance' });
  assert.deepEqual(late.tasks.filter((t) => t.dayDate === TODAY), []);
  const kept = saved(plan(targets)).filter((t) => !late.replacedTaskIds.includes(t.id));
  assert.deepEqual(kept.map((t) => [t.dayDate, t.targetId]).sort(), [[TODAY, 'book'], [TODAY, 'video']]);
  assert.deepEqual(daysOf(late, 'video'), DATES.slice(1));
});

test("a target's own plan counts, the days of its subcategory are only the default", () => {
  const weekdays = { subcategories: [subcategory('weekdays', 'selected_weekdays', [1, 2])] };
  const within = { environmentCategoryId: 'env_business', subcategoryId: 'weekdays' };
  const own = plan([{ ...habit('own', 30), ...within }, makeTarget('default', within)], weekdays);
  assert.deepEqual(daysOf(own, 'own'), DATES);
  assert.deepEqual([...new Set(daysOf(own, 'default'))], ['2026-12-21', '2026-12-22', '2026-12-28', '2026-12-29']);
});

test('renaming a target does not double its sessions', () => {
  for (const target of [
    habit('video', 60),
    makeTarget('cpp', { unitLabel: 'module', totalUnits: 47, schedulingPreferences: applyDeadlineGoal(undefined, { targetDate: DATES[12], sessionMinutes: 60 }) }),
  ]) {
    const existing = saved(plan([target]));
    const renamed = plan([{ ...target, title: 'A new name' }], { existingTasks: existing });
    assert.deepEqual(daysOf(renamed, target.id), DATES, target.id);
    assert.ok(renamed.tasks.every((t) => t.title === 'A new name'), target.id);
    assert.equal(renamed.replacedTaskIds.length, existing.length, target.id);
  }
});

test('every night has sleep, also between a bedtime after midnight and one in the evening', () => {
  // Friday and Saturday: 00:00-07:30, the other days: 23:30-06:30.
  const nights = expandSleepWindowsForDates({ dates: DATES, schedules: createDefaultSleepSchedule('u1') });
  for (const [dayDate, night] of nights) {
    const morning = night.protectedIntervals.filter((iv) => iv.kind === 'sleep' && iv.startMinutes === 0);
    assert.ok(morning.length > 0, `${dayDate} starts without sleep`);
  }
  const sunday = nights.get('2026-12-20')!;
  assert.deepEqual(sunday.freeAwakeIntervals.map((iv) => [iv.startTime, iv.endTime]), [['07:50', '23:00']]);
  assert.equal(nights.get('2026-12-19')!.freeAwakeIntervals.at(-1)!.endTime, '23:30');
});

test('a whole day counts all awake time outside classes, events and locked tasks', () => {
  const capacity = (overrides: Partial<Parameters<typeof computeDailyCapacitySchedule>[0]>) =>
    computeDailyCapacitySchedule({
      dates: ['2026-12-21'],
      availabilityMode: 'full_day',
      availableMinutes: 480,
      recoveryBufferMinutes: 0,
      sleepSchedules: createDefaultSleepSchedule('u1'),
      ...overrides,
    }).get('2026-12-21')!;
  // Monday, awake 06:50-23:00.
  const awake = 970;
  assert.equal(capacity({}).availableCapacityMinutes, awake);
  assert.equal(capacity({ classRoutines: [classOn(1, '09:00', '17:00')] }).availableCapacityMinutes, awake - 480);
  assert.equal(
    capacity({
      classRoutines: [classOn(1, '09:00', '17:00')],
      lockedTasks: [{ dayDate: '2026-12-21', scheduledTime: '16:30', estimatedMinutes: 60, locked: true }],
    }).availableCapacityMinutes,
    awake - 480 - 30,
    'a locked task inside a class is not counted twice'
  );
  assert.equal(capacity({ elapsedToday: { dayDate: '2026-12-21', minutes: toMin('20:00') } }).availableCapacityMinutes, 180);
  assert.equal(capacity({ dailyAvailabilityOverrides: { '2026-12-21': 60 } }).availableCapacityMinutes, 60);
  assert.equal(capacity({ dailyAvailabilityOverrides: { '2026-12-21': 0 } }).availableCapacityMinutes, 0);
  assert.equal(capacity({ availableMinutes: undefined }).availableCapacityMinutes, awake, 'no budget is needed');
});

test('session lengths: lower priorities give time first, equal ones share the cut', () => {
  const s = (minutes: number, priority: 'critical' | 'high' | 'medium' | 'low' = 'high') => ({ minutes, priority });
  assert.deepEqual(fitRequiredSessions([s(60), s(30)], 90), [60, 30]);
  assert.deepEqual(fitRequiredSessions([s(60), s(60, 'low')], 90), [60, 30]);
  assert.deepEqual(fitRequiredSessions([s(60), s(60)], 90), [45, 45]);
  assert.deepEqual(fitRequiredSessions([s(60), s(10)], 30), [20, 10]);
  assert.deepEqual(fitRequiredSessions([s(60), s(60), s(60, 'critical')], 30), [15, null, 15]);
  assert.deepEqual(fitRequiredSessions([s(60)], 10), [null]);
  for (let free = 45; free <= 240; free += 5) {
    const lengths = fitRequiredSessions([s(120, 'critical'), s(60), s(60, 'low')], free) as number[];
    assert.equal(total(lengths), free, `${free} free minutes are used completely`);
    assert.ok(lengths.every((m) => m >= 15));
  }
  assert.equal(unitsAfterShortening(1, 'days', 0.25), 1);
  assert.equal(unitsAfterShortening(10, 'pages', 0.5), 5);
  assert.equal(unitsAfterShortening(2, 'hours', 0.25), 0.5);
  assert.equal(unitsAfterShortening(0, 'campaigns', 0.5), 0);
  assert.equal(unitsOfFirstPiece(4, 'module', 0.3), 1);
  assert.equal(unitsOfFirstPiece(1, 'video', 0.5), 0.5);
});
