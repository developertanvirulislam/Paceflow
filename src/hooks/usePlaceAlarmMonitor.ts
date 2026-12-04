import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  evaluateGeofences,
  type GeofencePresenceState,
  type GroupedPlaceAlarmTrigger,
  type LocationPermissionState,
  type PlaceAlarm,
  type PlaceAlarmTaskSnapshot,
  type PlatformGeofenceCapability,
} from '../../shared/placeAlarm';
import type { DailyTask } from '../types';
import {
  detectPlatformGeofenceCapability,
  mapGeolocationErrorToPermissionState,
  queryLocationPermissionState,
  requestCurrentBrowserPosition,
} from '../services/geofencePlatform';
import { playAlarmChime } from '../utils/alarmUtils';

interface UsePlaceAlarmMonitorParams {
  placeAlarms: PlaceAlarm[];
  tasks: DailyTask[];
  onPersistEvaluation: (
    evaluation: ReturnType<typeof evaluateGeofences>,
    deliveredPush?: boolean
  ) => Promise<void>;
}

const FOREGROUND_OPT_IN_KEY = 'paceflow_place_foreground_watch';

export function usePlaceAlarmMonitor({
  placeAlarms,
  tasks,
  onPersistEvaluation,
}: UsePlaceAlarmMonitorParams) {
  const capability: PlatformGeofenceCapability = useMemo(
    () => detectPlatformGeofenceCapability(),
    []
  );

  const [permissionState, setPermissionState] = useState<LocationPermissionState>('not_requested');
  const [foregroundWatchEnabled, setForegroundWatchEnabled] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem(FOREGROUND_OPT_IN_KEY) === 'true';
  });
  const [isMonitoring, setIsMonitoring] = useState(false);
  const [checkingNow, setCheckingNow] = useState(false);
  const [lastCheckTimeIso, setLastCheckTimeIso] = useState<string | null>(null);
  const [lastAccuracyMeters, setLastAccuracyMeters] = useState<number | null>(null);
  const [monitorError, setMonitorError] = useState<string | null>(null);
  const [activeTriggerQueue, setActiveTriggerQueue] = useState<GroupedPlaceAlarmTrigger[]>([]);

  // Local high-frequency presence cache to avoid duplicate transition fires before Firestore snapshot catches up
  const localPresenceRef = useRef<Record<string, GeofencePresenceState>>({});
  const alarmsRef = useRef(placeAlarms);
  const tasksRef = useRef(tasks);
  const persistRef = useRef(onPersistEvaluation);

  useEffect(() => {
    alarmsRef.current = placeAlarms;
  }, [placeAlarms]);

  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);

  useEffect(() => {
    persistRef.current = onPersistEvaluation;
  }, [onPersistEvaluation]);

  const refreshPermissionState = useCallback(async () => {
    const next = await queryLocationPermissionState();
    setPermissionState(next);
    return next;
  }, []);

  useEffect(() => {
    void refreshPermissionState();
  }, [refreshPermissionState]);

  const tasksById = useMemo(() => {
    const map: Record<string, PlaceAlarmTaskSnapshot> = {};
    for (const t of tasks) {
      map[t.id] = {
        id: t.id,
        title: t.title,
        description: t.description,
        priority: t.priority,
        isDone: t.isDone,
        status: t.status,
        dayDate: t.dayDate,
        scheduledTime: t.scheduledTime,
        estimatedMinutes: t.estimatedMinutes,
        targetId: t.targetId,
      };
    }
    return map;
  }, [tasks]);

  const processReading = useCallback(
    async (latitude: number, longitude: number, accuracyMeters: number) => {
      const occurredAtIso = new Date().toISOString();
      setLastCheckTimeIso(occurredAtIso);
      setLastAccuracyMeters(Math.round(accuracyMeters));

      const taskMap: Record<string, PlaceAlarmTaskSnapshot> = {};
      for (const t of tasksRef.current) {
        taskMap[t.id] = {
          id: t.id,
          title: t.title,
          description: t.description,
          priority: t.priority,
          isDone: t.isDone,
          status: t.status,
          dayDate: t.dayDate,
          scheduledTime: t.scheduledTime,
          estimatedMinutes: t.estimatedMinutes,
          targetId: t.targetId,
        };
      }

      const evaluation = evaluateGeofences({
        alarms: alarmsRef.current,
        tasksById: taskMap,
        position: {
          latitude,
          longitude,
          accuracyMeters,
          occurredAtIso,
        },
        previousPresenceByAlarmId: localPresenceRef.current,
      });

      if (evaluation.rejectedReading) {
        if (evaluation.rejectionReason === 'low_gps_accuracy') {
          setMonitorError(
            `Ignored low-accuracy GPS reading (${Math.round(accuracyMeters)}m accuracy). Waiting for stronger signal.`
          );
        }
        return evaluation;
      }

      setMonitorError(null);
      localPresenceRef.current = {
        ...localPresenceRef.current,
        ...evaluation.nextPresenceByAlarmId,
      };

      let deliveredOsNotification = false;
      if (evaluation.groupedTriggers.length > 0) {
        playAlarmChime();

        if (
          typeof window !== 'undefined' &&
          'Notification' in window &&
          Notification.permission === 'granted'
        ) {
          for (const group of evaluation.groupedTriggers) {
            try {
              const n = new Notification(group.notificationTitle, {
                body: group.notificationBody,
                icon: '/pwa-192x192.png',
                tag: `paceflow-place-${group.groupKey}`,
              });
              n.onclick = () => {
                window.focus();
                n.close();
              };
              deliveredOsNotification = true;
            } catch {
              // In-app trigger modal always opens
            }
          }
        }

        setActiveTriggerQueue((prev) => {
          const existingKeys = new Set(prev.map((g) => g.groupKey));
          const additions = evaluation.groupedTriggers.filter((g) => !existingKeys.has(g.groupKey));
          return [...prev, ...additions];
        });
      }

      await persistRef.current(evaluation, deliveredOsNotification);
      return evaluation;
    },
    []
  );

  // Foreground watchPosition ONLY when user explicitly opts in AND permission is already granted (or user enabled it)
  useEffect(() => {
    if (
      !foregroundWatchEnabled ||
      !capability.supportsForegroundWatch ||
      typeof navigator === 'undefined' ||
      !('geolocation' in navigator) ||
      placeAlarms.filter((a) => a.active).length === 0
    ) {
      setIsMonitoring(false);
      return;
    }

    if (permissionState === 'denied' || permissionState === 'permanently_denied' || permissionState === 'location_services_disabled') {
      setIsMonitoring(false);
      return;
    }

    setIsMonitoring(true);
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        setPermissionState('granted_while_using');
        void processReading(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy || 50);
      },
      (err) => {
        const mapped = mapGeolocationErrorToPermissionState(err);
        setPermissionState(mapped);
        setMonitorError(
          mapped === 'location_services_disabled'
            ? 'Device Location Services appear turned off.'
            : mapped === 'permanently_denied' || mapped === 'denied'
            ? 'Location permission denied. Foreground monitoring paused.'
            : err.message || 'Location read paused.'
        );
        if (mapped === 'denied' || mapped === 'permanently_denied') {
          setForegroundWatchEnabled(false);
          if (typeof window !== 'undefined') {
            window.localStorage.setItem(FOREGROUND_OPT_IN_KEY, 'false');
          }
        }
        setIsMonitoring(false);
      },
      {
        enableHighAccuracy: true,
        maximumAge: 20000,
        timeout: 15000,
      }
    );

    return () => {
      navigator.geolocation.clearWatch(watchId);
      setIsMonitoring(false);
    };
  }, [foregroundWatchEnabled, capability.supportsForegroundWatch, permissionState, placeAlarms, processReading]);

  const toggleForegroundWatch = useCallback(
    async (enabled: boolean) => {
      setMonitorError(null);
      if (!enabled) {
        setForegroundWatchEnabled(false);
        if (typeof window !== 'undefined') {
          window.localStorage.setItem(FOREGROUND_OPT_IN_KEY, 'false');
        }
        return;
      }

      try {
        const pos = await requestCurrentBrowserPosition();
        setPermissionState(pos.permissionState);
        setForegroundWatchEnabled(true);
        if (typeof window !== 'undefined') {
          window.localStorage.setItem(FOREGROUND_OPT_IN_KEY, 'true');
        }
        await processReading(pos.latitude, pos.longitude, pos.accuracyMeters);
      } catch (err: unknown) {
        const errObj = err as { permissionState?: LocationPermissionState; message?: string };
        if (errObj?.permissionState) setPermissionState(errObj.permissionState);
        setMonitorError(errObj?.message || 'Unable to enable foreground monitoring.');
        setForegroundWatchEnabled(false);
      }
    },
    [processReading]
  );

  const checkLocationNow = useCallback(async () => {
    setCheckingNow(true);
    setMonitorError(null);
    try {
      const pos = await requestCurrentBrowserPosition();
      setPermissionState(pos.permissionState);
      return await processReading(pos.latitude, pos.longitude, pos.accuracyMeters);
    } catch (err: unknown) {
      const errObj = err as { permissionState?: LocationPermissionState; message?: string };
      if (errObj?.permissionState) setPermissionState(errObj.permissionState);
      setMonitorError(errObj?.message || 'Unable to check current location.');
      return null;
    } finally {
      setCheckingNow(false);
    }
  }, [processReading]);

  const grantLocationPermission = useCallback(async () => {
    setMonitorError(null);
    try {
      const pos = await requestCurrentBrowserPosition();
      setPermissionState(pos.permissionState);
      return pos.permissionState;
    } catch (err: unknown) {
      const errObj = err as { permissionState?: LocationPermissionState; message?: string };
      const mapped = errObj?.permissionState ?? 'denied';
      setPermissionState(mapped);
      setMonitorError(errObj?.message || 'Location permission request declined.');
      return mapped;
    }
  }, []);

  const openGroupedTriggerForAlarmIds = useCallback(
    (alarmIds: string[], transition: 'ENTER' | 'EXIT' = 'ENTER') => {
      const matched = alarmsRef.current.filter((a) => alarmIds.includes(a.id));
      if (matched.length === 0) return;
      const first = matched[0];
      const group: GroupedPlaceAlarmTrigger = {
        groupKey: `sw_${transition.toLowerCase()}_${matched.map((a) => a.id).sort().join('_').slice(0, 48)}`,
        locationName: first.locationName,
        transition,
        centerLatitude: first.latitude,
        centerLongitude: first.longitude,
        occurredAtIso: new Date().toISOString(),
        notificationTitle:
          matched.length > 1
            ? `${transition === 'ENTER' ? 'Arrived at' : 'Leaving'} ${first.locationName} (${matched.length} reminders)`
            : `${transition === 'ENTER' ? 'Arrived at' : 'Leaving'} ${first.locationName}`,
        notificationBody: matched.map((a) => tasksById[a.linkedTaskId || '']?.title || a.title).join(', '),
        items: matched.map((alarm) => {
          const linkedTask = alarm.linkedTaskId ? tasksById[alarm.linkedTaskId] : undefined;
          return {
            alarm,
            linkedTask,
            transition,
            distanceMeters: alarm.lastTriggeredLocation?.distanceMeters ?? 0,
            accuracyMeters: 25,
            shouldDisableAfterTrigger: alarm.repeatMode === 'ONCE',
            displayTitle: linkedTask?.title || alarm.title,
            displayDescription: alarm.description || linkedTask?.description || '',
            priority: linkedTask?.priority,
          };
        }),
      };
      setActiveTriggerQueue((prev) => {
        if (prev.some((g) => g.groupKey === group.groupKey)) return prev;
        return [...prev, group];
      });
    },
    [tasksById]
  );

  const dismissCurrentTrigger = useCallback(() => {
    setActiveTriggerQueue((prev) => prev.slice(1));
  }, []);

  const removeAlarmFromActiveTrigger = useCallback((alarmId: string) => {
    setActiveTriggerQueue((prev) =>
      prev
        .map((group) => ({
          ...group,
          items: group.items.filter((item) => item.alarm.id !== alarmId),
        }))
        .filter((group) => group.items.length > 0)
    );
  }, []);

  return {
    capability,
    permissionState,
    foregroundWatchEnabled,
    isMonitoring,
    checkingNow,
    lastCheckTimeIso,
    lastAccuracyMeters,
    monitorError,
    activeTrigger: activeTriggerQueue[0] ?? null,
    activeTriggerCount: activeTriggerQueue.length,
    refreshPermissionState,
    grantLocationPermission,
    toggleForegroundWatch,
    checkLocationNow,
    openGroupedTriggerForAlarmIds,
    dismissCurrentTrigger,
    removeAlarmFromActiveTrigger,
  };
}
