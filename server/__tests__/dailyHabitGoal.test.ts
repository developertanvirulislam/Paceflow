import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addDaysIso,
  applyDailyHabitGoal,
  checkDailyHabitGoal,
  daysInclusive,
  goalEndDate,
  habitTimeRange,
  readDailyHabitGoal,
} from '../../shared/dailyHabitGoal.ts';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import { validatePreferenceContradictions } from '../../shared/schedulingPreferences.ts';
import { runDeterministicDistribution } from '../distribution/orchestrator.ts';
import { isSessionCountUnit } from '../distribution/sessionLengths.ts';
import type { DistributionEngineRequest, DistributionTargetInput } from '../distribution/types.ts';

test('goal dates count the start day: 120 days from 21 Dec ends on 19 Apr', () => {
  assert.equal(goalEndDate('2026-12-21', 120), '2027-04-19');
  assert.equal(goalEndDate('2026-12-21', 1), '2026-12-21');
  assert.equal(daysInclusive('2026-12-21', '2027-04-19'), 120);
  assert.equal(addDaysIso('2028-02-28', 1), '2028-02-29');
});

test('a daily time becomes a window that must end before midnight', () => {
  assert.deepEqual(habitTimeRange('21:00', 60), { startHHMM: '21:00', endHHMM: '22:00' });
  assert.equal(habitTimeRange('23:30', 45), null);
  assert.equal(habitTimeRange('7:00', 30), null);
  assert.equal(checkDailyHabitGoal({ startDate: '2026-12-21', goalDays: 120, sessionMinutes: 60, dailyTime: '23:30' }), 'crosses_midnight');
  assert.equal(checkDailyHabitGoal({ startDate: '2026-12-21', goalDays: 0, sessionMinutes: 60 }), 'invalid_days');
  assert.equal(checkDailyHabitGoal({ startDate: '2026-12-21', goalDays: 731, sessionMinutes: 60 }), 'invalid_days');
  assert.equal(checkDailyHabitGoal({ startDate: '2026-12-21', goalDays: 90, sessionMinutes: 10 }), 'invalid_minutes');
  assert.equal(checkDailyHabitGoal({ startDate: '2026-02-30', goalDays: 90, sessionMinutes: 30 }), 'invalid_start');
  assert.equal(checkDailyHabitGoal({ startDate: '2026-12-21', goalDays: 365, sessionMinutes: 30 }), null);
});

test('applying a habit goal sets daily, fixed time and one session a day, and reads back the same', () => {
  const prefs = applyDailyHabitGoal(
    { workFrequency: 'selected_days', selectedDays: [1, 3], excludedDays: [5], preferredTimeWindows: ['morning'] },
    { startDate: '2026-12-21', goalDays: 120, sessionMinutes: 60, dailyTime: '21:00' }
  );
  assert.equal(prefs.workFrequency, 'daily');
  assert.equal(prefs.mustHappenDaily, true);
  assert.equal(prefs.deadlineDate, '2027-04-19');
  assert.equal(prefs.timeFlexibility, 'fixed_time');
  assert.deepEqual(prefs.preferredTimeWindows, ['custom_range']);
  assert.deepEqual(prefs.customTimeRange, { startHHMM: '21:00', endHHMM: '22:00' });
  assert.equal(prefs.minSessionMinutes, 60);
  assert.equal(prefs.maxSessionMinutes, 60);
  assert.equal(prefs.maxSessionsPerDay, 1);
  assert.equal(prefs.selectedDays, undefined);
  assert.equal(prefs.excludedDays, undefined);
  assert.deepEqual(
    validatePreferenceContradictions(prefs).filter((issue) => issue.severity === 'error'),
    []
  );
  assert.deepEqual(readDailyHabitGoal(prefs, '2026-12-21'), {
    startDate: '2026-12-21',
    goalDays: 120,
    sessionMinutes: 60,
    dailyTime: '21:00',
  });
});

test('removing the daily time drops the fixed window but keeps other windows', () => {
  const fixed = applyDailyHabitGoal(undefined, { startDate: '2026-12-21', goalDays: 90, sessionMinutes: 45, dailyTime: '07:00' });
  const anyTime = applyDailyHabitGoal(
    { ...fixed, preferredTimeWindows: ['custom_range', 'evening'] },
    { startDate: '2026-12-21', goalDays: 90, sessionMinutes: 45 }
  );
  assert.equal(anyTime.timeFlexibility, undefined);
  assert.equal(anyTime.customTimeRange, undefined);
  assert.deepEqual(anyTime.preferredTimeWindows, ['evening']);
  assert.equal(readDailyHabitGoal(anyTime, '2026-12-21')?.dailyTime, undefined);
  assert.equal(readDailyHabitGoal({ workFrequency: 'flexible' }, '2026-12-21'), null);
  assert.equal(readDailyHabitGoal(anyTime, undefined), null);
});

test('day and session units count one unit per scheduled day', () => {
  for (const unit of ['day', 'Days', ' sessions ', 'দিন', 'সেশন']) assert.equal(isSessionCountUnit(unit), true, unit);
  for (const unit of ['pages', 'hours', 'daily pages', '']) assert.equal(isSessionCountUnit(unit), false, unit);
});

const WEEK = Array.from({ length: 7 }, (_, i) => `2026-12-${String(21 + i).padStart(2, '0')}`);

function habitTarget(
  id: string,
  goal: { startDate: string; goalDays: number; sessionMinutes: number; dailyTime?: string },
  overrides: Partial<DistributionTargetInput> = {}
): DistributionTargetInput {
  return {
    id,
    title: id,
    category: 'skills',
    unitLabel: 'days',
    totalUnits: goal.goalDays,
    completedUnits: 0,
    priority: 'high',
    startDate: goal.startDate,
    schedulingPreferences: applyDailyHabitGoal(undefined, goal),
    ...overrides,
  };
}

function plan(targets: DistributionTargetInput[]) {
  return runDeterministicDistribution({
    horizon: 'week',
    mode: 'plan',
    distributionMode: 'manual',
    todayDate: WEEK[0],
    datesToPlan: WEEK,
    timeZone: 'Asia/Dhaka',
    availabilityMode: 'focus_budget',
    availableMinutes: 300,
    weekendMinutes: 300,
    weekendDays: [5, 6],
    recoveryBufferMinutes: 0,
    sleepSchedules: createDefaultSleepSchedule('u1'),
    existingTasks: [],
    targets,
  } as DistributionEngineRequest);
}

function sessionsOf(result: ReturnType<typeof plan>, targetId: string) {
  return result.tasks
    .filter((task) => task.targetId === targetId)
    .map((task) => ({ day: task.dayDate, time: task.scheduledTime, minutes: task.estimatedMinutes, units: task.plannedUnits }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

test('a 120-day habit gets exactly one session every day at its fixed time, one day of progress each', () => {
  const result = plan([habitTarget('tgt_video', { startDate: WEEK[0], goalDays: 120, sessionMinutes: 60, dailyTime: '21:00' })]);
  assert.deepEqual(
    sessionsOf(result, 'tgt_video'),
    WEEK.map((day) => ({ day, time: '21:00', minutes: 60, units: 1 }))
  );
});

test('a habit starts on its start date and stops after its last goal day', () => {
  const result = plan([
    habitTarget('tgt_late', { startDate: WEEK[3], goalDays: 90, sessionMinutes: 45, dailyTime: '18:00' }),
    habitTarget('tgt_ends', { startDate: '2026-11-25', goalDays: 28, sessionMinutes: 30, dailyTime: '07:00' }),
  ]);
  assert.deepEqual(sessionsOf(result, 'tgt_late').map((s) => s.day), WEEK.slice(3));
  // 28 days from 25 Nov ends on 22 Dec.
  assert.deepEqual(sessionsOf(result, 'tgt_ends').map((s) => s.day), WEEK.slice(0, 2));
});

test('a habit with 3 days left gets 3 sessions, not a full week', () => {
  const result = plan([
    habitTarget('tgt_almost', { startDate: '2026-09-01', goalDays: 365, sessionMinutes: 30, dailyTime: '19:00' }, { completedUnits: 362 }),
  ]);
  assert.deepEqual(sessionsOf(result, 'tgt_almost').map((s) => s.day), WEEK.slice(0, 3));
});

test('targets in other units keep their per-session amounts', () => {
  const result = plan([
    habitTarget('tgt_pages', { startDate: WEEK[0], goalDays: 60, sessionMinutes: 45 }, { unitLabel: 'pages', totalUnits: 600 }),
  ]);
  const sessions = sessionsOf(result, 'tgt_pages');
  assert.equal(sessions.length, 7);
  assert.ok(sessions.every((s) => s.units > 1), 'pages per session stay based on time per page');
});
