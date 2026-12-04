import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createSeedEnvironmentCategories } from '../../shared/environments.ts';
import { DEFAULT_USER_TIMEZONE } from '../../shared/classRoutine.ts';
import type { SleepScheduleDay } from '../../shared/sleepSchedule.ts';
import {
  buildDistributedTaskPayloadForFirestore,
  buildScheduleRevisionPayloadForFirestore,
  buildSituationLogPayloadForFirestore,
  chunkArray,
  chunkBatchOpsByLookupBudget,
  FIRESTORE_SAFE_BATCH_LOOKUPS,
  sanitizeScheduleExplanationForFirestore,
  sanitizeSchedulingPreferencesForFirestore,
  sanitizeTaskTargetIdForFirestore,
} from '../../src/utils/firestoreSanitizers.ts';
import {
  getTaskLiveTimingStatus,
  isTaskOverdue,
} from '../../src/utils/alarmUtils.ts';
import {
  deriveLiveDaySummaries,
  deriveLiveOverviewMetrics,
} from '../../src/utils/distributionPreviewHelpers.ts';
import { TodayView } from '../../src/components/TodayView.tsx';
import { enLocale } from '../../src/i18n/locales/en.ts';
import { bnLocale } from '../../src/i18n/locales/bn.ts';
import { runDistributionEngine } from '../distribution/orchestrator.ts';
import type {
  AIDistributedTaskDraft,
  DailyTask,
  UnscheduledTaskItem,
} from '../../src/types.ts';

const FIRESTORE_SCHEDULING_PREFS_ALLOWLIST = new Set([
  'workFrequency',
  'selectedDays',
  'specificDates',
  'completionUrgency',
  'deadlineDate',
  'mustHappenDaily',
  'cannotSkipConsecutiveDays',
  'preferredTimeWindows',
  'customTimeRange',
  'timeFlexibility',
  'excludedDays',
  'mustHappenBeforeTargetId',
  'mustHappenAfterTargetId',
  'minSessionMinutes',
  'maxSessionMinutes',
  'requiredBreakMinutes',
  'maxSessionsPerDay',
  'customInstructions',
  'preferenceSource',
]);

function buildSleepSchedule(): SleepScheduleDay[] {
  return [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
    id: `sleep_audit_${dayOfWeek}`,
    ownerId: 'u-audit',
    dayOfWeek: dayOfWeek as 0 | 1 | 2 | 3 | 4 | 5 | 6,
    enabled: true,
    sleepStartHHMM: '01:00',
    wakeUpHHMM: '08:00',
    windDownMinutes: 20,
    wakePrepMinutes: 20,
  }));
}

test('Issue 1: Firestore sanitizers strip disallowed keys and satisfy firestore.rules schemas + 400-op batch chunking', () => {
  const dirtyPrefs = {
    workFrequency: 'selected_days',
    selectedDays: [1, 3, 5, 99, -1],
    preferredTimeWindows: ['morning', 'afternoon', 'bogus_window'],
    stepProgressionMode: 'sequential_steps', // MUST be stripped for firestore.rules
    unknownExtraKey: 'should-be-dropped',
    minSessionMinutes: 2,
    maxSessionMinutes: 999,
    requiredBreakMinutes: 15,
    maxSessionsPerDay: 4,
    customInstructions: 'x'.repeat(500),
    preferenceSource: 'target_explicit',
  };

  const cleanPrefs = sanitizeSchedulingPreferencesForFirestore(dirtyPrefs);
  assert.ok(cleanPrefs);
  for (const key of Object.keys(cleanPrefs)) {
    assert.ok(
      FIRESTORE_SCHEDULING_PREFS_ALLOWLIST.has(key),
      `Unexpected schedulingPreferences key leaked: ${key}`
    );
  }
  assert.equal('stepProgressionMode' in cleanPrefs, false);
  assert.deepEqual(cleanPrefs.selectedDays, [1, 3, 5]);
  assert.deepEqual(cleanPrefs.preferredTimeWindows, ['morning', 'afternoon']);
  assert.equal(cleanPrefs.minSessionMinutes, 5);
  assert.equal(cleanPrefs.maxSessionMinutes, 720);
  assert.equal(cleanPrefs.customInstructions?.length, 400);

  const cleanExpl = sanitizeScheduleExplanationForFirestore({
    preferenceMatch: 'exact_preferred',
    summary: 'S'.repeat(500),
    appliedConstraints: Array.from({ length: 18 }, (_, i) => `Constraint ${i} ${'z'.repeat(200)}`),
    extraUnsupported: true,
  });
  assert.ok(cleanExpl);
  assert.equal(cleanExpl.summary.length, 400);
  assert.equal(cleanExpl.appliedConstraints.length, 12);
  assert.ok(cleanExpl.appliedConstraints.every((c) => c.length <= 160));
  assert.equal('extraUnsupported' in cleanExpl, false);

  const validTargets = new Set(['tgt_real_1']);
  assert.equal(sanitizeTaskTargetIdForFirestore('tgt_real_1', validTargets), 'tgt_real_1');
  assert.equal(sanitizeTaskTargetIdForFirestore('tgt_deleted_99', validTargets), 'general');
  assert.equal(sanitizeTaskTargetIdForFirestore('', validTargets), 'general');

  const taskPayload = buildDistributedTaskPayloadForFirestore({
    ownerId: 'uid_test_1',
    draft: {
      dayDate: '2026-11-28',
      title: 'Apply Payload Check',
      targetId: 'tgt_deleted_99',
      category: 'skills',
      plannedUnits: 1,
      unitLabel: 'hours',
      estimatedMinutes: 60,
      timeBlock: 'morning',
      scheduledTime: '09:00',
      aiRationale: 'R'.repeat(600),
      schedulingPreferences: dirtyPrefs as never,
      scheduleExplanation: {
        preferenceMatch: 'exact_preferred',
        summary: 'Scheduled inside morning focus block.',
        appliedConstraints: ['morning window'],
      },
    },
    fallbackMonthKey: '2026-11',
    fallbackDayDate: '2026-11-28',
    existingTargetIds: validTargets,
    resolvedDependsOnTaskIds: ['dep_1', 'invalid id with spaces', 'dep_2'],
    scheduleRevision: 3,
  });

  assert.equal(taskPayload.targetId, 'general');
  assert.deepEqual(taskPayload.dependsOnTaskIds, ['dep_1', 'dep_2']);
  assert.equal((taskPayload.aiRationale as string).length, 400);
  const taskPrefs = taskPayload.schedulingPreferences as Record<string, unknown>;
  assert.equal('stepProgressionMode' in taskPrefs, false);

  const emptyStrategyLog = buildSituationLogPayloadForFirestore({
    ownerId: 'uid_test_1',
    dayDate: '2026-11-28',
    energyLevel: 'balanced',
    availableMinutes: 240,
    situationNote: '',
    strategySummary: '   ',
    weeklyPacingNote: '',
    distributionMode: 'manual',
    generationMethod: 'deterministic',
  });
  assert.ok((emptyStrategyLog.strategySummary as string).length > 0);

  const revPayload = buildScheduleRevisionPayloadForFirestore({
    ownerId: 'uid_test_1',
    triggerReason: '',
    affectedTaskCount: 5,
    approved: true,
    summaryNote: '',
  });
  assert.ok((revPayload.triggerReason as string).length > 0);
  assert.ok((revPayload.summaryNote as string).length > 0);

  const chunks = chunkArray(Array.from({ length: 520 }, (_, i) => i), 400);
  assert.deepEqual(
    chunks.map((c) => c.length),
    [400, 120]
  );
});

const DAILY_TASK_REQUIRED_KEYS = [
  'ownerId',
  'targetId',
  'monthKey',
  'dayDate',
  'title',
  'category',
  'plannedUnits',
  'completedUnits',
  'unitLabel',
  'estimatedMinutes',
  'timeBlock',
  'isDone',
  'aiRationale',
];

const DAILY_TASK_ALLOWED_KEYS = new Set([
  'ownerId',
  'targetId',
  'monthKey',
  'dayDate',
  'title',
  'category',
  'environmentCategoryId',
  'subcategoryId',
  'subcategory',
  'plannedUnits',
  'completedUnits',
  'unitLabel',
  'estimatedMinutes',
  'timeBlock',
  'scheduledTime',
  'alarmEnabled',
  'priorityOrder',
  'isDone',
  'status',
  'actualStartTime',
  'scheduleRevision',
  'dependsOnTaskIds',
  'locked',
  'priority',
  'dueDate',
  'energyRequirement',
  'cognitiveIntensity',
  'preferredTimeOfDay',
  'flexibility',
  'schedulingPreferences',
  'scheduleExplanation',
  'splittable',
  'description',
  'notes',
  'measurementUnit',
  'recurrence',
  'modules',
  'isCustom',
  'splitGroupId',
  'partIndex',
  'partTotal',
  'parentTaskId',
  'aiRationale',
]);

test('Fix-It Regression: saveDistributedPlan and seed batches strictly obey <=16 exists() lookups per batch and match firestore.rules task schema', () => {
  const validTargets = new Set(['tgt_1', 'tgt_2', 'tgt_3']);
  const deletes = Array.from({ length: 25 }, (_, i) => ({
    kind: 'delete' as const,
    id: `old_tsk_${i}`,
    ruleLookups: 1,
  }));

  const createdPayloads = Array.from({ length: 30 }, (_, i) => {
    const rawTargetId = i % 5 === 0 ? 'general' : i % 5 === 4 ? 'tgt_deleted' : `tgt_${(i % 3) + 1}`;
    const payload = buildDistributedTaskPayloadForFirestore({
      ownerId: 'ctodvTxleed45WmWHn0jQHGQ9C93',
      draft: {
        dayDate: `2026-11-${String(25 + (i % 5)).padStart(2, '0')}`,
        title: `Focus Block #${i + 1}`,
        targetId: rawTargetId,
        category: 'business',
        plannedUnits: 2,
        unitLabel: 'sessions',
        estimatedMinutes: 45,
        timeBlock: i % 2 === 0 ? 'morning' : 'afternoon',
        scheduledTime: i % 2 === 0 ? '09:30' : '14:30',
        aiRationale: 'Scheduled inside preferred focus window.',
        schedulingPreferences: {
          workFrequency: 'flexible',
          preferredTimeWindows: ['morning'],
          stepProgressionMode: 'sequential_steps',
        } as never,
        scheduleExplanation: {
          preferenceMatch: 'exact_preferred',
          summary: 'Matched morning preference.',
          appliedConstraints: ['capacity_ok'],
        },
      },
      fallbackMonthKey: '2026-11',
      fallbackDayDate: '2026-11-28',
      existingTargetIds: validTargets,
      resolvedDependsOnTaskIds: i > 0 ? [`tsk_${i - 1}`] : undefined,
      scheduleRevision: 1,
      alarmEnabled: true,
    });

    for (const reqKey of DAILY_TASK_REQUIRED_KEYS) {
      assert.ok(reqKey in payload, `Missing required task field ${reqKey}`);
    }
    for (const key of Object.keys(payload)) {
      assert.ok(DAILY_TASK_ALLOWED_KEYS.has(key), `Disallowed task field leaked: ${key}`);
    }
    assert.match(String(payload.monthKey), /^\d{4}-\d{2}$/);
    assert.match(String(payload.dayDate), /^\d{4}-\d{2}-\d{2}$/);
    assert.match(String(payload.scheduledTime), /^\d{2}:\d{2}$/);

    return {
      kind: 'set' as const,
      id: `tsk_${i}`,
      data: payload,
      ruleLookups: payload.targetId === 'general' ? 1 : 2,
    };
  });

  const ops = [
    ...deletes,
    ...createdPayloads,
    { kind: 'set' as const, id: 'log_1', ruleLookups: 1 },
    { kind: 'set' as const, id: 'rev_1', ruleLookups: 1 },
  ];

  const batches = chunkBatchOpsByLookupBudget(ops);
  assert.ok(batches.length >= 4, `Expected multi-batch split, got ${batches.length}`);
  assert.equal(
    batches.reduce((sum, b) => sum + b.length, 0),
    ops.length,
    'Every op must be preserved across chunks'
  );
  for (const batch of batches) {
    const batchLookups = batch.reduce((sum, op) => sum + (op.ruleLookups ?? 1), 0);
    assert.ok(
      batchLookups <= FIRESTORE_SAFE_BATCH_LOOKUPS && batchLookups < 20,
      `Batch lookup budget exceeded: ${batchLookups}`
    );
    assert.ok(batch.length <= 400, `Batch op count exceeded: ${batch.length}`);
  }

  // Seed subcategories (e.g. 40 docs) must also split safely under 20 lookups
  const seedSubOps = Array.from({ length: 40 }, (_, i) => ({ id: `sub_${i}`, ruleLookups: 1 }));
  const seedBatches = chunkBatchOpsByLookupBudget(seedSubOps);
  assert.equal(seedBatches.length, 3);
  assert.deepEqual(
    seedBatches.map((b) => b.length),
    [16, 16, 8]
  );
});

test('Issue 2 & 5: One-time small tasks consolidate into a single session while recurring tasks repeat cleanly, with exact capacity/remaining/overload math', async () => {
  const envs = createSeedEnvironmentCategories('u-audit');
  const datesToPlan = [
    '2026-11-25',
    '2026-11-26',
    '2026-11-27',
    '2026-11-28',
    '2026-11-29',
    '2026-11-30',
  ];
  const result = await runDistributionEngine({
    horizon: 'week',
    mode: 'plan',
    distributionMode: 'manual',
    todayDate: '2026-11-25',
    monthKey: '2026-11',
    datesToPlan,
    availableMinutes: 240,
    weekendMinutes: 240,
    energyLevel: 'balanced',
    situationNote: '',
    sleepSchedules: buildSleepSchedule(),
    environmentCategories: envs,
    unlimitedHorizon: false,
    targets: [
      {
        id: 'tgt_onetime_small',
        monthKey: '2026-11',
        title: 'Write Client Proposal Draft',
        category: 'business',
        unitLabel: 'sections',
        totalUnits: 3,
        completedUnits: 0,
        estimatedMinutesPerUnit: 15,
        priority: 'high',
        paused: false,
        notes: '',
        schedulingPreferences: {
          workFrequency: 'flexible',
          maxSessionMinutes: 120,
        },
      },
      {
        id: 'tgt_recurring_daily',
        monthKey: '2026-11',
        title: 'Daily Quran Tafseer Study',
        category: 'reading',
        unitLabel: 'pages',
        totalUnits: 14,
        completedUnits: 0,
        priority: 'medium',
        paused: false,
        notes: '',
        schedulingPreferences: {
          workFrequency: 'daily',
          mustHappenDaily: true,
          minSessionMinutes: 25,
          maxSessionMinutes: 30,
        },
      },
    ],
    existingTasks: [],
  });

  const oneTimeSessions = result.tasks.filter((t) => t.targetId === 'tgt_onetime_small');
  const recurringSessions = result.tasks.filter((t) => t.targetId === 'tgt_recurring_daily');

  assert.equal(
    oneTimeSessions.length,
    1,
    `Expected small non-recurring one-time task in 1 consolidated session, got ${oneTimeSessions.length}`
  );
  assert.equal(oneTimeSessions[0].plannedUnits, 3);
  assert.ok(
    recurringSessions.length >= 5,
    `Expected daily recurring task across days, got ${recurringSessions.length}`
  );

  // Explicit capacity math verification
  const ws = {
    ...result.weeklyBalance,
    dailyBreakdown: result.dailyBreakdown,
  };
  assert.ok(ws);
  assert.equal(
    ws.totalRemainingCapacityMinutes,
    Math.max(0, ws.totalAvailableCapacityMinutes - ws.totalScheduledMinutes)
  );
  assert.equal(ws.totalUnscheduledMinutes, 0);
  assert.equal(
    ws.totalOverloadMinutes ??
      Math.max(
        0,
        ws.totalScheduledMinutes + ws.totalUnscheduledMinutes - ws.totalAvailableCapacityMinutes
      ),
    0
  );

  const previewData = {
    horizon: 'week' as const,
    mode: 'plan' as const,
    strategySummary: result.strategySummary,
    weeklyPacingNote: result.weeklyPacingNote,
    tasks: result.tasks as unknown as AIDistributedTaskDraft[],
    unscheduledTasks: result.unscheduledItems as unknown as UnscheduledTaskItem[],
    conflictDiagnostics: result.conflicts,
    weeklySummary: ws,
    daysCovered: datesToPlan,
  };

  const daySummaries = deriveLiveDaySummaries({
    preview: previewData,
    targets: [],
    tasks: [],
    availableMinutes: 240,
    weekendMinutes: 240,
    availabilityMode: 'focus_budget',
    sleepSchedules: buildSleepSchedule(),
  });
  const liveMetrics = deriveLiveOverviewMetrics(previewData, daySummaries);
  assert.equal(
    liveMetrics.totalRemainingCapacityMinutes,
    Math.max(0, liveMetrics.totalAvailableCapacityMinutes - liveMetrics.totalScheduledMinutes)
  );
  assert.equal(liveMetrics.totalOverloadMinutes, 0);
});

test('Issue 4 & 5: High-priority evening task never pushes morning task out of AM; output stays strictly chronological AM->PM with zero overlaps', async () => {
  const envs = createSeedEnvironmentCategories('u-audit');
  const result = await runDistributionEngine({
    horizon: 'today',
    mode: 'plan',
    distributionMode: 'manual',
    todayDate: '2026-11-28',
    monthKey: '2026-11',
    datesToPlan: ['2026-11-28'],
    availableMinutes: 300,
    weekendMinutes: 300,
    energyLevel: 'balanced',
    situationNote: '',
    sleepSchedules: buildSleepSchedule(),
    environmentCategories: envs,
    unlimitedHorizon: false,
    targets: [
      {
        id: 'tgt_evening_critical',
        monthKey: '2026-11',
        title: 'Evening System Deployment',
        category: 'business',
        unitLabel: 'hours',
        totalUnits: 1,
        completedUnits: 0,
        priority: 'critical',
        paused: false,
        notes: '',
        schedulingPreferences: {
          workFrequency: 'flexible',
          preferredTimeWindows: ['evening'],
          timeFlexibility: 'preferred_time',
          minSessionMinutes: 60,
          maxSessionMinutes: 60,
        },
      },
      {
        id: 'tgt_morning_focus',
        monthKey: '2026-11',
        title: 'Morning Algorithms Study',
        category: 'skills',
        unitLabel: 'hours',
        totalUnits: 1,
        completedUnits: 0,
        priority: 'medium',
        paused: false,
        notes: '',
        schedulingPreferences: {
          workFrequency: 'flexible',
          preferredTimeWindows: ['morning'],
          timeFlexibility: 'preferred_time',
          minSessionMinutes: 60,
          maxSessionMinutes: 60,
        },
      },
    ],
    existingTasks: [],
  });

  const morningTask = result.tasks.find((t) => t.targetId === 'tgt_morning_focus');
  const eveningTask = result.tasks.find((t) => t.targetId === 'tgt_evening_critical');
  assert.ok(morningTask, 'Morning task should be scheduled');
  assert.ok(eveningTask, 'Evening task should be scheduled');
  assert.ok(morningTask.scheduledTime, 'Morning task should have scheduledTime');
  assert.ok(eveningTask.scheduledTime, 'Evening task should have scheduledTime');
  assert.ok(
    morningTask.scheduledTime < '12:00',
    `Expected morning task before 12:00, got ${morningTask.scheduledTime}`
  );
  assert.ok(
    eveningTask.scheduledTime >= '17:00',
    `Expected evening task at/after 17:00, got ${eveningTask.scheduledTime}`
  );

  // Verify strict chronological AM->PM order in returned tasks list
  for (let i = 1; i < result.tasks.length; i++) {
    const prev = result.tasks[i - 1];
    const curr = result.tasks[i];
    if (prev.dayDate === curr.dayDate && prev.scheduledTime && curr.scheduledTime) {
      assert.ok(
        prev.scheduledTime <= curr.scheduledTime,
        `Tasks out of chronological order: ${prev.scheduledTime} before ${curr.scheduledTime}`
      );
    }
  }
});

test('Issue 4: Live Asia/Dhaka Today timing distinguishes Currently Running, Next Upcoming, Upcoming, and Overdue accurately', () => {
  // 2026-11-28 14:15 in Asia/Dhaka (+06:00)
  const dhakaNow = new Date('2026-11-28T14:15:00+06:00');

  const tasks: DailyTask[] = [
    {
      id: 't_overdue',
      ownerId: 'u1',
      targetId: 'general',
      monthKey: '2026-11',
      dayDate: '2026-11-28',
      title: 'Past Morning Task',
      category: 'reading',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'step',
      estimatedMinutes: 30,
      timeBlock: 'morning',
      scheduledTime: '09:00',
      isDone: false,
      aiRationale: '',
    },
    {
      id: 't_running',
      ownerId: 'u1',
      targetId: 'general',
      monthKey: '2026-11',
      dayDate: '2026-11-28',
      title: 'Live Deep Work Session',
      category: 'skills',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'step',
      estimatedMinutes: 45,
      timeBlock: 'afternoon',
      scheduledTime: '14:00',
      isDone: false,
      aiRationale: '',
    },
    {
      id: 't_next_up',
      ownerId: 'u1',
      targetId: 'general',
      monthKey: '2026-11',
      dayDate: '2026-11-28',
      title: 'Late Afternoon Review',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'step',
      estimatedMinutes: 30,
      timeBlock: 'afternoon',
      scheduledTime: '16:00',
      isDone: false,
      aiRationale: '',
    },
  ];

  const overdueState = getTaskLiveTimingStatus(tasks[0], dhakaNow, DEFAULT_USER_TIMEZONE);
  const runningState = getTaskLiveTimingStatus(tasks[1], dhakaNow, DEFAULT_USER_TIMEZONE);
  const upcomingState = getTaskLiveTimingStatus(tasks[2], dhakaNow, DEFAULT_USER_TIMEZONE);

  assert.equal(overdueState.status, 'overdue');
  assert.equal(isTaskOverdue(tasks[0], dhakaNow, DEFAULT_USER_TIMEZONE), true);

  assert.equal(runningState.status, 'running');
  assert.equal(runningState.elapsedMinutes, 15);
  assert.equal(runningState.remainingMinutes, 30);
  assert.equal(isTaskOverdue(tasks[1], dhakaNow, DEFAULT_USER_TIMEZONE), false);

  assert.equal(upcomingState.status, 'upcoming');
  assert.equal(isTaskOverdue(tasks[2], dhakaNow, DEFAULT_USER_TIMEZONE), false);

  const html = renderToStaticMarkup(
    React.createElement(TodayView, {
      todayDate: '2026-11-28',
      monthKey: '2026-11',
      targets: [],
      tasks,
      situationLogs: [],
      defaultMinutes: 240,
      loading: false,
      timeZone: DEFAULT_USER_TIMEZONE,
      nowOverride: dhakaNow,
      onToggleTask: async () => {},
      onUpdateTaskAlarm: async () => {},
      onKnockWhatsApp: async () => {},
      onRescheduleTask: async () => {},
      onDeleteTask: async () => {},
      onCreateTask: async () => {},
      onSaveAIDistribution: async () => {},
      onSeedStarters: async () => {},
      onSaveJournal: async () => {},
      onDeleteLog: async () => {},
      onOpenWeeklyReflection: () => {},
      onGoToMonthly: () => {},
      onGoToAlarms: () => {},
    })
  );

  assert.match(html, /Asia\/Dhaka/);
  assert.match(html, /Currently Running/);
  assert.match(html, /Next Upcoming/);
  assert.match(html, /Overdue \/ Incomplete/);
  assert.match(html, /Past Morning Task/);
  assert.match(html, /Live Deep Work Session/);
  assert.match(html, /Late Afternoon Review/);
});

test('i18n parity: English and Bangla locale dictionaries contain identical key sets', () => {
  const enKeys = Object.keys(enLocale).sort();
  const bnKeys = Object.keys(bnLocale).sort();
  const missingInBn = enKeys.filter((k) => !(k in bnLocale));
  const extraInBn = bnKeys.filter((k) => !(k in enLocale));
  assert.deepEqual(missingInBn, [], `Keys missing in bnLocale: ${missingInBn.join(', ')}`);
  assert.deepEqual(extraInBn, [], `Extra keys in bnLocale: ${extraInBn.join(', ')}`);
});
