import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  auth,
  clearCalendarAccessToken,
  connectGoogleCalendar,
  requestGoogleOfflineAuthCode,
} from '../firebase';
import { createApiClient, ApiClientError } from '../services/apiClientCore';
import { buildWindowBounds, DEFAULT_TIMEZONE } from '../services/googleCalendar';
import { buildGoogleTasksSyncPlan } from '../services/googleTasks';
import {
  CalendarBusyBlockInput,
  CalendarConflict,
  CalendarSyncActionItem,
  DailyTask,
  GoogleCalendarEvent,
  GoogleCalendarSummary,
  GoogleTaskItem,
  GoogleTaskList,
  GoogleTasksSyncActionItem,
  GoogleWorkspaceStatus,
  IntegrationConnectionStatus,
} from '../types';
import {
  buildCalendarFollowPlan,
  buildCalendarSyncPlan,
  CALENDAR_LOOKUP_DAYS,
  type CalendarFollowResult,
  detectCalendarConflicts,
  getBusyMinutesByDay,
  toBusyBlockInputs,
} from '../utils/calendarConflicts';
import { getRollingWeekDates } from '../utils/dateUtils';
import { addDaysToDateStr } from '../../shared/classRoutine.ts';

/** Google takes about a third of a second per entry, so each request stays short. */
const CALENDAR_ACTIONS_PER_REQUEST = 25;

export function useGoogleWorkspace(tasks: DailyTask[], todayDate: string, explicitUser?: User | null) {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(explicitUser ?? auth.currentUser);
  const [statusSummary, setStatusSummary] = useState<GoogleWorkspaceStatus | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  // Calendar state
  const [calendars, setCalendars] = useState<GoogleCalendarSummary[]>([]);
  const [selectedCalendarId, setSelectedCalendarId] = useState<string>('primary');
  const [timeZone, setTimeZone] = useState<string>(DEFAULT_TIMEZONE);
  const [events, setEvents] = useState<GoogleCalendarEvent[]>([]);

  // Google Tasks state
  const [taskLists, setTaskLists] = useState<GoogleTaskList[]>([]);
  const [selectedTaskListId, setSelectedTaskListId] = useState<string>('');
  const [googleTasks, setGoogleTasks] = useState<GoogleTaskItem[]>([]);

  const restoredUidRef = useRef<string | null>(null);

  useEffect(() => {
    if (explicitUser !== undefined) {
      setFirebaseUser(explicitUser);
      return;
    }
    return onAuthStateChanged(auth, (u) => {
      setFirebaseUser(u);
    });
  }, [explicitUser]);

  const googleRequest = useCallback(
    async <T,>(path: string, init?: RequestInit & { bodyJson?: unknown }): Promise<T> => {
      const current = explicitUser ?? firebaseUser ?? auth.currentUser;
      if (!current) {
        throw new Error('Sign in required to access Google Workspace integration.');
      }
      const client = createApiClient({
        getAuthToken: () => current.getIdToken(),
      });
      return client.request<T>(`/api/google${path}`, {
        ...init,
        authMode: 'required',
      });
    },
    [explicitUser, firebaseUser]
  );

  const handleApiError = useCallback((err: unknown, fallbackMessage: string) => {
    if (err instanceof ApiClientError) {
      if (err.code === 'reauthorization_required' || err.status === 401) {
        clearCalendarAccessToken();
        setStatusSummary((prev) =>
          prev
            ? {
                ...prev,
                connected: false,
                connectionStatus: 'Reauthorization Required',
                lastError: err.message,
              }
            : prev
        );
      } else if (err.code === 'temporarily_unavailable' || err.status === 503) {
        setStatusSummary((prev) =>
          prev
            ? {
                ...prev,
                connectionStatus: 'Temporarily Unavailable',
                lastError: err.message,
              }
            : prev
        );
      }
      setError(err.message);
      return;
    }
    const msg = err instanceof Error ? err.message : fallbackMessage;
    setError(msg);
  }, []);

  const refreshWorkspace = useCallback(
    async (overrideCalendarId?: string, overrideTaskListId?: string) => {
      const current = explicitUser ?? firebaseUser ?? auth.currentUser;
      if (!current) return;

      setSyncing(true);
      setError(null);
      try {
        const rolling = getRollingWeekDates(todayDate);
        const startDay = rolling[0] || todayDate;
        const endDay = rolling[rolling.length - 1] || todayDate;

        const [calResult, listsResult] = await Promise.all([
          googleRequest<{ calendars: GoogleCalendarSummary[]; timeZone: string }>('/calendar/list', {
            method: 'GET',
            cache: 'no-store',
          }),
          googleRequest<{ taskLists: GoogleTaskList[] }>('/tasks/lists', {
            method: 'GET',
            cache: 'no-store',
          }),
        ]);

        const calList = calResult.calendars ?? [];
        const lists = listsResult.taskLists ?? [];
        setCalendars(calList);

        const activeCalId =
          overrideCalendarId ||
          (calList.some((c) => c.id === selectedCalendarId)
            ? selectedCalendarId
            : calList.find((c) => c.primary)?.id || calList[0]?.id || 'primary');
        setSelectedCalendarId(activeCalId);

        const activeCalObj = calList.find((c) => c.id === activeCalId);
        const resolvedTz = activeCalObj?.timeZone || calResult.timeZone || DEFAULT_TIMEZONE;
        setTimeZone(resolvedTz);

        setTaskLists(lists);
        const activeListId =
          overrideTaskListId ||
          (lists.some((l) => l.id === selectedTaskListId)
            ? selectedTaskListId
            : lists[0]?.id || '');
        setSelectedTaskListId(activeListId);

        const { timeMin, timeMax } = buildWindowBounds(startDay, endDay, resolvedTz);
        const eventsQs = new URLSearchParams({
          calendarId: activeCalId,
          timeMin,
          timeMax,
          timeZone: resolvedTz,
        });

        const [eventsRes, tasksRes, statusRes] = await Promise.all([
          googleRequest<{ events: GoogleCalendarEvent[] }>(
            `/calendar/events?${eventsQs.toString()}`,
            { method: 'GET', cache: 'no-store' }
          ),
          activeListId
            ? googleRequest<{ items: GoogleTaskItem[] }>(
                `/tasks/items?taskListId=${encodeURIComponent(activeListId)}`,
                { method: 'GET', cache: 'no-store' }
              )
            : Promise.resolve({ items: [] }),
          googleRequest<{ status: GoogleWorkspaceStatus }>('/status', {
            method: 'GET',
            cache: 'no-store',
          }),
        ]);

        setEvents(eventsRes.events ?? []);
        setGoogleTasks(tasksRes.items ?? []);
        setStatusSummary(statusRes.status);
        setLastSyncedAt(statusRes.status.lastSyncedAtIso || new Date().toISOString());
      } catch (err) {
        handleApiError(err, 'Failed to sync Google Calendar and Tasks.');
      } finally {
        setSyncing(false);
      }
    },
    [
      explicitUser,
      firebaseUser,
      todayDate,
      selectedCalendarId,
      selectedTaskListId,
      googleRequest,
      handleApiError,
    ]
  );

  const loadBackendStatus = useCallback(async () => {
    const current = explicitUser ?? firebaseUser ?? auth.currentUser;
    if (!current) {
      restoredUidRef.current = null;
      setStatusSummary(null);
      setCalendars([]);
      setEvents([]);
      setTaskLists([]);
      setGoogleTasks([]);
      setSelectedTaskListId('');
      setLastSyncedAt(null);
      return;
    }

    try {
      const data = await googleRequest<{ status: GoogleWorkspaceStatus }>('/status', {
        method: 'GET',
        cache: 'no-store',
      });
      setStatusSummary(data.status);
      if (data.status.selectedCalendarId) {
        setSelectedCalendarId(data.status.selectedCalendarId);
      }
      if (data.status.selectedTaskListId) {
        setSelectedTaskListId(data.status.selectedTaskListId);
      }
      if (data.status.timeZone) {
        setTimeZone(data.status.timeZone);
      }
      if (data.status.lastSyncedAtIso) {
        setLastSyncedAt(data.status.lastSyncedAtIso);
      }
      if (data.status.connected && restoredUidRef.current !== current.uid) {
        restoredUidRef.current = current.uid;
        void refreshWorkspace(
          data.status.selectedCalendarId || undefined,
          data.status.selectedTaskListId || undefined
        );
      }
    } catch (err) {
      handleApiError(err, 'Failed to check Google Workspace status.');
    }
  }, [explicitUser, firebaseUser, googleRequest, refreshWorkspace, handleApiError]);

  useEffect(() => {
    void loadBackendStatus();
  }, [loadBackendStatus]);

  const connect = useCallback(async () => {
    setConnecting(true);
    setError(null);
    setActionMessage(null);
    try {
      const statusData = await googleRequest<{ status: GoogleWorkspaceStatus }>('/status', {
        method: 'GET',
        cache: 'no-store',
      }).catch(() => null);

      const offlineReady = Boolean(statusData?.status?.offlineRefreshConfigured);
      let exchanged = false;

      if (offlineReady) {
        try {
          const code = await requestGoogleOfflineAuthCode(statusData?.status?.clientId);
          const exchangedRes = await googleRequest<{ status: GoogleWorkspaceStatus }>(
            '/oauth/exchange',
            {
              method: 'POST',
              bodyJson: { code, redirectUri: 'postmessage' },
            }
          );
          setStatusSummary(exchangedRes.status);
          setActionMessage('Google Calendar & Tasks connected with persistent offline refresh.');
          exchanged = true;
        } catch (codeErr) {
          // If GIS code script was blocked or unavailable, fall back below only when appropriate
          const msg = codeErr instanceof Error ? codeErr.message : '';
          if (msg.toLowerCase().includes('cancelled')) {
            throw codeErr;
          }
          if (!msg.toLowerCase().includes('unavailable')) {
            throw codeErr;
          }
        }
      }

      if (!exchanged) {
        const token = await connectGoogleCalendar();
        const sessionRes = await googleRequest<{ status: GoogleWorkspaceStatus }>(
          '/oauth/session',
          {
            method: 'POST',
            bodyJson: { accessToken: token },
          }
        );
        setStatusSummary(sessionRes.status);
        setActionMessage(
          offlineReady
            ? 'Google Workspace session connected.'
            : 'Google Workspace connected (encrypted server session; add GOOGLE_CLIENT_SECRET for unattended multi-day refresh).'
        );
      }

      await refreshWorkspace();
    } catch (err) {
      handleApiError(err, 'Unable to connect Google Calendar & Tasks.');
    } finally {
      setConnecting(false);
    }
  }, [googleRequest, refreshWorkspace, handleApiError]);

  const testConnection = useCallback(async (): Promise<boolean> => {
    setTesting(true);
    setError(null);
    setActionMessage(null);
    try {
      const res = await googleRequest<{
        ok: boolean;
        calendarCount: number;
        taskListCount: number;
        status: GoogleWorkspaceStatus;
      }>('/test', {
        method: 'POST',
        bodyJson: {},
      });
      setStatusSummary(res.status);
      setActionMessage(
        `Verified Google access (${res.calendarCount} calendar(s), ${res.taskListCount} task list(s)).`
      );
      return true;
    } catch (err) {
      handleApiError(err, 'Google connection test failed.');
      return false;
    } finally {
      setTesting(false);
    }
  }, [googleRequest, handleApiError]);

  const disconnect = useCallback(async () => {
    setConnecting(true);
    setError(null);
    setActionMessage(null);
    try {
      const res = await googleRequest<{ status: GoogleWorkspaceStatus }>('/disconnect', {
        method: 'POST',
        bodyJson: {},
      });
      clearCalendarAccessToken();
      restoredUidRef.current = null;
      setStatusSummary(res.status);
      setCalendars([]);
      setEvents([]);
      setTaskLists([]);
      setGoogleTasks([]);
      setSelectedTaskListId('');
      setActionMessage('Disconnected Google Calendar & Tasks credentials.');
    } catch (err) {
      handleApiError(err, 'Failed to disconnect Google Workspace.');
    } finally {
      setConnecting(false);
    }
  }, [googleRequest, handleApiError]);

  const selectCalendar = useCallback(
    async (calendarId: string) => {
      setSelectedCalendarId(calendarId);
      if (statusSummary?.connected) {
        await refreshWorkspace(calendarId, selectedTaskListId);
      }
    },
    [statusSummary?.connected, refreshWorkspace, selectedTaskListId]
  );

  const selectTaskList = useCallback(
    async (taskListId: string) => {
      setSelectedTaskListId(taskListId);
      if (statusSummary?.connected) {
        await refreshWorkspace(selectedCalendarId, taskListId);
      }
    },
    [statusSummary?.connected, refreshWorkspace, selectedCalendarId]
  );

  const busyMinutesByDay = useMemo(() => getBusyMinutesByDay(events), [events]);

  const busyBlockInputs: CalendarBusyBlockInput[] = useMemo(
    () => toBusyBlockInputs(events),
    [events]
  );

  const conflicts: CalendarConflict[] = useMemo(
    () => detectCalendarConflicts(tasks, events),
    [tasks, events]
  );

  const syncedCalendarTaskIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ev of events) {
      if (ev.paceflowTaskId) ids.add(ev.paceflowTaskId);
    }
    return ids;
  }, [events]);

  const syncedGoogleTaskIds = useMemo(() => {
    const ids = new Set<string>();
    for (const gt of googleTasks) {
      if (gt.paceflowTaskId) ids.add(gt.paceflowTaskId);
    }
    return ids;
  }, [googleTasks]);

  const previewCalendarExport = useCallback(
    (selectedTasks: DailyTask[]) => buildCalendarSyncPlan(selectedTasks, events),
    [events]
  );

  const executeCalendarSyncActions = useCallback(
    async (actions: CalendarSyncActionItem[]) => {
      if (!statusSummary?.connected || actions.length === 0) return;
      setSyncing(true);
      setError(null);
      try {
        const taskMap = new Map(tasks.map((t) => [t.id, t]));
        const enriched = actions.map((item) => {
          const task = item.taskId ? taskMap.get(item.taskId) : undefined;
          return {
            action: item.action,
            taskId: item.taskId,
            eventId: item.eventId,
            title: item.title,
            dayDate: item.dayDate,
            startTime: item.startTime,
            durationMinutes: item.durationMinutes,
            description:
              item.description ||
              [
                task?.plannedUnits ? `Planned target: ${task.plannedUnits} ${task.unitLabel}` : '',
                task?.aiRationale ? `Why now: ${task.aiRationale}` : '',
                'Synced from PaceFlow Growth OS.',
              ]
                .filter(Boolean)
                .join('\n'),
            category: task?.category,
          };
        });

        await googleRequest('/calendar/sync', {
          method: 'POST',
          bodyJson: {
            calendarId: selectedCalendarId,
            timeZone,
            actions: enriched,
          },
        });
        await refreshWorkspace(selectedCalendarId, selectedTaskListId);
      } catch (err) {
        handleApiError(err, 'Failed to sync changes to Google Calendar.');
        throw err;
      } finally {
        setSyncing(false);
      }
    },
    [
      statusSummary?.connected,
      tasks,
      selectedCalendarId,
      selectedTaskListId,
      timeZone,
      googleRequest,
      refreshWorkspace,
      handleApiError,
    ]
  );

  /** Makes the chosen calendar show these tasks; throws when Google refuses. */
  const followSchedule = useCallback(
    async (savedTasks: DailyTask[]): Promise<CalendarFollowResult> => {
      const ownerId = (explicitUser ?? firebaseUser ?? auth.currentUser)?.uid ?? '';
      const { status } = await googleRequest<{ status: GoogleWorkspaceStatus }>('/status', {
        method: 'GET',
        cache: 'no-store',
      });
      const calendarId = status.selectedCalendarId || 'primary';
      const query = new URLSearchParams({
        calendarId,
        ...buildWindowBounds(
          todayDate,
          addDaysToDateStr(todayDate, CALENDAR_LOOKUP_DAYS),
          DEFAULT_TIMEZONE
        ),
        timeZone: DEFAULT_TIMEZONE,
      });
      const found = await googleRequest<{ events: GoogleCalendarEvent[] }>(
        `/calendar/events?${query.toString()}`,
        { method: 'GET', cache: 'no-store' }
      );
      const actions = buildCalendarFollowPlan({
        tasks: savedTasks,
        events: found.events,
        todayDate,
        ownerId,
      });
      for (let i = 0; i < actions.length; i += CALENDAR_ACTIONS_PER_REQUEST) {
        await googleRequest('/calendar/sync', {
          method: 'POST',
          bodyJson: {
            calendarId,
            timeZone: DEFAULT_TIMEZONE,
            actions: actions.slice(i, i + CALENDAR_ACTIONS_PER_REQUEST),
          },
        });
      }
      if (actions.length > 0) {
        void refreshWorkspace(calendarId, status.selectedTaskListId || undefined);
      }
      const count = (action: string) => actions.filter((item) => item.action === action).length;
      return { created: count('create'), updated: count('update'), removed: count('delete') };
    },
    [explicitUser, firebaseUser, googleRequest, refreshWorkspace, todayDate]
  );

  const previewGoogleTasksExport = useCallback(
    (selectedTasks: DailyTask[]) => buildGoogleTasksSyncPlan(selectedTasks, googleTasks),
    [googleTasks]
  );

  const executeGoogleTasksActions = useCallback(
    async (actions: GoogleTasksSyncActionItem[]) => {
      if (!statusSummary?.connected || !selectedTaskListId || actions.length === 0) return;
      setSyncing(true);
      setError(null);
      try {
        await googleRequest('/tasks/sync', {
          method: 'POST',
          bodyJson: {
            taskListId: selectedTaskListId,
            actions,
          },
        });
        await refreshWorkspace(selectedCalendarId, selectedTaskListId);
      } catch (err) {
        handleApiError(err, 'Failed to update Google Tasks.');
        throw err;
      } finally {
        setSyncing(false);
      }
    },
    [
      statusSummary?.connected,
      selectedTaskListId,
      selectedCalendarId,
      googleRequest,
      refreshWorkspace,
      handleApiError,
    ]
  );

  const selectedCalendar = useMemo(
    () => calendars.find((c) => c.id === selectedCalendarId) || null,
    [calendars, selectedCalendarId]
  );

  const selectedTaskList = useMemo(
    () => taskLists.find((l) => l.id === selectedTaskListId) || null,
    [taskLists, selectedTaskListId]
  );

  const connectionStatus: IntegrationConnectionStatus =
    connecting
      ? 'Connecting'
      : statusSummary?.connectionStatus ?? 'Disconnected';

  return {
    isConnected: Boolean(statusSummary?.connected),
    connectionStatus,
    statusSummary,
    connecting,
    testing,
    syncing,
    error,
    actionMessage,
    lastSyncedAt,
    timeZone,
    calendars,
    selectedCalendarId,
    selectedCalendar,
    events,
    busyMinutesByDay,
    busyBlockInputs,
    conflicts,
    syncedCalendarTaskIds,
    taskLists,
    selectedTaskListId,
    selectedTaskList,
    googleTasks,
    syncedGoogleTaskIds,
    connect,
    reconnect: connect,
    testConnection,
    disconnect,
    refreshStatus: loadBackendStatus,
    refreshWorkspace: () => refreshWorkspace(),
    selectCalendar,
    selectTaskList,
    previewCalendarExport,
    executeCalendarSyncActions,
    followSchedule,
    previewGoogleTasksExport,
    executeGoogleTasksActions,
  };
}
