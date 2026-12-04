import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyAdaptiveDurationMultiplier,
  computePerformanceProfile,
  resolveConfidenceStage,
  type SchedulingFeedback,
} from '../../shared/adaptiveLearning.ts';
import {
  computeDailyReviewSummaryStats,
  exportExecutionHistoryToCsv,
  exportExecutionHistoryToJson,
  type TaskExecutionLog,
} from '../../shared/executionHistory.ts';
import type { DailyTask, TargetCategory } from '../../src/types.ts';
import { optimizeWeeklyWorkload } from '../scheduling/weeklyOptimizer.ts';

function makeLog(overrides: Partial<TaskExecutionLog> & { id: string }): TaskExecutionLog {
  return {
    ownerId: 'user_1',
    taskId: `tsk_${overrides.id}`,
    taskTitle: `Task ${overrides.id}`,
    targetId: 'tgt_1',
    category: 'skills',
    dayDate: '2026-11-20',
    plannedDurationMinutes: 60,
    actualDurationMinutes: 60,
    plannedUnits: 1,
    completedUnits: 1,
    unitLabel: 'session',
    outcome: 'completed',
    startedAtIso: '2026-11-20T04:00:00.000Z', // 10:00 Asia/Dhaka (morning)
    completedAtIso: '2026-11-20T05:00:00.000Z',
    scheduleRevision: 1,
    eventId: `evt_${overrides.id}`,
    createdAtIso: '2026-11-20T05:00:00.000Z',
    ...overrides,
  };
}

test('computeDailyReviewSummaryStats and CSV/JSON export compute deterministic totals', () => {
  const tasks: DailyTask[] = [
    {
      id: 't1',
      ownerId: 'u1',
      targetId: 'tgt_1',
      monthKey: '2026-11',
      dayDate: '2026-11-20',
      title: 'Read Chapter 4',
      category: 'reading',
      plannedUnits: 30,
      completedUnits: 30,
      unitLabel: 'pages',
      estimatedMinutes: 60,
      timeBlock: 'morning',
      isDone: true,
      status: 'done',
      aiRationale: '',
    },
    {
      id: 't2',
      ownerId: 'u1',
      targetId: 'tgt_2',
      monthKey: '2026-11',
      dayDate: '2026-11-20',
      title: 'Course Lab',
      category: 'skills',
      plannedUnits: 2,
      completedUnits: 1,
      unitLabel: 'modules',
      estimatedMinutes: 60,
      timeBlock: 'afternoon',
      isDone: false,
      status: 'partially_complete',
      aiRationale: '',
    },
    {
      id: 't3',
      ownerId: 'u1',
      targetId: 'tgt_2',
      monthKey: '2026-11',
      dayDate: '2026-11-20',
      title: 'Backlog item',
      category: 'skills',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'unit',
      estimatedMinutes: 30,
      timeBlock: 'anytime',
      isDone: false,
      status: 'unscheduled',
      aiRationale: '',
    },
  ];

  const logs: TaskExecutionLog[] = [
    makeLog({
      id: '1',
      taskId: 't1',
      taskTitle: 'Read Chapter 4',
      category: 'reading',
      plannedDurationMinutes: 60,
      actualDurationMinutes: 75,
      outcome: 'completed',
    }),
  ];

  const stats = computeDailyReviewSummaryStats({
    tasks,
    dayDate: '2026-11-20',
    logs,
  });

  // Unscheduled task t3 excluded -> 2 planned tasks, 120 plannedMinutes
  assert.equal(stats.plannedTasksCount, 2);
  assert.equal(stats.completedTasksCount, 1);
  assert.equal(stats.partialTasksCount, 1);
  assert.equal(stats.plannedMinutes, 120);
  // t1 uses logged 75m + t2 uses 50% of 60m = 30m => 105m
  assert.equal(stats.completedMinutes, 105);
  // (1 + 0.5*1)/2 = 75%
  assert.equal(stats.completionScore, 75);

  const csv = exportExecutionHistoryToCsv(logs);
  assert.ok(csv.includes('taskTitle'));
  assert.ok(csv.includes('Read Chapter 4'));
  assert.ok(csv.includes('75'));

  const json = JSON.parse(exportExecutionHistoryToJson({ logs, reviews: [] }));
  assert.equal(json.logCount, 1);
  assert.equal(json.taskExecutionLogs[0].taskId, 't1');
});

test('computePerformanceProfile enforces confidence stages, outlier exclusion, bounds, toggles, overrides, and reset', () => {
  assert.equal(resolveConfidenceStage(0), 'initial');
  assert.equal(resolveConfidenceStage(4), 'initial');
  assert.equal(resolveConfidenceStage(5), 'learning');
  assert.equal(resolveConfidenceStage(14), 'learning');
  assert.equal(resolveConfidenceStage(15), 'developing');
  assert.equal(resolveConfidenceStage(29), 'developing');
  assert.equal(resolveConfidenceStage(30), 'established');

  // 4 logs -> initial stage, multiplier stays neutral 1.0x
  const initialLogs = Array.from({ length: 4 }, (_, i) =>
    makeLog({
      id: `init_${i}`,
      category: 'skills',
      plannedDurationMinutes: 60,
      actualDurationMinutes: 90,
      createdAtIso: `2026-11-1${i}T10:00:00.000Z`,
    })
  );
  const initialProfile = computePerformanceProfile({
    ownerId: 'u1',
    logs: initialLogs,
  });
  assert.equal(initialProfile.confidenceStage, 'initial');
  assert.equal(initialProfile.overallDurationMultiplier, 1);
  assert.equal(
    applyAdaptiveDurationMultiplier({
      estimatedMinutes: 60,
      category: 'skills',
      profile: initialProfile,
    }).adjustedMinutes,
    60
  );

  // 16 logs in skills taking 120m vs 60m planned (2.0x raw) + 2 extreme outliers (>2.5x and <0.25x)
  const devLogs: TaskExecutionLog[] = [
    ...Array.from({ length: 16 }, (_, i) =>
      makeLog({
        id: `dev_${i}`,
        category: 'skills',
        plannedDurationMinutes: 60,
        actualDurationMinutes: 120,
        createdAtIso: `2026-11-${String(i + 1).padStart(2, '0')}T10:00:00.000Z`,
      })
    ),
    makeLog({
      id: 'outlier_high',
      category: 'skills',
      plannedDurationMinutes: 60,
      actualDurationMinutes: 300, // 5.0x -> excluded
      createdAtIso: '2026-11-18T10:00:00.000Z',
    }),
    makeLog({
      id: 'outlier_low',
      category: 'skills',
      plannedDurationMinutes: 60,
      actualDurationMinutes: 5, // 0.083x -> excluded
      createdAtIso: '2026-11-19T10:00:00.000Z',
    }),
  ];

  const devProfile = computePerformanceProfile({
    ownerId: 'u1',
    logs: devLogs,
  });
  assert.equal(devProfile.confidenceStage, 'developing');
  assert.equal(devProfile.outlierExcludedCount, 2);
  // Bounded max 1.35 even though raw ratio is 2.0
  assert.ok(devProfile.categoryMetrics.skills.boundedDurationMultiplier <= 1.35);
  assert.ok(devProfile.categoryMetrics.skills.boundedDurationMultiplier > 1);
  assert.equal(devProfile.bestTimeWindow, 'morning');

  // Disabled category forces neutral 1.0x
  const disabledProfile = computePerformanceProfile({
    ownerId: 'u1',
    logs: devLogs,
    disabledCategories: ['skills'],
  });
  assert.equal(disabledProfile.categoryMetrics.skills.disabled, true);
  assert.equal(disabledProfile.categoryMetrics.skills.boundedDurationMultiplier, 1);

  // User override + reset preserving raw logs
  const feedback: SchedulingFeedback[] = [
    {
      id: 'fb_1',
      ownerId: 'u1',
      feedbackType: 'duration_override',
      category: 'reading' as TargetCategory,
      targetMultiplier: 0.8,
      reason: 'Fast reader',
      createdAtIso: '2026-11-19T12:00:00.000Z',
    },
  ];
  const overridden = computePerformanceProfile({
    ownerId: 'u1',
    logs: devLogs,
    feedback,
  });
  assert.equal(overridden.categoryMetrics.reading.boundedDurationMultiplier, 0.8);

  // Reset after all existing logs resets confidence back to initial without deleting devLogs
  const resetProfile = computePerformanceProfile({
    ownerId: 'u1',
    logs: devLogs,
    feedback: [
      ...feedback,
      {
        id: 'fb_reset',
        ownerId: 'u1',
        feedbackType: 'reset',
        reason: 'Fresh baseline',
        createdAtIso: '2026-11-21T00:00:00.000Z',
      },
    ],
  });
  assert.equal(devLogs.length, 18); // historical logs intact
  assert.equal(resetProfile.completedSampleSize, 0);
  assert.equal(resetProfile.confidenceStage, 'initial');
});

test('optimizeWeeklyWorkload applies bounded multiplier only to newly proposed AI tasks and preserves locked/existing durations', () => {
  const establishedLogs = Array.from({ length: 30 }, (_, i) =>
    makeLog({
      id: `est_${i}`,
      category: 'skills',
      plannedDurationMinutes: 60,
      actualDurationMinutes: 90, // 1.5x -> clamped to 1.35x
      createdAtIso: `2026-10-${String((i % 28) + 1).padStart(2, '0')}T05:00:00.000Z`,
    })
  );
  const profile = computePerformanceProfile({
    ownerId: 'u1',
    logs: establishedLogs,
  });
  assert.equal(profile.confidenceStage, 'established');
  assert.equal(profile.categoryMetrics.skills.boundedDurationMultiplier, 1.35);

  const result = optimizeWeeklyWorkload({
    datesToPlan: ['2026-11-22', '2026-11-23'],
    todayDate: '2026-11-22',
    monthKey: '2026-11',
    daysLeftInMonth: 9,
    availableMinutes: 300,
    weekendMinutes: 300,
    targets: [
      {
        id: 'tgt_skills',
        title: 'Master React',
        category: 'skills',
        unitLabel: 'modules',
        totalUnits: 10,
        completedUnits: 0,
        dueDate: '2026-11-28',
        priority: 'high',
      },
    ],
    proposedTasks: [
      {
        targetId: 'tgt_skills',
        dayDate: '2026-11-22',
        title: 'Build Component Module',
        category: 'skills',
        plannedUnits: 1,
        unitLabel: 'module',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        aiRationale: 'New AI task',
      },
      {
        sourceTaskId: 'existing_1',
        targetId: 'tgt_skills',
        dayDate: '2026-11-23',
        title: 'Existing User Task',
        category: 'skills',
        plannedUnits: 1,
        unitLabel: 'module',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        aiRationale: 'Existing',
      },
    ],
    existingTasks: [
      {
        id: 'locked_1',
        targetId: 'tgt_skills',
        dayDate: '2026-11-22',
        title: 'Locked Session',
        category: 'skills',
        plannedUnits: 1,
        unitLabel: 'session',
        estimatedMinutes: 45,
        scheduledTime: '09:00',
        isDone: false,
        status: 'pending',
        locked: true,
      },
    ],
    externalBusyBlocks: [],
    performanceProfile: profile,
  });

  const newAiTask = result.tasks.find((t) => t.title === 'Build Component Module');
  const existingTask = result.tasks.find((t) => t.title === 'Existing User Task');

  assert.ok(newAiTask, 'New AI task should be scheduled');
  // 60 * 1.35 = 81 -> rounded to nearest 5m = 80m
  assert.equal(newAiTask.estimatedMinutes, 80);

  assert.ok(existingTask, 'Existing sourceTaskId task should remain unscaled');
  assert.equal(existingTask.estimatedMinutes, 60);
});
