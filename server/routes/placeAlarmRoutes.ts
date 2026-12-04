import crypto from 'crypto';
import express, { type Router } from 'express';
import { z } from 'zod';
import {
  clampCooldownSeconds,
  clampRadiusMeters,
  evaluateGeofences,
  isValidLatitude,
  isValidLongitude,
  PLACE_ALARM_LIMITS,
  type PlaceAlarmEvent,
  type PlaceAlarmTaskSnapshot,
} from '../../shared/placeAlarm.ts';
import {
  createFirebaseAuthMiddleware,
  type TokenVerifier,
  verifyFirebaseUserToken,
} from '../integrations/notion/notionAuth.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';
import type { NotificationStore } from '../notifications/notificationStore.ts';
import { defaultWebPushSender, type WebPushSender } from '../notifications/vapidConfig.ts';
import {
  FirestorePlaceAlarmStore,
  type PlaceAlarmStore,
  PlaceAlarmStoreError,
} from '../placeAlarms/placeAlarmStore.ts';

export interface PlaceAlarmRouterDeps {
  tokenVerifier?: TokenVerifier;
  store?: PlaceAlarmStore;
  notificationStore?: NotificationStore;
  webPushSender?: WebPushSender;
  fetchImpl?: typeof fetch;
  geocodingApiKey?: string;
}

const triggerTypeEnum = z.enum(['ENTER', 'EXIT', 'ENTER_AND_EXIT']);
const repeatModeEnum = z.enum(['ONCE', 'EVERY_ENTRY', 'SELECTED_DAYS']);
const completionBehaviorEnum = z.enum(['disable_alarm', 'keep_active', 'delete_alarm']);

const createTaskInlineSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(600).optional(),
  category: z.enum(['reading', 'skills', 'business', 'civic', 'personal', 'health']).optional(),
  priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  estimatedMinutes: z.number().int().min(5).max(720).optional(),
  dayDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  targetId: z.string().max(128).optional(),
  unitLabel: z.string().max(40).optional(),
  plannedUnits: z.number().int().min(1).max(1000).optional(),
});

const createAlarmSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  linkedTaskId: z.string().max(128).optional(),
  createTask: createTaskInlineSchema.optional(),
  title: z.string().trim().min(1).max(PLACE_ALARM_LIMITS.TITLE_MAX),
  description: z.string().trim().max(PLACE_ALARM_LIMITS.DESCRIPTION_MAX).optional(),
  locationName: z.string().trim().min(1).max(PLACE_ALARM_LIMITS.LOCATION_NAME_MAX),
  formattedAddress: z.string().trim().max(PLACE_ALARM_LIMITS.FORMATTED_ADDRESS_MAX).optional(),
  placeId: z.string().trim().max(256).optional(),
  latitude: z.number().refine(isValidLatitude, 'Latitude must be between -90 and 90.'),
  longitude: z.number().refine(isValidLongitude, 'Longitude must be between -180 and 180.'),
  radiusMeters: z
    .number()
    .min(PLACE_ALARM_LIMITS.MIN_RADIUS_METERS)
    .max(PLACE_ALARM_LIMITS.MAX_RADIUS_METERS)
    .default(PLACE_ALARM_LIMITS.DEFAULT_RADIUS_METERS),
  triggerType: triggerTypeEnum.default('ENTER'),
  repeatMode: repeatModeEnum.default('EVERY_ENTRY'),
  selectedDays: z.array(z.number().int().min(0).max(6)).max(7).default([]),
  active: z.boolean().default(true),
  taskCompletionBehavior: completionBehaviorEnum.default('disable_alarm'),
  notificationCooldown: z
    .number()
    .int()
    .min(PLACE_ALARM_LIMITS.MIN_COOLDOWN_SECONDS)
    .max(PLACE_ALARM_LIMITS.MAX_COOLDOWN_SECONDS)
    .default(PLACE_ALARM_LIMITS.DEFAULT_COOLDOWN_SECONDS),
  timezone: z.string().min(2).max(64).default(PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE),
});

const updateAlarmSchema = z.object({
  linkedTaskId: z.string().max(128).optional(),
  title: z.string().trim().min(1).max(PLACE_ALARM_LIMITS.TITLE_MAX).optional(),
  description: z.string().trim().max(PLACE_ALARM_LIMITS.DESCRIPTION_MAX).optional(),
  locationName: z.string().trim().min(1).max(PLACE_ALARM_LIMITS.LOCATION_NAME_MAX).optional(),
  formattedAddress: z.string().trim().max(PLACE_ALARM_LIMITS.FORMATTED_ADDRESS_MAX).optional(),
  placeId: z.string().trim().max(256).optional(),
  latitude: z
    .number()
    .refine(isValidLatitude, 'Latitude must be between -90 and 90.')
    .optional(),
  longitude: z
    .number()
    .refine(isValidLongitude, 'Longitude must be between -180 and 180.')
    .optional(),
  radiusMeters: z
    .number()
    .min(PLACE_ALARM_LIMITS.MIN_RADIUS_METERS)
    .max(PLACE_ALARM_LIMITS.MAX_RADIUS_METERS)
    .optional(),
  triggerType: triggerTypeEnum.optional(),
  repeatMode: repeatModeEnum.optional(),
  selectedDays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  active: z.boolean().optional(),
  taskCompletionBehavior: completionBehaviorEnum.optional(),
  notificationCooldown: z
    .number()
    .int()
    .min(PLACE_ALARM_LIMITS.MIN_COOLDOWN_SECONDS)
    .max(PLACE_ALARM_LIMITS.MAX_COOLDOWN_SECONDS)
    .optional(),
  timezone: z.string().min(2).max(64).optional(),
});

const evaluateSchema = z.object({
  latitude: z.number(),
  longitude: z.number(),
  accuracyMeters: z.number().min(0).max(50000),
  occurredAtIso: z.string().max(64).optional(),
  sendPushNotification: z.boolean().optional(),
  tasksSnapshot: z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        description: z.string().optional(),
        priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
        isDone: z.boolean().optional(),
        status: z.string().optional(),
        dayDate: z.string().optional(),
        scheduledTime: z.string().optional(),
        estimatedMinutes: z.number().optional(),
        targetId: z.string().optional(),
        paused: z.boolean().optional(),
      })
    )
    .optional(),
});

const startActionSchema = z.object({
  alarmId: z.string().min(1).max(128),
  taskId: z.string().max(128).optional(),
  eventId: z.string().max(128).optional(),
});

const completeActionSchema = z.object({
  alarmId: z.string().min(1).max(128),
  taskId: z.string().max(128).optional(),
  eventId: z.string().max(128).optional(),
  confirmed: z.boolean(),
});

const snoozeActionSchema = z.object({
  alarmId: z.string().min(1).max(128),
  minutes: z.number().int().min(1).max(720).default(30),
  eventId: z.string().max(128).optional(),
});

function getAuthUser(req: express.Request): AuthenticatedFirebaseUser {
  return (req as express.Request & { authUser?: AuthenticatedFirebaseUser }).authUser!;
}

function makePlaceEventId(alarmId: string, transition: 'ENTER' | 'EXIT', occurredAtIso: string): string {
  const minuteBucket = occurredAtIso.slice(0, 16);
  const hash = crypto
    .createHash('sha256')
    .update(`${alarmId}:${transition}:${minuteBucket}`)
    .digest('hex')
    .slice(0, 20);
  return `pev_${hash}`;
}

function isQuotaErrorStatus(status: number, bodyText: string): boolean {
  if (status === 429) return true;
  const upper = bodyText.toUpperCase();
  return (
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('OVER_QUERY_LIMIT') ||
    upper.includes('QUOTA')
  );
}

function handleStoreError(res: express.Response, err: unknown, fallbackMessage: string) {
  if (err instanceof PlaceAlarmStoreError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  res.status(500).json({
    error: err instanceof Error ? err.message : fallbackMessage,
    code: 'server_error',
  });
}

export function createPlaceAlarmRouter(deps: PlaceAlarmRouterDeps = {}): {
  router: Router;
  store: PlaceAlarmStore;
} {
  const store =
    deps.store ??
    new FirestorePlaceAlarmStore({
      notificationStore: deps.notificationStore,
    });
  const webPushSender = deps.webPushSender ?? defaultWebPushSender;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const requireAuth = createFirebaseAuthMiddleware(deps.tokenVerifier ?? verifyFirebaseUserToken);

  const resolveGeocodingApiKey = () =>
    (
      deps.geocodingApiKey ??
      process.env.GOOGLE_MAPS_API_KEY ??
      process.env.VITE_GOOGLE_MAPS_API_KEY ??
      ''
    ).trim();

  const router = express.Router();

  router.get('/capabilities', (_req, res) => {
    const mapsJsKey = String(process.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();
    const geocodingKey = resolveGeocodingApiKey();
    res.json({
      status: 'ok',
      mapsJsConfigured: Boolean(mapsJsKey),
      geocodingConfigured: Boolean(geocodingKey),
      timezone: PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE,
    });
  });

  router.get('/', requireAuth, async (req, res) => {
    try {
      const authUser = getAuthUser(req);
      const [alarms, events] = await Promise.all([
        store.listAlarms(authUser),
        store.listEvents(authUser, 100),
      ]);
      res.json({ alarms, events });
    } catch (err) {
      handleStoreError(res, err, 'Failed to load Place Alarms.');
    }
  });

  router.post('/', requireAuth, async (req, res) => {
    const parsed = createAlarmSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid Place Alarm payload.',
        code: 'bad_request',
      });
      return;
    }

    const authUser = getAuthUser(req);
    const data = parsed.data;

    try {
      let linkedTaskId = data.linkedTaskId?.trim() || undefined;
      let createdTask = undefined;

      if (linkedTaskId) {
        const existingTask = await store.verifyTaskExistsForUser(authUser, linkedTaskId);
        if (!existingTask) {
          res.status(404).json({
            error: 'Linked task not found for this account.',
            code: 'not_found',
          });
          return;
        }
      } else if (data.createTask) {
        const todayStr = new Intl.DateTimeFormat('en-CA', {
          timeZone: data.timezone || PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date());

        createdTask = await store.createTaskForAlarm(authUser, {
          ...data.createTask,
          dayDate: data.createTask.dayDate || todayStr,
        });
        linkedTaskId = createdTask.id;
      }

      const alarm = await store.createAlarm(authUser, {
        id: data.id,
        linkedTaskId,
        title: data.title,
        description: data.description,
        locationName: data.locationName,
        formattedAddress: data.formattedAddress,
        placeId: data.placeId,
        latitude: data.latitude,
        longitude: data.longitude,
        radiusMeters: clampRadiusMeters(data.radiusMeters),
        triggerType: data.triggerType,
        repeatMode: data.repeatMode,
        selectedDays: data.selectedDays,
        active: data.active,
        taskCompletionBehavior: data.taskCompletionBehavior,
        notificationCooldown: clampCooldownSeconds(data.notificationCooldown),
        timezone: data.timezone,
      });

      res.status(201).json({
        alarm,
        ...(createdTask ? { createdTask } : {}),
      });
    } catch (err) {
      handleStoreError(res, err, 'Failed to create Place Alarm.');
    }
  });

  router.patch('/:id', requireAuth, async (req, res) => {
    const parsed = updateAlarmSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid Place Alarm update payload.',
        code: 'bad_request',
      });
      return;
    }

    const authUser = getAuthUser(req);
    const data = parsed.data;

    try {
      if (data.linkedTaskId) {
        const existingTask = await store.verifyTaskExistsForUser(authUser, data.linkedTaskId);
        if (!existingTask) {
          res.status(404).json({
            error: 'Linked task not found for this account.',
            code: 'not_found',
          });
          return;
        }
      }

      const alarm = await store.updateAlarm(authUser, req.params.id, data);
      res.json({ alarm });
    } catch (err) {
      handleStoreError(res, err, 'Failed to update Place Alarm.');
    }
  });

  router.delete('/:id', requireAuth, async (req, res) => {
    try {
      const result = await store.deleteAlarm(getAuthUser(req), req.params.id);
      if (!result.deleted) {
        res.status(404).json({ error: 'Place Alarm not found.', code: 'not_found' });
        return;
      }
      res.json({
        deleted: true,
        id: req.params.id,
        deletedEventsCount: result.deletedEventsCount,
      });
    } catch (err) {
      handleStoreError(res, err, 'Failed to delete Place Alarm.');
    }
  });

  router.post('/evaluate', requireAuth, async (req, res) => {
    const parsed = evaluateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid location reading payload.', code: 'bad_request' });
      return;
    }

    const authUser = getAuthUser(req);
    const reading = parsed.data;

    try {
      const alarms = await store.listAlarms(authUser);
      const tasksById: Record<string, PlaceAlarmTaskSnapshot> = await store.getTaskSnapshotMap(authUser);
      for (const snap of reading.tasksSnapshot ?? []) {
        tasksById[snap.id] = snap;
      }

      const evaluation = evaluateGeofences({
        alarms,
        tasksById,
        position: {
          latitude: reading.latitude,
          longitude: reading.longitude,
          accuracyMeters: reading.accuracyMeters,
          occurredAtIso: reading.occurredAtIso,
        },
      });

      if (evaluation.rejectedReading) {
        res.json({ evaluation, createdEvents: [], pushDeliveredCount: 0 });
        return;
      }

      // Persist presence state updates cleanly without storing raw GPS trails
      const triggeredIds = new Set(evaluation.triggeredItems.map((i) => i.alarm.id));
      for (const alarm of alarms) {
        const nextPresence = evaluation.nextPresenceByAlarmId[alarm.id];
        if (!triggeredIds.has(alarm.id) && nextPresence && nextPresence !== alarm.lastPresenceState) {
          await store.updateAlarm(authUser, alarm.id, {
            lastPresenceState: nextPresence,
          });
        }
      }

      const createdEvents: PlaceAlarmEvent[] = [];
      for (const item of evaluation.triggeredItems) {
        const matchedGroup = evaluation.groupedTriggers.find((g) =>
          g.items.some((gi) => gi.alarm.id === item.alarm.id)
        );
        const eventId = makePlaceEventId(item.alarm.id, item.transition, evaluation.occurredAtIso);
        const recorded = await store.recordEvent(authUser, {
          id: eventId,
          alarmId: item.alarm.id,
          userId: authUser.uid,
          ...(item.alarm.linkedTaskId ? { linkedTaskId: item.alarm.linkedTaskId } : {}),
          alarmTitle: item.displayTitle,
          locationName: item.alarm.locationName,
          transition: item.transition,
          distanceMeters: item.distanceMeters,
          accuracyMeters: item.accuracyMeters,
          occurredAtIso: evaluation.occurredAtIso,
          deliveredPush: false,
          ...(matchedGroup ? { groupKey: matchedGroup.groupKey } : {}),
        });
        if (!recorded.deduplicated) {
          createdEvents.push(recorded.event);
        }

        await store.updateAlarm(authUser, item.alarm.id, {
          lastPresenceState: evaluation.nextPresenceByAlarmId[item.alarm.id],
          lastTriggeredAtIso: evaluation.occurredAtIso,
          lastTriggeredLocation: {
            locationName: item.alarm.locationName,
            distanceMeters: item.distanceMeters,
            eventType: item.transition,
          },
          ...(item.shouldDisableAfterTrigger ? { active: false } : {}),
        });
      }

      let pushDeliveredCount = 0;
      if (
        reading.sendPushNotification !== false &&
        evaluation.groupedTriggers.length > 0 &&
        deps.notificationStore
      ) {
        const subs = (await deps.notificationStore.listSubscriptions(authUser)).filter(
          (s) => s.active !== false
        );
        if (subs.length > 0) {
          for (const group of evaluation.groupedTriggers) {
            const firstItem = group.items[0];
            for (const sub of subs) {
              const sendRes = await webPushSender(sub, {
                title: group.notificationTitle,
                body: group.notificationBody,
                taskId: firstItem.alarm.linkedTaskId || '',
                notificationId: group.groupKey,
                type: 'place_alarm_trigger',
                scheduledTime: '',
                url: `/?placeAlarmIds=${encodeURIComponent(group.items.map((i) => i.alarm.id).join(','))}`,
                placeAlarmIds: group.items.map((i) => i.alarm.id),
                placeAlarmGroupKey: group.groupKey,
                locationName: group.locationName,
                transition: group.transition,
              });
              if (sendRes.ok) {
                pushDeliveredCount += 1;
              } else if (sendRes.statusCode === 404 || sendRes.statusCode === 410) {
                await deps.notificationStore.deactivateBackgroundSubscription(sub);
              }
            }
          }
        }
      }

      res.json({
        evaluation,
        createdEvents,
        pushDeliveredCount,
      });
    } catch (err) {
      handleStoreError(res, err, 'Failed to evaluate Place Alarms.');
    }
  });

  router.post('/actions/start', requireAuth, async (req, res) => {
    const parsed = startActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'alarmId is required.', code: 'bad_request' });
      return;
    }

    const authUser = getAuthUser(req);
    try {
      const alarm = await store.getAlarm(authUser, parsed.data.alarmId);
      if (!alarm) {
        res.status(404).json({ error: 'Place Alarm not found.', code: 'not_found' });
        return;
      }

      const taskId = parsed.data.taskId || alarm.linkedTaskId;
      if (parsed.data.eventId) {
        await store.updateEventAction(authUser, parsed.data.eventId, 'start');
      }

      if (!taskId) {
        res.json({
          started: true,
          alarm,
          standalone: true,
        });
        return;
      }

      const started = await store.startTaskForAlarm(authUser, taskId);
      res.json({
        started: true,
        alarm,
        standalone: false,
        ...started,
      });
    } catch (err) {
      handleStoreError(res, err, 'Failed to start Place Alarm task.');
    }
  });

  router.post('/actions/complete', requireAuth, async (req, res) => {
    const parsed = completeActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'alarmId and confirmed flag are required.', code: 'bad_request' });
      return;
    }
    if (!parsed.data.confirmed) {
      res.status(400).json({
        error: 'Explicit user confirmation is required before marking a Place Alarm task complete.',
        code: 'confirmation_required',
      });
      return;
    }

    const authUser = getAuthUser(req);
    try {
      const alarm = await store.getAlarm(authUser, parsed.data.alarmId);
      if (!alarm) {
        res.status(404).json({ error: 'Place Alarm not found.', code: 'not_found' });
        return;
      }

      if (parsed.data.eventId) {
        await store.updateEventAction(authUser, parsed.data.eventId, 'complete');
      }

      const taskId = parsed.data.taskId || alarm.linkedTaskId;
      const completedTask = taskId ? await store.markTaskCompleted(authUser, taskId) : null;

      let alarmAction: 'disabled' | 'deleted' | 'kept_active' = 'kept_active';
      let updatedAlarm = alarm;

      if (alarm.taskCompletionBehavior === 'delete_alarm') {
        await store.deleteAlarm(authUser, alarm.id);
        alarmAction = 'deleted';
      } else if (alarm.taskCompletionBehavior === 'disable_alarm') {
        updatedAlarm = await store.updateAlarm(authUser, alarm.id, { active: false });
        alarmAction = 'disabled';
      }

      res.json({
        completed: true,
        alarmAction,
        alarm: alarmAction === 'deleted' ? null : updatedAlarm,
        task: completedTask,
      });
    } catch (err) {
      handleStoreError(res, err, 'Failed to complete Place Alarm task.');
    }
  });

  router.post('/actions/snooze', requireAuth, async (req, res) => {
    const parsed = snoozeActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'alarmId and valid snooze minutes are required.', code: 'bad_request' });
      return;
    }

    const authUser = getAuthUser(req);
    try {
      const alarm = await store.getAlarm(authUser, parsed.data.alarmId);
      if (!alarm) {
        res.status(404).json({ error: 'Place Alarm not found.', code: 'not_found' });
        return;
      }

      const snoozedUntilIso = new Date(Date.now() + parsed.data.minutes * 60 * 1000).toISOString();
      const snoozeKey = `${alarm.id}:snooze:${snoozedUntilIso.slice(0, 16)}`;

      // Preserves original coordinates, radius, triggerType, and repeatMode
      const updated = await store.updateAlarm(authUser, alarm.id, {
        snoozedUntilIso,
        snoozeKey,
      });

      if (parsed.data.eventId) {
        await store.updateEventAction(authUser, parsed.data.eventId, 'snooze');
      }

      res.json({
        snoozedUntilIso,
        snoozeMinutes: parsed.data.minutes,
        alarm: updated,
      });
    } catch (err) {
      handleStoreError(res, err, 'Failed to snooze Place Alarm.');
    }
  });

  router.get('/geocode', requireAuth, async (req, res) => {
    const address = String(req.query.address || '').trim();
    const regionCode = String(req.query.regionCode || '').trim().toUpperCase();
    if (!address || address.length > 300) {
      res.status(400).json({ error: 'A valid address query is required.', code: 'bad_request' });
      return;
    }

    const apiKey = resolveGeocodingApiKey();
    if (!apiKey) {
      res.status(503).json({
        error: 'Google Maps Geocoding API key is not configured on the server.',
        code: 'geocoding_not_configured',
      });
      return;
    }

    try {
      const encodedAddress = encodeURIComponent(address);
      const url = new URL(`https://geocode.googleapis.com/v4/geocode/address/${encodedAddress}`);
      url.searchParams.set('languageCode', 'en');
      if (/^[A-Z]{2}$/.test(regionCode)) {
        url.searchParams.set('regionCode', regionCode);
      }

      const upstream = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'results.placeId,results.location,results.formattedAddress,results.viewport',
          'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
        },
      });

      const rawText = await upstream.text();
      if (!upstream.ok) {
        if (isQuotaErrorStatus(upstream.status, rawText)) {
          res.status(429).json({
            error: 'Google Maps Geocoding quota exceeded.',
            code: 'RESOURCE_EXHAUSTED',
            quotaExceeded: true,
          });
          return;
        }
        res.status(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502).json({
          error: 'Google Geocoding request failed.',
          code: 'geocoding_upstream_error',
        });
        return;
      }

      const parsedJson = JSON.parse(rawText) as {
        results?: Array<{
          placeId?: string;
          formattedAddress?: string;
          location?: { latitude?: number; longitude?: number };
          viewport?: unknown;
        }>;
      };

      const results = (parsedJson.results ?? [])
        .filter(
          (r) =>
            r.location &&
            isValidLatitude(Number(r.location.latitude)) &&
            isValidLongitude(Number(r.location.longitude))
        )
        .slice(0, 5)
        .map((r) => ({
          placeId: r.placeId || '',
          formattedAddress: r.formattedAddress || address,
          latitude: Number(r.location!.latitude),
          longitude: Number(r.location!.longitude),
          viewport: r.viewport,
        }));

      res.json({ results });
    } catch {
      res.status(502).json({
        error: 'Unable to reach Google Geocoding service.',
        code: 'geocoding_network_error',
      });
    }
  });

  router.get('/reverse-geocode', requireAuth, async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!isValidLatitude(lat) || !isValidLongitude(lng)) {
      res.status(400).json({
        error: 'Valid numeric lat (-90..90) and lng (-180..180) parameters are required.',
        code: 'bad_request',
      });
      return;
    }

    const apiKey = resolveGeocodingApiKey();
    if (!apiKey) {
      res.status(503).json({
        error: 'Google Maps Geocoding API key is not configured on the server.',
        code: 'geocoding_not_configured',
      });
      return;
    }

    try {
      const url = new URL('https://geocode.googleapis.com/v4/geocode/location');
      url.searchParams.append('location.latitude', String(lat));
      url.searchParams.append('location.longitude', String(lng));
      url.searchParams.append('languageCode', 'en');

      const upstream = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'results.placeId,results.formattedAddress,results.addressComponents',
          'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
        },
      });

      const rawText = await upstream.text();
      if (!upstream.ok) {
        if (isQuotaErrorStatus(upstream.status, rawText)) {
          res.status(429).json({
            error: 'Google Maps Reverse Geocoding quota exceeded.',
            code: 'RESOURCE_EXHAUSTED',
            quotaExceeded: true,
          });
          return;
        }
        res.status(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502).json({
          error: 'Google Reverse Geocoding request failed.',
          code: 'geocoding_upstream_error',
        });
        return;
      }

      const parsedJson = JSON.parse(rawText) as {
        results?: Array<{
          placeId?: string;
          formattedAddress?: string;
          addressComponents?: Array<{ longText?: string; shortText?: string; types?: string[] }>;
        }>;
      };

      const first = parsedJson.results?.[0];
      res.json({
        placeId: first?.placeId || '',
        formattedAddress: first?.formattedAddress || '',
        suggestedName:
          first?.addressComponents?.find((c) =>
            c.types?.some((t) =>
              t === 'point_of_interest' || t === 'establishment' || t === 'premise' || t === 'sublocality_level_1' || t === 'route'
            )
          )?.longText ||
          first?.formattedAddress?.split(',')[0]?.trim() ||
          '',
      });
    } catch {
      res.status(502).json({
        error: 'Unable to reach Google Reverse Geocoding service.',
        code: 'geocoding_network_error',
      });
    }
  });

  return { router, store };
}
