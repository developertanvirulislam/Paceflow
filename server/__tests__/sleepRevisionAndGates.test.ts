import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import {
  buildCarryOverTargetFields,
  validateTargetCompletionGate,
} from '../../shared/targetRules.ts';
import type { MonthlyTarget } from '../../src/types.ts';
import { createServerApp } from '../app.ts';
import { NotionIntegrationError } from '../integrations/notion/notionTypes.ts';

async function startTestServer() {
  const app = createServerApp({
    tokenVerifier: async (token: string) => {
      if (token === 'valid-test-token') {
        return {
          uid: 'user-sleep-gate-1',
          email: 'tester@example.com',
          emailVerified: true,
          idToken: token,
        };
      }
      throw new NotionIntegrationError({
        message: 'Unauthorized',
        code: 'unauthorized',
        statusCode: 401,
      });
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('POST /api/schedule/propose-revision detects sleep/wind-down overlaps, preserves locked & completed tasks, and relocates flexible overlaps', async () => {
  const srv = await startTestServer();
  try {
    const schedules = createDefaultSleepSchedule('user-sleep-gate-1');
    // Default sleep is 23:30..06:30 with 30m windDown (23:00..23:30) and 20m wakePrep (06:30..06:50).
    const res = await fetch(`${srv.baseUrl}/api/schedule/propose-revision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        todayDate: '2026-11-17',
        monthKey: '2026-11',
        daysLeftInMonth: 14,
        weekDates: ['2026-11-17'],
        triggerReason: 'sleep_schedule_change',
        availableMinutes: 240,
        weekendMinutes: 300,
        sleepSchedules: schedules,
        targets: [
          {
            id: 'tgt-1',
            title: 'Coursework',
            category: 'skills',
            unitLabel: 'modules',
            totalUnits: 5,
            completedUnits: 1,
            priority: 'high',
            paused: false,
            notes: '',
          },
        ],
        existingTasks: [
          {
            id: 'task-sleep-overlap',
            dayDate: '2026-11-17',
            title: 'Late Review Module',
            targetId: 'tgt-1',
            category: 'skills',
            plannedUnits: 1,
            unitLabel: 'modules',
            estimatedMinutes: 30,
            timeBlock: 'evening',
            scheduledTime: '23:05', // Inside wind_down (23:00-23:30)
            isDone: false,
            locked: false,
          },
          {
            id: 'task-locked-sleep',
            dayDate: '2026-11-17',
            title: 'Locked Early Check-In',
            targetId: 'tgt-1',
            category: 'skills',
            plannedUnits: 1,
            unitLabel: 'modules',
            estimatedMinutes: 20,
            timeBlock: 'morning',
            scheduledTime: '06:35', // Inside wake_prep (06:30-06:50), but locked!
            isDone: false,
            locked: true,
          },
          {
            id: 'task-done-early',
            dayDate: '2026-11-17',
            title: 'Completed Dawn Note',
            targetId: 'tgt-1',
            category: 'skills',
            plannedUnits: 1,
            unitLabel: 'modules',
            estimatedMinutes: 15,
            timeBlock: 'morning',
            scheduledTime: '05:30', // Completed inside sleep: must NEVER be touched or listed as affected
            isDone: true,
            locked: false,
          },
        ],
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      proposalId: string;
      affectedTaskCount: number;
      affectedOverlaps: Array<{ taskId: string; sessionKey: string }>;
      proposedTasks: Array<{ sourceTaskId?: string; scheduledTime?: string }>;
      replacedTaskIds: string[];
      rebalanceSummary: {
        preservedCompletedCount: number;
        preservedLockedCount: number;
      };
      diffItems: Array<{ taskId?: string; changeType: string; newTime?: string }>;
    };

    assert.ok(body.proposalId);
    // Both pending overlapping tasks are reported in affectedOverlaps (completed task excluded)
    assert.equal(body.affectedTaskCount, 2);
    assert.equal(body.affectedOverlaps.some((o) => o.taskId === 'task-done-early'), false);
    assert.equal(body.affectedOverlaps.some((o) => o.taskId === 'task-sleep-overlap'), true);
    assert.equal(body.affectedOverlaps.some((o) => o.taskId === 'task-locked-sleep'), true);

    // Locked and completed tasks are strictly preserved and never rewritten/replaced
    assert.equal(body.rebalanceSummary.preservedCompletedCount, 1);
    assert.equal(body.rebalanceSummary.preservedLockedCount, 1);
    assert.equal(body.replacedTaskIds.includes('task-done-early'), false);
    assert.equal(body.replacedTaskIds.includes('task-locked-sleep'), false);
    assert.equal(
      body.proposedTasks.some((t) => t.sourceTaskId === 'task-done-early'),
      false
    );
    assert.equal(
      body.proposedTasks.some((t) => t.sourceTaskId === 'task-locked-sleep'),
      false
    );

    // Non-locked task overlapping wind-down must move to an awake slot (< 23:00 and >= 06:50)
    const movedOut = body.proposedTasks.find((t) => t.sourceTaskId === 'task-sleep-overlap');
    assert.ok(movedOut);
    assert.ok(movedOut.scheduledTime);
    assert.notEqual(movedOut.scheduledTime, '23:05');
    assert.equal(movedOut.scheduledTime >= '06:50' && movedOut.scheduledTime < '23:00', true);

    const movedDiff = body.diffItems.find((d) => d.taskId === 'task-sleep-overlap');
    assert.equal(movedDiff?.changeType, 'rescheduled');
  } finally {
    await srv.close();
  }
});

test('Target completion gates block 100% completion until practice/assignment verified, and cross-month rollover preserves provenance without duplicating', () => {
  const baseTarget: MonthlyTarget = {
    id: 'tgt-course-1',
    ownerId: 'u1',
    monthKey: '2026-11',
    title: 'TypeScript Architecture Mastery',
    category: 'skills',
    unitLabel: 'modules',
    totalUnits: 10,
    completedUnits: 9,
    priority: 'high',
    paused: false,
    notes: 'Finish labs before marking complete',
    requiresPractice: true,
    practiceCompleted: false,
    hasAssignment: true,
    assignmentCompleted: false,
  };

  // Partial progress (below totalUnits) is allowed
  const partialCheck = validateTargetCompletionGate({
    target: baseTarget,
    nextCompletedUnits: 9,
  });
  assert.equal(partialCheck.allowed, true);

  // Trying to reach 10/10 with pending practice + assignment gates is blocked
  const blockedCheck = validateTargetCompletionGate({
    target: baseTarget,
    nextCompletedUnits: 10,
  });
  assert.equal(blockedCheck.allowed, false);
  assert.equal(blockedCheck.pendingPractice, true);
  assert.equal(blockedCheck.pendingAssignment, true);

  // Only practice verified while assignment still pending -> still blocked
  const halfGateCheck = validateTargetCompletionGate({
    target: { ...baseTarget, practiceCompleted: true },
    nextCompletedUnits: 10,
  });
  assert.equal(halfGateCheck.allowed, false);

  // Both gates verified -> 10/10 allowed
  const unblockedCheck = validateTargetCompletionGate({
    target: { ...baseTarget, practiceCompleted: true, assignmentCompleted: true },
    nextCompletedUnits: 10,
  });
  assert.equal(unblockedCheck.allowed, true);

  // Cross-month rollover carries remaining units (10 - 7 = 3) with provenance
  const partialTarget: MonthlyTarget = {
    ...baseTarget,
    completedUnits: 7,
  };
  const firstRollover = buildCarryOverTargetFields({
    target: partialTarget,
    nextMonthKey: '2026-12',
    existingTargets: [partialTarget],
    ownerId: 'u1',
  });
  assert.equal(firstRollover.kind, 'create');
  if (firstRollover.kind === 'create') {
    assert.equal(firstRollover.payload.monthKey, '2026-12');
    assert.equal(firstRollover.payload.totalUnits, 3);
    assert.equal(firstRollover.payload.completedUnits, 0);
    assert.equal(firstRollover.payload.carriedOverFromMonth, '2026-11');
    assert.equal(firstRollover.payload.carriedOverTargetId, 'tgt-course-1');
    assert.equal(firstRollover.payload.remainingUnitsAtRollover, 3);
  }

  // Re-running rollover when destination month already has carriedOverTargetId deduplicates safely
  const alreadyRolled: MonthlyTarget = {
    ...(partialTarget),
    id: 'tgt-dec-1',
    monthKey: '2026-12',
    totalUnits: 3,
    completedUnits: 0,
    carriedOverFromMonth: '2026-11',
    carriedOverTargetId: 'tgt-course-1',
  };
  const duplicateCheck = buildCarryOverTargetFields({
    target: partialTarget,
    nextMonthKey: '2026-12',
    existingTargets: [partialTarget, alreadyRolled],
    ownerId: 'u1',
  });
  assert.equal(duplicateCheck.kind, 'existing');
  if (duplicateCheck.kind === 'existing') {
    assert.equal(duplicateCheck.existingId, 'tgt-dec-1');
  }
});
