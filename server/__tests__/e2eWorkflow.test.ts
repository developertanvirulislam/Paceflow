import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  type ClassRoutine,
  type ClassScheduleException,
  computeEffectiveClassSessions,
  enumerateDateRange,
} from '../../shared/classRoutine.ts';
import { createServerApp } from '../app.ts';
import { aiService as realAiService } from '../ai/aiService.ts';
import { NotionIntegrationError } from '../integrations/notion/notionTypes.ts';
import { InMemoryNotificationStore } from '../notifications/notificationStore.ts';

const STUDENT_USER = {
  uid: 'e2e-dhaka-student',
  email: 'student@paceflow.local',
  emailVerified: true,
  idToken: 'e2e-valid-token',
};

function createStubAI() {
  return {
    getCapabilities: () => realAiService.getCapabilities(),
    getUsageSummary: () => realAiService.getUsageSummary(),
    async generateText() {
      return {
        data: 'Ready for your Fabricode afternoon sprint.',
        meta: {
          requestId: 'e2e-txt',
          taskType: 'reminder_knock' as const,
          provider: 'gemini' as const,
          model: 'gemini-3.1-flash-lite',
          latencyMs: 50,
          attempts: 1,
          usedFallback: false,
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCostUsd: 0 },
          timestamp: new Date().toISOString(),
        },
      };
    },
    async chat() {
      return {
        data: 'Schedule looks balanced around your classes.',
        meta: {
          requestId: 'e2e-chat',
          taskType: 'coach_chat' as const,
          provider: 'gemini' as const,
          model: 'gemini-3.1-flash-lite',
          latencyMs: 60,
          attempts: 1,
          usedFallback: false,
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCostUsd: 0 },
          timestamp: new Date().toISOString(),
        },
      };
    },
    async generateStructured<T>() {
      return {
        data: { strategySummary: 'OK', weeklyPacingNote: 'OK', tasks: [] } as T,
        meta: {
          requestId: 'e2e-struct',
          taskType: 'weekly_planning' as const,
          provider: 'gemini' as const,
          model: 'gemini-3.1-flash-lite',
          latencyMs: 60,
          attempts: 1,
          usedFallback: false,
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCostUsd: 0 },
          timestamp: new Date().toISOString(),
        },
      };
    },
  };
}

test('End-to-end PaceFlow workflow: class change -> proposal approval -> push dispatch -> notification action & PWA artifacts', async () => {
  const store = new InMemoryNotificationStore();
  const dispatchedPushes: Array<{ title: string; taskId: string; type: string }> = [];
  const processorHolder: { fn: ((now?: Date) => Promise<unknown>) | null } = { fn: null };

  const app = createServerApp({
    aiService: createStubAI(),
    tokenVerifier: async (token: string) => {
      if (token === 'e2e-valid-token') return STUDENT_USER;
      throw new NotionIntegrationError({
        message: 'Unauthorized',
        code: 'unauthorized',
        statusCode: 401,
      });
    },
    notificationDeps: {
      store,
      webPushSender: async (_sub, payload) => {
        dispatchedPushes.push({
          title: payload.title,
          taskId: payload.taskId,
          type: payload.type,
        });
        return { ok: true, statusCode: 201 };
      },
    },
    onNotificationProcessorReady: (fn) => {
      processorHolder.fn = fn;
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const weekDates = enumerateDateRange('2026-11-16', '2026-11-22'); // Mon..Sun

    // 1. Recurring Tue CS class moved to 14:00–15:30 (with 15m prep + 15m travel = blocked 13:30–15:30)
    //    which now collides with an unlocked Growth Task scheduled at 14:00 on 2026-11-17!
    const routines: ClassRoutine[] = [
      {
        id: 'cs-tue',
        ownerId: STUDENT_USER.uid,
        courseName: 'Distributed Systems',
        courseCode: 'CSE-410',
        dayOfWeek: 2, // Tuesday
        startTime: '14:00',
        endTime: '15:30',
        location: 'Room 404',
        semesterStartDate: '2026-11-01',
        semesterEndDate: '2026-12-31',
        prepBufferMinutes: 15,
        travelBufferMinutes: 15,
        enabled: true,
      },
    ];
    const exceptions: ClassScheduleException[] = [];

    const existingTasks = [
      {
        id: 'task-done-kept',
        dayDate: '2026-11-16',
        title: 'Morning Fabricode Metrics Audit',
        targetId: 't-biz',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'audit',
        estimatedMinutes: 45,
        scheduledTime: '08:30',
        timeBlock: 'morning',
        isDone: true,
      },
      {
        id: 'task-locked-kept',
        dayDate: '2026-11-17',
        title: 'Locked Tara Fabric Sourcing Call',
        targetId: 't-tara',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'call',
        estimatedMinutes: 45,
        scheduledTime: '09:00',
        timeBlock: 'morning',
        isDone: false,
        locked: true,
      },
      {
        id: 'task-needs-rebalance',
        dayDate: '2026-11-17',
        title: 'Read 30 pages Clean Architecture',
        targetId: 't-read',
        category: 'reading',
        plannedUnits: 30,
        unitLabel: 'pages',
        estimatedMinutes: 60,
        scheduledTime: '14:00', // Collides with Tue 13:30–15:30 class block!
        timeBlock: 'afternoon',
        isDone: false,
        locked: false,
      },
    ];

    // 2. Ask backend to propose revision (never auto-saves)
    const propRes = await fetch(`${baseUrl}/api/schedule/propose-revision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer e2e-valid-token',
      },
      body: JSON.stringify({
        todayDate: '2026-11-16',
        monthKey: '2026-11',
        daysLeftInMonth: 15,
        weekDates,
        triggerReason: 'Moved CSE-410 Tuesday class to 14:00',
        availableMinutes: 300,
        weekendMinutes: 300,
        targets: [
          { id: 't-biz', title: 'Fabricode Launch', totalUnits: 10, completedUnits: 2, priority: 'high' },
          { id: 't-tara', title: 'Tara Capsule', totalUnits: 10, completedUnits: 3, priority: 'high' },
          { id: 't-read', title: 'Clean Architecture', totalUnits: 300, completedUnits: 90, priority: 'medium' },
        ],
        existingTasks,
        classRoutines: routines,
        classExceptions: exceptions,
      }),
    });
    assert.equal(propRes.status, 200);
    const propJson = (await propRes.json()) as {
      requiresApproval: boolean;
      affectedTaskCount: number;
      proposedTasks: Array<{ sourceTaskId?: string; dayDate: string; scheduledTime: string }>;
      rebalanceSummary: { preservedCompletedCount: number; preservedLockedCount: number };
    };
    assert.equal(propJson.requiresApproval, true);
    assert.equal(propJson.affectedTaskCount, 1);
    assert.equal(propJson.rebalanceSummary.preservedCompletedCount, 1);
    assert.equal(propJson.rebalanceSummary.preservedLockedCount, 1);

    const movedTask = propJson.proposedTasks.find((t) => t.sourceTaskId === 'task-needs-rebalance');
    assert.ok(movedTask);
    // Must not overlap 13:30–15:30 on Tuesday 2026-11-17
    if (movedTask.dayDate === '2026-11-17') {
      assert.ok(movedTask.scheduledTime >= '15:30' || movedTask.scheduledTime < '12:30');
    }

    // 3. Register Web Push device & sync notifications for a near-future task (in Asia/Dhaka)
    await fetch(`${baseUrl}/api/notifications/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer e2e-valid-token',
      },
      body: JSON.stringify({
        endpoint: 'https://fcm.googleapis.com/fcm/send/e2e-phone',
        keys: { p256dh: 'p256dh-e2e-key-123456', auth: 'auth-e2e-1' },
        deviceLabel: 'E2E Android Phone',
      }),
    });

    // Disable quiet hours for deterministic immediate push dispatch at any UTC clock
    await fetch(`${baseUrl}/api/notifications/preferences`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer e2e-valid-token',
      },
      body: JSON.stringify({
        timezone: 'Asia/Dhaka',
        quietHoursEnabled: false,
        weekendNotificationsEnabled: true,
      }),
    });

    // Compute a task 1 minute ahead in Asia/Dhaka so sync-queue accepts it & processor fires 1.5m later
    const now = new Date();
    const soon = new Date(now.getTime() + 60 * 1000);
    const dhakaParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Dhaka',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(soon);
    const y = dhakaParts.find((p) => p.type === 'year')!.value;
    const m = dhakaParts.find((p) => p.type === 'month')!.value;
    const d = dhakaParts.find((p) => p.type === 'day')!.value;
    let h = dhakaParts.find((p) => p.type === 'hour')!.value;
    if (h === '24') h = '00';
    const min = dhakaParts.find((p) => p.type === 'minute')!.value;
    const soonDate = `${y}-${m}-${d}`;
    const soonHHMM = `${h}:${min}`;

    const syncRes = await fetch(`${baseUrl}/api/notifications/sync-queue`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer e2e-valid-token',
      },
      body: JSON.stringify({
        tasks: [
          {
            id: 'e2e-live-task',
            title: 'Tara Evening Pattern Review',
            dayDate: soonDate,
            scheduledTime: soonHHMM,
            estimatedMinutes: 30,
            isDone: false,
            scheduleRevision: 1,
          },
        ],
        classSessions: [],
        dates: [soonDate],
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncJson = (await syncRes.json()) as { scheduledCount: number };
    assert.ok(syncJson.scheduledCount >= 1);

    // 4. Advance clock by 90 seconds -> processor dispatches Web Push via mock WebPushSender
    if (!processorHolder.fn) {
      throw new Error('Expected notification processor callback to be registered.');
    }
    await processorHolder.fn(new Date(now.getTime() + 90 * 1000));
    assert.equal(
      dispatchedPushes.some((p) => p.taskId === 'e2e-live-task' && p.type === 'task_starting'),
      true
    );

    // 5. Execute Start Task action from notification
    const startRes = await fetch(`${baseUrl}/api/notifications/actions/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer e2e-valid-token',
      },
      body: JSON.stringify({ taskId: 'e2e-live-task' }),
    });
    assert.equal(startRes.status, 200);
    const startJson = (await startRes.json()) as { task: { status: string }; session: { status: string } };
    assert.equal(startJson.task.status, 'in_progress');
    assert.equal(startJson.session.status, 'active');

    // 6. Validate PWA manifest, Service Worker, and PNG icon headers on disk
    const publicDir = path.resolve(process.cwd(), 'public');
    const manifest = JSON.parse(
      fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8')
    ) as { name: string; display: string; icons: Array<{ src: string; type: string }> };
    assert.equal(manifest.display, 'standalone');
    assert.ok(manifest.icons.some((i) => i.src === '/pwa-192x192.png' && i.type === 'image/png'));
    assert.ok(manifest.icons.some((i) => i.src === '/pwa-512x512.png' && i.type === 'image/png'));

    const swCode = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
    assert.match(swCode, /addEventListener\('push'/);
    assert.match(swCode, /addEventListener\('notificationclick'/);
    assert.match(swCode, /action:\s*'start'/);
    assert.match(swCode, /snooze_10/);
    assert.match(swCode, /reschedule/);

    for (const pngFile of ['pwa-192x192.png', 'pwa-512x512.png', 'pwa-maskable-512x512.png', 'apple-touch-icon.png']) {
      const buf = fs.readFileSync(path.join(publicDir, pngFile));
      assert.deepEqual(Array.from(buf.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47], `${pngFile} must be valid PNG`);
    }
  } finally {
    await server.close();
  }
});
