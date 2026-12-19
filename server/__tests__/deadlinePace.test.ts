import assert from 'node:assert/strict';
import test from 'node:test';
import { addDaysIso, applyDailyHabitGoal } from '../../shared/dailyHabitGoal.ts';
import { applyDeadlineGoal, checkDeadlineGoal, planDeadlinePace } from '../../shared/deadlinePace.ts';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import { validatePreferenceContradictions } from '../../shared/schedulingPreferences.ts';
import { runDeterministicDistribution } from '../distribution/orchestrator.ts';
import type { DistributionEngineRequest, DistributionTargetInput, DistributionTaskInput } from '../distribution/types.ts';

const sum = (values: number[]) => Number(values.reduce((a, b) => a + b, 0).toFixed(2));

test('work is spread evenly: many units every day, few units with gaps', () => {
  const pages = planDeadlinePace({ remainingUnits: 605, availableDays: 60, sessionMinutes: 30 });
  assert.equal(pages.length, 60);
  assert.equal(sum(pages.map((s) => s.units)), 605);
  assert.ok(pages.every((s) => (s.units === 10 || s.units === 11) && s.minutes === 30));

  const videos = planDeadlinePace({ remainingUnits: 4, availableDays: 20, sessionMinutes: 60 });
  assert.deepEqual(videos.map((s) => [s.dayIndex, s.units]), [[0, 1], [5, 1], [10, 1], [15, 1]]);
});

test('hours give the session length, and sessions grow when days run short', () => {
  const relaxed = planDeadlinePace({ remainingUnits: 10, availableDays: 100, sessionMinutes: 60, minutesPerUnit: 60 });
  assert.equal(relaxed.length, 10);
  assert.ok(relaxed.every((s) => s.minutes === 60));
  const tight = planDeadlinePace({ remainingUnits: 10, availableDays: 5, sessionMinutes: 60, minutesPerUnit: 60 });
  assert.ok(tight.length === 5 && tight.every((s) => s.minutes === 120 && s.units === 2));
  assert.deepEqual(planDeadlinePace({ remainingUnits: 0, availableDays: 5, sessionMinutes: 60 }), []);
  assert.deepEqual(planDeadlinePace({ remainingUnits: 5, availableDays: 0, sessionMinutes: 60 }), []);
});

test('a target-date goal is checked and replaces the fields of a daily goal', () => {
  const day = '2026-12-21';
  assert.equal(checkDeadlineGoal({ targetDate: '2027-02-30', sessionMinutes: 30 }, day), 'invalid_date');
  assert.equal(checkDeadlineGoal({ targetDate: '2026-12-20', sessionMinutes: 30 }, day), 'date_passed');
  assert.equal(checkDeadlineGoal({ targetDate: day, sessionMinutes: 5 }, day), 'invalid_minutes');
  assert.equal(checkDeadlineGoal({ targetDate: day, sessionMinutes: 45, dailyTime: '23:30' }, day), 'crosses_midnight');
  assert.equal(checkDeadlineGoal({ targetDate: day, sessionMinutes: 45, dailyTime: '20:00' }, day), null);

  const habit = applyDailyHabitGoal(undefined, { startDate: day, goalDays: 90, sessionMinutes: 60, dailyTime: '21:00' });
  const prefs = applyDeadlineGoal({ ...habit, excludedDays: [5] }, { targetDate: '2027-02-18', sessionMinutes: 30 });
  assert.deepEqual(prefs, {
    workFrequency: 'deadline_based',
    completionUrgency: 'must_finish_before_deadline',
    deadlineDate: '2027-02-18',
    minSessionMinutes: 30,
    maxSessionMinutes: 30,
    excludedDays: [5],
  });
  assert.deepEqual(validatePreferenceContradictions(prefs).filter((issue) => issue.severity === 'error'), []);
});

const WEEK = Array.from({ length: 7 }, (_, i) => addDaysIso('2026-12-21', i));

function makeTarget(id: string, overrides: Partial<DistributionTargetInput>): DistributionTargetInput {
  return { id, title: `Goal ${id}`, category: 'skills', unitLabel: 'pages', totalUnits: 600, completedUnits: 0, priority: 'high', startDate: WEEK[0], ...overrides };
}
const book = (overrides: Partial<DistributionTargetInput> = {}, goal = { targetDate: '2027-02-18', sessionMinutes: 30 }) =>
  makeTarget('book', { schedulingPreferences: applyDeadlineGoal(undefined, goal), ...overrides });
const anyTimeHabit = makeTarget('habit', {
  unitLabel: 'days',
  totalUnits: 365,
  schedulingPreferences: applyDailyHabitGoal(undefined, { startDate: WEEK[0], goalDays: 365, sessionMinutes: 30 }),
});

function plan(
  targets: DistributionTargetInput[],
  options: { existing?: DistributionTaskInput[]; today?: string; mode?: 'plan' | 'rebalance'; minutes?: number; dates?: string[] } = {}
) {
  const today = options.today ?? WEEK[0];
  return runDeterministicDistribution({
    horizon: 'week',
    mode: options.mode ?? 'plan',
    distributionMode: 'manual',
    todayDate: today,
    datesToPlan: options.dates ?? WEEK.filter((d) => d >= today),
    timeZone: 'Asia/Dhaka',
    availabilityMode: 'focus_budget',
    availableMinutes: options.minutes ?? 300,
    weekendMinutes: options.minutes ?? 300,
    weekendDays: [5, 6],
    recoveryBufferMinutes: 0,
    sleepSchedules: createDefaultSleepSchedule('u1'),
    existingTasks: options.existing ?? [],
    targets,
  } as DistributionEngineRequest);
}
type Plan = ReturnType<typeof plan>;
/** The plan as saved tasks, the way the next planning run receives them. */
const saved = (result: Plan): DistributionTaskInput[] =>
  result.tasks.map((task, i) => ({ ...task, id: `saved_${i}`, status: 'pending', isDone: false, completedUnits: 0 }) as unknown as DistributionTaskInput);
const days = (result: Plan) => result.tasks.map((t) => t.dayDate).sort();

test('600 pages in 60 days: 10 pages a day, not everything in the first week', () => {
  const result = plan([book()]);
  assert.deepEqual(days(result), WEEK);
  assert.ok(result.tasks.every((t) => t.plannedUnits === 10 && t.estimatedMinutes === 30));
  assert.equal(result.unscheduledItems.length, 0);
});

test('a fixed time is kept, excluded weekdays stay free and work stops at the target date', () => {
  const goal = { targetDate: WEEK[4], sessionMinutes: 45, dailyTime: '20:00' };
  const prefs = { ...applyDeadlineGoal(undefined, goal), excludedDays: [3] };
  const result = plan([book({ totalUnits: 40, schedulingPreferences: prefs })]);
  // 21-25 Dec without Wednesday the 23rd.
  assert.deepEqual(days(result), [WEEK[0], WEEK[1], WEEK[3], WEEK[4]]);
  assert.ok(result.tasks.every((t) => t.scheduledTime === '20:00' && t.plannedUnits === 10));
});

test('missed days are spread again over the days left', () => {
  const first = saved(plan([book({ totalUnits: 70 }, { targetDate: WEEK[6], sessionMinutes: 30 })]));
  assert.ok(first.every((t) => t.plannedUnits === 10));
  // Monday and Tuesday missed; on Wednesday 70 pages are left for 5 days.
  const later = plan([book({ totalUnits: 70 }, { targetDate: WEEK[6], sessionMinutes: 30 })], { existing: first, today: WEEK[2], mode: 'rebalance' });
  assert.deepEqual(days(later), WEEK.slice(2));
  assert.ok(later.tasks.every((t) => t.plannedUnits === 14));
  assert.equal(later.replacedTaskIds.length, 7);
});

test('planning again gives the same sessions and keeps each old task as the source of its day', () => {
  for (const target of [book(), anyTimeHabit]) {
    const existing = saved(plan([target]));
    const again = plan([target], { existing });
    assert.deepEqual(days(again), WEEK, target.id);
    assert.equal(again.unscheduledItems.length, 0, target.id);
    for (const task of again.tasks) {
      assert.equal(existing.find((t) => t.id === task.sourceTaskId)?.dayDate, task.dayDate);
    }
  }
});

test('a new target date or a new daily time applies to sessions that were already planned', () => {
  const sooner = plan([book({}, { targetDate: addDaysIso(WEEK[0], 29), sessionMinutes: 30 })], { existing: saved(plan([book()])) });
  assert.ok(sooner.tasks.length === 7 && sooner.tasks.every((t) => t.plannedUnits === 20));
  const at = (dailyTime: string) => ({ ...anyTimeHabit, schedulingPreferences: applyDailyHabitGoal(undefined, { startDate: WEEK[0], goalDays: 365, sessionMinutes: 30, dailyTime }) });
  const moved = plan([at('20:00')], { existing: saved(plan([at('21:00')])) });
  assert.ok(moved.tasks.length === 7 && moved.tasks.every((t) => t.scheduledTime === '20:00'));
});

test('a day that is done, locked or cancelled does not get a second session', () => {
  for (const target of [book(), anyTimeHabit]) {
    const existing = saved(plan([target]));
    Object.assign(existing[0], { isDone: true, status: 'done' });
    Object.assign(existing[1], { locked: true });
    Object.assign(existing[2], { status: 'cancelled' });
    assert.deepEqual(days(plan([target], { existing })), WEEK.slice(3), target.id);
  }
});

test('own tasks of the target keep their title and happen once', () => {
  for (const target of [book(), anyTimeHabit]) {
    const existing = saved(plan([target]));
    Object.assign(existing[2], { title: 'My own step' });
    const again = plan([target], { existing });
    assert.deepEqual(days(again), WEEK, target.id);
    assert.deepEqual(again.tasks.filter((t) => t.title === 'My own step').map((t) => t.dayDate), [existing[2].dayDate]);
  }
});

test('a missed habit day stays on its day, and the habit goes on', () => {
  const existing = saved(plan([anyTimeHabit]));
  const later = plan([anyTimeHabit], { existing, today: WEEK[2], mode: 'rebalance' });
  assert.deepEqual(days(later), WEEK.slice(2));
  const missed = existing.filter((t) => t.dayDate < WEEK[2]).map((t) => t.id);
  assert.ok(missed.length === 2 && missed.every((id) => !later.replacedTaskIds.includes(id)));
});

test('a full day moves the session; too little room fills the days and reports the rest', () => {
  const fullDay = { ...makeTarget('other', { unitLabel: 'days', totalUnits: 1 }), schedulingPreferences: applyDailyHabitGoal(undefined, { startDate: WEEK[0], goalDays: 1, sessionMinutes: 60 }) };
  const two = book({ totalUnits: 2 }, { targetDate: WEEK[6], sessionMinutes: 60 });
  const moved = plan([fullDay, two], { minutes: 60 });
  const bookDays = moved.tasks.filter((t) => t.targetId === 'book').map((t) => t.dayDate).sort();
  assert.equal(bookDays.length, 2);
  assert.ok(!bookDays.includes(WEEK[0]));

  const tight = plan([book({ unitLabel: 'hours', totalUnits: 14 }, { targetDate: WEEK[6], sessionMinutes: 60 })], { minutes: 60 });
  assert.deepEqual([...new Set(days(tight))], WEEK);
  assert.equal(sum(tight.tasks.map((t) => t.estimatedMinutes)), 7 * 60);
  assert.equal(sum(tight.unscheduledItems.map((u) => u.estimatedMinutes)), 7 * 60);
});

test('a target date that has passed is reported', () => {
  const result = plan([book({}, { targetDate: '2026-12-20', sessionMinutes: 30 })]);
  assert.equal(result.tasks.length, 0);
  assert.equal(result.unscheduledItems[0].reasonCode, 'DEADLINE_WINDOW_EXHAUSTED');
});
