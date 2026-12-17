import express, { type Router } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import {
  type BlockedTimeWindow,
  type ClassRoutine,
  type ClassScheduleException,
  computeEffectiveClassSessions,
  type EffectiveClassSession,
  hhmmToMinutes,
  isValidDateStr,
  isValidHHMM,
  minutesToHHMM,
  validateTaskTimeSlot,
  zonedDateTimeToUtcMs,
} from '../../shared/classRoutine.ts';
import {
  expandSleepWindowsForDates,
  type SleepOverride,
  type SleepScheduleDay,
} from '../../shared/sleepSchedule.ts';
import { inferTimeBlockFromHHMMShared } from '../../shared/schedulingPreferences.ts';
import {
  createFirebaseAuthMiddleware,
  type TokenVerifier,
  verifyFirebaseIdToken,
} from '../integrations/notion/notionAuth.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';
import { verifyNotificationActionToken } from '../notifications/actionToken.ts';
import {
  buildExpectedNotificationQueue,
  createDefaultNotificationPreferences,
  evaluateDismissalRetry,
  type NotificationPreferencesRecord,
  processDueNotificationsBatch,
  type ProcessDueResult,
  type SchedulableNotificationTask,
} from '../notifications/notificationScheduler.ts';
import { shouldRunBackgroundNotificationDispatcher } from '../notifications/notificationDispatchConfig.ts';
import {
  FirestoreNotificationStore,
  makeQueueDocId,
  type NotificationStore,
} from '../notifications/notificationStore.ts';
import {
  defaultWebPushSender,
  getPublicVapidStatus,
  type WebPushSender,
} from '../notifications/vapidConfig.ts';

export interface NotificationRouterDeps {
  tokenVerifier?: TokenVerifier;
  store?: NotificationStore;
  webPushSender?: WebPushSender;
  /** Production accepts only the cron secret on process-due (default: NODE_ENV). */
  isProduction?: boolean;
  /** Whether this deployment may dispatch at all (default: the background dispatcher gate). */
  isDispatchEnabled?: () => boolean;
}

function emptyProcessDueResult(): ProcessDueResult {
  return { checked: 0, sent: 0, cancelled: 0, deferred: 0, failed: 0, expiredSubscriptionsRemoved: 0 };
}

/** Constant-time comparison of a provided secret with the configured one. */
function secretsMatch(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const subscribeSchema = z.object({
  endpoint: z.string().url().max(2000),
  keys: z.object({
    p256dh: z.string().min(10).max(512),
    auth: z.string().min(6).max(256),
  }),
  deviceLabel: z.string().max(80).optional(),
  userAgent: z.string().max(300).optional(),
});

const preferencesSchema = z.object({
  enabled: z.boolean().optional(),
  timezone: z.string().min(2).max(80).optional(),
  leadMinutes: z.number().int().min(5).max(60).optional(),
  quietHoursEnabled: z.boolean().optional(),
  quietHoursStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  quietHoursEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  weekendNotificationsEnabled: z.boolean().optional(),
  retryEnabled: z.boolean().optional(),
  retryIntervalSeconds: z.number().int().min(30).max(300).optional(),
  maxRetryAttempts: z.number().int().min(0).max(5).optional(),
  enabledTypes: z
    .object({
      task_starting: z.boolean().optional(),
      upcoming_reminder: z.boolean().optional(),
      session_ending: z.boolean().optional(),
      break_reminder: z.boolean().optional(),
      missed_task: z.boolean().optional(),
      schedule_change: z.boolean().optional(),
      rescheduled_reminder: z.boolean().optional(),
      deadline_approaching: z.boolean().optional(),
    })
    .optional(),
});

const dismissedActionSchema = z.object({
  notificationId: z.string().min(1).max(128),
  taskId: z.string().max(128).optional(),
  actionToken: z.string().max(2048).optional(),
  permanent: z.boolean().optional(),
  reason: z.enum(['close', 'action_button']).optional(),
});

const startActionSchema = z.object({
  taskId: z.string().min(1).max(128),
  notificationId: z.string().max(128).optional(),
});

const snoozeActionSchema = z.object({
  taskId: z.string().min(1).max(128),
  notificationId: z.string().max(128).optional(),
  minutes: z.number().int().min(1).max(120).optional(),
});

const rescheduleActionSchema = z.object({
  taskId: z.string().min(1).max(128),
  notificationId: z.string().max(128).optional(),
  newDayDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  newScheduledTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  newEstimatedMinutes: z.number().int().min(5).max(720).optional(),
  routines: z.array(z.any()).optional(),
  exceptions: z.array(z.any()).optional(),
  classSessions: z.array(z.any()).optional(),
  externalBusyBlocks: z.array(z.any()).optional(),
  blockedWindows: z.array(z.any()).optional(),
  existingTasks: z.array(z.any()).optional(),
  sleepSchedules: z.array(z.any()).optional(),
  sleepOverrides: z.array(z.any()).optional(),
});

function inferTimeBlock(hhmm: string): 'morning' | 'afternoon' | 'evening' {
  return inferTimeBlockFromHHMMShared(hhmm);
}

function getAuthUser(req: express.Request): AuthenticatedFirebaseUser {
  return (req as express.Request & { authUser?: AuthenticatedFirebaseUser }).authUser!;
}

export function createNotificationRouter(deps: NotificationRouterDeps = {}): {
  router: Router;
  store: NotificationStore;
  runDueProcessor: (now?: Date) => ReturnType<typeof processDueNotificationsBatch>;
} {
  const store = deps.store ?? new FirestoreNotificationStore();
  const webPushSender = deps.webPushSender ?? defaultWebPushSender;
  const requireAuth = createFirebaseAuthMiddleware(deps.tokenVerifier ?? verifyFirebaseIdToken);

  const router = express.Router();

  const isProduction = deps.isProduction ?? process.env.NODE_ENV === 'production';
  const isDispatchEnabled =
    deps.isDispatchEnabled ??
    (() => shouldRunBackgroundNotificationDispatcher(process.env, isProduction));

  const dispatchWorkerId = `notification-worker-${process.pid}-${crypto.randomUUID()}`;
  let warnedNoLedger = false;
  const runDueProcessor = async (now = new Date()): Promise<ProcessDueResult> => {
    // Fail closed: a store without a lease claim or a per-device delivery
    // ledger never dispatches.
    const ledger = store.getDeliveryLedger?.() ?? null;
    const claimBackgroundJob = store.claimBackgroundJob?.bind(store);
    if (!ledger || !claimBackgroundJob) {
      if (!warnedNoLedger) {
        warnedNoLedger = true;
        console.warn(
          '[Notifications] Dispatch refused: the notification store has no lease claim or per-device delivery ledger.'
        );
      }
      return emptyProcessDueResult();
    }
    const renewBackgroundJobLease = store.renewBackgroundJobLease?.bind(store);
    const processingStartedAtMs = Date.now();
    // The batch's logical `now` is stable for deterministic due/suppression
    // decisions, but leases and ledger fences use the actual current time.
    const leaseClock = () => new Date(now.getTime() + (Date.now() - processingStartedAtMs));
    const snap = await store.listDueDispatchSnapshot(now);
    return processDueNotificationsBatch({
      ...snap,
      now,
      sender: webPushSender,
      ledger,
      // Terminal updates are fenced by the same clock that claimed the lease.
      onUpdateJob: (job, patch) => store.applyBackgroundJobUpdate(job, patch, leaseClock()),
      getClaimTime: leaseClock,
      claimJob: (job, claimNow) => claimBackgroundJob(job, dispatchWorkerId, claimNow, 90_000),
      renewJobLease: renewBackgroundJobLease
        ? (job) => renewBackgroundJobLease(job, dispatchWorkerId, leaseClock(), 90_000)
        : undefined,
      onDeactivateSubscription: (sub) => store.deactivateBackgroundSubscription(sub),
    });
  };

  // Public VAPID key endpoint (exposes ONLY public key, never private key)
  router.get('/vapid-public-key', (_req, res) => {
    const status = getPublicVapidStatus();
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.json({
      status: 'ok',
      ...status,
      actionButtonsNote:
        'Action buttons (Start Task, Snooze 10m, Reschedule) depend on browser OS notification support; tapping opens the in-app action sheet fallback.',
    });
  });

  router.get('/subscriptions', requireAuth, async (req, res) => {
    try {
      const subs = await store.listSubscriptions(getAuthUser(req));
      res.json({ subscriptions: subs });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to list push subscriptions.',
        code: 'server_error',
      });
    }
  });

  router.post('/subscribe', requireAuth, async (req, res) => {
    const parsed = subscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid Web Push subscription payload.',
        code: 'bad_request',
      });
      return;
    }

    try {
      const sub = await store.upsertSubscription(getAuthUser(req), {
        endpoint: parsed.data.endpoint,
        keys: parsed.data.keys,
        deviceLabel: (parsed.data.deviceLabel || 'Browser Device').trim().slice(0, 80),
        userAgent: (parsed.data.userAgent || req.header('user-agent') || '').slice(0, 300),
      });
      res.status(201).json({ subscription: sub });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to save push subscription.',
        code: 'server_error',
      });
    }
  });

  router.delete('/subscriptions/:id', requireAuth, async (req, res) => {
    try {
      const removed = await store.deleteSubscription(getAuthUser(req), req.params.id);
      if (!removed) {
        res.status(404).json({ error: 'Subscription not found.', code: 'not_found' });
        return;
      }
      res.json({ removed: true, id: req.params.id });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to remove push subscription.',
        code: 'server_error',
      });
    }
  });

  router.get('/preferences', requireAuth, async (req, res) => {
    try {
      const prefs = await store.getPreferences(getAuthUser(req));
      res.json({ preferences: prefs });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load notification preferences.',
        code: 'server_error',
      });
    }
  });

  router.put('/preferences', requireAuth, async (req, res) => {
    const parsed = preferencesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid notification preferences payload.',
        code: 'bad_request',
      });
      return;
    }

    try {
      const current = await store.getPreferences(getAuthUser(req));
      const defaults = createDefaultNotificationPreferences(getAuthUser(req).uid);
      const next: NotificationPreferencesRecord = {
        ...defaults,
        ...current,
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        ...(parsed.data.timezone !== undefined ? { timezone: parsed.data.timezone } : {}),
        ...(parsed.data.leadMinutes !== undefined ? { leadMinutes: parsed.data.leadMinutes } : {}),
        ...(parsed.data.quietHoursEnabled !== undefined
          ? { quietHoursEnabled: parsed.data.quietHoursEnabled }
          : {}),
        ...(parsed.data.quietHoursStart !== undefined
          ? { quietHoursStart: parsed.data.quietHoursStart }
          : {}),
        ...(parsed.data.quietHoursEnd !== undefined ? { quietHoursEnd: parsed.data.quietHoursEnd } : {}),
        ...(parsed.data.weekendNotificationsEnabled !== undefined
          ? { weekendNotificationsEnabled: parsed.data.weekendNotificationsEnabled }
          : {}),
        ...(parsed.data.retryEnabled !== undefined ? { retryEnabled: parsed.data.retryEnabled } : {}),
        ...(parsed.data.retryIntervalSeconds !== undefined
          ? { retryIntervalSeconds: parsed.data.retryIntervalSeconds }
          : {}),
        ...(parsed.data.maxRetryAttempts !== undefined
          ? { maxRetryAttempts: parsed.data.maxRetryAttempts }
          : {}),
        enabledTypes: {
          ...defaults.enabledTypes,
          ...current.enabledTypes,
          ...(parsed.data.enabledTypes ?? {}),
        },
        ownerId: getAuthUser(req).uid,
      };
      const saved = await store.savePreferences(getAuthUser(req), next);
      res.json({ preferences: saved });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to save notification preferences.',
        code: 'server_error',
      });
    }
  });

  router.post('/sync-queue', requireAuth, async (req, res) => {
    try {
      const body = (req.body || {}) as {
        tasks?: SchedulableNotificationTask[];
        classSessions?: EffectiveClassSession[];
        routines?: ClassRoutine[];
        exceptions?: ClassScheduleException[];
        sleepSchedules?: SleepScheduleDay[];
        sleepOverrides?: SleepOverride[];
        dates?: string[];
      };

      const prefs = await store.getPreferences(getAuthUser(req));
      const tasks = Array.isArray(body.tasks) ? body.tasks : await store.listTasks(getAuthUser(req));
      const dates = Array.isArray(body.dates) && body.dates.length > 0
        ? body.dates
        : Array.from(new Set(tasks.map((t) => t.dayDate).filter(isValidDateStr)));

      const classSessions: EffectiveClassSession[] = Array.isArray(body.classSessions)
        ? body.classSessions
        : body.routines || body.exceptions
        ? computeEffectiveClassSessions({
            routines: body.routines ?? [],
            exceptions: body.exceptions ?? [],
            dates,
          })
        : [];

      const expected = buildExpectedNotificationQueue({
        ownerId: getAuthUser(req).uid,
        tasks,
        preferences: prefs,
        classSessions,
        sleepSchedules: Array.isArray(body.sleepSchedules) ? body.sleepSchedules : undefined,
        sleepOverrides: Array.isArray(body.sleepOverrides) ? body.sleepOverrides : undefined,
      });

      const result = await store.syncQueueForUser(
        getAuthUser(req),
        expected,
        classSessions,
        tasks,
        {
          sleepSchedules: Array.isArray(body.sleepSchedules) ? body.sleepSchedules : undefined,
          sleepOverrides: Array.isArray(body.sleepOverrides) ? body.sleepOverrides : undefined,
        }
      );

      res.json({
        status: 'ok',
        ...result,
        totalExpected: expected.length,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to sync notification queue.',
        code: 'server_error',
      });
    }
  });

  router.get('/history', requireAuth, async (req, res) => {
    try {
      const queue = await store.listQueue(getAuthUser(req));
      res.json({ items: queue.slice(0, 80) });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load notification history.',
        code: 'server_error',
      });
    }
  });

  router.post('/test', requireAuth, async (req, res) => {
    try {
      const subs = (await store.listSubscriptions(getAuthUser(req))).filter((s) => s.active);
      if (subs.length === 0) {
        res.status(400).json({
          error: 'No active push subscription registered on this account. Enable Web Push first.',
          code: 'no_subscription',
        });
        return;
      }

      const nowIso = new Date().toISOString();
      const testId = `test_${Date.now()}`;
      let delivered = 0;
      let expired = 0;
      let lastErr = '';

      for (const sub of subs) {
        const sendRes = await webPushSender(
          { endpoint: sub.endpoint, keys: sub.keys },
          {
            title: 'PaceFlow Push Test',
            body: 'Web Push alerts are active for your Growth OS schedule.',
            taskId: '',
            notificationId: testId,
            type: 'task_starting',
            scheduledTime: '',
            url: '/?notificationAction=open',
          }
        );
        if (sendRes.ok) {
          delivered += 1;
        } else if (sendRes.statusCode === 404 || sendRes.statusCode === 410) {
          await store.deactivateBackgroundSubscription(sub);
          expired += 1;
        } else {
          lastErr = sendRes.errorMessage || `Push status ${sendRes.statusCode}`;
        }
      }

      await store.createOrUpdateQueueItem(getAuthUser(req), {
        id: testId,
        ownerId: getAuthUser(req).uid,
        taskId: 'test',
        taskTitle: 'Test Push Notification',
        type: 'task_starting',
        idempotencyKey: testId,
        scheduleRevision: 1,
        dayDate: nowIso.slice(0, 10),
        scheduledTime: nowIso.slice(11, 16),
        triggerAtIso: nowIso,
        title: 'PaceFlow Push Test',
        body: 'Web Push alerts are active for your Growth OS schedule.',
        status: delivered > 0 ? 'sent' : 'failed',
        attempts: 1,
        ...(delivered > 0 ? { sentAtIso: nowIso } : { lastError: lastErr || 'Push failed.' }),
      });

      if (delivered === 0) {
        res.status(502).json({
          error: lastErr || 'Push delivery failed for registered devices.',
          code: 'push_delivery_failed',
          expiredRemoved: expired,
        });
        return;
      }

      res.json({
        deliveredCount: delivered,
        expiredRemoved: expired,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to send test notification.',
        code: 'server_error',
      });
    }
  });

  // Action: Start Task (from notification action button or deep link)
  router.post('/actions/start', requireAuth, async (req, res) => {
    const parsed = startActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'taskId is required.', code: 'bad_request' });
      return;
    }

    try {
      const task = await store.getTask(getAuthUser(req), parsed.data.taskId);
      if (!task) {
        res.status(404).json({ error: 'Task not found for this account.', code: 'not_found' });
        return;
      }
      if (task.ownerId && task.ownerId !== getAuthUser(req).uid) {
        res.status(403).json({ error: 'Forbidden.', code: 'forbidden' });
        return;
      }
      if (task.isDone || task.status === 'done' || task.status === 'cancelled') {
        res.status(409).json({
          error: 'Completed or cancelled tasks cannot be started.',
          code: 'invalid_task_state',
        });
        return;
      }

      const existingSession = await store.getActiveSessionForTask(getAuthUser(req), task.id);
      const requestedStartedAtIso = existingSession?.startedAtIso || new Date().toISOString();
      const session =
        existingSession ??
        (await store.createTaskSession(getAuthUser(req), {
          ownerId: getAuthUser(req).uid,
          taskId: task.id,
          taskTitle: task.title,
          status: 'active',
          startedAtIso: requestedStartedAtIso,
          plannedMinutes: Math.max(5, task.estimatedMinutes || 30),
        }));

      // Use the canonical session timestamp returned by the shared store. This
      // keeps concurrent starts from overwriting each other's task start time.
      await store.updateTaskFields(getAuthUser(req), task.id, {
        status: 'in_progress',
        actualStartTime: session.startedAtIso,
      });

      if (parsed.data.notificationId) {
        const ntf = await store.getNotificationById(getAuthUser(req), parsed.data.notificationId);
        if (ntf) {
          await store.createOrUpdateQueueItem(getAuthUser(req), {
            ...ntf,
            actionTaken: 'start',
          });
        }
      }

      // Cancel any pending follow-up retries for this task now that execution has started
      await store.cancelTaskNotifications(
        getAuthUser(req),
        task.id,
        'Task session started.'
      );

      res.json({
        task: {
          ...task,
          status: 'in_progress',
          actualStartTime: session.startedAtIso,
        },
        session,
        deduplicated: Boolean(existingSession) || session.startedAtIso !== requestedStartedAtIso,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to start task.',
        code: 'server_error',
      });
    }
  });

  // Action: Snooze 10 Minutes (does NOT change original scheduledTime or estimatedMinutes)
  router.post('/actions/snooze', requireAuth, async (req, res) => {
    const parsed = snoozeActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'taskId is required.', code: 'bad_request' });
      return;
    }

    try {
      const task = await store.getTask(getAuthUser(req), parsed.data.taskId);
      if (!task) {
        res.status(404).json({ error: 'Task not found for this account.', code: 'not_found' });
        return;
      }
      if (task.isDone || task.status === 'done' || task.status === 'cancelled') {
        res.status(409).json({
          error: 'Completed or cancelled tasks cannot be snoozed.',
          code: 'invalid_task_state',
        });
        return;
      }

      const snoozeMinutes = parsed.data.minutes ?? 10;
      const snoozeAt = new Date(Date.now() + snoozeMinutes * 60 * 1000);
      const rev = Math.max(1, Math.round(task.scheduleRevision || 1));
      const snoozeKey = `${getAuthUser(req).uid}::${task.id}::rev${rev}::snooze::${parsed.data.notificationId || 'direct'}`;
      const snoozeId = makeQueueDocId(snoozeKey);

      const prefs = await store.getPreferences(getAuthUser(req));
      const tz = prefs.timezone || 'Asia/Dhaka';
      const localParts = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(snoozeAt);
      const hh = localParts.find((p) => p.type === 'hour')?.value ?? '09';
      const mm = localParts.find((p) => p.type === 'minute')?.value ?? '00';
      const snoozedHHMM = `${hh === '24' ? '00' : hh}:${mm}`;

      const queued = await store.createOrUpdateQueueItem(getAuthUser(req), {
        id: snoozeId,
        ownerId: getAuthUser(req).uid,
        taskId: task.id,
        taskTitle: task.title,
        type: 'rescheduled_reminder',
        idempotencyKey: snoozeKey,
        scheduleRevision: rev,
        dayDate: task.dayDate,
        scheduledTime: snoozedHHMM,
        triggerAtIso: snoozeAt.toISOString(),
        title: `Snoozed Reminder: ${task.title}`,
        body: `Ready to start? Original block ${task.scheduledTime || 'today'} (${task.estimatedMinutes}m).`,
        status: 'snoozed',
        attempts: 0,
        actionTaken: 'snooze_10',
      });

      if (parsed.data.notificationId) {
        const originNtf = await store.getNotificationById(
          getAuthUser(req),
          parsed.data.notificationId
        );
        if (originNtf) {
          await store.createOrUpdateQueueItem(getAuthUser(req), {
            ...originNtf,
            actionTaken: 'snooze_10',
          });
        }
      }

      res.json({
        snoozedUntilIso: snoozeAt.toISOString(),
        snoozeMinutes,
        originalScheduledTime: task.scheduledTime,
        originalEstimatedMinutes: task.estimatedMinutes,
        notification: queued,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to snooze task reminder.',
        code: 'server_error',
      });
    }
  });

  // Action: Reschedule (validates class/calendar/task conflicts, increments scheduleRevision, cancels stale alerts)
  router.post('/actions/reschedule', requireAuth, async (req, res) => {
    const parsed = rescheduleActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'taskId, newDayDate (YYYY-MM-DD), and newScheduledTime (HH:MM) are required.',
        code: 'bad_request',
      });
      return;
    }

    try {
      const task = await store.getTask(getAuthUser(req), parsed.data.taskId);
      if (!task) {
        res.status(404).json({ error: 'Task not found for this account.', code: 'not_found' });
        return;
      }
      if (task.isDone || task.status === 'done' || task.status === 'cancelled') {
        res.status(409).json({
          error: 'Completed or cancelled tasks cannot be rescheduled.',
          code: 'invalid_task_state',
        });
        return;
      }

      const duration = parsed.data.newEstimatedMinutes ?? Math.max(5, task.estimatedMinutes || 30);
      const classSessions: EffectiveClassSession[] = Array.isArray(parsed.data.classSessions)
        ? (parsed.data.classSessions as EffectiveClassSession[])
        : computeEffectiveClassSessions({
            routines: (parsed.data.routines as ClassRoutine[]) ?? [],
            exceptions: (parsed.data.exceptions as ClassScheduleException[]) ?? [],
            dates: [parsed.data.newDayDate],
          });

      const siblingTasks = Array.isArray(parsed.data.existingTasks)
        ? (parsed.data.existingTasks as SchedulableNotificationTask[])
        : await store.listTasks(getAuthUser(req));

      const sleepMap =
        Array.isArray(parsed.data.sleepSchedules) || Array.isArray(parsed.data.sleepOverrides)
          ? expandSleepWindowsForDates({
              dates: [parsed.data.newDayDate],
              schedules: (parsed.data.sleepSchedules as SleepScheduleDay[]) ?? [],
              overrides: (parsed.data.sleepOverrides as SleepOverride[]) ?? [],
            })
          : new Map();
      const sleepProtectedIntervals =
        sleepMap.get(parsed.data.newDayDate)?.protectedIntervals ?? [];

      const validation = validateTaskTimeSlot({
        dayDate: parsed.data.newDayDate,
        startTime: parsed.data.newScheduledTime,
        durationMinutes: duration,
        ignoreTaskId: task.id,
        classSessions,
        externalBusyBlocks:
          (parsed.data.externalBusyBlocks as Array<{
            dayDate: string;
            startTime: string;
            endTime: string;
            title: string;
          }>) ?? [],
        blockedWindows: (parsed.data.blockedWindows as BlockedTimeWindow[]) ?? [],
        existingTasks: siblingTasks,
        sleepProtectedIntervals,
      });

      if (!validation.valid) {
        res.status(409).json({
          error: `Requested time overlaps with ${validation.conflicts[0].title} (${validation.conflicts[0].startTime}–${validation.conflicts[0].endTime}).`,
          code: 'schedule_conflict',
          conflicts: validation.conflicts,
          suggestedFreeSlots: validation.suggestedFreeSlots,
        });
        return;
      }

      const nextRev = Math.max(1, Math.round(task.scheduleRevision || 1)) + 1;
      const nextBlock = inferTimeBlock(parsed.data.newScheduledTime);

      await store.updateTaskFields(getAuthUser(req), task.id, {
        dayDate: parsed.data.newDayDate,
        monthKey: parsed.data.newDayDate.slice(0, 7),
        scheduledTime: parsed.data.newScheduledTime,
        timeBlock: nextBlock,
        estimatedMinutes: duration,
        scheduleRevision: nextRev,
      });

      const cancelledOld = await store.cancelTaskNotifications(
        getAuthUser(req),
        task.id,
        `Rescheduled to ${parsed.data.newDayDate} ${parsed.data.newScheduledTime} (rev ${nextRev}).`
      );

      const prefs = await store.getPreferences(getAuthUser(req));
      const tz = prefs.timezone || 'Asia/Dhaka';
      const triggerUtcMs = zonedDateTimeToUtcMs(
        parsed.data.newDayDate,
        parsed.data.newScheduledTime,
        tz
      );
      const reminderKey = `${getAuthUser(req).uid}::${task.id}::rev${nextRev}::rescheduled_reminder::${parsed.data.newDayDate}::${parsed.data.newScheduledTime}`;
      const newReminder = await store.createOrUpdateQueueItem(getAuthUser(req), {
        id: makeQueueDocId(reminderKey),
        ownerId: getAuthUser(req).uid,
        taskId: task.id,
        taskTitle: task.title,
        type: 'rescheduled_reminder',
        idempotencyKey: reminderKey,
        scheduleRevision: nextRev,
        dayDate: parsed.data.newDayDate,
        scheduledTime: parsed.data.newScheduledTime,
        triggerAtIso: new Date(triggerUtcMs).toISOString(),
        title: `Rescheduled Task: ${task.title}`,
        body: `Starts at ${parsed.data.newScheduledTime} (${duration}m) on ${parsed.data.newDayDate}.`,
        status: 'scheduled',
        attempts: 0,
        actionTaken: 'reschedule',
      });

      // Also enqueue lead reminder if within lead window
      const leadMin = Math.max(5, Math.min(60, prefs.leadMinutes || 15));
      const leadHHMM = minutesToHHMM(Math.max(0, hhmmToMinutes(parsed.data.newScheduledTime) - leadMin));
      const leadMs = zonedDateTimeToUtcMs(parsed.data.newDayDate, leadHHMM, tz);
      if (leadMs > Date.now() && isValidHHMM(leadHHMM) && isValidDateStr(parsed.data.newDayDate)) {
        const leadKey = `${getAuthUser(req).uid}::${task.id}::rev${nextRev}::upcoming_reminder::${parsed.data.newDayDate}::${leadHHMM}`;
        await store.createOrUpdateQueueItem(getAuthUser(req), {
          id: makeQueueDocId(leadKey),
          ownerId: getAuthUser(req).uid,
          taskId: task.id,
          taskTitle: task.title,
          type: 'upcoming_reminder',
          idempotencyKey: leadKey,
          scheduleRevision: nextRev,
          dayDate: parsed.data.newDayDate,
          scheduledTime: leadHHMM,
          triggerAtIso: new Date(leadMs).toISOString(),
          title: `Upcoming in ${leadMin}m: ${task.title}`,
          body: `Rescheduled session begins at ${parsed.data.newScheduledTime}.`,
          status: 'scheduled',
          attempts: 0,
        });
      }

      res.json({
        task: {
          ...task,
          dayDate: parsed.data.newDayDate,
          monthKey: parsed.data.newDayDate.slice(0, 7),
          scheduledTime: parsed.data.newScheduledTime,
          timeBlock: nextBlock,
          estimatedMinutes: duration,
          scheduleRevision: nextRev,
        },
        scheduleRevision: nextRev,
        cancelledOldNotifications: cancelledOld,
        newReminder,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to reschedule task.',
        code: 'server_error',
      });
    }
  });

  // Notification dismissed/closed handler (called from Service Worker with HMAC actionToken or Firebase Bearer)
  router.post('/dismissed', async (req, res) => {
    const parsed = dismissedActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'notificationId is required.', code: 'bad_request' });
      return;
    }

    let ownerAuthUser: AuthenticatedFirebaseUser | null = null;
    const authHeader = req.header('authorization') || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (bearerMatch?.[1]) {
      try {
        const verifier = deps.tokenVerifier ?? verifyFirebaseIdToken;
        ownerAuthUser = await verifier(bearerMatch[1]);
      } catch {
        res.status(401).json({ error: 'Invalid authentication token.', code: 'unauthorized' });
        return;
      }
    } else if (parsed.data.actionToken) {
      const verified = verifyNotificationActionToken(parsed.data.actionToken, {
        notificationId: parsed.data.notificationId,
        taskId: parsed.data.taskId,
      });
      if (!verified.valid) {
        res.status(401).json({ error: verified.reason, code: 'unauthorized' });
        return;
      }
      ownerAuthUser = {
        uid: verified.payload.ownerId,
        email: '',
        emailVerified: true,
        idToken: '',
      };
    }

    if (!ownerAuthUser) {
      res.status(401).json({
        error: 'Authentication or valid actionToken required.',
        code: 'unauthorized',
      });
      return;
    }

    try {
      const ntf = await store.getNotificationById(ownerAuthUser, parsed.data.notificationId);
      if (!ntf) {
        res.status(404).json({ error: 'Notification not found.', code: 'not_found' });
        return;
      }

      const nextDismissalCount = (ntf.dismissalCount ?? 0) + 1;

      if (parsed.data.permanent === true) {
        await store.createOrUpdateQueueItem(ownerAuthUser, {
          ...ntf,
          permanentlyDismissed: true,
          actionTaken: 'dismiss_permanently',
          dismissalCount: nextDismissalCount,
          status: 'cancelled',
          suppressedReason: 'Dismissed permanently by user.',
        });
        res.json({
          ok: true,
          permanentlyDismissed: true,
          retryScheduled: false,
        });
        return;
      }

      const prefs = await store.getPreferences(ownerAuthUser);
      const task = ntf.taskId ? await store.getTask(ownerAuthUser, ntf.taskId) : null;
      const suppCtx = await store.getSuppressionContext(ownerAuthUser.uid);

      const evalRes = evaluateDismissalRetry({
        notification: ntf,
        task,
        preferences: prefs,
        classSessions: suppCtx.classSessions,
        sleepSchedules: suppCtx.sleepSchedules,
        sleepOverrides: suppCtx.sleepOverrides,
      });

      await store.createOrUpdateQueueItem(ownerAuthUser, {
        ...ntf,
        dismissalCount: nextDismissalCount,
        ...(!evalRes.allowed && evalRes.suppressedReason
          ? { suppressedReason: evalRes.suppressedReason }
          : {}),
      });

      if (!evalRes.allowed || !evalRes.retryAtIso || !evalRes.triggerDate || !evalRes.triggerHHMM) {
        res.json({
          ok: true,
          permanentlyDismissed: false,
          retryScheduled: false,
          suppressedReason: evalRes.suppressedReason,
        });
        return;
      }

      const rootId = ntf.rootNotificationId || ntf.id;
      const retryKey = `${ownerAuthUser.uid}::${ntf.taskId}::rev${ntf.scheduleRevision}::retry::${rootId}::${evalRes.retryAttempt}`;
      const createdRetry = await store.createOrUpdateQueueItem(ownerAuthUser, {
        id: makeQueueDocId(retryKey),
        ownerId: ownerAuthUser.uid,
        taskId: ntf.taskId,
        taskTitle: ntf.taskTitle,
        type: ntf.type,
        idempotencyKey: retryKey,
        scheduleRevision: ntf.scheduleRevision,
        dayDate: evalRes.triggerDate,
        scheduledTime: evalRes.triggerHHMM,
        triggerAtIso: evalRes.retryAtIso,
        title: `Follow-up: ${ntf.taskTitle}`.slice(0, 120),
        body: ntf.body,
        status: 'scheduled',
        attempts: 0,
        retryAttempt: evalRes.retryAttempt,
        rootNotificationId: rootId,
      });

      res.json({
        ok: true,
        permanentlyDismissed: false,
        retryScheduled: true,
        retryAttempt: evalRes.retryAttempt,
        retryAtIso: evalRes.retryAtIso,
        retryNotificationId: createdRetry.id,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to process notification dismissal.',
        code: 'server_error',
      });
    }
  });

  // Trigger due notifications for every user: a cron worker with the
  // x-cron-secret header or, outside production only, any signed-in user.
  // It obeys the same deployment gate as the background dispatcher.
  router.post('/process-due', async (req, res) => {
    const configuredSecret = String(process.env.NOTIFICATION_CRON_SECRET || '').trim();
    const headerSecret = String(req.header('x-cron-secret') || '').trim();
    let scope: 'all' | 'user_trigger';

    if (configuredSecret && headerSecret && secretsMatch(headerSecret, configuredSecret)) {
      scope = 'all';
    } else if (isProduction) {
      // A signed-in user must never be able to start dispatch for every user
      // (or a second dispatcher beside the gated one) in production.
      res.status(401).json({ error: 'A valid cron secret is required.', code: 'unauthorized' });
      return;
    } else {
      const authHeader = req.header('authorization') || '';
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (!match?.[1]) {
        res.status(401).json({ error: 'Authentication or valid cron secret required.', code: 'unauthorized' });
        return;
      }
      try {
        const verifier = deps.tokenVerifier ?? verifyFirebaseIdToken;
        await verifier(match[1]);
      } catch {
        res.status(401).json({ error: 'Invalid authentication token.', code: 'unauthorized' });
        return;
      }
      scope = 'user_trigger';
    }

    if (!isDispatchEnabled()) {
      res.status(503).json({
        error: 'Notification dispatch is disabled on this deployment.',
        code: 'dispatch_disabled',
      });
      return;
    }

    try {
      const result = await runDueProcessor();
      res.json({ status: 'ok', scope, ...result });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to process due notifications.',
        code: 'server_error',
      });
    }
  });

  return { router, store, runDueProcessor };
}
