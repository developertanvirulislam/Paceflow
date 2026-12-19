import assert from 'node:assert/strict';
import test from 'node:test';
import type { EnvironmentCategory } from '../../../shared/environments.ts';
import type { SubcategoryEntity } from '../../../shared/recurrenceEngine.ts';
import { createDefaultSleepSchedule } from '../../../shared/sleepSchedule.ts';
import { calculateHorizonCapacity } from '../capacityCalculator.ts';
import { validateSchedule } from '../constraintValidator.ts';
import {
  runDeterministicDistribution,
  runDistributionEngine,
} from '../orchestrator.ts';
import type {
  DistributionEngineRequest,
  DistributionTargetInput,
  DistributionTaskInput,
  PlacedSession,
} from '../types.ts';
import type { ProposalAIService } from '../aiProposalAdapter.ts';

const DATES_4 = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']; // Mon, Tue, Wed, Thu
const DATES_7 = [
  '2026-11-29', // Sun
  '2026-11-30', // Mon
  '2026-12-01', // Tue
  '2026-12-02', // Wed
  '2026-12-03', // Thu
  '2026-12-04', // Fri (weekend BD)
  '2026-12-05', // Sat (weekend BD)
];

function makeBaseRequest(
  overrides: Partial<DistributionEngineRequest> = {}
): DistributionEngineRequest {
  return {
    horizon: 'week',
    mode: 'plan',
    distributionMode: 'manual',
    todayDate: DATES_4[0],
    datesToPlan: DATES_4,
    timeZone: 'Asia/Dhaka',
    availabilityMode: 'focus_budget',
    availableMinutes: 240,
    weekendMinutes: 180,
    weekendDays: [5, 6],
    recoveryBufferMinutes: 0,
    sleepSchedules: createDefaultSleepSchedule('u1'),
    targets: [],
    existingTasks: [],
    ...overrides,
  };
}

function makeTarget(overrides: Partial<DistributionTargetInput> = {}): DistributionTargetInput {
  return {
    id: 'tgt_1',
    title: 'Default Target',
    category: 'business',
    unitLabel: 'hours',
    totalUnits: 1,
    completedUnits: 0,
    priority: 'medium',
    ...overrides,
  };
}

function makeTask(overrides: Partial<DistributionTaskInput> = {}): DistributionTaskInput {
  return {
    id: 'task_1',
    targetId: 'tgt_1',
    dayDate: DATES_4[0],
    title: 'Sample Task',
    category: 'business',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'session',
    estimatedMinutes: 40,
    timeBlock: 'morning',
    isDone: false,
    status: 'pending',
    ...overrides,
  };
}

function makeSubcategory(overrides: Partial<SubcategoryEntity> = {}): SubcategoryEntity {
  return {
    id: 'sub_1',
    ownerId: 'u1',
    categoryId: 'env_health',
    name: 'Routine',
    slug: 'routine',
    sortOrder: 1,
    recurrenceType: 'daily',
    recurrenceConfig: {},
    status: 'active',
    ...overrides,
  };
}

test('1. Recurrence resolution: daily, odd dates, weekly frequency, and inactive/archived exclusion', () => {
  const dailySub = makeSubcategory({
    id: 'sub_daily',
    categoryId: 'env_health',
    name: 'Morning Run',
    slug: 'morning-run',
    recurrenceType: 'daily',
  });
  const oddSub = makeSubcategory({
    id: 'sub_odd',
    categoryId: 'env_reading',
    name: 'Odd Reading',
    slug: 'odd-reading',
    recurrenceType: 'odd_dates',
  });
  const weeklySub = makeSubcategory({
    id: 'sub_weekly',
    categoryId: 'env_skills',
    name: 'Skill Practice',
    slug: 'skill-practice',
    recurrenceType: 'weekly_frequency',
    recurrenceConfig: { sessionsPerWeek: 2, weekdays: [1, 3] }, // Mon(Nov 30), Wed(Dec 2)
  });
  const inactiveSub = makeSubcategory({
    id: 'sub_paused',
    categoryId: 'env_business',
    name: 'Paused Sub',
    slug: 'paused-sub',
    recurrenceType: 'daily',
    status: 'inactive',
  });

  const res = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: DATES_4[0],
      datesToPlan: DATES_4, // 2026-11-30(Mon), 2026-12-01(Tue), 2026-12-02(Wed), 2026-12-03(Thu)
      subcategories: [dailySub, oddSub, weeklySub, inactiveSub],
      targets: [
        makeTarget({
          id: 't_daily',
          title: 'Daily Stretch',
          category: 'health',
          environmentCategoryId: 'env_health',
          subcategoryId: 'sub_daily',
          defaultSessionMinutes: 25,
          totalUnits: 4,
        }),
        makeTarget({
          id: 't_odd',
          title: 'Odd-Day Reading',
          category: 'reading',
          environmentCategoryId: 'env_reading',
          subcategoryId: 'sub_odd',
          defaultSessionMinutes: 30,
          totalUnits: 4,
        }),
        makeTarget({
          id: 't_weekly',
          title: 'Weekly Lab',
          category: 'skills',
          environmentCategoryId: 'env_skills',
          subcategoryId: 'sub_weekly',
          defaultSessionMinutes: 30,
          totalUnits: 4,
        }),
        makeTarget({
          id: 't_inactive',
          title: 'Paused Campaign',
          category: 'business',
          environmentCategoryId: 'env_business',
          subcategoryId: 'sub_paused',
          defaultSessionMinutes: 30,
          totalUnits: 2,
        }),
      ],
    })
  );

  assert.equal(res.accounting.integrityPassed, true);

  const dailyDates = res.tasks.filter((t) => t.targetId === 't_daily').map((t) => t.dayDate);
  assert.deepEqual(dailyDates, DATES_4);

  // Odd dates in DATES_4: Dec 1 (day 1) and Dec 3 (day 3) — Nov 30 & Dec 2 are even!
  const oddDates = res.tasks.filter((t) => t.targetId === 't_odd').map((t) => t.dayDate);
  assert.deepEqual(oddDates, ['2026-12-01', '2026-12-03']);

  // Weekly 2x/week prefers Mon (Nov 30) and Wed (Dec 2)
  const weeklyDates = res.tasks.filter((t) => t.targetId === 't_weekly').map((t) => t.dayDate);
  assert.equal(weeklyDates.length, 2);
  assert.deepEqual(weeklyDates, ['2026-11-30', '2026-12-02']);

  // Inactive subcategory must produce explicit diagnostic, never scheduled
  assert.equal(res.tasks.filter((t) => t.targetId === 't_inactive').length, 0);
  assert.ok(
    res.unscheduledItems.some(
      (u) => u.targetId === 't_inactive' && u.reasonCode === 'SUBCATEGORY_INACTIVE'
    )
  );
});

test('Task-level weekdays recurrence defaults to Monday through Friday', () => {
  const res = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: '2026-11-29',
      datesToPlan: DATES_7,
      existingTasks: [
        makeTask({
          id: 'task_weekdays',
          dayDate: '2026-11-30',
          recurrence: { frequency: 'weekdays' },
        }),
      ],
    })
  );

  const scheduledDates = res.tasks
    .filter((task) => task.sourceTaskId === 'task_weekdays')
    .map((task) => task.dayDate)
    .sort();

  assert.deepEqual(
    scheduledDates,
    ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']
  );
});

test('2. Priority ordering: Regular Must first, then Critical -> High -> Normal(medium) -> Low', () => {
  // Single day with 90m usable capacity: Regular Must (30m) + Critical (30m) + High (30m) fit; Normal & Low do not fit
  const dailySub = makeSubcategory({
    id: 'sub_must',
    categoryId: 'env_health',
    recurrenceType: 'daily',
  });

  const res = runDeterministicDistribution(
    makeBaseRequest({
      datesToPlan: ['2026-11-30'],
      availableMinutes: 90,
      subcategories: [dailySub],
      targets: [
        makeTarget({
          id: 't_low',
          title: 'Low Priority Task',
          priority: 'low',
          totalUnits: 1,
          estimatedMinutesPerUnit: 30,
        }),
        makeTarget({
          id: 't_normal',
          title: 'Normal Priority Task',
          priority: 'normal', // legacy/UI alias normalized to 'medium'
          totalUnits: 1,
          estimatedMinutesPerUnit: 30,
        }),
        makeTarget({
          id: 't_high',
          title: 'High Priority Task',
          priority: 'high',
          totalUnits: 1,
          estimatedMinutesPerUnit: 30,
        }),
        makeTarget({
          id: 't_critical',
          title: 'Critical Priority Task',
          priority: 'critical',
          totalUnits: 1,
          estimatedMinutesPerUnit: 30,
        }),
        makeTarget({
          id: 't_must_low',
          title: 'Daily Regular Must (Low Priority)',
          category: 'health',
          environmentCategoryId: 'env_health',
          subcategoryId: 'sub_must',
          priority: 'low',
          defaultSessionMinutes: 30,
          totalUnits: 1,
        }),
      ],
    })
  );

  const scheduledTitles = new Set(res.tasks.map((t) => t.title));
  assert.ok(scheduledTitles.has('Daily Regular Must (Low Priority)'));
  assert.ok(scheduledTitles.has('Critical Priority Task'));
  assert.ok(scheduledTitles.has('High Priority Task'));
  assert.equal(scheduledTitles.has('Normal Priority Task'), false);
  assert.equal(scheduledTitles.has('Low Priority Task'), false);
  assert.equal(res.dailyBreakdown[0].scheduledMinutes, 90);
  assert.equal(res.dailyBreakdown[0].remainingMinutes, 0);
});

test('3. Daily capacity limits: never exceeds usable capacity with classes, Google Calendar, and locked tasks', () => {
  const res = runDeterministicDistribution(
    makeBaseRequest({
      datesToPlan: ['2026-11-30'], // Monday (weekday 1)
      availabilityMode: 'focus_budget',
      availableMinutes: 120,
      classRoutines: [
        {
          id: 'cls_mon',
          ownerId: 'u1',
          courseName: 'Software Architecture',
          courseCode: 'CSE401',
          dayOfWeek: 1,
          startTime: '09:00',
          endTime: '11:00',
          location: 'Room 101',
          semesterStartDate: '2026-09-01',
          semesterEndDate: '2026-12-31',
          prepBufferMinutes: 15,
          travelBufferMinutes: 15,
          enabled: true,
        },
      ],
      externalBusyBlocks: [
        {
          dayDate: '2026-11-30',
          startTime: '14:00',
          endTime: '15:00',
          title: 'Supplier Sync',
        },
      ],
      existingTasks: [
        makeTask({
          id: 'locked_1',
          dayDate: '2026-11-30',
          title: 'Locked Morning Review',
          estimatedMinutes: 45,
          scheduledTime: '07:30',
          locked: true,
        }),
      ],
      targets: [
        makeTarget({
          id: 't_work',
          title: 'Catalog Launch',
          priority: 'high',
          totalUnits: 3,
          estimatedMinutesPerUnit: 60, // 180m requested, but only 120 - 45 = 75m usable left!
          schedulingPreferences: {
            minSessionMinutes: 30,
            maxSessionMinutes: 45,
          },
        }),
      ],
    })
  );

  const day = res.dailyBreakdown[0];
  assert.equal(day.lockedTaskMinutes, 45);
  assert.equal(day.availableCapacityMinutes, 75);
  assert.ok(day.scheduledMinutes <= 75);
  assert.equal(res.accounting.integrityPassed, true);
  assert.ok(res.unscheduledItems.length >= 1);
});

test('4. Multi-day carry-forward: unfinished flexible target carries smoothly across multiple days', () => {
  // 3 days x 60m capacity = 180m total; target needs 150m -> splits across days cleanly
  const res = runDeterministicDistribution(
    makeBaseRequest({
      datesToPlan: ['2026-11-30', '2026-12-01', '2026-12-02'],
      availableMinutes: 60,
      targets: [
        makeTarget({
          id: 't_carry',
          title: 'Fabricode Winter Lookbook Copy',
          priority: 'high',
          totalUnits: 150,
          unitLabel: 'minutes',
          estimatedMinutesPerUnit: 1,
          schedulingPreferences: {
            minSessionMinutes: 30,
            maxSessionMinutes: 60,
          },
        }),
      ],
    })
  );

  assert.equal(res.accounting.integrityPassed, true);
  assert.equal(res.unscheduledItems.length, 0);
  const totalScheduled = res.tasks.reduce((s, t) => s + t.estimatedMinutes, 0);
  assert.equal(totalScheduled, 150);
  const usedDays = new Set(res.tasks.map((t) => t.dayDate));
  assert.equal(usedDays.size, 3);
  for (const d of res.dailyBreakdown) {
    assert.ok(d.scheduledMinutes <= 60);
  }
});

test('5. Preferred-window soft fallback vs strict fixed_time lock', () => {
  // Morning (08:30-12:00) is completely blocked on 2026-11-30 by a GCal event.
  // Soft preferred task should shift to Afternoon/another open slot + emit soft shift warning.
  // Strict fixed_time task in Morning should NOT move and should report fixed_time_unavailable.
  const res = runDeterministicDistribution(
    makeBaseRequest({
      datesToPlan: ['2026-11-30'],
      availableMinutes: 240,
      externalBusyBlocks: [
        {
          dayDate: '2026-11-30',
          startTime: '08:30',
          endTime: '12:00',
          title: 'Board Strategy Meeting',
        },
      ],
      targets: [
        makeTarget({
          id: 't_soft',
          title: 'Tara Pricing Audit',
          priority: 'high',
          totalUnits: 1,
          estimatedMinutesPerUnit: 40,
          schedulingPreferences: {
            preferredTimeWindows: ['morning'],
            timeFlexibility: 'preferred_time',
          },
        }),
        makeTarget({
          id: 't_fixed',
          title: 'Live Morning Call',
          priority: 'critical',
          totalUnits: 1,
          estimatedMinutesPerUnit: 30,
          schedulingPreferences: {
            preferredTimeWindows: ['morning'],
            timeFlexibility: 'fixed_time',
          },
        }),
      ],
    })
  );

  const softTask = res.tasks.find((t) => t.targetId === 't_soft');
  assert.ok(softTask, 'Soft preferred task should fall back to an open daytime slot');
  assert.equal(softTask.preferenceCompatibility, 'fallback_window');
  assert.ok(softTask.scheduledTime! >= '12:00');
  assert.ok(
    res.conflicts.some(
      (c) => c.targetId === 't_soft' && c.resolutionStatus === 'resolved_soft_shift'
    )
  );

  const fixedTask = res.tasks.find((t) => t.targetId === 't_fixed');
  assert.equal(fixedTask, undefined, 'Fixed-time task must never silently shift out of morning');
  assert.ok(
    res.unscheduledItems.some(
      (u) =>
        u.targetId === 't_fixed' &&
        u.reasonCode === 'google_calendar_overlap' &&
        u.conditionCode === 'FIXED_COMMITMENT_CONFLICT'
    )
  );
});

test('6. Session consolidation (<=45m stays 1 session) & flexible 30-40m splitting with preference inheritance', () => {
  const cat: EnvironmentCategory = {
    id: 'env_biz',
    ownerId: 'u1',
    name: 'Brand & Business',
    slug: 'brand-business',
    description: 'Brand execution and operations',
    subcategories: [],
    color: 'indigo',
    icon: 'briefcase',
    defaultSessionMinutes: 40,
    defaultEnergyTier: 'deep_focus',
    defaultSchedulingPreferences: {
      minSessionMinutes: 30,
      maxSessionMinutes: 40,
      requiredBreakMinutes: 10,
    },
    sortOrder: 1,
    archived: false,
  };

  const res = runDeterministicDistribution(
    makeBaseRequest({
      datesToPlan: ['2026-11-30'],
      availableMinutes: 240,
      environmentCategories: [cat],
      targets: [
        makeTarget({
          id: 't_small',
          title: 'Quick Ad Creative Check',
          category: 'business',
          environmentCategoryId: 'env_biz',
          totalUnits: 45,
          unitLabel: 'minutes',
          estimatedMinutesPerUnit: 1,
        }),
        makeTarget({
          id: 't_large',
          title: 'Quarterly Vendor Reconciliation',
          category: 'business',
          environmentCategoryId: 'env_biz',
          totalUnits: 110,
          unitLabel: 'minutes',
          estimatedMinutesPerUnit: 1,
        }),
      ],
    })
  );

  assert.equal(res.accounting.integrityPassed, true);

  const smallParts = res.tasks.filter((t) => t.targetId === 't_small');
  assert.equal(smallParts.length, 1, '<=45m one-time task should stay in 1 session');
  assert.equal(smallParts[0].estimatedMinutes, 45);

  const largeParts = res.tasks.filter((t) => t.targetId === 't_large');
  assert.equal(largeParts.length, 3, '110m task with 30-40m constraints should split into 3 parts');
  for (const part of largeParts) {
    assert.ok(part.estimatedMinutes >= 30 && part.estimatedMinutes <= 40);
  }
  assert.equal(
    largeParts.reduce((s, p) => s + p.estimatedMinutes, 0),
    110
  );
});

test('7. Dependencies and deadlines: chronological ordering, target-level ordering, and cascading unscheduled blocks', () => {
  const res = runDeterministicDistribution(
    makeBaseRequest({
      datesToPlan: ['2026-11-30', '2026-12-01'],
      availableMinutes: 60,
      targets: [
        makeTarget({
          id: 't_prereq',
          title: 'Step A: Research Suppliers',
          priority: 'medium',
          totalUnits: 40,
          unitLabel: 'minutes',
          estimatedMinutesPerUnit: 1,
        }),
        makeTarget({
          id: 't_downstream',
          title: 'Step B: Place Fabric Order',
          priority: 'critical', // higher priority, yet MUST wait for Step A!
          totalUnits: 40,
          unitLabel: 'minutes',
          estimatedMinutesPerUnit: 1,
          schedulingPreferences: {
            mustHappenAfterTargetId: 't_prereq',
          },
        }),
        // Impossible deadline target with a dependent task
        makeTarget({
          id: 't_missed_deadline',
          title: 'Expired Milestone',
          dueDate: '2026-11-29', // before DATES_4[0]
          totalUnits: 30,
          unitLabel: 'minutes',
          estimatedMinutesPerUnit: 1,
        }),
        makeTarget({
          id: 't_blocked_child',
          title: 'Post-Milestone Review',
          totalUnits: 30,
          unitLabel: 'minutes',
          estimatedMinutesPerUnit: 1,
          schedulingPreferences: {
            mustHappenAfterTargetId: 't_missed_deadline',
          },
        }),
      ],
    })
  );

  const stepA = res.tasks.find((t) => t.targetId === 't_prereq');
  const stepB = res.tasks.find((t) => t.targetId === 't_downstream');
  assert.ok(stepA && stepB);
  const aEndsBeforeBStarts =
    stepA.dayDate < stepB.dayDate ||
    (stepA.dayDate === stepB.dayDate && stepA.endTime! <= stepB.scheduledTime!);
  assert.equal(aEndsBeforeBStarts, true);

  assert.ok(
    res.unscheduledItems.some(
      (u) => u.targetId === 't_missed_deadline' && u.conditionCode === 'DEADLINE_WINDOW_EXHAUSTED'
    )
  );
  assert.ok(
    res.unscheduledItems.some(
      (u) => u.targetId === 't_blocked_child' && u.conditionCode === 'DEPENDENCY_BLOCKED'
    )
  );
});

test('8. Constraint validator rejects overlapping sessions, sleep collisions, capacity overflow, and cascades dependents', () => {
  const capacity = calculateHorizonCapacity({
    request: makeBaseRequest({
      datesToPlan: ['2026-11-30'],
      availableMinutes: 90,
      sleepSchedules: createDefaultSleepSchedule('u1'),
    }),
    preservedLockedTasks: [],
    preservedInProgressTasks: [],
  });

  const baseSession = (overrides: Partial<PlacedSession>): PlacedSession => ({
    sessionKey: 's1',
    workKey: 'w1',
    targetId: 't1',
    monthKey: '2026-11',
    dayDate: '2026-11-30',
    startMin: 540,
    endMin: 580,
    scheduledTime: '09:00',
    endTime: '09:40',
    timeBlock: 'morning',
    estimatedMinutes: 40,
    plannedUnits: 1,
    preservedCompletedUnits: 0,
    alreadyCompletedMinutes: 0,
    unitLabel: 'unit',
    title: 'Valid Task',
    category: 'business',
    environmentCategoryId: 'env_business',
    priority: 'high',
    isRegularMust: false,
    isFixedTime: false,
    dependsOnSessionKeys: [],
    dependsOnWorkKeys: [],
    effectivePrefs: {},
    aiRationale: 'test',
    preferenceMatch: 'flexible_fit',
    scheduleExplanation: {
      preferenceMatch: 'flexible_fit',
      summary: 'test',
      appliedConstraints: [],
    },
    ...overrides,
  });

  const placed: PlacedSession[] = [
    baseSession({ sessionKey: 's1', workKey: 'w1', title: 'Primary Slot' }),
    // Overlaps s1 (09:20-10:00 overlaps 09:00-09:40)
    baseSession({
      sessionKey: 's_overlap',
      workKey: 'w_overlap',
      title: 'Overlapping Slot',
      startMin: 560,
      endMin: 600,
      scheduledTime: '09:20',
      endTime: '10:00',
    }),
    // Dependent on rejected overlapping session -> must cascade reject
    baseSession({
      sessionKey: 's_dep_cascade',
      workKey: 'w_dep',
      title: 'Dependent After Overlap',
      startMin: 620,
      endMin: 650,
      scheduledTime: '10:20',
      endTime: '10:50',
      estimatedMinutes: 30,
      dependsOnSessionKeys: ['s_overlap'],
      dependsOnWorkKeys: ['w_overlap'],
    }),
    // Pre-dawn / sleep violation (02:00-02:30)
    baseSession({
      sessionKey: 's_sleep',
      workKey: 'w_sleep',
      title: 'Pre-Dawn Slot',
      startMin: 120,
      endMin: 150,
      scheduledTime: '02:00',
      endTime: '02:30',
      estimatedMinutes: 30,
    }),
    // Exceeds remaining 50m capacity (after s1 took 40m of 90m)
    baseSession({
      sessionKey: 's_overcap',
      workKey: 'w_overcap',
      title: 'Capacity Overflow Slot',
      startMin: 660,
      endMin: 720,
      scheduledTime: '11:00',
      endTime: '12:00',
      estimatedMinutes: 60,
    }),
  ];

  const validation = validateSchedule({
    placedSessions: placed,
    daysByDate: capacity.daysByDate,
    completedSourceIds: new Set(),
    todayDate: '2026-11-30',
    horizonDates: ['2026-11-30'],
  });

  assert.equal(validation.valid, false);
  assert.deepEqual(
    validation.acceptedSessions.map((s) => s.sessionKey),
    ['s1']
  );
  assert.equal(validation.rejectedSessions.length, 4);
  assert.equal(
    validation.rejectedSessions.find((r) => r.sessionKey === 's_dep_cascade')?.reasonCode,
    'DEPENDENCY_BLOCKED'
  );
  assert.equal(
    validation.rejectedSessions.find((r) => r.sessionKey === 's_sleep')?.reasonCode,
    'sleep_protected_overlap'
  );
  assert.equal(
    validation.rejectedSessions.find((r) => r.sessionKey === 's_overcap')?.reasonCode,
    'DAILY_CAPACITY_EXCEEDED'
  );
});

test('9. Partial task completion preserves completed progress and schedules only remaining work', () => {
  const res = runDeterministicDistribution(
    makeBaseRequest({
      datesToPlan: ['2026-11-30'],
      availableMinutes: 240,
      existingTasks: [
        makeTask({
          id: 'done_task',
          targetId: 't_existing',
          title: 'Already Done Task',
          isDone: true,
          status: 'done',
          estimatedMinutes: 60,
        }),
        makeTask({
          id: 'partial_task',
          targetId: 't_existing',
          title: 'Read Clean Architecture',
          status: 'partially_complete',
          plannedUnits: 40,
          completedUnits: 30,
          unitLabel: 'pages',
          estimatedMinutes: 80, // 10/40 remaining => 20m remaining!
        }),
      ],
      targets: [
        makeTarget({
          id: 't_existing',
          title: 'Read Clean Architecture',
          category: 'reading',
          totalUnits: 40,
          completedUnits: 30,
          unitLabel: 'pages',
        }),
      ],
    })
  );

  assert.equal(res.preservedCompletedCount, 1);
  assert.equal(
    res.tasks.some((t) => t.sourceTaskId === 'done_task'),
    false,
    'Done tasks must never be regenerated'
  );

  const partialOut = res.tasks.filter((t) => t.sourceTaskId === 'partial_task');
  assert.equal(partialOut.length, 1);
  assert.equal(partialOut[0].estimatedMinutes, 20);
  assert.equal(partialOut[0].plannedUnits, 10);
  assert.equal(partialOut[0].completedUnits, 30);
  assert.equal(partialOut[0].alreadyCompletedMinutes, 60);
});

test('10. AI Proposal Adapter enforces proposal-only boundary, sanitizes cycles, and uses deterministic pipeline', async () => {
  const mockAIService: ProposalAIService = {
    getCapabilities: () => ({
      providers: { gemini: true, anthropic: false, openai: false },
      providerStatus: {
        gemini: {
          enabled: true,
          configured: true,
          status: 'active',
          reason: 'Ready',
        },
        anthropic: {
          enabled: false,
          configured: false,
          status: 'disabled',
          reason: 'Not configured',
        },
        openai: {
          enabled: false,
          configured: false,
          status: 'disabled',
          reason: 'Not configured',
        },
      },
      activeProviders: ['gemini'],
      disabledProviders: ['anthropic', 'openai'],
      anyConfigured: true,
      allowedModels: { gemini: [] },
      routing: {} as ReturnType<ProposalAIService['getCapabilities']>['routing'],
    }),
    generateStructured: async () => ({
      data: {
        strategySummary: 'Split into research and execution.',
        weeklyPacingNote: 'Balanced across 4 days.',
        proposals: [
          {
            targetId: 't_ai',
            title: 'Draft Eid collection moodboard',
            plannedUnits: 1,
            unitLabel: 'deck',
            estimatedMinutes: 35,
            dependsOnIndices: [1], // introduces cycle with index 1; adapter must break cycle cleanly
            rationale: 'Establish visual direction first.',
          },
          {
            targetId: 't_ai',
            title: 'Finalize Fabricode fabric sourcing sheet',
            plannedUnits: 1,
            unitLabel: 'sheet',
            estimatedMinutes: 40,
            dependsOnIndices: [0],
            rationale: 'Depends on moodboard approval.',
          },
        ],
      } as never,
      meta: {
        requestId: 'req_1',
        taskType: 'goal_decomposition',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        latencyMs: 120,
        attempts: 1,
        usedFallback: false,
        attemptedModels: ['gemini-2.5-flash'],
        usage: { inputTokens: 100, outputTokens: 80, totalTokens: 180, estimatedCostUsd: 0 },
        timestamp: new Date().toISOString(),
        executionTrace: [],
      },
    }),
  };

  const res = await runDistributionEngine(
    makeBaseRequest({
      distributionMode: 'ai',
      datesToPlan: DATES_4,
      availableMinutes: 180,
      externalBusyBlocks: [
        {
          dayDate: DATES_4[0],
          startTime: '08:30',
          endTime: '11:00',
          title: 'Client Shoot',
        },
      ],
      targets: [
        makeTarget({
          id: 't_ai',
          title: 'Launch Eid Collection',
          priority: 'high',
          totalUnits: 2,
          unitLabel: 'deliverables',
        }),
      ],
    }),
    { aiService: mockAIService }
  );

  assert.equal(res.generationMethod, 'ai');
  assert.equal(res.accounting.integrityPassed, true);
  assert.equal(res.tasks.length, 2);
  // All slots deterministically placed outside Client Shoot (08:30-11:00) and sleep
  for (const t of res.tasks) {
    assert.ok(t.scheduledTime && t.endTime);
    if (t.dayDate === DATES_4[0]) {
      const overlapsShoot = t.scheduledTime < '11:00' && t.endTime > '08:30';
      assert.equal(overlapsShoot, false);
    }
  }
});

test('11. Recurring target across multiple dates keeps unique identities for scheduled, pending, and incomplete occurrences while preserving partial progress', () => {
  const dailySub = makeSubcategory({
    id: 'sub_daily_reg',
    categoryId: 'env_health',
    name: 'Daily Drill',
    slug: 'daily-drill',
    recurrenceType: 'daily',
  });

  // Day 1 (Nov 30): 90m available (fits 30m recurring + 30m partial remaining)
  // Day 2 (Dec 01): 0m override (recurring occurrence cannot fit -> unique pending entry for Dec 01)
  // Day 3 (Dec 02): 0m override (recurring occurrence cannot fit -> unique pending entry for Dec 02)
  const res = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: '2026-11-30',
      datesToPlan: ['2026-11-30', '2026-12-01', '2026-12-02'],
      availableMinutes: 90,
      dailyAvailabilityOverrides: {
        '2026-12-01': 0,
        '2026-12-02': 0,
      },
      unlimitedHorizon: true,
      maxHorizonDays: 3,
      subcategories: [dailySub],
      existingTasks: [
        makeTask({
          id: 'partial_1',
          targetId: 't_partial',
          title: 'Write Spec Doc',
          status: 'partially_complete',
          plannedUnits: 4,
          completedUnits: 2,
          unitLabel: 'sections',
          estimatedMinutes: 60, // 2/4 remaining => 30m remaining
        }),
      ],
      targets: [
        makeTarget({
          id: 't_rec_daily',
          title: 'Daily Standup Prep',
          category: 'health',
          environmentCategoryId: 'env_health',
          subcategoryId: 'sub_daily_reg',
          defaultSessionMinutes: 30,
          totalUnits: 3,
          splittable: false,
        }),
        makeTarget({
          id: 't_partial',
          title: 'Write Spec Doc',
          category: 'business',
          totalUnits: 4,
          completedUnits: 2,
          unitLabel: 'sections',
          estimatedMinutesPerUnit: 15,
        }),
      ],
    })
  );

  assert.equal(res.accounting.integrityPassed, true);

  // Day 1 scheduled cleanly for both daily recurring and partial remainder
  const recScheduled = res.tasks.filter((t) => t.targetId === 't_rec_daily');
  assert.deepEqual(
    recScheduled.map((t) => t.dayDate),
    ['2026-11-30']
  );

  const partialScheduled = res.tasks.filter((t) => t.sourceTaskId === 'partial_1');
  assert.equal(partialScheduled.length, 1);
  assert.equal(partialScheduled[0].completedUnits, 2);
  assert.equal(partialScheduled[0].plannedUnits, 2);
  assert.equal(partialScheduled[0].estimatedMinutes, 30);

  // Pending / incomplete occurrences on Dec 01 and Dec 02 must BOTH retain distinct dayDate & unique unscheduled IDs
  const recPending = res.pendingItems.filter((p) => p.targetId === 't_rec_daily');
  assert.equal(recPending.length, 2);
  assert.deepEqual(
    recPending.map((p) => p.dayDate).sort(),
    ['2026-12-01', '2026-12-02']
  );

  const recUnscheduledIds = res.unscheduledItems
    .filter((u) => u.targetId === 't_rec_daily')
    .map((u) => u.id);
  assert.equal(new Set(recUnscheduledIds).size, 2);
});

test('12. Regular Must plannedUnits remains stable when unlimitedHorizon expands datesToPlan', () => {
  const dailySub = makeSubcategory({
    id: 'sub_must_units',
    categoryId: 'env_reading',
    name: 'Daily Pages',
    slug: 'daily-pages',
    recurrenceType: 'daily',
  });

  const mustPagesTarget = makeTarget({
    id: 't_must_pages',
    title: 'Daily Quran Reading',
    category: 'reading',
    environmentCategoryId: 'env_reading',
    subcategoryId: 'sub_must_units',
    unitLabel: 'pages',
    totalUnits: 100,
    completedUnits: 0,
    estimatedMinutesPerUnit: 4,
    defaultSessionMinutes: 40, // 40m / 4m = 10 pages per occurrence
    splittable: false,
  });

  const mustMinutesTarget = makeTarget({
    id: 't_must_minutes',
    title: 'Daily Mobility',
    category: 'health',
    environmentCategoryId: 'env_reading',
    subcategoryId: 'sub_must_units',
    unitLabel: 'minutes',
    totalUnits: 1200, // more than the whole horizon plans, so no occurrence is limited by the total
    completedUnits: 0,
    defaultSessionMinutes: 30, // 30m / 1m = 30 minutes per occurrence
    splittable: false,
  });

  const shortHorizonRes = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: '2026-11-30',
      datesToPlan: ['2026-11-30', '2026-12-01'],
      availableMinutes: 240,
      unlimitedHorizon: false,
      subcategories: [dailySub],
      targets: [mustPagesTarget, mustMinutesTarget],
    })
  );

  // Add a huge flexible target so unlimitedHorizon extends datesToPlan well beyond 2 days
  const expandedHorizonRes = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: '2026-11-30',
      datesToPlan: ['2026-11-30', '2026-12-01'],
      availableMinutes: 180,
      unlimitedHorizon: true,
      horizonChunkDays: 2,
      maxHorizonDays: 20,
      subcategories: [dailySub],
      targets: [
        mustPagesTarget,
        mustMinutesTarget,
        makeTarget({
          id: 't_flex_backlog',
          title: 'Large Flexible Course',
          category: 'skills',
          priority: 'medium',
          unitLabel: 'minutes',
          totalUnits: 600,
          estimatedMinutesPerUnit: 1,
          splittable: true,
        }),
      ],
    })
  );

  assert.ok(
    expandedHorizonRes.effectiveHorizonDays > shortHorizonRes.effectiveHorizonDays,
    `Expected unlimitedHorizon to expand datesToPlan beyond ${shortHorizonRes.effectiveHorizonDays} days, got ${expandedHorizonRes.effectiveHorizonDays}`
  );

  const shortPages = shortHorizonRes.tasks.filter((t) => t.targetId === 't_must_pages');
  const expandedPages = expandedHorizonRes.tasks.filter((t) => t.targetId === 't_must_pages');
  assert.equal(shortPages.length, 2);
  assert.ok(expandedPages.length > 2);
  for (const occ of shortPages) {
    assert.equal(occ.plannedUnits, 10);
  }
  for (const occ of expandedPages) {
    assert.equal(
      occ.plannedUnits,
      10,
      `Regular Must plannedUnits must stay 10 regardless of horizon length, got ${occ.plannedUnits}`
    );
  }

  const expandedMins = expandedHorizonRes.tasks.filter((t) => t.targetId === 't_must_minutes');
  assert.ok(expandedMins.length > 2);
  for (const occ of expandedMins) {
    assert.equal(occ.plannedUnits, 30);
  }
});

test('13. weekly_frequency counts existing locked/completed occurrences in the same week across in-horizon and off-horizon dates', () => {
  const weeklySub = makeSubcategory({
    id: 'sub_weekly_3x',
    categoryId: 'env_skills',
    name: 'Weekly Drills',
    slug: 'weekly-drills',
    recurrenceType: 'weekly_frequency',
    recurrenceConfig: { sessionsPerWeek: 3, weekdays: [1, 3, 5] }, // Mon, Wed, Fri
  });

  // Case A: 1 done (Mon Nov 30) + 1 locked (Wed Dec 02) in-horizon; cancelled & unlocked pending must NOT count -> 1 new session needed
  const resInHorizon = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: '2026-11-30',
      datesToPlan: ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'],
      availableMinutes: 240,
      weekendMinutes: 240,
      subcategories: [weeklySub],
      existingTasks: [
        makeTask({
          id: 'ex_done',
          targetId: 't_weekly_3x',
          dayDate: '2026-11-30',
          isDone: true,
          status: 'done',
          plannedUnits: 1,
          estimatedMinutes: 30,
        }),
        makeTask({
          id: 'ex_locked',
          targetId: 't_weekly_3x',
          dayDate: '2026-12-02',
          locked: true,
          status: 'pending',
          scheduledTime: '09:00',
          plannedUnits: 1,
          estimatedMinutes: 30,
        }),
        makeTask({
          id: 'ex_cancelled',
          targetId: 't_weekly_3x',
          dayDate: '2026-12-03',
          locked: true,
          status: 'cancelled',
          plannedUnits: 1,
          estimatedMinutes: 30,
        }),
        makeTask({
          id: 'ex_pending_unlocked',
          targetId: 't_weekly_3x',
          dayDate: '2026-12-04',
          isDone: false,
          locked: false,
          status: 'pending',
          plannedUnits: 1,
          estimatedMinutes: 30,
        }),
      ],
      targets: [
        makeTarget({
          id: 't_weekly_3x',
          title: 'Algorithm Practice',
          category: 'skills',
          environmentCategoryId: 'env_skills',
          subcategoryId: 'sub_weekly_3x',
          totalUnits: 6,
          completedUnits: 1,
          defaultSessionMinutes: 30,
          splittable: false,
        }),
      ],
    })
  );

  const newlyScheduledA = resInHorizon.tasks.filter((t) => t.targetId === 't_weekly_3x');
  assert.equal(newlyScheduledA.length, 1, 'Expected 3 - 2 = 1 remaining weekly session');
  assert.equal(newlyScheduledA[0].dayDate, '2026-12-04');
  assert.equal(resInHorizon.accounting.unresolvedConflictsCount, 0);

  // Case B: 1 done earlier in same Sun-Sat week (Sun Nov 29, outside datesToPlan) + 1 locked in-horizon (Tue Dec 01)
  // for a 2x/week subcategory -> quota already met (0 new sessions, no spurious NO_ELIGIBLE_RECURRENCE_DATE error)
  const weeklySub2x = makeSubcategory({
    id: 'sub_weekly_2x',
    categoryId: 'env_skills',
    name: 'Weekly 2x',
    slug: 'weekly-2x',
    recurrenceType: 'weekly_frequency',
    recurrenceConfig: { sessionsPerWeek: 2, weekdays: [2, 4] },
  });

  const resQuotaMet = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: '2026-12-01',
      datesToPlan: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'],
      availableMinutes: 240,
      weekendMinutes: 240,
      subcategories: [weeklySub2x],
      existingTasks: [
        makeTask({
          id: 'ex_sun_done',
          targetId: 't_weekly_2x',
          dayDate: '2026-11-29',
          isDone: true,
          status: 'done',
          plannedUnits: 1,
          estimatedMinutes: 30,
        }),
        makeTask({
          id: 'ex_tue_locked',
          targetId: 't_weekly_2x',
          dayDate: '2026-12-01',
          locked: true,
          status: 'pending',
          scheduledTime: '09:00',
          plannedUnits: 1,
          estimatedMinutes: 30,
        }),
      ],
      targets: [
        makeTarget({
          id: 't_weekly_2x',
          title: 'Mock Interview',
          category: 'skills',
          environmentCategoryId: 'env_skills',
          subcategoryId: 'sub_weekly_2x',
          totalUnits: 4,
          completedUnits: 1,
          defaultSessionMinutes: 30,
          splittable: false,
        }),
      ],
    })
  );

  assert.equal(resQuotaMet.tasks.filter((t) => t.targetId === 't_weekly_2x').length, 0);
  assert.equal(
    resQuotaMet.unscheduledItems.some((u) => u.targetId === 't_weekly_2x'),
    false,
    'Satisfied weekly quota must not emit NO_ELIGIBLE_RECURRENCE_DATE'
  );
  assert.equal(resQuotaMet.accounting.unresolvedConflictsCount, 0);

  // Case C: 1 off-horizon done (Sun Nov 29) for 3x/week subcategory planning Tue-Fri -> schedules 2 remaining sessions
  const resOffHorizonPartial = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: '2026-12-01',
      datesToPlan: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'],
      availableMinutes: 240,
      weekendMinutes: 240,
      subcategories: [weeklySub],
      existingTasks: [
        makeTask({
          id: 'ex_sun_done_only',
          targetId: 't_weekly_3x_b',
          dayDate: '2026-11-29',
          isDone: true,
          status: 'done',
          plannedUnits: 1,
          estimatedMinutes: 30,
        }),
      ],
      targets: [
        makeTarget({
          id: 't_weekly_3x_b',
          title: 'System Design Drill',
          category: 'skills',
          environmentCategoryId: 'env_skills',
          subcategoryId: 'sub_weekly_3x',
          totalUnits: 6,
          completedUnits: 1,
          defaultSessionMinutes: 30,
          splittable: false,
        }),
      ],
    })
  );

  assert.equal(resOffHorizonPartial.tasks.filter((t) => t.targetId === 't_weekly_3x_b').length, 2);
  assert.equal(resOffHorizonPartial.accounting.unresolvedConflictsCount, 0);
});

test('14. Capacity-based future deferrals do not become hard errors or increment unresolvedConflictsCount while genuine hard constraints stay unchanged', () => {
  // 1) Capacity overflow in a bounded horizon -> pending deferral, zero error conflicts
  const deferredRes = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: '2026-11-30',
      datesToPlan: ['2026-11-30', '2026-12-01'],
      availableMinutes: 60,
      unlimitedHorizon: false,
      targets: [
        makeTarget({
          id: 't_overflow_flex',
          title: 'Large Flexible Refactor',
          priority: 'high',
          unitLabel: 'minutes',
          totalUnits: 240,
          estimatedMinutesPerUnit: 1,
          splittable: true,
        }),
      ],
    })
  );

  assert.equal(
    deferredRes.tasks.reduce((s, t) => s + t.estimatedMinutes, 0),
    120
  );
  assert.equal(deferredRes.pendingItems.length, 1);
  assert.equal(deferredRes.pendingItems[0].hardConstraint, false);
  assert.equal(deferredRes.pendingItems[0].conditionCode, 'DAILY_CAPACITY_EXCEEDED');
  assert.equal(deferredRes.pendingItems[0].estimatedMinutes, 120);
  assert.equal(
    deferredRes.conflicts.filter((c) => c.severity === 'error').length,
    0,
    'Capacity-based future deferrals must not be emitted as error conflicts'
  );
  assert.equal(deferredRes.accounting.unresolvedConflictsCount, 0);

  // 2) Genuine hard-constraint blockers in standard planning must still emit error conflicts and increment unresolvedConflictsCount
  const inactiveSub = makeSubcategory({
    id: 'sub_inactive_hard',
    categoryId: 'env_business',
    name: 'Paused Brand',
    slug: 'paused-brand',
    recurrenceType: 'daily',
    status: 'inactive',
  });

  const hardConflictRes = runDeterministicDistribution(
    makeBaseRequest({
      todayDate: '2026-11-30',
      datesToPlan: ['2026-11-30'],
      availableMinutes: 240,
      unlimitedHorizon: false,
      subcategories: [inactiveSub],
      externalBusyBlocks: [
        {
          dayDate: '2026-11-30',
          startTime: '08:30',
          endTime: '12:00',
          title: 'Client Keynote',
        },
      ],
      targets: [
        makeTarget({
          id: 't_fixed_gcal',
          title: 'Fixed Morning Broadcast',
          priority: 'critical',
          totalUnits: 1,
          estimatedMinutesPerUnit: 30,
          schedulingPreferences: {
            preferredTimeWindows: ['morning'],
            timeFlexibility: 'fixed_time',
          },
        }),
        makeTarget({
          id: 't_expired_deadline',
          title: 'Expired Tax Filing',
          dueDate: '2026-11-20',
          totalUnits: 1,
          estimatedMinutesPerUnit: 30,
        }),
        makeTarget({
          id: 't_dep_blocked',
          title: 'Post-Tax Confirmation',
          totalUnits: 1,
          estimatedMinutesPerUnit: 30,
          schedulingPreferences: {
            mustHappenAfterTargetId: 't_expired_deadline',
          },
        }),
        makeTarget({
          id: 't_inactive_hard',
          title: 'Archived Brand Work',
          category: 'business',
          environmentCategoryId: 'env_business',
          subcategoryId: 'sub_inactive_hard',
          totalUnits: 1,
          estimatedMinutesPerUnit: 30,
        }),
      ],
    })
  );

  const hardErrors = hardConflictRes.conflicts.filter((c) => c.severity === 'error');
  assert.equal(hardErrors.length, 4);
  assert.equal(hardConflictRes.accounting.unresolvedConflictsCount, 4);
  assert.ok(hardErrors.some((c) => c.targetId === 't_fixed_gcal' && c.resolutionStatus === 'unresolved'));
  assert.ok(
    hardErrors.some((c) => c.targetId === 't_expired_deadline' && c.conditionCode === 'DEADLINE_WINDOW_EXHAUSTED')
  );
  assert.ok(
    hardErrors.some((c) => c.targetId === 't_dep_blocked' && c.conditionCode === 'DEPENDENCY_BLOCKED')
  );
  assert.ok(
    hardErrors.some((c) => c.targetId === 't_inactive_hard' && c.reasonCode === 'SUBCATEGORY_INACTIVE')
  );
});

test('15. Incomplete mandatory recurrence blocks dependent target work', () => {
  const dailySub = makeSubcategory({
    id: 'sub_daily_dependency',
    categoryId: 'env_health',
    name: 'Daily prerequisite',
    slug: 'daily-prerequisite',
    recurrenceType: 'daily',
  });

  const res = runDeterministicDistribution(
    makeBaseRequest({
      datesToPlan: ['2026-11-30', '2026-12-01'],
      availableMinutes: 240,
      dailyAvailabilityOverrides: {
        '2026-11-30': 0,
        '2026-12-01': 90,
      },
      subcategories: [dailySub],
      targets: [
        makeTarget({
          id: 't_daily_prerequisite',
          title: 'Complete daily prerequisite',
          category: 'health',
          environmentCategoryId: 'env_health',
          subcategoryId: 'sub_daily_dependency',
          defaultSessionMinutes: 60,
          totalUnits: 2,
          estimatedMinutesPerUnit: 1,
          splittable: true,
        }),
        makeTarget({
          id: 't_dependent_after_daily',
          title: 'Dependent follow-up',
          totalUnits: 30,
          unitLabel: 'minutes',
          estimatedMinutesPerUnit: 1,
          schedulingPreferences: {
            mustHappenAfterTargetId: 't_daily_prerequisite',
          },
        }),
      ],
    })
  );

  const prerequisiteSessions = res.tasks.filter((t) => t.targetId === 't_daily_prerequisite');
  assert.deepEqual(
    prerequisiteSessions.map((t) => [t.dayDate, t.estimatedMinutes]),
    [['2026-12-01', 30], ['2026-12-01', 30]]
  );
  assert.equal(
    res.tasks.some((t) => t.targetId === 't_dependent_after_daily'),
    false,
    'A missing mandatory occurrence must not satisfy a target-level dependency.'
  );
  assert.ok(
    res.unscheduledItems.some(
      (u) => u.targetId === 't_dependent_after_daily' && u.conditionCode === 'DEPENDENCY_BLOCKED'
    )
  );
});

test('16. Daily session count and maximum duration are both respected without explicit max-session preference', () => {
  const category: EnvironmentCategory = {
    id: 'env_biz',
    ownerId: 'u1',
    name: 'Brand & Business',
    slug: 'brand-business',
    description: 'Brand execution and operations',
    subcategories: [],
    color: 'indigo',
    icon: 'briefcase',
    defaultSessionMinutes: 60,
    defaultEnergyTier: 'deep_focus',
    sortOrder: 1,
    archived: false,
  };

  const res = runDeterministicDistribution(
    makeBaseRequest({
      datesToPlan: DATES_4,
      availableMinutes: 300,
      weekendMinutes: 300,
      environmentCategories: [category],
      targets: [
        makeTarget({
          id: 't_daily_session_limit',
          title: 'Long-form project work',
          category: 'business',
          environmentCategoryId: 'env_biz',
          totalUnits: 300,
          unitLabel: 'minutes',
          estimatedMinutesPerUnit: 1,
          schedulingPreferences: {
            maxSessionsPerDay: 2,
          },
        }),
      ],
    })
  );

  assert.equal(res.accounting.integrityPassed, true);
  assert.equal(res.unscheduledItems.length, 0);
  assert.equal(
    res.tasks.reduce((total, task) => total + task.estimatedMinutes, 0),
    300
  );

  const sessionsByDate = new Map<string, typeof res.tasks>();
  for (const task of res.tasks) {
    const daySessions = sessionsByDate.get(task.dayDate) ?? [];
    daySessions.push(task);
    sessionsByDate.set(task.dayDate, daySessions);
  }

  for (const daySessions of sessionsByDate.values()) {
    assert.ok(
      daySessions.length <= 2,
      'A work item must not exceed maxSessionsPerDay.'
    );
    assert.ok(
      daySessions.every((task) => task.estimatedMinutes <= 60),
      'A session must not exceed the category default maximum session duration.'
    );
  }
});


test('Existing-task dependencies remain blocking when prerequisites are outside the horizon or preserved as locked/in-progress', () => {
  const scenarios: Array<{
    name: string;
    prerequisite?: DistributionTaskInput;
    prerequisiteId: string;
  }> = [
    {
      name: 'outside the planning horizon',
      prerequisiteId: 'future_prerequisite',
      prerequisite: makeTask({
        id: 'future_prerequisite',
        targetId: 't_prerequisite',
        dayDate: '2026-12-10',
        estimatedMinutes: 30,
        status: 'pending',
      }),
    },
    {
      name: 'preserved as locked',
      prerequisiteId: 'locked_prerequisite',
      prerequisite: makeTask({
        id: 'locked_prerequisite',
        targetId: 't_prerequisite',
        dayDate: DATES_4[0],
        estimatedMinutes: 30,
        scheduledTime: '08:00',
        locked: true,
        status: 'pending',
      }),
    },
    {
      name: 'preserved as in progress',
      prerequisiteId: 'active_prerequisite',
      prerequisite: makeTask({
        id: 'active_prerequisite',
        targetId: 't_prerequisite',
        dayDate: DATES_4[0],
        estimatedMinutes: 30,
        scheduledTime: '08:00',
        status: 'in_progress',
      }),
    },
    {
      name: 'cancelled',
      prerequisiteId: 'cancelled_prerequisite',
      prerequisite: makeTask({
        id: 'cancelled_prerequisite',
        targetId: 't_prerequisite',
        dayDate: DATES_4[0],
        estimatedMinutes: 30,
        status: 'cancelled',
      }),
    },
    {
      name: 'missing',
      prerequisiteId: 'deleted_prerequisite',
    },
  ];

  for (const scenario of scenarios) {
    const prerequisiteId = scenario.prerequisiteId;
    const dependent = makeTask({
      id: `dependent_on_${prerequisiteId}`,
      targetId: 't_dependent',
      dayDate: DATES_4[0],
      estimatedMinutes: 30,
      dependsOnTaskIds: [prerequisiteId],
    });

    const res = runDeterministicDistribution(
      makeBaseRequest({
        datesToPlan: [DATES_4[0], DATES_4[1]],
        existingTasks: [...(scenario.prerequisite ? [scenario.prerequisite] : []), dependent],
        targets: [],
      })
    );

    assert.equal(
      res.tasks.some((task) => task.sourceTaskId === dependent.id),
      false,
      `Dependent task must not be scheduled when prerequisite is ${scenario.name}`
    );
    assert.ok(
      res.unscheduledItems.some(
        (item) =>
          item.sourceTaskId === dependent.id &&
          item.reasonCode === 'DEPENDENCY_BLOCKED'
      ),
      `Dependent task must remain pending when prerequisite is ${scenario.name}`
    );
  }
});
