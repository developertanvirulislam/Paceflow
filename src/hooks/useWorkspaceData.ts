import { useCallback, useEffect, useRef, useState } from 'react';
import { User, onAuthStateChanged } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  buildRecurringSplitForFutureEdit,
  CLASS_FIELD_LIMITS,
  ClassExceptionAction,
  ClassRoutine,
  ClassScheduleException,
  DEFAULT_USER_TIMEZONE,
  getTodayDateInTimeZone,
  hhmmToMinutes,
  isValidDateStr,
  isValidHHMM,
  WeekdayNumber,
} from '../../shared/classRoutine';
import {
  createSeedEnvironmentCategories,
  createSeedSubcategories,
  EnergyTier,
  EnvironmentCategory,
  EnvironmentColorToken,
  resolveSubcategoryForItem,
  slugifyCategoryLabel,
} from '../../shared/environments';
import {
  normalizeRecurrenceType,
  RecurrenceConfig,
  RecurrenceType,
  sanitizeRecurrenceConfig,
  SubcategoryEntity,
  SubcategoryStatus,
  validateRecurrenceConfig,
} from '../../shared/recurrenceEngine';
import {
  clampCooldownSeconds,
  clampRadiusMeters,
  GeofenceEvaluationResult,
  PLACE_ALARM_LIMITS,
  PlaceAlarm,
  PlaceAlarmCompletionBehavior,
  PlaceAlarmEvent,
  PlaceAlarmRepeatMode,
  PlaceAlarmTriggerType,
} from '../../shared/placeAlarm';
import {
  createDefaultSleepSchedule,
  SleepOverride,
  SleepScheduleDay,
  validateSleepScheduleEntry,
} from '../../shared/sleepSchedule';
import {
  computeDailyReviewSummaryStats,
  type DailyReview,
  type TaskExecutionLog,
  type TaskExecutionOutcome,
} from '../../shared/executionHistory';
import {
  sanitizeSchedulingPreferences,
  type SchedulingPreferences,
  type TaskScheduleExplanation,
} from '../../shared/schedulingPreferences';
import {
  type ConfidenceStage,
  computePerformanceProfile,
  type PerformanceProfile,
  type PerformanceSnapshot,
  type SchedulingFeedback,
  type TimeWindowKey,
} from '../../shared/adaptiveLearning';
import {
  buildCarryOverTargetFields,
  validateTargetCompletionGate,
} from '../../shared/targetRules';
import { inferTimeBlockFromHHMMShared } from '../../shared/schedulingPreferences';
import { auth, db, handleFirestoreError, OperationType, testFirestoreConnection } from '../firebase';
import {
  deletePlaceAlarmOnServer,
  syncNotificationQueue,
} from '../services/apiClient';
import { listDistributionJobs } from '../services/distributionApi';
import {
  AIDistributedTaskDraft,
  AIPlanningMode,
  AIProviderPreferences,
  AppLanguage,
  AvailabilityMode,
  DailyTask,
  DistributionMode,
  EnergyLevel,
  EnergyRequirement,
  FIELD_LIMITS,
  GenerationMethod,
  KnockStyle,
  MonthlyTarget,
  ScheduleResetPreview,
  ScheduleResetResult,
  ScheduleRevisionProposal,
  SelectableAIProvider,
  SituationLog,
  TargetCategory,
  TargetPriority,
  TaskExecutionStatus,
  TaskMeasurementUnit,
  TaskModule,
  TaskRecurrence,
  TaskSession,
  TimeBlock,
  UserProfile,
} from '../types';
import { getTaskScheduledTime } from '../utils/alarmUtils';
import { getMonthKey, getStarterMonthlyTargets } from '../utils/dateUtils';
import {
  buildDistributedTaskPayloadForFirestore,
  buildScheduleRevisionPayloadForFirestore,
  buildSituationLogPayloadForFirestore,
  chunkBatchOpsByLookupBudget,
  sanitizeSchedulingPreferencesForFirestore,
  sanitizeTaskTargetIdForFirestore,
} from '../utils/firestoreSanitizers';

type FirestoreBatchWriteOp =
  | {
      kind: 'set';
      ref: ReturnType<typeof doc>;
      data: Record<string, unknown>;
      ruleLookups?: number;
    }
  | {
      kind: 'update';
      ref: ReturnType<typeof doc>;
      data: Record<string, unknown>;
      ruleLookups?: number;
    }
  | {
      kind: 'delete';
      ref: ReturnType<typeof doc>;
      ruleLookups?: number;
    };

async function commitLookupSafeBatches(ops: readonly FirestoreBatchWriteOp[]): Promise<void> {
  for (const chunk of chunkBatchOpsByLookupBudget(ops)) {
    const batch = writeBatch(db);
    for (const op of chunk) {
      if (op.kind === 'delete') {
        batch.delete(op.ref);
      } else if (op.kind === 'update') {
        batch.update(op.ref, op.data);
      } else {
        batch.set(op.ref, op.data);
      }
    }
    await batch.commit();
  }
}

function createDocId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now()}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function inferTimeBlockFromHHMM(hhmm: string): TimeBlock {
  return inferTimeBlockFromHHMMShared(hhmm);
}

function sanitizeTaskRecurrence(r?: TaskRecurrence): TaskRecurrence | undefined {
  if (!r || !r.frequency) return undefined;
  const freq = ['none', 'daily', 'weekdays', 'weekly', 'custom'].includes(r.frequency)
    ? r.frequency
    : 'none';
  return {
    frequency: freq,
    ...(typeof r.interval === 'number' && Number.isFinite(r.interval)
      ? { interval: Math.min(365, Math.max(1, Math.round(r.interval))) }
      : {}),
    ...(Array.isArray(r.daysOfWeek)
      ? {
          daysOfWeek: r.daysOfWeek
            .filter((d) => typeof d === 'number' && d >= 0 && d <= 6)
            .slice(0, 7),
        }
      : {}),
    ...(r.endDate && isValidDateStr(r.endDate) ? { endDate: r.endDate } : {}),
  };
}

function sanitizeTaskModules(modules?: TaskModule[]): TaskModule[] | undefined {
  if (!Array.isArray(modules)) return undefined;
  return modules.slice(0, 25).map((m, idx) => ({
    id:
      m.id && FIELD_LIMITS.ID_PATTERN.test(m.id)
        ? m.id.slice(0, 128)
        : `mod_${Date.now()}_${idx}`,
    title: (m.title || `Module ${idx + 1}`).trim().slice(0, 160) || `Module ${idx + 1}`,
    ...(m.description?.trim() ? { description: m.description.trim().slice(0, 400) } : {}),
    estimatedMinutes: Math.min(720, Math.max(1, Math.round(Number(m.estimatedMinutes) || 15))),
    ...(typeof m.actualMinutes === 'number' && Number.isFinite(m.actualMinutes)
      ? { actualMinutes: Math.max(0, Math.round(m.actualMinutes)) }
      : {}),
    status: m.status === 'done' || m.status === 'in_progress' ? m.status : 'pending',
    ...(m.priority ? { priority: m.priority } : {}),
    ...(m.dueDate && isValidDateStr(m.dueDate) ? { dueDate: m.dueDate } : {}),
    ...(m.energyRequirement ? { energyRequirement: m.energyRequirement } : {}),
    ...(m.notes?.trim() ? { notes: m.notes.trim().slice(0, 400) } : {}),
    ...(Array.isArray(m.units)
      ? {
          units: m.units.slice(0, 30).map((u, uIdx) => ({
            id:
              u.id && FIELD_LIMITS.ID_PATTERN.test(u.id)
                ? u.id.slice(0, 128)
                : `unit_${Date.now()}_${idx}_${uIdx}`,
            title: (u.title || `Unit ${uIdx + 1}`).trim().slice(0, 140) || `Unit ${uIdx + 1}`,
            status: u.status === 'done' ? ('done' as const) : ('pending' as const),
            ...(typeof u.estimatedMinutes === 'number'
              ? { estimatedMinutes: Math.min(360, Math.max(1, Math.round(u.estimatedMinutes))) }
              : {}),
            ...(u.energyRequirement ? { energyRequirement: u.energyRequirement } : {}),
          })),
        }
      : {}),
  }));
}

export type TaskUndoSnapshot = Pick<
  DailyTask,
  | 'id'
  | 'targetId'
  | 'monthKey'
  | 'dayDate'
  | 'title'
  | 'category'
  | 'environmentCategoryId'
  | 'subcategoryId'
  | 'subcategory'
  | 'plannedUnits'
  | 'completedUnits'
  | 'unitLabel'
  | 'estimatedMinutes'
  | 'timeBlock'
  | 'scheduledTime'
  | 'alarmEnabled'
  | 'priorityOrder'
  | 'isDone'
  | 'status'
  | 'scheduleRevision'
  | 'priority'
  | 'dueDate'
  | 'energyRequirement'
  | 'description'
  | 'notes'
  | 'measurementUnit'
  | 'recurrence'
  | 'modules'
  | 'isCustom'
  | 'aiRationale'
>;

export function toTaskUndoSnapshot(task: DailyTask): TaskUndoSnapshot {
  return {
    id: task.id,
    targetId: task.targetId,
    monthKey: task.monthKey,
    dayDate: task.dayDate,
    title: task.title,
    category: task.category,
    environmentCategoryId: task.environmentCategoryId,
    subcategoryId: task.subcategoryId,
    subcategory: task.subcategory,
    plannedUnits: task.plannedUnits,
    completedUnits: task.completedUnits,
    unitLabel: task.unitLabel,
    estimatedMinutes: task.estimatedMinutes,
    timeBlock: task.timeBlock,
    scheduledTime: task.scheduledTime,
    alarmEnabled: task.alarmEnabled,
    priorityOrder: task.priorityOrder,
    isDone: task.isDone,
    status: task.status,
    scheduleRevision: task.scheduleRevision,
    priority: task.priority,
    dueDate: task.dueDate,
    energyRequirement: task.energyRequirement,
    description: task.description,
    notes: task.notes,
    measurementUnit: task.measurementUnit,
    recurrence: task.recurrence,
    modules: task.modules,
    isCustom: task.isCustom,
    aiRationale: task.aiRationale,
  };
}

export interface WorkspaceMutationEvent {
  entityType: 'goal' | 'task' | 'situationLog';
  entityId: string;
  action: 'upsert' | 'archive';
}

export interface ClassRoutineInput {
  courseName: string;
  courseCode: string;
  dayOfWeek: WeekdayNumber;
  startTime: string;
  endTime: string;
  location: string;
  teacherName?: string;
  semesterStartDate: string;
  semesterEndDate: string;
  prepBufferMinutes: number;
  travelBufferMinutes: number;
  enabled?: boolean;
  notes?: string;
}

export interface ClassExceptionInput {
  routineId?: string;
  date: string;
  action: ClassExceptionAction;
  rescheduledToDate?: string;
  overrideCourseName?: string;
  overrideCourseCode?: string;
  overrideStartTime?: string;
  overrideEndTime?: string;
  overrideLocation?: string;
  overrideTeacherName?: string;
  overridePrepBufferMinutes?: number;
  overrideTravelBufferMinutes?: number;
  reason?: string;
}

export function useWorkspaceData(onWorkspaceChange?: (event: WorkspaceMutationEvent) => void) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [targets, setTargets] = useState<MonthlyTarget[]>([]);
  const [tasks, setTasks] = useState<DailyTask[]>([]);
  const [situationLogs, setSituationLogs] = useState<SituationLog[]>([]);
  const [classRoutines, setClassRoutines] = useState<ClassRoutine[]>([]);
  const [classExceptions, setClassExceptions] = useState<ClassScheduleException[]>([]);
  const [sleepSchedules, setSleepSchedules] = useState<SleepScheduleDay[]>([]);
  const [sleepOverrides, setSleepOverrides] = useState<SleepOverride[]>([]);
  const [environmentCategories, setEnvironmentCategories] = useState<EnvironmentCategory[]>([]);
  const [subcategories, setSubcategories] = useState<SubcategoryEntity[]>([]);
  const [taskSessions, setTaskSessions] = useState<TaskSession[]>([]);
  const [placeAlarms, setPlaceAlarms] = useState<PlaceAlarm[]>([]);
  const [placeAlarmEvents, setPlaceAlarmEvents] = useState<PlaceAlarmEvent[]>([]);
  const [taskExecutionLogs, setTaskExecutionLogs] = useState<TaskExecutionLog[]>([]);
  const [dailyReviews, setDailyReviews] = useState<DailyReview[]>([]);
  const [storedPerformanceProfile, setStoredPerformanceProfile] =
    useState<PerformanceProfile | null>(null);
  const [performanceSnapshots, setPerformanceSnapshots] = useState<PerformanceSnapshot[]>([]);
  const [schedulingFeedback, setSchedulingFeedback] = useState<SchedulingFeedback[]>([]);
  const [aiProviderSettings, setAiProviderSettings] = useState<AIProviderPreferences | null>(null);
  const [loadingData, setLoadingData] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);

  const seededEnvUidsRef = useRef<Set<string>>(new Set());
  const seededSubcatUidsRef = useRef<Set<string>>(new Set());
  const seededSleepUidsRef = useRef<Set<string>>(new Set());
  const loggedEventIdsRef = useRef<Set<string>>(new Set());
  const pausedSessionStateRef = useRef<
    Map<string, { pausedAtMs?: number; accumulatedPausedMs: number }>
  >(new Map());
  const profileDocExistsRef = useRef<boolean>(false);
  const aiSettingsDocExistsRef = useRef<boolean>(false);

  useEffect(() => {
    void testFirestoreConnection();
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      setAuthReady(true);
      if (!firebaseUser) {
        setProfile(null);
        setTargets([]);
        setTasks([]);
        setSituationLogs([]);
        setClassRoutines([]);
        setClassExceptions([]);
        setSleepSchedules([]);
        setSleepOverrides([]);
        setEnvironmentCategories([]);
        setSubcategories([]);
        setTaskSessions([]);
        setPlaceAlarms([]);
        setPlaceAlarmEvents([]);
        setTaskExecutionLogs([]);
        setDailyReviews([]);
        setStoredPerformanceProfile(null);
        setPerformanceSnapshots([]);
        setSchedulingFeedback([]);
        setAiProviderSettings(null);
        loggedEventIdsRef.current.clear();
        pausedSessionStateRef.current.clear();
        profileDocExistsRef.current = false;
        aiSettingsDocExistsRef.current = false;
        setLoadingData(false);
      }
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!authReady || !user) return;

    let cancelled = false;
    setLoadingData(true);
    setDataError(null);

    const uid = user.uid;
    const userDocRef = doc(db, 'users', uid);

    async function ensureUserProfile() {
      try {
        const snap = await getDoc(userDocRef);
        if (!snap.exists()) {
          const defaultName = (user?.displayName || user?.email?.split('@')[0] || 'Creator').slice(
            0,
            FIELD_LIMITS.DISPLAY_NAME_MAX
          );
          const initialProfile = {
            uid,
            displayName: defaultName,
            dailyCapacityMinutes: 240,
            weekendCapacityMinutes: 300,
            availabilityMode: 'focus_budget' as AvailabilityMode,
            activeMonth: getMonthKey(new Date()),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          await setDoc(userDocRef, initialProfile);
        }
      } catch (err) {
        if (!cancelled) {
          setDataError('Could not initialize workspace profile.');
          handleFirestoreError(err, OperationType.WRITE, `users/${uid}`);
        }
      }
    }

    let unsubProfile: (() => void) | undefined;
    let unsubTargets: (() => void) | undefined;
    let unsubTasks: (() => void) | undefined;
    let unsubLogs: (() => void) | undefined;
    let unsubRoutines: (() => void) | undefined;
    let unsubExceptions: (() => void) | undefined;
    let unsubSleepSchedules: (() => void) | undefined;
    let unsubSleepOverrides: (() => void) | undefined;
    let unsubEnvironments: (() => void) | undefined;
    let unsubSubcategories: (() => void) | undefined;
    let unsubSessions: (() => void) | undefined;
    let unsubPlaceAlarms: (() => void) | undefined;
    let unsubPlaceAlarmEvents: (() => void) | undefined;
    let unsubExecutionLogs: (() => void) | undefined;
    let unsubDailyReviews: (() => void) | undefined;
    let unsubPerfProfile: (() => void) | undefined;
    let unsubPerfSnapshots: (() => void) | undefined;
    let unsubSchedFeedback: (() => void) | undefined;
    let unsubAISettings: (() => void) | undefined;

    ensureUserProfile().then(() => {
      if (cancelled) return;

      unsubProfile = onSnapshot(
        userDocRef,
        (snap) => {
          if (snap.exists()) {
            const d = snap.data();
            setProfile({
              uid: d.uid,
              displayName: d.displayName,
              dailyCapacityMinutes: d.dailyCapacityMinutes,
              weekendCapacityMinutes: d.weekendCapacityMinutes,
              availabilityMode:
                d.availabilityMode === 'raw_window' ? 'raw_window' : 'focus_budget',
              activeMonth: d.activeMonth,
              whatsappNumber: d.whatsappNumber || '',
              knockStyle: (d.knockStyle as KnockStyle) || 'banglish',
              autoAlarmEnabled: d.autoAlarmEnabled !== false,
              preferredLanguage:
                d.preferredLanguage === 'en'
                  ? 'en'
                  : d.preferredLanguage === 'bn'
                  ? 'bn'
                  : undefined,
            });
          }
          setLoadingData(false);
        },
        (err) => handleFirestoreError(err, OperationType.GET, `users/${uid}`)
      );

      const targetsQuery = query(
        collection(db, 'users', uid, 'targets'),
        where('ownerId', '==', uid),
        orderBy('createdAt', 'asc')
      );
      unsubTargets = onSnapshot(
        targetsQuery,
        (snap) => {
          const items: MonthlyTarget[] = snap.docs.map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              monthKey: data.monthKey,
              title: data.title,
              category: data.category as TargetCategory,
              ...(typeof data.environmentCategoryId === 'string' && data.environmentCategoryId
                ? { environmentCategoryId: data.environmentCategoryId }
                : {}),
              ...(typeof data.subcategoryId === 'string' && data.subcategoryId
                ? { subcategoryId: data.subcategoryId }
                : {}),
              ...(typeof data.subcategory === 'string' && data.subcategory
                ? { subcategory: data.subcategory }
                : {}),
              unitLabel: data.unitLabel,
              totalUnits: Number(data.totalUnits) || 1,
              completedUnits: Number(data.completedUnits) || 0,
              priority: data.priority as TargetPriority,
              ...(typeof data.description === 'string' && data.description
                ? { description: data.description }
                : {}),
              ...(typeof data.startDate === 'string' && data.startDate
                ? { startDate: data.startDate }
                : {}),
              ...(typeof data.dueDate === 'string' && data.dueDate ? { dueDate: data.dueDate } : {}),
              ...(typeof data.energyRequirement === 'string' && data.energyRequirement
                ? { energyRequirement: data.energyRequirement as EnergyRequirement }
                : {}),
              ...(typeof data.difficultyLevel === 'string' && data.difficultyLevel
                ? { difficultyLevel: data.difficultyLevel as MonthlyTarget['difficultyLevel'] }
                : {}),
              ...(typeof data.requiresPractice === 'boolean'
                ? { requiresPractice: data.requiresPractice }
                : {}),
              ...(typeof data.practiceCompleted === 'boolean'
                ? { practiceCompleted: data.practiceCompleted }
                : {}),
              ...(typeof data.requiresRepeatedAttempts === 'boolean'
                ? { requiresRepeatedAttempts: data.requiresRepeatedAttempts }
                : {}),
              ...(typeof data.requiresRevision === 'boolean'
                ? { requiresRevision: data.requiresRevision }
                : {}),
              ...(typeof data.hasAssignment === 'boolean'
                ? { hasAssignment: data.hasAssignment }
                : {}),
              ...(typeof data.assignmentCompleted === 'boolean'
                ? { assignmentCompleted: data.assignmentCompleted }
                : {}),
              ...(typeof data.assignmentDeadline === 'string' && data.assignmentDeadline
                ? { assignmentDeadline: data.assignmentDeadline }
                : {}),
              ...(typeof data.learningStrategy === 'string' && data.learningStrategy
                ? { learningStrategy: data.learningStrategy }
                : {}),
              ...(Array.isArray(data.selectedDays)
                ? {
                    selectedDays: data.selectedDays.filter(
                      (x: unknown): x is number => typeof x === 'number'
                    ),
                  }
                : {}),
              ...(typeof data.additionalContext === 'string' && data.additionalContext
                ? { additionalContext: data.additionalContext }
                : {}),
              ...(sanitizeSchedulingPreferences(data.schedulingPreferences)
                ? {
                    schedulingPreferences: sanitizeSchedulingPreferences(
                      data.schedulingPreferences
                    ),
                  }
                : {}),
              paused: Boolean(data.paused),
              notes: data.notes || '',
            };
          });
          setTargets(items);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/targets`)
      );

      const tasksQuery = query(
        collection(db, 'users', uid, 'tasks'),
        where('ownerId', '==', uid),
        orderBy('dayDate', 'asc')
      );
      unsubTasks = onSnapshot(
        tasksQuery,
        (snap) => {
          const items: DailyTask[] = snap.docs.map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              targetId: data.targetId,
              monthKey: data.monthKey,
              dayDate: data.dayDate,
              title: data.title,
              category: data.category as TargetCategory,
              ...(typeof data.environmentCategoryId === 'string' && data.environmentCategoryId
                ? { environmentCategoryId: data.environmentCategoryId }
                : {}),
              ...(typeof data.subcategoryId === 'string' && data.subcategoryId
                ? { subcategoryId: data.subcategoryId }
                : {}),
              ...(typeof data.subcategory === 'string' && data.subcategory
                ? { subcategory: data.subcategory }
                : {}),
              plannedUnits: Number(data.plannedUnits) || 0,
              completedUnits: Number(data.completedUnits) || 0,
              unitLabel: data.unitLabel,
              estimatedMinutes: Number(data.estimatedMinutes) || 30,
              timeBlock: data.timeBlock as TimeBlock,
              scheduledTime: data.scheduledTime || undefined,
              alarmEnabled: data.alarmEnabled !== false,
              priorityOrder:
                typeof data.priorityOrder === 'number' ? data.priorityOrder : undefined,
              isDone: Boolean(data.isDone),
              status: (data.status as TaskExecutionStatus | undefined) ?? (data.isDone ? 'done' : 'pending'),
              actualStartTime: data.actualStartTime || undefined,
              scheduleRevision:
                typeof data.scheduleRevision === 'number' ? data.scheduleRevision : 1,
              dependsOnTaskIds: Array.isArray(data.dependsOnTaskIds)
                ? data.dependsOnTaskIds.filter((x: unknown): x is string => typeof x === 'string')
                : undefined,
              locked: Boolean(data.locked),
              priority: (data.priority as TargetPriority | undefined) ?? undefined,
              dueDate: typeof data.dueDate === 'string' ? data.dueDate : undefined,
              ...(typeof data.energyRequirement === 'string' && data.energyRequirement
                ? { energyRequirement: data.energyRequirement as EnergyRequirement }
                : {}),
              ...(typeof data.preferredTimeOfDay === 'string' && data.preferredTimeOfDay
                ? { preferredTimeOfDay: data.preferredTimeOfDay as DailyTask['preferredTimeOfDay'] }
                : {}),
              ...(typeof data.flexibility === 'string' && data.flexibility
                ? { flexibility: data.flexibility as DailyTask['flexibility'] }
                : {}),
              ...(sanitizeSchedulingPreferences(data.schedulingPreferences)
                ? {
                    schedulingPreferences: sanitizeSchedulingPreferences(
                      data.schedulingPreferences
                    ),
                  }
                : {}),
              ...(data.scheduleExplanation && typeof data.scheduleExplanation === 'object'
                ? { scheduleExplanation: data.scheduleExplanation as TaskScheduleExplanation }
                : {}),
              ...(typeof data.description === 'string' && data.description
                ? { description: data.description }
                : {}),
              ...(typeof data.notes === 'string' && data.notes ? { notes: data.notes } : {}),
              ...(typeof data.measurementUnit === 'string' && data.measurementUnit
                ? { measurementUnit: data.measurementUnit as TaskMeasurementUnit }
                : {}),
              ...(data.recurrence && typeof data.recurrence === 'object'
                ? { recurrence: data.recurrence as TaskRecurrence }
                : {}),
              ...(Array.isArray(data.modules) ? { modules: data.modules as TaskModule[] } : {}),
              ...(typeof data.isCustom === 'boolean' ? { isCustom: data.isCustom } : {}),
              ...(typeof data.splitGroupId === 'string' && data.splitGroupId
                ? { splitGroupId: data.splitGroupId }
                : {}),
              ...(typeof data.partIndex === 'number' ? { partIndex: data.partIndex } : {}),
              ...(typeof data.partTotal === 'number' ? { partTotal: data.partTotal } : {}),
              ...(typeof data.parentTaskId === 'string' && data.parentTaskId
                ? { parentTaskId: data.parentTaskId }
                : {}),
              aiRationale: data.aiRationale || '',
            };
          });
          setTasks(items);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/tasks`)
      );

      const logsQuery = query(
        collection(db, 'users', uid, 'situationLogs'),
        where('ownerId', '==', uid),
        orderBy('createdAt', 'desc')
      );
      unsubLogs = onSnapshot(
        logsQuery,
        (snap) => {
          const items: SituationLog[] = snap.docs.slice(0, 30).map((d) => {
            const data = d.data();
            const createdAtIso =
              data.createdAt && typeof data.createdAt.toDate === 'function'
                ? data.createdAt.toDate().toISOString()
                : undefined;
            return {
              id: d.id,
              ownerId: data.ownerId,
              dayDate: data.dayDate,
              energyLevel: data.energyLevel as EnergyLevel,
              availableMinutes: Number(data.availableMinutes) || 180,
              situationNote: data.situationNote || '',
              strategySummary: data.strategySummary || '',
              weeklyPacingNote: data.weeklyPacingNote || '',
              entryType: (data.entryType as 'ai_plan' | 'journal' | undefined) ?? 'ai_plan',
              journalNote: data.journalNote || '',
              tags: Array.isArray(data.tags)
                ? data.tags.filter((t: unknown): t is string => typeof t === 'string').slice(0, 10)
                : [],
              ...(data.distributionMode === 'manual' || data.distributionMode === 'ai'
                ? { distributionMode: data.distributionMode as DistributionMode }
                : {}),
              ...(data.generationMethod === 'deterministic' || data.generationMethod === 'ai'
                ? { generationMethod: data.generationMethod as GenerationMethod }
                : {}),
              ...(typeof data.modelId === 'string' && data.modelId
                ? { modelId: data.modelId.slice(0, 80) }
                : {}),
              createdAtIso,
            };
          });
          setSituationLogs(items);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/situationLogs`)
      );

      const routinesQuery = query(
        collection(db, 'users', uid, 'classRoutines'),
        where('ownerId', '==', uid)
      );
      unsubRoutines = onSnapshot(
        routinesQuery,
        (snap) => {
          const items: ClassRoutine[] = snap.docs.map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              courseName: data.courseName,
              courseCode: data.courseCode || '',
              dayOfWeek: Number(data.dayOfWeek) as WeekdayNumber,
              startTime: data.startTime,
              endTime: data.endTime,
              location: data.location,
              teacherName: data.teacherName || undefined,
              semesterStartDate: data.semesterStartDate,
              semesterEndDate: data.semesterEndDate,
              prepBufferMinutes: Number(data.prepBufferMinutes) || 0,
              travelBufferMinutes: Number(data.travelBufferMinutes) || 0,
              enabled: data.enabled !== false,
              notes: data.notes || undefined,
            };
          });
          setClassRoutines(
            items.sort((a, b) =>
              a.dayOfWeek !== b.dayOfWeek
                ? a.dayOfWeek - b.dayOfWeek
                : a.startTime.localeCompare(b.startTime)
            )
          );
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/classRoutines`)
      );

      const exceptionsQuery = query(
        collection(db, 'users', uid, 'classScheduleExceptions'),
        where('ownerId', '==', uid)
      );
      unsubExceptions = onSnapshot(
        exceptionsQuery,
        (snap) => {
          const items: ClassScheduleException[] = snap.docs.map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              routineId: data.routineId || undefined,
              date: data.date,
              action: data.action as ClassExceptionAction,
              rescheduledToDate: data.rescheduledToDate || undefined,
              overrideCourseName: data.overrideCourseName || undefined,
              overrideCourseCode: data.overrideCourseCode || undefined,
              overrideStartTime: data.overrideStartTime || undefined,
              overrideEndTime: data.overrideEndTime || undefined,
              overrideLocation: data.overrideLocation || undefined,
              overrideTeacherName: data.overrideTeacherName || undefined,
              overridePrepBufferMinutes:
                typeof data.overridePrepBufferMinutes === 'number'
                  ? data.overridePrepBufferMinutes
                  : undefined,
              overrideTravelBufferMinutes:
                typeof data.overrideTravelBufferMinutes === 'number'
                  ? data.overrideTravelBufferMinutes
                  : undefined,
              reason: data.reason || undefined,
            };
          });
          setClassExceptions(items);
        },
        (err) =>
          handleFirestoreError(err, OperationType.LIST, `users/${uid}/classScheduleExceptions`)
      );

      const sleepSchedulesQuery = query(
        collection(db, 'users', uid, 'sleepSchedules'),
        where('ownerId', '==', uid)
      );
      unsubSleepSchedules = onSnapshot(
        sleepSchedulesQuery,
        (snap) => {
          if (snap.empty && !seededSleepUidsRef.current.has(uid)) {
            seededSleepUidsRef.current.add(uid);
            const defaults = createDefaultSleepSchedule(uid);
            setSleepSchedules(defaults);
            const batch = writeBatch(db);
            for (const day of defaults) {
              batch.set(doc(db, 'users', uid, 'sleepSchedules', day.id), {
                ownerId: uid,
                dayOfWeek: day.dayOfWeek,
                sleepStartHHMM: day.sleepStartHHMM,
                wakeUpHHMM: day.wakeUpHHMM,
                targetSleepMinutes: day.targetSleepMinutes ?? 420,
                windDownMinutes: day.windDownMinutes,
                wakePrepMinutes: day.wakePrepMinutes,
                enabled: day.enabled,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            }
            void batch.commit().catch((err) =>
              handleFirestoreError(err, OperationType.WRITE, `users/${uid}/sleepSchedules`)
            );
            return;
          }

          const order: WeekdayNumber[] = [1, 2, 3, 4, 5, 6, 0];
          const items: SleepScheduleDay[] = snap.docs.map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              dayOfWeek: Number(data.dayOfWeek) as WeekdayNumber,
              sleepStartHHMM: data.sleepStartHHMM,
              wakeUpHHMM: data.wakeUpHHMM,
              ...(typeof data.targetSleepMinutes === 'number'
                ? { targetSleepMinutes: data.targetSleepMinutes }
                : {}),
              windDownMinutes: Number(data.windDownMinutes) || 0,
              wakePrepMinutes: Number(data.wakePrepMinutes) || 0,
              enabled: data.enabled !== false,
            };
          });
          setSleepSchedules(
            items.sort((a, b) => order.indexOf(a.dayOfWeek) - order.indexOf(b.dayOfWeek))
          );
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/sleepSchedules`)
      );

      const sleepOverridesQuery = query(
        collection(db, 'users', uid, 'sleepOverrides'),
        where('ownerId', '==', uid)
      );
      unsubSleepOverrides = onSnapshot(
        sleepOverridesQuery,
        (snap) => {
          const items: SleepOverride[] = snap.docs.map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              date: data.date,
              sleepStartHHMM: data.sleepStartHHMM,
              wakeUpHHMM: data.wakeUpHHMM,
              windDownMinutes: Number(data.windDownMinutes) || 0,
              wakePrepMinutes: Number(data.wakePrepMinutes) || 0,
              isRestDay: Boolean(data.isRestDay),
              ...(typeof data.note === 'string' && data.note ? { note: data.note } : {}),
            };
          });
          setSleepOverrides(items.sort((a, b) => a.date.localeCompare(b.date)));
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/sleepOverrides`)
      );

      const environmentsQuery = query(
        collection(db, 'users', uid, 'environmentCategories'),
        where('ownerId', '==', uid)
      );
      unsubEnvironments = onSnapshot(
        environmentsQuery,
        (snap) => {
          if (snap.empty && !seededEnvUidsRef.current.has(uid)) {
            seededEnvUidsRef.current.add(uid);
            const seeds = createSeedEnvironmentCategories(uid);
            setEnvironmentCategories(seeds);
            const seedOps: FirestoreBatchWriteOp[] = seeds.map((envCat) => ({
              kind: 'set',
              ref: doc(db, 'users', uid, 'environmentCategories', envCat.id),
              ruleLookups: 1,
              data: {
                ownerId: uid,
                name: envCat.name,
                slug: envCat.slug,
                description: envCat.description,
                subcategories: envCat.subcategories,
                color: envCat.color,
                icon: envCat.icon,
                defaultSessionMinutes: envCat.defaultSessionMinutes,
                defaultEnergyTier: envCat.defaultEnergyTier,
                sortOrder: envCat.sortOrder,
                isDefaultSeed: true,
                archived: false,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              },
            }));
            void commitLookupSafeBatches(seedOps).catch((err) =>
              handleFirestoreError(err, OperationType.WRITE, `users/${uid}/environmentCategories`)
            );
            return;
          }

          const items: EnvironmentCategory[] = snap.docs.map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              name: data.name,
              slug: data.slug,
              description: data.description || '',
              subcategories: Array.isArray(data.subcategories)
                ? data.subcategories.filter((s: unknown): s is string => typeof s === 'string')
                : [],
              color: (data.color as EnvironmentColorToken) || 'slate',
              icon: data.icon || 'layers',
              defaultSessionMinutes: Number(data.defaultSessionMinutes) || 45,
              defaultEnergyTier: (data.defaultEnergyTier as EnergyTier) || 'moderate_focus',
              ...(sanitizeSchedulingPreferences(data.defaultSchedulingPreferences)
                ? {
                    defaultSchedulingPreferences: sanitizeSchedulingPreferences(
                      data.defaultSchedulingPreferences
                    ),
                  }
                : {}),
              sortOrder: Number(data.sortOrder) || 0,
              isDefaultSeed: Boolean(data.isDefaultSeed),
              archived: Boolean(data.archived),
            };
          });
          setEnvironmentCategories(items.sort((a, b) => a.sortOrder - b.sortOrder));
        },
        (err) =>
          handleFirestoreError(err, OperationType.LIST, `users/${uid}/environmentCategories`)
      );

      const subcategoriesQuery = query(
        collection(db, 'users', uid, 'subcategories'),
        where('ownerId', '==', uid)
      );
      unsubSubcategories = onSnapshot(
        subcategoriesQuery,
        (snap) => {
          if (snap.empty && !seededSubcatUidsRef.current.has(uid)) {
            seededSubcatUidsRef.current.add(uid);
            const seeds = createSeedSubcategories(uid);
            setSubcategories(seeds);
            const seedOps: FirestoreBatchWriteOp[] = seeds.map((sub) => {
              const cleanPrefs = sanitizeSchedulingPreferencesForFirestore(sub.schedulingPreferences);
              return {
                kind: 'set',
                ref: doc(db, 'users', uid, 'subcategories', sub.id),
                ruleLookups: 1,
                data: {
                  ownerId: uid,
                  categoryId: sub.categoryId,
                  name: sub.name,
                  slug: sub.slug,
                  ...(sub.description ? { description: sub.description } : {}),
                  ...(sub.icon ? { icon: sub.icon } : {}),
                  ...(sub.color ? { color: sub.color } : {}),
                  sortOrder: sub.sortOrder,
                  recurrenceType: sub.recurrenceType,
                  recurrenceConfig: sanitizeRecurrenceConfig(sub.recurrenceType, sub.recurrenceConfig),
                  ...(cleanPrefs ? { schedulingPreferences: cleanPrefs } : {}),
                  ...(sub.priority ? { priority: sub.priority } : {}),
                  status: sub.status,
                  ...(sub.customInstructions ? { customInstructions: sub.customInstructions } : {}),
                  isDefaultSeed: true,
                  ...(sub.legacySeedKey ? { legacySeedKey: sub.legacySeedKey } : {}),
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                },
              };
            });
            void commitLookupSafeBatches(seedOps).catch((err) =>
              handleFirestoreError(err, OperationType.WRITE, `users/${uid}/subcategories`)
            );
            return;
          }

          const items: SubcategoryEntity[] = snap.docs.map((d) => {
            const data = d.data();
            const rType = normalizeRecurrenceType(data.recurrenceType);
            return {
              id: d.id,
              ownerId: String(data.ownerId || uid),
              categoryId: String(data.categoryId || 'env_admin'),
              name: String(data.name || 'Subcategory'),
              slug: String(data.slug || 'subcategory'),
              ...(typeof data.description === 'string' && data.description
                ? { description: data.description }
                : {}),
              ...(typeof data.icon === 'string' && data.icon ? { icon: data.icon } : {}),
              ...(typeof data.color === 'string'
                ? { color: data.color as EnvironmentColorToken }
                : {}),
              sortOrder: Number(data.sortOrder) || 0,
              recurrenceType: rType,
              recurrenceConfig: sanitizeRecurrenceConfig(rType, data.recurrenceConfig),
              ...(typeof data.startDate === 'string' && data.startDate
                ? { startDate: data.startDate }
                : {}),
              ...(typeof data.endDate === 'string' && data.endDate ? { endDate: data.endDate } : {}),
              ...(sanitizeSchedulingPreferences(data.schedulingPreferences)
                ? {
                    schedulingPreferences: sanitizeSchedulingPreferences(
                      data.schedulingPreferences
                    ),
                  }
                : {}),
              ...(typeof data.priority === 'string'
                ? { priority: data.priority as SubcategoryEntity['priority'] }
                : {}),
              status:
                data.status === 'inactive' || data.status === 'archived' ? data.status : 'active',
              ...(typeof data.customInstructions === 'string' && data.customInstructions
                ? { customInstructions: data.customInstructions }
                : {}),
              isDefaultSeed: Boolean(data.isDefaultSeed),
              ...(typeof data.legacySeedKey === 'string' && data.legacySeedKey
                ? { legacySeedKey: data.legacySeedKey }
                : {}),
            };
          });
          setSubcategories(items.sort((a, b) => a.sortOrder - b.sortOrder));
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/subcategories`)
      );

      const sessionsQuery = query(
        collection(db, 'users', uid, 'taskSessions'),
        where('ownerId', '==', uid)
      );
      unsubSessions = onSnapshot(
        sessionsQuery,
        (snap) => {
          const items: TaskSession[] = snap.docs.map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              taskId: data.taskId,
              taskTitle: data.taskTitle,
              status: data.status as TaskSession['status'],
              startedAtIso: data.startedAtIso,
              endedAtIso: data.endedAtIso || undefined,
              plannedMinutes: Number(data.plannedMinutes) || 30,
              actualMinutes:
                typeof data.actualMinutes === 'number' ? data.actualMinutes : undefined,
            };
          });
          setTaskSessions(items);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/taskSessions`)
      );

      const placeAlarmsQuery = query(
        collection(db, 'users', uid, 'placeAlarms'),
        where('userId', '==', uid)
      );
      unsubPlaceAlarms = onSnapshot(
        placeAlarmsQuery,
        (snap) => {
          const items: PlaceAlarm[] = snap.docs.map((d) => {
            const data = d.data();
            const createdAtIso =
              data.createdAt && typeof data.createdAt.toDate === 'function'
                ? data.createdAt.toDate().toISOString()
                : new Date().toISOString();
            const updatedAtIso =
              data.updatedAt && typeof data.updatedAt.toDate === 'function'
                ? data.updatedAt.toDate().toISOString()
                : createdAtIso;
            return {
              id: d.id,
              alarmId: String(data.alarmId || d.id),
              userId: String(data.userId || uid),
              ...(typeof data.linkedTaskId === 'string' && data.linkedTaskId
                ? { linkedTaskId: data.linkedTaskId }
                : {}),
              title: String(data.title || 'Location Reminder'),
              ...(typeof data.description === 'string' && data.description
                ? { description: data.description }
                : {}),
              locationName: String(data.locationName || 'Saved Location'),
              ...(typeof data.formattedAddress === 'string' && data.formattedAddress
                ? { formattedAddress: data.formattedAddress }
                : {}),
              ...(typeof data.placeId === 'string' && data.placeId
                ? { placeId: data.placeId }
                : {}),
              latitude: Number(data.latitude ?? 0),
              longitude: Number(data.longitude ?? 0),
              radiusMeters: clampRadiusMeters(Number(data.radiusMeters ?? 250)),
              triggerType: (data.triggerType as PlaceAlarmTriggerType) || 'ENTER',
              repeatMode: (data.repeatMode as PlaceAlarmRepeatMode) || 'EVERY_ENTRY',
              selectedDays: Array.isArray(data.selectedDays)
                ? data.selectedDays.filter((n: unknown): n is number => typeof n === 'number')
                : [],
              active: data.active !== false,
              taskCompletionBehavior:
                (data.taskCompletionBehavior as PlaceAlarmCompletionBehavior) || 'disable_alarm',
              createdAtIso,
              updatedAtIso,
              ...(typeof data.lastTriggeredAtIso === 'string'
                ? { lastTriggeredAtIso: data.lastTriggeredAtIso }
                : {}),
              ...(data.lastTriggeredLocation && typeof data.lastTriggeredLocation === 'object'
                ? {
                    lastTriggeredLocation:
                      data.lastTriggeredLocation as PlaceAlarm['lastTriggeredLocation'],
                  }
                : {}),
              ...(typeof data.lastPresenceState === 'string'
                ? {
                    lastPresenceState:
                      data.lastPresenceState as PlaceAlarm['lastPresenceState'],
                  }
                : {}),
              notificationCooldown: clampCooldownSeconds(
                Number(data.notificationCooldown ?? PLACE_ALARM_LIMITS.DEFAULT_COOLDOWN_SECONDS)
              ),
              timezone: String(data.timezone || PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE),
              ...(typeof data.snoozedUntilIso === 'string'
                ? { snoozedUntilIso: data.snoozedUntilIso }
                : {}),
              ...(typeof data.snoozeKey === 'string' ? { snoozeKey: data.snoozeKey } : {}),
            };
          });
          setPlaceAlarms(items.sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso)));
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/placeAlarms`)
      );

      const placeAlarmEventsQuery = query(
        collection(db, 'users', uid, 'placeAlarmEvents'),
        where('userId', '==', uid)
      );
      unsubPlaceAlarmEvents = onSnapshot(
        placeAlarmEventsQuery,
        (snap) => {
          const items: PlaceAlarmEvent[] = snap.docs
            .map((d) => {
              const data = d.data();
              const createdAtIso =
                data.createdAt && typeof data.createdAt.toDate === 'function'
                  ? data.createdAt.toDate().toISOString()
                  : String(data.occurredAtIso || new Date().toISOString());
              return {
                id: d.id,
                alarmId: String(data.alarmId || ''),
                userId: String(data.userId || uid),
                ...(typeof data.linkedTaskId === 'string' && data.linkedTaskId
                  ? { linkedTaskId: data.linkedTaskId }
                  : {}),
                alarmTitle: String(data.alarmTitle || ''),
                locationName: String(data.locationName || ''),
                transition: (data.transition === 'EXIT' ? 'EXIT' : 'ENTER') as 'ENTER' | 'EXIT',
                distanceMeters: Number(data.distanceMeters ?? 0),
                accuracyMeters: Number(data.accuracyMeters ?? 0),
                occurredAtIso: String(data.occurredAtIso || createdAtIso),
                deliveredPush: Boolean(data.deliveredPush),
                ...(typeof data.groupKey === 'string' && data.groupKey
                  ? { groupKey: data.groupKey }
                  : {}),
                ...(typeof data.actionTaken === 'string'
                  ? { actionTaken: data.actionTaken as PlaceAlarmEvent['actionTaken'] }
                  : {}),
                createdAtIso,
              };
            })
            .sort((a, b) => b.occurredAtIso.localeCompare(a.occurredAtIso))
            .slice(0, 100);
          setPlaceAlarmEvents(items);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/placeAlarmEvents`)
      );

      const executionLogsQuery = query(
        collection(db, 'users', uid, 'taskExecutionLogs'),
        where('ownerId', '==', uid)
      );
      unsubExecutionLogs = onSnapshot(
        executionLogsQuery,
        (snap) => {
          const items: TaskExecutionLog[] = snap.docs
            .map((d) => {
              const data = d.data();
              const createdAtIso = String(
                data.createdAtIso ||
                  (data.createdAt && typeof data.createdAt.toDate === 'function'
                    ? data.createdAt.toDate().toISOString()
                    : new Date().toISOString())
              );
              loggedEventIdsRef.current.add(d.id);
              return {
                id: d.id,
                ownerId: String(data.ownerId || uid),
                taskId: String(data.taskId || ''),
                taskTitle: String(data.taskTitle || ''),
                targetId: String(data.targetId || 'general'),
                ...(typeof data.targetTitle === 'string' && data.targetTitle
                  ? { targetTitle: data.targetTitle }
                  : {}),
                category: (data.category as TargetCategory) || 'personal',
                ...(typeof data.environmentCategoryId === 'string' && data.environmentCategoryId
                  ? { environmentCategoryId: data.environmentCategoryId }
                  : {}),
                dayDate: String(data.dayDate || ''),
                plannedDurationMinutes: Number(data.plannedDurationMinutes) || 0,
                actualDurationMinutes: Number(data.actualDurationMinutes) || 0,
                ...(typeof data.pausedDurationMinutes === 'number'
                  ? { pausedDurationMinutes: data.pausedDurationMinutes }
                  : {}),
                plannedUnits: Number(data.plannedUnits) || 0,
                completedUnits: Number(data.completedUnits) || 0,
                unitLabel: String(data.unitLabel || 'step'),
                outcome: (data.outcome as TaskExecutionOutcome) || 'started',
                ...(typeof data.startedAtIso === 'string' ? { startedAtIso: data.startedAtIso } : {}),
                ...(typeof data.completedAtIso === 'string'
                  ? { completedAtIso: data.completedAtIso }
                  : {}),
                ...(typeof data.energyLevelSnapshot === 'string'
                  ? { energyLevelSnapshot: data.energyLevelSnapshot as EnergyLevel }
                  : {}),
                scheduleRevision: Number(data.scheduleRevision) || 1,
                eventId: String(data.eventId || d.id),
                ...(typeof data.note === 'string' && data.note ? { note: data.note } : {}),
                createdAtIso,
              };
            })
            .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
          setTaskExecutionLogs(items);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/taskExecutionLogs`)
      );

      const dailyReviewsQuery = query(
        collection(db, 'users', uid, 'dailyReviews'),
        where('ownerId', '==', uid)
      );
      unsubDailyReviews = onSnapshot(
        dailyReviewsQuery,
        (snap) => {
          const items: DailyReview[] = snap.docs
            .map((d) => {
              const data = d.data();
              return {
                id: d.id,
                ownerId: String(data.ownerId || uid),
                reviewDate: String(data.reviewDate || d.id),
                completionScore: Number(data.completionScore) || 0,
                energyEnd: (data.energyEnd as EnergyLevel) || 'balanced',
                focusRating: Number(data.focusRating) || 3,
                wins: String(data.wins || ''),
                blockers: String(data.blockers || ''),
                notes: String(data.notes || ''),
                plannedMinutes: Number(data.plannedMinutes) || 0,
                completedMinutes: Number(data.completedMinutes) || 0,
                plannedTasksCount: Number(data.plannedTasksCount) || 0,
                completedTasksCount: Number(data.completedTasksCount) || 0,
                createdAtIso: String(data.createdAtIso || new Date().toISOString()),
                updatedAtIso: String(data.updatedAtIso || new Date().toISOString()),
              };
            })
            .sort((a, b) => b.reviewDate.localeCompare(a.reviewDate));
          setDailyReviews(items);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/dailyReviews`)
      );

      unsubPerfProfile = onSnapshot(
        doc(db, 'users', uid, 'performanceProfiles', 'default'),
        (snap) => {
          profileDocExistsRef.current = snap.exists();
          if (snap.exists()) {
            const data = snap.data();
            setStoredPerformanceProfile({
              id: 'default',
              ownerId: String(data.ownerId || uid),
              sampleSize: Number(data.sampleSize) || 0,
              completedSampleSize: Number(data.completedSampleSize) || 0,
              outlierExcludedCount: Number(data.outlierExcludedCount) || 0,
              confidenceStage: (data.confidenceStage as ConfidenceStage) || 'initial',
              overallDurationMultiplier: Number(data.overallDurationMultiplier) || 1,
              preferredSessionMinutes: Number(data.preferredSessionMinutes) || 45,
              breakCadenceMinutes: Number(data.breakCadenceMinutes) || 10,
              ...(typeof data.bestTimeWindow === 'string'
                ? { bestTimeWindow: data.bestTimeWindow as TimeWindowKey }
                : {}),
              categoryMetrics: (data.categoryMetrics as PerformanceProfile['categoryMetrics']) || {},
              windowMetrics: Array.isArray(data.windowMetrics)
                ? (data.windowMetrics as PerformanceProfile['windowMetrics'])
                : [],
              disabledCategories: Array.isArray(data.disabledCategories)
                ? (data.disabledCategories as TargetCategory[])
                : [],
              explanations: Array.isArray(data.explanations)
                ? data.explanations.filter((x: unknown): x is string => typeof x === 'string')
                : [],
              lastComputedAtIso: String(data.lastComputedAtIso || new Date().toISOString()),
              ...(typeof data.resetAtIso === 'string' && data.resetAtIso
                ? { resetAtIso: data.resetAtIso }
                : {}),
            });
          } else {
            setStoredPerformanceProfile(null);
          }
        },
        (err) =>
          handleFirestoreError(err, OperationType.GET, `users/${uid}/performanceProfiles/default`)
      );

      const snapshotsQuery = query(
        collection(db, 'users', uid, 'performanceSnapshots'),
        where('ownerId', '==', uid)
      );
      unsubPerfSnapshots = onSnapshot(
        snapshotsQuery,
        (snap) => {
          const items: PerformanceSnapshot[] = snap.docs
            .map((d) => {
              const data = d.data();
              return {
                id: d.id,
                ownerId: String(data.ownerId || uid),
                periodKey: String(data.periodKey || ''),
                periodType: (data.periodType === 'monthly' ? 'monthly' : 'weekly') as
                  | 'weekly'
                  | 'monthly',
                sampleSize: Number(data.sampleSize) || 0,
                completionRate: Number(data.completionRate) || 0,
                overallDurationRatio: Number(data.overallDurationRatio) || 1,
                confidenceStage: (data.confidenceStage as ConfidenceStage) || 'initial',
                summaryNote: String(data.summaryNote || ''),
                createdAtIso: String(data.createdAtIso || new Date().toISOString()),
              };
            })
            .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
          setPerformanceSnapshots(items);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/performanceSnapshots`)
      );

      const feedbackQuery = query(
        collection(db, 'users', uid, 'schedulingFeedback'),
        where('ownerId', '==', uid)
      );
      unsubSchedFeedback = onSnapshot(
        feedbackQuery,
        (snap) => {
          const items: SchedulingFeedback[] = snap.docs
            .map((d) => {
              const data = d.data();
              return {
                id: d.id,
                ownerId: String(data.ownerId || uid),
                feedbackType:
                  (data.feedbackType as SchedulingFeedback['feedbackType']) || 'duration_override',
                ...(typeof data.category === 'string'
                  ? { category: data.category as TargetCategory }
                  : {}),
                ...(typeof data.targetMultiplier === 'number'
                  ? { targetMultiplier: data.targetMultiplier }
                  : {}),
                ...(typeof data.preferredWindow === 'string'
                  ? { preferredWindow: data.preferredWindow as TimeWindowKey }
                  : {}),
                reason: String(data.reason || ''),
                createdAtIso: String(data.createdAtIso || new Date().toISOString()),
              };
            })
            .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
          setSchedulingFeedback(items);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/schedulingFeedback`)
      );

      unsubAISettings = onSnapshot(
        doc(db, 'users', uid, 'aiSettings', 'default'),
        (snap) => {
          aiSettingsDocExistsRef.current = snap.exists();
          if (snap.exists()) {
            const d = snap.data();
            const distributionMode: DistributionMode =
              d.distributionMode === 'ai' ? 'ai' : 'manual';
            const planningMode: AIPlanningMode =
              d.planningMode === 'chatgpt' || d.planningMode === 'manual' ? d.planningMode : 'gemini';
            const selectedProvider: SelectableAIProvider =
              d.selectedProvider === 'openai' ? 'openai' : 'gemini';
            const connectionStatus: AIProviderPreferences['connectionStatus'] =
              d.connectionStatus === 'connected' ||
              d.connectionStatus === 'unavailable' ||
              d.connectionStatus === 'error'
                ? d.connectionStatus
                : 'untested';
            setAiProviderSettings({
              ownerId: String(d.ownerId || uid),
              distributionMode,
              planningMode,
              selectedProvider,
              primaryModel:
                typeof d.primaryModel === 'string' && d.primaryModel.trim()
                  ? d.primaryModel.trim().slice(0, 80)
                  : 'gemini-4-hydrogen',
              fallbackModels: Array.isArray(d.fallbackModels)
                ? d.fallbackModels
                    .filter((m: unknown): m is string => typeof m === 'string' && m.trim().length > 0)
                    .slice(0, 5)
                : ['gemini-3.1-flash-lite'],
              connectionStatus,
              ...(typeof d.lastTestedAtIso === 'string' && d.lastTestedAtIso
                ? { lastTestedAtIso: d.lastTestedAtIso }
                : {}),
              ...(typeof d.lastTestMessage === 'string' && d.lastTestMessage
                ? { lastTestMessage: d.lastTestMessage }
                : {}),
              ...(d.lastSuccessfulDistributionMode === 'manual' ||
              d.lastSuccessfulDistributionMode === 'ai'
                ? {
                    lastSuccessfulDistributionMode:
                      d.lastSuccessfulDistributionMode as DistributionMode,
                  }
                : {}),
              ...(d.lastDistributionStatus === 'idle' ||
              d.lastDistributionStatus === 'succeeded' ||
              d.lastDistributionStatus === 'failed'
                ? { lastDistributionStatus: d.lastDistributionStatus }
                : {}),
              ...(typeof d.lastDistributionAtIso === 'string' && d.lastDistributionAtIso
                ? { lastDistributionAtIso: d.lastDistributionAtIso }
                : {}),
              ...(typeof d.lastDistributionMessage === 'string' && d.lastDistributionMessage
                ? { lastDistributionMessage: d.lastDistributionMessage }
                : {}),
            });
          } else {
            setAiProviderSettings(null);
          }
        },
        (err) => handleFirestoreError(err, OperationType.GET, `users/${uid}/aiSettings/default`)
      );
    });

    return () => {
      cancelled = true;
      unsubProfile?.();
      unsubTargets?.();
      unsubTasks?.();
      unsubLogs?.();
      unsubRoutines?.();
      unsubExceptions?.();
      unsubSleepSchedules?.();
      unsubSleepOverrides?.();
      unsubEnvironments?.();
      unsubSubcategories?.();
      unsubSessions?.();
      unsubPlaceAlarms?.();
      unsubPlaceAlarmEvents?.();
      unsubExecutionLogs?.();
      unsubDailyReviews?.();
      unsubPerfProfile?.();
      unsubPerfSnapshots?.();
      unsubSchedFeedback?.();
      unsubAISettings?.();
    };
  }, [authReady, user]);

  // Background debounced sync of notification queue with server runtime store
  useEffect(() => {
    if (!authReady || !user || loadingData) return;
    const todayTz = getTodayDateInTimeZone(DEFAULT_USER_TIMEZONE);
    const futureOrTodayTasks = tasks.filter(
      (t) => t.dayDate >= todayTz && t.status !== 'unscheduled' && t.status !== 'cancelled'
    );
    const timer = window.setTimeout(() => {
      void syncNotificationQueue({
        tasks: futureOrTodayTasks.map((t) => ({
          id: t.id,
          ownerId: t.ownerId,
          title: t.title,
          dayDate: t.dayDate,
          scheduledTime: getTaskScheduledTime(t),
          timeBlock: t.timeBlock,
          estimatedMinutes: t.estimatedMinutes,
          isDone: t.isDone,
          status: t.status,
          alarmEnabled: t.alarmEnabled,
          scheduleRevision: t.scheduleRevision || 1,
          dueDate: t.dueDate,
        })),
        routines: classRoutines,
        exceptions: classExceptions,
        sleepSchedules,
        sleepOverrides,
      }).catch(() => {
        // Non-fatal: never block workspace mutations if offline or server unreachable
      });
    }, 900);

    return () => window.clearTimeout(timer);
  }, [
    authReady,
    user,
    loadingData,
    tasks,
    classRoutines,
    classExceptions,
    sleepSchedules,
    sleepOverrides,
  ]);

  const updateCapacitySettings = useCallback(
    async (
      dailyCapacityMinutes: number,
      weekendCapacityMinutes: number,
      activeMonth?: string,
      availabilityMode?: AvailabilityMode
    ) => {
      if (!user || !profile) return;
      const ref = doc(db, 'users', user.uid);
      try {
        await updateDoc(ref, {
          dailyCapacityMinutes: Math.min(960, Math.max(15, Math.round(dailyCapacityMinutes))),
          weekendCapacityMinutes: Math.min(960, Math.max(15, Math.round(weekendCapacityMinutes))),
          ...(availabilityMode ? { availabilityMode } : {}),
          activeMonth: activeMonth || profile.activeMonth,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}`);
      }
    },
    [user, profile]
  );

  const updateAlarmSettings = useCallback(
    async (settings: {
      whatsappNumber: string;
      knockStyle: KnockStyle;
      autoAlarmEnabled: boolean;
    }) => {
      if (!user || !profile) return;
      const ref = doc(db, 'users', user.uid);
      const rawPhone = settings.whatsappNumber.trim();
      const normalizedPhone = rawPhone
        ? (rawPhone.startsWith('+') ? `+${rawPhone.slice(1).replace(/\D/g, '')}` : `+${rawPhone.replace(/\D/g, '')}`).slice(
            0,
            FIELD_LIMITS.WHATSAPP_MAX
          )
        : '';

      try {
        await updateDoc(ref, {
          whatsappNumber: normalizedPhone,
          knockStyle: settings.knockStyle,
          autoAlarmEnabled: settings.autoAlarmEnabled,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}`);
      }
    },
    [user, profile]
  );

  const updateLanguagePreference = useCallback(
    async (language: AppLanguage) => {
      if (!user || !profile) return;
      const ref = doc(db, 'users', user.uid);
      const nextLang: AppLanguage = language === 'en' ? 'en' : 'bn';
      try {
        await updateDoc(ref, {
          preferredLanguage: nextLang,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}`);
      }
    },
    [user, profile]
  );

  const getScheduleResetPreview = useCallback(async (): Promise<ScheduleResetPreview> => {
    if (!user) {
      throw new Error('Authentication required to inspect schedule reset preview.');
    }
    const uid = user.uid;

    const [revisionsSnap, notificationsSnap, jobsRes] = await Promise.all([
      getDocs(query(collection(db, 'users', uid, 'scheduleRevisions'), where('ownerId', '==', uid))),
      getDocs(query(collection(db, 'users', uid, 'notificationQueue'), where('ownerId', '==', uid))),
      listDistributionJobs(100).catch(() => ({ jobs: [] })),
    ]);

    const completedTasks = tasks.filter((t) => t.isDone || t.status === 'done');
    const activeTasks = tasks.filter((t) => !t.isDone && t.status !== 'done');
    const backlogTasks = activeTasks.filter(
      (t) => t.status === 'unscheduled' || !t.dayDate || !t.scheduledTime
    );
    const pendingScheduledTasks = activeTasks.filter(
      (t) => t.status !== 'unscheduled' && Boolean(t.dayDate && t.scheduledTime)
    );
    const aiPlanLogs = situationLogs.filter((l) => l.entryType !== 'journal');
    const journalLogs = situationLogs.filter((l) => l.entryType === 'journal');

    const activeTaskIds = new Set(activeTasks.map((t) => t.id));
    const pendingNotificationsCount = notificationsSnap.docs.filter((d) => {
      const data = d.data();
      const st = String(data.status || '');
      const taskId = String(data.taskId || '');
      return (
        st === 'scheduled' ||
        st === 'sending' ||
        st === 'snoozed' ||
        st === 'failed' ||
        activeTaskIds.has(taskId)
      );
    }).length;

    const linkedActiveAlarmsCount = placeAlarms.filter(
      (a) => a.active && Boolean(a.linkedTaskId) && activeTaskIds.has(a.linkedTaskId!)
    ).length;

    const hasLocalJob =
      typeof window !== 'undefined' &&
      Boolean(window.localStorage.getItem('paceflow_active_planning_job'));
    const planningJobsCount = Math.max(jobsRes.jobs.length, hasLocalJob ? 1 : 0);

    return {
      pendingScheduledTasksCount: pendingScheduledTasks.length,
      backlogTasksCount: backlogTasks.length,
      completedTasksCount: completedTasks.length,
      aiPlanLogsCount: aiPlanLogs.length,
      scheduleRevisionsCount: revisionsSnap.docs.length,
      pendingNotificationsCount,
      planningJobsCount,
      linkedActiveAlarmsCount,
      preservedTargetsCount: targets.length,
      preservedCategoriesCount: environmentCategories.length,
      preservedSubcategoriesCount: subcategories.length,
      preservedExecutionLogsCount: taskExecutionLogs.length,
      preservedDailyReviewsCount: dailyReviews.length,
      preservedJournalLogsCount: journalLogs.length,
      preservedClassRoutinesCount: classRoutines.length,
      preservedSleepSchedulesCount: sleepSchedules.length,
    };
  }, [
    user,
    tasks,
    situationLogs,
    placeAlarms,
    targets.length,
    environmentCategories.length,
    subcategories.length,
    taskExecutionLogs.length,
    dailyReviews.length,
    classRoutines.length,
    sleepSchedules.length,
  ]);

  const resetScheduleWorkspace = useCallback(
    async (options?: { includeCompletedTasks?: boolean }): Promise<ScheduleResetResult> => {
      if (!user || !profile) {
        throw new Error('Authentication required to reset schedule workspace.');
      }
      const uid = user.uid;
      const includeCompletedTasks = Boolean(options?.includeCompletedTasks);

      // 1. Clear any legacy local planning job reference (legacy planning reset endpoint is retired)
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.removeItem('paceflow_active_planning_job');
        } catch {
          // ignore localStorage restrictions
        }
      }

      // 2. Gather exact Firestore documents to delete/update
      const tasksToDelete = tasks.filter((t) =>
        includeCompletedTasks ? true : !t.isDone && t.status !== 'done'
      );
      const deletedTaskIdSet = new Set(tasksToDelete.map((t) => t.id));
      const aiPlanLogsToDelete = situationLogs.filter((l) => l.entryType !== 'journal');

      const [revisionsSnap, notificationsSnap] = await Promise.all([
        getDocs(
          query(collection(db, 'users', uid, 'scheduleRevisions'), where('ownerId', '==', uid))
        ),
        getDocs(
          query(collection(db, 'users', uid, 'notificationQueue'), where('ownerId', '==', uid))
        ),
      ]);

      const notificationsToDelete = notificationsSnap.docs.filter((d) => {
        const data = d.data();
        const st = String(data.status || '');
        const taskId = String(data.taskId || '');
        return (
          st === 'scheduled' ||
          st === 'sending' ||
          st === 'snoozed' ||
          st === 'failed' ||
          deletedTaskIdSet.has(taskId)
        );
      });

      const alarmsToDeactivate = placeAlarms.filter(
        (a) => a.active && Boolean(a.linkedTaskId) && deletedTaskIdSet.has(a.linkedTaskId!)
      );

      const ops: FirestoreBatchWriteOp[] = [];
      for (const taskItem of tasksToDelete) {
        ops.push({
          kind: 'delete',
          ref: doc(db, 'users', uid, 'tasks', taskItem.id),
          ruleLookups: 1,
        });
      }
      for (const logItem of aiPlanLogsToDelete) {
        ops.push({
          kind: 'delete',
          ref: doc(db, 'users', uid, 'situationLogs', logItem.id),
          ruleLookups: 1,
        });
      }
      for (const revDoc of revisionsSnap.docs) {
        ops.push({ kind: 'delete', ref: revDoc.ref, ruleLookups: 1 });
      }
      for (const notifDoc of notificationsToDelete) {
        ops.push({ kind: 'delete', ref: notifDoc.ref, ruleLookups: 1 });
      }
      for (const alarmItem of alarmsToDeactivate) {
        ops.push({
          kind: 'update',
          ref: doc(db, 'users', uid, 'placeAlarms', alarmItem.id),
          data: {
            active: false,
            updatedAt: serverTimestamp(),
          },
          ruleLookups: 1,
        });
      }

      // 3. Execute lookup-budget-safe Firestore batches (<= 16 rule lookups & <= 400 ops each)
      await commitLookupSafeBatches(ops);

      // 4. Reset AI distribution status metadata on aiSettings/default (preserving provider & model prefs)
      if (aiSettingsDocExistsRef.current) {
        const aiRef = doc(db, 'users', uid, 'aiSettings', 'default');
        await updateDoc(aiRef, {
          lastDistributionStatus: 'idle',
          lastDistributionAtIso: '',
          lastDistributionMessage: '',
          updatedAt: serverTimestamp(),
        });
      }

      // 5. Notify Notion outbox and live components
      for (const taskItem of tasksToDelete) {
        onWorkspaceChange?.({ entityType: 'task', entityId: taskItem.id, action: 'archive' });
      }
      for (const logItem of aiPlanLogsToDelete) {
        onWorkspaceChange?.({ entityType: 'situationLog', entityId: logItem.id, action: 'archive' });
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('paceflow:schedule-reset'));
      }

      return {
        deletedTasksCount: tasksToDelete.length,
        deletedAiPlanLogsCount: aiPlanLogsToDelete.length,
        deletedScheduleRevisionsCount: revisionsSnap.docs.length,
        deletedNotificationsCount: notificationsToDelete.length,
        deactivatedPlaceAlarmsCount: alarmsToDeactivate.length,
        clearedBackendJobsCount: 0,
        includeCompletedTasks,
        preservedTargetsCount: targets.length,
        resetAtIso: new Date().toISOString(),
      };
    },
    [user, profile, tasks, situationLogs, placeAlarms, targets.length, onWorkspaceChange]
  );

  const createTarget = useCallback(
    async (input: {
      monthKey: string;
      title: string;
      description?: string;
      category: TargetCategory;
      environmentCategoryId?: string;
      subcategoryId?: string;
      subcategory?: string;
      unitLabel: string;
      totalUnits: number;
      completedUnits: number;
      priority: TargetPriority;
      startDate?: string;
      dueDate?: string;
      energyRequirement?: EnergyRequirement;
      difficultyLevel?: MonthlyTarget['difficultyLevel'];
      requiresPractice?: boolean;
      practiceCompleted?: boolean;
      requiresRepeatedAttempts?: boolean;
      requiresRevision?: boolean;
      hasAssignment?: boolean;
      assignmentCompleted?: boolean;
      assignmentDeadline?: string;
      learningStrategy?: string;
      selectedDays?: number[];
      additionalContext?: string;
      schedulingPreferences?: SchedulingPreferences;
      carriedOverFromMonth?: string;
      carriedOverTargetId?: string;
      remainingUnitsAtRollover?: number;
      notes: string;
    }) => {
      if (!user) return;
      const id = createDocId('tgt');
      const ref = doc(db, 'users', user.uid, 'targets', id);
      const envId =
        input.environmentCategoryId && FIELD_LIMITS.ID_PATTERN.test(input.environmentCategoryId)
          ? input.environmentCategoryId.slice(0, 64)
          : undefined;
      const matchedSub = resolveSubcategoryForItem({
        subcategoryId: input.subcategoryId,
        subcategoryName: input.subcategory,
        categoryId: envId,
        subcategories,
      });
      const subcatId =
        matchedSub?.id ||
        (input.subcategoryId && FIELD_LIMITS.ID_PATTERN.test(input.subcategoryId)
          ? input.subcategoryId.slice(0, 64)
          : undefined);
      const subcat = (matchedSub?.name || input.subcategory)?.trim().slice(0, 80);
      const safeTotal = Math.min(100000, Math.max(1, Math.round(input.totalUnits)));
      const safeCompleted = Math.min(100000, Math.max(0, Math.round(input.completedUnits)));
      const hasPendingGates =
        (Boolean(input.requiresPractice) && !input.practiceCompleted) ||
        (Boolean(input.hasAssignment) && !input.assignmentCompleted);
      if (hasPendingGates && safeCompleted >= safeTotal) {
        throw new Error(
          'Complete required practice or assignment gates before setting completed units to 100%.'
        );
      }

      try {
        await setDoc(ref, {
          ownerId: user.uid,
          monthKey: input.monthKey.slice(0, 7),
          title: input.title.trim().slice(0, FIELD_LIMITS.TITLE_MAX),
          ...(input.description?.trim()
            ? { description: input.description.trim().slice(0, 600) }
            : {}),
          category: input.category,
          ...(envId ? { environmentCategoryId: envId } : {}),
          ...(subcatId ? { subcategoryId: subcatId } : {}),
          ...(subcat ? { subcategory: subcat } : {}),
          unitLabel: input.unitLabel.trim().slice(0, FIELD_LIMITS.UNIT_LABEL_MAX) || 'units',
          totalUnits: safeTotal,
          completedUnits: safeCompleted,
          priority: input.priority,
          ...(input.startDate && isValidDateStr(input.startDate)
            ? { startDate: input.startDate }
            : {}),
          ...(input.dueDate && isValidDateStr(input.dueDate) ? { dueDate: input.dueDate } : {}),
          ...(input.energyRequirement ? { energyRequirement: input.energyRequirement } : {}),
          ...(input.difficultyLevel ? { difficultyLevel: input.difficultyLevel } : {}),
          ...(input.requiresPractice !== undefined
            ? { requiresPractice: Boolean(input.requiresPractice) }
            : {}),
          ...(input.practiceCompleted !== undefined
            ? { practiceCompleted: Boolean(input.practiceCompleted) }
            : {}),
          ...(input.requiresRepeatedAttempts !== undefined
            ? { requiresRepeatedAttempts: Boolean(input.requiresRepeatedAttempts) }
            : {}),
          ...(input.requiresRevision !== undefined
            ? { requiresRevision: Boolean(input.requiresRevision) }
            : {}),
          ...(input.hasAssignment !== undefined
            ? { hasAssignment: Boolean(input.hasAssignment) }
            : {}),
          ...(input.assignmentCompleted !== undefined
            ? { assignmentCompleted: Boolean(input.assignmentCompleted) }
            : {}),
          ...(input.assignmentDeadline && isValidDateStr(input.assignmentDeadline)
            ? { assignmentDeadline: input.assignmentDeadline }
            : {}),
          ...(input.learningStrategy?.trim()
            ? { learningStrategy: input.learningStrategy.trim().slice(0, 400) }
            : {}),
          ...(Array.isArray(input.selectedDays) && input.selectedDays.length > 0
            ? { selectedDays: input.selectedDays.slice(0, 7) }
            : {}),
          ...(input.additionalContext?.trim()
            ? { additionalContext: input.additionalContext.trim().slice(0, 600) }
            : {}),
          ...(sanitizeSchedulingPreferencesForFirestore(input.schedulingPreferences)
            ? {
                schedulingPreferences: sanitizeSchedulingPreferencesForFirestore(
                  input.schedulingPreferences
                ),
              }
            : {}),
          ...(input.carriedOverFromMonth && /^\d{4}-\d{2}$/.test(input.carriedOverFromMonth)
            ? { carriedOverFromMonth: input.carriedOverFromMonth }
            : {}),
          ...(input.carriedOverTargetId && FIELD_LIMITS.ID_PATTERN.test(input.carriedOverTargetId)
            ? { carriedOverTargetId: input.carriedOverTargetId.slice(0, 128) }
            : {}),
          ...(typeof input.remainingUnitsAtRollover === 'number'
            ? {
                remainingUnitsAtRollover: Math.min(
                  100000,
                  Math.max(0, Math.round(input.remainingUnitsAtRollover))
                ),
              }
            : {}),
          paused: false,
          notes: input.notes.trim().slice(0, FIELD_LIMITS.NOTES_MAX),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        onWorkspaceChange?.({ entityType: 'goal', entityId: id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `users/${user.uid}/targets/${id}`);
      }
    },
    [user, onWorkspaceChange]
  );

  const updateTarget = useCallback(
    async (
      targetId: string,
      patch: Partial<
        Pick<
          MonthlyTarget,
          | 'title'
          | 'description'
          | 'category'
          | 'environmentCategoryId'
          | 'subcategoryId'
          | 'subcategory'
          | 'unitLabel'
          | 'totalUnits'
          | 'completedUnits'
          | 'priority'
          | 'startDate'
          | 'dueDate'
          | 'energyRequirement'
          | 'difficultyLevel'
          | 'requiresPractice'
          | 'practiceCompleted'
          | 'requiresRepeatedAttempts'
          | 'requiresRevision'
          | 'hasAssignment'
          | 'assignmentCompleted'
          | 'assignmentDeadline'
          | 'learningStrategy'
          | 'selectedDays'
          | 'additionalContext'
          | 'schedulingPreferences'
          | 'paused'
          | 'notes'
        >
      >
    ) => {
      if (!user) return;
      const ref = doc(db, 'users', user.uid, 'targets', targetId);
      const sanitized: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (patch.title !== undefined) sanitized.title = patch.title.trim().slice(0, FIELD_LIMITS.TITLE_MAX);
      if (patch.description !== undefined)
        sanitized.description = patch.description.trim().slice(0, 600);
      if (patch.category !== undefined) sanitized.category = patch.category;
      if ('environmentCategoryId' in patch) {
        const cleanEnv =
          typeof patch.environmentCategoryId === 'string'
            ? patch.environmentCategoryId.trim()
            : '';
        if (cleanEnv && FIELD_LIMITS.ID_PATTERN.test(cleanEnv)) {
          sanitized.environmentCategoryId = cleanEnv.slice(0, 64);
        } else {
          sanitized.environmentCategoryId = deleteField();
        }
      }
      if ('subcategoryId' in patch) {
        const cleanSub =
          typeof patch.subcategoryId === 'string' ? patch.subcategoryId.trim() : '';
        if (cleanSub && FIELD_LIMITS.ID_PATTERN.test(cleanSub)) {
          sanitized.subcategoryId = cleanSub.slice(0, 64);
        } else {
          sanitized.subcategoryId = deleteField();
        }
      }
      if (patch.subcategory !== undefined) {
        sanitized.subcategory = patch.subcategory.trim().slice(0, 80);
      }
      if (patch.unitLabel !== undefined)
        sanitized.unitLabel = patch.unitLabel.trim().slice(0, FIELD_LIMITS.UNIT_LABEL_MAX) || 'units';
      if (patch.totalUnits !== undefined)
        sanitized.totalUnits = Math.min(100000, Math.max(1, Math.round(patch.totalUnits)));
      if (patch.completedUnits !== undefined)
        sanitized.completedUnits = Math.min(100000, Math.max(0, Math.round(patch.completedUnits)));
      if (patch.priority !== undefined) sanitized.priority = patch.priority;
      if ('startDate' in patch) {
        if (patch.startDate && isValidDateStr(patch.startDate)) {
          sanitized.startDate = patch.startDate;
        } else {
          sanitized.startDate = deleteField();
        }
      }
      if ('dueDate' in patch) {
        if (patch.dueDate && isValidDateStr(patch.dueDate)) {
          sanitized.dueDate = patch.dueDate;
        } else {
          sanitized.dueDate = deleteField();
        }
      }
      if ('energyRequirement' in patch) {
        if (
          patch.energyRequirement &&
          ['deep_focus', 'moderate_focus', 'light', 'low_energy'].includes(patch.energyRequirement)
        ) {
          sanitized.energyRequirement = patch.energyRequirement;
        } else {
          sanitized.energyRequirement = deleteField();
        }
      }
      if ('difficultyLevel' in patch) {
        if (
          patch.difficultyLevel &&
          ['easy', 'moderate', 'challenging', 'intensive'].includes(patch.difficultyLevel)
        ) {
          sanitized.difficultyLevel = patch.difficultyLevel;
        } else {
          sanitized.difficultyLevel = deleteField();
        }
      }
      if (patch.requiresPractice !== undefined)
        sanitized.requiresPractice = Boolean(patch.requiresPractice);
      if (patch.practiceCompleted !== undefined)
        sanitized.practiceCompleted = Boolean(patch.practiceCompleted);
      if (patch.requiresRepeatedAttempts !== undefined)
        sanitized.requiresRepeatedAttempts = Boolean(patch.requiresRepeatedAttempts);
      if (patch.requiresRevision !== undefined)
        sanitized.requiresRevision = Boolean(patch.requiresRevision);
      if (patch.hasAssignment !== undefined) sanitized.hasAssignment = Boolean(patch.hasAssignment);
      if (patch.assignmentCompleted !== undefined)
        sanitized.assignmentCompleted = Boolean(patch.assignmentCompleted);
      if ('assignmentDeadline' in patch) {
        if (patch.assignmentDeadline && isValidDateStr(patch.assignmentDeadline)) {
          sanitized.assignmentDeadline = patch.assignmentDeadline;
        } else {
          sanitized.assignmentDeadline = deleteField();
        }
      }
      if (patch.learningStrategy !== undefined) {
        sanitized.learningStrategy = patch.learningStrategy.trim().slice(0, 400);
      }
      if ('selectedDays' in patch) {
        sanitized.selectedDays =
          Array.isArray(patch.selectedDays) && patch.selectedDays.length > 0
            ? patch.selectedDays.slice(0, 7)
            : deleteField();
      }
      if (patch.additionalContext !== undefined) {
        sanitized.additionalContext = patch.additionalContext.trim().slice(0, 600);
      }
      if ('schedulingPreferences' in patch) {
        const cleanSp = sanitizeSchedulingPreferencesForFirestore(patch.schedulingPreferences);
        sanitized.schedulingPreferences = cleanSp ?? deleteField();
      }
      if (patch.paused !== undefined) sanitized.paused = Boolean(patch.paused);
      if (patch.notes !== undefined) sanitized.notes = patch.notes.trim().slice(0, FIELD_LIMITS.NOTES_MAX);

      try {
        await updateDoc(ref, sanitized);
        onWorkspaceChange?.({ entityType: 'goal', entityId: targetId, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/targets/${targetId}`);
      }
    },
    [user, onWorkspaceChange]
  );

  const adjustTargetProgress = useCallback(
    async (target: MonthlyTarget, delta: number) => {
      if (!user) return;
      const next = Math.min(target.totalUnits, Math.max(0, target.completedUnits + delta));
      if (delta > 0) {
        const gateCheck = validateTargetCompletionGate({
          target,
          nextCompletedUnits: next,
        });
        if (!gateCheck.allowed) {
          throw new Error(
            gateCheck.reason ||
              'Finish required practice/assignment gates before marking all units complete.'
          );
        }
      }
      const ref = doc(db, 'users', user.uid, 'targets', target.id);
      try {
        await updateDoc(ref, {
          completedUnits: next,
          updatedAt: serverTimestamp(),
        });
        onWorkspaceChange?.({ entityType: 'goal', entityId: target.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/targets/${target.id}`);
      }
    },
    [user, onWorkspaceChange]
  );

  const carryOverTargetToNextMonth = useCallback(
    async (target: MonthlyTarget, nextMonthKey: string): Promise<string | null> => {
      if (!user) return null;
      const plan = buildCarryOverTargetFields({
        target,
        nextMonthKey,
        existingTargets: targets,
        ownerId: user.uid,
      });
      if (plan.kind === 'existing') {
        return plan.existingId;
      }

      const id = createDocId('tgt');
      const ref = doc(db, 'users', user.uid, 'targets', id);
      try {
        await setDoc(ref, {
          ...plan.payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        onWorkspaceChange?.({ entityType: 'goal', entityId: id, action: 'upsert' });
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `users/${user.uid}/targets/${id}`);
        return null;
      }
    },
    [user, targets, onWorkspaceChange]
  );

  const deleteTarget = useCallback(
    async (targetId: string) => {
      if (!user) return;
      const ref = doc(db, 'users', user.uid, 'targets', targetId);
      try {
        await deleteDoc(ref);
        onWorkspaceChange?.({ entityType: 'goal', entityId: targetId, action: 'archive' });
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `users/${user.uid}/targets/${targetId}`);
      }
    },
    [user, onWorkspaceChange]
  );

  const seedStarterTargets = useCallback(
    async (monthKey: string) => {
      if (!user) return;
      const starters = getStarterMonthlyTargets();
      const starterOps: FirestoreBatchWriteOp[] = starters.map((s) => {
        const id = createDocId('tgt');
        return {
          kind: 'set',
          ref: doc(db, 'users', user.uid, 'targets', id),
          ruleLookups: 1,
          data: {
            ownerId: user.uid,
            monthKey,
            title: s.title,
            category: s.category,
            unitLabel: s.unitLabel,
            totalUnits: s.totalUnits,
            completedUnits: s.completedUnits,
            priority: s.priority,
            paused: false,
            notes: s.notes,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        };
      });
      try {
        await commitLookupSafeBatches(starterOps);
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/targets`);
      }
    },
    [user]
  );

  const createTask = useCallback(
    async (input: {
      targetId: string;
      monthKey: string;
      dayDate: string;
      title: string;
      category: TargetCategory;
      environmentCategoryId?: string;
      subcategoryId?: string;
      subcategory?: string;
      plannedUnits: number;
      unitLabel: string;
      estimatedMinutes: number;
      timeBlock: TimeBlock;
      scheduledTime?: string;
      alarmEnabled?: boolean;
      aiRationale?: string;
      priority?: TargetPriority;
      dueDate?: string;
      energyRequirement?: EnergyRequirement;
      locked?: boolean;
    }) => {
      if (!user) return;
      const id = createDocId('tsk');
      const ref = doc(db, 'users', user.uid, 'tasks', id);
      const resolvedTime = input.scheduledTime && isValidHHMM(input.scheduledTime)
        ? input.scheduledTime
        : getTaskScheduledTime({ timeBlock: input.timeBlock, scheduledTime: input.scheduledTime });
      const envId =
        input.environmentCategoryId && FIELD_LIMITS.ID_PATTERN.test(input.environmentCategoryId)
          ? input.environmentCategoryId.slice(0, 64)
          : undefined;
      const matchedSub = resolveSubcategoryForItem({
        subcategoryId: input.subcategoryId,
        subcategoryName: input.subcategory,
        categoryId: envId,
        subcategories,
      });
      const subcatId =
        matchedSub?.id ||
        (input.subcategoryId && FIELD_LIMITS.ID_PATTERN.test(input.subcategoryId)
          ? input.subcategoryId.slice(0, 64)
          : undefined);
      const subcat = (matchedSub?.name || input.subcategory)?.trim().slice(0, 80);
      const validTargetIds = new Set(targets.map((t) => t.id));
      const safeTargetId = sanitizeTaskTargetIdForFirestore(input.targetId, validTargetIds);
      const safeTitle =
        input.title.trim().slice(0, FIELD_LIMITS.TASK_TITLE_MAX) || 'Focus Task';
      try {
        await setDoc(ref, {
          ownerId: user.uid,
          targetId: safeTargetId,
          monthKey: input.monthKey.slice(0, 7),
          dayDate: input.dayDate.slice(0, 10),
          title: safeTitle,
          category: input.category,
          ...(envId ? { environmentCategoryId: envId } : {}),
          ...(subcatId ? { subcategoryId: subcatId } : {}),
          ...(subcat ? { subcategory: subcat } : {}),
          plannedUnits: Math.min(10000, Math.max(0, Math.round(input.plannedUnits))),
          completedUnits: 0,
          unitLabel: input.unitLabel.trim().slice(0, FIELD_LIMITS.UNIT_LABEL_MAX) || 'step',
          estimatedMinutes: Math.min(720, Math.max(5, Math.round(input.estimatedMinutes))),
          timeBlock: input.timeBlock,
          scheduledTime: resolvedTime,
          alarmEnabled: input.alarmEnabled !== false,
          isDone: false,
          status: 'pending',
          scheduleRevision: 1,
          ...(input.locked !== undefined ? { locked: Boolean(input.locked) } : {}),
          ...(input.priority ? { priority: input.priority } : {}),
          ...(input.dueDate && isValidDateStr(input.dueDate) ? { dueDate: input.dueDate } : {}),
          ...(input.energyRequirement ? { energyRequirement: input.energyRequirement } : {}),
          aiRationale: (input.aiRationale || '').slice(0, FIELD_LIMITS.AI_RATIONALE_MAX),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `users/${user.uid}/tasks/${id}`);
      }
    },
    [user, targets, subcategories, onWorkspaceChange]
  );

  const updateTaskAlarm = useCallback(
    async (taskId: string, scheduledTime: string, alarmEnabled: boolean) => {
      if (!user) return;
      const safeTime = isValidHHMM(scheduledTime) ? scheduledTime : '09:00';
      const ref = doc(db, 'users', user.uid, 'tasks', taskId);
      try {
        await updateDoc(ref, {
          scheduledTime: safeTime,
          alarmEnabled,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${taskId}`);
      }
    },
    [user]
  );

  const recordTaskExecutionLog = useCallback(
    async (params: {
      task: DailyTask;
      outcome: TaskExecutionOutcome;
      eventId: string;
      actualDurationMinutes?: number;
      pausedDurationMinutes?: number;
      completedUnitsOverride?: number;
      startedAtIso?: string;
      completedAtIso?: string;
      note?: string;
    }) => {
      if (!user) return;
      const safeLogId = params.eventId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
      if (!safeLogId || loggedEventIdsRef.current.has(safeLogId)) return;
      loggedEventIdsRef.current.add(safeLogId);

      const parentTarget = targets.find((t) => t.id === params.task.targetId);
      const matchedSub = resolveSubcategoryForItem({
        subcategoryId: params.task.subcategoryId ?? parentTarget?.subcategoryId,
        subcategoryName: params.task.subcategory ?? parentTarget?.subcategory,
        categoryId: params.task.environmentCategoryId ?? parentTarget?.environmentCategoryId,
        subcategories,
      });
      const todayEnergySnapshot = situationLogs.find(
        (l) => l.dayDate === params.task.dayDate
      )?.energyLevel;
      const safeDate = isValidDateStr(params.task.dayDate)
        ? params.task.dayDate.slice(0, 10)
        : getTodayDateInTimeZone(DEFAULT_USER_TIMEZONE);
      const nowIso = new Date().toISOString();

      const prefWin =
        params.task.schedulingPreferences?.preferredTimeWindows?.[0] ||
        matchedSub?.schedulingPreferences?.preferredTimeWindows?.[0] ||
        params.task.preferredTimeOfDay ||
        params.task.timeBlock;

      let actualWindow: string = params.task.timeBlock || 'anytime';
      const refIso = params.completedAtIso || params.startedAtIso || nowIso;
      try {
        const hourStr = new Intl.DateTimeFormat('en-GB', {
          timeZone: DEFAULT_USER_TIMEZONE,
          hour: '2-digit',
          hour12: false,
        }).format(new Date(refIso));
        const hr = Number(hourStr);
        if (Number.isFinite(hr)) {
          actualWindow =
            hr < 8
              ? 'early_morning'
              : hr < 12
              ? 'morning'
              : hr < 17
              ? 'afternoon'
              : hr < 21
              ? 'evening'
              : 'night';
        }
      } catch {
        // Fallback to task timeBlock
      }

      try {
        await setDoc(doc(db, 'users', user.uid, 'taskExecutionLogs', safeLogId), {
          ownerId: user.uid,
          taskId: params.task.id.slice(0, 128),
          taskTitle: (params.task.title || 'Task').trim().slice(0, FIELD_LIMITS.TASK_TITLE_MAX),
          targetId: (params.task.targetId || 'general').slice(0, 128),
          ...(parentTarget?.title
            ? { targetTitle: parentTarget.title.trim().slice(0, 160) }
            : {}),
          category: params.task.category || 'personal',
          ...(params.task.environmentCategoryId
            ? { environmentCategoryId: params.task.environmentCategoryId.slice(0, 64) }
            : {}),
          ...(matchedSub?.id || params.task.subcategoryId
            ? { subcategoryId: (matchedSub?.id || params.task.subcategoryId)!.slice(0, 64) }
            : {}),
          ...(matchedSub?.name || params.task.subcategory
            ? {
                subcategoryName: (matchedSub?.name || params.task.subcategory)!
                  .trim()
                  .slice(0, 80),
              }
            : {}),
          ...(matchedSub?.recurrenceType
            ? { recurrenceType: matchedSub.recurrenceType }
            : params.task.recurrence?.frequency && params.task.recurrence.frequency !== 'none'
            ? { recurrenceType: params.task.recurrence.frequency }
            : {}),
          ...(prefWin ? { preferredTimeWindow: String(prefWin).slice(0, 80) } : {}),
          ...(actualWindow ? { actualExecutionWindow: actualWindow.slice(0, 80) } : {}),
          dayDate: safeDate,
          plannedDurationMinutes: Math.min(
            1440,
            Math.max(0, Math.round(params.task.estimatedMinutes || 0))
          ),
          actualDurationMinutes: Math.min(
            2880,
            Math.max(0, Math.round(params.actualDurationMinutes ?? 0))
          ),
          ...(typeof params.pausedDurationMinutes === 'number' && params.pausedDurationMinutes > 0
            ? {
                pausedDurationMinutes: Math.min(
                  2880,
                  Math.max(0, Math.round(params.pausedDurationMinutes))
                ),
              }
            : {}),
          plannedUnits: Math.min(100000, Math.max(0, Math.round(params.task.plannedUnits || 0))),
          completedUnits: Math.min(
            100000,
            Math.max(0, Math.round(params.completedUnitsOverride ?? params.task.completedUnits ?? 0))
          ),
          unitLabel: (params.task.unitLabel || 'step').trim().slice(0, 40) || 'step',
          outcome: params.outcome,
          ...(params.startedAtIso ? { startedAtIso: params.startedAtIso.slice(0, 64) } : {}),
          ...(params.completedAtIso ? { completedAtIso: params.completedAtIso.slice(0, 64) } : {}),
          ...(todayEnergySnapshot ? { energyLevelSnapshot: todayEnergySnapshot } : {}),
          scheduleRevision: Math.min(
            100000,
            Math.max(1, Math.round(params.task.scheduleRevision || 1))
          ),
          eventId: params.eventId.slice(0, 160),
          ...(params.note?.trim() ? { note: params.note.trim().slice(0, 400) } : {}),
          createdAtIso: nowIso,
          createdAt: serverTimestamp(),
        });
      } catch (err) {
        loggedEventIdsRef.current.delete(safeLogId);
        handleFirestoreError(
          err,
          OperationType.CREATE,
          `users/${user.uid}/taskExecutionLogs/${safeLogId}`
        );
      }
    },
    [user, targets, situationLogs, subcategories]
  );

  const startTaskSession = useCallback(
    async (task: DailyTask) => {
      if (!user || task.isDone || task.status === 'done' || task.status === 'cancelled') return;
      const existingActive = taskSessions.find(
        (s) => s.taskId === task.id && s.status === 'active'
      );
      if (existingActive) return;

      const startedAtIso = new Date().toISOString();
      const sessionId = createDocId('ses');
      pausedSessionStateRef.current.set(task.id, { accumulatedPausedMs: 0 });
      const batch = writeBatch(db);
      batch.update(doc(db, 'users', user.uid, 'tasks', task.id), {
        status: 'in_progress',
        actualStartTime: startedAtIso,
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'users', user.uid, 'taskSessions', sessionId), {
        ownerId: user.uid,
        taskId: task.id,
        taskTitle: task.title.slice(0, FIELD_LIMITS.TASK_TITLE_MAX),
        status: 'active',
        startedAtIso,
        plannedMinutes: Math.min(720, Math.max(1, Math.round(task.estimatedMinutes || 30))),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      try {
        await batch.commit();
        void recordTaskExecutionLog({
          task,
          outcome: 'started',
          eventId: `log_start_${sessionId}`,
          startedAtIso,
          note: 'Focus session started.',
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, taskSessions, onWorkspaceChange, recordTaskExecutionLog]
  );

  const pauseTaskSession = useCallback(
    async (task: DailyTask, note?: string) => {
      if (!user || task.isDone) return;
      const nowMs = Date.now();
      const pauseState = pausedSessionStateRef.current.get(task.id) ?? { accumulatedPausedMs: 0 };
      if (!pauseState.pausedAtMs) {
        pauseState.pausedAtMs = nowMs;
        pausedSessionStateRef.current.set(task.id, pauseState);
      }
      const activeSes = taskSessions.find((s) => s.taskId === task.id && s.status === 'active');
      const elapsedSoFarMin = activeSes
        ? Math.max(
            0,
            Math.round(
              (nowMs - new Date(activeSes.startedAtIso).getTime() - pauseState.accumulatedPausedMs) /
                60000
            )
          )
        : 0;
      try {
        await updateDoc(doc(db, 'users', user.uid, 'tasks', task.id), {
          status: 'pending',
          updatedAt: serverTimestamp(),
        });
        void recordTaskExecutionLog({
          task,
          outcome: 'paused',
          eventId: `log_pause_${task.id}_${Math.floor(nowMs / 1000)}`,
          actualDurationMinutes: elapsedSoFarMin,
          pausedDurationMinutes: Math.round(pauseState.accumulatedPausedMs / 60000),
          startedAtIso: activeSes?.startedAtIso || task.actualStartTime,
          note: note || 'Session paused.',
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, taskSessions, onWorkspaceChange, recordTaskExecutionLog]
  );

  const resumeTaskSession = useCallback(
    async (task: DailyTask) => {
      if (!user || task.isDone) return;
      const nowMs = Date.now();
      const pauseState = pausedSessionStateRef.current.get(task.id) ?? { accumulatedPausedMs: 0 };
      if (pauseState.pausedAtMs) {
        pauseState.accumulatedPausedMs += Math.max(0, nowMs - pauseState.pausedAtMs);
        delete pauseState.pausedAtMs;
        pausedSessionStateRef.current.set(task.id, pauseState);
      }
      const activeSes = taskSessions.find((s) => s.taskId === task.id && s.status === 'active');
      try {
        await updateDoc(doc(db, 'users', user.uid, 'tasks', task.id), {
          status: 'in_progress',
          updatedAt: serverTimestamp(),
        });
        void recordTaskExecutionLog({
          task,
          outcome: 'resumed',
          eventId: `log_resume_${task.id}_${Math.floor(nowMs / 1000)}`,
          pausedDurationMinutes: Math.round(pauseState.accumulatedPausedMs / 60000),
          startedAtIso: activeSes?.startedAtIso || task.actualStartTime,
          note: 'Session resumed.',
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, taskSessions, onWorkspaceChange, recordTaskExecutionLog]
  );

  const toggleTaskDone = useCallback(
    async (task: DailyTask) => {
      if (!user) return;
      const nextDone = !task.isDone;
      const nextUnits = nextDone ? task.plannedUnits : 0;
      const unitDelta = nextUnits - task.completedUnits;
      const taskRef = doc(db, 'users', user.uid, 'tasks', task.id);

      try {
        await updateDoc(taskRef, {
          isDone: nextDone,
          completedUnits: nextUnits,
          status: nextDone ? 'done' : 'pending',
          updatedAt: serverTimestamp(),
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });

        let actualDurationMinutes = nextDone ? task.estimatedMinutes || 30 : 0;
        let pausedDurationMinutes = 0;
        let startedAtIso = task.actualStartTime;
        const completedAtIso = nextDone ? new Date().toISOString() : undefined;

        if (nextDone) {
          const pauseState = pausedSessionStateRef.current.get(task.id);
          let pausedMs = pauseState?.accumulatedPausedMs ?? 0;
          if (pauseState?.pausedAtMs) {
            pausedMs += Math.max(0, Date.now() - pauseState.pausedAtMs);
          }
          pausedDurationMinutes = Math.round(pausedMs / 60000);
          pausedSessionStateRef.current.delete(task.id);

          const activeSes = taskSessions.find(
            (s) => s.taskId === task.id && s.status === 'active'
          );
          if (activeSes) {
            startedAtIso = activeSes.startedAtIso;
            const rawElapsedMin = Math.round(
              (Date.now() - new Date(activeSes.startedAtIso).getTime() - pausedMs) / 60000
            );
            const elapsedMin = Math.max(
              1,
              Math.min(1440, Number.isFinite(rawElapsedMin) ? rawElapsedMin : task.estimatedMinutes)
            );
            actualDurationMinutes = elapsedMin;
            await updateDoc(doc(db, 'users', user.uid, 'taskSessions', activeSes.id), {
              status: 'completed',
              endedAtIso: completedAtIso,
              actualMinutes: elapsedMin,
              updatedAt: serverTimestamp(),
            });
          } else if (task.actualStartTime) {
            const rawMin = Math.round(
              (Date.now() - new Date(task.actualStartTime).getTime() - pausedMs) / 60000
            );
            if (Number.isFinite(rawMin) && rawMin >= 1 && rawMin <= 1440) {
              actualDurationMinutes = rawMin;
            }
          }
        }

        void recordTaskExecutionLog({
          task,
          outcome: nextDone ? 'completed' : 'uncompleted',
          eventId: `log_${nextDone ? 'done' : 'undo'}_${task.id}_r${task.scheduleRevision || 1}_${Math.floor(
            Date.now() / 1000
          )}`,
          actualDurationMinutes,
          pausedDurationMinutes,
          completedUnitsOverride: nextUnits,
          startedAtIso,
          completedAtIso,
          note: nextDone ? 'Marked completed.' : 'Reopened from completed state.',
        });

        if (task.targetId !== 'general' && unitDelta !== 0) {
          const parentTarget = targets.find((t) => t.id === task.targetId);
          if (parentTarget) {
            const targetRef = doc(db, 'users', user.uid, 'targets', parentTarget.id);
            const updatedTargetUnits = Math.min(
              parentTarget.totalUnits,
              Math.max(0, parentTarget.completedUnits + unitDelta)
            );
            await updateDoc(targetRef, {
              completedUnits: updatedTargetUnits,
              updatedAt: serverTimestamp(),
            });
            onWorkspaceChange?.({ entityType: 'goal', entityId: parentTarget.id, action: 'upsert' });
          }
        }
        if (nextDone) {
          const linkedAlarms = placeAlarms.filter((a) => a.linkedTaskId === task.id);
          if (linkedAlarms.length > 0) {
            const syncOps: FirestoreBatchWriteOp[] = [];
            for (const alarm of linkedAlarms) {
              if (alarm.taskCompletionBehavior === 'delete_alarm') {
                syncOps.push({
                  kind: 'delete',
                  ref: doc(db, 'users', user.uid, 'placeAlarms', alarm.id),
                  ruleLookups: 1,
                });
                for (const ev of placeAlarmEvents.filter((e) => e.alarmId === alarm.id)) {
                  syncOps.push({
                    kind: 'delete',
                    ref: doc(db, 'users', user.uid, 'placeAlarmEvents', ev.id),
                    ruleLookups: 1,
                  });
                }
              } else if (alarm.taskCompletionBehavior === 'disable_alarm' && alarm.active) {
                syncOps.push({
                  kind: 'update',
                  ref: doc(db, 'users', user.uid, 'placeAlarms', alarm.id),
                  ruleLookups: 1,
                  data: {
                    active: false,
                    updatedAt: serverTimestamp(),
                  },
                });
              }
            }
            if (syncOps.length > 0) {
              await commitLookupSafeBatches(syncOps);
            }
          }
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, targets, taskSessions, placeAlarms, placeAlarmEvents, onWorkspaceChange, recordTaskExecutionLog]
  );

  const markTaskMissed = useCallback(
    async (task: DailyTask, note?: string) => {
      if (!user) return;
      await recordTaskExecutionLog({
        task,
        outcome: 'missed',
        eventId: `log_missed_${task.id}_${task.dayDate}_r${task.scheduleRevision || 1}`,
        actualDurationMinutes: 0,
        note: note || `Missed planned block on ${task.dayDate}.`,
      });
    },
    [user, recordTaskExecutionLog]
  );

  const rescheduleTask = useCallback(
    async (task: DailyTask, newDayDate: string, newTimeBlock?: TimeBlock) => {
      if (!user) return;
      const ref = doc(db, 'users', user.uid, 'tasks', task.id);
      const safeDate = newDayDate.slice(0, 10);
      try {
        await updateDoc(ref, {
          dayDate: safeDate,
          monthKey: newDayDate.slice(0, 7),
          timeBlock: newTimeBlock || task.timeBlock,
          updatedAt: serverTimestamp(),
        });
        void recordTaskExecutionLog({
          task,
          outcome: 'rescheduled',
          eventId: `log_resched_${task.id}_${safeDate}_${Math.floor(Date.now() / 1000)}`,
          note: `Moved from ${task.dayDate} to ${safeDate}.`,
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, onWorkspaceChange, recordTaskExecutionLog]
  );

  const rescheduleTaskWithSlot = useCallback(
    async (params: {
      task: DailyTask;
      newDayDate: string;
      newScheduledTime: string;
      newEstimatedMinutes?: number;
    }) => {
      if (!user) return;
      const { task, newDayDate, newScheduledTime } = params;
      const safeDate = newDayDate.slice(0, 10);
      const safeTime = isValidHHMM(newScheduledTime) ? newScheduledTime : getTaskScheduledTime(task);
      const duration = Math.min(
        720,
        Math.max(5, Math.round(params.newEstimatedMinutes ?? task.estimatedMinutes ?? 30))
      );
      const nextRev = Math.min(100000, Math.max(1, (task.scheduleRevision || 1) + 1));
      const ref = doc(db, 'users', user.uid, 'tasks', task.id);
      try {
        await updateDoc(ref, {
          dayDate: safeDate,
          monthKey: safeDate.slice(0, 7),
          scheduledTime: safeTime,
          timeBlock: inferTimeBlockFromHHMM(safeTime),
          estimatedMinutes: duration,
          scheduleRevision: nextRev,
          updatedAt: serverTimestamp(),
        });
        void recordTaskExecutionLog({
          task,
          outcome: 'rescheduled',
          eventId: `log_reslot_${task.id}_${safeDate}_r${nextRev}`,
          note: `Rescheduled from ${task.dayDate} to ${safeDate} at ${safeTime}.`,
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, onWorkspaceChange, recordTaskExecutionLog]
  );

  const reorderTasks = useCallback(
    async (orderedTasks: DailyTask[]) => {
      if (!user || orderedTasks.length === 0) return;
      const ops: FirestoreBatchWriteOp[] = orderedTasks.map((task, idx) => ({
        kind: 'update',
        ref: doc(db, 'users', user.uid, 'tasks', task.id),
        ruleLookups: 1,
        data: {
          priorityOrder: Math.min(10000, Math.max(0, idx)),
          updatedAt: serverTimestamp(),
        },
      }));
      try {
        await commitLookupSafeBatches(ops);
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks`);
      }
    },
    [user]
  );

  const deleteTask = useCallback(
    async (taskId: string) => {
      if (!user) return;
      const ref = doc(db, 'users', user.uid, 'tasks', taskId);
      try {
        const ops: FirestoreBatchWriteOp[] = [{ kind: 'delete', ref, ruleLookups: 1 }];
        // Stop active Place Alarms linked to a deleted task so stale triggers never fire
        for (const alarm of placeAlarms.filter((a) => a.linkedTaskId === taskId && a.active)) {
          ops.push({
            kind: 'update',
            ref: doc(db, 'users', user.uid, 'placeAlarms', alarm.id),
            ruleLookups: 1,
            data: {
              active: false,
              updatedAt: serverTimestamp(),
            },
          });
        }
        await commitLookupSafeBatches(ops);
        onWorkspaceChange?.({ entityType: 'task', entityId: taskId, action: 'archive' });
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `users/${user.uid}/tasks/${taskId}`);
      }
    },
    [user, placeAlarms, onWorkspaceChange]
  );

  const saveDistributedPlan = useCallback(
    async (params: {
      dayDate: string;
      monthKey: string;
      energyLevel: EnergyLevel;
      availableMinutes: number;
      situationNote: string;
      strategySummary: string;
      weeklyPacingNote: string;
      draftTasks: AIDistributedTaskDraft[];
      replacePendingForDays: string[];
      replaceTaskIds?: string[];
      distributionMode?: DistributionMode;
      generationMethod?: GenerationMethod;
      modelId?: string;
      revisionTag?: string;
    }) => {
      if (!user) return;
      const validTargetIds = new Set(targets.map((t) => t.id));
      const deletedTaskIds: string[] = [];
      const deletedIdSet = new Set<string>();
      const ops: FirestoreBatchWriteOp[] = [];

      const daySet = new Set(params.replacePendingForDays);
      const explicitReplaceIds = new Set(params.replaceTaskIds ?? []);
      const pendingToReplace = tasks.filter(
        (t) => !t.isDone && !t.locked && (daySet.has(t.dayDate) || explicitReplaceIds.has(t.id))
      );
      for (const oldTask of pendingToReplace) {
        if (!deletedIdSet.has(oldTask.id)) {
          deletedIdSet.add(oldTask.id);
          deletedTaskIds.push(oldTask.id);
          ops.push({
            kind: 'delete',
            ref: doc(db, 'users', user.uid, 'tasks', oldTask.id),
            ruleLookups: 1,
          });
        }
      }

      const createdTaskIds = params.draftTasks.map(() => createDocId('tsk'));
      for (let i = 0; i < params.draftTasks.length; i++) {
        const draft = params.draftTasks[i];
        const id = createdTaskIds[i];
        const ref = doc(db, 'users', user.uid, 'tasks', id);
        const envId =
          draft.environmentCategoryId && FIELD_LIMITS.ID_PATTERN.test(draft.environmentCategoryId)
            ? draft.environmentCategoryId.slice(0, 64)
            : undefined;
        const matchedSub = resolveSubcategoryForItem({
          subcategoryId: draft.subcategoryId,
          subcategoryName: draft.subcategory,
          categoryId: envId,
          subcategories,
        });
        const subcatId =
          matchedSub?.id ||
          (draft.subcategoryId && FIELD_LIMITS.ID_PATTERN.test(draft.subcategoryId)
            ? draft.subcategoryId.slice(0, 64)
            : undefined);
        const subcat = (matchedSub?.name || draft.subcategory)?.trim().slice(0, 80);

        const resolvedDependsOnTaskIds =
          typeof draft.dependencyIndex === 'number' &&
          Number.isInteger(draft.dependencyIndex) &&
          draft.dependencyIndex >= 0 &&
          draft.dependencyIndex < createdTaskIds.length &&
          draft.dependencyIndex !== i
            ? [createdTaskIds[draft.dependencyIndex]]
            : undefined;

        const payload = buildDistributedTaskPayloadForFirestore({
          ownerId: user.uid,
          draft,
          fallbackMonthKey: params.monthKey,
          fallbackDayDate: params.dayDate,
          existingTargetIds: validTargetIds,
          resolvedEnvId: envId,
          resolvedSubcatId: subcatId,
          resolvedSubcatName: subcat,
          resolvedDependsOnTaskIds,
          scheduleRevision: 1,
          alarmEnabled: true,
        });

        ops.push({
          kind: 'set',
          ref,
          ruleLookups: payload.targetId === 'general' ? 1 : 2,
          data: {
            ...payload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });
      }

      const distMode: DistributionMode =
        params.distributionMode === 'ai' ? 'ai' : 'manual';
      const genMethod: GenerationMethod =
        params.generationMethod === 'ai' || distMode === 'ai' ? 'ai' : 'deterministic';
      const cleanModelId = params.modelId?.trim().slice(0, 80);

      const logId = createDocId('log');
      const logRef = doc(db, 'users', user.uid, 'situationLogs', logId);
      const logPayload = buildSituationLogPayloadForFirestore({
        ownerId: user.uid,
        dayDate: params.dayDate,
        energyLevel: params.energyLevel,
        availableMinutes: params.availableMinutes,
        situationNote: params.situationNote,
        strategySummary: params.strategySummary,
        weeklyPacingNote: params.weeklyPacingNote,
        distributionMode: distMode,
        generationMethod: genMethod,
        modelId: cleanModelId,
      });
      ops.push({
        kind: 'set',
        ref: logRef,
        ruleLookups: 1,
        data: {
          ...logPayload,
          createdAt: serverTimestamp(),
        },
      });

      const revId = createDocId('rev');
      const revRef = doc(db, 'users', user.uid, 'scheduleRevisions', revId);
      const revSummary = `Applied ${
        distMode === 'manual' ? 'Manual / Smart' : 'AI'
      } schedule (${createdTaskIds.length} scheduled, ${deletedTaskIds.length} replaced pending).`;
      const revPayload = buildScheduleRevisionPayloadForFirestore({
        ownerId: user.uid,
        triggerReason: params.revisionTag
          ? `Work distribution applied (${distMode}): ${params.revisionTag}`
          : `Work distribution applied (${distMode})`,
        affectedTaskCount: createdTaskIds.length,
        approved: true,
        summaryNote: revSummary,
        distributionMode: distMode,
        generationMethod: genMethod,
        modelId: cleanModelId,
        revisionTag: params.revisionTag,
      });
      ops.push({
        kind: 'set',
        ref: revRef,
        ruleLookups: 1,
        data: {
          ...revPayload,
          createdAt: serverTimestamp(),
        },
      });

      try {
        await commitLookupSafeBatches(ops);
        for (const deletedId of deletedTaskIds) {
          onWorkspaceChange?.({ entityType: 'task', entityId: deletedId, action: 'archive' });
        }
        for (const tid of createdTaskIds) {
          onWorkspaceChange?.({ entityType: 'task', entityId: tid, action: 'upsert' });
        }
        onWorkspaceChange?.({ entityType: 'situationLog', entityId: logId, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/tasks`);
      }
    },
    [user, targets, tasks, subcategories, onWorkspaceChange]
  );

  const applyApprovedRevision = useCallback(
    async (proposal: ScheduleRevisionProposal) => {
      if (!user) return;
      const validTargetIds = new Set(targets.map((t) => t.id));
      const replaceIds = new Set(proposal.replacedTaskIds ?? []);
      const existingById = new Map(tasks.map((t) => [t.id, t]));
      const deletedTaskIds: string[] = [];
      const ops: FirestoreBatchWriteOp[] = [];

      for (const oldTask of tasks) {
        if (!oldTask.isDone && !oldTask.locked && replaceIds.has(oldTask.id)) {
          deletedTaskIds.push(oldTask.id);
          ops.push({
            kind: 'delete',
            ref: doc(db, 'users', user.uid, 'tasks', oldTask.id),
            ruleLookups: 1,
          });
        }
      }

      const createdTaskIds = proposal.proposedTasks.map(() => createDocId('tsk'));
      for (let i = 0; i < proposal.proposedTasks.length; i++) {
        const draft = proposal.proposedTasks[i];
        const id = createdTaskIds[i];
        const prev = draft.sourceTaskId ? existingById.get(draft.sourceTaskId) : undefined;
        const nextRevision = Math.min(
          100000,
          Math.max(2, (prev?.scheduleRevision || 1) + 1)
        );
        const revEnvId =
          draft.environmentCategoryId && FIELD_LIMITS.ID_PATTERN.test(draft.environmentCategoryId)
            ? draft.environmentCategoryId.slice(0, 64)
            : prev?.environmentCategoryId;
        const revSubcatId =
          draft.subcategoryId && FIELD_LIMITS.ID_PATTERN.test(draft.subcategoryId)
            ? draft.subcategoryId.slice(0, 64)
            : prev?.subcategoryId;
        const revSubcat = (draft.subcategory ?? prev?.subcategory)?.trim().slice(0, 80);

        const resolvedDependsOnTaskIds =
          typeof draft.dependencyIndex === 'number' &&
          Number.isInteger(draft.dependencyIndex) &&
          draft.dependencyIndex >= 0 &&
          draft.dependencyIndex < createdTaskIds.length &&
          draft.dependencyIndex !== i
            ? [createdTaskIds[draft.dependencyIndex]]
            : prev?.dependsOnTaskIds;

        const payload = buildDistributedTaskPayloadForFirestore({
          ownerId: user.uid,
          draft,
          fallbackMonthKey: prev?.monthKey || getMonthKey(),
          fallbackDayDate: prev?.dayDate || draft.dayDate,
          existingTargetIds: validTargetIds,
          resolvedEnvId: revEnvId,
          resolvedSubcatId: revSubcatId,
          resolvedSubcatName: revSubcat,
          resolvedDependsOnTaskIds,
          scheduleRevision: nextRevision,
          alarmEnabled: prev?.alarmEnabled !== false,
          overrides: {
            schedulingPreferences: draft.schedulingPreferences ?? prev?.schedulingPreferences,
            energyRequirement: draft.energyRequirement ?? prev?.energyRequirement,
            preferredTimeOfDay: draft.preferredTimeOfDay ?? prev?.preferredTimeOfDay,
            flexibility: draft.flexibility ?? prev?.flexibility,
          },
        });

        ops.push({
          kind: 'set',
          ref: doc(db, 'users', user.uid, 'tasks', id),
          ruleLookups: payload.targetId === 'general' ? 1 : 2,
          data: {
            ...payload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });
      }

      const revId = createDocId('rev');
      const movedCount = proposal.diffItems.filter((d) => d.changeType === 'rescheduled').length;
      const revPayload = buildScheduleRevisionPayloadForFirestore({
        ownerId: user.uid,
        triggerReason: proposal.triggerReason,
        affectedTaskCount: proposal.affectedTaskCount,
        approved: true,
        summaryNote: `Approved revision: ${movedCount} task(s) rescheduled, ${proposal.unscheduledTasks.length} unscheduled.`,
      });
      ops.push({
        kind: 'set',
        ref: doc(db, 'users', user.uid, 'scheduleRevisions', revId),
        ruleLookups: 1,
        data: {
          ...revPayload,
          createdAt: serverTimestamp(),
        },
      });

      try {
        await commitLookupSafeBatches(ops);
        for (const deletedId of deletedTaskIds) {
          onWorkspaceChange?.({ entityType: 'task', entityId: deletedId, action: 'archive' });
        }
        for (const tid of createdTaskIds) {
          onWorkspaceChange?.({ entityType: 'task', entityId: tid, action: 'upsert' });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/scheduleRevisions/${revId}`);
      }
    },
    [user, targets, tasks, onWorkspaceChange]
  );

  // Class Routine CRUD
  const createClassRoutine = useCallback(
    async (input: ClassRoutineInput): Promise<string | null> => {
      if (!user) return null;
      const id = createDocId('cls');
      const ref = doc(db, 'users', user.uid, 'classRoutines', id);
      const teacher = input.teacherName?.trim().slice(0, CLASS_FIELD_LIMITS.TEACHER_NAME_MAX);
      const notes = input.notes?.trim().slice(0, CLASS_FIELD_LIMITS.NOTES_MAX);
      try {
        await setDoc(ref, {
          ownerId: user.uid,
          courseName: input.courseName.trim().slice(0, CLASS_FIELD_LIMITS.COURSE_NAME_MAX),
          courseCode: input.courseCode.trim().slice(0, CLASS_FIELD_LIMITS.COURSE_CODE_MAX),
          dayOfWeek: Math.min(6, Math.max(0, Math.round(input.dayOfWeek))),
          startTime: input.startTime,
          endTime: input.endTime,
          location: input.location.trim().slice(0, CLASS_FIELD_LIMITS.LOCATION_MAX),
          ...(teacher ? { teacherName: teacher } : {}),
          semesterStartDate: input.semesterStartDate.slice(0, 10),
          semesterEndDate: input.semesterEndDate.slice(0, 10),
          prepBufferMinutes: Math.min(
            CLASS_FIELD_LIMITS.BUFFER_MAX,
            Math.max(0, Math.round(input.prepBufferMinutes))
          ),
          travelBufferMinutes: Math.min(
            CLASS_FIELD_LIMITS.BUFFER_MAX,
            Math.max(0, Math.round(input.travelBufferMinutes))
          ),
          enabled: input.enabled !== false,
          ...(notes ? { notes } : {}),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `users/${user.uid}/classRoutines/${id}`);
        return null;
      }
    },
    [user]
  );

  const saveClassException = useCallback(
    async (input: ClassExceptionInput): Promise<string | null> => {
      if (!user) return null;
      const safeDate = input.date.slice(0, 10);
      const existingMatch =
        input.action !== 'extra' && input.routineId
          ? classExceptions.find(
              (e) => e.routineId === input.routineId && e.date === safeDate
            )
          : undefined;

      const id = existingMatch ? existingMatch.id : createDocId('exc');
      const ref = doc(db, 'users', user.uid, 'classScheduleExceptions', id);

      const payload: Record<string, unknown> = {
        date: safeDate,
        action: input.action,
        ...(input.routineId && input.action !== 'extra' ? { routineId: input.routineId } : {}),
        ...(input.rescheduledToDate && isValidDateStr(input.rescheduledToDate)
          ? { rescheduledToDate: input.rescheduledToDate }
          : {}),
        ...(input.overrideCourseName?.trim()
          ? {
              overrideCourseName: input.overrideCourseName
                .trim()
                .slice(0, CLASS_FIELD_LIMITS.COURSE_NAME_MAX),
            }
          : {}),
        ...(input.overrideCourseCode?.trim()
          ? {
              overrideCourseCode: input.overrideCourseCode
                .trim()
                .slice(0, CLASS_FIELD_LIMITS.COURSE_CODE_MAX),
            }
          : {}),
        ...(input.overrideStartTime && isValidHHMM(input.overrideStartTime)
          ? { overrideStartTime: input.overrideStartTime }
          : {}),
        ...(input.overrideEndTime && isValidHHMM(input.overrideEndTime)
          ? { overrideEndTime: input.overrideEndTime }
          : {}),
        ...(input.overrideLocation?.trim()
          ? {
              overrideLocation: input.overrideLocation
                .trim()
                .slice(0, CLASS_FIELD_LIMITS.LOCATION_MAX),
            }
          : {}),
        ...(input.overrideTeacherName?.trim()
          ? {
              overrideTeacherName: input.overrideTeacherName
                .trim()
                .slice(0, CLASS_FIELD_LIMITS.TEACHER_NAME_MAX),
            }
          : {}),
        ...(typeof input.overridePrepBufferMinutes === 'number'
          ? {
              overridePrepBufferMinutes: Math.min(
                CLASS_FIELD_LIMITS.BUFFER_MAX,
                Math.max(0, Math.round(input.overridePrepBufferMinutes))
              ),
            }
          : {}),
        ...(typeof input.overrideTravelBufferMinutes === 'number'
          ? {
              overrideTravelBufferMinutes: Math.min(
                CLASS_FIELD_LIMITS.BUFFER_MAX,
                Math.max(0, Math.round(input.overrideTravelBufferMinutes))
              ),
            }
          : {}),
        ...(input.reason?.trim()
          ? { reason: input.reason.trim().slice(0, CLASS_FIELD_LIMITS.REASON_MAX) }
          : {}),
        updatedAt: serverTimestamp(),
      };

      try {
        if (existingMatch) {
          await updateDoc(ref, payload);
        } else {
          await setDoc(ref, {
            ownerId: user.uid,
            ...payload,
            createdAt: serverTimestamp(),
          });
        }
        return id;
      } catch (err) {
        handleFirestoreError(
          err,
          existingMatch ? OperationType.UPDATE : OperationType.CREATE,
          `users/${user.uid}/classScheduleExceptions/${id}`
        );
        return null;
      }
    },
    [user, classExceptions]
  );

  const editClassRoutineWithScope = useCallback(
    async (params: {
      existingRoutine: ClassRoutine;
      pivotDate: string;
      scope: 'this_only' | 'this_and_future';
      updates: Partial<ClassRoutineInput> & { rescheduledToDate?: string; reason?: string };
    }) => {
      if (!user) return;
      const { existingRoutine, pivotDate, scope, updates } = params;

      if (scope === 'this_only') {
        const targetDate =
          updates.rescheduledToDate && isValidDateStr(updates.rescheduledToDate)
            ? updates.rescheduledToDate
            : pivotDate;
        const isReschedule =
          targetDate !== pivotDate ||
          (updates.startTime !== undefined && updates.startTime !== existingRoutine.startTime) ||
          (updates.endTime !== undefined && updates.endTime !== existingRoutine.endTime);

        await saveClassException({
          routineId: existingRoutine.id,
          date: pivotDate,
          action: isReschedule ? 'reschedule' : 'modify',
          ...(targetDate !== pivotDate ? { rescheduledToDate: targetDate } : {}),
          overrideCourseName: updates.courseName ?? existingRoutine.courseName,
          overrideCourseCode: updates.courseCode ?? existingRoutine.courseCode,
          overrideStartTime: updates.startTime ?? existingRoutine.startTime,
          overrideEndTime: updates.endTime ?? existingRoutine.endTime,
          overrideLocation: updates.location ?? existingRoutine.location,
          overrideTeacherName: updates.teacherName ?? existingRoutine.teacherName,
          overridePrepBufferMinutes:
            updates.prepBufferMinutes ?? existingRoutine.prepBufferMinutes,
          overrideTravelBufferMinutes:
            updates.travelBufferMinutes ?? existingRoutine.travelBufferMinutes,
          reason: updates.reason,
        });
        return;
      }

      const splitResult = buildRecurringSplitForFutureEdit({
        existingRoutine,
        pivotDate,
        updates: {
          courseName: updates.courseName?.trim().slice(0, CLASS_FIELD_LIMITS.COURSE_NAME_MAX),
          courseCode: updates.courseCode?.trim().slice(0, CLASS_FIELD_LIMITS.COURSE_CODE_MAX),
          dayOfWeek: updates.dayOfWeek,
          startTime: updates.startTime,
          endTime: updates.endTime,
          location: updates.location?.trim().slice(0, CLASS_FIELD_LIMITS.LOCATION_MAX),
          teacherName: updates.teacherName?.trim().slice(0, CLASS_FIELD_LIMITS.TEACHER_NAME_MAX),
          semesterEndDate: updates.semesterEndDate,
          prepBufferMinutes: updates.prepBufferMinutes,
          travelBufferMinutes: updates.travelBufferMinutes,
          enabled: updates.enabled,
          notes: updates.notes?.trim().slice(0, CLASS_FIELD_LIMITS.NOTES_MAX),
        },
      });

      if (splitResult.mode === 'in_place') {
        const cleanPatch: Record<string, unknown> = { updatedAt: serverTimestamp() };
        for (const [k, v] of Object.entries(splitResult.patch)) {
          if (v !== undefined && v !== '') cleanPatch[k] = v;
        }
        try {
          await updateDoc(doc(db, 'users', user.uid, 'classRoutines', existingRoutine.id), cleanPatch);
        } catch (err) {
          handleFirestoreError(
            err,
            OperationType.UPDATE,
            `users/${user.uid}/classRoutines/${existingRoutine.id}`
          );
        }
        return;
      }

      const newId = createDocId('cls');
      const batch = writeBatch(db);
      batch.update(doc(db, 'users', user.uid, 'classRoutines', existingRoutine.id), {
        semesterEndDate: splitResult.previousRoutinePatch.semesterEndDate,
        updatedAt: serverTimestamp(),
      });
      const n = splitResult.newRoutineData;
      batch.set(doc(db, 'users', user.uid, 'classRoutines', newId), {
        ownerId: user.uid,
        courseName: n.courseName.slice(0, CLASS_FIELD_LIMITS.COURSE_NAME_MAX),
        courseCode: n.courseCode.slice(0, CLASS_FIELD_LIMITS.COURSE_CODE_MAX),
        dayOfWeek: n.dayOfWeek,
        startTime: n.startTime,
        endTime: n.endTime,
        location: n.location.slice(0, CLASS_FIELD_LIMITS.LOCATION_MAX),
        ...(n.teacherName ? { teacherName: n.teacherName.slice(0, CLASS_FIELD_LIMITS.TEACHER_NAME_MAX) } : {}),
        semesterStartDate: n.semesterStartDate,
        semesterEndDate: n.semesterEndDate,
        prepBufferMinutes: Math.min(CLASS_FIELD_LIMITS.BUFFER_MAX, Math.max(0, Math.round(n.prepBufferMinutes))),
        travelBufferMinutes: Math.min(CLASS_FIELD_LIMITS.BUFFER_MAX, Math.max(0, Math.round(n.travelBufferMinutes))),
        enabled: Boolean(n.enabled),
        ...(n.notes ? { notes: n.notes.slice(0, CLASS_FIELD_LIMITS.NOTES_MAX) } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      try {
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/classRoutines`);
      }
    },
    [user, saveClassException]
  );

  const toggleClassRoutineEnabled = useCallback(
    async (routineId: string, enabled: boolean) => {
      if (!user) return;
      try {
        await updateDoc(doc(db, 'users', user.uid, 'classRoutines', routineId), {
          enabled: Boolean(enabled),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.UPDATE,
          `users/${user.uid}/classRoutines/${routineId}`
        );
      }
    },
    [user]
  );

  const deleteClassRoutine = useCallback(
    async (routineId: string) => {
      if (!user) return;
      try {
        await deleteDoc(doc(db, 'users', user.uid, 'classRoutines', routineId));
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.DELETE,
          `users/${user.uid}/classRoutines/${routineId}`
        );
      }
    },
    [user]
  );

  const deleteClassException = useCallback(
    async (exceptionId: string) => {
      if (!user) return;
      try {
        await deleteDoc(doc(db, 'users', user.uid, 'classScheduleExceptions', exceptionId));
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.DELETE,
          `users/${user.uid}/classScheduleExceptions/${exceptionId}`
        );
      }
    },
    [user]
  );

  const saveDailyJournal = useCallback(
    async (params: {
      dayDate: string;
      journalNote: string;
      energyLevel: EnergyLevel;
      availableMinutes?: number;
      tags?: string[];
      existingLogId?: string;
    }) => {
      if (!user) return;
      const trimmedNote = params.journalNote.trim().slice(0, FIELD_LIMITS.JOURNAL_NOTE_MAX);
      if (!trimmedNote) return;

      const sanitizedTags = (params.tags ?? [])
        .map((t) => t.trim().slice(0, 40))
        .filter((t) => t.length > 0)
        .slice(0, 10);

      if (params.existingLogId) {
        const ref = doc(db, 'users', user.uid, 'situationLogs', params.existingLogId);
        try {
          const patch: Record<string, unknown> = {
            journalNote: trimmedNote,
            energyLevel: params.energyLevel,
            updatedAt: serverTimestamp(),
          };
          if (params.tags !== undefined) {
            patch.tags = sanitizedTags;
          }
          await updateDoc(ref, patch);
          onWorkspaceChange?.({
            entityType: 'situationLog',
            entityId: params.existingLogId,
            action: 'upsert',
          });
        } catch (err) {
          handleFirestoreError(
            err,
            OperationType.UPDATE,
            `users/${user.uid}/situationLogs/${params.existingLogId}`
          );
        }
        return;
      }

      const id = createDocId('jrn');
      const ref = doc(db, 'users', user.uid, 'situationLogs', id);
      const safeMinutes = Math.min(
        960,
        Math.max(15, Math.round(params.availableMinutes ?? profile?.dailyCapacityMinutes ?? 240))
      );

      try {
        await setDoc(ref, {
          ownerId: user.uid,
          dayDate: params.dayDate.slice(0, 10),
          energyLevel: params.energyLevel,
          availableMinutes: safeMinutes,
          situationNote: trimmedNote.slice(0, FIELD_LIMITS.SITUATION_NOTE_MAX),
          strategySummary: 'Daily progress reflection logged.',
          weeklyPacingNote: '',
          entryType: 'journal',
          journalNote: trimmedNote,
          tags: sanitizedTags,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        onWorkspaceChange?.({ entityType: 'situationLog', entityId: id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `users/${user.uid}/situationLogs/${id}`);
      }
    },
    [user, profile, onWorkspaceChange]
  );

  const deleteDailyLog = useCallback(
    async (logId: string) => {
      if (!user) return;
      const ref = doc(db, 'users', user.uid, 'situationLogs', logId);
      try {
        await deleteDoc(ref);
        onWorkspaceChange?.({ entityType: 'situationLog', entityId: logId, action: 'archive' });
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `users/${user.uid}/situationLogs/${logId}`);
      }
    },
    [user, onWorkspaceChange]
  );

  // Sleep Schedule CRUD
  const saveSleepScheduleDay = useCallback(
    async (input: Omit<SleepScheduleDay, 'ownerId' | 'id'> & { id?: string }) => {
      if (!user) return;
      const dow = Math.min(6, Math.max(0, Math.round(input.dayOfWeek))) as WeekdayNumber;
      const docId = input.id && FIELD_LIMITS.ID_PATTERN.test(input.id) ? input.id : `sleep_day_${dow}`;
      const ref = doc(db, 'users', user.uid, 'sleepSchedules', docId);
      const validation = validateSleepScheduleEntry(input);
      const existingMatch = sleepSchedules.find((s) => s.id === docId || s.dayOfWeek === dow);
      const targetSleepMinutes = Math.min(
        900,
        Math.max(60, validation.sleepDurationMinutes || input.targetSleepMinutes || 420)
      );
      const windDownMinutes = Math.min(180, Math.max(0, Math.round(input.windDownMinutes || 0)));
      const wakePrepMinutes = Math.min(180, Math.max(0, Math.round(input.wakePrepMinutes || 0)));

      try {
        if (existingMatch) {
          await updateDoc(ref, {
            dayOfWeek: dow,
            sleepStartHHMM: input.sleepStartHHMM,
            wakeUpHHMM: input.wakeUpHHMM,
            targetSleepMinutes,
            windDownMinutes,
            wakePrepMinutes,
            enabled: Boolean(input.enabled),
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(ref, {
            ownerId: user.uid,
            dayOfWeek: dow,
            sleepStartHHMM: input.sleepStartHHMM,
            wakeUpHHMM: input.wakeUpHHMM,
            targetSleepMinutes,
            windDownMinutes,
            wakePrepMinutes,
            enabled: Boolean(input.enabled),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      } catch (err) {
        handleFirestoreError(
          err,
          existingMatch ? OperationType.UPDATE : OperationType.CREATE,
          `users/${user.uid}/sleepSchedules/${docId}`
        );
      }
    },
    [user, sleepSchedules]
  );

  const resetDefaultSleepSchedule = useCallback(async () => {
    if (!user) return;
    const defaults = createDefaultSleepSchedule(user.uid);
    const existingById = new Set(sleepSchedules.map((s) => s.id));
    const batch = writeBatch(db);
    for (const day of defaults) {
      const ref = doc(db, 'users', user.uid, 'sleepSchedules', day.id);
      if (existingById.has(day.id)) {
        batch.update(ref, {
          dayOfWeek: day.dayOfWeek,
          sleepStartHHMM: day.sleepStartHHMM,
          wakeUpHHMM: day.wakeUpHHMM,
          targetSleepMinutes: day.targetSleepMinutes ?? 420,
          windDownMinutes: day.windDownMinutes,
          wakePrepMinutes: day.wakePrepMinutes,
          enabled: day.enabled,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(ref, {
          ownerId: user.uid,
          dayOfWeek: day.dayOfWeek,
          sleepStartHHMM: day.sleepStartHHMM,
          wakeUpHHMM: day.wakeUpHHMM,
          targetSleepMinutes: day.targetSleepMinutes ?? 420,
          windDownMinutes: day.windDownMinutes,
          wakePrepMinutes: day.wakePrepMinutes,
          enabled: day.enabled,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/sleepSchedules`);
    }
  }, [user, sleepSchedules]);

  const upsertSleepOverride = useCallback(
    async (input: Omit<SleepOverride, 'ownerId' | 'id'> & { id?: string }) => {
      if (!user) return;
      const safeDate = input.date.slice(0, 10);
      if (!isValidDateStr(safeDate)) return;
      const existingMatch = sleepOverrides.find(
        (o) => (input.id && o.id === input.id) || o.date === safeDate
      );
      const docId = existingMatch ? existingMatch.id : `sleep_ov_${safeDate.replace(/-/g, '_')}`;
      const ref = doc(db, 'users', user.uid, 'sleepOverrides', docId);
      const windDownMinutes = Math.min(180, Math.max(0, Math.round(input.windDownMinutes || 0)));
      const wakePrepMinutes = Math.min(180, Math.max(0, Math.round(input.wakePrepMinutes || 0)));
      const safeNote = input.note?.trim().slice(0, 240);

      try {
        if (existingMatch) {
          await updateDoc(ref, {
            date: safeDate,
            sleepStartHHMM: input.sleepStartHHMM,
            wakeUpHHMM: input.wakeUpHHMM,
            windDownMinutes,
            wakePrepMinutes,
            isRestDay: Boolean(input.isRestDay),
            note: safeNote ?? '',
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(ref, {
            ownerId: user.uid,
            date: safeDate,
            sleepStartHHMM: input.sleepStartHHMM,
            wakeUpHHMM: input.wakeUpHHMM,
            windDownMinutes,
            wakePrepMinutes,
            isRestDay: Boolean(input.isRestDay),
            ...(safeNote ? { note: safeNote } : {}),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      } catch (err) {
        handleFirestoreError(
          err,
          existingMatch ? OperationType.UPDATE : OperationType.CREATE,
          `users/${user.uid}/sleepOverrides/${docId}`
        );
      }
    },
    [user, sleepOverrides]
  );

  const deleteSleepOverride = useCallback(
    async (overrideId: string) => {
      if (!user) return;
      try {
        await deleteDoc(doc(db, 'users', user.uid, 'sleepOverrides', overrideId));
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.DELETE,
          `users/${user.uid}/sleepOverrides/${overrideId}`
        );
      }
    },
    [user]
  );

  // Environment Categories CRUD & Migration
  const saveEnvironmentCategory = useCallback(
    async (input: {
      id?: string;
      name: string;
      description: string;
      subcategories: string[];
      color: EnvironmentColorToken;
      icon?: string;
      defaultSessionMinutes: number;
      defaultEnergyTier: EnergyTier;
      defaultSchedulingPreferences?: SchedulingPreferences;
      sortOrder?: number;
      archived?: boolean;
    }): Promise<string | null> => {
      if (!user) return null;
      const cleanName = input.name.trim().slice(0, 80);
      if (!cleanName) return null;
      const slug = slugifyCategoryLabel(cleanName, 'environment');
      const existingMatch = input.id
        ? environmentCategories.find((c) => c.id === input.id)
        : undefined;
      const docId = existingMatch ? existingMatch.id : createDocId('env');
      const ref = doc(db, 'users', user.uid, 'environmentCategories', docId);
      const cleanSubs = input.subcategories
        .map((s) => s.trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 20);
      const safeSessionMins = Math.min(
        240,
        Math.max(10, Math.round(input.defaultSessionMinutes || 45))
      );
      const safeSortOrder = Math.min(
        1000,
        Math.max(0, Math.round(input.sortOrder ?? existingMatch?.sortOrder ?? environmentCategories.length + 1))
      );
      const cleanPrefs = sanitizeSchedulingPreferencesForFirestore(input.defaultSchedulingPreferences);

      try {
        if (existingMatch) {
          await updateDoc(ref, {
            name: cleanName,
            slug,
            description: input.description.trim().slice(0, 300),
            subcategories: cleanSubs,
            color: input.color,
            icon: (input.icon || existingMatch.icon || 'layers').slice(0, 40),
            defaultSessionMinutes: safeSessionMins,
            defaultEnergyTier: input.defaultEnergyTier,
            ...(cleanPrefs
              ? { defaultSchedulingPreferences: cleanPrefs }
              : 'defaultSchedulingPreferences' in input
              ? { defaultSchedulingPreferences: deleteField() }
              : {}),
            sortOrder: safeSortOrder,
            archived: Boolean(input.archived ?? existingMatch.archived),
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(ref, {
            ownerId: user.uid,
            name: cleanName,
            slug,
            description: input.description.trim().slice(0, 300),
            subcategories: cleanSubs,
            color: input.color,
            icon: (input.icon || 'layers').slice(0, 40),
            defaultSessionMinutes: safeSessionMins,
            defaultEnergyTier: input.defaultEnergyTier,
            ...(cleanPrefs ? { defaultSchedulingPreferences: cleanPrefs } : {}),
            sortOrder: safeSortOrder,
            isDefaultSeed: false,
            archived: Boolean(input.archived),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        return docId;
      } catch (err) {
        handleFirestoreError(
          err,
          existingMatch ? OperationType.UPDATE : OperationType.CREATE,
          `users/${user.uid}/environmentCategories/${docId}`
        );
        return null;
      }
    },
    [user, environmentCategories]
  );

  const archiveEnvironmentCategory = useCallback(
    async (categoryId: string, archived: boolean) => {
      if (!user) return;
      try {
        await updateDoc(doc(db, 'users', user.uid, 'environmentCategories', categoryId), {
          archived: Boolean(archived),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.UPDATE,
          `users/${user.uid}/environmentCategories/${categoryId}`
        );
      }
    },
    [user]
  );

  const reorderEnvironmentCategories = useCallback(
    async (orderedIds: string[]) => {
      if (!user || orderedIds.length === 0) return;
      const ops: FirestoreBatchWriteOp[] = orderedIds.map((catId, index) => ({
        kind: 'update',
        ref: doc(db, 'users', user.uid, 'environmentCategories', catId),
        ruleLookups: 1,
        data: {
          sortOrder: Math.min(1000, index + 1),
          updatedAt: serverTimestamp(),
        },
      }));
      try {
        await commitLookupSafeBatches(ops);
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/environmentCategories`);
      }
    },
    [user]
  );

  const deleteEnvironmentCategory = useCallback(
    async (categoryId: string, reassignToCategoryId?: string) => {
      if (!user) return;
      const linkedSubs = subcategories.filter((s) => s.categoryId === categoryId);
      const linkedTargets = targets.filter((t) => t.environmentCategoryId === categoryId);
      const linkedTasks = tasks.filter((t) => t.environmentCategoryId === categoryId);

      if ((linkedSubs.length > 0 || linkedTargets.length > 0 || linkedTasks.length > 0) && !reassignToCategoryId) {
        throw new Error(
          `Cannot delete category with ${linkedSubs.length} subcategory(s), ${linkedTargets.length} target(s), and ${linkedTasks.length} task(s). Archive it or choose a destination category to reassign items first.`
        );
      }

      const ops: FirestoreBatchWriteOp[] = [];
      if (reassignToCategoryId && reassignToCategoryId !== categoryId) {
        for (const sub of linkedSubs) {
          ops.push({
            kind: 'update',
            ref: doc(db, 'users', user.uid, 'subcategories', sub.id),
            ruleLookups: 1,
            data: {
              categoryId: reassignToCategoryId,
              updatedAt: serverTimestamp(),
            },
          });
        }
        for (const tgt of linkedTargets) {
          ops.push({
            kind: 'update',
            ref: doc(db, 'users', user.uid, 'targets', tgt.id),
            ruleLookups: 1,
            data: {
              environmentCategoryId: reassignToCategoryId,
              updatedAt: serverTimestamp(),
            },
          });
        }
        for (const tsk of linkedTasks) {
          ops.push({
            kind: 'update',
            ref: doc(db, 'users', user.uid, 'tasks', tsk.id),
            ruleLookups: 1,
            data: {
              environmentCategoryId: reassignToCategoryId,
              updatedAt: serverTimestamp(),
            },
          });
        }
      }
      ops.push({
        kind: 'delete',
        ref: doc(db, 'users', user.uid, 'environmentCategories', categoryId),
        ruleLookups: 1,
      });

      try {
        await commitLookupSafeBatches(ops);
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.DELETE,
          `users/${user.uid}/environmentCategories/${categoryId}`
        );
      }
    },
    [user, subcategories, targets, tasks]
  );

  const mergeEnvironmentCategories = useCallback(
    async (sourceCategoryId: string, targetCategoryId: string) => {
      if (!user || !sourceCategoryId || !targetCategoryId || sourceCategoryId === targetCategoryId) {
        return;
      }
      const ops: FirestoreBatchWriteOp[] = [];
      for (const sub of subcategories) {
        if (sub.categoryId === sourceCategoryId) {
          ops.push({
            kind: 'update',
            ref: doc(db, 'users', user.uid, 'subcategories', sub.id),
            ruleLookups: 1,
            data: {
              categoryId: targetCategoryId,
              updatedAt: serverTimestamp(),
            },
          });
        }
      }
      for (const target of targets) {
        if (target.environmentCategoryId === sourceCategoryId) {
          ops.push({
            kind: 'update',
            ref: doc(db, 'users', user.uid, 'targets', target.id),
            ruleLookups: 1,
            data: {
              environmentCategoryId: targetCategoryId,
              updatedAt: serverTimestamp(),
            },
          });
        }
      }
      for (const task of tasks) {
        if (task.environmentCategoryId === sourceCategoryId) {
          ops.push({
            kind: 'update',
            ref: doc(db, 'users', user.uid, 'tasks', task.id),
            ruleLookups: 1,
            data: {
              environmentCategoryId: targetCategoryId,
              updatedAt: serverTimestamp(),
            },
          });
        }
      }
      const sourceCat = environmentCategories.find((c) => c.id === sourceCategoryId);
      if (sourceCat) {
        const sourceRef = doc(db, 'users', user.uid, 'environmentCategories', sourceCategoryId);
        if (sourceCat.isDefaultSeed) {
          ops.push({
            kind: 'update',
            ref: sourceRef,
            ruleLookups: 1,
            data: { archived: true, updatedAt: serverTimestamp() },
          });
        } else {
          ops.push({ kind: 'delete', ref: sourceRef, ruleLookups: 1 });
        }
      }
      try {
        await commitLookupSafeBatches(ops);
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/environmentCategories`);
      }
    },
    [user, subcategories, targets, tasks, environmentCategories]
  );

  const assignEnvironmentsToLegacyItems = useCallback(
    async (params: {
      taskAssignments?: Array<{
        taskId: string;
        environmentCategoryId: string;
        subcategoryId?: string;
        subcategory?: string;
      }>;
      targetAssignments?: Array<{
        targetId: string;
        environmentCategoryId: string;
        subcategoryId?: string;
        subcategory?: string;
      }>;
    }) => {
      if (!user) return;
      const ops: FirestoreBatchWriteOp[] = [];
      for (const item of params.targetAssignments ?? []) {
        if (!FIELD_LIMITS.ID_PATTERN.test(item.environmentCategoryId)) continue;
        ops.push({
          kind: 'update',
          ref: doc(db, 'users', user.uid, 'targets', item.targetId),
          ruleLookups: 1,
          data: {
            environmentCategoryId: item.environmentCategoryId.slice(0, 64),
            ...(item.subcategoryId && FIELD_LIMITS.ID_PATTERN.test(item.subcategoryId)
              ? { subcategoryId: item.subcategoryId.slice(0, 64) }
              : {}),
            ...(item.subcategory !== undefined ? { subcategory: item.subcategory.slice(0, 80) } : {}),
            updatedAt: serverTimestamp(),
          },
        });
      }
      for (const item of params.taskAssignments ?? []) {
        if (!FIELD_LIMITS.ID_PATTERN.test(item.environmentCategoryId)) continue;
        ops.push({
          kind: 'update',
          ref: doc(db, 'users', user.uid, 'tasks', item.taskId),
          ruleLookups: 1,
          data: {
            environmentCategoryId: item.environmentCategoryId.slice(0, 64),
            ...(item.subcategoryId && FIELD_LIMITS.ID_PATTERN.test(item.subcategoryId)
              ? { subcategoryId: item.subcategoryId.slice(0, 64) }
              : {}),
            ...(item.subcategory !== undefined ? { subcategory: item.subcategory.slice(0, 80) } : {}),
            updatedAt: serverTimestamp(),
          },
        });
      }
      if (ops.length === 0) return;
      try {
        await commitLookupSafeBatches(ops);
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/tasks`);
      }
    },
    [user]
  );

  // First-class Subcategory CRUD
  const saveSubcategory = useCallback(
    async (input: {
      id?: string;
      categoryId: string;
      name: string;
      description?: string;
      icon?: string;
      color?: EnvironmentColorToken;
      sortOrder?: number;
      recurrenceType: RecurrenceType;
      recurrenceConfig: RecurrenceConfig;
      startDate?: string;
      endDate?: string;
      schedulingPreferences?: SchedulingPreferences;
      priority?: SubcategoryEntity['priority'];
      status: SubcategoryStatus;
      customInstructions?: string;
    }): Promise<string | null> => {
      if (!user) return null;
      const cleanName = input.name.trim().slice(0, 80);
      if (!cleanName || !FIELD_LIMITS.ID_PATTERN.test(input.categoryId)) {
        throw new Error('Subcategory requires a valid parent category and non-empty name.');
      }

      const duplicate = subcategories.find(
        (s) =>
          s.categoryId === input.categoryId &&
          s.name.trim().toLowerCase() === cleanName.toLowerCase() &&
          s.id !== input.id
      );
      if (duplicate) {
        throw new Error(
          `Subcategory "${cleanName}" already exists under this category. Choose a distinct name.`
        );
      }

      const rType = normalizeRecurrenceType(input.recurrenceType);
      const cleanConfig = sanitizeRecurrenceConfig(rType, input.recurrenceConfig);
      const validation = validateRecurrenceConfig(rType, cleanConfig, {
        startDate: input.startDate,
        endDate: input.endDate,
      });
      if (!validation.valid) {
        throw new Error(validation.errors[0] || 'Invalid recurrence configuration.');
      }

      const existing = input.id ? subcategories.find((s) => s.id === input.id) : undefined;
      const docId = existing ? existing.id : createDocId('sub');
      const slug = slugifyCategoryLabel(cleanName, 'subcategory');
      const parentCat = environmentCategories.find((c) => c.id === input.categoryId);
      const siblingCount = subcategories.filter((s) => s.categoryId === input.categoryId).length;
      const safeSortOrder = Math.min(
        1000,
        Math.max(0, Math.round(input.sortOrder ?? existing?.sortOrder ?? siblingCount + 1))
      );
      const cleanPrefs = sanitizeSchedulingPreferencesForFirestore(input.schedulingPreferences);
      const cleanDesc = input.description?.trim().slice(0, 300);
      const cleanInst = input.customInstructions?.trim().slice(0, 400);
      const safeStart =
        input.startDate && isValidDateStr(input.startDate) ? input.startDate : undefined;
      const safeEnd = input.endDate && isValidDateStr(input.endDate) ? input.endDate : undefined;

      const ops: FirestoreBatchWriteOp[] = [];
      const subRef = doc(db, 'users', user.uid, 'subcategories', docId);

      if (existing) {
        ops.push({
          kind: 'update',
          ref: subRef,
          ruleLookups: 1,
          data: {
            categoryId: input.categoryId,
            name: cleanName,
            slug,
            description: cleanDesc ?? '',
            icon: (input.icon || existing.icon || parentCat?.icon || 'layers').slice(0, 40),
            color: input.color || existing.color || parentCat?.color || 'slate',
            sortOrder: safeSortOrder,
            recurrenceType: rType,
            recurrenceConfig: cleanConfig,
            startDate: safeStart ?? deleteField(),
            endDate: safeEnd ?? deleteField(),
            ...(cleanPrefs
              ? { schedulingPreferences: cleanPrefs }
              : { schedulingPreferences: deleteField() }),
            priority: input.priority || existing.priority || 'medium',
            status: input.status || 'active',
            customInstructions: cleanInst ?? '',
            updatedAt: serverTimestamp(),
          },
        });
      } else {
        ops.push({
          kind: 'set',
          ref: subRef,
          ruleLookups: 1,
          data: {
            ownerId: user.uid,
            categoryId: input.categoryId,
            name: cleanName,
            slug,
            ...(cleanDesc ? { description: cleanDesc } : {}),
            icon: (input.icon || parentCat?.icon || 'layers').slice(0, 40),
            color: input.color || parentCat?.color || 'slate',
            sortOrder: safeSortOrder,
            recurrenceType: rType,
            recurrenceConfig: cleanConfig,
            ...(safeStart ? { startDate: safeStart } : {}),
            ...(safeEnd ? { endDate: safeEnd } : {}),
            ...(cleanPrefs ? { schedulingPreferences: cleanPrefs } : {}),
            priority: input.priority || 'medium',
            status: input.status || 'active',
            ...(cleanInst ? { customInstructions: cleanInst } : {}),
            isDefaultSeed: false,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });
      }

      // Sync parent category's legacy string list cleanly without overwriting other entries
      if (parentCat) {
        const prevNames = parentCat.subcategories ?? [];
        const updatedNames = Array.from(
          new Set([
            ...prevNames.filter((n) => (existing ? n !== existing.name : true)),
            cleanName,
          ])
        ).slice(0, 20);
        ops.push({
          kind: 'update',
          ref: doc(db, 'users', user.uid, 'environmentCategories', parentCat.id),
          ruleLookups: 1,
          data: {
            subcategories: updatedNames,
            updatedAt: serverTimestamp(),
          },
        });
      }

      // Update linked targets/pending future tasks' display name if subcategory was renamed (never alter completed tasks)
      if (existing && existing.name !== cleanName) {
        for (const tgt of targets) {
          if (tgt.subcategoryId === existing.id) {
            ops.push({
              kind: 'update',
              ref: doc(db, 'users', user.uid, 'targets', tgt.id),
              ruleLookups: 1,
              data: {
                subcategory: cleanName,
                updatedAt: serverTimestamp(),
              },
            });
          }
        }
        for (const tsk of tasks) {
          if (!tsk.isDone && tsk.status !== 'done' && tsk.subcategoryId === existing.id) {
            ops.push({
              kind: 'update',
              ref: doc(db, 'users', user.uid, 'tasks', tsk.id),
              ruleLookups: 1,
              data: {
                subcategory: cleanName,
                updatedAt: serverTimestamp(),
              },
            });
          }
        }
      }

      try {
        await commitLookupSafeBatches(ops);
        return docId;
      } catch (err) {
        handleFirestoreError(
          err,
          existing ? OperationType.UPDATE : OperationType.CREATE,
          `users/${user.uid}/subcategories/${docId}`
        );
        return null;
      }
    },
    [user, subcategories, environmentCategories, targets, tasks]
  );

  const toggleSubcategoryStatus = useCallback(
    async (subcategoryId: string, status: SubcategoryStatus) => {
      if (!user) return;
      try {
        await updateDoc(doc(db, 'users', user.uid, 'subcategories', subcategoryId), {
          status,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.UPDATE,
          `users/${user.uid}/subcategories/${subcategoryId}`
        );
      }
    },
    [user]
  );

  const reorderSubcategories = useCallback(
    async (_categoryId: string, orderedIds: string[]) => {
      if (!user || orderedIds.length === 0) return;
      const ops: FirestoreBatchWriteOp[] = orderedIds.map((subId, index) => ({
        kind: 'update',
        ref: doc(db, 'users', user.uid, 'subcategories', subId),
        ruleLookups: 1,
        data: {
          sortOrder: Math.min(1000, index + 1),
          updatedAt: serverTimestamp(),
        },
      }));
      try {
        await commitLookupSafeBatches(ops);
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/subcategories`);
      }
    },
    [user]
  );

  const deleteSubcategorySafely = useCallback(
    async (
      subcategoryId: string,
      options?: { reassignToSubcategoryId?: string; archiveInstead?: boolean }
    ) => {
      if (!user) return;
      const sub = subcategories.find((s) => s.id === subcategoryId);
      if (!sub) return;

      if (options?.archiveInstead) {
        await toggleSubcategoryStatus(subcategoryId, 'archived');
        return;
      }

      const linkedTargets = targets.filter((t) => t.subcategoryId === subcategoryId);
      const linkedPendingTasks = tasks.filter(
        (t) => !t.isDone && t.status !== 'done' && t.subcategoryId === subcategoryId
      );
      const replacement = options?.reassignToSubcategoryId
        ? subcategories.find((s) => s.id === options.reassignToSubcategoryId)
        : undefined;

      if ((linkedTargets.length > 0 || linkedPendingTasks.length > 0) && !replacement && !options) {
        throw new Error(
          `Subcategory "${sub.name}" has ${linkedTargets.length} linked target(s) and ${linkedPendingTasks.length} pending task(s). Archive it or choose a reassignment target first.`
        );
      }

      const ops: FirestoreBatchWriteOp[] = [];
      for (const tgt of linkedTargets) {
        ops.push({
          kind: 'update',
          ref: doc(db, 'users', user.uid, 'targets', tgt.id),
          ruleLookups: 1,
          data: {
            ...(replacement
              ? {
                  subcategoryId: replacement.id,
                  subcategory: replacement.name,
                  environmentCategoryId: replacement.categoryId,
                }
              : { subcategoryId: deleteField(), subcategory: '' }),
            updatedAt: serverTimestamp(),
          },
        });
      }
      for (const tsk of linkedPendingTasks) {
        ops.push({
          kind: 'update',
          ref: doc(db, 'users', user.uid, 'tasks', tsk.id),
          ruleLookups: 1,
          data: {
            ...(replacement
              ? {
                  subcategoryId: replacement.id,
                  subcategory: replacement.name,
                  environmentCategoryId: replacement.categoryId,
                }
              : { subcategoryId: deleteField(), subcategory: '' }),
            updatedAt: serverTimestamp(),
          },
        });
      }

      const parentCat = environmentCategories.find((c) => c.id === sub.categoryId);
      if (parentCat) {
        ops.push({
          kind: 'update',
          ref: doc(db, 'users', user.uid, 'environmentCategories', parentCat.id),
          ruleLookups: 1,
          data: {
            subcategories: parentCat.subcategories.filter(
              (n) => n.trim().toLowerCase() !== sub.name.trim().toLowerCase()
            ),
            updatedAt: serverTimestamp(),
          },
        });
      }

      ops.push({
        kind: 'delete',
        ref: doc(db, 'users', user.uid, 'subcategories', subcategoryId),
        ruleLookups: 1,
      });
      try {
        await commitLookupSafeBatches(ops);
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.DELETE,
          `users/${user.uid}/subcategories/${subcategoryId}`
        );
      }
    },
    [user, subcategories, targets, tasks, environmentCategories, toggleSubcategoryStatus]
  );

  const createCustomTask = useCallback(
    async (input: {
      targetId?: string;
      monthKey?: string;
      dayDate: string;
      title: string;
      description?: string;
      notes?: string;
      category: TargetCategory;
      environmentCategoryId?: string;
      subcategoryId?: string;
      subcategory?: string;
      measurementUnit?: TaskMeasurementUnit;
      plannedUnits: number;
      unitLabel: string;
      estimatedMinutes: number;
      priority?: TargetPriority;
      energyRequirement?: EnergyRequirement;
      timeBlock?: TimeBlock;
      scheduledTime?: string;
      dueDate?: string;
      recurrence?: TaskRecurrence;
      modules?: TaskModule[];
      dependsOnTaskIds?: string[];
      preferredTimeOfDay?: DailyTask['preferredTimeOfDay'];
      flexibility?: DailyTask['flexibility'];
      schedulingPreferences?: SchedulingPreferences;
      status?: 'pending' | 'unscheduled';
      rescheduleOtherTask?: {
        task: DailyTask;
        newDayDate: string;
        newScheduledTime: string;
      };
    }): Promise<string | null> => {
      if (!user) return null;
      const id = createDocId('tsk');
      const ref = doc(db, 'users', user.uid, 'tasks', id);
      const safeDate = isValidDateStr(input.dayDate)
        ? input.dayDate.slice(0, 10)
        : getTodayDateInTimeZone(DEFAULT_USER_TIMEZONE);
      const safeMonth = (input.monthKey || safeDate.slice(0, 7)).slice(0, 7);
      const resolvedTime =
        input.scheduledTime && isValidHHMM(input.scheduledTime)
          ? input.scheduledTime
          : getTaskScheduledTime({
              timeBlock: input.timeBlock ?? 'anytime',
              scheduledTime: input.scheduledTime,
            });
      const resolvedBlock =
        input.timeBlock ?? (input.scheduledTime ? inferTimeBlockFromHHMM(resolvedTime) : 'anytime');
      const envId =
        input.environmentCategoryId && FIELD_LIMITS.ID_PATTERN.test(input.environmentCategoryId)
          ? input.environmentCategoryId.slice(0, 64)
          : undefined;
      const matchedSub = resolveSubcategoryForItem({
        subcategoryId: input.subcategoryId,
        subcategoryName: input.subcategory,
        categoryId: envId,
        subcategories,
      });
      const subcatId =
        matchedSub?.id ||
        (input.subcategoryId && FIELD_LIMITS.ID_PATTERN.test(input.subcategoryId)
          ? input.subcategoryId.slice(0, 64)
          : undefined);
      const subcat = (matchedSub?.name || input.subcategory)?.trim().slice(0, 80);
      const cleanModules = sanitizeTaskModules(input.modules);
      const cleanRecurrence = sanitizeTaskRecurrence(input.recurrence);
      const cleanDependsOn = Array.isArray(input.dependsOnTaskIds)
        ? Array.from(
            new Set(
              input.dependsOnTaskIds
                .filter((depId): depId is string => typeof depId === 'string')
                .map((depId) => depId.trim().slice(0, 128))
                .filter((depId) => depId.length > 0 && depId !== id && FIELD_LIMITS.ID_PATTERN.test(depId))
            )
          ).slice(0, 10)
        : undefined;
      const validTargetIds = new Set(targets.map((t) => t.id));
      const targetId = sanitizeTaskTargetIdForFirestore(input.targetId, validTargetIds);

      const batch = writeBatch(db);
      batch.set(ref, {
        ownerId: user.uid,
        targetId,
        monthKey: safeMonth,
        dayDate: safeDate,
        title: input.title.trim().slice(0, FIELD_LIMITS.TASK_TITLE_MAX) || 'Custom Task',
        category: input.category,
        ...(envId ? { environmentCategoryId: envId } : {}),
        ...(subcatId ? { subcategoryId: subcatId } : {}),
        ...(subcat ? { subcategory: subcat } : {}),
        plannedUnits: Math.min(10000, Math.max(0, Math.round(input.plannedUnits))),
        completedUnits: 0,
        unitLabel: input.unitLabel.trim().slice(0, FIELD_LIMITS.UNIT_LABEL_MAX) || 'units',
        estimatedMinutes: Math.min(720, Math.max(5, Math.round(input.estimatedMinutes))),
        timeBlock: resolvedBlock,
        scheduledTime: resolvedTime,
        alarmEnabled: input.status !== 'unscheduled',
        isDone: false,
        status: input.status === 'unscheduled' ? 'unscheduled' : 'pending',
        scheduleRevision: 1,
        ...(input.priority ? { priority: input.priority } : {}),
        ...(input.dueDate && isValidDateStr(input.dueDate) ? { dueDate: input.dueDate } : {}),
        ...(input.energyRequirement ? { energyRequirement: input.energyRequirement } : {}),
        ...(input.description?.trim()
          ? { description: input.description.trim().slice(0, 600) }
          : {}),
        ...(input.notes?.trim() ? { notes: input.notes.trim().slice(0, 600) } : {}),
        ...(input.measurementUnit ? { measurementUnit: input.measurementUnit } : {}),
        ...(cleanRecurrence ? { recurrence: cleanRecurrence } : {}),
        ...(cleanModules ? { modules: cleanModules } : {}),
        ...(cleanDependsOn && cleanDependsOn.length > 0 ? { dependsOnTaskIds: cleanDependsOn } : {}),
        ...(input.preferredTimeOfDay ? { preferredTimeOfDay: input.preferredTimeOfDay } : {}),
        ...(input.flexibility ? { flexibility: input.flexibility } : {}),
        ...(sanitizeSchedulingPreferencesForFirestore(input.schedulingPreferences)
          ? {
              schedulingPreferences: sanitizeSchedulingPreferencesForFirestore(
                input.schedulingPreferences
              ),
            }
          : {}),
        isCustom: true,
        aiRationale: 'Added manually by user.',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (input.rescheduleOtherTask) {
        const other = input.rescheduleOtherTask.task;
        const otherDate = input.rescheduleOtherTask.newDayDate.slice(0, 10);
        const otherTime = isValidHHMM(input.rescheduleOtherTask.newScheduledTime)
          ? input.rescheduleOtherTask.newScheduledTime
          : getTaskScheduledTime(other);
        batch.update(doc(db, 'users', user.uid, 'tasks', other.id), {
          dayDate: otherDate,
          monthKey: otherDate.slice(0, 7),
          scheduledTime: otherTime,
          timeBlock: inferTimeBlockFromHHMM(otherTime),
          scheduleRevision: Math.min(100000, Math.max(1, (other.scheduleRevision || 1) + 1)),
          updatedAt: serverTimestamp(),
        });
      }

      try {
        await batch.commit();
        onWorkspaceChange?.({ entityType: 'task', entityId: id, action: 'upsert' });
        if (input.rescheduleOtherTask) {
          onWorkspaceChange?.({
            entityType: 'task',
            entityId: input.rescheduleOtherTask.task.id,
            action: 'upsert',
          });
        }
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `users/${user.uid}/tasks/${id}`);
        return null;
      }
    },
    [user, targets, subcategories, onWorkspaceChange]
  );

  const updateTaskDetails = useCallback(
    async (
      taskId: string,
      patch: Partial<
        Pick<
          DailyTask,
          | 'title'
          | 'description'
          | 'notes'
          | 'category'
          | 'environmentCategoryId'
          | 'subcategoryId'
          | 'subcategory'
          | 'priority'
          | 'estimatedMinutes'
          | 'energyRequirement'
          | 'dueDate'
          | 'measurementUnit'
          | 'unitLabel'
          | 'plannedUnits'
          | 'completedUnits'
          | 'modules'
          | 'dependsOnTaskIds'
          | 'recurrence'
          | 'dayDate'
          | 'scheduledTime'
          | 'timeBlock'
          | 'preferredTimeOfDay'
          | 'flexibility'
          | 'schedulingPreferences'
          | 'status'
          | 'isDone'
        >
      >
    ) => {
      if (!user) return;
      const existingTask = tasks.find((t) => t.id === taskId);
      const ref = doc(db, 'users', user.uid, 'tasks', taskId);
      const sanitized: Record<string, unknown> = { updatedAt: serverTimestamp() };

      if (patch.title !== undefined) {
        const clean = patch.title.trim().slice(0, FIELD_LIMITS.TASK_TITLE_MAX);
        if (clean) sanitized.title = clean;
      }
      if (patch.description !== undefined) {
        sanitized.description = patch.description.trim().slice(0, 600);
      }
      if (patch.notes !== undefined) {
        sanitized.notes = patch.notes.trim().slice(0, 600);
      }
      if (patch.category !== undefined) sanitized.category = patch.category;
      if (
        patch.environmentCategoryId !== undefined &&
        patch.environmentCategoryId &&
        FIELD_LIMITS.ID_PATTERN.test(patch.environmentCategoryId)
      ) {
        sanitized.environmentCategoryId = patch.environmentCategoryId.slice(0, 64);
      }
      if ('subcategoryId' in patch) {
        if (patch.subcategoryId && FIELD_LIMITS.ID_PATTERN.test(patch.subcategoryId)) {
          sanitized.subcategoryId = patch.subcategoryId.slice(0, 64);
        } else if (patch.subcategoryId === '') {
          sanitized.subcategoryId = deleteField();
        }
      }
      if (patch.subcategory !== undefined) {
        sanitized.subcategory = patch.subcategory.trim().slice(0, 80);
      }
      if (patch.priority !== undefined) sanitized.priority = patch.priority;
      if (patch.estimatedMinutes !== undefined) {
        sanitized.estimatedMinutes = Math.min(
          720,
          Math.max(5, Math.round(patch.estimatedMinutes))
        );
      }
      if (patch.energyRequirement !== undefined && patch.energyRequirement) {
        sanitized.energyRequirement = patch.energyRequirement;
      }
      if (patch.dueDate !== undefined && isValidDateStr(patch.dueDate)) {
        sanitized.dueDate = patch.dueDate;
      }
      if (patch.measurementUnit !== undefined) sanitized.measurementUnit = patch.measurementUnit;
      if (patch.unitLabel !== undefined) {
        sanitized.unitLabel =
          patch.unitLabel.trim().slice(0, FIELD_LIMITS.UNIT_LABEL_MAX) || 'units';
      }
      if (patch.plannedUnits !== undefined) {
        sanitized.plannedUnits = Math.min(10000, Math.max(0, Math.round(patch.plannedUnits)));
      }
      if (patch.completedUnits !== undefined) {
        sanitized.completedUnits = Math.min(10000, Math.max(0, Math.round(patch.completedUnits)));
      }
      if (patch.modules !== undefined) {
        const cleanMods = sanitizeTaskModules(patch.modules);
        if (cleanMods) sanitized.modules = cleanMods;
      }
      if (patch.recurrence !== undefined) {
        const cleanRec = sanitizeTaskRecurrence(patch.recurrence);
        if (cleanRec) sanitized.recurrence = cleanRec;
      }
      if (patch.dayDate !== undefined && isValidDateStr(patch.dayDate)) {
        sanitized.dayDate = patch.dayDate.slice(0, 10);
        sanitized.monthKey = patch.dayDate.slice(0, 7);
      }
      if (patch.scheduledTime !== undefined && isValidHHMM(patch.scheduledTime)) {
        sanitized.scheduledTime = patch.scheduledTime;
        sanitized.timeBlock = patch.timeBlock ?? inferTimeBlockFromHHMM(patch.scheduledTime);
      } else if (patch.timeBlock !== undefined) {
        sanitized.timeBlock = patch.timeBlock;
      }
      if (patch.status !== undefined) sanitized.status = patch.status;
      if (patch.isDone !== undefined) sanitized.isDone = Boolean(patch.isDone);
      if (patch.preferredTimeOfDay !== undefined) {
        sanitized.preferredTimeOfDay = patch.preferredTimeOfDay;
      }
      if (patch.flexibility !== undefined) sanitized.flexibility = patch.flexibility;
      if ('schedulingPreferences' in patch) {
        const cleanSp = sanitizeSchedulingPreferencesForFirestore(patch.schedulingPreferences);
        sanitized.schedulingPreferences = cleanSp ?? deleteField();
      }
      if (patch.dependsOnTaskIds !== undefined) {
        const taskMap = new Map(tasks.map((t) => [t.id, t]));
        const createsCycle = (candidateDepId: string): boolean => {
          const visited = new Set<string>();
          const stack = [candidateDepId];
          while (stack.length > 0) {
            const cur = stack.pop()!;
            if (cur === taskId) return true;
            if (visited.has(cur)) continue;
            visited.add(cur);
            const node = taskMap.get(cur);
            if (node?.dependsOnTaskIds) {
              for (const parentId of node.dependsOnTaskIds) {
                stack.push(parentId);
              }
            }
          }
          return false;
        };
        const safeDeps = Array.from(
          new Set(
            patch.dependsOnTaskIds
              .filter((depId): depId is string => typeof depId === 'string')
              .map((depId) => depId.trim().slice(0, 128))
              .filter(
                (depId) =>
                  depId.length > 0 &&
                  depId !== taskId &&
                  FIELD_LIMITS.ID_PATTERN.test(depId) &&
                  !createsCycle(depId)
              )
          )
        ).slice(0, 10);
        sanitized.dependsOnTaskIds = safeDeps;
      }

      try {
        await updateDoc(ref, sanitized);
        // Propagate positive/negative unit delta to parent target when completedUnits changes
        if (
          existingTask &&
          patch.completedUnits !== undefined &&
          existingTask.targetId !== 'general'
        ) {
          const delta =
            Math.min(10000, Math.max(0, Math.round(patch.completedUnits))) -
            (existingTask.completedUnits || 0);
          if (delta !== 0) {
            const parentTarget = targets.find((t) => t.id === existingTask.targetId);
            if (parentTarget) {
              const updatedTargetUnits = Math.min(
                parentTarget.totalUnits,
                Math.max(0, parentTarget.completedUnits + delta)
              );
              await updateDoc(doc(db, 'users', user.uid, 'targets', parentTarget.id), {
                completedUnits: updatedTargetUnits,
                updatedAt: serverTimestamp(),
              });
              onWorkspaceChange?.({
                entityType: 'goal',
                entityId: parentTarget.id,
                action: 'upsert',
              });
            }
          }
        }
        onWorkspaceChange?.({ entityType: 'task', entityId: taskId, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${taskId}`);
      }
    },
    [user, tasks, targets, onWorkspaceChange]
  );

  const scheduleBacklogTask = useCallback(
    async (task: DailyTask, dayDate: string, scheduledTime: string, timeBlock?: TimeBlock) => {
      if (!user) return;
      const safeDate = dayDate.slice(0, 10);
      const safeTime = isValidHHMM(scheduledTime) ? scheduledTime : '09:00';
      const nextRev = Math.min(100000, Math.max(1, (task.scheduleRevision || 1) + 1));
      try {
        await updateDoc(doc(db, 'users', user.uid, 'tasks', task.id), {
          status: 'pending',
          isDone: false,
          dayDate: safeDate,
          monthKey: safeDate.slice(0, 7),
          scheduledTime: safeTime,
          timeBlock: timeBlock ?? inferTimeBlockFromHHMM(safeTime),
          scheduleRevision: nextRev,
          updatedAt: serverTimestamp(),
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, onWorkspaceChange]
  );

  const sendTaskToBacklog = useCallback(
    async (task: DailyTask) => {
      if (!user) return;
      const nextRev = Math.min(100000, Math.max(1, (task.scheduleRevision || 1) + 1));
      try {
        await updateDoc(doc(db, 'users', user.uid, 'tasks', task.id), {
          status: 'unscheduled',
          isDone: false,
          scheduleRevision: nextRev,
          updatedAt: serverTimestamp(),
        });
        void recordTaskExecutionLog({
          task,
          outcome: 'cancelled',
          eventId: `log_backlog_${task.id}_r${nextRev}`,
          note: `Moved from ${task.dayDate} schedule to unscheduled backlog.`,
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, onWorkspaceChange, recordTaskExecutionLog]
  );

  const markTaskPartialComplete = useCallback(
    async (task: DailyTask, completedUnits: number, updatedModules?: TaskModule[]) => {
      if (!user) return;
      const clampedUnits = Math.min(10000, Math.max(0, Math.round(completedUnits)));
      const unitDelta = clampedUnits - (task.completedUnits || 0);
      const cleanMods = updatedModules ? sanitizeTaskModules(updatedModules) : undefined;
      try {
        await updateDoc(doc(db, 'users', user.uid, 'tasks', task.id), {
          completedUnits: clampedUnits,
          isDone: false,
          status: 'partially_complete',
          ...(cleanMods ? { modules: cleanMods } : {}),
          updatedAt: serverTimestamp(),
        });
        const ratio =
          task.plannedUnits > 0 ? Math.min(1, Math.max(0.1, clampedUnits / task.plannedUnits)) : 0.5;
        void recordTaskExecutionLog({
          task,
          outcome: 'partial',
          eventId: `log_partial_${task.id}_u${clampedUnits}_${Math.floor(Date.now() / 1000)}`,
          actualDurationMinutes: Math.max(
            1,
            Math.round((task.estimatedMinutes || 30) * ratio)
          ),
          completedUnitsOverride: clampedUnits,
          note: `Partially completed ${clampedUnits}/${task.plannedUnits} ${task.unitLabel || 'units'}.`,
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });
        if (task.targetId !== 'general' && unitDelta !== 0) {
          const parentTarget = targets.find((t) => t.id === task.targetId);
          if (parentTarget) {
            const updatedTargetUnits = Math.min(
              parentTarget.totalUnits,
              Math.max(0, parentTarget.completedUnits + unitDelta)
            );
            await updateDoc(doc(db, 'users', user.uid, 'targets', parentTarget.id), {
              completedUnits: updatedTargetUnits,
              updatedAt: serverTimestamp(),
            });
            onWorkspaceChange?.({
              entityType: 'goal',
              entityId: parentTarget.id,
              action: 'upsert',
            });
          }
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, targets, onWorkspaceChange, recordTaskExecutionLog]
  );

  const splitTaskIntoSessions = useCallback(
    async (
      task: DailyTask,
      sessions: Array<{
        dayDate: string;
        scheduledTime: string;
        timeBlock?: TimeBlock;
        estimatedMinutes: number;
        plannedUnits: number;
        titleSuffix?: string;
        modules?: TaskModule[];
        status?: 'pending' | 'unscheduled';
      }>
    ) => {
      if (!user || sessions.length < 2) return;
      const ops: FirestoreBatchWriteOp[] = [];
      const first = sessions[0];
      const firstDate = first.dayDate.slice(0, 10);
      const firstTime = isValidHHMM(first.scheduledTime)
        ? first.scheduledTime
        : getTaskScheduledTime(task);
      const firstMods = sanitizeTaskModules(first.modules);
      const createdIds: string[] = [];
      const validTargetIds = new Set(targets.map((t) => t.id));
      const safeTargetId = sanitizeTaskTargetIdForFirestore(task.targetId, validTargetIds);
      const safeEnvId =
        task.environmentCategoryId && FIELD_LIMITS.ID_PATTERN.test(task.environmentCategoryId)
          ? task.environmentCategoryId.slice(0, 64)
          : undefined;
      const safeSubcat = task.subcategory?.trim().slice(0, 80);
      const safeUnitLabel =
        (task.unitLabel || '').trim().slice(0, FIELD_LIMITS.UNIT_LABEL_MAX) || 'units';

      const splitGroupId = task.splitGroupId || createDocId('spl');
      const totalParts = Math.min(50, sessions.length);

      ops.push({
        kind: 'update',
        ref: doc(db, 'users', user.uid, 'tasks', task.id),
        ruleLookups: 1,
        data: {
          title:
            (first.titleSuffix
              ? `${task.title} ${first.titleSuffix}`
              : `${task.title} (Part 1/${sessions.length})`
            )
              .trim()
              .slice(0, FIELD_LIMITS.TASK_TITLE_MAX) || 'Focus Session',
          dayDate: firstDate,
          monthKey: firstDate.slice(0, 7),
          scheduledTime: firstTime,
          timeBlock: first.timeBlock ?? inferTimeBlockFromHHMM(firstTime),
          estimatedMinutes: Math.min(720, Math.max(5, Math.round(first.estimatedMinutes))),
          plannedUnits: Math.min(10000, Math.max(0, Math.round(first.plannedUnits))),
          ...(firstMods ? { modules: firstMods } : {}),
          splitGroupId,
          partIndex: 1,
          partTotal: totalParts,
          parentTaskId: task.parentTaskId || task.id,
          scheduleRevision: Math.min(100000, Math.max(1, (task.scheduleRevision || 1) + 1)),
          updatedAt: serverTimestamp(),
        },
      });

      for (let i = 1; i < sessions.length; i++) {
        const s = sessions[i];
        const newId = createDocId('tsk');
        createdIds.push(newId);
        const sDate = s.dayDate.slice(0, 10);
        const sTime = isValidHHMM(s.scheduledTime) ? s.scheduledTime : firstTime;
        const sMods = sanitizeTaskModules(s.modules);
        ops.push({
          kind: 'set',
          ref: doc(db, 'users', user.uid, 'tasks', newId),
          ruleLookups: safeTargetId === 'general' ? 1 : 2,
          data: {
            ownerId: user.uid,
            targetId: safeTargetId,
            monthKey: sDate.slice(0, 7),
            dayDate: sDate,
            title:
              (s.titleSuffix
                ? `${task.title} ${s.titleSuffix}`
                : `${task.title} (Part ${i + 1}/${sessions.length})`
              )
                .trim()
                .slice(0, FIELD_LIMITS.TASK_TITLE_MAX) || 'Focus Session',
            category: task.category,
            ...(safeEnvId ? { environmentCategoryId: safeEnvId } : {}),
            ...(safeSubcat ? { subcategory: safeSubcat } : {}),
            plannedUnits: Math.min(10000, Math.max(0, Math.round(s.plannedUnits))),
            completedUnits: 0,
            unitLabel: safeUnitLabel,
            estimatedMinutes: Math.min(720, Math.max(5, Math.round(s.estimatedMinutes))),
            timeBlock: s.timeBlock ?? inferTimeBlockFromHHMM(sTime),
            scheduledTime: sTime,
            alarmEnabled: s.status !== 'unscheduled',
            isDone: false,
            status: s.status === 'unscheduled' ? 'unscheduled' : 'pending',
            scheduleRevision: 1,
            ...(task.priority ? { priority: task.priority } : {}),
            ...(task.dueDate && isValidDateStr(task.dueDate) ? { dueDate: task.dueDate } : {}),
            ...(task.energyRequirement ? { energyRequirement: task.energyRequirement } : {}),
            ...(task.description ? { description: task.description.slice(0, 600) } : {}),
            ...(task.notes ? { notes: task.notes.slice(0, 600) } : {}),
            ...(task.measurementUnit ? { measurementUnit: task.measurementUnit } : {}),
            ...(sMods ? { modules: sMods } : {}),
            isCustom: true,
            splitGroupId,
            partIndex: Math.min(50, i + 1),
            partTotal: totalParts,
            parentTaskId: task.parentTaskId || task.id,
            aiRationale: (task.aiRationale || 'Split session from parent task.').slice(
              0,
              FIELD_LIMITS.AI_RATIONALE_MAX
            ),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });
      }

      try {
        await commitLookupSafeBatches(ops);
        void recordTaskExecutionLog({
          task,
          outcome: 'split',
          eventId: `log_split_${task.id}_${splitGroupId}`,
          note: `Split into ${sessions.length} sequential sessions.`,
        });
        onWorkspaceChange?.({ entityType: 'task', entityId: task.id, action: 'upsert' });
        for (const cid of createdIds) {
          onWorkspaceChange?.({ entityType: 'task', entityId: cid, action: 'upsert' });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/tasks/${task.id}`);
      }
    },
    [user, targets, onWorkspaceChange, recordTaskExecutionLog]
  );

  const mergeCompatibleTasks = useCallback(
    async (primaryTask: DailyTask, secondaryTask: DailyTask) => {
      if (!user || primaryTask.id === secondaryTask.id) return;
      const combinedMinutes = Math.min(
        720,
        Math.max(5, Math.round((primaryTask.estimatedMinutes || 30) + (secondaryTask.estimatedMinutes || 30)))
      );
      const combinedPlanned = Math.min(
        10000,
        Math.max(0, Math.round((primaryTask.plannedUnits || 0) + (secondaryTask.plannedUnits || 0)))
      );
      const combinedCompleted = Math.min(
        combinedPlanned,
        Math.max(0, Math.round((primaryTask.completedUnits || 0) + (secondaryTask.completedUnits || 0)))
      );
      const mergedModules = sanitizeTaskModules([
        ...(primaryTask.modules ?? []),
        ...(secondaryTask.modules ?? []),
      ]);
      const mergedNotes = [primaryTask.notes, secondaryTask.notes]
        .filter((x): x is string => Boolean(x && x.trim()))
        .join(' | ')
        .slice(0, 600);

      const batch = writeBatch(db);
      batch.update(doc(db, 'users', user.uid, 'tasks', primaryTask.id), {
        estimatedMinutes: combinedMinutes,
        plannedUnits: combinedPlanned,
        completedUnits: combinedCompleted,
        ...(mergedNotes ? { notes: mergedNotes } : {}),
        ...(mergedModules && mergedModules.length > 0 ? { modules: mergedModules } : {}),
        ...(primaryTask.splitGroupId && primaryTask.splitGroupId === secondaryTask.splitGroupId
          ? {
              splitGroupId: deleteField(),
              partIndex: deleteField(),
              partTotal: deleteField(),
              parentTaskId: deleteField(),
            }
          : {}),
        scheduleRevision: Math.min(100000, Math.max(1, (primaryTask.scheduleRevision || 1) + 1)),
        updatedAt: serverTimestamp(),
      });
      batch.delete(doc(db, 'users', user.uid, 'tasks', secondaryTask.id));

      try {
        await batch.commit();
        onWorkspaceChange?.({ entityType: 'task', entityId: primaryTask.id, action: 'upsert' });
        onWorkspaceChange?.({ entityType: 'task', entityId: secondaryTask.id, action: 'archive' });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/tasks/${primaryTask.id}`);
      }
    },
    [user, onWorkspaceChange]
  );

  const swapTasks = useCallback(
    async (taskA: DailyTask, taskB: DailyTask) => {
      if (!user || taskA.id === taskB.id) return;
      const timeA = getTaskScheduledTime(taskA);
      const timeB = getTaskScheduledTime(taskB);
      const batch = writeBatch(db);

      batch.update(doc(db, 'users', user.uid, 'tasks', taskA.id), {
        dayDate: taskB.dayDate.slice(0, 10),
        monthKey: taskB.dayDate.slice(0, 7),
        scheduledTime: timeB,
        timeBlock: taskB.timeBlock || inferTimeBlockFromHHMM(timeB),
        status: taskA.status === 'unscheduled' ? 'pending' : (taskA.status || 'pending'),
        scheduleRevision: Math.min(100000, Math.max(1, (taskA.scheduleRevision || 1) + 1)),
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'users', user.uid, 'tasks', taskB.id), {
        dayDate: taskA.dayDate.slice(0, 10),
        monthKey: taskA.dayDate.slice(0, 7),
        scheduledTime: timeA,
        timeBlock: taskA.timeBlock || inferTimeBlockFromHHMM(timeA),
        status: taskB.status === 'unscheduled' ? 'pending' : (taskB.status || 'pending'),
        scheduleRevision: Math.min(100000, Math.max(1, (taskB.scheduleRevision || 1) + 1)),
        updatedAt: serverTimestamp(),
      });

      try {
        await batch.commit();
        onWorkspaceChange?.({ entityType: 'task', entityId: taskA.id, action: 'upsert' });
        onWorkspaceChange?.({ entityType: 'task', entityId: taskB.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/tasks`);
      }
    },
    [user, onWorkspaceChange]
  );

  const switchScheduledWithBacklog = useCallback(
    async (
      scheduledTask: DailyTask,
      backlogTask: DailyTask,
      displacedMove?: { dayDate: string; scheduledTime: string }
    ) => {
      if (!user || scheduledTask.id === backlogTask.id) return;
      const slotTime = getTaskScheduledTime(scheduledTask);
      const slotDate = scheduledTask.dayDate.slice(0, 10);
      const batch = writeBatch(db);

      // Incoming backlog task takes the exact slot of scheduledTask
      batch.update(doc(db, 'users', user.uid, 'tasks', backlogTask.id), {
        dayDate: slotDate,
        monthKey: slotDate.slice(0, 7),
        scheduledTime: slotTime,
        timeBlock: scheduledTask.timeBlock || inferTimeBlockFromHHMM(slotTime),
        status: 'pending',
        isDone: false,
        scheduleRevision: Math.min(100000, Math.max(1, (backlogTask.scheduleRevision || 1) + 1)),
        updatedAt: serverTimestamp(),
      });

      // Displaced scheduled task either moves to suggested date/slot OR cleanly moves to backlog (never deleted)
      if (displacedMove && isValidDateStr(displacedMove.dayDate) && isValidHHMM(displacedMove.scheduledTime)) {
        const dDate = displacedMove.dayDate.slice(0, 10);
        batch.update(doc(db, 'users', user.uid, 'tasks', scheduledTask.id), {
          dayDate: dDate,
          monthKey: dDate.slice(0, 7),
          scheduledTime: displacedMove.scheduledTime,
          timeBlock: inferTimeBlockFromHHMM(displacedMove.scheduledTime),
          status: scheduledTask.status === 'unscheduled' ? 'pending' : (scheduledTask.status || 'pending'),
          scheduleRevision: Math.min(100000, Math.max(1, (scheduledTask.scheduleRevision || 1) + 1)),
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.update(doc(db, 'users', user.uid, 'tasks', scheduledTask.id), {
          status: 'unscheduled',
          isDone: false,
          scheduleRevision: Math.min(100000, Math.max(1, (scheduledTask.scheduleRevision || 1) + 1)),
          updatedAt: serverTimestamp(),
        });
      }

      try {
        await batch.commit();
        onWorkspaceChange?.({ entityType: 'task', entityId: backlogTask.id, action: 'upsert' });
        onWorkspaceChange?.({ entityType: 'task', entityId: scheduledTask.id, action: 'upsert' });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/tasks`);
      }
    },
    [user, onWorkspaceChange]
  );

  const restoreTaskSnapshots = useCallback(
    async (snapshots: TaskUndoSnapshot[]) => {
      if (!user || snapshots.length === 0) return;
      const validTargetIds = new Set(targets.map((t) => t.id));
      const ops: FirestoreBatchWriteOp[] = [];
      for (const snap of snapshots) {
        const ref = doc(db, 'users', user.uid, 'tasks', snap.id);
        const cleanMods = sanitizeTaskModules(snap.modules);
        const cleanRec = sanitizeTaskRecurrence(snap.recurrence);
        const currentExists = tasks.some((t) => t.id === snap.id);
        const safeEnvId =
          snap.environmentCategoryId && FIELD_LIMITS.ID_PATTERN.test(snap.environmentCategoryId)
            ? snap.environmentCategoryId.slice(0, 64)
            : undefined;
        const safeSubcatId =
          snap.subcategoryId && FIELD_LIMITS.ID_PATTERN.test(snap.subcategoryId)
            ? snap.subcategoryId.slice(0, 64)
            : undefined;
        const safeSubcat =
          snap.subcategory !== undefined ? snap.subcategory.trim().slice(0, 80) : undefined;
        const safeTargetId = sanitizeTaskTargetIdForFirestore(snap.targetId, validTargetIds);
        const payload: Record<string, unknown> = {
          dayDate: snap.dayDate.slice(0, 10),
          monthKey: snap.monthKey.slice(0, 7),
          title: snap.title.trim().slice(0, FIELD_LIMITS.TASK_TITLE_MAX) || 'Focus Task',
          category: snap.category,
          plannedUnits: Math.min(10000, Math.max(0, Math.round(Number(snap.plannedUnits) || 0))),
          completedUnits: Math.min(10000, Math.max(0, Math.round(Number(snap.completedUnits) || 0))),
          unitLabel:
            (snap.unitLabel || '').trim().slice(0, FIELD_LIMITS.UNIT_LABEL_MAX) || 'units',
          estimatedMinutes: Math.min(
            720,
            Math.max(5, Math.round(Number(snap.estimatedMinutes) || 30))
          ),
          timeBlock: snap.timeBlock,
          ...(snap.scheduledTime && isValidHHMM(snap.scheduledTime)
            ? { scheduledTime: snap.scheduledTime }
            : {}),
          isDone: Boolean(snap.isDone),
          status: snap.status || (snap.isDone ? 'done' : 'pending'),
          scheduleRevision: Math.min(100000, Math.max(1, (snap.scheduleRevision || 1) + 1)),
          ...(safeEnvId ? { environmentCategoryId: safeEnvId } : {}),
          ...(safeSubcatId ? { subcategoryId: safeSubcatId } : {}),
          ...(safeSubcat !== undefined ? { subcategory: safeSubcat } : {}),
          ...(snap.priority ? { priority: snap.priority } : {}),
          ...(snap.dueDate && isValidDateStr(snap.dueDate) ? { dueDate: snap.dueDate } : {}),
          ...(snap.energyRequirement ? { energyRequirement: snap.energyRequirement } : {}),
          ...(snap.description !== undefined ? { description: snap.description.slice(0, 600) } : {}),
          ...(snap.notes !== undefined ? { notes: snap.notes.slice(0, 600) } : {}),
          ...(snap.measurementUnit ? { measurementUnit: snap.measurementUnit } : {}),
          ...(cleanRec ? { recurrence: cleanRec } : {}),
          ...(cleanMods ? { modules: cleanMods } : {}),
          updatedAt: serverTimestamp(),
        };
        if (currentExists) {
          ops.push({ kind: 'update', ref, data: payload, ruleLookups: 1 });
        } else {
          ops.push({
            kind: 'set',
            ref,
            ruleLookups: safeTargetId === 'general' ? 1 : 2,
            data: {
              ownerId: user.uid,
              targetId: safeTargetId,
              alarmEnabled: snap.alarmEnabled !== false,
              isCustom: Boolean(snap.isCustom),
              aiRationale: (snap.aiRationale || '').slice(0, FIELD_LIMITS.AI_RATIONALE_MAX),
              ...payload,
              createdAt: serverTimestamp(),
            },
          });
        }
      }
      try {
        await commitLookupSafeBatches(ops);
        for (const snap of snapshots) {
          onWorkspaceChange?.({ entityType: 'task', entityId: snap.id, action: 'upsert' });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/tasks`);
      }
    },
    [user, targets, tasks, onWorkspaceChange]
  );

  const createPlaceAlarm = useCallback(
    async (input: {
      linkedTaskId?: string;
      createTask?: {
        title: string;
        description?: string;
        category?: TargetCategory;
        priority?: TargetPriority;
        estimatedMinutes?: number;
        dayDate?: string;
        targetId?: string;
      };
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
      selectedDays: number[];
      active?: boolean;
      taskCompletionBehavior: PlaceAlarmCompletionBehavior;
      notificationCooldown?: number;
      timezone?: string;
    }): Promise<{ alarmId: string; linkedTaskId?: string } | null> => {
      if (!user) return null;
      const alarmId = createDocId('pal');
      const batch = writeBatch(db);
      let resolvedTaskId =
        input.linkedTaskId && FIELD_LIMITS.ID_PATTERN.test(input.linkedTaskId)
          ? input.linkedTaskId
          : undefined;

      if (!resolvedTaskId && input.createTask) {
        const taskId = createDocId('tsk');
        resolvedTaskId = taskId;
        const tz = input.timezone || PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE;
        const dayDate = input.createTask.dayDate || getTodayDateInTimeZone(tz);
        const taskRef = doc(db, 'users', user.uid, 'tasks', taskId);
        const validTargetIds = new Set(targets.map((t) => t.id));
        batch.set(taskRef, {
          ownerId: user.uid,
          targetId: sanitizeTaskTargetIdForFirestore(input.createTask.targetId, validTargetIds),
          monthKey: dayDate.slice(0, 7),
          dayDate: dayDate.slice(0, 10),
          title:
            input.createTask.title.trim().slice(0, FIELD_LIMITS.TASK_TITLE_MAX) || 'Place Reminder',
          ...(input.createTask.description?.trim()
            ? { description: input.createTask.description.trim().slice(0, 600) }
            : {}),
          category: input.createTask.category || 'personal',
          priority: input.createTask.priority || 'medium',
          plannedUnits: 1,
          completedUnits: 0,
          unitLabel: 'task',
          estimatedMinutes: Math.min(
            720,
            Math.max(5, Math.round(input.createTask.estimatedMinutes || 30))
          ),
          timeBlock: 'anytime',
          alarmEnabled: false,
          isDone: false,
          status: 'pending',
          scheduleRevision: 1,
          isCustom: true,
          aiRationale: 'Linked to a PaceFlow Place Alarm geofence reminder.',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      const alarmRef = doc(db, 'users', user.uid, 'placeAlarms', alarmId);
      batch.set(alarmRef, {
        alarmId,
        userId: user.uid,
        ...(resolvedTaskId ? { linkedTaskId: resolvedTaskId } : {}),
        title: input.title.trim().slice(0, PLACE_ALARM_LIMITS.TITLE_MAX),
        ...(input.description?.trim()
          ? { description: input.description.trim().slice(0, PLACE_ALARM_LIMITS.DESCRIPTION_MAX) }
          : {}),
        locationName: input.locationName.trim().slice(0, PLACE_ALARM_LIMITS.LOCATION_NAME_MAX),
        ...(input.formattedAddress?.trim()
          ? {
              formattedAddress: input.formattedAddress
                .trim()
                .slice(0, PLACE_ALARM_LIMITS.FORMATTED_ADDRESS_MAX),
            }
          : {}),
        ...(input.placeId?.trim() ? { placeId: input.placeId.trim().slice(0, 200) } : {}),
        latitude: Number(input.latitude),
        longitude: Number(input.longitude),
        radiusMeters: clampRadiusMeters(input.radiusMeters),
        triggerType: input.triggerType,
        repeatMode: input.repeatMode,
        selectedDays: Array.from(
          new Set((input.selectedDays ?? []).filter((d) => d >= 0 && d <= 6))
        ).sort((a, b) => a - b),
        active: input.active ?? true,
        taskCompletionBehavior: input.taskCompletionBehavior,
        lastPresenceState: 'unknown',
        notificationCooldown: clampCooldownSeconds(
          input.notificationCooldown ?? PLACE_ALARM_LIMITS.DEFAULT_COOLDOWN_SECONDS
        ),
        timezone: (input.timezone || PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE).trim(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      try {
        await batch.commit();
        if (resolvedTaskId && !input.linkedTaskId) {
          onWorkspaceChange?.({ entityType: 'task', entityId: resolvedTaskId, action: 'upsert' });
        }
        return { alarmId, linkedTaskId: resolvedTaskId };
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `users/${user.uid}/placeAlarms/${alarmId}`);
        return null;
      }
    },
    [user, targets, onWorkspaceChange]
  );

  const updatePlaceAlarm = useCallback(
    async (
      alarmId: string,
      patch: Partial<{
        linkedTaskId: string;
        title: string;
        description: string;
        locationName: string;
        formattedAddress: string;
        placeId: string;
        latitude: number;
        longitude: number;
        radiusMeters: number;
        triggerType: PlaceAlarmTriggerType;
        repeatMode: PlaceAlarmRepeatMode;
        selectedDays: number[];
        active: boolean;
        taskCompletionBehavior: PlaceAlarmCompletionBehavior;
        notificationCooldown: number;
        timezone: string;
      }>
    ) => {
      if (!user) return;
      const payload: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };
      if (patch.linkedTaskId && FIELD_LIMITS.ID_PATTERN.test(patch.linkedTaskId)) {
        payload.linkedTaskId = patch.linkedTaskId;
      }
      if (patch.title !== undefined) {
        payload.title = patch.title.trim().slice(0, PLACE_ALARM_LIMITS.TITLE_MAX);
      }
      if (patch.description !== undefined) {
        payload.description = patch.description.trim().slice(0, PLACE_ALARM_LIMITS.DESCRIPTION_MAX);
      }
      if (patch.locationName !== undefined) {
        payload.locationName = patch.locationName.trim().slice(0, PLACE_ALARM_LIMITS.LOCATION_NAME_MAX);
      }
      if (patch.formattedAddress !== undefined) {
        payload.formattedAddress = patch.formattedAddress
          .trim()
          .slice(0, PLACE_ALARM_LIMITS.FORMATTED_ADDRESS_MAX);
      }
      if (patch.placeId !== undefined) {
        payload.placeId = patch.placeId.trim().slice(0, 200);
      }
      if (patch.latitude !== undefined) payload.latitude = Number(patch.latitude);
      if (patch.longitude !== undefined) payload.longitude = Number(patch.longitude);
      if (patch.radiusMeters !== undefined) payload.radiusMeters = clampRadiusMeters(patch.radiusMeters);
      if (patch.triggerType !== undefined) payload.triggerType = patch.triggerType;
      if (patch.repeatMode !== undefined) payload.repeatMode = patch.repeatMode;
      if (patch.selectedDays !== undefined) {
        payload.selectedDays = Array.from(
          new Set(patch.selectedDays.filter((d) => d >= 0 && d <= 6))
        ).sort((a, b) => a - b);
      }
      if (patch.active !== undefined) payload.active = Boolean(patch.active);
      if (patch.taskCompletionBehavior !== undefined) {
        payload.taskCompletionBehavior = patch.taskCompletionBehavior;
      }
      if (patch.notificationCooldown !== undefined) {
        payload.notificationCooldown = clampCooldownSeconds(patch.notificationCooldown);
      }
      if (patch.timezone !== undefined) payload.timezone = patch.timezone.trim();

      try {
        await updateDoc(doc(db, 'users', user.uid, 'placeAlarms', alarmId), payload);
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/placeAlarms/${alarmId}`);
      }
    },
    [user]
  );

  const togglePlaceAlarmActive = useCallback(
    async (alarmId: string, active: boolean) => {
      if (!user) return;
      try {
        await updateDoc(doc(db, 'users', user.uid, 'placeAlarms', alarmId), {
          active: Boolean(active),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/placeAlarms/${alarmId}`);
      }
    },
    [user]
  );

  const snoozePlaceAlarm = useCallback(
    async (alarmId: string, minutes: number) => {
      if (!user) return;
      const snoozedUntilIso = new Date(Date.now() + minutes * 60 * 1000).toISOString();
      const snoozeKey = `${alarmId}:snooze:${snoozedUntilIso.slice(0, 16)}`;
      try {
        await updateDoc(doc(db, 'users', user.uid, 'placeAlarms', alarmId), {
          snoozedUntilIso,
          snoozeKey,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}/placeAlarms/${alarmId}`);
      }
    },
    [user]
  );

  const deletePlaceAlarm = useCallback(
    async (alarmId: string) => {
      if (!user) return;
      const ops: FirestoreBatchWriteOp[] = [
        {
          kind: 'delete',
          ref: doc(db, 'users', user.uid, 'placeAlarms', alarmId),
          ruleLookups: 1,
        },
      ];
      for (const ev of placeAlarmEvents.filter((e) => e.alarmId === alarmId)) {
        ops.push({
          kind: 'delete',
          ref: doc(db, 'users', user.uid, 'placeAlarmEvents', ev.id),
          ruleLookups: 1,
        });
      }
      try {
        await commitLookupSafeBatches(ops);
        void deletePlaceAlarmOnServer(alarmId).catch(() => undefined);
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `users/${user.uid}/placeAlarms/${alarmId}`);
      }
    },
    [user, placeAlarmEvents]
  );

  const persistPlaceAlarmEvaluation = useCallback(
    async (evaluation: GeofenceEvaluationResult, deliveredPush = false) => {
      if (!user || evaluation.rejectedReading) return;
      const ops: FirestoreBatchWriteOp[] = [];
      const triggeredIds = new Set(evaluation.triggeredItems.map((i) => i.alarm.id));

      for (const alarm of placeAlarms) {
        const nextPresence = evaluation.nextPresenceByAlarmId[alarm.id];
        if (!triggeredIds.has(alarm.id) && nextPresence && nextPresence !== alarm.lastPresenceState) {
          ops.push({
            kind: 'update',
            ref: doc(db, 'users', user.uid, 'placeAlarms', alarm.id),
            ruleLookups: 1,
            data: {
              lastPresenceState: nextPresence,
              updatedAt: serverTimestamp(),
            },
          });
        }
      }

      for (const item of evaluation.triggeredItems) {
        const matchedGroup = evaluation.groupedTriggers.find((g) =>
          g.items.some((gi) => gi.alarm.id === item.alarm.id)
        );
        const eventId = `pev_${item.alarm.id.slice(-10)}_${item.transition}_${evaluation.occurredAtIso
          .slice(0, 16)
          .replace(/[^0-9]/g, '')}`;
        if (!placeAlarmEvents.some((e) => e.id === eventId)) {
          ops.push({
            kind: 'set',
            ref: doc(db, 'users', user.uid, 'placeAlarmEvents', eventId),
            ruleLookups: 1,
            data: {
              alarmId: item.alarm.id,
              userId: user.uid,
              ...(item.alarm.linkedTaskId ? { linkedTaskId: item.alarm.linkedTaskId } : {}),
              alarmTitle: item.displayTitle.slice(0, PLACE_ALARM_LIMITS.TITLE_MAX),
              locationName: item.alarm.locationName.slice(0, PLACE_ALARM_LIMITS.LOCATION_NAME_MAX),
              transition: item.transition,
              distanceMeters: Math.max(0, Math.round(item.distanceMeters)),
              accuracyMeters: Math.max(0, Math.round(item.accuracyMeters)),
              occurredAtIso: evaluation.occurredAtIso,
              deliveredPush,
              ...(matchedGroup ? { groupKey: matchedGroup.groupKey.slice(0, 128) } : {}),
              createdAt: serverTimestamp(),
            },
          });
        }

        ops.push({
          kind: 'update',
          ref: doc(db, 'users', user.uid, 'placeAlarms', item.alarm.id),
          ruleLookups: 1,
          data: {
            lastPresenceState: evaluation.nextPresenceByAlarmId[item.alarm.id],
            lastTriggeredAtIso: evaluation.occurredAtIso,
            lastTriggeredLocation: {
              locationName: item.alarm.locationName.slice(0, PLACE_ALARM_LIMITS.LOCATION_NAME_MAX),
              distanceMeters: Math.max(0, Math.round(item.distanceMeters)),
              eventType: item.transition,
            },
            ...(item.shouldDisableAfterTrigger ? { active: false } : {}),
            updatedAt: serverTimestamp(),
          },
        });
      }

      if (ops.length > 0) {
        try {
          await commitLookupSafeBatches(ops);
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/placeAlarms`);
        }
      }
    },
    [user, placeAlarms, placeAlarmEvents]
  );

  // Phase 3 & 4: Daily Reviews + Adaptive Performance Profile + Scheduling Feedback
  const saveDailyReview = useCallback(
    async (input: {
      reviewDate: string;
      energyEnd: EnergyLevel;
      focusRating: number;
      wins: string;
      blockers: string;
      notes: string;
    }) => {
      if (!user || !isValidDateStr(input.reviewDate)) return;
      const reviewDate = input.reviewDate.slice(0, 10);
      const stats = computeDailyReviewSummaryStats({
        tasks,
        dayDate: reviewDate,
        logs: taskExecutionLogs,
      });
      const existing = dailyReviews.find((r) => r.reviewDate === reviewDate);
      const nowIso = new Date().toISOString();
      const ref = doc(db, 'users', user.uid, 'dailyReviews', reviewDate);

      try {
        if (existing) {
          await updateDoc(ref, {
            completionScore: stats.completionScore,
            energyEnd: input.energyEnd,
            focusRating: Math.min(5, Math.max(1, Math.round(input.focusRating || 3))),
            wins: input.wins.trim().slice(0, 800),
            blockers: input.blockers.trim().slice(0, 800),
            notes: input.notes.trim().slice(0, 1200),
            plannedMinutes: Math.min(10000, stats.plannedMinutes),
            completedMinutes: Math.min(10000, stats.completedMinutes),
            plannedTasksCount: Math.min(200, stats.plannedTasksCount),
            completedTasksCount: Math.min(200, stats.completedTasksCount),
            updatedAtIso: nowIso,
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(ref, {
            ownerId: user.uid,
            reviewDate,
            completionScore: stats.completionScore,
            energyEnd: input.energyEnd,
            focusRating: Math.min(5, Math.max(1, Math.round(input.focusRating || 3))),
            wins: input.wins.trim().slice(0, 800),
            blockers: input.blockers.trim().slice(0, 800),
            notes: input.notes.trim().slice(0, 1200),
            plannedMinutes: Math.min(10000, stats.plannedMinutes),
            completedMinutes: Math.min(10000, stats.completedMinutes),
            plannedTasksCount: Math.min(200, stats.plannedTasksCount),
            completedTasksCount: Math.min(200, stats.completedTasksCount),
            createdAtIso: nowIso,
            updatedAtIso: nowIso,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      } catch (err) {
        handleFirestoreError(
          err,
          existing ? OperationType.UPDATE : OperationType.CREATE,
          `users/${user.uid}/dailyReviews/${reviewDate}`
        );
      }
    },
    [user, tasks, taskExecutionLogs, dailyReviews]
  );

  const persistComputedPerformanceProfile = useCallback(
    async (nextProfile: PerformanceProfile) => {
      if (!user) return;
      const ref = doc(db, 'users', user.uid, 'performanceProfiles', 'default');
      const payload: Record<string, unknown> = {
        sampleSize: Math.min(100000, nextProfile.sampleSize),
        completedSampleSize: Math.min(100000, nextProfile.completedSampleSize),
        outlierExcludedCount: Math.min(100000, nextProfile.outlierExcludedCount),
        confidenceStage: nextProfile.confidenceStage,
        overallDurationMultiplier: nextProfile.overallDurationMultiplier,
        preferredSessionMinutes: Math.min(240, Math.max(10, nextProfile.preferredSessionMinutes)),
        breakCadenceMinutes: Math.min(60, Math.max(0, nextProfile.breakCadenceMinutes)),
        ...(nextProfile.bestTimeWindow ? { bestTimeWindow: nextProfile.bestTimeWindow } : {}),
        categoryMetrics: nextProfile.categoryMetrics,
        windowMetrics: nextProfile.windowMetrics.slice(0, 6),
        disabledCategories: nextProfile.disabledCategories.slice(0, 6),
        explanations: nextProfile.explanations.slice(0, 20),
        lastComputedAtIso: nextProfile.lastComputedAtIso,
        ...(nextProfile.resetAtIso ? { resetAtIso: nextProfile.resetAtIso } : {}),
        updatedAt: serverTimestamp(),
      };

      try {
        if (profileDocExistsRef.current || storedPerformanceProfile) {
          await updateDoc(ref, payload);
        } else {
          await setDoc(ref, {
            ownerId: user.uid,
            ...payload,
            createdAt: serverTimestamp(),
          });
          profileDocExistsRef.current = true;
        }
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.WRITE,
          `users/${user.uid}/performanceProfiles/default`
        );
      }
    },
    [user, storedPerformanceProfile]
  );

  const recomputeAndSavePerformanceProfile = useCallback(
    async (overrides?: {
      disabledCategories?: TargetCategory[];
      resetAtIso?: string;
      extraFeedback?: SchedulingFeedback[];
    }) => {
      if (!user) return null;
      const computed = computePerformanceProfile({
        ownerId: user.uid,
        logs: taskExecutionLogs,
        feedback: overrides?.extraFeedback
          ? [...schedulingFeedback, ...overrides.extraFeedback]
          : schedulingFeedback,
        disabledCategories:
          overrides?.disabledCategories ?? storedPerformanceProfile?.disabledCategories ?? [],
        resetAtIso: overrides?.resetAtIso ?? storedPerformanceProfile?.resetAtIso,
        timeZone: DEFAULT_USER_TIMEZONE,
      });
      await persistComputedPerformanceProfile(computed);
      return computed;
    },
    [
      user,
      taskExecutionLogs,
      schedulingFeedback,
      storedPerformanceProfile,
      persistComputedPerformanceProfile,
    ]
  );

  const toggleAdaptiveCategory = useCallback(
    async (category: TargetCategory, disabled: boolean) => {
      if (!user) return;
      const currentDisabled = storedPerformanceProfile?.disabledCategories ?? [];
      const nextDisabled = disabled
        ? Array.from(new Set([...currentDisabled, category]))
        : currentDisabled.filter((c) => c !== category);
      const fbId = createDocId('fdb');
      const nowIso = new Date().toISOString();
      const newFb: SchedulingFeedback = {
        id: fbId,
        ownerId: user.uid,
        feedbackType: 'category_toggle',
        category,
        reason: disabled
          ? `Disabled adaptive learning for ${category}.`
          : `Re-enabled adaptive learning for ${category}.`,
        createdAtIso: nowIso,
      };
      try {
        await setDoc(doc(db, 'users', user.uid, 'schedulingFeedback', fbId), {
          ownerId: user.uid,
          feedbackType: newFb.feedbackType,
          category,
          reason: newFb.reason,
          createdAtIso: nowIso,
          createdAt: serverTimestamp(),
        });
        await recomputeAndSavePerformanceProfile({
          disabledCategories: nextDisabled,
          extraFeedback: [newFb],
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/schedulingFeedback/${fbId}`);
      }
    },
    [user, storedPerformanceProfile, recomputeAndSavePerformanceProfile]
  );

  const submitSchedulingFeedback = useCallback(
    async (input: {
      feedbackType: 'duration_override' | 'window_preference';
      category?: TargetCategory;
      targetMultiplier?: number;
      preferredWindow?: TimeWindowKey;
      reason: string;
    }) => {
      if (!user) return;
      const fbId = createDocId('fdb');
      const nowIso = new Date().toISOString();
      const safeMultiplier =
        typeof input.targetMultiplier === 'number'
          ? Math.min(1.35, Math.max(0.75, Number(input.targetMultiplier.toFixed(2))))
          : undefined;
      const newFb: SchedulingFeedback = {
        id: fbId,
        ownerId: user.uid,
        feedbackType: input.feedbackType,
        ...(input.category ? { category: input.category } : {}),
        ...(safeMultiplier !== undefined ? { targetMultiplier: safeMultiplier } : {}),
        ...(input.preferredWindow ? { preferredWindow: input.preferredWindow } : {}),
        reason: (input.reason || 'User calibration adjustment').trim().slice(0, 240),
        createdAtIso: nowIso,
      };
      try {
        await setDoc(doc(db, 'users', user.uid, 'schedulingFeedback', fbId), {
          ownerId: user.uid,
          feedbackType: newFb.feedbackType,
          ...(newFb.category ? { category: newFb.category } : {}),
          ...(newFb.targetMultiplier !== undefined
            ? { targetMultiplier: newFb.targetMultiplier }
            : {}),
          ...(newFb.preferredWindow ? { preferredWindow: newFb.preferredWindow } : {}),
          reason: newFb.reason,
          createdAtIso: nowIso,
          createdAt: serverTimestamp(),
        });
        await recomputeAndSavePerformanceProfile({ extraFeedback: [newFb] });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/schedulingFeedback/${fbId}`);
      }
    },
    [user, recomputeAndSavePerformanceProfile]
  );

  const resetPerformanceProfile = useCallback(
    async (reason = 'User reset adaptive learning weights while preserving raw execution history.') => {
      if (!user) return;
      const fbId = createDocId('fdb');
      const nowIso = new Date().toISOString();
      const resetFb: SchedulingFeedback = {
        id: fbId,
        ownerId: user.uid,
        feedbackType: 'reset',
        reason: reason.trim().slice(0, 240),
        createdAtIso: nowIso,
      };
      try {
        await setDoc(doc(db, 'users', user.uid, 'schedulingFeedback', fbId), {
          ownerId: user.uid,
          feedbackType: 'reset',
          reason: resetFb.reason,
          createdAtIso: nowIso,
          createdAt: serverTimestamp(),
        });
        await recomputeAndSavePerformanceProfile({
          resetAtIso: nowIso,
          extraFeedback: [resetFb],
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}/schedulingFeedback/${fbId}`);
      }
    },
    [user, recomputeAndSavePerformanceProfile]
  );

  const recordPeriodSnapshot = useCallback(
    async (input: {
      periodKey: string;
      periodType: 'weekly' | 'monthly';
      sampleSize: number;
      completionRate: number;
      overallDurationRatio: number;
      confidenceStage: ConfidenceStage;
      summaryNote: string;
    }) => {
      if (!user) return;
      const snapId = createDocId('snp');
      const nowIso = new Date().toISOString();
      try {
        await setDoc(doc(db, 'users', user.uid, 'performanceSnapshots', snapId), {
          ownerId: user.uid,
          periodKey: input.periodKey.slice(0, 32),
          periodType: input.periodType,
          sampleSize: Math.min(100000, Math.max(0, Math.round(input.sampleSize))),
          completionRate: Math.min(1, Math.max(0, Number(input.completionRate.toFixed(3)))),
          overallDurationRatio: Math.min(
            5,
            Math.max(0, Number(input.overallDurationRatio.toFixed(3)))
          ),
          confidenceStage: input.confidenceStage,
          summaryNote: input.summaryNote.trim().slice(0, 400),
          createdAtIso: nowIso,
          createdAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.CREATE,
          `users/${user.uid}/performanceSnapshots/${snapId}`
        );
      }
    },
    [user]
  );

  const saveAIProviderSettings = useCallback(
    async (nextPrefs: Omit<AIProviderPreferences, 'ownerId'>) => {
      if (!user) return;
      const ref = doc(db, 'users', user.uid, 'aiSettings', 'default');
      const cleanFallbacks = Array.from(
        new Set(
          (nextPrefs.fallbackModels || [])
            .map((m) => String(m || '').trim().slice(0, 80))
            .filter((m) => m.length > 0 && m !== nextPrefs.primaryModel)
        )
      ).slice(0, 5);

      const payload: Record<string, unknown> = {
        distributionMode: nextPrefs.distributionMode === 'ai' ? 'ai' : 'manual',
        planningMode:
          nextPrefs.planningMode === 'chatgpt' || nextPrefs.planningMode === 'manual'
            ? nextPrefs.planningMode
            : 'gemini',
        selectedProvider: nextPrefs.selectedProvider === 'openai' ? 'openai' : 'gemini',
        primaryModel: (nextPrefs.primaryModel || 'gemini-4-hydrogen').trim().slice(0, 80),
        fallbackModels: cleanFallbacks,
        connectionStatus:
          nextPrefs.connectionStatus === 'connected' ||
          nextPrefs.connectionStatus === 'unavailable' ||
          nextPrefs.connectionStatus === 'error'
            ? nextPrefs.connectionStatus
            : 'untested',
        ...(nextPrefs.lastTestedAtIso
          ? { lastTestedAtIso: nextPrefs.lastTestedAtIso.slice(0, 64) }
          : {}),
        ...(nextPrefs.lastTestMessage
          ? { lastTestMessage: nextPrefs.lastTestMessage.slice(0, 300) }
          : {}),
        ...(nextPrefs.lastSuccessfulDistributionMode === 'manual' ||
        nextPrefs.lastSuccessfulDistributionMode === 'ai'
          ? { lastSuccessfulDistributionMode: nextPrefs.lastSuccessfulDistributionMode }
          : {}),
        ...(nextPrefs.lastDistributionStatus === 'idle' ||
        nextPrefs.lastDistributionStatus === 'succeeded' ||
        nextPrefs.lastDistributionStatus === 'failed'
          ? { lastDistributionStatus: nextPrefs.lastDistributionStatus }
          : {}),
        ...(nextPrefs.lastDistributionAtIso
          ? { lastDistributionAtIso: nextPrefs.lastDistributionAtIso.slice(0, 64) }
          : {}),
        ...(nextPrefs.lastDistributionMessage
          ? { lastDistributionMessage: nextPrefs.lastDistributionMessage.slice(0, 300) }
          : {}),
        updatedAt: serverTimestamp(),
      };

      try {
        if (aiSettingsDocExistsRef.current) {
          await updateDoc(ref, payload);
        } else {
          await setDoc(ref, {
            ownerId: user.uid,
            ...payload,
          });
        }
      } catch (err) {
        handleFirestoreError(
          err,
          aiSettingsDocExistsRef.current ? OperationType.UPDATE : OperationType.CREATE,
          `users/${user.uid}/aiSettings/default`
        );
      }
    },
    [user]
  );

  return {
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
    taskSessions,
    placeAlarms,
    placeAlarmEvents,
    taskExecutionLogs,
    dailyReviews,
    storedPerformanceProfile,
    performanceSnapshots,
    schedulingFeedback,
    aiProviderSettings,
    loadingData,
    dataError,
    updateCapacitySettings,
    updateAlarmSettings,
    updateLanguagePreference,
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
    pauseTaskSession,
    resumeTaskSession,
    markTaskMissed,
    toggleTaskDone,
    rescheduleTask,
    rescheduleTaskWithSlot,
    reorderTasks,
    deleteTask,
    saveDistributedPlan,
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
    saveAIProviderSettings,
  };
}
