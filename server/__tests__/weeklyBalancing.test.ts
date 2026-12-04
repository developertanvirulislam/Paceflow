import assert from 'node:assert/strict';
import test from 'node:test';
import { optimizeWeeklyWorkload } from '../scheduling/weeklyOptimizer.ts';

const WEEK_DATES = [
  '2026-11-17', // Tue
  '2026-11-18', // Wed
  '2026-11-19', // Thu
  '2026-11-20', // Fri
  '2026-11-21', // Sat
  '2026-11-22', // Sun
  '2026-11-23', // Mon
];

const TARGETS = [
  {
    id: 'tgt_high',
    title: 'Fabricode Capsule Launch',
    category: 'business',
    unitLabel: 'pieces',
    totalUnits: 10,
    completedUnits: 2,
    priority: 'high',
    dueDate: '2026-11-20',
  },
  {
    id: 'tgt_med',
    title: 'Read Deep Work Book',
    category: 'reading',
    unitLabel: 'pages',
    totalUnits: 300,
    completedUnits: 100,
    priority: 'medium',
  },
  {
    id: 'tgt_low',
    title: 'Organize Archive Notes',
    category: 'personal',
    unitLabel: 'notes',
    totalUnits: 10,
    completedUnits: 0,
    priority: 'low',
  },
];

test('Weekly Optimizer: Calculates exact net capacity (User - Merged Calendar - Recovery - Locked) and scales workload proportionally without forcing equal hours', () => {
  const result = optimizeWeeklyWorkload({
    proposedTasks: [
      { targetId: 'tgt_high', dayDate: '2026-11-17', title: 'Task A', category: 'business', plannedUnits: 1, unitLabel: 'pieces', estimatedMinutes: 60, timeBlock: 'morning', aiRationale: '' },
      { targetId: 'tgt_high', dayDate: '2026-11-17', title: 'Task B', category: 'business', plannedUnits: 1, unitLabel: 'pieces', estimatedMinutes: 60, timeBlock: 'morning', aiRationale: '' },
      { targetId: 'tgt_med', dayDate: '2026-11-17', title: 'Task C', category: 'reading', plannedUnits: 20, unitLabel: 'pages', estimatedMinutes: 60, timeBlock: 'afternoon', aiRationale: '' },
      { targetId: 'tgt_med', dayDate: '2026-11-17', title: 'Task D', category: 'reading', plannedUnits: 20, unitLabel: 'pages', estimatedMinutes: 60, timeBlock: 'afternoon', aiRationale: '' },
      { targetId: 'tgt_med', dayDate: '2026-11-17', title: 'Task E', category: 'reading', plannedUnits: 20, unitLabel: 'pages', estimatedMinutes: 60, timeBlock: 'evening', aiRationale: '' },
      { targetId: 'tgt_low', dayDate: '2026-11-17', title: 'Task F', category: 'personal', plannedUnits: 2, unitLabel: 'notes', estimatedMinutes: 60, timeBlock: 'evening', aiRationale: '' },
      { targetId: 'tgt_low', dayDate: '2026-11-17', title: 'Task G', category: 'personal', plannedUnits: 2, unitLabel: 'notes', estimatedMinutes: 60, timeBlock: 'anytime', aiRationale: '' },
    ],
    datesToPlan: WEEK_DATES,
    todayDate: '2026-11-17',
    monthKey: '2026-11',
    daysLeftInMonth: 14,
    availableMinutes: 180,
    dailyAvailabilityOverrides: {
      '2026-11-17': 120, // busy day (120 - 30 cal - 10 rec = 80m net)
      '2026-11-18': 300, // open day (300 - 0 cal - 30 rec = 270m net)
      '2026-11-19': 180,
      '2026-11-20': 180,
      '2026-11-21': 240,
      '2026-11-22': 240,
      '2026-11-23': 180,
    },
    recoveryBufferMinutes: 20,
    targets: TARGETS,
    existingTasks: [
      {
        id: 'locked_1',
        dayDate: '2026-11-19',
        title: 'Locked Board Sync Prep',
        targetId: 'tgt_high',
        plannedUnits: 1,
        estimatedMinutes: 40,
        scheduledTime: '15:00',
        isDone: false,
        locked: true,
      },
    ],
    externalBusyBlocks: [
      // Overlapping blocks on 2026-11-17: 09:00-09:30 and 09:15-09:45 => 45m merged busy, not 60m!
      { dayDate: '2026-11-17', startTime: '09:00', endTime: '09:30', title: 'Standup', durationMinutes: 30 },
      { dayDate: '2026-11-17', startTime: '09:15', endTime: '09:45', title: 'Overlap Call', durationMinutes: 30 },
    ],
  });

  const day1 = result.weeklySummary.dailyBreakdown.find((d) => d.dayDate === '2026-11-17')!;
  const day2 = result.weeklySummary.dailyBreakdown.find((d) => d.dayDate === '2026-11-18')!;
  const day3 = result.weeklySummary.dailyBreakdown.find((d) => d.dayDate === '2026-11-19')!;

  // Day 1: 120 user - 45 merged calendar - 20 recovery = 55m net capacity
  assert.equal(day1.fixedCalendarMinutes, 45);
  assert.equal(day1.recoveryBufferMinutes, 20);
  assert.equal(day1.availableCapacityMinutes, 55);
  assert.equal(day1.scheduledMinutes <= day1.availableCapacityMinutes, true);

  // Day 3: 180 user - 0 cal - 40 locked - 20 recovery = 120m net capacity
  assert.equal(day3.lockedTaskMinutes, 40);
  assert.equal(day3.availableCapacityMinutes, 120);

  // No day ever exceeds its net availableCapacityMinutes
  for (const day of result.weeklySummary.dailyBreakdown) {
    assert.equal(
      day.scheduledMinutes <= day.availableCapacityMinutes,
      true,
      `Day ${day.dayDate} exceeded capacity: ${day.scheduledMinutes} > ${day.availableCapacityMinutes}`
    );
  }

  // Day 2 (280m net) carries strictly more minutes than Day 1 (55m net) — proportional, not forced equal
  assert.equal(day2.scheduledMinutes > day1.scheduledMinutes, true);
});

test('Weekly Optimizer: Enforces dependency ordering across/within days, prioritizes deadlines/high-priority, and splits long tasks', () => {
  const result = optimizeWeeklyWorkload({
    proposedTasks: [
      {
        id: 'dep_0',
        targetId: 'tgt_high',
        dayDate: '2026-11-19', // intentionally out-of-order dayDate; must run before dep_1
        title: 'Research Fabric Suppliers',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'pieces',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        scheduledTime: '09:00',
        priority: 'high',
        dueDate: '2026-11-19',
        aiRationale: '',
      },
      {
        id: 'dep_1',
        targetId: 'tgt_high',
        dayDate: '2026-11-17', // illegally scheduled BEFORE prerequisite!
        title: 'Approve Supplier Samples',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'pieces',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        scheduledTime: '08:00',
        priority: 'high',
        dueDate: '2026-11-20',
        dependsOnTaskIds: ['dep_0'],
        aiRationale: '',
      },
      {
        targetId: 'tgt_med',
        dayDate: '2026-11-17',
        title: 'Deep Curriculum Production Sprint',
        category: 'reading',
        plannedUnits: 40,
        unitLabel: 'pages',
        estimatedMinutes: 160, // larger than any single day's 90m net capacity -> must split cleanly!
        timeBlock: 'afternoon',
        priority: 'medium',
        aiRationale: '',
      },
    ],
    datesToPlan: WEEK_DATES,
    todayDate: '2026-11-17',
    monthKey: '2026-11',
    daysLeftInMonth: 14,
    availableMinutes: 100,
    recoveryBufferMinutes: 10, // 90m net per day
    targets: TARGETS,
    existingTasks: [],
    externalBusyBlocks: [],
  });

  const research = result.tasks.find((t) => t.title.startsWith('Research Fabric Suppliers'))!;
  const approve = result.tasks.find((t) => t.title.startsWith('Approve Supplier Samples'))!;
  assert.ok(research);
  assert.ok(approve);

  // Prerequisite must be scheduled on or before dependent task (and earlier in time if same day)
  assert.equal(
    research.dayDate < approve.dayDate ||
      (research.dayDate === approve.dayDate && research.scheduledTime < approve.scheduledTime),
    true,
    `Expected prerequisite (${research.dayDate} ${research.scheduledTime}) before dependent (${approve.dayDate} ${approve.scheduledTime})`
  );
  assert.equal(approve.dayDate <= '2026-11-20', true);

  // 160m sprint must be split into >= 2 sequential parts fitting inside 90m net days
  const splitParts = result.tasks.filter((t) =>
    t.title.startsWith('Deep Curriculum Production Sprint')
  );
  assert.equal(splitParts.length >= 2, true);
  assert.equal(result.weeklySummary.splitTasksCount, 1);
  assert.equal(
    splitParts.reduce((s, p) => s + p.estimatedMinutes, 0),
    160
  );
  for (const part of splitParts) {
    assert.equal(part.estimatedMinutes <= 90, true);
  }
});

test('Weekly Optimizer: Handles insufficient weekly capacity cleanly with unscheduledTasks, priority preemption, and balance warnings', () => {
  const result = optimizeWeeklyWorkload({
    proposedTasks: [
      {
        targetId: 'tgt_low',
        dayDate: '2026-11-17',
        title: 'Low Priority Cleanup',
        category: 'personal',
        plannedUnits: 1,
        unitLabel: 'notes',
        estimatedMinutes: 90,
        timeBlock: 'morning',
        priority: 'low',
        splittable: false,
        aiRationale: '',
      },
      {
        targetId: 'tgt_high',
        dayDate: '2026-11-17',
        title: 'Urgent Launch Signoff',
        category: 'business',
        plannedUnits: 2,
        unitLabel: 'pieces',
        estimatedMinutes: 90,
        timeBlock: 'morning',
        priority: 'high',
        dueDate: '2026-11-17',
        splittable: false,
        aiRationale: '',
      },
    ],
    datesToPlan: ['2026-11-17', '2026-11-18'],
    todayDate: '2026-11-17',
    monthKey: '2026-11',
    daysLeftInMonth: 14,
    availableMinutes: 100,
    recoveryBufferMinutes: 10, // Only 90m net capacity on each of the 2 days = 180m, wait -> set day 2 to 0m!
    dailyAvailabilityOverrides: {
      '2026-11-17': 100, // 90m net
      '2026-11-18': 10,  // 0m net
    },
    targets: TARGETS,
    existingTasks: [],
    externalBusyBlocks: [],
  });

  // High priority task must win Day 1's 90m capacity; low priority goes to unscheduledTasks
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].title, 'Urgent Launch Signoff');
  assert.equal(result.unscheduledTasks.length, 1);
  assert.equal(result.unscheduledTasks[0].title, 'Low Priority Cleanup');
  assert.ok(result.unscheduledTasks[0].reason.length > 10);
  assert.equal(result.weeklySummary.balanceWarnings.length >= 1, true);
  assert.equal(result.weeklySummary.dailyBreakdown[0].scheduledMinutes <= 90, true);
  assert.equal(result.weeklySummary.dailyBreakdown[1].scheduledMinutes, 0);
});

test('Weekly Optimizer: Adaptive rebalance recovers missed tasks, adapts to changed availability, preserves completed work, and avoids duplicates', () => {
  const result = optimizeWeeklyWorkload({
    mode: 'rebalance',
    includePendingTasks: true,
    proposedTasks: [
      // Suppose AI also mentions 'Missed Fabricode Sourcing' with sourceTaskId so it must NOT duplicate
      {
        sourceTaskId: 'missed_1',
        targetId: 'tgt_high',
        dayDate: '2026-11-17',
        title: 'Missed Fabricode Sourcing',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'pieces',
        estimatedMinutes: 45,
        timeBlock: 'morning',
        priority: 'high',
        aiRationale: 'Carried forward from yesterday',
      },
    ],
    datesToPlan: WEEK_DATES,
    todayDate: '2026-11-17',
    monthKey: '2026-11',
    daysLeftInMonth: 14,
    availableMinutes: 180,
    recoveryBufferMinutes: 15,
    targets: TARGETS,
    existingTasks: [
      {
        id: 'done_1',
        dayDate: '2026-11-17',
        title: 'Already Completed Morning Study',
        targetId: 'tgt_med',
        plannedUnits: 20,
        estimatedMinutes: 45,
        isDone: true,
      },
      {
        id: 'missed_1',
        dayDate: '2026-11-15', // Missed past pending task
        title: 'Missed Fabricode Sourcing',
        targetId: 'tgt_high',
        plannedUnits: 1,
        estimatedMinutes: 45,
        isDone: false,
      },
      {
        id: 'missed_2',
        dayDate: '2026-11-16', // Another missed past pending task not echoed by AI
        title: 'Missed Tara Lookbook Draft',
        targetId: 'tgt_high',
        plannedUnits: 1,
        estimatedMinutes: 60,
        isDone: false,
      },
    ],
    externalBusyBlocks: [],
  });

  // Completed task is preserved (count=1) and NOT included as a new pending task
  assert.equal(result.rebalanceSummary.mode, 'rebalance');
  assert.equal(result.rebalanceSummary.preservedCompletedCount, 1);
  assert.equal(result.rebalanceSummary.missedTasksConsideredCount, 2);
  assert.equal(
    result.tasks.some((t) => t.title === 'Already Completed Morning Study'),
    false
  );

  // Missed tasks recovered exactly once each (no duplicate 'Missed Fabricode Sourcing')
  const sourcingCount = result.tasks.filter(
    (t) => t.title === 'Missed Fabricode Sourcing'
  ).length;
  assert.equal(sourcingCount, 1);
  assert.equal(
    result.tasks.some((t) => t.title === 'Missed Tara Lookbook Draft'),
    true
  );
  assert.equal(result.rebalanceSummary.replacedTaskIds.includes('missed_1'), true);
  assert.equal(result.rebalanceSummary.replacedTaskIds.includes('missed_2'), true);
  assert.equal(result.rebalanceSummary.replacedTaskIds.includes('done_1'), false);
});

test('Phase 3: Constrained-day rescue splits work onto constrained 65m day (Nov 19-25) and conserves plannedUnits', () => {
  const NOV_DATES = [
    '2026-11-19',
    '2026-11-20',
    '2026-11-21',
    '2026-11-22',
    '2026-11-23',
    '2026-11-24', // constrained 65m net day
    '2026-11-25',
  ];

  const result = optimizeWeeklyWorkload({
    proposedTasks: [
      {
        id: 'rescue_1',
        targetId: 'tgt_high',
        dayDate: '2026-11-19',
        title: 'Fabricode Winter Fit Audit',
        category: 'business',
        plannedUnits: 4,
        unitLabel: 'pieces',
        estimatedMinutes: 90,
        timeBlock: 'morning',
        priority: 'high',
        aiRationale: '',
      },
      {
        id: 'rescue_2',
        targetId: 'tgt_med',
        dayDate: '2026-11-20',
        title: 'Deep Work Chapter Digest',
        category: 'reading',
        plannedUnits: 60,
        unitLabel: 'pages',
        estimatedMinutes: 80,
        timeBlock: 'morning',
        priority: 'medium',
        aiRationale: '',
      },
      {
        id: 'rescue_3',
        targetId: 'tgt_med',
        dayDate: '2026-11-21',
        title: 'Strategy Notes Synthesis',
        category: 'reading',
        plannedUnits: 50,
        unitLabel: 'pages',
        estimatedMinutes: 80,
        timeBlock: 'afternoon',
        priority: 'medium',
        aiRationale: '',
      },
      {
        id: 'rescue_4',
        targetId: 'tgt_low',
        dayDate: '2026-11-22',
        title: 'Operations Archive Pass',
        category: 'personal',
        plannedUnits: 4,
        unitLabel: 'notes',
        estimatedMinutes: 75,
        timeBlock: 'afternoon',
        priority: 'low',
        aiRationale: '',
      },
    ],
    datesToPlan: NOV_DATES,
    todayDate: '2026-11-19',
    monthKey: '2026-11',
    daysLeftInMonth: 12,
    availableMinutes: 180,
    recoveryBufferMinutes: 15,
    dailyAvailabilityOverrides: {
      '2026-11-24': 80, // 80 - 15 recovery = 65m net capacity
    },
    targets: TARGETS,
    existingTasks: [],
    externalBusyBlocks: [],
  });

  const nov24 = result.weeklySummary.dailyBreakdown.find((d) => d.dayDate === '2026-11-24')!;
  assert.equal(nov24.availableCapacityMinutes, 65);
  assert.equal(
    nov24.scheduledMinutes > 0 && nov24.scheduledMinutes <= 65,
    true,
    `Expected Nov 24 constrained 65m day to receive split work (0 < scheduled <= 65), got ${nov24.scheduledMinutes}m`
  );

  // Check unit conservation across any split group
  const groups = new Map<string, typeof result.tasks>();
  for (const t of result.tasks) {
    if (t.splitGroupId) {
      const list = groups.get(t.splitGroupId) ?? [];
      list.push(t);
      groups.set(t.splitGroupId, list);
    }
  }
  assert.equal(result.weeklySummary.splitTasksCount, groups.size);
  assert.equal(groups.size >= 1, true);
  for (const [, parts] of groups) {
    assert.equal(parts.length >= 2, true);
    const ordered = [...parts].sort((a, b) => (a.partIndex ?? 0) - (b.partIndex ?? 0));
    ordered.forEach((p, i) => {
      assert.equal(p.partIndex, i + 1);
      assert.equal(p.partTotal, ordered.length);
    });
  }
  const totalPages = result.tasks
    .filter((t) => t.targetId === 'tgt_med')
    .reduce((s, t) => s + t.plannedUnits, 0);
  assert.equal(totalPages, 110);
});

test('Phase 3: Fragmented awake pockets enforce contiguous fit and strictly zero wall-clock overlap', () => {
  const result = optimizeWeeklyWorkload({
    proposedTasks: [
      {
        id: 'rigid_75',
        targetId: 'tgt_high',
        dayDate: '2026-11-17',
        title: 'Rigid 75m Studio Shoot',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'pieces',
        estimatedMinutes: 75,
        timeBlock: 'morning',
        scheduledTime: '09:00',
        priority: 'high',
        splittable: false,
        aiRationale: '',
      },
      {
        id: 'flex_75',
        targetId: 'tgt_med',
        dayDate: '2026-11-17',
        title: 'Flexible 75m Reading Sprint',
        category: 'reading',
        plannedUnits: 30,
        unitLabel: 'pages',
        estimatedMinutes: 75,
        timeBlock: 'morning',
        scheduledTime: '09:00',
        priority: 'medium',
        splittable: true,
        aiRationale: '',
      },
    ],
    datesToPlan: ['2026-11-17', '2026-11-18'],
    todayDate: '2026-11-17',
    monthKey: '2026-11',
    daysLeftInMonth: 14,
    availableMinutes: 90,
    recoveryBufferMinutes: 0,
    // On 2026-11-17, leave only TWO 45m pockets: 08:00-08:45 and 16:00-16:45 (total 90m, max pocket 45m!)
    // On 2026-11-18, leave full 90m contiguous morning slot
    externalBusyBlocks: [
      { dayDate: '2026-11-17', startTime: '07:00', endTime: '08:00', title: 'Morning Commute', durationMinutes: 60 },
      { dayDate: '2026-11-17', startTime: '08:45', endTime: '16:00', title: 'University Classes & Lab', durationMinutes: 435 },
      { dayDate: '2026-11-17', startTime: '16:45', endTime: '23:00', title: 'Evening Commitments', durationMinutes: 375 },
    ],
    targets: TARGETS,
    existingTasks: [],
  });

  // Assert zero overlaps between any scheduled task on 2026-11-17 and the two allowed pockets [480..525] & [960..1005]
  const day1Tasks = result.tasks.filter((t) => t.dayDate === '2026-11-17');
  const toMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  };
  for (const t of day1Tasks) {
    const s = toMin(t.scheduledTime);
    const e = s + t.estimatedMinutes;
    const insidePocketA = s >= 480 && e <= 525;
    const insidePocketB = s >= 960 && e <= 1005;
    assert.equal(
      insidePocketA || insidePocketB,
      true,
      `Task "${t.title}" (${t.scheduledTime}, ${t.estimatedMinutes}m) overlapped external commitments on 2026-11-17!`
    );
  }

  // Rigid 75m task must be on 2026-11-18 (90m contiguous), never forced into 45m pocket
  const rigid = result.tasks.find((t) => t.title.startsWith('Rigid 75m Studio Shoot'));
  assert.ok(rigid);
  assert.equal(rigid.dayDate, '2026-11-18');
});
