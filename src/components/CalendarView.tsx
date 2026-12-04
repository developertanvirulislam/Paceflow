import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckSquare,
  ExternalLink,
  ListTodo,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  type AvailabilityMode,
  computeDailyCapacitySchedule,
  isWeekendIsoDateUTC,
} from '../../shared/capacityEngine';
import {
  computeEffectiveClassSessions,
  detectTasksAffectedByClassSessions,
  hhmmToMinutes,
} from '../../shared/classRoutine';
import {
  CalendarConflict,
  CalendarSyncActionItem,
  CATEGORY_LABELS,
  ClassRoutine,
  ClassScheduleException,
  DailyTask,
  GoogleCalendarEvent,
  GoogleCalendarSummary,
  GoogleTaskItem,
  GoogleTaskList,
  GoogleTasksSyncActionItem,
  IntegrationConnectionStatus,
  MonthlyTarget,
  type SleepOverride,
  type SleepScheduleDay,
  TargetCategory,
  TimeBlock,
} from '../types';
import { formatTime12h, getTaskScheduledTime } from '../utils/alarmUtils';
import { getTaskEndTime, timeToMinutes } from '../utils/calendarConflicts';
import { formatDayShort, formatMinutes, getRollingWeekDates } from '../utils/dateUtils';
import { GoogleSignInButton } from './GoogleSignInButton';
import { ConfirmationItemPreview, WorkspaceConfirmModal } from './WorkspaceConfirmModal';

interface CalendarViewProps {
  todayDate: string;
  monthKey: string;
  dailyCapacityMinutes: number;
  weekendCapacityMinutes: number;
  availabilityMode?: AvailabilityMode;
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  targets: MonthlyTarget[];
  tasks: DailyTask[];
  isConnected: boolean;
  connectionStatus?: IntegrationConnectionStatus;
  connecting: boolean;
  syncing: boolean;
  error: string | null;
  lastSyncedAt: string | null;
  timeZone: string;
  calendars: GoogleCalendarSummary[];
  selectedCalendarId: string;
  selectedCalendar: GoogleCalendarSummary | null;
  events: GoogleCalendarEvent[];
  busyMinutesByDay: Map<string, number>;
  conflicts: CalendarConflict[];
  syncedCalendarTaskIds: Set<string>;
  taskLists: GoogleTaskList[];
  selectedTaskListId: string;
  selectedTaskList: GoogleTaskList | null;
  googleTasks: GoogleTaskItem[];
  syncedGoogleTaskIds: Set<string>;
  onConnect: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onSelectCalendar: (calendarId: string) => Promise<void>;
  onSelectTaskList: (taskListId: string) => Promise<void>;
  previewCalendarExport: (selectedTasks: DailyTask[]) => {
    actions: CalendarSyncActionItem[];
    alreadySyncedCount: number;
  };
  executeCalendarSyncActions: (actions: CalendarSyncActionItem[]) => Promise<void>;
  previewGoogleTasksExport: (selectedTasks: DailyTask[]) => {
    actions: GoogleTasksSyncActionItem[];
    alreadySyncedCount: number;
  };
  executeGoogleTasksActions: (actions: GoogleTasksSyncActionItem[]) => Promise<void>;
  onCreatePaceflowTask: (input: {
    targetId: string;
    monthKey: string;
    dayDate: string;
    title: string;
    category: TargetCategory;
    plannedUnits: number;
    unitLabel: string;
    estimatedMinutes: number;
    timeBlock: TimeBlock;
    scheduledTime?: string;
    aiRationale?: string;
  }) => Promise<void>;
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
}

type PendingConfirmation =
  | {
      kind: 'calendar';
      title: string;
      description: string;
      targetLabel: string;
      confirmLabel: string;
      isDestructive: boolean;
      items: ConfirmationItemPreview[];
      actions: CalendarSyncActionItem[];
    }
  | {
      kind: 'tasks';
      title: string;
      description: string;
      targetLabel: string;
      confirmLabel: string;
      isDestructive: boolean;
      items: ConfirmationItemPreview[];
      actions: GoogleTasksSyncActionItem[];
    };

export function CalendarView({
  todayDate,
  monthKey,
  dailyCapacityMinutes,
  weekendCapacityMinutes,
  availabilityMode = 'focus_budget',
  sleepSchedules = [],
  sleepOverrides = [],
  targets,
  tasks,
  isConnected,
  connectionStatus = isConnected ? 'Connected' : 'Disconnected',
  connecting,
  syncing,
  error,
  lastSyncedAt,
  timeZone,
  calendars,
  selectedCalendarId,
  selectedCalendar,
  events,
  busyMinutesByDay,
  conflicts,
  syncedCalendarTaskIds,
  taskLists,
  selectedTaskListId,
  selectedTaskList,
  googleTasks,
  syncedGoogleTaskIds,
  onConnect,
  onRefresh,
  onSelectCalendar,
  onSelectTaskList,
  previewCalendarExport,
  executeCalendarSyncActions,
  previewGoogleTasksExport,
  executeGoogleTasksActions,
  onCreatePaceflowTask,
  classRoutines = [],
  classExceptions = [],
}: CalendarViewProps) {
  const [subTab, setSubTab] = useState<'calendar' | 'tasks'>('calendar');
  const [selectedDay, setSelectedDay] = useState<string>(todayDate);
  const [selectedExportIds, setSelectedExportIds] = useState<Set<string>>(new Set());
  const [selectedGoogleTasksExportIds, setSelectedGoogleTasksExportIds] = useState<Set<string>>(
    new Set()
  );
  const [tasksFilter, setTasksFilter] = useState<'all' | 'needsAction' | 'completed'>('all');
  const [importTargetId, setImportTargetId] = useState<string>('general');
  const [importingTaskId, setImportingTaskId] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmation | null>(null);
  const [submittingConfirm, setSubmittingConfirm] = useState(false);

  const rollingDays = useMemo(() => getRollingWeekDates(todayDate), [todayDate]);

  const monthTargets = useMemo(
    () => targets.filter((t) => t.monthKey === monthKey && !t.paused),
    [targets, monthKey]
  );

  const dayGrowthTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.dayDate === selectedDay && t.status !== 'unscheduled' && t.status !== 'cancelled')
        .sort(
          (a, b) =>
            timeToMinutes(getTaskScheduledTime(a)) - timeToMinutes(getTaskScheduledTime(b))
        ),
    [tasks, selectedDay]
  );

  const dayCalendarEvents = useMemo(
    () => events.filter((e) => e.dayDate === selectedDay),
    [events, selectedDay]
  );

  const upcomingPendingTasks = useMemo(() => {
    const daySet = new Set(rollingDays);
    return tasks
      .filter((t) => !t.isDone && t.status !== 'unscheduled' && t.status !== 'cancelled' && daySet.has(t.dayDate))
      .sort((a, b) => {
        if (a.dayDate !== b.dayDate) return a.dayDate.localeCompare(b.dayDate);
        return timeToMinutes(getTaskScheduledTime(a)) - timeToMinutes(getTaskScheduledTime(b));
      });
  }, [tasks, rollingDays]);

  const conflictTaskMap = useMemo(() => {
    const map = new Map<string, CalendarConflict[]>();
    for (const c of conflicts) {
      const list = map.get(c.taskId) ?? [];
      list.push(c);
      map.set(c.taskId, list);
    }
    return map;
  }, [conflicts]);

  const selectedDayClassSessions = useMemo(
    () =>
      computeEffectiveClassSessions({
        routines: classRoutines,
        exceptions: classExceptions,
        dates: [selectedDay],
      }),
    [classRoutines, classExceptions, selectedDay]
  );

  const selectedDayMergedBusyMinutes = useMemo(() => {
    const intervals: Array<[number, number]> = [];
    for (const ev of dayCalendarEvents) {
      if (!ev.isBusy || ev.isAllDay || ev.paceflowTaskId) continue;
      const s = hhmmToMinutes(ev.startTime);
      const e = Math.max(s, hhmmToMinutes(ev.endTime));
      if (e > s) intervals.push([s, e]);
    }
    for (const cls of selectedDayClassSessions) {
      if (cls.isCancelled) continue;
      const s = hhmmToMinutes(cls.blockedStartTime);
      const e = Math.max(s, hhmmToMinutes(cls.blockedEndTime));
      if (e > s) intervals.push([s, e]);
    }
    if (intervals.length === 0) return busyMinutesByDay.get(selectedDay) || 0;
    intervals.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [s, e] of intervals) {
      if (merged.length === 0 || s > merged[merged.length - 1][1]) {
        merged.push([s, e]);
      } else {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
      }
    }
    return merged.reduce((sum, [s, e]) => sum + (e - s), 0);
  }, [dayCalendarEvents, selectedDayClassSessions, busyMinutesByDay, selectedDay]);

  const selectedDayClassOverlaps = useMemo(
    () => detectTasksAffectedByClassSessions(dayGrowthTasks, selectedDayClassSessions),
    [dayGrowthTasks, selectedDayClassSessions]
  );

  const todayBusyMinutes = busyMinutesByDay.get(todayDate) || 0;
  const isWeekend = useMemo(() => isWeekendIsoDateUTC(selectedDay), [selectedDay]);

  const baseDayBudget = isWeekend ? weekendCapacityMinutes : dailyCapacityMinutes;
  const remainingDayFree = useMemo(() => {
    const busyBlocks = dayCalendarEvents
      .filter((ev) => ev.isBusy && !ev.isAllDay && !ev.paceflowTaskId)
      .map((ev) => ({
        dayDate: selectedDay,
        startTime: ev.startTime,
        endTime: ev.endTime,
        title: ev.summary,
      }));
    const capMap = computeDailyCapacitySchedule({
      dates: [selectedDay],
      availabilityMode,
      availableMinutes: dailyCapacityMinutes,
      weekendMinutes: weekendCapacityMinutes,
      classSessions: selectedDayClassSessions,
      externalBusyBlocks: busyBlocks,
      sleepSchedules,
      sleepOverrides,
    });
    return capMap.get(selectedDay)?.availableCapacityMinutes ?? baseDayBudget;
  }, [
    dayCalendarEvents,
    selectedDay,
    availabilityMode,
    dailyCapacityMinutes,
    weekendCapacityMinutes,
    selectedDayClassSessions,
    sleepSchedules,
    sleepOverrides,
    baseDayBudget,
  ]);

  const filteredGoogleTasks = useMemo(() => {
    if (tasksFilter === 'all') return googleTasks;
    return googleTasks.filter((t) => t.status === tasksFilter);
  }, [googleTasks, tasksFilter]);

  const isCalendarWritable =
    selectedCalendar?.accessRole === 'owner' || selectedCalendar?.accessRole === 'writer';

  const handleToggleExportSelection = (taskId: string) => {
    setSelectedExportIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const handleSelectAllDayForCalendar = () => {
    const ids = dayGrowthTasks.filter((t) => !t.isDone).map((t) => t.id);
    setSelectedExportIds(new Set(ids));
  };

  const handleToggleGoogleTasksExportSelection = (taskId: string) => {
    setSelectedGoogleTasksExportIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const handleSelectAllTodayForGoogleTasks = () => {
    const ids = tasks.filter((t) => !t.isDone && t.dayDate === todayDate).map((t) => t.id);
    setSelectedGoogleTasksExportIds(new Set(ids));
  };

  const requestCalendarExportConfirmation = (taskSubset?: DailyTask[]) => {
    setStatusBanner(null);
    const chosen =
      taskSubset ?? upcomingPendingTasks.filter((t) => selectedExportIds.has(t.id));
    if (chosen.length === 0) {
      setStatusBanner('Select at least one pending Growth Task to export.');
      return;
    }

    const { actions, alreadySyncedCount } = previewCalendarExport(chosen);
    if (actions.length === 0) {
      setStatusBanner(
        `All ${alreadySyncedCount} selected task(s) are already up to date in Google Calendar.`
      );
      return;
    }

    setPendingConfirmation({
      kind: 'calendar',
      title: 'Confirm Google Calendar Export',
      description:
        alreadySyncedCount > 0
          ? `${alreadySyncedCount} task(s) are already synced with no changes. Review the ${actions.length} change(s) below before writing to your Google Calendar.`
          : `Review the ${actions.length} schedule block(s) below before writing to your Google Calendar.`,
      targetLabel: `Target Calendar: ${selectedCalendar?.summary || selectedCalendarId} (${timeZone})`,
      confirmLabel: `Apply ${actions.length} Change${actions.length === 1 ? '' : 's'}`,
      isDestructive: false,
      items: actions.map((a, idx) => ({
        id: `${a.taskId || a.eventId || idx}`,
        action: a.action,
        title: a.title,
        meta: `${a.dayDate} · ${formatTime12h(a.startTime)} – ${formatTime12h(a.endTime)} (${formatMinutes(a.durationMinutes)})`,
      })),
      actions,
    });
  };

  const requestDeleteCalendarEventConfirmation = (ev: GoogleCalendarEvent) => {
    setStatusBanner(null);
    setPendingConfirmation({
      kind: 'calendar',
      title: 'Remove Event from Google Calendar?',
      description:
        'This will permanently delete this synced event from your Google Calendar. Your task inside PaceFlow will remain intact.',
      targetLabel: `Calendar: ${selectedCalendar?.summary || selectedCalendarId}`,
      confirmLabel: 'Delete Calendar Event',
      isDestructive: true,
      items: [
        {
          id: ev.id,
          action: 'delete',
          title: ev.summary,
          meta: ev.isAllDay
            ? `${ev.dayDate} · All day`
            : `${ev.dayDate} · ${formatTime12h(ev.startTime)} – ${formatTime12h(ev.endTime)}`,
        },
      ],
      actions: [
        {
          action: 'delete',
          eventId: ev.id,
          title: ev.summary,
          dayDate: ev.dayDate,
          startTime: ev.startTime,
          endTime: ev.endTime,
          durationMinutes: ev.durationMinutes,
        },
      ],
    });
  };

  const requestGoogleTasksExportConfirmation = (taskSubset?: DailyTask[]) => {
    setStatusBanner(null);
    const chosen =
      taskSubset ?? upcomingPendingTasks.filter((t) => selectedGoogleTasksExportIds.has(t.id));
    if (chosen.length === 0) {
      setStatusBanner('Select at least one PaceFlow task to sync to Google Tasks.');
      return;
    }

    const { actions, alreadySyncedCount } = previewGoogleTasksExport(chosen);
    if (actions.length === 0) {
      setStatusBanner(
        `All ${alreadySyncedCount} selected task(s) are already synced with Google Tasks.`
      );
      return;
    }

    setPendingConfirmation({
      kind: 'tasks',
      title: 'Confirm Google Tasks Sync',
      description:
        alreadySyncedCount > 0
          ? `${alreadySyncedCount} task(s) are already up to date. Review the ${actions.length} change(s) below before updating Google Tasks.`
          : `Review the ${actions.length} task(s) below before saving to your Google Tasks list.`,
      targetLabel: `Task List: ${selectedTaskList?.title || 'My Tasks'}`,
      confirmLabel: `Sync ${actions.length} Task${actions.length === 1 ? '' : 's'}`,
      isDestructive: false,
      items: actions.map((a, idx) => ({
        id: `${a.taskId || a.googleTaskId || idx}`,
        action: a.action,
        title: a.title,
        meta: a.dayDate ? `Due ${a.dayDate}` : 'No due date',
      })),
      actions,
    });
  };

  const requestToggleGoogleTaskConfirmation = (gt: GoogleTaskItem) => {
    setStatusBanner(null);
    const nextComplete = gt.status !== 'completed';
    setPendingConfirmation({
      kind: 'tasks',
      title: nextComplete ? 'Mark Google Task Complete?' : 'Reopen Google Task?',
      description: nextComplete
        ? 'Confirm updating this item to Completed in your Google Tasks list.'
        : 'Confirm moving this item back to Needs Action in your Google Tasks list.',
      targetLabel: `Task List: ${selectedTaskList?.title || 'My Tasks'}`,
      confirmLabel: nextComplete ? 'Mark Complete' : 'Reopen Task',
      isDestructive: false,
      items: [
        {
          id: gt.id,
          action: nextComplete ? 'complete' : 'reopen',
          title: gt.title,
          meta: gt.dueDate ? `Due ${gt.dueDate}` : 'No due date',
        },
      ],
      actions: [
        {
          action: nextComplete ? 'complete' : 'reopen',
          googleTaskId: gt.id,
          title: gt.title,
          dayDate: gt.dueDate,
        },
      ],
    });
  };

  const requestDeleteGoogleTaskConfirmation = (gt: GoogleTaskItem) => {
    setStatusBanner(null);
    setPendingConfirmation({
      kind: 'tasks',
      title: 'Delete Google Task?',
      description:
        'This will permanently delete this item from your Google Tasks list. This action cannot be undone.',
      targetLabel: `Task List: ${selectedTaskList?.title || 'My Tasks'}`,
      confirmLabel: 'Delete Task',
      isDestructive: true,
      items: [
        {
          id: gt.id,
          action: 'delete',
          title: gt.title,
          meta: gt.dueDate ? `Due ${gt.dueDate}` : 'No due date',
        },
      ],
      actions: [
        {
          action: 'delete',
          googleTaskId: gt.id,
          title: gt.title,
          dayDate: gt.dueDate,
        },
      ],
    });
  };

  const handleConfirmPending = async () => {
    if (!pendingConfirmation) return;
    setSubmittingConfirm(true);
    try {
      if (pendingConfirmation.kind === 'calendar') {
        await executeCalendarSyncActions(pendingConfirmation.actions);
        setSelectedExportIds(new Set());
        setStatusBanner(
          `Google Calendar updated (${pendingConfirmation.actions.length} item${
            pendingConfirmation.actions.length === 1 ? '' : 's'
          }).`
        );
      } else {
        await executeGoogleTasksActions(pendingConfirmation.actions);
        setSelectedGoogleTasksExportIds(new Set());
        setStatusBanner(
          `Google Tasks updated (${pendingConfirmation.actions.length} item${
            pendingConfirmation.actions.length === 1 ? '' : 's'
          }).`
        );
      }
      setPendingConfirmation(null);
    } finally {
      setSubmittingConfirm(false);
    }
  };

  const handleImportGoogleTaskToToday = async (gt: GoogleTaskItem) => {
    setImportingTaskId(gt.id);
    setStatusBanner(null);
    try {
      const parentTarget = monthTargets.find((t) => t.id === importTargetId);
      await onCreatePaceflowTask({
        targetId: parentTarget ? parentTarget.id : 'general',
        monthKey,
        dayDate: gt.dueDate && gt.dueDate >= todayDate ? gt.dueDate : todayDate,
        title: gt.title,
        category: parentTarget ? parentTarget.category : 'personal',
        plannedUnits: 1,
        unitLabel: parentTarget ? parentTarget.unitLabel : 'step',
        estimatedMinutes: 30,
        timeBlock: 'anytime',
        scheduledTime: '11:30',
        aiRationale: 'Imported from Google Tasks.',
      });
      setStatusBanner(`Imported "${gt.title}" into PaceFlow.`);
    } finally {
      setImportingTaskId(null);
    }
  };

  if (!isConnected) {
    return (
      <div className="space-y-6">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-8 max-w-2xl space-y-5">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-blue-600 dark:text-blue-400">
              <Calendar className="w-4 h-4" />
              <span>Google Calendar &amp; Google Tasks</span>
              <span className="text-slate-300 dark:text-slate-700">·</span>
              <span className="font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-400">
                {connectionStatus}
              </span>
            </div>
            <h2 className="font-display text-xl font-semibold text-slate-900 dark:text-slate-100">
              {connectionStatus === 'Reauthorization Required'
                ? 'Reconnect your Google Calendar & Tasks'
                : 'Connect your Google Calendar & Tasks'}
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
              Import external meetings as unavailable time, detect schedule overlaps automatically,
              export approved Growth OS focus blocks to your calendar, and sync action items with
              Google Tasks.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs text-slate-600 dark:text-slate-400">
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 space-y-1">
              <p className="font-semibold text-slate-900 dark:text-slate-100">
                External Commitments
              </p>
              <p>
                Busy calendar events are subtracted from daily capacity and passed to AI planning.
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 space-y-1">
              <p className="font-semibold text-slate-900 dark:text-slate-100">
                Safe Confirmed Sync
              </p>
              <p>
                Duplicate-free exporting and explicit confirmation before changing Calendar or Tasks.
              </p>
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-xs text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          <div>
            <GoogleSignInButton
              onClick={() => void onConnect()}
              disabled={connecting}
              label={connecting ? 'Connecting...' : 'Sign in with Google'}
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Workspace Sync Control Bar */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-block w-2 h-2 rounded-full bg-green-500" />
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Google Calendar &amp; Tasks Connected
            </h2>
            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              · {timeZone}
            </span>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {lastSyncedAt
              ? `Last synced at ${new Date(lastSyncedAt).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}`
              : 'Ready to sync'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {subTab === 'calendar' ? (
            <select
              value={selectedCalendarId}
              onChange={(e) => void onSelectCalendar(e.target.value)}
              aria-label="Select Google Calendar"
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              {calendars.map((cal) => (
                <option key={cal.id} value={cal.id}>
                  {cal.summary} {cal.primary ? '(Primary)' : ''}
                </option>
              ))}
            </select>
          ) : (
            <select
              value={selectedTaskListId}
              onChange={(e) => void onSelectTaskList(e.target.value)}
              aria-label="Select Google Task List"
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              {taskLists.map((list) => (
                <option key={list.id} value={list.id}>
                  {list.title}
                </option>
              ))}
            </select>
          )}

          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
            <button
              type="button"
              onClick={() => setSubTab('calendar')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                subTab === 'calendar'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <Calendar className="w-3.5 h-3.5" />
              <span>Google Calendar</span>
            </button>
            <button
              type="button"
              onClick={() => setSubTab('tasks')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                subTab === 'tasks'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <ListTodo className="w-3.5 h-3.5" />
              <span>Google Tasks</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => void onRefresh()}
            disabled={syncing}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Syncing...' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-red-700 dark:text-red-300">
          <span>{error}</span>
          <GoogleSignInButton onClick={() => void onConnect()} label="Reconnect Google" />
        </div>
      )}

      {statusBanner && (
        <div className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 px-4 py-2.5 text-xs text-blue-800 dark:text-blue-200">
          {statusBanner}
        </div>
      )}

      {subTab === 'calendar' ? (
        <>
          {/* Summary Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                External Busy Today
              </p>
              <p className="mt-1 font-mono tabular-nums text-lg font-semibold text-slate-900 dark:text-slate-100">
                {formatMinutes(todayBusyMinutes)}
              </p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Free Window ({formatDayShort(selectedDay).weekday})
              </p>
              <p className="mt-1 font-mono tabular-nums text-lg font-semibold text-slate-900 dark:text-slate-100">
                {formatMinutes(remainingDayFree)}
              </p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Synced Growth Tasks
              </p>
              <p className="mt-1 font-mono tabular-nums text-lg font-semibold text-slate-900 dark:text-slate-100">
                {syncedCalendarTaskIds.size}
              </p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Schedule Conflicts
              </p>
              <p
                className={`mt-1 font-mono tabular-nums text-lg font-semibold ${
                  conflicts.length > 0
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-green-600 dark:text-green-400'
                }`}
              >
                {conflicts.length === 0 ? 'None' : `${conflicts.length} overlap${conflicts.length === 1 ? '' : 's'}`}
              </p>
            </div>
          </div>

          {conflicts.length > 0 && (
            <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-4 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Calendar Conflict Detected ({conflicts.length})</span>
              </div>
              <div className="space-y-1.5">
                {conflicts.slice(0, 5).map((c) => (
                  <p key={`${c.taskId}-${c.eventId}`} className="text-xs text-amber-900 dark:text-amber-200">
                    <span className="font-mono tabular-nums">{c.dayDate}</span> · Growth task{' '}
                    <strong>{c.taskTitle}</strong> ({formatTime12h(c.taskStart)}–
                    {formatTime12h(c.taskEnd)}) overlaps Google event{' '}
                    <strong>{c.eventTitle}</strong> ({formatTime12h(c.eventStart)}–
                    {formatTime12h(c.eventEnd)}) by {c.overlapMinutes}m.
                  </p>
                ))}
              </div>
            </div>
          )}

          {/* 7-Day Selector */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
            {rollingDays.map((d) => {
              const info = formatDayShort(d);
              const busyMins = busyMinutesByDay.get(d) || 0;
              const taskCount = tasks.filter((t) => t.dayDate === d && !t.isDone).length;
              const isSelected = d === selectedDay;
              return (
                <button
                  key={d}
                  type="button"
                  onClick={() => setSelectedDay(d)}
                  className={`text-left p-3 rounded-xl border transition-colors cursor-pointer ${
                    isSelected
                      ? 'border-slate-900 dark:border-blue-500 bg-slate-900 dark:bg-blue-600 text-white'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <p
                    className={`text-xs ${
                      isSelected ? 'text-slate-300 dark:text-blue-100' : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {info.weekday} · {info.dayNum}
                  </p>
                  <p className="mt-1 font-mono tabular-nums text-xs font-semibold">
                    {busyMins > 0 ? `${formatMinutes(busyMins)} busy` : 'No busy events'}
                  </p>
                  <p
                    className={`mt-0.5 text-[11px] font-mono tabular-nums ${
                      isSelected ? 'text-slate-200 dark:text-blue-100' : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {taskCount} growth task{taskCount === 1 ? '' : 's'}
                  </p>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Left: Merged Day Agenda */}
            <div className="lg:col-span-7 space-y-6">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                  <div>
                    <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Google Calendar Events · {formatDayShort(selectedDay).label}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      External busy commitments treated as unavailable time.
                    </p>
                  </div>
                  <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {dayCalendarEvents.length} event{dayCalendarEvents.length === 1 ? '' : 's'}
                  </span>
                </div>

                {dayCalendarEvents.length === 0 ? (
                  <div className="p-6 text-xs text-slate-500 dark:text-slate-400">
                    No Google Calendar events on {formatDayShort(selectedDay).label}.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-200 dark:divide-slate-800">
                    {dayCalendarEvents.map((ev) => (
                      <div
                        key={ev.id}
                        className="px-5 py-3.5 flex items-start justify-between gap-4"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            <span>
                              {ev.isAllDay
                                ? 'All day'
                                : `${formatTime12h(ev.startTime)} – ${formatTime12h(ev.endTime)}`}
                            </span>
                            {!ev.isAllDay && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{formatMinutes(ev.durationMinutes)}</span>
                              </>
                            )}
                            <span
                              className={`px-1.5 py-0.5 text-[11px] rounded border font-sans ${
                                ev.paceflowTaskId
                                  ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                                  : ev.isBusy
                                  ? 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                                  : 'bg-green-50 dark:bg-green-950/40 text-green-700 dark:text-green-300 border-green-200 dark:border-green-800'
                              }`}
                            >
                              {ev.paceflowTaskId ? 'PaceFlow Block' : ev.isBusy ? 'Busy' : 'Free'}
                            </span>
                          </div>
                          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                            {ev.summary}
                          </p>
                          {ev.location && (
                            <p className="text-xs text-slate-500 dark:text-slate-400">
                              {ev.location}
                            </p>
                          )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          {ev.htmlLink && (
                            <a
                              href={ev.htmlLink}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="Open in Google Calendar"
                              className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}
                          {ev.paceflowTaskId && isCalendarWritable && (
                            <button
                              type="button"
                              onClick={() => requestDeleteCalendarEventConfirmation(ev)}
                              title="Remove synced event from Google Calendar"
                              className="p-2 rounded-lg text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {selectedDayClassSessions.length > 0 && (
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                  <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                    <div>
                      <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                        University Classes · {formatDayShort(selectedDay).label}
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        Blocked class + prep/travel windows factored into daily free capacity.
                      </p>
                    </div>
                    <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {selectedDayClassSessions.length} session
                      {selectedDayClassSessions.length === 1 ? '' : 's'}
                    </span>
                  </div>
                  <div className="divide-y divide-slate-200 dark:divide-slate-800">
                    {selectedDayClassSessions.map((cls) => (
                      <div key={cls.sessionKey} className="px-5 py-3 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          <span>
                            {formatTime12h(cls.classStartTime)} – {formatTime12h(cls.classEndTime)}
                          </span>
                          <span>·</span>
                          <span>
                            Blocked {formatTime12h(cls.blockedStartTime)}–{formatTime12h(cls.blockedEndTime)}
                          </span>
                          <span>·</span>
                          <span className="font-sans">{cls.location}</span>
                        </div>
                        <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                          {cls.courseCode ? `${cls.courseCode} · ` : ''}
                          {cls.courseName}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                  <div>
                    <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Growth Tasks · {formatDayShort(selectedDay).label}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Internal Growth OS schedule with conflict checks.
                    </p>
                  </div>
                  {dayGrowthTasks.some((t) => !t.isDone) && isCalendarWritable && (
                    <button
                      type="button"
                      onClick={() =>
                        requestCalendarExportConfirmation(dayGrowthTasks.filter((t) => !t.isDone))
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Export Day</span>
                    </button>
                  )}
                </div>

                {dayGrowthTasks.length === 0 ? (
                  <div className="p-6 text-xs text-slate-500 dark:text-slate-400">
                    No PaceFlow Growth Tasks scheduled for {formatDayShort(selectedDay).label}.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-200 dark:divide-slate-800">
                    {dayGrowthTasks.map((task) => {
                      const taskConflicts = conflictTaskMap.get(task.id) ?? [];
                      const isSynced = syncedCalendarTaskIds.has(task.id);
                      const startStr = getTaskScheduledTime(task);
                      const endStr = getTaskEndTime(task);
                      return (
                        <div
                          key={task.id}
                          className="px-5 py-3.5 flex items-start justify-between gap-4"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                              <span>
                                {formatTime12h(startStr)} – {formatTime12h(endStr)}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>{formatMinutes(task.estimatedMinutes)}</span>
                              <span className="font-sans">· {CATEGORY_LABELS[task.category]}</span>
                              {isSynced && (
                                <span className="px-1.5 py-0.5 text-[11px] rounded border bg-green-50 dark:bg-green-950/40 text-green-700 dark:text-green-300 border-green-200 dark:border-green-800 font-sans">
                                  Synced
                                </span>
                              )}
                              {taskConflicts.length > 0 && (
                                <span className="px-1.5 py-0.5 text-[11px] rounded border bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800 font-sans">
                                  Overlaps {taskConflicts[0].eventTitle}
                                </span>
                              )}
                              {selectedDayClassOverlaps
                                .filter((o) => o.taskId === task.id)
                                .slice(0, 1)
                                .map((o) => (
                                  <span
                                    key={o.sessionKey}
                                    className="px-1.5 py-0.5 text-[11px] rounded border bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800 font-sans"
                                  >
                                    Overlaps {o.courseLabel}
                                  </span>
                                ))}
                            </div>
                            <p
                              className={`text-sm font-medium ${
                                task.isDone
                                  ? 'line-through text-slate-400 dark:text-slate-500'
                                  : 'text-slate-900 dark:text-slate-100'
                              }`}
                            >
                              {task.title}
                            </p>
                          </div>

                          {!task.isDone && isCalendarWritable && (
                            <button
                              type="button"
                              onClick={() => requestCalendarExportConfirmation([task])}
                              className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors shrink-0 cursor-pointer"
                            >
                              {isSynced ? 'Update Event' : 'Export'}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Right: Batch Export Approved Schedule Blocks */}
            <div className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                <div>
                  <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Export Approved Blocks
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Duplicate-safe sync to {selectedCalendar?.summary || 'Google Calendar'}.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleSelectAllDayForCalendar}
                  className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  Select Day
                </button>
              </div>

              {!isCalendarWritable && (
                <div className="px-5 py-3 bg-amber-50 dark:bg-amber-950/30 border-b border-amber-200 dark:border-amber-900/50 text-xs text-amber-800 dark:text-amber-200">
                  This calendar is read-only ({selectedCalendar?.accessRole}). Switch to a writable
                  calendar to export blocks.
                </div>
              )}

              {upcomingPendingTasks.length === 0 ? (
                <div className="p-5 text-xs text-slate-500 dark:text-slate-400">
                  No pending Growth Tasks in the next 7 days to export.
                </div>
              ) : (
                <>
                  <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-[420px] overflow-y-auto">
                    {upcomingPendingTasks.map((task) => {
                      const checked = selectedExportIds.has(task.id);
                      const isSynced = syncedCalendarTaskIds.has(task.id);
                      return (
                        <label
                          key={task.id}
                          className="px-5 py-3 flex items-start gap-3 hover:bg-slate-50/70 dark:hover:bg-slate-800/40 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleExportSelection(task.id)}
                            className="mt-1 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                                {formatDayShort(task.dayDate).label} ·{' '}
                                {formatTime12h(getTaskScheduledTime(task))}
                              </span>
                              {isSynced && (
                                <span className="text-[11px] font-medium text-green-600 dark:text-green-400">
                                  Synced
                                </span>
                              )}
                            </div>
                            <p className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate mt-0.5">
                              {task.title}
                            </p>
                          </div>
                        </label>
                      );
                    })}
                  </div>

                  <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 flex items-center justify-between gap-3">
                    <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {selectedExportIds.size} selected
                    </span>
                    <button
                      type="button"
                      disabled={selectedExportIds.size === 0 || !isCalendarWritable || syncing}
                      onClick={() => requestCalendarExportConfirmation()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Review &amp; Export</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </>
      ) : (
        /* Google Tasks Tab */
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left: Google Tasks List */}
          <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {selectedTaskList?.title || 'Google Tasks'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Toggle, remove (with confirmation), or import items into Today Focus.
                </p>
              </div>

              <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'needsAction', label: 'Open' },
                    { id: 'completed', label: 'Done' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setTasksFilter(tab.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                      tasksFilter === tab.id
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {monthTargets.length > 0 && (
              <div className="px-5 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-slate-500 dark:text-slate-400">
                  Link imported tasks to target:
                </span>
                <select
                  value={importTargetId}
                  onChange={(e) => setImportTargetId(e.target.value)}
                  className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-xs text-slate-700 dark:text-slate-200"
                >
                  <option value="general">General PaceFlow Task</option>
                  {monthTargets.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {filteredGoogleTasks.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No Google Tasks found in this list.
              </div>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-slate-800">
                {filteredGoogleTasks.map((gt) => {
                  const isDone = gt.status === 'completed';
                  return (
                    <div
                      key={gt.id}
                      className="px-5 py-3.5 flex items-start justify-between gap-4 hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                    >
                      <div className="flex items-start gap-3 min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={() => requestToggleGoogleTaskConfirmation(gt)}
                          aria-label={isDone ? `Reopen ${gt.title}` : `Complete ${gt.title}`}
                          className={`mt-0.5 w-5 h-5 rounded border flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
                            isDone
                              ? 'bg-green-600 border-green-600 text-white'
                              : 'border-slate-300 dark:border-slate-600 hover:border-slate-900'
                          }`}
                        >
                          {isDone && <Check className="w-3.5 h-3.5 stroke-[2.5]" />}
                        </button>

                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                            {gt.dueDate && (
                              <span className="font-mono tabular-nums">Due {gt.dueDate}</span>
                            )}
                            {gt.paceflowTaskId && (
                              <span className="px-1.5 py-0.5 text-[11px] rounded border bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800">
                                Linked to PaceFlow
                              </span>
                            )}
                          </div>
                          <p
                            className={`text-sm font-medium ${
                              isDone
                                ? 'line-through text-slate-400 dark:text-slate-500'
                                : 'text-slate-900 dark:text-slate-100'
                            }`}
                          >
                            {gt.title}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {!isDone && !gt.paceflowTaskId && (
                          <button
                            type="button"
                            disabled={importingTaskId === gt.id}
                            onClick={() => void handleImportGoogleTaskToToday(gt)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>{importingTaskId === gt.id ? 'Adding...' : 'Import'}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => requestDeleteGoogleTaskConfirmation(gt)}
                          title="Delete Google Task"
                          className="p-2 rounded-lg text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right: Export PaceFlow Tasks to Google Tasks */}
          <div className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Sync PaceFlow Tasks to Google Tasks
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Push upcoming Growth Tasks into {selectedTaskList?.title || 'My Tasks'}.
                </p>
              </div>
              <button
                type="button"
                onClick={handleSelectAllTodayForGoogleTasks}
                className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
              >
                Select Today
              </button>
            </div>

            {upcomingPendingTasks.length === 0 ? (
              <div className="p-5 text-xs text-slate-500 dark:text-slate-400">
                No pending PaceFlow tasks in the next 7 days.
              </div>
            ) : (
              <>
                <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-[420px] overflow-y-auto">
                  {upcomingPendingTasks.map((task) => {
                    const checked = selectedGoogleTasksExportIds.has(task.id);
                    const isSynced = syncedGoogleTaskIds.has(task.id);
                    return (
                      <label
                        key={task.id}
                        className="px-5 py-3 flex items-start gap-3 hover:bg-slate-50/70 dark:hover:bg-slate-800/40 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleGoogleTasksExportSelection(task.id)}
                          className="mt-1 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                              {formatDayShort(task.dayDate).label} · {formatMinutes(task.estimatedMinutes)}
                            </span>
                            {isSynced && (
                              <span className="text-[11px] font-medium text-green-600 dark:text-green-400">
                                Synced
                              </span>
                            )}
                          </div>
                          <p className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate mt-0.5">
                            {task.title}
                          </p>
                        </div>
                      </label>
                    );
                  })}
                </div>

                <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 flex items-center justify-between gap-3">
                  <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {selectedGoogleTasksExportIds.size} selected
                  </span>
                  <button
                    type="button"
                    disabled={selectedGoogleTasksExportIds.size === 0 || !selectedTaskListId || syncing}
                    onClick={() => requestGoogleTasksExportConfirmation()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <CheckSquare className="w-3.5 h-3.5" />
                    <span>Review &amp; Sync</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <WorkspaceConfirmModal
        isOpen={Boolean(pendingConfirmation)}
        title={pendingConfirmation?.title || ''}
        description={pendingConfirmation?.description || ''}
        targetLabel={pendingConfirmation?.targetLabel || ''}
        items={pendingConfirmation?.items || []}
        confirmLabel={pendingConfirmation?.confirmLabel || 'Confirm'}
        isDestructive={pendingConfirmation?.isDestructive}
        submitting={submittingConfirm}
        onConfirm={handleConfirmPending}
        onCancel={() => setPendingConfirmation(null)}
      />
    </div>
  );
}
