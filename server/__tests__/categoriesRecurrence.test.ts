import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSeedEnvironmentCategories,
  createSeedSubcategories,
} from '../../shared/environments.ts';
import { computeCategorySubcategoryAnalytics } from '../../shared/executionHistory.ts';
import {
  doesDateMatchRecurrence,
  evaluateWeeklyFrequencyAllocation,
  formatRecurrenceSummary,
  getNextMatchingDates,
  isSubcategoryActiveOnDate,
  mergeRecurrenceWithPreferences,
  type SubcategoryEntity,
  validateRecurrenceConfig,
} from '../../shared/recurrenceEngine.ts';
import { resolveEffectivePreferences } from '../../shared/schedulingPreferences.ts';
import {
  proposeMoveToNextDay,
  validateCustomWorkloadPlacement,
  validateTaskSwap,
} from '../scheduling/manualControl.ts';
import { optimizeWeeklyWorkload } from '../scheduling/weeklyOptimizer.ts';

function makeSubcategory(
  overrides: Partial<SubcategoryEntity> & Pick<SubcategoryEntity, 'id' | 'categoryId' | 'name'>
): SubcategoryEntity {
  return {
    ownerId: 'u_test',
    slug: overrides.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    sortOrder: 1,
    recurrenceType: 'flexible',
    recurrenceConfig: {},
    status: 'active',
    ...overrides,
  };
}

test('Default seeds keep Fabricode & Tara strictly separate and assign presets to Tafseer, English Vocabulary, and Academic Study', () => {
  const categories = createSeedEnvironmentCategories('user_1');
  const subcategories = createSeedSubcategories('user_1', categories);

  const fabricode = subcategories.find(
    (s) => s.categoryId === 'env_business' && s.name === 'Fabricode'
  );
  const tara = subcategories.find(
    (s) => s.categoryId === 'env_business' && s.name === 'Tara'
  );
  assert.ok(fabricode, 'Fabricode subcategory seed should exist under env_business');
  assert.ok(tara, 'Tara subcategory seed should exist under env_business');
  assert.notEqual(fabricode.id, tara.id, 'Fabricode and Tara must remain distinct entities');

  const tafseer = subcategories.find((s) => s.name === 'Tafseer');
  const vocab = subcategories.find((s) => s.name === 'English Vocabulary');
  const academic = subcategories.find((s) => s.name === 'Academic Study');

  assert.equal(tafseer?.recurrenceType, 'odd_dates');
  assert.equal(vocab?.recurrenceType, 'daily');
  assert.equal(academic?.recurrenceType, 'selected_weekdays');
  assert.deepEqual(academic?.recurrenceConfig.weekdays, [0, 1, 2, 3, 4]);
});

test('Recurrence engine evaluates all 10 recurrence types and calendar edge cases (Feb 28/29 leap year, month/year transitions, exclusions)', () => {
  // 1. Daily
  assert.equal(
    doesDateMatchRecurrence({ recurrenceType: 'daily', dayDate: '2027-02-28' }).matches,
    true
  );

  // 2. Alternate Days (across non-leap Feb 28 -> Mar 1 and leap year 2028-02-29)
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'alternate_days',
      recurrenceConfig: { startDate: '2027-02-26' },
      dayDate: '2027-02-28',
    }).matches,
    true
  );
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'alternate_days',
      recurrenceConfig: { startDate: '2027-02-26' },
      dayDate: '2027-03-01', // 3 days later -> off day
    }).matches,
    false
  );
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'alternate_days',
      recurrenceConfig: { startDate: '2028-02-27' },
      dayDate: '2028-02-29', // leap day (2 days after Feb 27)
    }).matches,
    true
  );

  // 3. Odd Dates & 4. Even Dates (including Jan 31 -> Feb 1, Feb 29 leap day, Dec 31 -> Jan 1)
  assert.equal(
    doesDateMatchRecurrence({ recurrenceType: 'odd_dates', dayDate: '2027-01-31' }).matches,
    true
  );
  assert.equal(
    doesDateMatchRecurrence({ recurrenceType: 'odd_dates', dayDate: '2027-02-01' }).matches,
    true
  );
  assert.equal(
    doesDateMatchRecurrence({ recurrenceType: 'even_dates', dayDate: '2027-02-28' }).matches,
    true
  );
  assert.equal(
    doesDateMatchRecurrence({ recurrenceType: 'odd_dates', dayDate: '2028-02-29' }).matches,
    true
  );
  assert.equal(
    doesDateMatchRecurrence({ recurrenceType: 'even_dates', dayDate: '2028-02-29' }).matches,
    false
  );
  assert.equal(
    doesDateMatchRecurrence({ recurrenceType: 'odd_dates', dayDate: '2027-12-31' }).matches,
    true
  );
  assert.equal(
    doesDateMatchRecurrence({ recurrenceType: 'odd_dates', dayDate: '2028-01-01' }).matches,
    true
  );

  // 5. Selected Weekdays (2026-11-23 is Monday = 1, 2026-11-24 is Tuesday = 2)
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'selected_weekdays',
      recurrenceConfig: { weekdays: [1, 3, 5] },
      dayDate: '2026-11-23',
    }).matches,
    true
  );
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'selected_weekdays',
      recurrenceConfig: { weekdays: [1, 3, 5] },
      dayDate: '2026-11-24',
    }).matches,
    false
  );

  // 6. Weekly Frequency
  const freqEval = evaluateWeeklyFrequencyAllocation({
    datesInWeek: [
      '2026-11-22',
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
    ],
    sessionsPerWeek: 3,
    preferredWeekdays: [1, 3, 5],
    existingScheduledDates: ['2026-11-23'],
  });
  assert.equal(freqEval.scheduledCount, 1);
  assert.equal(freqEval.remainingNeeded, 2);
  assert.deepEqual(freqEval.candidateDates, ['2026-11-25', '2026-11-27']);

  // 7. Custom Interval (Every 3 days)
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'custom_interval',
      recurrenceConfig: { intervalDays: 3, startDate: '2026-11-20' },
      dayDate: '2026-11-23',
    }).matches,
    true
  );
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'custom_interval',
      recurrenceConfig: { intervalDays: 3, startDate: '2026-11-20' },
      dayDate: '2026-11-24',
    }).matches,
    false
  );

  // 8. Specific Dates + Exclusions
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'specific_dates',
      recurrenceConfig: {
        specificDates: ['2026-11-24', '2026-11-29'],
        excludedDates: ['2026-11-24'],
      },
      dayDate: '2026-11-24',
    }).matches,
    false
  );
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'specific_dates',
      recurrenceConfig: { specificDates: ['2026-11-24', '2026-11-29'] },
      dayDate: '2026-11-29',
    }).matches,
    true
  );

  // 9. Flexible
  assert.equal(
    doesDateMatchRecurrence({ recurrenceType: 'flexible', dayDate: '2026-11-24' }).matches,
    true
  );

  // 10. Custom Rule: monthly_dates, nth_weekday_of_month, rrule_like
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'custom_rule',
      recurrenceConfig: { customRule: { kind: 'monthly_dates', daysOfMonth: [1, 15, 30] } },
      dayDate: '2026-11-15',
    }).matches,
    true
  );
  // 2026-11-26 is the 4th Thursday (dow=4) of Nov 2026
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'custom_rule',
      recurrenceConfig: { customRule: { kind: 'nth_weekday_of_month', weekday: 4, nth: 4 } },
      dayDate: '2026-11-26',
    }).matches,
    true
  );
  assert.equal(
    doesDateMatchRecurrence({
      recurrenceType: 'custom_rule',
      recurrenceConfig: { customRule: { kind: 'rrule_like', expression: 'FREQ=MONTHLY;BYDAY=MO,WE' } },
      dayDate: '2026-11-23', // Monday
    }).matches,
    true
  );

  // Next matching dates & boundary end-date checks
  const nextOdd = getNextMatchingDates({
    recurrenceType: 'odd_dates',
    fromDate: '2028-02-28',
    count: 3,
    endDate: '2028-03-04',
  });
  assert.deepEqual(nextOdd, ['2028-02-29', '2028-03-01', '2028-03-03']);

  const ended = isSubcategoryActiveOnDate(
    { status: 'active', startDate: '2026-11-01', endDate: '2026-11-20' },
    '2026-11-21'
  );
  assert.equal(ended.active, false);
  assert.equal(ended.reasonCode, 'SUBCATEGORY_END_DATE_REACHED');
});

test('validateRecurrenceConfig catches invalid configurations cleanly', () => {
  const badRange = validateRecurrenceConfig(
    'daily',
    {},
    { startDate: '2026-11-25', endDate: '2026-11-20' }
  );
  assert.equal(badRange.valid, false);

  const emptyWeekdays = validateRecurrenceConfig('selected_weekdays', { weekdays: [] });
  assert.equal(emptyWeekdays.valid, false);

  const badFreq = validateRecurrenceConfig('weekly_frequency', { sessionsPerWeek: 9 });
  assert.equal(badFreq.valid, false);

  const badInterval = validateRecurrenceConfig('custom_interval', { intervalDays: 0 });
  assert.equal(badInterval.valid, false);

  const emptySpecDates = validateRecurrenceConfig('specific_dates', { specificDates: [] });
  assert.equal(emptySpecDates.valid, false);

  const emptyCustom = validateRecurrenceConfig('custom_rule', {});
  assert.equal(emptyCustom.valid, false);
});

test('5-tier Preference Inheritance: category -> subcategory -> target -> task override -> fallback', () => {
  const categoryPrefs = {
    preferredTimeWindows: ['afternoon' as const],
    minSessionMinutes: 25,
    maxSessionMinutes: 90,
  };
  const sub = makeSubcategory({
    id: 'sub_tafseer',
    categoryId: 'env_reading',
    name: 'Tafseer',
    recurrenceType: 'odd_dates',
    schedulingPreferences: {
      preferredTimeWindows: ['early_morning', 'morning'],
      timeFlexibility: 'preferred_time',
    },
  });
  const subPrefs = mergeRecurrenceWithPreferences(sub.schedulingPreferences, sub);

  // No target override -> provenance is subcategory_default while inheriting category min/max bounds
  const fromSubcategory = resolveEffectivePreferences({
    categoryPreferences: categoryPrefs,
    subcategoryPreferences: subPrefs,
  });
  assert.deepEqual(fromSubcategory.effective.preferredTimeWindows, ['early_morning', 'morning']);
  assert.equal(fromSubcategory.effective.minSessionMinutes, 25);
  assert.equal(fromSubcategory.provenance, 'subcategory_default');
  assert.ok(fromSubcategory.resolvedTiers.includes('category_default'));
  assert.ok(fromSubcategory.resolvedTiers.includes('subcategory_default'));

  // Target inherited (partial target prefs without target_explicit marker)
  const inherited = resolveEffectivePreferences({
    categoryPreferences: categoryPrefs,
    subcategoryPreferences: subPrefs,
    targetPreferences: { workFrequency: 'flexible' },
  });
  assert.deepEqual(inherited.effective.preferredTimeWindows, ['early_morning', 'morning']);
  assert.equal(inherited.effective.minSessionMinutes, 25);
  assert.equal(inherited.provenance, 'target_inherited');

  // Target explicit overrides subcategory window
  const targetOverride = resolveEffectivePreferences({
    categoryPreferences: categoryPrefs,
    subcategoryPreferences: subPrefs,
    targetPreferences: { preferredTimeWindows: ['evening'], preferenceSource: 'target_explicit' },
  });
  assert.deepEqual(targetOverride.effective.preferredTimeWindows, ['evening']);
  assert.equal(targetOverride.provenance, 'target_explicit');

  // Task explicit overrides target
  const taskOverride = resolveEffectivePreferences({
    categoryPreferences: categoryPrefs,
    subcategoryPreferences: subPrefs,
    targetPreferences: { preferredTimeWindows: ['evening'] },
    taskPreferences: { preferredTimeWindows: ['morning'], timeFlexibility: 'fixed_time' },
  });
  assert.deepEqual(taskOverride.effective.preferredTimeWindows, ['morning']);
  assert.equal(taskOverride.effective.timeFlexibility, 'fixed_time');
  assert.equal(taskOverride.provenance, 'task_explicit');
});

test('Weekly Optimizer enforces recurrence rules, weekly_frequency cap, inactive/archived/ended diagnostics, and preserves completed/legacy tasks', () => {
  const categories = createSeedEnvironmentCategories('user_1');
  const subcategories: SubcategoryEntity[] = [
    makeSubcategory({
      id: 'sub_tafseer',
      categoryId: 'env_reading',
      name: 'Tafseer',
      recurrenceType: 'odd_dates',
      priority: 'high',
    }),
    makeSubcategory({
      id: 'sub_vocab',
      categoryId: 'env_personal_dev',
      name: 'English Vocabulary',
      recurrenceType: 'daily',
    }),
    makeSubcategory({
      id: 'sub_fabricode_mkt',
      categoryId: 'env_business',
      name: 'Fabricode',
      recurrenceType: 'alternate_days',
      startDate: '2026-11-23',
      recurrenceConfig: { startDate: '2026-11-23' },
    }),
    makeSubcategory({
      id: 'sub_tara_design',
      categoryId: 'env_business',
      name: 'Tara',
      recurrenceType: 'weekly_frequency',
      recurrenceConfig: { sessionsPerWeek: 2, weekdays: [2, 4] },
    }),
    makeSubcategory({
      id: 'sub_paused',
      categoryId: 'env_skills',
      name: 'Paused Side Project',
      recurrenceType: 'daily',
      status: 'inactive',
    }),
    makeSubcategory({
      id: 'sub_ended',
      categoryId: 'env_skills',
      name: 'Ended Bootcamp',
      recurrenceType: 'daily',
      endDate: '2026-11-22',
    }),
  ];

  // Week Sun 2026-11-22 .. Sat 2026-11-28 (planning from Mon Nov 23 to Fri Nov 27)
  const datesToPlan = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'];

  const result = optimizeWeeklyWorkload({
    proposedTasks: [
      // Tafseer proposed intentionally on EVEN date 2026-11-24 -> optimizer must move it to an odd date (23, 25, or 27)
      {
        id: 't_tafseer',
        targetId: 'tgt_tafseer',
        dayDate: '2026-11-24',
        title: 'Read Surah Kahf Tafseer',
        category: 'reading',
        environmentCategoryId: 'env_reading',
        subcategoryId: 'sub_tafseer',
        subcategory: 'Tafseer',
        plannedUnits: 10,
        unitLabel: 'pages',
        estimatedMinutes: 30,
        timeBlock: 'morning',
        splittable: false,
        aiRationale: 'Odd dates cadence',
      },
      // Tara Design has sessionsPerWeek: 2, and existingTasks already has 1 completed Tara task on 2026-11-22 (same Sun-Sat week).
      // Trying to schedule TWO new Tara tasks in the same week -> at most 1 allowed; the 2nd must be flagged & skipped/unscheduled!
      {
        id: 't_tara_1',
        targetId: 'tgt_tara',
        dayDate: '2026-11-24',
        title: 'Tara Winter Lookbook Sketches',
        category: 'business',
        environmentCategoryId: 'env_business',
        subcategoryId: 'sub_tara_design',
        subcategory: 'Tara',
        plannedUnits: 1,
        unitLabel: 'collection',
        estimatedMinutes: 45,
        timeBlock: 'afternoon',
        splittable: false,
        aiRationale: 'Tara weekly cap test 1',
      },
      {
        id: 't_tara_2',
        targetId: 'tgt_tara',
        dayDate: '2026-11-26',
        title: 'Tara Fabric Sample Review',
        category: 'business',
        environmentCategoryId: 'env_business',
        subcategoryId: 'sub_tara_design',
        subcategory: 'Tara',
        plannedUnits: 1,
        unitLabel: 'collection',
        estimatedMinutes: 45,
        timeBlock: 'afternoon',
        splittable: false,
        aiRationale: 'Tara weekly cap test 2 (exceeds 2x/wk)',
      },
      // Paused subcategory task -> must NOT be scheduled & emits SUBCATEGORY_INACTIVE
      {
        id: 't_paused',
        targetId: 'tgt_paused',
        dayDate: '2026-11-23',
        title: 'Paused Module Study',
        category: 'skills',
        environmentCategoryId: 'env_skills',
        subcategoryId: 'sub_paused',
        plannedUnits: 1,
        unitLabel: 'lessons',
        estimatedMinutes: 30,
        timeBlock: 'evening',
        aiRationale: '',
      },
      // Ended subcategory task -> must NOT be scheduled & emits SUBCATEGORY_END_DATE_REACHED
      {
        id: 't_ended',
        targetId: 'tgt_ended',
        dayDate: '2026-11-23',
        title: 'Expired Bootcamp Assignment',
        category: 'skills',
        environmentCategoryId: 'env_skills',
        subcategoryId: 'sub_ended',
        plannedUnits: 1,
        unitLabel: 'labs',
        estimatedMinutes: 30,
        timeBlock: 'evening',
        aiRationale: '',
      },
      // Legacy task with no subcategoryId -> still schedules normally!
      {
        id: 't_legacy',
        targetId: 'tgt_legacy',
        dayDate: '2026-11-24',
        title: 'Legacy Uncategorized Task',
        category: 'personal',
        plannedUnits: 1,
        unitLabel: 'task',
        estimatedMinutes: 25,
        timeBlock: 'morning',
        aiRationale: '',
      },
    ],
    datesToPlan,
    todayDate: '2026-11-23',
    monthKey: '2026-11',
    daysLeftInMonth: 8,
    availableMinutes: 180,
    environmentCategories: categories,
    subcategories,
    targets: [
      {
        id: 'tgt_tafseer',
        title: 'Complete Surah Kahf Tafseer',
        category: 'reading',
        environmentCategoryId: 'env_reading',
        subcategoryId: 'sub_tafseer',
        subcategory: 'Tafseer',
        priority: 'high',
        totalUnits: 60,
        completedUnits: 10,
      },
      {
        id: 'tgt_tara',
        title: 'Tara Autumn Launch',
        category: 'business',
        environmentCategoryId: 'env_business',
        subcategoryId: 'sub_tara_design',
        subcategory: 'Tara',
        priority: 'high',
        totalUnits: 5,
        completedUnits: 1,
      },
      {
        id: 'tgt_paused',
        title: 'Paused Goal',
        category: 'skills',
        environmentCategoryId: 'env_skills',
        subcategoryId: 'sub_paused',
        priority: 'medium',
        totalUnits: 5,
        completedUnits: 0,
      },
      {
        id: 'tgt_ended',
        title: 'Ended Goal',
        category: 'skills',
        environmentCategoryId: 'env_skills',
        subcategoryId: 'sub_ended',
        priority: 'medium',
        totalUnits: 5,
        completedUnits: 0,
      },
      {
        id: 'tgt_legacy',
        title: 'Legacy Goal',
        category: 'personal',
        priority: 'medium',
        totalUnits: 5,
        completedUnits: 0,
      },
    ],
    existingTasks: [
      // Completed Tara session earlier in the same Sun-Sat week (counts toward weekly_frequency = 2)
      {
        id: 'done_tara_sun',
        dayDate: '2026-11-22',
        title: 'Tara Sunday Moodboard (Done)',
        targetId: 'tgt_tara',
        category: 'business',
        environmentCategoryId: 'env_business',
        subcategoryId: 'sub_tara_design',
        subcategory: 'Tara',
        plannedUnits: 1,
        estimatedMinutes: 45,
        isDone: true,
        status: 'done',
      },
    ],
    externalBusyBlocks: [],
  });

  // Tafseer MUST land on an odd calendar date (23, 25, or 27)
  const scheduledTafseer = result.tasks.find((t) => t.title === 'Read Surah Kahf Tafseer');
  assert.ok(scheduledTafseer, 'Tafseer task should be scheduled on an odd date');
  const tafseerDom = Number(scheduledTafseer.dayDate.slice(-2));
  assert.equal(tafseerDom % 2, 1, `Expected odd date, got ${scheduledTafseer.dayDate}`);
  assert.equal(scheduledTafseer.subcategoryId, 'sub_tafseer');
  assert.ok(
    scheduledTafseer.scheduleExplanation?.appliedConstraints.some((c) => c.includes('Tafseer')),
    'Schedule explanation should record Subcategory & recurrence constraint'
  );

  // Tara should only schedule 1 new task (since 1 done + 1 new == 2/week max)
  const taraScheduledCount = result.tasks.filter((t) => t.subcategoryId === 'sub_tara_design').length;
  assert.equal(taraScheduledCount, 1, 'Weekly frequency cap (2x/wk) must count completed task');

  // Paused and Ended tasks must NOT be in result.tasks
  assert.equal(
    result.tasks.some((t) => t.subcategoryId === 'sub_paused'),
    false
  );
  assert.equal(
    result.tasks.some((t) => t.subcategoryId === 'sub_ended'),
    false
  );
  assert.ok(
    result.conflictDiagnostics.some((d) => d.reasonCode === 'SUBCATEGORY_INACTIVE'),
    'Expected SUBCATEGORY_INACTIVE conflict diagnostic'
  );
  assert.ok(
    result.conflictDiagnostics.some((d) => d.reasonCode === 'SUBCATEGORY_END_DATE_REACHED'),
    'Expected SUBCATEGORY_END_DATE_REACHED conflict diagnostic'
  );

  // Legacy uncategorized task remains supported
  assert.ok(result.tasks.some((t) => t.title === 'Legacy Uncategorized Task'));
});

test('Manual control warns on recurrence mismatches and proposes valid matching alternative dates', () => {
  const subcategories: SubcategoryEntity[] = [
    makeSubcategory({
      id: 'sub_tafseer',
      categoryId: 'env_reading',
      name: 'Tafseer',
      recurrenceType: 'odd_dates',
    }),
  ];

  // Placing an odd-dates Tafseer task on even date 2026-11-24 should fail recurrence check and suggest 2026-11-25
  const customCheck = validateCustomWorkloadPlacement({
    todayDate: '2026-11-23',
    dayDate: '2026-11-24',
    title: 'Extra Tafseer Session',
    estimatedMinutes: 30,
    environmentCategoryId: 'env_reading',
    subcategoryId: 'sub_tafseer',
    subcategory: 'Tafseer',
    subcategories,
    availableMinutes: 180,
    existingTasks: [],
  });
  assert.equal(customCheck.canScheduleDirectly, false);
  assert.ok(customCheck.recurrenceWarnings.length >= 1);
  assert.ok(customCheck.recurrenceWarnings[0].includes('2026-11-25'));
  assert.equal(customCheck.alternatives[0]?.suggestedDate, '2026-11-25');

  // Proposing Move Next Day from odd 2026-11-23 -> even 2026-11-24 should warn and recommend 2026-11-25
  const moveCheck = proposeMoveToNextDay({
    todayDate: '2026-11-23',
    taskId: 't_odd',
    subcategories,
    availableMinutes: 180,
    existingTasks: [
      {
        id: 't_odd',
        title: 'Tafseer Session',
        targetId: 'tgt_tafseer',
        dayDate: '2026-11-23',
        scheduledTime: '08:00',
        estimatedMinutes: 30,
        environmentCategoryId: 'env_reading',
        subcategoryId: 'sub_tafseer',
        subcategory: 'Tafseer',
      },
    ],
  });
  assert.equal(moveCheck.canMoveDirectly, false);
  assert.ok(moveCheck.recurrenceWarnings.length >= 1);
  assert.equal(moveCheck.alternativeDates[0]?.dayDate, '2026-11-25');

  // Swapping an odd-date task onto an even date warns cleanly
  const swapCheck = validateTaskSwap({
    todayDate: '2026-11-23',
    taskAId: 't_odd',
    taskBId: 't_even',
    subcategories,
    availableMinutes: 180,
    existingTasks: [
      {
        id: 't_odd',
        title: 'Tafseer Session',
        targetId: 'tgt_tafseer',
        dayDate: '2026-11-23',
        scheduledTime: '08:00',
        estimatedMinutes: 30,
        environmentCategoryId: 'env_reading',
        subcategoryId: 'sub_tafseer',
        subcategory: 'Tafseer',
      },
      {
        id: 't_even',
        title: 'Admin Review',
        targetId: 'tgt_personal',
        dayDate: '2026-11-24',
        scheduledTime: '10:00',
        estimatedMinutes: 30,
        environmentCategoryId: 'env_personal_dev',
      },
    ],
  });
  assert.equal(swapCheck.valid, false);
  assert.ok((swapCheck.recurrenceWarnings ?? []).length >= 1);
});

test('Execution analytics accurately rolls up category & subcategory metrics while keeping Fabricode and Tara separate', () => {
  const categories = createSeedEnvironmentCategories('user_1');
  const subcategories = createSeedSubcategories('user_1', categories);
  const fabricodeSub = subcategories.find((s) => s.name === 'Fabricode')!;
  const taraSub = subcategories.find((s) => s.name === 'Tara')!;

  const analytics = computeCategorySubcategoryAnalytics({
    todayDate: '2026-11-25',
    categories,
    subcategories,
    tasks: [
      {
        id: 't1',
        ownerId: 'u1',
        targetId: 'tgt_fab',
        monthKey: '2026-11',
        dayDate: '2026-11-23',
        title: 'Fabricode Merchandising Plan',
        category: 'business',
        environmentCategoryId: 'env_business',
        subcategoryId: fabricodeSub.id,
        subcategory: 'Fabricode',
        plannedUnits: 1,
        completedUnits: 1,
        unitLabel: 'task',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        isDone: true,
        status: 'done',
        aiRationale: '',
      },
      {
        id: 't2',
        ownerId: 'u1',
        targetId: 'tgt_tara',
        monthKey: '2026-11',
        dayDate: '2026-11-23',
        title: 'Tara Collection Moodboard',
        category: 'business',
        environmentCategoryId: 'env_business',
        subcategoryId: taraSub.id,
        subcategory: 'Tara',
        plannedUnits: 1,
        completedUnits: 0,
        unitLabel: 'task',
        estimatedMinutes: 45,
        timeBlock: 'afternoon',
        isDone: false,
        status: 'pending',
        aiRationale: '',
      },
    ],
    logs: [
      {
        id: 'log_1',
        ownerId: 'u1',
        taskId: 't1',
        targetId: 'tgt_fab',
        taskTitle: 'Fabricode Merchandising Plan',
        category: 'business',
        environmentCategoryId: 'env_business',
        subcategoryId: fabricodeSub.id,
        subcategoryName: 'Fabricode',
        dayDate: '2026-11-23',
        outcome: 'completed',
        plannedDurationMinutes: 60,
        actualDurationMinutes: 50,
        plannedUnits: 1,
        completedUnits: 1,
        unitLabel: 'task',
        scheduleRevision: 1,
        eventId: 'evt_1',
        createdAtIso: '2026-11-23T10:00:00Z',
      },
      {
        id: 'log_2',
        ownerId: 'u1',
        taskId: 't2',
        targetId: 'tgt_tara',
        taskTitle: 'Tara Collection Moodboard',
        category: 'business',
        environmentCategoryId: 'env_business',
        subcategoryId: taraSub.id,
        subcategoryName: 'Tara',
        dayDate: '2026-11-23',
        outcome: 'rescheduled',
        plannedDurationMinutes: 45,
        actualDurationMinutes: 0,
        plannedUnits: 1,
        completedUnits: 0,
        unitLabel: 'task',
        scheduleRevision: 1,
        eventId: 'evt_2',
        createdAtIso: '2026-11-23T16:00:00Z',
      },
    ],
  });

  const fabStats = analytics.bySubcategory.find((s) => s.subcategoryId === fabricodeSub.id);
  const taraStats = analytics.bySubcategory.find((s) => s.subcategoryId === taraSub.id);
  assert.ok(fabStats, 'Fabricode analytics must exist separately');
  assert.ok(taraStats, 'Tara analytics must exist separately');
  assert.equal(fabStats.completedCount, 1);
  assert.equal(fabStats.actualMinutes, 50);
  assert.equal(taraStats.completedCount, 0);
  assert.equal(taraStats.missedCount, 1); // 2026-11-23 < 2026-11-25 and not done
  assert.equal(taraStats.postponedCount, 1);

  const bizCat = analytics.byCategory.find((c) => c.categoryId === 'env_business');
  assert.ok(bizCat);
  assert.equal(bizCat.scheduledCount, 2);
  assert.equal(bizCat.completedCount, 1);
  assert.equal(bizCat.completionRatePercent, 50);

  // formatRecurrenceSummary produces clear human-readable strings
  assert.ok(formatRecurrenceSummary('odd_dates').includes('Odd calendar dates'));
});
