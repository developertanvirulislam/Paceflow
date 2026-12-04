import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type ConflictReasonCode,
  resolveEffectivePreferences,
  sanitizeSchedulingPreferences,
  validatePreferenceContradictions,
} from '../../shared/schedulingPreferences.ts';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import {
  proposeMoveToNextDay,
  validateCustomWorkloadPlacement,
} from '../scheduling/manualControl.ts';
import { optimizeWeeklyWorkload } from '../scheduling/weeklyOptimizer.ts';

const WEEK_DATES = [
  '2026-11-16', // Mon (1)
  '2026-11-17', // Tue (2)
  '2026-11-18', // Wed (3)
  '2026-11-19', // Thu (4)
  '2026-11-20', // Fri (5)
  '2026-11-21', // Sat (6)
  '2026-11-22', // Sun (0)
];

test('Preference inheritance: resolves target_inherited, task_explicit, and reset back to target defaults', () => {
  const inherited = resolveEffectivePreferences({
    targetPreferences: {
      workFrequency: 'selected_days',
      selectedDays: [1, 3, 5],
      preferredTimeWindows: ['morning', 'afternoon'],
      timeFlexibility: 'preferred_time',
    },
  });
  assert.equal(inherited.provenance, 'target_inherited');
  assert.equal(inherited.hasExplicitTaskOverride, false);
  assert.deepEqual(inherited.effective.selectedDays, [1, 3, 5]);
  assert.deepEqual(inherited.effective.preferredTimeWindows, ['morning', 'afternoon']);

  const overridden = resolveEffectivePreferences({
    targetPreferences: {
      workFrequency: 'selected_days',
      selectedDays: [1, 3, 5],
      preferredTimeWindows: ['morning'],
    },
    taskPreferences: {
      preferredTimeWindows: ['evening'],
      timeFlexibility: 'fixed_time',
      preferenceSource: 'task_explicit',
    },
  });
  assert.equal(overridden.provenance, 'task_explicit');
  assert.equal(overridden.hasExplicitTaskOverride, true);
  assert.deepEqual(overridden.effective.preferredTimeWindows, ['evening']);
  assert.equal(overridden.effective.timeFlexibility, 'fixed_time');
  assert.deepEqual(overridden.effective.selectedDays, [1, 3, 5]);

  // Resetting task preferences restores target_inherited provenance cleanly
  const reset = resolveEffectivePreferences({
    targetPreferences: {
      workFrequency: 'selected_days',
      selectedDays: [1, 3, 5],
      preferredTimeWindows: ['morning'],
    },
    taskPreferences: sanitizeSchedulingPreferences(undefined),
  });
  assert.equal(reset.provenance, 'target_inherited');
  assert.equal(reset.hasExplicitTaskOverride, false);
  assert.deepEqual(reset.effective.preferredTimeWindows, ['morning']);
});

test('validatePreferenceContradictions detects impossible daily/excluded, min>max, custom range, and cyclic target order rules', () => {
  const dailyConflict = validatePreferenceContradictions({
    workFrequency: 'daily',
    excludedDays: [5],
  });
  assert.equal(dailyConflict.some((i) => i.code === 'daily_with_excluded_days' && i.severity === 'error'), true);

  const minMaxConflict = validatePreferenceContradictions({
    minSessionMinutes: 90,
    maxSessionMinutes: 45,
  });
  assert.equal(minMaxConflict.some((i) => i.code === 'min_exceeds_max_session' && i.severity === 'error'), true);

  const rangeConflict = validatePreferenceContradictions({
    preferredTimeWindows: ['custom_range'],
    customTimeRange: { startHHMM: '18:00', endHHMM: '17:00' },
  });
  assert.equal(rangeConflict.some((i) => i.code === 'invalid_custom_range' && i.severity === 'error'), true);

  const cycleIssues = validatePreferenceContradictions(
    { mustHappenBeforeTargetId: 'tgt_b' },
    {
      selfTargetId: 'tgt_a',
      otherTargets: [
        {
          id: 'tgt_b',
          title: 'Target B',
          schedulingPreferences: { mustHappenBeforeTargetId: 'tgt_a' },
        },
      ],
    }
  );
  assert.equal(cycleIssues.some((i) => i.code === 'target_order_cycle' && i.severity === 'error'), true);
});

test('Work frequency (selected_days & excludedDays) is strictly enforced during both placement and variance smoothing', () => {
  const result = optimizeWeeklyWorkload({
    proposedTasks: [
      { targetId: 'tgt_mwf', dayDate: '2026-11-17', title: 'Session 1', category: 'skills', plannedUnits: 1, unitLabel: 'mod', estimatedMinutes: 60, timeBlock: 'morning', aiRationale: '' },
      { targetId: 'tgt_mwf', dayDate: '2026-11-17', title: 'Session 2', category: 'skills', plannedUnits: 1, unitLabel: 'mod', estimatedMinutes: 60, timeBlock: 'morning', aiRationale: '' },
      { targetId: 'tgt_mwf', dayDate: '2026-11-17', title: 'Session 3', category: 'skills', plannedUnits: 1, unitLabel: 'mod', estimatedMinutes: 60, timeBlock: 'morning', aiRationale: '' },
    ],
    datesToPlan: WEEK_DATES,
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 15,
    availableMinutes: 240,
    targets: [
      {
        id: 'tgt_mwf',
        title: 'MWF Deep Study',
        category: 'skills',
        unitLabel: 'mod',
        totalUnits: 10,
        completedUnits: 0,
        priority: 'high',
        schedulingPreferences: {
          workFrequency: 'selected_days',
          selectedDays: [1, 3, 5], // Mon 16, Wed 18, Fri 20
          excludedDays: [2, 4],
        },
      },
    ],
    existingTasks: [],
    externalBusyBlocks: [],
  });

  assert.equal(result.tasks.length, 3);
  for (const t of result.tasks) {
    const dayNum = new Date(`${t.dayDate}T12:00:00Z`).getUTCDay();
    assert.equal([1, 3, 5].includes(dayNum), true, `Expected ${t.dayDate} to be Mon/Wed/Fri, got weekday ${dayNum}`);
    assert.ok(t.scheduleExplanation);
  }
});

test('Ordered preferredTimeWindows uses secondary fallback window and generates scheduleExplanation + requiredBreakMinutes', () => {
  const result = optimizeWeeklyWorkload({
    proposedTasks: [
      { targetId: 'tgt_read', dayDate: '2026-11-16', title: 'Primary Reading', category: 'reading', plannedUnits: 20, unitLabel: 'pages', estimatedMinutes: 45, timeBlock: 'morning', aiRationale: '' },
      { targetId: 'tgt_read', dayDate: '2026-11-16', title: 'Follow-up Notes', category: 'reading', plannedUnits: 10, unitLabel: 'pages', estimatedMinutes: 30, timeBlock: 'morning', aiRationale: '' },
    ],
    datesToPlan: ['2026-11-16'],
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 15,
    availableMinutes: 480,
    targets: [
      {
        id: 'tgt_read',
        title: 'Book Study',
        category: 'reading',
        unitLabel: 'pages',
        totalUnits: 100,
        completedUnits: 0,
        priority: 'high',
        schedulingPreferences: {
          preferredTimeWindows: ['morning', 'evening'],
          timeFlexibility: 'preferred_time',
          requiredBreakMinutes: 20,
        },
      },
    ],
    existingTasks: [],
    // Block entire morning (08:30–12:00) via Google Calendar
    externalBusyBlocks: [
      { dayDate: '2026-11-16', startTime: '08:30', endTime: '12:00', title: 'All-Morning Workshop', durationMinutes: 210 },
    ],
  });

  assert.equal(result.tasks.length, 2);
  const [first, second] = result.tasks;
  assert.equal(first.scheduledTime >= '17:00', true, `Expected evening fallback >= 17:00, got ${first.scheduledTime}`);
  assert.equal(first.scheduleExplanation?.preferenceMatch, 'fallback_window');

  // Second task must start at least first.end + 20m requiredBreakMinutes
  const toMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  };
  assert.equal(
    toMin(second.scheduledTime) >= toMin(first.scheduledTime) + first.estimatedMinutes + 20,
    true,
    `Expected >= 20m break between ${first.scheduledTime}+${first.estimatedMinutes}m and ${second.scheduledTime}`
  );
  assert.equal(
    result.conflictDiagnostics.some((d) => d.reasonCode === 'google_calendar_overlap'),
    true
  );
});

test('Target ordering (mustHappenBeforeTargetId) enforces same-day execution clock order', () => {
  const result = optimizeWeeklyWorkload({
    proposedTasks: [
      { targetId: 'tgt_second', dayDate: '2026-11-16', title: 'Write Summary', category: 'skills', plannedUnits: 1, unitLabel: 'doc', estimatedMinutes: 30, timeBlock: 'morning', aiRationale: '' },
      { targetId: 'tgt_first', dayDate: '2026-11-16', title: 'Read Source Material', category: 'reading', plannedUnits: 15, unitLabel: 'pages', estimatedMinutes: 45, timeBlock: 'morning', aiRationale: '' },
    ],
    datesToPlan: ['2026-11-16'],
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 15,
    availableMinutes: 240,
    targets: [
      {
        id: 'tgt_first',
        title: 'Prerequisite Research',
        category: 'reading',
        unitLabel: 'pages',
        totalUnits: 50,
        completedUnits: 0,
        priority: 'medium',
        schedulingPreferences: {
          mustHappenBeforeTargetId: 'tgt_second',
        },
      },
      {
        id: 'tgt_second',
        title: 'Dependent Summary',
        category: 'skills',
        unitLabel: 'doc',
        totalUnits: 5,
        completedUnits: 0,
        priority: 'critical',
      },
    ],
    existingTasks: [],
    externalBusyBlocks: [],
  });

  assert.equal(result.tasks.length, 2);
  const firstTask = result.tasks.find((t) => t.targetId === 'tgt_first')!;
  const secondTask = result.tasks.find((t) => t.targetId === 'tgt_second')!;
  assert.equal(
    firstTask.scheduledTime < secondTask.scheduledTime,
    true,
    `Expected prerequisite tgt_first (${firstTask.scheduledTime}) before tgt_second (${secondTask.scheduledTime})`
  );
});

test('Conflict diagnostics emit all 9 ConflictReasonCode categories accurately with actionable alternatives', () => {
  const seenCodes = new Set<ConflictReasonCode>();

  // 1. class_overlap + 4. fixed_time_unavailable / class overlap on fixed_time
  const classRes = optimizeWeeklyWorkload({
    proposedTasks: [
      {
        targetId: 'tgt_c',
        dayDate: '2026-11-16',
        title: 'Fixed Morning Lab',
        category: 'skills',
        plannedUnits: 1,
        unitLabel: 'lab',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        scheduledTime: '09:00',
        aiRationale: '',
        schedulingPreferences: {
          preferredTimeWindows: ['custom_range'],
          customTimeRange: { startHHMM: '09:00', endHHMM: '10:30' },
          timeFlexibility: 'fixed_time',
        },
      },
    ],
    datesToPlan: ['2026-11-16'],
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 10,
    availableMinutes: 300,
    targets: [{ id: 'tgt_c', title: 'Coursework', category: 'skills', totalUnits: 5, completedUnits: 0 }],
    existingTasks: [],
    externalBusyBlocks: [],
    classSessions: [
      {
        sessionKey: 'cls_1_2026-11-16',
        routineId: 'cls_1',
        courseCode: 'CSE310',
        courseName: 'Algorithms',
        date: '2026-11-16',
        dayOfWeek: 1,
        classStartTime: '09:00',
        classEndTime: '10:30',
        blockedStartTime: '08:45',
        blockedEndTime: '10:45',
        prepBufferMinutes: 15,
        travelBufferMinutes: 15,
        classDurationMinutes: 90,
        totalBlockedMinutes: 120,
        location: 'Room 302',
        status: 'scheduled',
        isModified: false,
        isExtra: false,
        isCancelled: false,
      },
    ],
  });
  assert.equal(classRes.tasks.length, 0, 'Fixed task blocked by class must NEVER silently move');
  assert.equal(classRes.unscheduledTasks.length, 1);
  for (const d of classRes.conflictDiagnostics) {
    seenCodes.add(d.reasonCode);
    assert.ok(d.alternatives.length > 0);
  }
  assert.equal(seenCodes.has('class_overlap'), true);

  // 2. sleep_protected_overlap + 3. google_calendar_overlap + 5. fixed_time_unavailable
  const sleepAndCalRes = optimizeWeeklyWorkload({
    proposedTasks: [
      {
        targetId: 'tgt_s',
        dayDate: '2026-11-16',
        title: 'Night Fixed Task',
        category: 'personal',
        plannedUnits: 1,
        unitLabel: 'step',
        estimatedMinutes: 45,
        timeBlock: 'evening',
        scheduledTime: '23:10',
        aiRationale: '',
        schedulingPreferences: {
          preferredTimeWindows: ['custom_range'],
          customTimeRange: { startHHMM: '23:10', endHHMM: '23:55' },
          timeFlexibility: 'fixed_time',
        },
      },
      {
        targetId: 'tgt_s',
        dayDate: '2026-11-16',
        title: 'GCal Blocked Fixed Task',
        category: 'personal',
        plannedUnits: 1,
        unitLabel: 'step',
        estimatedMinutes: 60,
        timeBlock: 'afternoon',
        scheduledTime: '14:00',
        aiRationale: '',
        schedulingPreferences: {
          preferredTimeWindows: ['custom_range'],
          customTimeRange: { startHHMM: '14:00', endHHMM: '15:00' },
          timeFlexibility: 'fixed_time',
        },
      },
      {
        targetId: 'tgt_s',
        dayDate: '2026-11-16',
        title: 'Task Occupied Fixed Slot',
        category: 'personal',
        plannedUnits: 1,
        unitLabel: 'step',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        scheduledTime: '10:00',
        aiRationale: '',
        schedulingPreferences: {
          preferredTimeWindows: ['custom_range'],
          customTimeRange: { startHHMM: '10:00', endHHMM: '11:00' },
          timeFlexibility: 'fixed_time',
        },
      },
    ],
    datesToPlan: ['2026-11-16'],
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 10,
    availableMinutes: 300,
    targets: [{ id: 'tgt_s', title: 'Schedule Items', category: 'personal', totalUnits: 5, completedUnits: 0 }],
    existingTasks: [
      {
        id: 'locked_morning',
        dayDate: '2026-11-16',
        title: 'Locked Morning Sync',
        targetId: 'tgt_s',
        plannedUnits: 1,
        estimatedMinutes: 60,
        scheduledTime: '10:00',
        isDone: false,
        locked: true,
      },
    ],
    externalBusyBlocks: [
      { dayDate: '2026-11-16', startTime: '14:00', endTime: '15:00', title: 'Client Call', durationMinutes: 60 },
    ],
    sleepSchedules: createDefaultSleepSchedule('u1'),
  });
  for (const d of sleepAndCalRes.conflictDiagnostics) seenCodes.add(d.reasonCode);
  assert.equal(seenCodes.has('sleep_protected_overlap'), true);
  assert.equal(seenCodes.has('google_calendar_overlap'), true);
  assert.equal(seenCodes.has('fixed_time_unavailable'), true);

  // 6. preferred_window_unavailable + 7. insufficient_daily_capacity
  const capAndPrefRes = optimizeWeeklyWorkload({
    proposedTasks: [
      {
        targetId: 'tgt_p',
        dayDate: '2026-11-16',
        title: 'Morning Preferred Pushed to Afternoon',
        category: 'reading',
        plannedUnits: 10,
        unitLabel: 'pages',
        estimatedMinutes: 45,
        timeBlock: 'morning',
        aiRationale: '',
        schedulingPreferences: {
          preferredTimeWindows: ['morning'],
          timeFlexibility: 'preferred_time',
        },
      },
      {
        targetId: 'tgt_p',
        dayDate: '2026-11-16',
        title: 'Too Big For Capacity',
        category: 'reading',
        plannedUnits: 50,
        unitLabel: 'pages',
        estimatedMinutes: 180,
        timeBlock: 'afternoon',
        aiRationale: '',
      },
    ],
    datesToPlan: ['2026-11-16'],
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 10,
    availableMinutes: 90,
    targets: [{ id: 'tgt_p', title: 'Capacity & Prefs', category: 'reading', totalUnits: 100, completedUnits: 0 }],
    existingTasks: [
      {
        id: 'locked_am_1',
        dayDate: '2026-11-16',
        title: 'Locked 08:30–12:00',
        targetId: 'tgt_p',
        plannedUnits: 1,
        estimatedMinutes: 30,
        scheduledTime: '08:30',
        isDone: false,
        locked: true,
      },
      {
        id: 'locked_am_2',
        dayDate: '2026-11-16',
        title: 'Locked 09:30–12:00',
        targetId: 'tgt_p',
        plannedUnits: 1,
        estimatedMinutes: 150,
        scheduledTime: '09:30',
        isDone: false,
        locked: true,
      },
    ],
    externalBusyBlocks: [],
  });
  // Actually check preferred_window_unavailable when morning locked tasks aren't eating ALL daily capacity:
  const prefUnavailRes = optimizeWeeklyWorkload({
    proposedTasks: [
      {
        targetId: 'tgt_p2',
        dayDate: '2026-11-16',
        title: 'Morning Preferred Pushed to Afternoon',
        category: 'reading',
        plannedUnits: 10,
        unitLabel: 'pages',
        estimatedMinutes: 45,
        timeBlock: 'morning',
        aiRationale: '',
        schedulingPreferences: {
          preferredTimeWindows: ['morning'],
          timeFlexibility: 'preferred_time',
        },
      },
      {
        targetId: 'tgt_p2',
        dayDate: '2026-11-16',
        title: 'Overflow Task',
        category: 'reading',
        plannedUnits: 50,
        unitLabel: 'pages',
        estimatedMinutes: 240,
        timeBlock: 'afternoon',
        aiRationale: '',
      },
    ],
    datesToPlan: ['2026-11-16'],
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 10,
    availableMinutes: 280,
    targets: [{ id: 'tgt_p2', title: 'Morning Blocked By Locked', category: 'reading', totalUnits: 100, completedUnits: 0 }],
    existingTasks: [
      {
        id: 'locked_block_am',
        dayDate: '2026-11-16',
        title: 'Locked Entire Morning',
        targetId: 'tgt_p2',
        plannedUnits: 1,
        estimatedMinutes: 210,
        scheduledTime: '08:30',
        isDone: false,
        locked: true,
      },
    ],
    externalBusyBlocks: [],
  });
  for (const d of capAndPrefRes.conflictDiagnostics) seenCodes.add(d.reasonCode);
  for (const d of prefUnavailRes.conflictDiagnostics) seenCodes.add(d.reasonCode);
  assert.equal(seenCodes.has('preferred_window_unavailable'), true);
  assert.equal(seenCodes.has('insufficient_daily_capacity'), true);

  // 8. dependency_blocked + 9. target_order_violation + 10 (impossible_constraint)
  const depOrderImpossibleRes = optimizeWeeklyWorkload({
    proposedTasks: [
      // Prerequisite scheduled on last day so dependent task cannot run afterward when constrained to day 1
      {
        targetId: 'tgt_dep_pre',
        dayDate: '2026-11-17',
        title: 'Late Prerequisite',
        category: 'skills',
        plannedUnits: 1,
        unitLabel: 'step',
        estimatedMinutes: 45,
        timeBlock: 'morning',
        aiRationale: '',
        schedulingPreferences: {
          workFrequency: 'specific_dates',
          specificDates: ['2026-11-17'],
        },
      },
      {
        targetId: 'tgt_dep_post',
        dayDate: '2026-11-16',
        title: 'Blocked Dependent',
        category: 'skills',
        plannedUnits: 1,
        unitLabel: 'step',
        estimatedMinutes: 45,
        timeBlock: 'morning',
        dependencyIndex: 0,
        aiRationale: '',
        dueDate: '2026-11-16',
      },
      // Target-order violation (tgt_ord_a must finish before tgt_ord_b, but tgt_ord_a only fits on 17th while tgt_ord_b due 16th)
      {
        targetId: 'tgt_ord_a',
        dayDate: '2026-11-17',
        title: 'Order A',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'step',
        estimatedMinutes: 45,
        timeBlock: 'morning',
        aiRationale: '',
        schedulingPreferences: {
          workFrequency: 'specific_dates',
          specificDates: ['2026-11-17'],
          mustHappenBeforeTargetId: 'tgt_ord_b',
        },
      },
      {
        targetId: 'tgt_ord_b',
        dayDate: '2026-11-16',
        title: 'Order B',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'step',
        estimatedMinutes: 45,
        timeBlock: 'morning',
        dueDate: '2026-11-16',
        aiRationale: '',
      },
    ],
    datesToPlan: ['2026-11-16', '2026-11-17'],
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 10,
    availableMinutes: 240,
    targets: [
      {
        id: 'tgt_impossible',
        title: 'Contradictory Target',
        category: 'personal',
        totalUnits: 5,
        completedUnits: 0,
        schedulingPreferences: {
          workFrequency: 'daily',
          excludedDays: [1],
        },
      },
      { id: 'tgt_dep_pre', title: 'Dep Pre', category: 'skills', totalUnits: 5, completedUnits: 0 },
      { id: 'tgt_dep_post', title: 'Dep Post', category: 'skills', totalUnits: 5, completedUnits: 0 },
      {
        id: 'tgt_ord_a',
        title: 'Order Target A',
        category: 'business',
        totalUnits: 5,
        completedUnits: 0,
        schedulingPreferences: { mustHappenBeforeTargetId: 'tgt_ord_b' },
      },
      { id: 'tgt_ord_b', title: 'Order Target B', category: 'business', totalUnits: 5, completedUnits: 0 },
    ],
    existingTasks: [],
    externalBusyBlocks: [],
  });
  for (const d of depOrderImpossibleRes.conflictDiagnostics) seenCodes.add(d.reasonCode);

  const ALL_9_CODES: ConflictReasonCode[] = [
    'class_overlap',
    'google_calendar_overlap',
    'sleep_protected_overlap',
    'fixed_time_unavailable',
    'preferred_window_unavailable',
    'insufficient_daily_capacity',
    'dependency_blocked',
    'target_order_violation',
    'impossible_constraint',
  ];
  for (const code of ALL_9_CODES) {
    assert.equal(seenCodes.has(code), true, `Expected ConflictReasonCode "${code}" to be emitted across test suite`);
  }
});

test('Manual scheduling controls honor excludedDays, fixed_time, and preferredTimeWindows', () => {
  // 2026-11-17 is Tuesday (2)
  const validation = validateCustomWorkloadPlacement({
    todayDate: '2026-11-16',
    dayDate: '2026-11-17',
    title: 'Excluded Day Check',
    estimatedMinutes: 45,
    availableMinutes: 240,
    schedulingPreferences: {
      excludedDays: [2],
      preferredTimeWindows: ['evening'],
    },
    existingTasks: [],
  });
  assert.equal(validation.canScheduleDirectly, false);
  assert.equal(
    validation.deadlineWarnings.some((w) => w.includes('excluded weekday')),
    true
  );
  assert.equal(validation.suggestedStartTime >= '17:00', true);

  // Move to next day respects excludedDays and fixed_time
  const moveRes = proposeMoveToNextDay({
    todayDate: '2026-11-16',
    taskId: 'tsk_fixed',
    availableMinutes: 240,
    existingTasks: [
      {
        id: 'tsk_fixed',
        title: 'Fixed Evening Session',
        targetId: 'tgt_1',
        dayDate: '2026-11-16', // Mon
        scheduledTime: '19:00',
        estimatedMinutes: 60,
        schedulingPreferences: {
          excludedDays: [2], // Tue excluded!
          timeFlexibility: 'fixed_time',
        },
      },
    ],
  });
  assert.equal(moveRes.canMoveDirectly, false);
  assert.equal(moveRes.summary.includes('excluded weekday'), true);
  assert.equal(moveRes.alternativeDates[0]?.dayDate, '2026-11-18');
});
