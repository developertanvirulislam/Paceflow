import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServerApp } from '../app.ts';
import { DistributionApplyConfirmModal } from '../../src/components/distribution/DistributionApplyConfirmModal.tsx';
import { DistributionHistoryPanel } from '../../src/components/distribution/DistributionHistoryPanel.tsx';
import { DistributionView } from '../../src/components/distribution/DistributionView.tsx';
import {
  createDistributionApiClient,
  DistributionApiError,
  type DistributionJobSummary,
  type DistributionPreviewResult,
  type DistributionRevisionDetailResponse,
  type DistributionRevisionRecord,
} from '../../src/services/distributionApiCore.ts';
import type { MonthlyTarget, UserProfile } from '../../src/types.ts';
import { I18nProvider } from '../../src/i18n/index.tsx';
import { bnLocale } from '../../src/i18n/locales/bn.ts';
import { enLocale } from '../../src/i18n/locales/en.ts';
import { AIServiceError } from '../ai/types.ts';
import { generateAIProposals } from '../distribution/aiProposalAdapter.ts';
import {
  type DistributionFirestoreClient,
  FirestorePersistenceError,
  type LoadedWorkspaceContext,
} from '../distribution/schedulePersistence.ts';
import type { DistributionTargetInput } from '../distribution/types.ts';
import {
  canApplyDistributionJob,
  canRollbackRevision,
  classifyPreviewIssues,
  groupPreviewDays,
  isCapabilityProviderAvailable,
  summarizeOverallCapacity,
} from '../../src/utils/distributionViewHelpers.ts';

function makeInMemoryTestClient(
  targetsByUid: Record<string, Array<DistributionTargetInput & { ownerId?: string }>>
): DistributionFirestoreClient {
  return {
    usesUserTokenRules: () => true,
    verifyUserDocumentExists: async () => true,
    listTargets: async (authUser) => targetsByUid[authUser.uid] ?? [],
    listTasks: async () => [],
    listRevisions: async () => [],
    getRevision: async () => null,
    loadWorkspaceContext: async (authUser): Promise<LoadedWorkspaceContext> => ({
      targets: targetsByUid[authUser.uid] ?? [],
      existingTasks: [],
      environmentCategories: [],
      subcategories: [],
      classRoutines: [],
      classExceptions: [],
      sleepSchedules: [],
      sleepOverrides: [],
      performanceProfile: null,
    }),
    commitBatch: async () => {},
  };
}

function makeSamplePreviewResult(overrides: Partial<DistributionPreviewResult> = {}): DistributionPreviewResult {
  return {
    tasks: [
      {
        workKey: 'w_1',
        targetId: 'tgt_fabricode',
        dayDate: '2026-11-30',
        title: 'Finalize Fabricode Winter Tech Pack',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'pack',
        estimatedMinutes: 90,
        timeBlock: 'morning',
        scheduledTime: '09:00',
        endTime: '10:30',
        aiRationale: 'Fits deep-focus morning window.',
        priority: 'high',
        isRegularMust: false,
        scheduleExplanation: {
          preferenceMatch: 'exact_preferred',
          summary: 'Placed in morning focus slot after breakfast.',
          appliedConstraints: ['capacity_ok', 'sleep_safe'],
        },
      },
      {
        workKey: 'w_2',
        targetId: 'tgt_quran',
        dayDate: '2026-12-01',
        title: 'Daily Reading Habit',
        category: 'reading',
        plannedUnits: 20,
        unitLabel: 'pages',
        estimatedMinutes: 30,
        timeBlock: 'evening',
        scheduledTime: '20:00',
        endTime: '20:30',
        aiRationale: 'Daily must occurrence scheduled on recurrence date.',
        priority: 'critical',
        isRegularMust: true,
      },
    ],
    dailyBreakdown: [
      {
        dayDate: '2026-11-30',
        userAvailabilityMinutes: 300,
        fixedCalendarMinutes: 60,
        recoveryBufferMinutes: 15,
        lockedTaskMinutes: 0,
        availableCapacityMinutes: 225,
        scheduledMinutes: 90,
        remainingMinutes: 135,
        utilizationPercent: 40,
        taskCount: 1,
        status: 'balanced',
      },
      {
        dayDate: '2026-12-01',
        userAvailabilityMinutes: 300,
        fixedCalendarMinutes: 0,
        recoveryBufferMinutes: 15,
        lockedTaskMinutes: 0,
        availableCapacityMinutes: 285,
        scheduledMinutes: 30,
        remainingMinutes: 255,
        utilizationPercent: 11,
        taskCount: 1,
        status: 'light',
      },
    ],
    weeklyBalance: {
      horizonDays: 2,
      totalEstimatedMinutes: 180,
      totalScheduledMinutes: 120,
      totalUnscheduledMinutes: 60,
      totalUserAvailabilityMinutes: 600,
      totalFixedCalendarMinutes: 60,
      totalRecoveryBufferMinutes: 30,
      totalAvailableCapacityMinutes: 510,
      totalRemainingCapacityMinutes: 390,
      totalOverloadMinutes: 0,
      overallUtilizationPercent: 24,
      utilizationSpreadPercent: 29,
      splitTasksCount: 0,
      dailyBreakdown: [],
      balanceWarnings: [],
    },
    conflicts: [],
    pendingItems: [
      {
        workKey: 'w_pending_cap',
        targetId: 'tgt_tara',
        title: 'Tara Lookbook Shoot Prep',
        category: 'business',
        estimatedMinutes: 60,
        plannedUnits: 1,
        unitLabel: 'session',
        priority: 'medium',
        status: 'pending',
        reasonCode: 'insufficient_daily_capacity',
        conditionCode: 'DAILY_CAPACITY_EXCEEDED',
        reason: 'Deferred waiting for available capacity on subsequent days.',
        hardConstraint: false,
      },
    ],
    brandAnalytics: {},
    accounting: {
      activeTargetsCount: 2,
      uniqueTargetsCount: 2,
      uniqueTasksCount: 2,
      logicalStepsCount: 3,
      targetStepsCount: 3,
      fullyScheduledStepsCount: 2,
      scheduledSessionsCount: 2,
      unscheduledStepsCount: 1,
      partiallyScheduledStepsCount: 0,
      overdueItemsCount: 0,
      resolvedSoftShiftsCount: 0,
      unresolvedConflictsCount: 0,
      rejectedByAuditCount: 0,
      dataIntegrityStatus: 'passed',
      constraintValidationStatus: 'passed',
      schedulingCompleteness: 'partial',
      integrityPassed: true,
      auditViolations: [],
    },
    replacedTaskIds: ['old_pending_1'],
    preservedCompletedCount: 2,
    preservedLockedCount: 1,
    preservedInProgressCount: 0,
    strategySummary: 'Scheduled 2 sessions across 2 days while protecting 3 completed/locked tasks.',
    weeklyPacingNote: '390m capacity remains available.',
    distributionMode: 'manual',
    generationMethod: 'deterministic',
    dayCapacityStatusByDate: {
      '2026-11-30': 'ok',
      '2026-12-01': 'ok',
    },
    validationViolations: [],
    normalizationWarnings: [],
    horizonStatus: 'complete_with_pending',
    safetyLimitReached: false,
    initialHorizonDays: 2,
    effectiveHorizonDays: 2,
    extendedDatesCount: 0,
    ...overrides,
  };
}

function makeSampleJob(overrides: Partial<DistributionJobSummary> = {}): DistributionJobSummary {
  const result = overrides.result ?? makeSamplePreviewResult();
  return {
    jobId: 'djob_phase4_test_1',
    ownerId: 'uid_test_1',
    revisionId: 'drev_phase4_test_1',
    status: 'preview_ready',
    distributionMode: 'manual',
    horizon: 'week',
    unlimitedHorizon: true,
    horizonStatus: result.horizonStatus,
    safetyLimitReached: result.safetyLimitReached,
    createdAtIso: '2026-11-30T08:00:00.000Z',
    updatedAtIso: '2026-11-30T08:00:00.000Z',
    result,
    ...overrides,
  };
}

test('Phase 4 API client calls ONLY the 7 /api/distribution/* endpoints with auth and handles errors + timeouts', async () => {
  const recordedCalls: Array<{ url: string; method: string; auth: string | null }> = [];
  const sampleJob = makeSampleJob();

  const client = createDistributionApiClient({
    getAuthToken: async () => 'firebase-id-token-123',
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const headers = new Headers(init?.headers);
      recordedCalls.push({ url, method, auth: headers.get('Authorization') });

      if (url === '/api/distribution/preview') {
        return new Response(
          JSON.stringify({
            preview: true,
            deduplicated: false,
            jobId: sampleJob.jobId,
            revisionId: sampleJob.revisionId,
            job: sampleJob,
            result: sampleJob.result,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/api/distribution/apply') {
        return new Response(
          JSON.stringify({
            ok: true,
            idempotent: false,
            alreadyApplied: false,
            recoveredFromPartialFailure: false,
            revisionId: sampleJob.revisionId,
            scheduleRevisionNumber: 2,
            createdTaskIds: ['dtsk_1', 'dtsk_2'],
            skippedExistingTaskIds: [],
            retiredTaskIds: ['old_pending_1'],
            preservedProtectedTaskCount: 3,
            job: { ...sampleJob, status: 'approved' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/distribution/jobs?')) {
        return new Response(JSON.stringify({ jobs: [sampleJob] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === `/api/distribution/jobs/${sampleJob.jobId}`) {
        return new Response(JSON.stringify({ job: { ...sampleJob, status: 'approved' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('/api/distribution/revisions?')) {
        return new Response(
          JSON.stringify({
            revisions: [
              {
                id: sampleJob.revisionId,
                ownerId: 'uid_test_1',
                triggerReason: 'Applied manual schedule',
                affectedTaskCount: 2,
                approved: true,
                summaryNote: 'Applied 2 tasks',
                status: 'approved',
                jobStateAvailable: true,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === `/api/distribution/revisions/${sampleJob.revisionId}`) {
        return new Response(
          JSON.stringify({
            revision: {
              id: sampleJob.revisionId,
              ownerId: 'uid_test_1',
              triggerReason: 'Applied manual schedule',
              affectedTaskCount: 2,
              approved: true,
              summaryNote: 'Applied 2 tasks',
            },
            job: sampleJob,
            jobStateAvailable: true,
            storageLossDetected: false,
            rolledBackInFirestore: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === `/api/distribution/revisions/${sampleJob.revisionId}/rollback`) {
        return new Response(
          JSON.stringify({
            ok: true,
            rolledBack: true,
            deletedStagedTaskIds: ['dtsk_1', 'dtsk_2'],
            restoredTaskIds: ['old_pending_1'],
            job: { ...sampleJob, status: 'rolled_back' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Unexpected URL' }), { status: 404 });
    }) as typeof fetch,
  });

  const previewRes = await client.previewDistribution({
    horizon: 'week',
    distributionMode: 'manual',
    todayDate: '2026-11-30',
  });
  assert.equal(previewRes.jobId, sampleJob.jobId);

  const applyRes = await client.applyDistribution({ jobId: sampleJob.jobId });
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.createdTaskIds.length, 2);

  const jobsList = await client.listDistributionJobs(10);
  assert.equal(jobsList.jobs.length, 1);

  const jobDetail = await client.getDistributionJob(sampleJob.jobId);
  assert.equal(jobDetail.job.status, 'approved');

  const revList = await client.listDistributionRevisions(20);
  assert.equal(revList.revisions.length, 1);

  const revDetail = await client.getDistributionRevision(sampleJob.revisionId);
  assert.equal(revDetail.jobStateAvailable, true);

  const rollbackRes = await client.rollbackDistributionRevision(sampleJob.revisionId);
  assert.equal(rollbackRes.rolledBack, true);

  assert.deepEqual(
    recordedCalls.map((c) => `${c.method} ${c.url}`),
    [
      'POST /api/distribution/preview',
      'POST /api/distribution/apply',
      'GET /api/distribution/jobs?limit=10',
      `GET /api/distribution/jobs/${sampleJob.jobId}`,
      'GET /api/distribution/revisions?limit=20',
      `GET /api/distribution/revisions/${sampleJob.revisionId}`,
      `POST /api/distribution/revisions/${sampleJob.revisionId}/rollback`,
    ]
  );
  assert.ok(recordedCalls.every((c) => c.auth === 'Bearer firebase-id-token-123'));

  // Nested ApplyRevisionOutcome error parsing (HTTP 503 transient failure)
  const failingClient = createDistributionApiClient({
    getAuthToken: async () => 'token',
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          job: { ...sampleJob, status: 'apply_failed' },
          error: {
            code: 'transient_failure',
            message: 'Batch 2 failed temporarily.',
            httpStatus: 503,
            retryable: true,
            rolledBack: false,
            failedStage: 'stage_tasks',
            failedBatchIndex: 1,
          },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch,
  });

  await assert.rejects(
    () => failingClient.applyDistribution({ jobId: sampleJob.jobId }),
    (err: unknown) => {
      assert.ok(err instanceof DistributionApiError);
      assert.equal(err.status, 503);
      assert.equal(err.code, 'transient_failure');
      assert.equal(err.retryable, true);
      assert.equal(err.rolledBack, false);
      assert.equal(err.failedStage, 'stage_tasks');
      assert.equal(err.failedBatchIndex, 1);
      assert.equal(err.job?.status, 'apply_failed');
      return true;
    }
  );

  // Abort / timeout handling
  const timeoutClient = createDistributionApiClient({
    getAuthToken: async () => 'token',
    fetchImpl: (async () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }) as typeof fetch,
  });

  await assert.rejects(
    () =>
      timeoutClient.previewDistribution({
        horizon: 'week',
        distributionMode: 'manual',
        todayDate: '2026-11-30',
      }),
    (err: unknown) => {
      assert.ok(err instanceof DistributionApiError);
      assert.equal(err.isTimeout, true);
      assert.equal(err.retryable, true);
      return true;
    }
  );
});

test('Phase 4 view helpers separate capacity deferrals, safety-limit incomplete items, and conflicts, and prevent duplicate Apply', () => {
  const resultWithIncomplete = makeSamplePreviewResult({
    horizonStatus: 'incomplete',
    safetyLimitReached: true,
    maxHorizonDays: 30,
    pendingItems: [
      {
        workKey: 'w_def',
        targetId: 'tgt_1',
        title: 'Deferred Task',
        category: 'business',
        estimatedMinutes: 45,
        plannedUnits: 1,
        unitLabel: 'step',
        priority: 'medium',
        status: 'pending',
        reasonCode: 'insufficient_daily_capacity',
        conditionCode: 'DAILY_CAPACITY_EXCEEDED',
        reason: 'Waiting for free capacity.',
        hardConstraint: false,
      },
      {
        workKey: 'w_inc',
        targetId: 'tgt_2',
        title: 'Safety Cap Task',
        category: 'reading',
        estimatedMinutes: 120,
        plannedUnits: 40,
        unitLabel: 'pages',
        priority: 'low',
        status: 'incomplete',
        reasonCode: 'insufficient_daily_capacity',
        conditionCode: 'WEEKLY_CAPACITY_EXCEEDED',
        reason: 'Stopped at 30-day safety limit.',
        hardConstraint: false,
      },
    ],
    conflicts: [
      {
        id: 'conf_warn',
        targetId: 'tgt_1',
        title: 'Soft warning',
        reasonCode: 'insufficient_daily_capacity',
        conditionCode: 'DAILY_CAPACITY_EXCEEDED',
        severity: 'warning',
        explanation: 'Capacity deferral note',
        alternatives: [],
      },
      {
        id: 'conf_err',
        targetId: 'tgt_3',
        title: 'Fixed slot collides with sleep',
        reasonCode: 'sleep_protected_overlap',
        conditionCode: 'SLEEP_SCHEDULE_CONFLICT',
        severity: 'error',
        explanation: 'Locked task falls inside sleep schedule.',
        alternatives: [],
      },
    ],
  });

  const cap = summarizeOverallCapacity(resultWithIncomplete);
  assert.equal(cap.availableCapacityMinutes, 510);
  assert.equal(cap.assignedWorkloadMinutes, 120);
  assert.equal(cap.remainingCapacityMinutes, 390);

  const days = groupPreviewDays(resultWithIncomplete);
  assert.equal(days.length, 2);
  assert.equal(days[0].dayDate, '2026-11-30');
  assert.equal(days[0].tasks[0].scheduledTime, '09:00');

  const classified = classifyPreviewIssues(resultWithIncomplete);
  assert.equal(classified.pendingItems.length, 1);
  assert.equal(classified.incompleteItems.length, 1);
  assert.equal(classified.hardConstraintConflicts.length, 1);
  assert.equal(classified.hardConstraintConflicts[0].id, 'conf_err');

  // Duplicate Apply & invalid state prevention
  const previewJob = makeSampleJob({ result: resultWithIncomplete });
  assert.equal(canApplyDistributionJob(previewJob).allowed, true);
  assert.equal(canApplyDistributionJob(previewJob, { isSubmittingApply: true }).allowed, false);
  assert.equal(canApplyDistributionJob(previewJob, { isPreviewLoading: true }).allowed, false);
  assert.equal(
    canApplyDistributionJob({
      ...previewJob,
      status: 'approved',
      applyProgress: {
        revisionId: previewJob.revisionId,
        scheduleRevisionNumber: 2,
        totalCreateBatches: 1,
        completedCreateBatches: 1,
        stagedTaskCount: 2,
        stagedTaskIds: ['dtsk_1'],
        totalRetireBatches: 1,
        completedRetireBatches: 1,
        retiredTaskIds: [],
        activatedAtIso: '2026-11-30T08:05:00.000Z',
      },
    }).allowed,
    false
  );
  assert.equal(canApplyDistributionJob({ ...previewJob, status: 'rolled_back' }).allowed, false);

  // Rollback guards
  assert.equal(
    canRollbackRevision({
      id: 'drev_1',
      ownerId: 'u1',
      triggerReason: 'Applied',
      affectedTaskCount: 2,
      approved: true,
      summaryNote: 'ok',
      status: 'approved',
      jobStateAvailable: true,
    }).allowed,
    true
  );
  assert.equal(
    canRollbackRevision({
      id: 'drev_lost',
      ownerId: 'u1',
      triggerReason: 'Applied',
      affectedTaskCount: 2,
      approved: true,
      summaryNote: 'ok',
      status: 'approved',
      jobStateAvailable: false,
    }).allowed,
    false
  );
});

test('Phase 4 UI renders Mode, Date Range, Capacity Overview, Daily Schedule, Pending vs Incomplete, and Collapsed History', (ctx) => {
  // 08:00 in Dhaka, so that one hour since the assumed end of the night is over.
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-30T02:00:00Z') });
  const sampleJob = makeSampleJob({
    result: makeSamplePreviewResult({
      horizonStatus: 'incomplete',
      safetyLimitReached: true,
      maxHorizonDays: 45,
      pendingItems: [
        {
          workKey: 'w_p',
          targetId: 'tgt_tara',
          title: 'Deferred Lookbook Task',
          category: 'business',
          estimatedMinutes: 60,
          plannedUnits: 1,
          unitLabel: 'step',
          priority: 'medium',
          status: 'pending',
          reasonCode: 'insufficient_daily_capacity',
          conditionCode: 'DAILY_CAPACITY_EXCEEDED',
          reason: 'Deferred waiting for future day availability.',
          hardConstraint: false,
        },
        {
          workKey: 'w_i',
          targetId: 'tgt_tara',
          title: 'Long Backlog Reading',
          category: 'reading',
          estimatedMinutes: 180,
          plannedUnits: 60,
          unitLabel: 'pages',
          priority: 'low',
          status: 'incomplete',
          reasonCode: 'insufficient_daily_capacity',
          conditionCode: 'WEEKLY_CAPACITY_EXCEEDED',
          reason: 'Horizon safety limit of 45 days reached.',
          hardConstraint: false,
        },
      ],
    }),
  });

  const targets: MonthlyTarget[] = [
    {
      id: 'tgt_fabricode',
      ownerId: 'u1',
      monthKey: '2026-11',
      title: 'Fabricode Winter Capsule',
      category: 'business',
      unitLabel: 'pack',
      totalUnits: 3,
      completedUnits: 1,
      priority: 'high',
      paused: false,
      notes: '',
    },
  ];
  const profile: UserProfile = {
    uid: 'u1',
    displayName: 'Tanvir',
    activeMonth: '2026-11',
    dailyCapacityMinutes: 240,
    weekendCapacityMinutes: 300,
    availabilityMode: 'focus_budget',
    autoAlarmEnabled: true,
    whatsappNumber: '',
    knockStyle: 'english',
  };

  const html = renderToStaticMarkup(
    <DistributionView
      todayDate="2026-11-30"
      monthKey="2026-11"
      targets={targets}
      profile={profile}
      classRoutines={[]}
      classExceptions={[]}
      sleepSchedules={[]}
      sleepOverrides={[]}
      environmentCategories={[]}
      subcategories={[]}
      initialJob={sampleJob}
    />
  );

  // Mode, Date Range & Deterministic notice
  assert.ok(html.includes('Manual'));
  assert.ok(html.includes('AI Assisted'));
  assert.ok(html.includes('AI proposes task structure and never assigns clock times directly'));
  assert.ok(html.includes('Today'));
  assert.ok(html.includes('7 Days'));
  assert.ok(html.includes('Month'));
  assert.ok(html.includes('Custom'));

  // The overview and every day count all 24 hours, not only the time left for work
  const text = html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
  assert.match(text, /\|Total Time\|48h\|2 days of 24 hours\|Sleep 16h · class 0m · free 29h · already over 1h\|/);
  assert.match(text, /\|Assigned Workload\|2h\|2 sessions · 6% of the time outside sleep and classes\|/);
  assert.match(text, /\|Free time\|29h\|/);
  assert.match(text, /\|2026-11-30\|1h 30m \/ 24h\|1 session\|Sleep 8h · class 0m · free 13h 30m · already over 1h\|/);
  assert.match(text, /\|2026-12-01\|30m \/ 24h\|1 session\|Sleep 8h · class 0m · free 15h 30m\|/);

  // Daily Schedule sessions
  assert.ok(html.includes('Daily Schedule'));
  assert.ok(html.includes('Finalize Fabricode Winter Tech Pack'));
  assert.ok(html.includes('9:00 AM – 10:30 AM'));

  // Pending vs Incomplete distinction (never labeled as conflicts!)
  assert.ok(html.includes('Pending Items'));
  assert.ok(html.includes('Deferred Lookbook Task'));
  assert.ok(html.includes('Incomplete — Safety Limit Reached (45 Days)'));
  assert.ok(html.includes('Long Backlog Reading'));
  assert.equal(html.includes('Hard-Constraint Issues'), false);

  // Distribution History collapsed by default
  assert.ok(html.includes('Distribution History'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.equal(html.includes('id="distribution-history-body"'), false);

  // Apply Confirmation modal loading/confirmation states
  const modalHtml = renderToStaticMarkup(
    <DistributionApplyConfirmModal
      isOpen={true}
      job={sampleJob}
      submitting={true}
      error={null}
      onConfirm={() => {}}
      onClose={() => {}}
    />
  );
  assert.ok(modalHtml.includes('Confirm Schedule Application'));
  assert.ok(modalHtml.includes('Applying Schedule…'));
  assert.ok(modalHtml.includes('disabled'));

  // Expanded Distribution History + Rollback + Storage Loss messaging
  const revisions: DistributionRevisionRecord[] = [
    {
      id: 'drev_live_1',
      ownerId: 'u1',
      triggerReason: 'Distribution Engine applied (manual)',
      affectedTaskCount: 4,
      approved: true,
      summaryNote: 'Applied 4 sessions',
      distributionMode: 'manual',
      status: 'approved',
      jobStateAvailable: true,
      createdAt: '2026-11-30T09:00:00.000Z',
    },
    {
      id: 'drev_lost_2',
      ownerId: 'u1',
      triggerReason: 'Distribution Engine applied (ai)',
      affectedTaskCount: 3,
      approved: true,
      summaryNote: 'Applied 3 sessions',
      distributionMode: 'ai',
      status: 'approved',
      jobStateAvailable: false,
      createdAt: '2026-11-29T09:00:00.000Z',
    },
  ];
  const detail: DistributionRevisionDetailResponse = {
    revision: revisions[0],
    job: sampleJob,
    jobStateAvailable: true,
    storageLossDetected: false,
    rolledBackInFirestore: false,
  };

  const historyHtml = renderToStaticMarkup(
    <DistributionHistoryPanel
      revisions={revisions}
      loading={false}
      error={null}
      selectedRevisionDetail={detail}
      detailLoading={false}
      detailError={null}
      rollingBackRevisionId={null}
      rollbackError={null}
      defaultExpanded={true}
      onRefresh={() => {}}
      onSelectRevision={() => {}}
      onRollbackRevision={() => {}}
    />
  );
  assert.ok(historyHtml.includes('aria-expanded="true"'));
  assert.ok(historyHtml.includes('id="distribution-history-body"'));
  assert.ok(historyHtml.includes('Distribution Engine applied (manual)'));
  assert.ok(historyHtml.includes('Rollback'));
  assert.ok(
    historyHtml.includes('Local rollback snapshots are unavailable after server storage reset')
  );
});

test('Phase 4 UI files remain strictly isolated from legacy Distributor routes and components', () => {
  const filesToCheck = [
    'src/services/distributionApiCore.ts',
    'src/services/distributionApi.ts',
    'src/utils/distributionViewHelpers.ts',
    'src/components/distribution/DistributionView.tsx',
    'src/components/distribution/DistributionApplyConfirmModal.tsx',
    'src/components/distribution/DistributionHistoryPanel.tsx',
  ];

  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.equal(
      content.includes('/api/ai/distribute'),
      false,
      `${rel} must not call legacy /api/ai/distribute`
    );
    assert.equal(
      content.includes('/api/planning'),
      false,
      `${rel} must not call legacy /api/planning`
    );
    assert.equal(
      content.includes('AIDistributorView'),
      false,
      `${rel} must not import legacy AIDistributorView`
    );
  }
});

test('Phase 5 cutover: legacy /api/ai/distribute and /api/planning/* return HTTP 410 while /api/distribution/* and /api/schedule/* stay active', async () => {
  const phase5Target: DistributionTargetInput & { ownerId: string } = {
    id: 'tgt_phase5_check',
    ownerId: 'uid_phase5',
    monthKey: '2026-11',
    title: 'Verify Distribution Endpoint',
    category: 'business',
    unitLabel: 'session',
    totalUnits: 1,
    completedUnits: 0,
    estimatedMinutesPerUnit: 30,
    priority: 'high',
    paused: false,
    notes: '',
  };
  const app = createServerApp({
    tokenVerifier: async () => ({
      uid: 'uid_phase5',
      email: 'phase5@example.com',
      emailVerified: true,
      idToken: 'tok_phase5',
    }),
    distributionDeps: {
      client: makeInMemoryTestClient({ uid_phase5: [phase5Target] }),
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Unauthenticated legacy calls still enforce 401 auth boundary first
    const unauthAi = await fetch(`${baseUrl}/api/ai/distribute`, { method: 'POST' });
    assert.equal(unauthAi.status, 401);

    const authHeaders = {
      Authorization: 'Bearer tok_phase5',
      'Content-Type': 'application/json',
    };

    const retiredAi = await fetch(`${baseUrl}/api/ai/distribute`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(retiredAi.status, 410);
    const retiredAiJson = (await retiredAi.json()) as { code?: string };
    assert.equal(retiredAiJson.code, 'legacy_endpoint_retired');

    const retiredPlanningJobs = await fetch(`${baseUrl}/api/planning/jobs`, {
      method: 'GET',
      headers: authHeaders,
    });
    assert.equal(retiredPlanningJobs.status, 410);
    const retiredJobsJson = (await retiredPlanningJobs.json()) as { code?: string };
    assert.equal(retiredJobsJson.code, 'legacy_endpoint_retired');

    const retiredPlanningCreate = await fetch(`${baseUrl}/api/planning/jobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(retiredPlanningCreate.status, 410);

    const retiredPlanningReset = await fetch(`${baseUrl}/api/planning/reset`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(retiredPlanningReset.status, 410);

    // Active Phase 2-3.5 distribution endpoint remains available
    const activePreview = await fetch(`${baseUrl}/api/distribution/preview`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        horizon: 'today',
        distributionMode: 'manual',
        todayDate: '2026-11-30',
        targets: [
          {
            id: 'tgt_phase5_check',
            monthKey: '2026-11',
            title: 'Verify Distribution Endpoint',
            category: 'business',
            unitLabel: 'session',
            totalUnits: 1,
            completedUnits: 0,
            estimatedMinutesPerUnit: 30,
            priority: 'high',
            paused: false,
            notes: '',
          },
        ],
        existingTasks: [],
      }),
    });
    assert.equal(activePreview.status, 200);
    const previewJson = (await activePreview.json()) as { preview?: boolean; jobId?: string };
    assert.equal(previewJson.preview, true);
    assert.ok(previewJson.jobId);

    // Shared /api/schedule/* endpoint remains intact
    const activeSchedule = await fetch(`${baseUrl}/api/schedule/validate-slot`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        dayDate: '2026-11-30',
        startTime: '09:00',
        durationMinutes: 30,
        classSessions: [],
      }),
    });
    assert.equal(activeSchedule.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Phase 5 cutover: app shell and client code remove legacy Distributor imports/routes and deleted legacy files do not exist', () => {
  const cutoverFiles = [
    'src/App.tsx',
    'src/components/MobileNavDrawer.tsx',
    'src/components/TodayView.tsx',
    'src/components/SignInView.tsx',
    'src/hooks/useWorkspaceData.ts',
    'src/utils/navigation.ts',
    'src/services/apiClient.ts',
    'src/services/apiClientCore.ts',
    'server/app.ts',
  ];

  for (const rel of cutoverFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.equal(
      content.includes('AIDistributorView'),
      false,
      `${rel} must not reference deleted AIDistributorView`
    );
    assert.equal(
      content.includes('planningPipeline'),
      false,
      `${rel} must not reference deleted planningPipeline`
    );
    assert.equal(
      content.includes('planningRoutes'),
      false,
      `${rel} must not reference deleted planningRoutes`
    );
    if (rel !== 'server/app.ts') {
      assert.equal(
        content.includes('/api/ai/distribute'),
        false,
        `${rel} must not call retired /api/ai/distribute`
      );
      assert.equal(
        content.includes('/api/planning'),
        false,
        `${rel} must not call retired /api/planning`
      );
    }
  }

  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.ok(appSource.includes('<DistributionView'));

  const deletedLegacyFiles = [
    'server/routes/planningRoutes.ts',
    'server/planning/planningPipeline.ts',
    'server/planning/planningJobStore.ts',
    'server/planning/planningWorker.ts',
    'server/planning/manualDistributionEngine.ts',
    'server/planning/planningLogger.ts',
    'src/components/AIDistributorView.tsx',
    'src/components/distributor/DistributionPreviewWorkspace.tsx',
    'src/components/distributor/DistributionOverviewSection.tsx',
    'src/components/distributor/DistributionDayCardsGrid.tsx',
    'src/components/distributor/DailyDistributionDetailsPanel.tsx',
    'src/components/distributor/DistributionComparisonSection.tsx',
    'src/components/distributor/GroupedConflictsAccordion.tsx',
  ];
  for (const rel of deletedLegacyFiles) {
    assert.equal(
      fs.existsSync(path.resolve(process.cwd(), rel)),
      false,
      `Legacy file must be deleted: ${rel}`
    );
  }

  const preservedSharedFiles = [
    'server/scheduling/manualControl.ts',
    'server/scheduling/validator.ts',
    'server/scheduling/weeklyOptimizer.ts',
    'server/scheduling/scheduleIntegrityAudit.ts',
    'src/utils/distributionPreviewHelpers.ts',
    'server/distribution/orchestrator.ts',
    'server/routes/distributionRoutes.ts',
    'firestore.rules',
  ];
  for (const rel of preservedSharedFiles) {
    assert.equal(
      fs.existsSync(path.resolve(process.cwd(), rel)),
      true,
      `Shared or new distribution file must be preserved: ${rel}`
    );
  }
});

test('Phase 5.6 i18n: English and Bangla locale dictionaries have exact key parity and non-empty translations', () => {
  const enKeys = Object.keys(enLocale).sort();
  const bnKeys = Object.keys(bnLocale).sort();
  assert.deepEqual(bnKeys, enKeys, 'bnLocale and enLocale must share identical translation key sets');

  for (const key of enKeys) {
    const val = (bnLocale as Record<string, string>)[key];
    assert.equal(typeof val, 'string', `Missing Bangla translation string for ${key}`);
    if (key.startsWith('dist.')) {
      assert.ok(val.trim().length > 0, `Empty Bangla translation string for ${key}`);
    }
  }
});

test('Phase 5.6 Bangla Localization: DistributionView, Apply Modal, and History Panel render Bangla UI while preserving user content', () => {
  const sampleJob = makeSampleJob({
    result: makeSamplePreviewResult({
      pendingItems: [
        {
          workKey: 'w_p',
          targetId: 'tgt_tara',
          title: 'Deferred Lookbook Task',
          category: 'business',
          estimatedMinutes: 60,
          plannedUnits: 1,
          unitLabel: 'step',
          priority: 'medium',
          status: 'pending',
          reasonCode: 'insufficient_daily_capacity',
          conditionCode: 'DAILY_CAPACITY_EXCEEDED',
          reason: 'Deferred waiting for future day availability.',
          hardConstraint: false,
        },
      ],
    }),
  });

  const targets: MonthlyTarget[] = [
    {
      id: 'tgt_fabricode',
      ownerId: 'u1',
      monthKey: '2026-11',
      title: 'Fabricode Winter Capsule',
      category: 'business',
      unitLabel: 'pack',
      totalUnits: 3,
      completedUnits: 1,
      priority: 'high',
      paused: false,
      notes: '',
    },
  ];
  const profile: UserProfile = {
    uid: 'u1',
    displayName: 'Tanvir',
    activeMonth: '2026-11',
    dailyCapacityMinutes: 240,
    weekendCapacityMinutes: 300,
    availabilityMode: 'focus_budget',
    autoAlarmEnabled: true,
    whatsappNumber: '',
    knockStyle: 'english',
  };

  const revisions: DistributionRevisionRecord[] = [
    {
      id: 'drev_bn_1',
      ownerId: 'u1',
      triggerReason: 'Distribution Engine applied (manual)',
      affectedTaskCount: 2,
      approved: true,
      summaryNote: 'Applied 2 sessions',
      distributionMode: 'manual',
      revisionTag: 'Week 1 Focus',
      status: 'approved',
      jobStateAvailable: true,
      createdAt: '2026-11-30T09:00:00.000Z',
    },
  ];

  const bnHtml = renderToStaticMarkup(
    <I18nProvider defaultLanguage="bn">
      <DistributionView
        todayDate="2026-11-30"
        monthKey="2026-11"
        targets={targets}
        profile={profile}
        classRoutines={[]}
        classExceptions={[]}
        sleepSchedules={[]}
        sleepOverrides={[]}
        environmentCategories={[]}
        subcategories={[]}
        initialJob={sampleJob}
      />
      <DistributionApplyConfirmModal
        isOpen={true}
        job={sampleJob}
        submitting={false}
        error={null}
        onConfirm={() => {}}
        onClose={() => {}}
      />
      <DistributionHistoryPanel
        revisions={revisions}
        loading={false}
        error={null}
        selectedRevisionDetail={{
          revision: revisions[0],
          job: sampleJob,
          jobStateAvailable: true,
          storageLossDetected: false,
          rolledBackInFirestore: false,
        }}
        detailLoading={false}
        detailError={null}
        rollingBackRevisionId={null}
        rollbackError={null}
        defaultExpanded={true}
        onRefresh={() => {}}
        onSelectRevision={() => {}}
        onRollbackRevision={() => {}}
      />
    </I18nProvider>
  );

  // Bangla UI chrome & localized numbers/durations
  assert.ok(bnHtml.includes('সময়সূচি বণ্টন'));
  assert.ok(bnHtml.includes('ম্যানুয়াল'));
  assert.ok(bnHtml.includes('এআই সহায়তা'));
  assert.ok(bnHtml.includes('সময়ের হিসাব'));
  assert.ok(bnHtml.includes('২ দিন × ২৪ ঘণ্টা'));
  assert.ok(bnHtml.includes('দৈনিক সময়সূচি'));
  assert.ok(bnHtml.includes('অপেক্ষমাণ কাজ'));
  assert.ok(bnHtml.includes('বণ্টনের ইতিহাস'));
  assert.ok(bnHtml.includes('সময়সূচি প্রয়োগ নিশ্চিত করুন'));
  assert.ok(bnHtml.includes('৪৮ঘ.'));

  // User-created content must remain verbatim without automatic translation
  assert.ok(bnHtml.includes('Finalize Fabricode Winter Tech Pack'));
  assert.ok(bnHtml.includes('Fabricode Winter Capsule'));
  assert.ok(bnHtml.includes('Deferred Lookbook Task'));
  assert.ok(bnHtml.includes('Week 1 Focus'));
});

test('Phase 5.6 AI Provider Capabilities: unavailable providers stay disabled cleanly without silent substitution', async () => {
  const capsPayload = {
    anyConfigured: true,
    providers: { gemini: true, anthropic: false, openai: false },
    providerStatus: {
      gemini: { enabled: true, configured: true, status: 'active' as const },
      anthropic: { enabled: false, configured: false, status: 'disabled' as const },
      openai: { enabled: false, configured: false, status: 'disabled' as const },
    },
    activeProviders: ['gemini'] as Array<'gemini' | 'anthropic' | 'openai'>,
    disabledProviders: ['anthropic', 'openai'] as Array<'gemini' | 'anthropic' | 'openai'>,
  };

  assert.deepEqual(isCapabilityProviderAvailable(capsPayload, 'gemini'), {
    known: true,
    available: true,
    reason: undefined,
  });
  assert.equal(isCapabilityProviderAvailable(capsPayload, 'openai').available, false);
  assert.equal(isCapabilityProviderAvailable(capsPayload, 'anthropic').available, false);

  // UI helper & client getAICapabilities endpoint check
  const aiStrictTarget: DistributionTargetInput & { ownerId: string } = {
    id: 'tgt_ai_strict',
    ownerId: 'uid_cap',
    monthKey: '2026-11',
    title: 'Test Strict Provider',
    category: 'business',
    unitLabel: 'task',
    totalUnits: 1,
    completedUnits: 0,
    estimatedMinutesPerUnit: 30,
    priority: 'high',
    paused: false,
    notes: '',
  };
  const app = createServerApp({
    tokenVerifier: async () => ({
      uid: 'uid_cap',
      email: 'cap@example.com',
      emailVerified: true,
      idToken: 'tok_cap',
    }),
    distributionDeps: {
      client: makeInMemoryTestClient({ uid_cap: [aiStrictTarget] }),
    },
    aiService: {
      getCapabilities: () => ({
        status: 'ready',
        anyConfigured: true,
        providers: { gemini: true, anthropic: false, openai: false },
        providerStatus: {
          gemini: { enabled: true, configured: true, status: 'active' },
          anthropic: { enabled: false, configured: false, status: 'disabled' },
          openai: { enabled: false, configured: false, status: 'disabled' },
        },
        activeProviders: ['gemini'],
        disabledProviders: ['anthropic', 'openai'],
        allowedModels: { gemini: ['gemini-2.5-flash'] },
      }),
      generateStructured: async () => {
        throw new Error('Should not execute AI when unavailable provider requested');
      },
      chat: async () => {
        throw new Error('Unused');
      },
    } as never,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const capRes = await fetch(`${baseUrl}/api/ai/capabilities`);
    assert.equal(capRes.status, 200);
    const capJson = (await capRes.json()) as {
      providerStatus?: Record<string, { status?: string; enabled?: boolean }>;
    };
    assert.equal(capJson.providerStatus?.gemini?.status, 'active');
    assert.equal(capJson.providerStatus?.openai?.status, 'disabled');

    // Explicitly requesting unavailable OpenAI in AI mode MUST fail cleanly (400) — never substitute Gemini or fallback to Manual
    const previewOpenAi = await fetch(`${baseUrl}/api/distribution/preview`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok_cap',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        horizon: 'today',
        distributionMode: 'ai',
        preferredProvider: 'openai',
        todayDate: '2026-11-30',
        targets: [
          {
            id: 'tgt_ai_strict',
            monthKey: '2026-11',
            title: 'Test Strict Provider',
            category: 'business',
            unitLabel: 'task',
            totalUnits: 1,
            completedUnits: 0,
            estimatedMinutesPerUnit: 30,
            priority: 'high',
            paused: false,
            notes: '',
          },
        ],
        existingTasks: [],
      }),
    });
    assert.equal(previewOpenAi.status, 400);
    const errJson = (await previewOpenAi.json()) as { code?: string; provider?: string };
    assert.equal(errJson.code, 'ai_provider_unavailable');
    assert.equal(errJson.provider, 'openai');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // Adapter-level non-substitution verification
  await assert.rejects(
    () =>
      generateAIProposals(
        {
          horizon: 'today',
          todayDate: '2026-11-30',
          datesToPlan: ['2026-11-30'],
          mode: 'plan',
          distributionMode: 'ai',
          preferredProvider: 'openai',
          energyLevel: 'balanced',
          availableMinutes: 120,
          targets: [],
          existingTasks: [],
          environmentCategories: [],
          subcategories: [],
          classRoutines: [],
          classExceptions: [],
          sleepSchedules: [],
          sleepOverrides: [],
        },
        {
          getCapabilities: () => ({
            status: 'ready',
            anyConfigured: true,
            providers: { gemini: true, anthropic: false, openai: false },
            providerStatus: {
              gemini: { enabled: true, configured: true, status: 'active' },
              anthropic: { enabled: false, configured: false, status: 'disabled' },
              openai: { enabled: false, configured: false, status: 'disabled' },
            },
            activeProviders: ['gemini'],
            disabledProviders: ['anthropic', 'openai'],
            allowedModels: { gemini: ['gemini-2.5-flash'] },
          }),
          generateStructured: async () => {
            throw new Error('generateStructured must not be called when preferredProvider is unavailable');
          },
        } as never
      ),
    (err: unknown) => {
      assert.ok(err instanceof AIServiceError);
      assert.equal(err.code, 'provider_unavailable');
      assert.equal(err.statusCode, 400);
      assert.equal(err.retryable, false);
      return true;
    }
  );
});

test('Phase 5.6 Preview Cancellation vs Timeout & Stale-Response Guard', async () => {
  // 1. Caller AbortController abort emits isCancelled=true and NEVER isTimeout=true
  const callerAbortClient = createDistributionApiClient({
    getAuthToken: async () => 'token',
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
          return;
        }
        sig?.addEventListener(
          'abort',
          () => {
            const e = new Error('The user aborted a request.');
            e.name = 'AbortError';
            reject(e);
          },
          { once: true }
        );
      });
    }) as typeof fetch,
  });

  const externalController = new AbortController();
  const pendingReq = callerAbortClient.previewDistribution(
    {
      horizon: 'week',
      distributionMode: 'manual',
      todayDate: '2026-11-30',
    },
    externalController.signal
  );
  externalController.abort();

  await assert.rejects(
    () => pendingReq,
    (err: unknown) => {
      assert.ok(err instanceof DistributionApiError);
      assert.equal(err.code, 'cancelled');
      assert.equal(err.isCancelled, true);
      assert.equal(err.isTimeout, false);
      assert.equal(err.retryable, false);
      return true;
    }
  );

  // 2. Real timeout (internal timeout / aborted without caller abort) still reports isTimeout=true
  const realTimeoutClient = createDistributionApiClient({
    getAuthToken: async () => 'token',
    fetchImpl: (async () => {
      const e = new Error('Timed out');
      e.name = 'AbortError';
      throw e;
    }) as typeof fetch,
  });

  await assert.rejects(
    () =>
      realTimeoutClient.previewDistribution({
        horizon: 'week',
        distributionMode: 'manual',
        todayDate: '2026-11-30',
      }),
    (err: unknown) => {
      assert.ok(err instanceof DistributionApiError);
      assert.equal(err.code, 'timeout');
      assert.equal(err.isTimeout, true);
      assert.equal(err.isCancelled, false);
      assert.equal(err.retryable, true);
      return true;
    }
  );

  // 3. DistributionView enforces monotonic request sequence guard and cancelPreview cleanup
  const viewSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/distribution/DistributionView.tsx'),
    'utf8'
  );
  assert.ok(viewSrc.includes('previewSeqRef'));
  assert.ok(viewSrc.includes('seq !== previewSeqRef.current'));
  assert.ok(viewSrc.includes('seq === previewSeqRef.current'));
  assert.ok(viewSrc.includes('err.isCancelled'));
  assert.ok(viewSrc.includes('cancelPreview'));
});

test('DistributionView uses unique React keys when recurring targets produce multiple pending/incomplete/conflict entries with the same workKey', () => {
  const sampleJob = makeSampleJob({
    result: makeSamplePreviewResult({
      horizonStatus: 'incomplete',
      safetyLimitReached: true,
      maxHorizonDays: 30,
      pendingItems: [
        {
          workKey: 'target:tgt_recurring_1',
          targetId: 'tgt_recurring_1',
          dayDate: '2026-12-01',
          title: 'Daily Reading Habit',
          category: 'reading',
          estimatedMinutes: 45,
          plannedUnits: 1,
          unitLabel: 'session',
          priority: 'high',
          status: 'pending',
          reasonCode: 'insufficient_daily_capacity',
          conditionCode: 'DAILY_CAPACITY_EXCEEDED',
          reason: 'Deferred on 2026-12-01 due to daily budget.',
          hardConstraint: false,
        },
        {
          workKey: 'target:tgt_recurring_1',
          targetId: 'tgt_recurring_1',
          dayDate: '2026-12-02',
          title: 'Daily Reading Habit',
          category: 'reading',
          estimatedMinutes: 45,
          plannedUnits: 1,
          unitLabel: 'session',
          priority: 'high',
          status: 'pending',
          reasonCode: 'insufficient_daily_capacity',
          conditionCode: 'DAILY_CAPACITY_EXCEEDED',
          reason: 'Deferred on 2026-12-02 due to daily budget.',
          hardConstraint: false,
        },
        {
          workKey: 'target:tgt_recurring_2',
          targetId: 'tgt_recurring_2',
          dayDate: '2026-12-03',
          title: 'Evening Deep Study',
          category: 'skills',
          estimatedMinutes: 60,
          plannedUnits: 1,
          unitLabel: 'module',
          priority: 'medium',
          status: 'incomplete',
          reasonCode: 'insufficient_daily_capacity',
          conditionCode: 'WEEKLY_CAPACITY_EXCEEDED',
          reason: 'Horizon limit reached on 2026-12-03.',
          hardConstraint: false,
        },
        {
          workKey: 'target:tgt_recurring_2',
          targetId: 'tgt_recurring_2',
          dayDate: '2026-12-04',
          title: 'Evening Deep Study',
          category: 'skills',
          estimatedMinutes: 60,
          plannedUnits: 1,
          unitLabel: 'module',
          priority: 'medium',
          status: 'incomplete',
          reasonCode: 'insufficient_daily_capacity',
          conditionCode: 'WEEKLY_CAPACITY_EXCEEDED',
          reason: 'Horizon limit reached on 2026-12-04.',
          hardConstraint: false,
        },
      ],
    }),
  });

  const profile: UserProfile = {
    uid: 'u1',
    displayName: 'Tanvir',
    activeMonth: '2026-12',
    dailyCapacityMinutes: 240,
    weekendCapacityMinutes: 300,
    availabilityMode: 'focus_budget',
    autoAlarmEnabled: true,
    whatsappNumber: '',
    knockStyle: 'english',
  };

  const consoleErrors: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args.map((a) => String(a)).join(' '));
  };

  try {
    const html = renderToStaticMarkup(
      <DistributionView
        todayDate="2026-12-01"
        monthKey="2026-12"
        targets={[]}
        profile={profile}
        classRoutines={[]}
        classExceptions={[]}
        sleepSchedules={[]}
        sleepOverrides={[]}
        environmentCategories={[]}
        subcategories={[]}
        initialJob={sampleJob}
      />
    );
    assert.ok(html.includes('Deferred on 2026-12-01 due to daily budget.'));
    assert.ok(html.includes('Deferred on 2026-12-02 due to daily budget.'));
    assert.ok(html.includes('Horizon limit reached on 2026-12-03.'));
    assert.ok(html.includes('Horizon limit reached on 2026-12-04.'));
  } finally {
    console.error = origConsoleError;
  }

  const duplicateKeyWarnings = consoleErrors.filter((msg) =>
    msg.includes('same key')
  );
  assert.equal(
    duplicateKeyWarnings.length,
    0,
    `Unexpected duplicate React key warnings: ${duplicateKeyWarnings.join(' | ')}`
  );
});

test('DistributionView renders real DistributionEngine output for recurring multi-date pending/incomplete items cleanly without duplicate keys', async () => {
  const { runDeterministicDistribution } = await import('../distribution/orchestrator.ts');
  const { createDefaultSleepSchedule } = await import('../../shared/sleepSchedule.ts');

  const engineResult = runDeterministicDistribution({
    horizon: 'custom',
    mode: 'plan',
    distributionMode: 'manual',
    todayDate: '2026-12-01',
    datesToPlan: ['2026-12-01', '2026-12-02', '2026-12-03'],
    timeZone: 'Asia/Dhaka',
    availabilityMode: 'focus_budget',
    availableMinutes: 60,
    weekendMinutes: 60,
    weekendDays: [5, 6],
    dailyAvailabilityOverrides: {
      '2026-12-02': 0,
      '2026-12-03': 0,
    },
    unlimitedHorizon: true,
    maxHorizonDays: 3,
    recoveryBufferMinutes: 0,
    sleepSchedules: createDefaultSleepSchedule('u1'),
    subcategories: [
      {
        id: 'sub_daily_ui',
        ownerId: 'u1',
        categoryId: 'health',
        name: 'Daily Drill',
        slug: 'daily-drill',
        sortOrder: 1,
        recurrenceType: 'daily',
        recurrenceConfig: {},
        status: 'active',
      },
    ],
    targets: [
      {
        id: 'tgt_ui_rec',
        title: 'Daily Code Review',
        category: 'health',
        environmentCategoryId: 'health',
        subcategoryId: 'sub_daily_ui',
        unitLabel: 'session',
        totalUnits: 3,
        completedUnits: 0,
        priority: 'critical',
        defaultSessionMinutes: 30,
        splittable: false,
      },
    ],
    existingTasks: [],
  });

  const job: DistributionJobSummary = {
    jobId: 'djob_engine_ui_reg',
    ownerId: 'u1',
    revisionId: 'drev_engine_ui_reg',
    status: 'preview_ready',
    distributionMode: 'manual',
    horizon: 'custom',
    unlimitedHorizon: true,
    maxHorizonDays: 3,
    horizonStatus: engineResult.horizonStatus,
    safetyLimitReached: engineResult.safetyLimitReached,
    createdAtIso: '2026-12-01T09:00:00Z',
    updatedAtIso: '2026-12-01T09:00:00Z',
    result: engineResult as unknown as DistributionPreviewResult,
  };

  const profile: UserProfile = {
    uid: 'u1',
    displayName: 'Tanvir',
    activeMonth: '2026-12',
    dailyCapacityMinutes: 60,
    weekendCapacityMinutes: 60,
    availabilityMode: 'focus_budget',
    autoAlarmEnabled: true,
    whatsappNumber: '',
    knockStyle: 'english',
  };

  const consoleErrors: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args.map((a) => String(a)).join(' '));
  };

  try {
    const html = renderToStaticMarkup(
      <DistributionView
        todayDate="2026-12-01"
        monthKey="2026-12"
        targets={[]}
        profile={profile}
        classRoutines={[]}
        classExceptions={[]}
        sleepSchedules={[]}
        sleepOverrides={[]}
        environmentCategories={[]}
        subcategories={[]}
        initialJob={job}
      />
    );
    assert.ok(html.includes('Daily Code Review'));
    assert.ok(html.includes('2026-12-02'));
    assert.ok(html.includes('2026-12-03'));
  } finally {
    console.error = origConsoleError;
  }

  const duplicateKeyWarnings = consoleErrors.filter((msg) => msg.includes('same key'));
  assert.equal(duplicateKeyWarnings.length, 0);
});

test('Recovery UI: DistributionApplyConfirmModal exposes rollbackOnFailure toggle and DistributionView renders explicit partial recovery actions for apply_failed jobs', () => {
  const partialFailedJob = makeSampleJob({
    status: 'apply_failed',
    error: 'Simulated Phase C failure',
    applyProgress: {
      revisionId: 'drev_test_1',
      scheduleRevisionNumber: 2,
      totalCreateBatches: 2,
      completedCreateBatches: 2,
      stagedTaskCount: 14,
      stagedTaskIds: Array.from({ length: 14 }, (_, i) => `dt_drev_test_1_${i}`),
      totalRetireBatches: 2,
      completedRetireBatches: 1,
      retiredTaskIds: ['old_1', 'old_2'],
      rolledBack: false,
      recoverable: true,
      failedStage: 'retire_replaced',
      failedBatchIndex: 1,
      lastError: 'Simulated Phase C failure',
      lastErrorCode: 'unavailable',
    },
  });

  const modalHtml = renderToStaticMarkup(
    <DistributionApplyConfirmModal
      isOpen={true}
      job={partialFailedJob}
      submitting={false}
      error="Simulated Phase C failure"
      onConfirm={() => {}}
      onRollbackPartial={() => {}}
      onClose={() => {}}
    />
  );
  assert.ok(modalHtml.includes('id="dist-rollback-on-failure"'));
  assert.ok(modalHtml.includes('checked'));
  assert.ok(modalHtml.includes('Automatically roll back partial writes if apply fails mid-way'));
  assert.ok(modalHtml.includes('14 staged task(s) and 2 retired task snapshot(s) remain'));
  assert.ok(modalHtml.includes('Roll Back Partial Changes'));
  assert.ok(modalHtml.includes('Resume Apply'));

  const viewHtml = renderToStaticMarkup(
    <DistributionView
      todayDate="2026-11-30"
      monthKey="2026-11"
      targets={[]}
      profile={null}
      classRoutines={[]}
      classExceptions={[]}
      sleepSchedules={[]}
      sleepOverrides={[]}
      environmentCategories={[]}
      subcategories={[]}
      initialJob={partialFailedJob}
    />
  );
  assert.ok(viewHtml.includes('data-testid="distribution-apply-recovery-banner"'));
  assert.ok(viewHtml.includes('Partial schedule changes need attention'));
  assert.ok(viewHtml.includes('14 staged task(s) and 2 retired task snapshot(s) remain'));
  assert.ok(viewHtml.includes('Roll Back Partial Changes'));
  assert.ok(viewHtml.includes('Resume Apply'));

  // Preflight unrecoverable apply_failed and failed jobs must block Apply cleanly
  const preflightBlockedJob = makeSampleJob({
    status: 'apply_failed',
    applyProgress: {
      revisionId: 'drev_pre_fail',
      scheduleRevisionNumber: 1,
      totalCreateBatches: 0,
      completedCreateBatches: 0,
      stagedTaskCount: 0,
      stagedTaskIds: [],
      totalRetireBatches: 0,
      completedRetireBatches: 0,
      retiredTaskIds: [],
      rolledBack: false,
      recoverable: false,
      failedStage: 'preflight',
      lastError: 'Protected task modified since preview.',
    },
  });
  assert.equal(canApplyDistributionJob(partialFailedJob).allowed, true);
  assert.equal(canApplyDistributionJob(preflightBlockedJob).allowed, false);
  assert.equal(
    canApplyDistributionJob(preflightBlockedJob).reasonKey,
    'dist.applyGuardPreflightFailed'
  );
  assert.equal(
    canApplyDistributionJob(makeSampleJob({ status: 'failed' })).allowed,
    false
  );
  assert.equal(
    canApplyDistributionJob(makeSampleJob({ status: 'failed' })).reasonKey,
    'dist.applyGuardFailed'
  );
});

test('TodayView capacity & API client regression: omits availableMinutes override, enforces server-authoritative capacity, and surfaces structured validation/Firebase errors', async () => {
  // 1. Static verification of TodayView.tsx integration
  const todayViewSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/TodayView.tsx'),
    'utf8'
  );
  const handleStart = todayViewSource.indexOf('const handleDistributeToday');
  const handleEnd = todayViewSource.indexOf('const handleCreateManualTask');
  assert.ok(handleStart > 0 && handleEnd > handleStart, 'handleDistributeToday block must exist');
  const handleBlock = todayViewSource.slice(handleStart, handleEnd);

  assert.equal(
    /\bavailableMinutes\b/.test(handleBlock),
    false,
    'TodayView.handleDistributeToday must not send availableMinutes override'
  );
  assert.ok(handleBlock.includes('loadFromFirestore: true'));
  assert.ok(handleBlock.includes('rollbackOnFailure: true'));
  assert.ok(handleBlock.includes("triggerReason: 'Today focus adjustment (ai)'"));
  assert.ok(handleBlock.includes('preview.result.conflicts?.[0]?.explanation'));
  assert.equal(
    todayViewSource.includes('setAvailableMinutes'),
    false,
    'TodayView.tsx must not retain local client availableMinutes override state'
  );
  assert.ok(todayViewSource.includes('data-testid="today-server-capacity"'));

  // 2. Live Express + createDistributionApiClient integration matching TodayView workflow
  const uid = 'uid_today_reg';
  const todayTarget: DistributionTargetInput & { ownerId: string } = {
    id: 'tgt_today_focus',
    ownerId: uid,
    monthKey: '2026-12',
    title: 'Fabricode Sample Review',
    category: 'business',
    unitLabel: 'session',
    totalUnits: 1,
    completedUnits: 0,
    estimatedMinutesPerUnit: 60,
    defaultSessionMinutes: 60,
    priority: 'high',
    paused: false,
    notes: '',
  };

  let injectedRevisionError: FirestorePersistenceError | null = null;
  const committedOpsCount = { count: 0 };

  const clientImpl: DistributionFirestoreClient = {
    usesUserTokenRules: () => true,
    verifyUserDocumentExists: async () => true,
    listTargets: async () => [todayTarget],
    listTasks: async () => [],
    listRevisions: async () => [],
    getRevision: async () => {
      if (injectedRevisionError) throw injectedRevisionError;
      return null;
    },
    loadWorkspaceContext: async (): Promise<LoadedWorkspaceContext> => ({
      userProfile: {
        uid,
        dailyCapacityMinutes: 180,
        weekendCapacityMinutes: 180,
        availabilityMode: 'focus_budget',
      },
      targets: [todayTarget],
      existingTasks: [],
      environmentCategories: [],
      subcategories: [],
      classRoutines: [],
      classExceptions: [],
      sleepSchedules: [],
      sleepOverrides: [],
      performanceProfile: null,
    }),
    commitBatch: async (_authUser, ops) => {
      committedOpsCount.count += ops.length;
    },
  };

  const app = createServerApp({
    tokenVerifier: async () => ({
      uid,
      email: 'today@example.com',
      emailVerified: true,
      idToken: 'tok_today_reg',
    }),
    distributionDeps: {
      client: clientImpl,
    },
    aiService: {
      getCapabilities: () => ({
        status: 'ready',
        anyConfigured: true,
        providers: { gemini: true, anthropic: false, openai: false },
        providerStatus: {
          gemini: { enabled: true, configured: true, status: 'active' },
          anthropic: { enabled: false, configured: false, status: 'disabled' },
          openai: { enabled: false, configured: false, status: 'disabled' },
        },
        activeProviders: ['gemini'],
        disabledProviders: ['anthropic', 'openai'],
        allowedModels: { gemini: ['gemini-2.5-flash'] },
      }),
      generateStructured: async () => ({
        data: {
          strategySummary: 'Focused 60m Fabricode session scheduled in authoritative capacity.',
          weeklyPacingNote: 'Within 3h daily budget.',
          proposals: [
            {
              targetId: 'tgt_today_focus',
              dayDate: '2026-12-01',
              title: 'Fabricode Sample Review',
              plannedUnits: 1,
              estimatedMinutes: 60,
              timeBlock: 'morning',
              scheduledTime: '09:00',
              rationale: 'Fits 180m server-authoritative budget.',
              priority: 'high',
            },
          ],
        },
        modelId: 'gemini-2.5-flash',
        provider: 'gemini',
        usage: { inputTokens: 120, outputTokens: 80 },
      }),
      chat: async () => {
        throw new Error('Unused');
      },
    } as never,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const apiClient = createDistributionApiClient({
      getAuthToken: async () => 'tok_today_reg',
      fetchImpl: (input, init) => {
        const rawUrl = String(input);
        const fullUrl = rawUrl.startsWith('http') ? rawUrl : `${baseUrl}${rawUrl}`;
        return fetch(fullUrl, init);
      },
    });

    // Exact TodayView preview + apply sequence (without availableMinutes override)
    const preview = await apiClient.previewDistribution({
      horizon: 'today',
      mode: 'rebalance',
      distributionMode: 'ai',
      todayDate: '2026-12-01',
      monthKey: '2026-12',
      timeZone: 'Asia/Dhaka',
      energyLevel: 'balanced',
      situationNote: 'Light focus day',
      loadFromFirestore: true,
      unlimitedHorizon: false,
      forceRefresh: true,
    });

    // No sleep schedule: awake 07:00-23:00. The 180m budget of the profile does not limit the day.
    assert.equal(preview.result.dailyBreakdown[0]?.userAvailabilityMinutes, 960);
    assert.ok(preview.result.tasks.length >= 1);
    assert.equal(
      preview.result.tasks.reduce((sum, task) => sum + task.estimatedMinutes, 0),
      60
    );

    const applied = await apiClient.applyDistribution({
      jobId: preview.jobId,
      revisionId: preview.revisionId,
      triggerReason: 'Today focus adjustment (ai)',
      rollbackOnFailure: true,
    });
    assert.equal(applied.ok, true);
    assert.ok(committedOpsCount.count >= 2);

    // Client-side capacity override above server profile must return exact 403 forbidden
    await assert.rejects(
      () =>
        apiClient.previewDistribution({
          horizon: 'today',
          mode: 'rebalance',
          distributionMode: 'ai',
          todayDate: '2026-12-01',
          monthKey: '2026-12',
          availableMinutes: 420,
          loadFromFirestore: true,
          unlimitedHorizon: false,
        }),
      (err: unknown) => {
        assert.ok(err instanceof DistributionApiError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'forbidden');
        assert.match(err.message, /availableMinutes/i);
        return true;
      }
    );

    // Malformed /apply payload surfaces structured 400 invalid_input
    await assert.rejects(
      () =>
        apiClient.applyDistribution({
          jobId: preview.jobId,
          rollbackOnFailure: 'true' as unknown as boolean,
        }),
      (err: unknown) => {
        assert.ok(err instanceof DistributionApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, 'invalid_input');
        assert.match(err.message, /rollbackOnFailure|boolean/i);
        return true;
      }
    );

    // Invalid revisionId on rollback & revision-detail surfaces structured 400 invalid_input
    await assert.rejects(
      () => apiClient.rollbackDistributionRevision('rev.bad.id'),
      (err: unknown) => {
        assert.ok(err instanceof DistributionApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, 'invalid_input');
        assert.match(err.message, /revision/i);
        return true;
      }
    );
    await assert.rejects(
      () => apiClient.getDistributionRevision('rev.bad.id'),
      (err: unknown) => {
        assert.ok(err instanceof DistributionApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, 'invalid_input');
        assert.match(err.message, /revision/i);
        return true;
      }
    );

    // Firebase failure on revision lookup propagates exact 403 permission_denied (not 404)
    injectedRevisionError = new FirestorePersistenceError({
      message: 'Firestore rules denied scheduleRevisions read.',
      code: 'permission_denied',
      httpStatus: 403,
      path: `users/${uid}/scheduleRevisions/drev_blocked_1`,
      retryable: false,
    });
    await assert.rejects(
      () => apiClient.getDistributionRevision('drev_blocked_1'),
      (err: unknown) => {
        assert.ok(err instanceof DistributionApiError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'permission_denied');
        assert.equal(err.retryable, false);
        assert.equal(err.path, `users/${uid}/scheduleRevisions/drev_blocked_1`);
        assert.match(err.message, /denied scheduleRevisions read/i);
        return true;
      }
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});


