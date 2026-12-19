import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Bell,
  CalendarArrowUp,
  Check,
  CheckCircle2,
  Clock,
  LogOut,
  Menu,
  MessageCircle,
  Moon,
  Plus,
  Sun,
  X,
} from 'lucide-react';
import { computePerformanceProfile } from '../shared/adaptiveLearning';
import { addDaysToIsoDate } from '../shared/sleepSchedule';
import { AlarmsView } from './components/AlarmsView';
import { CalendarView } from './components/CalendarView';
import { ClassRoutineView } from './components/ClassRoutineView';
import { CoachChatView } from './components/CoachChatView';
import { CustomWorkloadModal } from './components/CustomWorkloadModal';
import { DistributionView } from './components/distribution/DistributionView';
import { EnvironmentCategoriesView } from './components/EnvironmentCategoriesView';
import { ExecutionHistoryInsightsView } from './components/ExecutionHistoryInsightsView';
import { IntegrationsView } from './components/IntegrationsView';
import { LanguageSwitcher } from './components/LanguageSwitcher';
import { MobileNavDrawer } from './components/MobileNavDrawer';
import { MonthlyView } from './components/MonthlyView';
import {
  NotificationActionModal,
  type NotificationActionRequest,
} from './components/NotificationActionModal';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PlaceAlarmModal, type PlaceAlarmSavePayload } from './components/PlaceAlarmModal';
import { PlaceAlarmsView } from './components/PlaceAlarmsView';
import { PlaceAlarmTriggerModal } from './components/PlaceAlarmTriggerModal';
import { PWAInstallButton } from './components/PWAInstallButton';
import { CalendarFollowNotice } from './components/CalendarFollowNotice';
import { EmergencyTaskModal } from './components/EmergencyTaskModal';
import { RescheduleModal } from './components/RescheduleModal';
import { ScheduleResetModal } from './components/ScheduleResetModal';
import { ScheduleRevisionModal } from './components/ScheduleRevisionModal';
import { SignInView } from './components/SignInView';
import { SleepScheduleView } from './components/SleepScheduleView';
import { TargetModal } from './components/TargetModal';
import { TaskDetailModal } from './components/TaskDetailModal';
import { TodayView } from './components/TodayView';
import { WeeklyReflectionPrompt } from './components/WeeklyReflectionPrompt';
import { WeeklyView } from './components/WeeklyView';
import { signOutUser } from './firebase';
import { useAlarmScheduler } from './hooks/useAlarmScheduler';
import { useCalendarFollowsPlan } from './hooks/useCalendarFollowsPlan';
import { useGoogleWorkspace } from './hooks/useGoogleWorkspace';
import { useNotionIntegration } from './hooks/useNotionIntegration';
import { usePlaceAlarmMonitor } from './hooks/usePlaceAlarmMonitor';
import {
  type TaskUndoSnapshot,
  toTaskUndoSnapshot,
  useWorkspaceData,
  WorkspaceMutationEvent,
} from './hooks/useWorkspaceData';
import { I18nProvider, type TranslationKey, useI18n } from './i18n';
import {
  proposeMoveNextDay,
  triggerNotificationRescheduleAction,
  triggerNotificationSnoozeAction,
  triggerNotificationStartAction,
  validateSwitchWithBacklog,
  validateTaskSwap,
} from './services/apiClient';
import {
  ActiveTab,
  DailyTask,
  MonthlyTarget,
  MoveNextDayProposalResponse,
  PlaceAlarm,
  ScheduleResetResult,
  ScheduleRevisionProposal,
  SwapTasksValidationResponse,
  SwitchTaskValidationResponse,
} from './types';
import { formatTime12h, getTaskScheduledTime } from './utils/alarmUtils';
import {
  formatMinutes,
  getDhakaMonthKey,
  getDhakaTodayDate,
  getMonthLabel,
} from './utils/dateUtils';
import {
  buildHashUrlForTab,
  parseActiveTabFromLocation,
  WORKSPACE_NAV_ITEMS,
} from './utils/navigation';

/** The planner counts the whole waking day; the forms warn only about more than that. */
const WAKING_DAY_MINUTES = 16 * 60;

export default function App() {
  const onWorkspaceMutationRef = useRef<(event: WorkspaceMutationEvent) => void>(() => {});
  const handleWorkspaceMutation = useCallback((event: WorkspaceMutationEvent) => {
    onWorkspaceMutationRef.current(event);
  }, []);

  const workspace = useWorkspaceData(handleWorkspaceMutation);

  return (
    <I18nProvider
      userPreferredLanguage={workspace.profile?.preferredLanguage}
      onPersistLanguage={workspace.updateLanguagePreference}
    >
      <AppShell
        workspace={workspace}
        onWorkspaceMutationRef={onWorkspaceMutationRef}
      />
    </I18nProvider>
  );
}

function AppShell({
  workspace,
  onWorkspaceMutationRef,
}: {
  workspace: ReturnType<typeof useWorkspaceData>;
  onWorkspaceMutationRef: React.MutableRefObject<(event: WorkspaceMutationEvent) => void>;
}) {
  const { t, formatNumber } = useI18n();

  const {
    user,
    authReady,
    profile,
    targets,
    tasks,
    situationLogs,
    classRoutines,
    classExceptions,
    sleepSchedules,
    sleepOverrides,
    environmentCategories,
    subcategories,
    placeAlarms,
    placeAlarmEvents,
    taskExecutionLogs,
    dailyReviews,
    storedPerformanceProfile,
    performanceSnapshots,
    schedulingFeedback,
    loadingData,
    dataError,
    updateCapacitySettings,
    updateAlarmSettings,
    getScheduleResetPreview,
    resetScheduleWorkspace,
    createTarget,
    updateTarget,
    adjustTargetProgress,
    carryOverTargetToNextMonth,
    deleteTarget,
    seedStarterTargets,
    createTask,
    createCustomTask,
    updateTaskDetails,
    scheduleBacklogTask,
    sendTaskToBacklog,
    markTaskPartialComplete,
    splitTaskIntoSessions,
    mergeCompatibleTasks,
    swapTasks,
    switchScheduledWithBacklog,
    restoreTaskSnapshots,
    updateTaskAlarm,
    startTaskSession,
    toggleTaskDone,
    rescheduleTask,
    rescheduleTaskWithSlot,
    reorderTasks,
    deleteTask,
    applyApprovedRevision,
    createClassRoutine,
    editClassRoutineWithScope,
    toggleClassRoutineEnabled,
    deleteClassRoutine,
    saveClassException,
    deleteClassException,
    saveSleepScheduleDay,
    resetDefaultSleepSchedule,
    upsertSleepOverride,
    deleteSleepOverride,
    saveEnvironmentCategory,
    archiveEnvironmentCategory,
    reorderEnvironmentCategories,
    deleteEnvironmentCategory,
    mergeEnvironmentCategories,
    assignEnvironmentsToLegacyItems,
    saveSubcategory,
    toggleSubcategoryStatus,
    reorderSubcategories,
    deleteSubcategorySafely,
    saveDailyJournal,
    deleteDailyLog,
    createPlaceAlarm,
    updatePlaceAlarm,
    togglePlaceAlarmActive,
    snoozePlaceAlarm,
    deletePlaceAlarm,
    persistPlaceAlarmEvaluation,
    saveDailyReview,
    recomputeAndSavePerformanceProfile,
    toggleAdaptiveCategory,
    submitSchedulingFeedback,
    resetPerformanceProfile,
    recordPeriodSnapshot,
    aiProviderSettings,
    saveAIProviderSettings,
  } = workspace;

  const notionIntegration = useNotionIntegration(user);

  useEffect(() => {
    onWorkspaceMutationRef.current = (event) => {
      notionIntegration.queueWorkspaceMutation(event);
    };
  }, [notionIntegration]);

  const [activeTab, setActiveTab] = useState<ActiveTab>(() => {
    if (typeof window === 'undefined') return 'today';
    return parseActiveTabFromLocation(window.location.hash, window.history.state);
  });
  const activeTabRef = useRef<ActiveTab>(activeTab);
  activeTabRef.current = activeTab;
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const hamburgerButtonRef = useRef<HTMLButtonElement | null>(null);

  const navigateToTab = useCallback((nextTab: ActiveTab) => {
    setMobileDrawerOpen(false);
    if (
      typeof window !== 'undefined' &&
      (activeTabRef.current !== nextTab ||
        parseActiveTabFromLocation(window.location.hash, window.history.state) !== nextTab)
    ) {
      const nextUrl = buildHashUrlForTab(window.location, nextTab);
      window.history.pushState({ tab: nextTab }, '', nextUrl);
    }
    setActiveTab(nextTab);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncTabFromBrowser = (historyState?: unknown) => {
      const nextTab = parseActiveTabFromLocation(
        window.location.hash,
        historyState
      );
      setActiveTab(nextTab);
      setMobileDrawerOpen(false);
    };
    const onPopState = (event: PopStateEvent) => {
      syncTabFromBrowser(event.state);
    };
    const onHashChange = () => {
      syncTabFromBrowser(null);
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, []);

  const [selectedMonth, setSelectedMonth] = useState<string>(() => getDhakaMonthKey());
  const [targetModalOpen, setTargetModalOpen] = useState(false);
  const [editingTarget, setEditingTarget] = useState<MonthlyTarget | null>(null);
  const [weeklyPromptOpen, setWeeklyPromptOpen] = useState(false);
  const [revisionProposal, setRevisionProposal] = useState<ScheduleRevisionProposal | null>(null);
  const [applyingRevision, setApplyingRevision] = useState(false);
  const [revisionError, setRevisionError] = useState<string | null>(null);
  const [scheduleResetOpen, setScheduleResetOpen] = useState(false);
  const [resetBannerMessage, setResetBannerMessage] = useState<string | null>(null);
  const [rescheduleTarget, setRescheduleTarget] = useState<{
    task: DailyTask;
    notificationId?: string;
  } | null>(null);
  const [customWorkloadDate, setCustomWorkloadDate] = useState<string | null>(null);
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  /** Counts plans applied outside the Schedule screen, which then loads the latest one. */
  const [plansAppliedElsewhere, setPlansAppliedElsewhere] = useState(0);
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const [undoState, setUndoState] = useState<{
    label: string;
    snapshots: TaskUndoSnapshot[];
  } | null>(null);
  const [nextDayModal, setNextDayModal] = useState<{
    task: DailyTask;
    proposal: MoveNextDayProposalResponse | null;
    chosenDate: string;
    chosenTime: string;
    loading: boolean;
    submitting: boolean;
    error: string | null;
  } | null>(null);
  const [swapModal, setSwapModal] = useState<{
    sourceTask: DailyTask;
    mode: 'swap' | 'switch_backlog';
    targetTaskId: string;
    displacedAction: 'backlog' | 'reschedule';
    swapValidation: SwapTasksValidationResponse | null;
    switchValidation: SwitchTaskValidationResponse | null;
    loading: boolean;
    submitting: boolean;
    error: string | null;
  } | null>(null);
  const [notificationActionReq, setNotificationActionReq] =
    useState<NotificationActionRequest | null>(null);
  const [placeAlarmModalState, setPlaceAlarmModalState] = useState<{
    open: boolean;
    editingAlarm?: PlaceAlarm | null;
    initialTask?: DailyTask | null;
  }>({ open: false });
  const [pendingPlaceAction, setPendingPlaceAction] = useState<{
    action: string;
    placeAlarmIds: string[];
    transition: 'ENTER' | 'EXIT';
  } | null>(null);
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('paceflow_theme') === 'dark';
  });

  useEffect(() => {
    const onQuotaExceeded = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add('dark');
      localStorage.setItem('paceflow_theme', 'dark');
    } else {
      root.classList.remove('dark');
      localStorage.setItem('paceflow_theme', 'light');
    }
  }, [isDark]);

  const todayDate = useMemo(() => getDhakaTodayDate(), []);

  const {
    activeAlarm,
    triggerKnockForTask,
    dismissAlarm,
    snoozeAlarm,
  } = useAlarmScheduler({
    todayDate,
    tasks,
    autoAlarmEnabled: profile?.autoAlarmEnabled !== false,
    whatsappNumber: profile?.whatsappNumber || '',
    knockStyle: profile?.knockStyle || 'banglish',
    onUpdateTaskAlarm: updateTaskAlarm,
  });

  const placeMonitor = usePlaceAlarmMonitor({
    placeAlarms,
    tasks,
    onPersistEvaluation: persistPlaceAlarmEvaluation,
  });

  const googleWorkspace = useGoogleWorkspace(tasks, todayDate, user);
  const calendarFollow = useCalendarFollowsPlan({
    uid: user?.uid,
    tasks,
    isConnected: googleWorkspace.isConnected,
    onSync: googleWorkspace.followSchedule,
    onConnect: googleWorkspace.connect,
  });

  const detailTask = useMemo(
    () => (detailTaskId ? tasks.find((t) => t.id === detailTaskId) ?? null : null),
    [detailTaskId, tasks]
  );

  const detailTaskPlaceAlarms = useMemo(
    () => (detailTask ? placeAlarms.filter((a) => a.linkedTaskId === detailTask.id) : []),
    [detailTask, placeAlarms]
  );

  const activePerformanceProfile = useMemo(
    () =>
      storedPerformanceProfile ??
      (user
        ? computePerformanceProfile({
            ownerId: user.uid,
            logs: taskExecutionLogs,
            feedback: schedulingFeedback,
          })
        : null),
    [storedPerformanceProfile, user, taskExecutionLogs, schedulingFeedback]
  );

  const serializedExistingTasksForValidation = useMemo(
    () =>
      tasks.map((t) => ({
        id: t.id,
        targetId: t.targetId,
        dayDate: t.dayDate,
        title: t.title,
        category: t.category,
        environmentCategoryId: t.environmentCategoryId,
        subcategoryId: t.subcategoryId,
        subcategory: t.subcategory,
        plannedUnits: t.plannedUnits,
        unitLabel: t.unitLabel,
        estimatedMinutes: t.estimatedMinutes,
        timeBlock: t.timeBlock,
        scheduledTime: t.scheduledTime,
        isDone: t.isDone,
        status: t.status,
        locked: t.locked,
        priority: t.priority,
        dueDate: t.dueDate,
        dependsOnTaskIds: t.dependsOnTaskIds,
        preferredTimeOfDay: t.preferredTimeOfDay,
        flexibility: t.flexibility,
        schedulingPreferences: t.schedulingPreferences,
      })),
    [tasks]
  );

  const openEmergency = useCallback(() => setEmergencyOpen(true), []);
  const closeEmergency = useCallback(() => setEmergencyOpen(false), []);
  const dayRoutine = useMemo(
    () => ({
      classRoutines,
      classExceptions,
      sleepSchedules,
      sleepOverrides,
      externalBusyBlocks: googleWorkspace.busyBlockInputs,
    }),
    [classRoutines, classExceptions, sleepSchedules, sleepOverrides, googleWorkspace.busyBlockInputs]
  );

  const handleUndo = useCallback(async () => {
    if (!undoState) return;
    await restoreTaskSnapshots(undoState.snapshots);
    setUndoState(null);
  }, [undoState, restoreTaskSnapshots]);

  const handleSendToBacklog = useCallback(
    async (task: DailyTask) => {
      setUndoState({
        label: `Moved "${task.title}" to Backlog`,
        snapshots: [toTaskUndoSnapshot(task)],
      });
      await sendTaskToBacklog(task);
    },
    [sendTaskToBacklog]
  );

  const handleScheduleBacklogTask = useCallback(
    async (task: DailyTask, dayDate: string, scheduledTime: string) => {
      setUndoState({
        label: `Scheduled "${task.title}" on ${dayDate}`,
        snapshots: [toTaskUndoSnapshot(task)],
      });
      await scheduleBacklogTask(task, dayDate, scheduledTime);
    },
    [scheduleBacklogTask]
  );

  const handleMergeCompatible = useCallback(
    async (primary: DailyTask, secondary: DailyTask) => {
      setUndoState({
        label: `Merged "${secondary.title}" into "${primary.title}"`,
        snapshots: [toTaskUndoSnapshot(primary), toTaskUndoSnapshot(secondary)],
      });
      await mergeCompatibleTasks(primary, secondary);
    },
    [mergeCompatibleTasks]
  );

  const handleMoveToNextDay = useCallback(
    async (task: DailyTask) => {
      const defaultNext = addDaysToIsoDate(task.dayDate, 1);
      const fallbackTime = getTaskScheduledTime(task);
      setNextDayModal({
        task,
        proposal: null,
        chosenDate: defaultNext,
        chosenTime: fallbackTime,
        loading: true,
        submitting: false,
        error: null,
      });

      try {
        const proposal = await proposeMoveNextDay({
          taskId: task.id,
          todayDate,
          availableMinutes: profile?.dailyCapacityMinutes ?? 240,
          weekendMinutes: profile?.weekendCapacityMinutes ?? 300,
          availabilityMode: 'full_day',
          existingTasks: serializedExistingTasksForValidation,
          classRoutines,
          classExceptions,
          externalBusyBlocks: googleWorkspace.busyBlockInputs,
          sleepSchedules,
          sleepOverrides,
          environmentCategories,
          subcategories,
        });
        const bestAlt = proposal.alternativeDates[0];
        setNextDayModal((prev) =>
          prev && prev.task.id === task.id
            ? {
                ...prev,
                proposal,
                chosenDate: proposal.suggestedStartTime
                  ? proposal.toDate
                  : bestAlt?.dayDate || proposal.toDate,
                chosenTime:
                  proposal.suggestedStartTime || bestAlt?.startTime || fallbackTime,
                loading: false,
              }
            : prev
        );
      } catch (err) {
        setNextDayModal((prev) =>
          prev && prev.task.id === task.id
            ? {
                ...prev,
                loading: false,
                error:
                  err instanceof Error
                    ? err.message
                    : 'Failed to analyze next-day conflicts.',
              }
            : prev
        );
      }
    },
    [
      todayDate,
      profile,
      serializedExistingTasksForValidation,
      classRoutines,
      classExceptions,
      googleWorkspace.busyBlockInputs,
      sleepSchedules,
      sleepOverrides,
      environmentCategories,
      subcategories,
    ]
  );

  const handleDropTaskToDay = useCallback(
    async (task: DailyTask, targetDayDate: string) => {
      if (task.dayDate === targetDayDate) return;
      if (targetDayDate === addDaysToIsoDate(task.dayDate, 1)) {
        await handleMoveToNextDay(task);
        return;
      }
      setRescheduleTarget({ task: { ...task, dayDate: targetDayDate } });
    },
    [handleMoveToNextDay]
  );

  const runSwapOrSwitchValidation = useCallback(
    async (params: {
      sourceTask: DailyTask;
      mode: 'swap' | 'switch_backlog';
      targetTaskId: string;
      displacedAction: 'backlog' | 'reschedule';
    }) => {
      const { sourceTask, mode, targetTaskId, displacedAction } = params;
      if (!targetTaskId) return;
      setSwapModal((prev) =>
        prev ? { ...prev, loading: true, error: null } : prev
      );
      try {
        if (mode === 'swap') {
          const res = await validateTaskSwap({
            taskAId: sourceTask.id,
            taskBId: targetTaskId,
            todayDate,
            availableMinutes: profile?.dailyCapacityMinutes ?? 240,
            weekendMinutes: profile?.weekendCapacityMinutes ?? 300,
            availabilityMode: 'full_day',
            existingTasks: serializedExistingTasksForValidation,
            classRoutines,
            classExceptions,
            externalBusyBlocks: googleWorkspace.busyBlockInputs,
            sleepSchedules,
            sleepOverrides,
            environmentCategories,
            subcategories,
          });
          setSwapModal((prev) =>
            prev
              ? {
                  ...prev,
                  swapValidation: res,
                  switchValidation: null,
                  loading: false,
                }
              : prev
          );
        } else {
          const isSourceBacklog = sourceTask.status === 'unscheduled';
          const res = await validateSwitchWithBacklog({
            scheduledTaskId: isSourceBacklog ? targetTaskId : sourceTask.id,
            backlogTaskId: isSourceBacklog ? sourceTask.id : targetTaskId,
            displacedAction,
            todayDate,
            availableMinutes: profile?.dailyCapacityMinutes ?? 240,
            weekendMinutes: profile?.weekendCapacityMinutes ?? 300,
            availabilityMode: 'full_day',
            existingTasks: serializedExistingTasksForValidation,
            classRoutines,
            classExceptions,
            externalBusyBlocks: googleWorkspace.busyBlockInputs,
            sleepSchedules,
            sleepOverrides,
            environmentCategories,
            subcategories,
          });
          setSwapModal((prev) =>
            prev
              ? {
                  ...prev,
                  switchValidation: res,
                  swapValidation: null,
                  loading: false,
                }
              : prev
          );
        }
      } catch (err) {
        setSwapModal((prev) =>
          prev
            ? {
                ...prev,
                loading: false,
                error:
                  err instanceof Error
                    ? err.message
                    : 'Unable to validate task swap.',
              }
            : prev
        );
      }
    },
    [
      todayDate,
      profile,
      serializedExistingTasksForValidation,
      classRoutines,
      classExceptions,
      googleWorkspace.busyBlockInputs,
      sleepSchedules,
      sleepOverrides,
      environmentCategories,
      subcategories,
    ]
  );

  const handleOpenSwapPicker = useCallback(
    (sourceTask: DailyTask) => {
      const isSourceBacklog = sourceTask.status === 'unscheduled';
      const scheduledCandidates = tasks.filter(
        (t) =>
          t.id !== sourceTask.id &&
          !t.isDone &&
          t.status !== 'unscheduled' &&
          t.status !== 'cancelled'
      );
      const backlogCandidates = tasks.filter(
        (t) => t.id !== sourceTask.id && t.status === 'unscheduled' && !t.isDone
      );

      const initialMode: 'swap' | 'switch_backlog' = isSourceBacklog
        ? 'switch_backlog'
        : backlogCandidates.length > 0 && scheduledCandidates.length === 0
        ? 'switch_backlog'
        : 'swap';
      const initialTargetId = isSourceBacklog
        ? scheduledCandidates[0]?.id || ''
        : initialMode === 'switch_backlog'
        ? backlogCandidates[0]?.id || ''
        : scheduledCandidates[0]?.id || backlogCandidates[0]?.id || '';

      setSwapModal({
        sourceTask,
        mode: initialMode,
        targetTaskId: initialTargetId,
        displacedAction: 'backlog',
        swapValidation: null,
        switchValidation: null,
        loading: Boolean(initialTargetId),
        submitting: false,
        error: null,
      });

      if (initialTargetId) {
        void runSwapOrSwitchValidation({
          sourceTask,
          mode: initialMode,
          targetTaskId: initialTargetId,
          displacedAction: 'backlog',
        });
      }
    },
    [tasks, runSwapOrSwitchValidation]
  );

  const handleIncomingNotificationAction = useCallback(
    (req: NotificationActionRequest) => {
      if (!req.taskId) return;
      if (req.action === 'reschedule') {
        const matched = tasks.find((t) => t.id === req.taskId);
        if (matched) {
          setRescheduleTarget({ task: matched, notificationId: req.notificationId });
          return;
        }
      }
      setNotificationActionReq(req);
    },
    [tasks]
  );

  const handleIncomingPlaceAlarmAction = useCallback(
    (payload: { action: string; placeAlarmIds: string[]; transition?: 'ENTER' | 'EXIT' }) => {
      if (!payload.placeAlarmIds.length) return;
      const transition = payload.transition === 'EXIT' ? 'EXIT' : 'ENTER';
      if (payload.action === 'snooze_30') {
        void Promise.all(payload.placeAlarmIds.map((id) => snoozePlaceAlarm(id, 30)));
        return;
      }
      if (payload.action === 'start') {
        const matchedAlarm = placeAlarms.find((a) => payload.placeAlarmIds.includes(a.id));
        const linkedTask = matchedAlarm?.linkedTaskId
          ? tasks.find((t) => t.id === matchedAlarm.linkedTaskId)
          : undefined;
        if (linkedTask && !linkedTask.isDone) {
          void startTaskSession(linkedTask);
          void triggerNotificationStartAction(linkedTask.id).catch(() => {});
        }
        placeMonitor.openGroupedTriggerForAlarmIds(payload.placeAlarmIds, transition);
        return;
      }
      placeMonitor.openGroupedTriggerForAlarmIds(payload.placeAlarmIds, transition);
    },
    [placeAlarms, tasks, snoozePlaceAlarm, startTaskSession, placeMonitor]
  );

  // Parse notification action query params on cold open
  useEffect(() => {
    if (typeof window === 'undefined' || !user) return;
    const params = new URLSearchParams(window.location.search);
    const action = params.get('notificationAction');
    const taskId = params.get('taskId');
    const notificationId = params.get('notificationId') || undefined;
    if (action && taskId) {
      handleIncomingNotificationAction({ action, taskId, notificationId });
      params.delete('notificationAction');
      params.delete('taskId');
      params.delete('notificationId');
      const nextSearch = params.toString();
      const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState(window.history.state ?? {}, '', cleanUrl);
    }

    const placeAction = params.get('placeAlarmAction');
    const placeIdsRaw = params.get('placeAlarmIds');
    const placeTransition = params.get('transition') === 'EXIT' ? 'EXIT' : 'ENTER';
    if (placeAction && placeIdsRaw) {
      const ids = placeIdsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length > 0) {
        setPendingPlaceAction({
          action: placeAction,
          placeAlarmIds: ids,
          transition: placeTransition,
        });
      }
      params.delete('placeAlarmAction');
      params.delete('placeAlarmIds');
      params.delete('transition');
      const nextSearch = params.toString();
      const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState(window.history.state ?? {}, '', cleanUrl);
    }
  }, [user, handleIncomingNotificationAction]);

  // Execute deferred cold-open Place Alarm action once alarms finish hydrating
  useEffect(() => {
    if (!pendingPlaceAction || loadingData || placeAlarms.length === 0) return;
    handleIncomingPlaceAlarmAction(pendingPlaceAction);
    setPendingPlaceAction(null);
  }, [pendingPlaceAction, loadingData, placeAlarms.length, handleIncomingPlaceAlarmAction]);

  // Listen for Service Worker postMessage when user taps a Web Push notification while app is open
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: string;
        action?: string;
        taskId?: string;
        notificationId?: string;
        placeAlarmIds?: string[];
        transition?: 'ENTER' | 'EXIT';
      } | null;
      if (data?.type === 'PACEFLOW_NOTIFICATION_ACTION' && data.taskId) {
        handleIncomingNotificationAction({
          action: data.action || 'open',
          taskId: data.taskId,
          notificationId: data.notificationId || undefined,
        });
      }
      if (data?.type === 'PACEFLOW_PLACE_ALARM_ACTION' && Array.isArray(data.placeAlarmIds)) {
        handleIncomingPlaceAlarmAction({
          action: data.action || 'open',
          placeAlarmIds: data.placeAlarmIds,
          transition: data.transition,
        });
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [handleIncomingNotificationAction, handleIncomingPlaceAlarmAction]);

  const monthOptions = useMemo(() => {
    const [yr, mo] = todayDate.split('-').map(Number);
    const opts: string[] = [];
    for (let offset = -1; offset <= 3; offset++) {
      const d = new Date(Date.UTC(yr || 2026, (mo || 1) - 1 + offset, 1));
      opts.push(
        `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
      );
    }
    return opts;
  }, [todayDate]);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center">
        <p className="text-sm text-slate-500 dark:text-slate-400">{t('app.loading')}</p>
      </div>
    );
  }

  if (!user) {
    return <SignInView />;
  }

  const activeNav =
    WORKSPACE_NAV_ITEMS.find((item) => item.id === activeTab) ?? WORKSPACE_NAV_ITEMS[0];

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-60 lg:shrink-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="px-6 py-5 border-b border-slate-200 dark:border-slate-800">
          <span className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap">
            PaceFlow
          </span>
        </div>

        <nav className="flex-1 p-4 space-y-1" aria-label="Workspace navigation">
          {WORKSPACE_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const showPlaceMonitorDot =
              item.id === 'places' && (placeMonitor.activeTriggerCount > 0 || placeMonitor.isMonitoring);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateToTab(item.id)}
                aria-current={active ? 'page' : undefined}
                className={`w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-slate-900 dark:bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{t(`nav.${item.id}.label` as TranslationKey)}</span>
                </span>
                {showPlaceMonitorDot && (
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                      placeMonitor.activeTriggerCount > 0
                        ? 'bg-amber-500 text-slate-950 font-bold'
                        : active
                        ? 'bg-white/20 text-white'
                        : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                    }`}
                  >
                    {placeMonitor.activeTriggerCount > 0 ? placeMonitor.activeTriggerCount : 'LIVE'}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              {t('language.title')}
            </span>
            <LanguageSwitcher compact />
          </div>

          <button
            type="button"
            onClick={() => setIsDark((d) => !d)}
            className="w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <span>{isDark ? t('nav.darkMode') : t('nav.lightMode')}</span>
            {isDark ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />}
          </button>

          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
            <div className="min-w-0">
              <p className="text-xs font-medium text-slate-900 dark:text-slate-100 truncate">
                {profile?.displayName || user.displayName || 'Workspace'}
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {user.email}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void signOutUser()}
              title={t('nav.signOut')}
              aria-label={t('nav.signOut')}
              className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="sticky top-0 z-30 h-14 lg:h-16 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 sm:px-6 lg:px-8 flex items-center justify-between gap-2 sm:gap-4">
          <div className="flex items-center gap-1.5 sm:gap-2 text-sm min-w-0 flex-1">
            <button
              ref={hamburgerButtonRef}
              type="button"
              onClick={() => setMobileDrawerOpen(true)}
              aria-label="Open navigation menu"
              aria-expanded={mobileDrawerOpen}
              aria-controls="mobile-nav-drawer"
              className="lg:hidden -ml-1.5 min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 transition-colors cursor-pointer shrink-0"
            >
              <Menu className="w-5 h-5" aria-hidden="true" />
            </button>
            <span className="lg:hidden font-display text-base sm:text-sm font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0">
              PaceFlow
            </span>
            <span className="hidden min-[360px]:inline lg:hidden text-slate-300 dark:text-slate-700 shrink-0">
              /
            </span>
            <span className="hidden lg:inline text-slate-500 dark:text-slate-400 whitespace-nowrap">
              {getMonthLabel(selectedMonth)}
            </span>
            <span className="hidden lg:inline text-slate-300 dark:text-slate-700">/</span>
            <span className="hidden min-[360px]:inline sm:hidden font-display font-semibold text-slate-900 dark:text-slate-100 truncate">
              {t(`nav.${activeNav.id}.short` as TranslationKey)}
            </span>
            <span className="hidden sm:inline font-display font-semibold text-slate-900 dark:text-slate-100 truncate">
              {t(`nav.${activeNav.id}.label` as TranslationKey)}
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            <select
              value={selectedMonth}
              onChange={(e) => setSelectedMonth(e.target.value)}
              aria-label={t('settings.activeMonth')}
              className="hidden sm:block rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              {monthOptions.map((m) => (
                <option key={m} value={m}>
                  {getMonthLabel(m)}
                </option>
              ))}
            </select>

            <LanguageSwitcher compact className="hidden sm:inline-flex" />

            <PWAInstallButton />

            <button
              type="button"
              onClick={() => setIsDark((d) => !d)}
              aria-label={isDark ? t('nav.lightMode') : t('nav.darkMode')}
              className="lg:hidden min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 cursor-pointer"
            >
              {isDark ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={() => {
                setEditingTarget(null);
                setTargetModalOpen(true);
              }}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <Plus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="sm:hidden">{t('month.newTarget')}</span>
              <span className="hidden sm:inline">{t('month.newTarget')}</span>
            </button>
          </div>
        </header>

        <main className="flex-1 min-w-0 max-w-6xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
          {gmpQuotaExceeded && (
            <div
              role="alert"
              className="sticky top-16 z-50 rounded-xl border border-amber-400 bg-amber-50 dark:bg-amber-950/90 px-4 py-3 text-xs text-amber-950 dark:text-amber-100 shadow-md flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold">{t('app.gmpQuotaTitle')}</span>{' '}
                  {t('app.gmpQuotaBody')}{' '}
                  <a
                    href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline font-semibold"
                  >
                    {t('app.gmpQuotaGuide')}
                  </a>
                  .
                </div>
              </div>
              <button
                type="button"
                onClick={() => setGmpQuotaExceeded(false)}
                className="px-2.5 py-1 rounded border border-amber-300 dark:border-amber-700 text-[11px] font-semibold hover:bg-amber-100 dark:hover:bg-amber-900 cursor-pointer shrink-0"
              >
                {t('app.dismiss')}
              </button>
            </div>
          )}
          <OfflineIndicator />
          <CalendarFollowNotice
            state={calendarFollow.state}
            isConnecting={googleWorkspace.connecting}
            onConnect={() => void calendarFollow.connectAndRetry()}
            onRetry={calendarFollow.retry}
            onDismiss={calendarFollow.dismiss}
          />
          {resetBannerMessage && (
            <div
              role="status"
              className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-200 flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{resetBannerMessage}</span>
              </div>
              <button
                type="button"
                onClick={() => setResetBannerMessage(null)}
                aria-label={t('app.close')}
                className="p-1 rounded hover:bg-emerald-100 dark:hover:bg-emerald-900/50 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
          {dataError && (
            <div className="rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-sm text-red-700 dark:text-red-300">
              {dataError}
            </div>
          )}

          {activeAlarm && (
            <div
              role="alert"
              className="rounded-xl border border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 text-xs font-medium text-blue-700 dark:text-blue-300 font-mono tabular-nums">
                  <Bell className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('app.scheduledAlarmTitle', { time: formatTime12h(activeAlarm.scheduledTime) })}</span>
                  {activeAlarm.deliveredVia === 'whatsapp_cloud' && (
                    <span>{t('app.sentToWhatsapp')}</span>
                  )}
                  {activeAlarm.deliveredVia === 'webhook' && (
                    <span>{t('app.sentViaWebhook')}</span>
                  )}
                </div>
                <p className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {activeAlarm.task.title}
                </p>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  {activeAlarm.message}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={async () => {
                    await toggleTaskDone(activeAlarm.task);
                    dismissAlarm();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{t('app.markDone')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void snoozeAlarm(15)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>{t('app.snooze15m')}</span>
                </button>
                <a
                  href={activeAlarm.waMeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg bg-green-600 text-white hover:bg-green-700 transition-colors whitespace-nowrap"
                >
                  <MessageCircle className="w-3.5 h-3.5" />
                  <span>{t('app.openWhatsapp')}</span>
                </a>
                <button
                  type="button"
                  onClick={dismissAlarm}
                  aria-label={t('app.dismissAlarmAria')}
                  className="p-2 rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-white/60 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          <WeeklyReflectionPrompt
            todayDate={todayDate}
            logs={situationLogs}
            defaultAvailableMinutes={profile?.dailyCapacityMinutes ?? 240}
            manualOpen={weeklyPromptOpen}
            onCloseManual={() => setWeeklyPromptOpen(false)}
            onSaveJournal={saveDailyJournal}
          />

          {activeTab === 'today' && (
            <TodayView
              todayDate={todayDate}
              monthKey={selectedMonth}
              targets={targets}
              tasks={tasks}
              situationLogs={situationLogs}
              defaultMinutes={profile?.dailyCapacityMinutes ?? 240}
              loading={loadingData}
              onToggleTask={toggleTaskDone}
              onUpdateTaskAlarm={updateTaskAlarm}
              onKnockWhatsApp={(task) => triggerKnockForTask(task, false)}
              onRescheduleTask={rescheduleTask}
              onReorderTasks={reorderTasks}
              onDeleteTask={deleteTask}
              onCreateTask={createTask}
              onSeedStarters={() => seedStarterTargets(selectedMonth)}
              onSaveJournal={saveDailyJournal}
              onDeleteLog={deleteDailyLog}
              onOpenWeeklyReflection={() => setWeeklyPromptOpen(true)}
              onGoToMonthly={() => navigateToTab('month')}
              onGoToAlarms={() => navigateToTab('alarms')}
              onOpenDistributionPlanner={() => navigateToTab('distribution')}
              onAddEmergency={openEmergency}
              calendarConnected={googleWorkspace.isConnected}
              calendarConnecting={googleWorkspace.connecting}
              todayBusyMinutes={googleWorkspace.busyMinutesByDay.get(todayDate) || 0}
              externalBusyBlocks={googleWorkspace.busyBlockInputs}
              conflicts={googleWorkspace.conflicts}
              onConnectCalendar={googleWorkspace.connect}
              onGoToCalendar={() => navigateToTab('calendar')}
              classRoutines={classRoutines}
              classExceptions={classExceptions}
              onGoToClasses={() => navigateToTab('classes')}
              sleepSchedules={sleepSchedules}
              sleepOverrides={sleepOverrides}
              environmentCategories={environmentCategories}
              onGoToSleep={() => navigateToTab('sleep')}
              onStartTaskSession={async (task) => {
                await startTaskSession(task);
                void triggerNotificationStartAction(task.id).catch(() => {});
              }}
              onOpenRescheduleModal={(task) => setRescheduleTarget({ task })}
              onOpenCustomWorkload={(dayDate) => setCustomWorkloadDate(dayDate || todayDate)}
              onOpenTaskDetail={(task) => setDetailTaskId(task.id)}
              onSendToBacklog={handleSendToBacklog}
              onMoveToNextDay={handleMoveToNextDay}
              onOpenSwapPicker={handleOpenSwapPicker}
              onScheduleBacklogTask={handleScheduleBacklogTask}
              onMergeCompatible={handleMergeCompatible}
              placeAlarms={placeAlarms}
              onOpenPlaceAlarmForTask={(task, existingAlarm) =>
                setPlaceAlarmModalState({
                  open: true,
                  initialTask: task,
                  editingAlarm: existingAlarm ?? null,
                })
              }
              undoLabel={undoState?.label ?? null}
              onUndo={handleUndo}
            />
          )}

          {activeTab === 'week' && (
            <WeeklyView
              todayDate={todayDate}
              monthKey={selectedMonth}
              targets={targets}
              tasks={tasks}
              loading={loadingData}
              onToggleTask={toggleTaskDone}
              onRescheduleTask={rescheduleTask}
              onDeleteTask={deleteTask}
              onOpenAIPlanner={() => navigateToTab('distribution')}
              classRoutines={classRoutines}
              classExceptions={classExceptions}
              sleepSchedules={sleepSchedules}
              sleepOverrides={sleepOverrides}
              environmentCategories={environmentCategories}
              onStartTaskSession={async (task) => {
                await startTaskSession(task);
                void triggerNotificationStartAction(task.id).catch(() => {});
              }}
              onOpenRescheduleModal={(task) => setRescheduleTarget({ task })}
              onOpenCustomWorkload={(dayDate) => setCustomWorkloadDate(dayDate)}
              onOpenTaskDetail={(task) => setDetailTaskId(task.id)}
              onDropTaskToDay={handleDropTaskToDay}
              onMoveToNextDay={handleMoveToNextDay}
              onSendToBacklog={handleSendToBacklog}
              onOpenSwapPicker={handleOpenSwapPicker}
            />
          )}

          {activeTab === 'month' && (
            <MonthlyView
              todayDate={todayDate}
              monthKey={selectedMonth}
              targets={targets}
              tasks={tasks}
              dailyCapacityMinutes={profile?.dailyCapacityMinutes ?? 240}
              weekendCapacityMinutes={profile?.weekendCapacityMinutes ?? 300}
              availabilityMode="full_day"
              classRoutines={classRoutines}
              classExceptions={classExceptions}
              sleepSchedules={sleepSchedules}
              sleepOverrides={sleepOverrides}
              externalBusyBlocks={googleWorkspace.busyBlockInputs}
              environmentCategories={environmentCategories}
              loading={loadingData}
              onAddTarget={() => {
                setEditingTarget(null);
                setTargetModalOpen(true);
              }}
              onEditTarget={(t) => {
                setEditingTarget(t);
                setTargetModalOpen(true);
              }}
              onAdjustProgress={adjustTargetProgress}
              onTogglePause={(t) => updateTarget(t.id, { paused: !t.paused })}
              onToggleGate={(t, gate, val) => updateTarget(t.id, { [gate]: val })}
              onCarryOverToNextMonth={carryOverTargetToNextMonth}
              onDeleteTarget={deleteTarget}
              onSeedStarters={() => seedStarterTargets(selectedMonth)}
              onOpenAIPlanner={() => navigateToTab('distribution')}
              onOpenCustomWorkload={(dayDate) => setCustomWorkloadDate(dayDate)}
            />
          )}

          {activeTab === 'classes' && (
            <ClassRoutineView
              todayDate={todayDate}
              monthKey={selectedMonth}
              classRoutines={classRoutines}
              classExceptions={classExceptions}
              sleepSchedules={sleepSchedules}
              sleepOverrides={sleepOverrides}
              tasks={tasks}
              targets={targets}
              externalBusyBlocks={googleWorkspace.busyBlockInputs}
              dailyCapacityMinutes={profile?.dailyCapacityMinutes ?? 240}
              weekendCapacityMinutes={profile?.weekendCapacityMinutes ?? 300}
              availabilityMode="full_day"
              onCreateRoutine={createClassRoutine}
              onEditRoutineWithScope={editClassRoutineWithScope}
              onToggleRoutineEnabled={toggleClassRoutineEnabled}
              onDeleteRoutine={deleteClassRoutine}
              onSaveClassException={saveClassException}
              onDeleteClassException={deleteClassException}
              onTriggerRevisionProposal={(proposal) => {
                setRevisionError(null);
                setRevisionProposal(proposal);
              }}
            />
          )}

          {activeTab === 'sleep' && (
            <SleepScheduleView
              todayDate={todayDate}
              monthKey={selectedMonth}
              sleepSchedules={sleepSchedules}
              sleepOverrides={sleepOverrides}
              targets={targets}
              tasks={tasks}
              classRoutines={classRoutines}
              classExceptions={classExceptions}
              externalBusyBlocks={googleWorkspace.busyBlockInputs}
              dailyCapacityMinutes={profile?.dailyCapacityMinutes ?? 240}
              weekendCapacityMinutes={profile?.weekendCapacityMinutes ?? 300}
              availabilityMode="full_day"
              onSaveSleepDay={saveSleepScheduleDay}
              onResetDefaults={resetDefaultSleepSchedule}
              onUpsertOverride={upsertSleepOverride}
              onDeleteOverride={deleteSleepOverride}
              onTriggerRevisionProposal={(proposal) => {
                setRevisionError(null);
                setRevisionProposal(proposal);
              }}
            />
          )}

          {activeTab === 'environments' && (
            <EnvironmentCategoriesView
              todayDate={todayDate}
              environmentCategories={environmentCategories}
              subcategories={subcategories}
              targets={targets}
              tasks={tasks}
              onSaveCategory={saveEnvironmentCategory}
              onArchiveCategory={archiveEnvironmentCategory}
              onReorderCategories={reorderEnvironmentCategories}
              onDeleteCategory={deleteEnvironmentCategory}
              onMergeCategories={mergeEnvironmentCategories}
              onAssignLegacyItems={assignEnvironmentsToLegacyItems}
              onSaveSubcategory={saveSubcategory}
              onToggleSubcategoryStatus={toggleSubcategoryStatus}
              onReorderSubcategories={reorderSubcategories}
              onDeleteSubcategorySafely={deleteSubcategorySafely}
            />
          )}

          {activeTab === 'distribution' && (
            <DistributionView
              key={plansAppliedElsewhere}
              todayDate={todayDate}
              monthKey={selectedMonth}
              targets={targets}
              tasks={tasks}
              profile={profile}
              externalBusyBlocks={googleWorkspace.busyBlockInputs}
              classRoutines={classRoutines}
              classExceptions={classExceptions}
              sleepSchedules={sleepSchedules}
              sleepOverrides={sleepOverrides}
              environmentCategories={environmentCategories}
              subcategories={subcategories}
              aiProviderSettings={aiProviderSettings}
              onGoToTargets={() => navigateToTab('month')}
              onAddEmergency={openEmergency}
              calendarFollow={
                calendarFollow.isOn === null
                  ? undefined
                  : { isOn: calendarFollow.isOn, onChange: calendarFollow.setIsOn }
              }
              onScheduleChanged={calendarFollow.planApplied}
            />
          )}

          {activeTab === 'calendar' && (
            <CalendarView
              todayDate={todayDate}
              monthKey={selectedMonth}
              dailyCapacityMinutes={profile?.dailyCapacityMinutes ?? 240}
              weekendCapacityMinutes={profile?.weekendCapacityMinutes ?? 300}
              availabilityMode="full_day"
              sleepSchedules={sleepSchedules}
              sleepOverrides={sleepOverrides}
              targets={targets}
              tasks={tasks}
              isConnected={googleWorkspace.isConnected}
              connectionStatus={googleWorkspace.connectionStatus}
              connecting={googleWorkspace.connecting}
              syncing={googleWorkspace.syncing}
              error={googleWorkspace.error}
              lastSyncedAt={googleWorkspace.lastSyncedAt}
              timeZone={googleWorkspace.timeZone}
              calendars={googleWorkspace.calendars}
              selectedCalendarId={googleWorkspace.selectedCalendarId}
              selectedCalendar={googleWorkspace.selectedCalendar}
              events={googleWorkspace.events}
              busyMinutesByDay={googleWorkspace.busyMinutesByDay}
              conflicts={googleWorkspace.conflicts}
              syncedCalendarTaskIds={googleWorkspace.syncedCalendarTaskIds}
              taskLists={googleWorkspace.taskLists}
              selectedTaskListId={googleWorkspace.selectedTaskListId}
              selectedTaskList={googleWorkspace.selectedTaskList}
              googleTasks={googleWorkspace.googleTasks}
              syncedGoogleTaskIds={googleWorkspace.syncedGoogleTaskIds}
              onConnect={googleWorkspace.connect}
              onRefresh={googleWorkspace.refreshWorkspace}
              onSelectCalendar={googleWorkspace.selectCalendar}
              onSelectTaskList={googleWorkspace.selectTaskList}
              previewCalendarExport={googleWorkspace.previewCalendarExport}
              executeCalendarSyncActions={googleWorkspace.executeCalendarSyncActions}
              previewGoogleTasksExport={googleWorkspace.previewGoogleTasksExport}
              executeGoogleTasksActions={googleWorkspace.executeGoogleTasksActions}
              onCreatePaceflowTask={createTask}
              classRoutines={classRoutines}
              classExceptions={classExceptions}
            />
          )}

          {activeTab === 'alarms' && (
            <AlarmsView
              todayDate={todayDate}
              profile={profile}
              tasks={tasks}
              onSaveAlarmSettings={updateAlarmSettings}
              onUpdateTaskAlarm={updateTaskAlarm}
            />
          )}

          {activeTab === 'places' && (
            <PlaceAlarmsView
              placeAlarms={placeAlarms}
              placeAlarmEvents={placeAlarmEvents}
              tasks={tasks}
              capability={placeMonitor.capability}
              permissionState={placeMonitor.permissionState}
              foregroundWatchEnabled={placeMonitor.foregroundWatchEnabled}
              isMonitoring={placeMonitor.isMonitoring}
              checkingNow={placeMonitor.checkingNow}
              lastCheckTimeIso={placeMonitor.lastCheckTimeIso}
              lastAccuracyMeters={placeMonitor.lastAccuracyMeters}
              monitorError={placeMonitor.monitorError}
              onCreateNew={() =>
                setPlaceAlarmModalState({ open: true, editingAlarm: null, initialTask: null })
              }
              onEditAlarm={(alarm) =>
                setPlaceAlarmModalState({ open: true, editingAlarm: alarm, initialTask: null })
              }
              onToggleActive={togglePlaceAlarmActive}
              onDeleteAlarm={deletePlaceAlarm}
              onOpenTask={(task) => setDetailTaskId(task.id)}
              onToggleForegroundWatch={placeMonitor.toggleForegroundWatch}
              onCheckLocationNow={placeMonitor.checkLocationNow}
              onGrantLocationPermission={placeMonitor.grantLocationPermission}
              onRefreshPermissionState={placeMonitor.refreshPermissionState}
            />
          )}

          {activeTab === 'insights' && (
            <ExecutionHistoryInsightsView
              todayDate={todayDate}
              monthKey={selectedMonth}
              targets={targets}
              tasks={tasks}
              taskExecutionLogs={taskExecutionLogs}
              dailyReviews={dailyReviews}
              performanceProfile={activePerformanceProfile}
              performanceSnapshots={performanceSnapshots}
              schedulingFeedback={schedulingFeedback}
              dailyCapacityMinutes={profile?.dailyCapacityMinutes ?? 240}
              weekendCapacityMinutes={profile?.weekendCapacityMinutes ?? 300}
              availabilityMode="full_day"
              classRoutines={classRoutines}
              classExceptions={classExceptions}
              sleepSchedules={sleepSchedules}
              sleepOverrides={sleepOverrides}
              environmentCategories={environmentCategories}
              subcategories={subcategories}
              externalBusyBlocks={googleWorkspace.busyBlockInputs}
              onSaveDailyReview={saveDailyReview}
              onRecomputeProfile={async () => {
                await recomputeAndSavePerformanceProfile();
              }}
              onToggleAdaptiveCategory={toggleAdaptiveCategory}
              onSubmitFeedback={submitSchedulingFeedback}
              onResetPerformanceProfile={resetPerformanceProfile}
              onRecordPeriodSnapshot={recordPeriodSnapshot}
            />
          )}

          {activeTab === 'chat' && (
            <CoachChatView
              todayDate={todayDate}
              monthKey={selectedMonth}
              targets={targets}
              tasks={tasks}
            />
          )}

          {activeTab === 'settings' && (
            <IntegrationsView
              status={notionIntegration.status}
              pages={notionIntegration.pages}
              loading={notionIntegration.loading}
              loadingPages={notionIntegration.loadingPages}
              connecting={notionIntegration.connecting}
              validating={notionIntegration.validating}
              syncing={notionIntegration.syncing}
              error={notionIntegration.error}
              actionMessage={notionIntegration.actionMessage}
              lastSyncResult={notionIntegration.lastSyncResult}
              syncEvents={notionIntegration.syncEvents}
              syncSummary={notionIntegration.syncSummary}
              syncPagination={notionIntegration.syncPagination}
              syncHistoryRuns={notionIntegration.syncHistoryRuns}
              historyLoading={notionIntegration.historyLoading}
              historyError={notionIntegration.historyError}
              retryingEventId={notionIntegration.retryingEventId}
              historyStatusFilter={notionIntegration.historyStatusFilter}
              historyEntityFilter={notionIntegration.historyEntityFilter}
              historyPageSize={notionIntegration.historyPageSize}
              onChangeHistoryStatusFilter={notionIntegration.changeHistoryStatusFilter}
              onChangeHistoryEntityFilter={notionIntegration.changeHistoryEntityFilter}
              onChangeHistoryPage={notionIntegration.setHistoryPage}
              onChangeHistoryPageSize={notionIntegration.changeHistoryPageSize}
              onRefreshHistory={notionIntegration.fetchSyncHistory}
              onRetrySyncEvent={notionIntegration.retrySyncEvent}
              onRefreshStatus={notionIntegration.refreshStatus}
              onPreviewPages={notionIntegration.previewPages}
              onConnect={notionIntegration.connect}
              onUpdateConfig={notionIntegration.updateConfig}
              onValidate={notionIntegration.validateConnection}
              onTestNotionConnection={async () => {
                await notionIntegration.testConnection();
              }}
              onReconnectNotion={notionIntegration.reconnect}
              onSyncNow={notionIntegration.syncNow}
              onRetryFailed={notionIntegration.retryFailed}
              onDisconnect={notionIntegration.disconnect}
              googleStatus={googleWorkspace.statusSummary}
              googleConnectionStatus={googleWorkspace.connectionStatus}
              googleConnecting={googleWorkspace.connecting}
              googleTesting={googleWorkspace.testing}
              googleSyncing={googleWorkspace.syncing}
              googleError={googleWorkspace.error}
              googleActionMessage={googleWorkspace.actionMessage}
              onGoogleConnect={googleWorkspace.connect}
              onGoogleTestConnection={googleWorkspace.testConnection}
              onGoogleRefresh={googleWorkspace.refreshWorkspace}
              onGoogleDisconnect={async () => {
                await googleWorkspace.disconnect();
                calendarFollow.forget();
              }}
              onOpenScheduleReset={() => setScheduleResetOpen(true)}
            />
          )}
        </main>
      </div>

      {/* Mobile Hamburger Side Drawer */}
      <MobileNavDrawer
        isOpen={mobileDrawerOpen}
        activeTab={activeTab}
        onSelectTab={navigateToTab}
        onClose={() => setMobileDrawerOpen(false)}
        returnFocusRef={hamburgerButtonRef}
        isDark={isDark}
        onToggleDark={() => setIsDark((d) => !d)}
        selectedMonth={selectedMonth}
        monthOptions={monthOptions}
        onChangeMonth={setSelectedMonth}
        placeActiveTriggerCount={placeMonitor.activeTriggerCount}
        placeIsMonitoring={placeMonitor.isMonitoring}
        userDisplayName={profile?.displayName || user.displayName || 'Workspace'}
        userEmail={user.email}
        onSignOut={() => void signOutUser()}
      />

      <TargetModal
        isOpen={targetModalOpen}
        monthKey={selectedMonth}
        editingTarget={editingTarget}
        allTargets={targets}
        dailyCapacityMinutes={WAKING_DAY_MINUTES}
        environmentCategories={environmentCategories}
        subcategories={subcategories}
        onClose={() => {
          setTargetModalOpen(false);
          setEditingTarget(null);
        }}
        onSave={async (data) => {
          if (editingTarget) {
            await updateTarget(editingTarget.id, {
              title: data.title,
              category: data.category,
              environmentCategoryId: data.environmentCategoryId,
              subcategoryId: data.subcategoryId,
              subcategory: data.subcategory,
              unitLabel: data.unitLabel,
              totalUnits: data.totalUnits,
              completedUnits: data.completedUnits,
              priority: data.priority,
              ...(data.startDate || editingTarget.startDate ? { startDate: data.startDate ?? '' } : {}),
              dueDate: data.dueDate,
              energyRequirement: data.energyRequirement,
              difficultyLevel: data.difficultyLevel,
              requiresPractice: data.requiresPractice,
              practiceCompleted: data.practiceCompleted,
              requiresRepeatedAttempts: data.requiresRepeatedAttempts,
              requiresRevision: data.requiresRevision,
              hasAssignment: data.hasAssignment,
              assignmentCompleted: data.assignmentCompleted,
              assignmentDeadline: data.assignmentDeadline,
              learningStrategy: data.learningStrategy,
              selectedDays: data.selectedDays,
              additionalContext: data.additionalContext,
              schedulingPreferences: data.schedulingPreferences,
              notes: data.notes,
            });
          } else {
            await createTarget(data);
          }
        }}
      />

      <CustomWorkloadModal
        isOpen={customWorkloadDate !== null}
        initialDate={customWorkloadDate || todayDate}
        todayDate={todayDate}
        monthKey={selectedMonth}
        targets={targets}
        tasks={tasks}
        environmentCategories={environmentCategories}
        subcategories={subcategories}
        classRoutines={classRoutines}
        classExceptions={classExceptions}
        sleepSchedules={sleepSchedules}
        sleepOverrides={sleepOverrides}
        externalBusyBlocks={googleWorkspace.busyBlockInputs}
        dailyCapacityMinutes={profile?.dailyCapacityMinutes ?? 240}
        weekendCapacityMinutes={profile?.weekendCapacityMinutes ?? 300}
        availabilityMode="full_day"
        onCreateCustomTask={createCustomTask}
        onScheduleBacklogTask={handleScheduleBacklogTask}
        onClose={() => setCustomWorkloadDate(null)}
      />

      <TaskDetailModal
        task={detailTask}
        allTasks={tasks}
        targets={targets}
        dailyCapacityMinutes={WAKING_DAY_MINUTES}
        todayDate={todayDate}
        environmentCategories={environmentCategories}
        subcategories={subcategories}
        onSaveDetails={updateTaskDetails}
        onMarkPartialComplete={markTaskPartialComplete}
        onToggleDone={toggleTaskDone}
        onSplitForEnergyUnits={splitTaskIntoSessions}
        linkedPlaceAlarms={detailTaskPlaceAlarms}
        onOpenPlaceAlarmModal={(task, existingAlarm) =>
          setPlaceAlarmModalState({
            open: true,
            initialTask: task,
            editingAlarm: existingAlarm ?? null,
          })
        }
        onTogglePlaceAlarmActive={togglePlaceAlarmActive}
        onClose={() => setDetailTaskId(null)}
      />

      <ScheduleRevisionModal
        proposal={revisionProposal}
        applying={applyingRevision}
        error={revisionError}
        onApprove={async () => {
          if (!revisionProposal) return;
          setApplyingRevision(true);
          setRevisionError(null);
          try {
            await applyApprovedRevision(revisionProposal);
            setRevisionProposal(null);
          } catch (err: unknown) {
            setRevisionError(
              err instanceof Error ? err.message : 'Unable to apply schedule revision.'
            );
          } finally {
            setApplyingRevision(false);
          }
        }}
        onClose={() => {
          setRevisionProposal(null);
          setRevisionError(null);
        }}
      />

      {emergencyOpen && (
        <EmergencyTaskModal
          todayDate={todayDate}
          tasks={tasks}
          routine={dayRoutine}
          onCreateTask={createCustomTask}
          onDeleteTask={deleteTask}
          onPlanApplied={(plan) => {
            setPlansAppliedElsewhere((count) => count + 1);
            calendarFollow.planApplied(plan);
          }}
          onGoToSleep={() => {
            closeEmergency();
            navigateToTab('sleep');
          }}
          onGoToClasses={() => {
            closeEmergency();
            navigateToTab('classes');
          }}
          onClose={closeEmergency}
        />
      )}

      <RescheduleModal
        task={rescheduleTarget?.task ?? null}
        classRoutines={classRoutines}
        classExceptions={classExceptions}
        sleepSchedules={sleepSchedules}
        sleepOverrides={sleepOverrides}
        externalBusyBlocks={googleWorkspace.busyBlockInputs}
        existingTasks={tasks}
        notificationId={rescheduleTarget?.notificationId}
        onConfirmReschedule={async ({
          task,
          newDayDate,
          newScheduledTime,
          newEstimatedMinutes,
          notificationId,
        }) => {
          await triggerNotificationRescheduleAction({
            taskId: task.id,
            notificationId,
            newDayDate,
            newScheduledTime,
            newEstimatedMinutes,
            routines: classRoutines,
            exceptions: classExceptions,
            sleepSchedules,
            sleepOverrides,
            externalBusyBlocks: googleWorkspace.busyBlockInputs,
            existingTasks: tasks.map((t) => ({
              id: t.id,
              title: t.title,
              dayDate: t.dayDate,
              scheduledTime: t.scheduledTime,
              timeBlock: t.timeBlock,
              estimatedMinutes: t.estimatedMinutes,
              isDone: t.isDone,
              status: t.status,
            })),
          }).catch((err) => {
            if (
              err &&
              typeof err === 'object' &&
              'status' in err &&
              (err as { status: number }).status === 409
            ) {
              throw err;
            }
          });

          const liveTask = tasks.find((t) => t.id === task.id) ?? task;
          setUndoState({
            label: `Rescheduled "${liveTask.title}" to ${newDayDate}`,
            snapshots: [toTaskUndoSnapshot(liveTask)],
          });
          await rescheduleTaskWithSlot({
            task: liveTask,
            newDayDate,
            newScheduledTime,
            newEstimatedMinutes,
          });
        }}
        onClose={() => setRescheduleTarget(null)}
      />

      {/* Move to Next Day Confirmation Modal */}
      {nextDayModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="move-next-day-title"
        >
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-lg w-full p-5 sm:p-6 space-y-4 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3
                  id="move-next-day-title"
                  className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2"
                >
                  <CalendarArrowUp className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <span>{t('app.moveNextDayTitle')}</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  {nextDayModal.task.title} · {formatMinutes(nextDayModal.task.estimatedMinutes)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNextDayModal(null)}
                aria-label={t('app.close')}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {nextDayModal.loading ? (
              <p className="text-xs text-slate-500 dark:text-slate-400 py-4">
                {t('app.checkingNextDay')}
              </p>
            ) : (
              <div className="space-y-3">
                {nextDayModal.error && (
                  <div className="rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                    {nextDayModal.error}
                  </div>
                )}

                {nextDayModal.proposal && (
                  <div
                    className={`rounded-lg border px-3 py-2.5 text-xs space-y-1 ${
                      nextDayModal.proposal.canMoveDirectly
                        ? 'border-emerald-200 dark:border-emerald-900/50 bg-emerald-50/70 dark:bg-emerald-950/20 text-emerald-800 dark:text-emerald-200'
                        : 'border-amber-200 dark:border-amber-900/50 bg-amber-50/70 dark:bg-amber-950/20 text-amber-800 dark:text-amber-200'
                    }`}
                  >
                    <p className="font-medium flex items-center gap-1.5">
                      {nextDayModal.proposal.canMoveDirectly ? (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span>{nextDayModal.proposal.summary}</span>
                    </p>
                    <p className="text-[11px] opacity-85">
                      {t('app.nextDayLoad', {
                        used: formatMinutes(nextDayModal.proposal.nextDayUsedMinutes),
                        cap: formatMinutes(nextDayModal.proposal.nextDayCapacityMinutes),
                      })}
                    </p>
                    {nextDayModal.proposal.conflicts.length > 0 && (
                      <ul className="text-[11px] list-disc pl-4 pt-1 space-y-0.5">
                        {nextDayModal.proposal.conflicts.map((c, idx) => (
                          <li key={idx}>
                            {c.title} ({c.startTime}–{c.endTime})
                          </li>
                        ))}
                      </ul>
                    )}
                    {nextDayModal.proposal.recurrenceWarnings &&
                      nextDayModal.proposal.recurrenceWarnings.length > 0 && (
                        <ul className="text-[11px] list-disc pl-4 pt-1 space-y-0.5 text-amber-800 dark:text-amber-200">
                          {nextDayModal.proposal.recurrenceWarnings.map((rw, idx) => (
                            <li key={idx}>{rw}</li>
                          ))}
                        </ul>
                      )}
                  </div>
                )}

                {nextDayModal.proposal && nextDayModal.proposal.alternativeDates.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      {t('app.openConflictFreeSlots')}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {nextDayModal.proposal.suggestedStartTime && (
                        <button
                          type="button"
                          onClick={() =>
                            setNextDayModal((prev) =>
                              prev && prev.proposal
                                ? {
                                    ...prev,
                                    chosenDate: prev.proposal.toDate,
                                    chosenTime: prev.proposal.suggestedStartTime!,
                                  }
                                : prev
                            )
                          }
                          className={`px-2.5 py-1 rounded-md border text-xs cursor-pointer ${
                            nextDayModal.chosenDate === nextDayModal.proposal.toDate
                              ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium'
                              : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {nextDayModal.proposal.toDate} · {formatTime12h(nextDayModal.proposal.suggestedStartTime)}
                        </button>
                      )}
                      {nextDayModal.proposal.alternativeDates.map((alt) => (
                        <button
                          key={alt.dayDate}
                          type="button"
                          onClick={() =>
                            setNextDayModal((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    chosenDate: alt.dayDate,
                                    chosenTime: alt.startTime,
                                  }
                                : prev
                            )
                          }
                          className={`px-2.5 py-1 rounded-md border text-xs cursor-pointer ${
                            nextDayModal.chosenDate === alt.dayDate
                              ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium'
                              : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {alt.dayDate} · {formatTime12h(alt.startTime)} ({t('dist.freeShort', { time: formatMinutes(alt.remainingMinutes) })})
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                      {t('app.targetDateLabel')}
                    </label>
                    <input
                      type="date"
                      value={nextDayModal.chosenDate}
                      onChange={(e) =>
                        setNextDayModal((prev) =>
                          prev ? { ...prev, chosenDate: e.target.value } : prev
                        )
                      }
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                      {t('app.startTimeLabel')}
                    </label>
                    <input
                      type="time"
                      value={nextDayModal.chosenTime}
                      onChange={(e) =>
                        setNextDayModal((prev) =>
                          prev ? { ...prev, chosenTime: e.target.value } : prev
                        )
                      }
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100"
                    />
                  </div>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={async () => {
                  await handleSendToBacklog(nextDayModal.task);
                  setNextDayModal(null);
                }}
                className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                {t('app.sendToBacklogInstead')}
              </button>
              <button
                type="button"
                onClick={() => setNextDayModal(null)}
                className="px-3 py-1.5 rounded-lg text-xs font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={nextDayModal.loading || nextDayModal.submitting}
                onClick={async () => {
                  setNextDayModal((prev) => (prev ? { ...prev, submitting: true } : prev));
                  try {
                    setUndoState({
                      label: `Moved "${nextDayModal.task.title}" to ${nextDayModal.chosenDate}`,
                      snapshots: [toTaskUndoSnapshot(nextDayModal.task)],
                    });
                    await rescheduleTaskWithSlot({
                      task: nextDayModal.task,
                      newDayDate: nextDayModal.chosenDate,
                      newScheduledTime: nextDayModal.chosenTime,
                    });
                    setNextDayModal(null);
                  } catch (err) {
                    setNextDayModal((prev) =>
                      prev
                        ? {
                            ...prev,
                            submitting: false,
                            error:
                              err instanceof Error ? err.message : 'Unable to move task.',
                          }
                        : prev
                    );
                  }
                }}
                className="px-3.5 py-1.5 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
              >
                {nextDayModal.submitting ? t('app.movingBtn') : t('app.confirmMoveBtn')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Swap / Switch Task Modal */}
      {swapModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="swap-task-modal-title"
        >
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-lg w-full p-5 sm:p-6 space-y-4 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3
                  id="swap-task-modal-title"
                  className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2"
                >
                  <ArrowLeftRight className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <span>{t('app.swapModalTitle')}</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  {t('app.swapSourceLabel', {
                    title: swapModal.sourceTask.title,
                    info: `${swapModal.sourceTask.dayDate} ${formatTime12h(getTaskScheduledTime(swapModal.sourceTask))}`,
                  })}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSwapModal(null)}
                aria-label={t('app.close')}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {swapModal.sourceTask.status !== 'unscheduled' && (
              <div className="flex rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden">
                <button
                  type="button"
                  onClick={() => {
                    const firstSched =
                      tasks.find(
                        (tItem) =>
                          tItem.id !== swapModal.sourceTask.id &&
                          !tItem.isDone &&
                          tItem.status !== 'unscheduled' &&
                          tItem.status !== 'cancelled'
                      )?.id || '';
                    setSwapModal((prev) =>
                      prev
                        ? {
                            ...prev,
                            mode: 'swap',
                            targetTaskId: firstSched,
                            swapValidation: null,
                            switchValidation: null,
                          }
                        : prev
                    );
                    if (firstSched) {
                      void runSwapOrSwitchValidation({
                        sourceTask: swapModal.sourceTask,
                        mode: 'swap',
                        targetTaskId: firstSched,
                        displacedAction: swapModal.displacedAction,
                      });
                    }
                  }}
                  className={`flex-1 py-2 text-xs font-medium cursor-pointer ${
                    swapModal.mode === 'swap'
                      ? 'bg-slate-900 dark:bg-blue-600 text-white'
                      : 'bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {t('app.swapTwoTasks')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const firstBacklog =
                      tasks.find(
                        (tItem) =>
                          tItem.id !== swapModal.sourceTask.id &&
                          tItem.status === 'unscheduled' &&
                          !tItem.isDone
                      )?.id || '';
                    setSwapModal((prev) =>
                      prev
                        ? {
                            ...prev,
                            mode: 'switch_backlog',
                            targetTaskId: firstBacklog,
                            swapValidation: null,
                            switchValidation: null,
                          }
                        : prev
                    );
                    if (firstBacklog) {
                      void runSwapOrSwitchValidation({
                        sourceTask: swapModal.sourceTask,
                        mode: 'switch_backlog',
                        targetTaskId: firstBacklog,
                        displacedAction: swapModal.displacedAction,
                      });
                    }
                  }}
                  className={`flex-1 py-2 text-xs font-medium cursor-pointer ${
                    swapModal.mode === 'switch_backlog'
                      ? 'bg-slate-900 dark:bg-blue-600 text-white'
                      : 'bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {t('app.switchWithBacklog')}
                </button>
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                  {swapModal.sourceTask.status === 'unscheduled'
                    ? t('app.selectSlotSwitch')
                    : swapModal.mode === 'switch_backlog'
                    ? t('app.selectBacklogTask')
                    : t('app.selectTaskToSwap')}
                </label>
                <select
                  value={swapModal.targetTaskId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSwapModal((prev) =>
                      prev ? { ...prev, targetTaskId: nextId } : prev
                    );
                    if (nextId) {
                      void runSwapOrSwitchValidation({
                        sourceTask: swapModal.sourceTask,
                        mode: swapModal.mode,
                        targetTaskId: nextId,
                        displacedAction: swapModal.displacedAction,
                      });
                    }
                  }}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                >
                  <option value="">{t('app.chooseTaskOption')}</option>
                  {tasks
                    .filter((tItem) => {
                      if (tItem.id === swapModal.sourceTask.id || tItem.isDone) return false;
                      if (swapModal.sourceTask.status === 'unscheduled') {
                        return tItem.status !== 'unscheduled' && tItem.status !== 'cancelled';
                      }
                      if (swapModal.mode === 'switch_backlog') {
                        return tItem.status === 'unscheduled';
                      }
                      return tItem.status !== 'unscheduled' && tItem.status !== 'cancelled';
                    })
                    .map((tItem) => (
                      <option key={tItem.id} value={tItem.id}>
                        {tItem.title} ·{' '}
                        {tItem.status === 'unscheduled'
                          ? t('today.backlog')
                          : `${tItem.dayDate} ${formatTime12h(getTaskScheduledTime(tItem))}`}{' '}
                        ({formatMinutes(tItem.estimatedMinutes)})
                      </option>
                    ))}
                </select>
              </div>

              {swapModal.mode === 'switch_backlog' && (
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                    {t('app.whatHappensToTask', { title: swapModal.sourceTask.title })}
                  </label>
                  <select
                    value={swapModal.displacedAction}
                    onChange={(e) => {
                      const action =
                        e.target.value === 'reschedule' ? 'reschedule' : 'backlog';
                      setSwapModal((prev) =>
                        prev ? { ...prev, displacedAction: action } : prev
                      );
                      if (swapModal.targetTaskId) {
                        void runSwapOrSwitchValidation({
                          sourceTask: swapModal.sourceTask,
                          mode: 'switch_backlog',
                          targetTaskId: swapModal.targetTaskId,
                          displacedAction: action,
                        });
                      }
                    }}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                  >
                    <option value="backlog">{t('app.displacedToBacklog')}</option>
                    <option value="reschedule">{t('app.displacedAutoReschedule')}</option>
                  </select>
                </div>
              )}

              {swapModal.loading && (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {t('app.validatingSwap')}
                </p>
              )}

              {swapModal.error && (
                <div className="rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                  {swapModal.error}
                </div>
              )}

              {swapModal.mode === 'swap' && swapModal.swapValidation && (
                <div
                  className={`rounded-lg border px-3 py-2.5 text-xs space-y-1 ${
                    swapModal.swapValidation.valid
                      ? 'border-emerald-200 dark:border-emerald-900/50 bg-emerald-50/70 dark:bg-emerald-950/20 text-emerald-800 dark:text-emerald-200'
                      : 'border-red-200 dark:border-red-900/50 bg-red-50/70 dark:bg-red-950/20 text-red-800 dark:text-red-200'
                  }`}
                >
                  <p className="font-medium">
                    {swapModal.swapValidation.valid
                      ? t('app.swapValidMsg')
                      : t('app.swapBlockedMsg')}
                  </p>
                  {swapModal.swapValidation.environmentCoherenceNote && (
                    <p className="text-[11px] opacity-85">
                      {swapModal.swapValidation.environmentCoherenceNote}
                    </p>
                  )}
                  {swapModal.swapValidation.errors.map((err, i) => (
                    <p key={i} className="text-[11px] font-medium">
                      • {err}
                    </p>
                  ))}
                  {swapModal.swapValidation.warnings.map((w, i) => (
                    <p key={i} className="text-[11px] text-amber-700 dark:text-amber-300">
                      • {w}
                    </p>
                  ))}
                  {swapModal.swapValidation.recurrenceWarnings?.map((rw, i) => (
                    <p key={`rw_${i}`} className="text-[11px] text-amber-700 dark:text-amber-300">
                      • {rw}
                    </p>
                  ))}
                </div>
              )}

              {swapModal.mode === 'switch_backlog' && swapModal.switchValidation && (
                <div
                  className={`rounded-lg border px-3 py-2.5 text-xs space-y-1 ${
                    swapModal.switchValidation.valid
                      ? 'border-emerald-200 dark:border-emerald-900/50 bg-emerald-50/70 dark:bg-emerald-950/20 text-emerald-800 dark:text-emerald-200'
                      : 'border-red-200 dark:border-red-900/50 bg-red-50/70 dark:bg-red-950/20 text-red-800 dark:text-red-200'
                  }`}
                >
                  <p className="font-medium">
                    {swapModal.switchValidation.valid
                      ? t('app.switchValidMsg', {
                          date: swapModal.switchValidation.incomingTaskDate || '',
                          time: formatTime12h(swapModal.switchValidation.incomingTaskTime || '09:00'),
                        })
                      : t('app.switchBlockedMsg')}
                  </p>
                  {swapModal.switchValidation.displacedSuggestedDate && (
                    <p className="text-[11px]">
                      {t('app.displacedMovesTo', {
                        date: swapModal.switchValidation.displacedSuggestedDate,
                        time: formatTime12h(swapModal.switchValidation.displacedSuggestedTime || '09:00'),
                      })}
                    </p>
                  )}
                  {swapModal.switchValidation.errors.map((err, i) => (
                    <p key={i} className="text-[11px] font-medium">
                      • {err}
                    </p>
                  ))}
                  {swapModal.switchValidation.warnings.map((w, i) => (
                    <p key={i} className="text-[11px] text-amber-700 dark:text-amber-300">
                      • {w}
                    </p>
                  ))}
                  {swapModal.switchValidation.recurrenceWarnings?.map((rw, i) => (
                    <p key={`rw_${i}`} className="text-[11px] text-amber-700 dark:text-amber-300">
                      • {rw}
                    </p>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setSwapModal(null)}
                className="px-3 py-1.5 rounded-lg text-xs font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={
                  swapModal.loading ||
                  swapModal.submitting ||
                  !swapModal.targetTaskId ||
                  (swapModal.mode === 'swap'
                    ? swapModal.swapValidation?.valid === false
                    : swapModal.switchValidation?.valid === false)
                }
                onClick={async () => {
                  const partner = tasks.find((tItem) => tItem.id === swapModal.targetTaskId);
                  if (!partner) return;
                  setSwapModal((prev) => (prev ? { ...prev, submitting: true } : prev));
                  try {
                    setUndoState({
                      label:
                        swapModal.mode === 'swap'
                          ? `Swapped "${swapModal.sourceTask.title}" & "${partner.title}"`
                          : `Switched "${swapModal.sourceTask.title}" with "${partner.title}"`,
                      snapshots: [
                        toTaskUndoSnapshot(swapModal.sourceTask),
                        toTaskUndoSnapshot(partner),
                      ],
                    });
                    if (swapModal.mode === 'swap') {
                      await swapTasks(swapModal.sourceTask, partner);
                    } else {
                      const sv = swapModal.switchValidation;
                      const isSourceBacklog = swapModal.sourceTask.status === 'unscheduled';
                      const scheduledTask = isSourceBacklog ? partner : swapModal.sourceTask;
                      const backlogTask = isSourceBacklog ? swapModal.sourceTask : partner;
                      await switchScheduledWithBacklog(
                        scheduledTask,
                        backlogTask,
                        sv?.displacedAction === 'reschedule' &&
                          sv.displacedSuggestedDate &&
                          sv.displacedSuggestedTime
                          ? {
                              dayDate: sv.displacedSuggestedDate,
                              scheduledTime: sv.displacedSuggestedTime,
                            }
                          : undefined
                      );
                    }
                    setSwapModal(null);
                  } catch (err) {
                    setSwapModal((prev) =>
                      prev
                        ? {
                            ...prev,
                            submitting: false,
                            error:
                              err instanceof Error ? err.message : 'Unable to apply swap.',
                          }
                        : prev
                    );
                  }
                }}
                className="px-3.5 py-1.5 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
              >
                {swapModal.submitting ? t('app.applyingBtn') : t('app.confirmSwapBtn')}
              </button>
            </div>
          </div>
        </div>
      )}

      <NotificationActionModal
        actionRequest={notificationActionReq}
        task={
          notificationActionReq
            ? tasks.find((t) => t.id === notificationActionReq.taskId)
            : undefined
        }
        onStartTask={async (task, notificationId) => {
          await triggerNotificationStartAction(task.id, notificationId).catch(() => {});
          await startTaskSession(task);
        }}
        onSnooze10m={async (task, notificationId) => {
          await triggerNotificationSnoozeAction(task.id, notificationId, 10);
        }}
        onOpenReschedule={(task, notificationId) => {
          setNotificationActionReq(null);
          setRescheduleTarget({ task, notificationId });
        }}
        onClose={() => setNotificationActionReq(null)}
      />

      <PlaceAlarmModal
        open={placeAlarmModalState.open}
        editingAlarm={placeAlarmModalState.editingAlarm ?? null}
        initialTask={placeAlarmModalState.initialTask ?? null}
        tasks={tasks}
        todayDate={todayDate}
        onQuotaExceeded={() => setGmpQuotaExceeded(true)}
        onSave={async (payload: PlaceAlarmSavePayload) => {
          if (payload.id) {
            await updatePlaceAlarm(payload.id, {
              linkedTaskId: payload.linkedTaskId,
              title: payload.title,
              description: payload.description,
              locationName: payload.locationName,
              formattedAddress: payload.formattedAddress,
              placeId: payload.placeId,
              latitude: payload.latitude,
              longitude: payload.longitude,
              radiusMeters: payload.radiusMeters,
              triggerType: payload.triggerType,
              repeatMode: payload.repeatMode,
              selectedDays: payload.selectedDays,
              active: payload.active,
              taskCompletionBehavior: payload.taskCompletionBehavior,
              notificationCooldown: payload.notificationCooldown,
              timezone: payload.timezone,
            });
          } else {
            await createPlaceAlarm({
              linkedTaskId: payload.linkedTaskId,
              createTask: payload.createTask,
              title: payload.title,
              description: payload.description,
              locationName: payload.locationName,
              formattedAddress: payload.formattedAddress,
              placeId: payload.placeId,
              latitude: payload.latitude,
              longitude: payload.longitude,
              radiusMeters: payload.radiusMeters,
              triggerType: payload.triggerType,
              repeatMode: payload.repeatMode,
              selectedDays: payload.selectedDays,
              active: payload.active,
              taskCompletionBehavior: payload.taskCompletionBehavior,
              notificationCooldown: payload.notificationCooldown,
              timezone: payload.timezone,
            });
          }
        }}
        onClose={() => setPlaceAlarmModalState({ open: false })}
      />

      <PlaceAlarmTriggerModal
        trigger={placeMonitor.activeTrigger}
        tasks={tasks}
        onStartTask={async (task, alarm) => {
          await startTaskSession(task);
          void triggerNotificationStartAction(task.id).catch(() => {});
          placeMonitor.removeAlarmFromActiveTrigger(alarm.id);
        }}
        onCompleteTask={async (task, alarm) => {
          await toggleTaskDone(task);
          placeMonitor.removeAlarmFromActiveTrigger(alarm.id);
        }}
        onSnoozeAlarm={async (alarmId, minutes) => {
          await snoozePlaceAlarm(alarmId, minutes);
          placeMonitor.removeAlarmFromActiveTrigger(alarmId);
        }}
        onOpenTask={(task) => setDetailTaskId(task.id)}
        onDismiss={placeMonitor.dismissCurrentTrigger}
      />
      <ScheduleResetModal
        isOpen={scheduleResetOpen}
        onClose={() => setScheduleResetOpen(false)}
        getPreview={getScheduleResetPreview}
        onConfirmReset={resetScheduleWorkspace}
        onResetComplete={(res: ScheduleResetResult) => {
          setUndoState(null);
          setRevisionProposal(null);
          setDetailTaskId(null);
          setRescheduleTarget(null);
          setResetBannerMessage(
            t('reset.successToast', { targets: formatNumber(res.preservedTargetsCount) })
          );
        }}
      />
    </div>
  );
}
