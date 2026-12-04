import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkDeadlineDuringSleep,
  createDefaultSleepSchedule,
  expandSleepWindowsForDates,
  isTimeInSleepProtectedWindow,
  type SleepOverride,
} from '../../shared/sleepSchedule.ts';
import {
  createSeedEnvironmentCategories,
  inferEnvironmentIdForTask,
} from '../../shared/environments.ts';
import { validateAndResolveSchedule } from '../scheduling/validator.ts';

test('Sleep Schedule: overnight midnight carryover protects early morning hours on D+1 and respects date overrides', () => {
  const schedules = createDefaultSleepSchedule('user-1');
  // Monday 2026-11-16 (dow=1) sleeps 23:30 -> Tuesday 2026-11-17 06:30 + 20m wakePrep (to 06:50)
  // Plus Tuesday night sleeps 23:30 with 30m windDown starting at 23:00
  const overrides: SleepOverride[] = [
    {
      id: 'ov-rest',
      ownerId: 'user-1',
      date: '2026-11-18', // Wed override: sleep 01:00 -> 09:00, rest day
      sleepStartHHMM: '01:00',
      wakeUpHHMM: '09:00',
      windDownMinutes: 30,
      wakePrepMinutes: 30,
      isRestDay: true,
      note: 'Recovery after marathon launch',
    },
  ];

  const summaries = expandSleepWindowsForDates({
    dates: ['2026-11-16', '2026-11-17', '2026-11-18'],
    schedules,
    overrides,
  });

  // 00:30 on Tue 2026-11-17 is protected by Monday night's sleep carryover
  const earlyTue = isTimeInSleepProtectedWindow({
    dayDate: '2026-11-17',
    startTime: '00:30',
    durationMinutes: 45,
    sleepSummaries: summaries,
  });
  assert.equal(earlyTue.blocked, true);
  assert.equal(earlyTue.matchingInterval?.kind, 'sleep');

  // 06:35 on Tue is inside wake_prep (06:30..06:50)
  const wakePrepTue = isTimeInSleepProtectedWindow({
    dayDate: '2026-11-17',
    startTime: '06:35',
    durationMinutes: 15,
    sleepSummaries: summaries,
  });
  assert.equal(wakePrepTue.blocked, true);
  assert.equal(wakePrepTue.matchingInterval?.kind, 'wake_prep');

  // 07:00 on Tue is cleanly awake
  const awakeTue = isTimeInSleepProtectedWindow({
    dayDate: '2026-11-17',
    startTime: '07:00',
    durationMinutes: 60,
    sleepSummaries: summaries,
  });
  assert.equal(awakeTue.blocked, false);

  // 23:10 on Tue falls inside wind_down (23:00..23:30)
  const windDownTue = isTimeInSleepProtectedWindow({
    dayDate: '2026-11-17',
    startTime: '23:10',
    durationMinutes: 20,
    sleepSummaries: summaries,
  });
  assert.equal(windDownTue.blocked, true);

  // Wednesday override check
  const wedSummary = summaries.get('2026-11-18')!;
  assert.equal(wedSummary.hasOverride, true);
  assert.equal(wedSummary.isRestDay, true);
  assert.equal(wedSummary.warnings.length > 0, true);
});

test('Sleep Schedule: checkDeadlineDuringSleep and optimizer warn when task deadline falls during sleep', () => {
  const schedules = createDefaultSleepSchedule('user-1');
  const summaries = expandSleepWindowsForDates({
    dates: ['2026-11-17'],
    schedules,
    overrides: [],
  });

  const warningCheck = checkDeadlineDuringSleep({
    dueDate: '2026-11-17',
    dueTimeHHMM: '02:00',
    sleepSummaries: summaries,
  });
  assert.equal(warningCheck.duringSleep, true);
  assert.ok(warningCheck.message?.includes('Sleep Schedule'));

  const resolved = validateAndResolveSchedule({
    proposedTasks: [
      {
        targetId: 't1',
        dayDate: '2026-11-17',
        title: 'Submit midnight assignment before sleep',
        category: 'skills',
        environmentCategoryId: 'env_education',
        plannedUnits: 1,
        unitLabel: 'submission',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        scheduledTime: '02:00', // Conflicts with sleep! Validator must move to awake hour!
        dueDate: '2026-11-17',
        dueTimeHHMM: '02:00',
        aiRationale: 'Assignment prep.',
      },
    ],
    datesToPlan: ['2026-11-17'],
    todayDate: '2026-11-17',
    monthKey: '2026-11',
    daysLeftInMonth: 14,
    availableMinutes: 240,
    weekendMinutes: 240,
    sleepSchedules: schedules,
    existingTasks: [],
    externalBusyBlocks: [],
    targets: [
      {
        id: 't1',
        title: 'Coursework',
        category: 'skills',
        unitLabel: 'submission',
        totalUnits: 1,
        completedUnits: 0,
        priority: 'high',
        dueDate: '2026-11-17',
        dueTimeHHMM: '02:00',
      },
    ],
  });

  assert.equal(resolved.tasks.length, 1);
  // Scheduled outside sleep (after 06:50 wakePrep)
  assert.equal(resolved.tasks[0].scheduledTime! >= '06:50', true);
  assert.equal(resolved.weeklySummary.deadlineInSleepWarnings.length > 0, true);
});

test('Environments & Context Clustering: infers environment IDs, groups same-environment blocks, and inserts transition/recovery breaks', () => {
  const envs = createSeedEnvironmentCategories('user-1');
  assert.equal(envs.length >= 9, true);
  assert.equal(
    inferEnvironmentIdForTask({ title: 'Refactor React TypeScript API route' }),
    'env_technology'
  );
  assert.equal(
    inferEnvironmentIdForTask({ title: 'Fabricode winter collection campaign brief' }),
    'env_business'
  );

  const schedules = createDefaultSleepSchedule('user-1');
  const resolved = validateAndResolveSchedule({
    proposedTasks: [
      {
        targetId: 't_edu',
        dayDate: '2026-11-17',
        title: 'Algorithms Lecture Notes',
        category: 'skills',
        environmentCategoryId: 'env_education',
        plannedUnits: 1,
        unitLabel: 'module',
        estimatedMinutes: 50,
        timeBlock: 'morning',
        priority: 'high',
        aiRationale: '',
      },
      {
        targetId: 't_biz',
        dayDate: '2026-11-17',
        title: 'Tara Pricing Review',
        category: 'business',
        environmentCategoryId: 'env_business',
        plannedUnits: 1,
        unitLabel: 'review',
        estimatedMinutes: 45,
        timeBlock: 'morning',
        priority: 'high',
        aiRationale: '',
      },
      {
        targetId: 't_edu',
        dayDate: '2026-11-17',
        title: 'Algorithms Problem Set',
        category: 'skills',
        environmentCategoryId: 'env_education',
        plannedUnits: 1,
        unitLabel: 'set',
        estimatedMinutes: 50,
        timeBlock: 'morning',
        priority: 'high',
        aiRationale: '',
      },
    ],
    datesToPlan: ['2026-11-17'],
    todayDate: '2026-11-17',
    monthKey: '2026-11',
    daysLeftInMonth: 14,
    availableMinutes: 300,
    weekendMinutes: 300,
    sleepSchedules: schedules,
    environmentCategories: envs,
    existingTasks: [],
    externalBusyBlocks: [],
    targets: [
      {
        id: 't_edu',
        title: 'University',
        category: 'skills',
        environmentCategoryId: 'env_education',
        unitLabel: 'module',
        totalUnits: 5,
        completedUnits: 0,
        priority: 'high',
      },
      {
        id: 't_biz',
        title: 'Tara Operations',
        category: 'business',
        environmentCategoryId: 'env_business',
        unitLabel: 'review',
        totalUnits: 5,
        completedUnits: 0,
        priority: 'high',
      },
    ],
  });

  assert.equal(resolved.tasks.length, 3);
  const dayBreakdown = resolved.weeklySummary.dailyBreakdown[0];
  assert.ok(dayBreakdown);
  assert.ok(dayBreakdown.contextBlocks.length >= 2);
  assert.ok(dayBreakdown.scheduledBreaks.length >= 1);
  assert.ok((dayBreakdown.environmentBreakdown.env_education ?? 0) >= 100);
  assert.ok((dayBreakdown.environmentBreakdown.env_business ?? 0) >= 45);
});
