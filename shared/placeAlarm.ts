export type PlaceAlarmTriggerType = 'ENTER' | 'EXIT' | 'ENTER_AND_EXIT';

export type PlaceAlarmRepeatMode = 'ONCE' | 'EVERY_ENTRY' | 'SELECTED_DAYS';

export type PlaceAlarmCompletionBehavior = 'disable_alarm' | 'keep_active' | 'delete_alarm';

export type LocationPermissionState =
  | 'not_requested'
  | 'granted_while_using'
  | 'granted_always'
  | 'denied'
  | 'permanently_denied'
  | 'location_services_disabled';

export type GeofencePresenceState = 'inside' | 'outside' | 'unknown';

export type PlatformGeofenceRuntime = 'web_pwa' | 'capacitor_ios' | 'capacitor_android';

export interface PlatformGeofenceCapability {
  runtime: PlatformGeofenceRuntime;
  supportsForegroundWatch: boolean;
  supportsClosedAppBackgroundGeofencing: boolean;
  supportsManualCheckIn: boolean;
  requiresNativeLocationPlugin: boolean;
  maxRecommendedGeofences: number;
  honestSummary: string;
}

export interface PlaceAlarmTriggeredLocationSnapshot {
  locationName: string;
  distanceMeters: number;
  eventType: 'ENTER' | 'EXIT';
}

export interface PlaceAlarm {
  id: string;
  alarmId: string;
  userId: string;
  linkedTaskId?: string;
  title: string;
  description?: string;
  locationName: string;
  formattedAddress?: string;
  placeId?: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  triggerType: PlaceAlarmTriggerType;
  repeatMode: PlaceAlarmRepeatMode;
  selectedDays: number[]; // 0 (Sun) - 6 (Sat)
  active: boolean;
  taskCompletionBehavior: PlaceAlarmCompletionBehavior;
  createdAtIso: string;
  updatedAtIso: string;
  lastTriggeredAtIso?: string;
  lastTriggeredLocation?: PlaceAlarmTriggeredLocationSnapshot;
  lastPresenceState?: GeofencePresenceState;
  notificationCooldown: number; // seconds
  timezone: string; // e.g. 'Asia/Dhaka'
  snoozedUntilIso?: string;
  snoozeKey?: string;
}

export interface PlaceAlarmEvent {
  id: string;
  alarmId: string;
  userId: string;
  linkedTaskId?: string;
  alarmTitle: string;
  locationName: string;
  transition: 'ENTER' | 'EXIT';
  distanceMeters: number;
  accuracyMeters: number;
  occurredAtIso: string;
  deliveredPush: boolean;
  groupKey?: string;
  actionTaken?: 'start' | 'complete' | 'snooze' | 'dismiss';
  createdAtIso: string;
}

export interface PlaceAlarmTaskSnapshot {
  id: string;
  title: string;
  description?: string;
  priority?: 'critical' | 'high' | 'medium' | 'low';
  isDone?: boolean;
  status?: string;
  dayDate?: string;
  scheduledTime?: string;
  estimatedMinutes?: number;
  targetId?: string;
  paused?: boolean;
}

export interface GeofencePositionReading {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  occurredAtIso?: string;
}

export interface GeofenceTriggeredAlarmItem {
  alarm: PlaceAlarm;
  linkedTask?: PlaceAlarmTaskSnapshot;
  transition: 'ENTER' | 'EXIT';
  distanceMeters: number;
  accuracyMeters: number;
  shouldDisableAfterTrigger: boolean;
  displayTitle: string;
  displayDescription: string;
  priority?: 'critical' | 'high' | 'medium' | 'low';
}

export interface GroupedPlaceAlarmTrigger {
  groupKey: string;
  locationName: string;
  transition: 'ENTER' | 'EXIT';
  centerLatitude: number;
  centerLongitude: number;
  occurredAtIso: string;
  notificationTitle: string;
  notificationBody: string;
  items: GeofenceTriggeredAlarmItem[];
}

export interface GeofenceSuppressedAlarm {
  alarmId: string;
  reason:
    | 'inactive'
    | 'snoozed'
    | 'linked_task_inactive'
    | 'day_not_selected'
    | 'cooldown_active'
    | 'trigger_type_mismatch'
    | 'no_transition'
    | 'hysteresis_hold';
  nextPresenceState: GeofencePresenceState;
  distanceMeters: number;
}

export interface GeofenceEvaluationResult {
  rejectedReading: boolean;
  rejectionReason?: 'invalid_coordinates' | 'low_gps_accuracy';
  occurredAtIso: string;
  nextPresenceByAlarmId: Record<string, GeofencePresenceState>;
  triggeredItems: GeofenceTriggeredAlarmItem[];
  groupedTriggers: GroupedPlaceAlarmTrigger[];
  suppressed: GeofenceSuppressedAlarm[];
}

export const PLACE_ALARM_LIMITS = {
  MIN_RADIUS_METERS: 50,
  MAX_RADIUS_METERS: 50000,
  DEFAULT_RADIUS_METERS: 250,
  MIN_COOLDOWN_SECONDS: 30,
  MAX_COOLDOWN_SECONDS: 86400,
  DEFAULT_COOLDOWN_SECONDS: 300,
  DEFAULT_MAX_ACCURACY_METERS: 120,
  DEFAULT_TIMEZONE: 'Asia/Dhaka',
  TITLE_MAX: 160,
  DESCRIPTION_MAX: 600,
  LOCATION_NAME_MAX: 120,
  FORMATTED_ADDRESS_MAX: 260,
} as const;

export const RADIUS_PRESETS_METERS = [100, 250, 500, 1000] as const;

const EARTH_RADIUS_METERS = 6371000;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function isValidLatitude(lat: number): boolean {
  return typeof lat === 'number' && Number.isFinite(lat) && lat >= -90 && lat <= 90;
}

export function isValidLongitude(lng: number): boolean {
  return typeof lng === 'number' && Number.isFinite(lng) && lng >= -180 && lng <= 180;
}

export function clampRadiusMeters(radius: number): number {
  if (!Number.isFinite(radius)) return PLACE_ALARM_LIMITS.DEFAULT_RADIUS_METERS;
  return Math.min(
    PLACE_ALARM_LIMITS.MAX_RADIUS_METERS,
    Math.max(PLACE_ALARM_LIMITS.MIN_RADIUS_METERS, Math.round(radius))
  );
}

export function clampCooldownSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return PLACE_ALARM_LIMITS.DEFAULT_COOLDOWN_SECONDS;
  return Math.min(
    PLACE_ALARM_LIMITS.MAX_COOLDOWN_SECONDS,
    Math.max(PLACE_ALARM_LIMITS.MIN_COOLDOWN_SECONDS, Math.round(seconds))
  );
}

/**
 * Computes great-circle distance between two WGS84 coordinates in meters using Haversine.
 */
export function calculateDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const rLat1 = toRadians(lat1);
  const rLat2 = toRadians(lat2);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

const WEEKDAY_MAP: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

export function getZonedWeekday(
  date: Date,
  timezone: string = PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE
): number {
  try {
    const shortName = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE,
      weekday: 'short',
    })
      .format(date)
      .slice(0, 3)
      .toLowerCase();
    return WEEKDAY_MAP[shortName] ?? date.getUTCDay();
  } catch {
    return date.getUTCDay();
  }
}

export function isLinkedTaskInactive(
  alarm: Pick<PlaceAlarm, 'linkedTaskId'>,
  tasksById: Record<string, PlaceAlarmTaskSnapshot | undefined>
): { inactive: boolean; task?: PlaceAlarmTaskSnapshot } {
  if (!alarm.linkedTaskId) {
    return { inactive: false, task: undefined };
  }
  const task = tasksById[alarm.linkedTaskId];
  if (!task) {
    // Task deleted or not present -> stop triggering safely
    return { inactive: true, task: undefined };
  }
  const status = String(task.status || '').toLowerCase();
  if (task.isDone || status === 'done' || status === 'cancelled' || status === 'paused' || task.paused) {
    return { inactive: true, task };
  }
  return { inactive: false, task };
}

/**
 * Computes hysteresis buffer in meters to suppress GPS jitter flapping right at the boundary.
 */
export function getHysteresisBufferMeters(radiusMeters: number, overrideMeters?: number): number {
  if (typeof overrideMeters === 'number' && Number.isFinite(overrideMeters) && overrideMeters >= 0) {
    return overrideMeters;
  }
  return Math.min(35, Math.max(10, Math.round(radiusMeters * 0.12)));
}

function triggerMatchesTransition(
  triggerType: PlaceAlarmTriggerType,
  transition: 'ENTER' | 'EXIT'
): boolean {
  if (triggerType === 'ENTER_AND_EXIT') return true;
  return triggerType === transition;
}

export function evaluateGeofences(params: {
  alarms: PlaceAlarm[];
  tasksById?: Record<string, PlaceAlarmTaskSnapshot | undefined>;
  position: GeofencePositionReading;
  previousPresenceByAlarmId?: Record<string, GeofencePresenceState>;
  maxAccuracyMeters?: number;
  hysteresisMeters?: number;
}): GeofenceEvaluationResult {
  const {
    alarms,
    tasksById = {},
    position,
    previousPresenceByAlarmId = {},
    maxAccuracyMeters = PLACE_ALARM_LIMITS.DEFAULT_MAX_ACCURACY_METERS,
    hysteresisMeters,
  } = params;

  const occurredAtDate = position.occurredAtIso ? new Date(position.occurredAtIso) : new Date();
  const occurredAtMs = Number.isNaN(occurredAtDate.getTime()) ? Date.now() : occurredAtDate.getTime();
  const occurredAtIso = new Date(occurredAtMs).toISOString();

  if (!isValidLatitude(position.latitude) || !isValidLongitude(position.longitude)) {
    return {
      rejectedReading: true,
      rejectionReason: 'invalid_coordinates',
      occurredAtIso,
      nextPresenceByAlarmId: { ...previousPresenceByAlarmId },
      triggeredItems: [],
      groupedTriggers: [],
      suppressed: [],
    };
  }

  if (
    typeof position.accuracyMeters !== 'number' ||
    !Number.isFinite(position.accuracyMeters) ||
    position.accuracyMeters < 0 ||
    position.accuracyMeters > maxAccuracyMeters
  ) {
    return {
      rejectedReading: true,
      rejectionReason: 'low_gps_accuracy',
      occurredAtIso,
      nextPresenceByAlarmId: { ...previousPresenceByAlarmId },
      triggeredItems: [],
      groupedTriggers: [],
      suppressed: [],
    };
  }

  const nextPresenceByAlarmId: Record<string, GeofencePresenceState> = {
    ...previousPresenceByAlarmId,
  };
  const triggeredItems: GeofenceTriggeredAlarmItem[] = [];
  const suppressed: GeofenceSuppressedAlarm[] = [];

  for (const alarm of alarms) {
    const prevState: GeofencePresenceState =
      previousPresenceByAlarmId[alarm.id] ?? alarm.lastPresenceState ?? 'unknown';
    const distance = Math.round(
      calculateDistanceMeters(
        position.latitude,
        position.longitude,
        alarm.latitude,
        alarm.longitude
      )
    );
    const radius = clampRadiusMeters(alarm.radiusMeters);
    const buffer = getHysteresisBufferMeters(radius, hysteresisMeters);

    let nextState: GeofencePresenceState;
    let heldByHysteresis = false;

    if (prevState === 'inside') {
      if (distance > radius + buffer) {
        nextState = 'outside';
      } else {
        nextState = 'inside';
        if (distance > radius) {
          heldByHysteresis = true;
        }
      }
    } else if (prevState === 'outside') {
      // Require clear entry inside boundary (within radius; if very close to edge, require small hysteresis margin only when accuracy is weak)
      const entryThreshold =
        position.accuracyMeters > 40 ? Math.max(20, radius - Math.min(buffer, radius * 0.1)) : radius;
      if (distance <= entryThreshold) {
        nextState = 'inside';
      } else {
        nextState = 'outside';
      }
    } else {
      // Unknown initial presence
      nextState = distance <= radius ? 'inside' : 'outside';
    }

    nextPresenceByAlarmId[alarm.id] = nextState;

    if (!alarm.active) {
      suppressed.push({
        alarmId: alarm.id,
        reason: 'inactive',
        nextPresenceState: nextState,
        distanceMeters: distance,
      });
      continue;
    }

    const { inactive, task } = isLinkedTaskInactive(alarm, tasksById);
    if (inactive) {
      suppressed.push({
        alarmId: alarm.id,
        reason: 'linked_task_inactive',
        nextPresenceState: nextState,
        distanceMeters: distance,
      });
      continue;
    }

    if (alarm.snoozedUntilIso) {
      const snoozeMs = Date.parse(alarm.snoozedUntilIso);
      if (Number.isFinite(snoozeMs) && snoozeMs > occurredAtMs) {
        suppressed.push({
          alarmId: alarm.id,
          reason: 'snoozed',
          nextPresenceState: nextState,
          distanceMeters: distance,
        });
        continue;
      }
    }

    if (alarm.repeatMode === 'SELECTED_DAYS') {
      const weekday = getZonedWeekday(new Date(occurredAtMs), alarm.timezone);
      if (!Array.isArray(alarm.selectedDays) || !alarm.selectedDays.includes(weekday)) {
        suppressed.push({
          alarmId: alarm.id,
          reason: 'day_not_selected',
          nextPresenceState: nextState,
          distanceMeters: distance,
        });
        continue;
      }
    }

    // Transition detection
    let transition: 'ENTER' | 'EXIT' | null = null;
    if ((prevState === 'outside' || prevState === 'unknown') && nextState === 'inside') {
      transition = 'ENTER';
    } else if (prevState === 'inside' && nextState === 'outside') {
      transition = 'EXIT';
    }

    if (!transition) {
      suppressed.push({
        alarmId: alarm.id,
        reason: heldByHysteresis ? 'hysteresis_hold' : 'no_transition',
        nextPresenceState: nextState,
        distanceMeters: distance,
      });
      continue;
    }

    if (!triggerMatchesTransition(alarm.triggerType, transition)) {
      suppressed.push({
        alarmId: alarm.id,
        reason: 'trigger_type_mismatch',
        nextPresenceState: nextState,
        distanceMeters: distance,
      });
      continue;
    }

    const cooldownSec = clampCooldownSeconds(alarm.notificationCooldown);
    if (alarm.lastTriggeredAtIso) {
      const lastMs = Date.parse(alarm.lastTriggeredAtIso);
      if (Number.isFinite(lastMs) && occurredAtMs - lastMs < cooldownSec * 1000) {
        suppressed.push({
          alarmId: alarm.id,
          reason: 'cooldown_active',
          nextPresenceState: nextState,
          distanceMeters: distance,
        });
        continue;
      }
    }

    const displayTitle = task?.title?.trim() ? task.title.trim() : alarm.title;
    const displayDescription =
      alarm.description?.trim() || task?.description?.trim() || '';

    triggeredItems.push({
      alarm,
      linkedTask: task,
      transition,
      distanceMeters: distance,
      accuracyMeters: Math.round(position.accuracyMeters),
      shouldDisableAfterTrigger: alarm.repeatMode === 'ONCE',
      displayTitle,
      displayDescription,
      priority: task?.priority,
    });
  }

  const groupedTriggers = groupTriggeredAlarms(triggeredItems, occurredAtIso);

  return {
    rejectedReading: false,
    occurredAtIso,
    nextPresenceByAlarmId,
    triggeredItems,
    groupedTriggers,
    suppressed,
  };
}

/**
 * Clusters triggered alarms that share the same or overlapping geographical zones
 * and same transition direction so users receive one grouped reminder instead of N overlapping alerts.
 */
export function groupTriggeredAlarms(
  triggeredItems: GeofenceTriggeredAlarmItem[],
  occurredAtIso: string
): GroupedPlaceAlarmTrigger[] {
  if (triggeredItems.length === 0) return [];

  const clusters: Array<{
    transition: 'ENTER' | 'EXIT';
    items: GeofenceTriggeredAlarmItem[];
  }> = [];

  for (const item of triggeredItems) {
    let matchedCluster: (typeof clusters)[number] | undefined;

    for (const cluster of clusters) {
      if (cluster.transition !== item.transition) continue;
      const anchor = cluster.items[0];
      const samePlaceId =
        Boolean(item.alarm.placeId) &&
        Boolean(anchor.alarm.placeId) &&
        item.alarm.placeId === anchor.alarm.placeId;
      const distBetweenCenters = calculateDistanceMeters(
        item.alarm.latitude,
        item.alarm.longitude,
        anchor.alarm.latitude,
        anchor.alarm.longitude
      );
      const overlapThreshold = Math.max(
        clampRadiusMeters(item.alarm.radiusMeters),
        clampRadiusMeters(anchor.alarm.radiusMeters),
        120
      );

      if (samePlaceId || distBetweenCenters <= overlapThreshold) {
        matchedCluster = cluster;
        break;
      }
    }

    if (matchedCluster) {
      matchedCluster.items.push(item);
    } else {
      clusters.push({ transition: item.transition, items: [item] });
    }
  }

  return clusters.map((cluster) => {
    const first = cluster.items[0];
    const locationName = first.alarm.locationName;
    const actionVerb = cluster.transition === 'ENTER' ? 'Arrived at' : 'Leaving';
    const avgLat =
      cluster.items.reduce((s, it) => s + it.alarm.latitude, 0) / cluster.items.length;
    const avgLng =
      cluster.items.reduce((s, it) => s + it.alarm.longitude, 0) / cluster.items.length;

    const sortedIds = cluster.items
      .map((i) => i.alarm.id)
      .sort()
      .join('_');
    const groupKey = `grp_${cluster.transition.toLowerCase()}_${sortedIds.slice(0, 64)}`;

    if (cluster.items.length === 1) {
      return {
        groupKey,
        locationName,
        transition: cluster.transition,
        centerLatitude: avgLat,
        centerLongitude: avgLng,
        occurredAtIso,
        notificationTitle: `${actionVerb} ${locationName}`,
        notificationBody: `${first.displayTitle}${first.displayDescription ? ` — ${first.displayDescription}` : ''}`.slice(0, 220),
        items: cluster.items,
      };
    }

    const titlesPreview = cluster.items
      .slice(0, 3)
      .map((i) => i.displayTitle)
      .join(', ');
    const moreCount = cluster.items.length > 3 ? ` +${cluster.items.length - 3} more` : '';

    return {
      groupKey,
      locationName,
      transition: cluster.transition,
      centerLatitude: avgLat,
      centerLongitude: avgLng,
      occurredAtIso,
      notificationTitle: `${actionVerb} ${locationName} (${cluster.items.length} reminders)`,
      notificationBody: `${titlesPreview}${moreCount}`.slice(0, 220),
      items: cluster.items,
    };
  });
}

export function formatPlaceAlarmRuleSummary(alarm: Pick<
  PlaceAlarm,
  'triggerType' | 'repeatMode' | 'selectedDays' | 'radiusMeters'
>): string {
  const triggerLabel =
    alarm.triggerType === 'ENTER'
      ? 'On entry'
      : alarm.triggerType === 'EXIT'
      ? 'On exit'
      : 'Entry & exit';

  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let repeatLabel = 'Every visit';
  if (alarm.repeatMode === 'ONCE') {
    repeatLabel = 'Once';
  } else if (alarm.repeatMode === 'SELECTED_DAYS') {
    const names = (alarm.selectedDays || [])
      .filter((d) => d >= 0 && d <= 6)
      .sort((a, b) => a - b)
      .map((d) => dayNames[d]);
    repeatLabel = names.length > 0 ? names.join(', ') : 'Selected days';
  }

  const radiusStr =
    alarm.radiusMeters >= 1000
      ? `${(alarm.radiusMeters / 1000).toFixed(alarm.radiusMeters % 1000 === 0 ? 0 : 1)}km`
      : `${alarm.radiusMeters}m`;

  return `${triggerLabel} · ${radiusStr} · ${repeatLabel}`;
}
