import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createServerApp } from '../app.ts';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import {
  proposeMoveToNextDay,
  validateCustomWorkloadPlacement,
  validateSwitchWithBacklog,
  validateTaskSwap,
} from '../scheduling/manualControl.ts';

async function withTestServer(
  app: ReturnType<typeof createServerApp>,
  fn: (baseUrl: string) => Promise<void>
) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('Custom Workload Placement: detects overload & conflicts and proposes actionable alternatives without deleting tasks', () => {
  const sleepSchedules = createDefaultSleepSchedule('user-1');

  const res = validateCustomWorkloadPlacement({
    todayDate: '2026-11-17',
    dayDate: '2026-11-17',
    title: 'Fabricode Supplier Audit',
    estimatedMinutes: 90,
    plannedUnits: 4,
    startTime: '02:00', // Inside sleep window + overflows daily 120m capacity
    priority: 'high',
    environmentCategoryId: 'env_business',
    availableMinutes: 120,
    weekendMinutes: 180,
    sleepSchedules,
    existingTasks: [
      {
        id: 't_existing_1',
        title: 'Inbox Cleanup',
        targetId: 'general',
        dayDate: '2026-11-17',
        scheduledTime: '09:00',
        timeBlock: 'morning',
        estimatedMinutes: 60,
        priority: 'low',
        isDone: false,
      },
      {
        id: 't_existing_2',
        title: 'Read 20 pages',
        targetId: 'tgt_read',
        dayDate: '2026-11-17',
        scheduledTime: '11:00',
        timeBlock: 'morning',
        estimatedMinutes: 45,
        priority: 'medium',
        isDone: false,
      },
    ],
  });

  assert.equal(res.canScheduleDirectly, false);
  assert.ok(res.overloadMinutes > 0);
  assert.ok(res.conflicts.length > 0);
  assert.ok(res.alternatives.some((a) => a.kind === 'move_new_to_another_day'));
  assert.ok(res.alternatives.some((a) => a.kind === 'split_new_task'));
  assert.ok(res.alternatives.some((a) => a.kind === 'save_as_backlog'));
});

test('Move to Next Day & Task Swap/Switch: enforces sleep, class, and dependency rules and preserves backlog integrity', async () => {
  const sleepSchedules = createDefaultSleepSchedule('user-1');

  const baseTasks = [
    {
      id: 'task_prereq',
      title: 'Draft Fabricode Spec',
      targetId: 'tgt_biz',
      dayDate: '2026-11-17',
      scheduledTime: '09:00',
      timeBlock: 'morning',
      estimatedMinutes: 60,
      priority: 'high',
      environmentCategoryId: 'env_business',
      isDone: false,
    },
    {
      id: 'task_dependent',
      title: 'Review Fabricode Sample',
      targetId: 'tgt_biz',
      dayDate: '2026-11-18',
      scheduledTime: '10:00',
      timeBlock: 'morning',
      estimatedMinutes: 45,
      priority: 'high',
      environmentCategoryId: 'env_business',
      dependsOnTaskIds: ['task_prereq'],
      isDone: false,
    },
    {
      id: 'task_backlog',
      title: 'Unscheduled Market Research',
      targetId: 'tgt_read',
      dayDate: '2026-11-17',
      scheduledTime: '14:00',
      timeBlock: 'afternoon',
      estimatedMinutes: 40,
      priority: 'medium',
      status: 'unscheduled',
      environmentCategoryId: 'env_reading',
      isDone: false,
    },
  ];

  // 1. Move to Next Day when D+1 has a class conflict at 09:00..10:30 -> auto-suggests later slot & requires confirmation
  const moveProp = proposeMoveToNextDay({
    taskId: 'task_prereq',
    todayDate: '2026-11-17',
    availableMinutes: 240,
    weekendMinutes: 240,
    sleepSchedules,
    classRoutines: [
      {
        id: 'cls_wed',
        ownerId: 'user-1',
        courseName: 'Marketing Strategy',
        courseCode: 'MKT-401',
        dayOfWeek: 3, // Wednesday 2026-11-18
        startTime: '09:00',
        endTime: '10:30',
        prepBufferMinutes: 10,
        travelBufferMinutes: 15,
        location: 'Room 402',
        teacherName: 'Dr. Rahman',
        semesterStartDate: '2026-11-01',
        semesterEndDate: '2026-12-31',
        enabled: true,
      },
    ],
    existingTasks: baseTasks,
  });

  assert.equal(moveProp.toDate, '2026-11-18');
  assert.equal(moveProp.requiresConfirmation, true);
  assert.ok(moveProp.suggestedStartTime);
  assert.notEqual(moveProp.suggestedStartTime, '09:00');

  // 2. Swapping dependent task with its prerequisite must be blocked
  const invalidSwap = validateTaskSwap({
    taskAId: 'task_prereq',
    taskBId: 'task_dependent',
    todayDate: '2026-11-17',
    availableMinutes: 240,
    weekendMinutes: 240,
    sleepSchedules,
    existingTasks: baseTasks,
  });
  assert.equal(invalidSwap.valid, false);
  assert.ok(invalidSwap.errors.some((e) => e.toLowerCase().includes('depends on')));

  // 3. Switching scheduled task with backlog task succeeds and preserves displaced task safely
  const switchRes = validateSwitchWithBacklog({
    scheduledTaskId: 'task_prereq',
    backlogTaskId: 'task_backlog',
    displacedAction: 'reschedule',
    todayDate: '2026-11-17',
    availableMinutes: 240,
    weekendMinutes: 240,
    sleepSchedules,
    existingTasks: baseTasks,
  });
  assert.equal(switchRes.valid, true);
  assert.equal(switchRes.incomingTaskDate, '2026-11-17');
  assert.equal(switchRes.displacedAction, 'reschedule');
  assert.ok(switchRes.displacedSuggestedDate);

  // 4. Verify live HTTP endpoints for manual control return structured JSON
  const app = createServerApp({
    tokenVerifier: async (token) => ({ uid: 'user-1', emailVerified: true, idToken: token }),
  });

  await withTestServer(app, async (baseUrl) => {
    const httpValidate = await fetch(`${baseUrl}/api/schedule/validate-custom-task`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        todayDate: '2026-11-17',
        dayDate: '2026-11-17',
        title: 'Custom Reading Session',
        estimatedMinutes: 45,
        availableMinutes: 240,
        weekendMinutes: 240,
        sleepSchedules,
        existingTasks: [],
      }),
    });
    assert.equal(httpValidate.status, 200);
    const json = (await httpValidate.json()) as { canScheduleDirectly: boolean };
    assert.equal(json.canScheduleDirectly, true);

    const httpSwitch = await fetch(`${baseUrl}/api/schedule/validate-switch`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        scheduledTaskId: 'task_prereq',
        backlogTaskId: 'task_backlog',
        displacedAction: 'backlog',
        todayDate: '2026-11-17',
        availableMinutes: 240,
        weekendMinutes: 240,
        sleepSchedules,
        existingTasks: baseTasks,
      }),
    });
    assert.equal(httpSwitch.status, 200);
    const switchJson = (await httpSwitch.json()) as { valid: boolean; displacedAction: string };
    assert.equal(switchJson.valid, true);
    assert.equal(switchJson.displacedAction, 'backlog');
  });
});
