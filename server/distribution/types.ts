import type { PerformanceProfile } from '../../shared/adaptiveLearning.ts';
import type {
  AvailabilitySource,
  CapacityBusyBlockInput,
  CapacityMode,
  DayCapacityComputation,
  DayCapacityStatus,
  RecurringWeekdayAvailability,
} from '../../shared/capacityEngine.ts';
import type {
  BlockedTimeWindow,
  ClassRoutine,
  ClassScheduleException,
  EffectiveClassSession,
  WeekdayNumber,
} from '../../shared/classRoutine.ts';
import type { EnvironmentCategory } from '../../shared/environments.ts';
import type { SubcategoryEntity } from '../../shared/recurrenceEngine.ts';
import type {
  ConflictReasonCode,
  PreferenceSource,
  SchedulingConflictDiagnostic,
  SchedulingPreferences,
  StandardConflictConditionCode,
  TaskScheduleExplanation,
} from '../../shared/schedulingPreferences.ts';
import type { SleepOverride, SleepScheduleDay } from '../../shared/sleepSchedule.ts';
import type {
  AIDistributedTaskDraft,
  DailyCapacityBreakdown,
  DistributionMode,
  EnergyLevel,
  EnergyRequirement,
  GenerationMethod,
  MonthlyTarget,
  PreferredTimeOfDay,
  RebalanceSummary,
  ScheduleAccountingSummary,
  TargetCategory,
  TargetPriority,
  TaskExecutionStatus,
  TaskFlexibility,
  TaskModule,
  TaskRecurrence,
  TimeBlock,
  UnscheduledTaskItem,
  WeeklyBalanceSummary,
} from '../../src/types.ts';
import type { AIExecutionMeta, AIProviderId } from '../ai/types.ts';

export type EnginePriority = TargetPriority; // 'critical' | 'high' | 'medium' | 'low'

export interface DistributionTargetInput {
  id: string;
  monthKey?: string;
  title: string;
  description?: string;
  category: TargetCategory;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  unitLabel: string;
  totalUnits: number;
  completedUnits: number;
  priority: TargetPriority | string;
  startDate?: string;
  dueDate?: string;
  energyRequirement?: EnergyRequirement;
  difficultyLevel?: MonthlyTarget['difficultyLevel'];
  selectedDays?: number[];
  additionalContext?: string;
  schedulingPreferences?: SchedulingPreferences;
  paused?: boolean;
  notes?: string;
  estimatedMinutesPerUnit?: number;
  defaultSessionMinutes?: number;
  splittable?: boolean;
}

export interface DistributionTaskInput {
  id: string;
  targetId: string;
  monthKey?: string;
  dayDate: string;
  title: string;
  category: TargetCategory;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  plannedUnits: number;
  completedUnits?: number;
  unitLabel: string;
  estimatedMinutes: number;
  timeBlock: TimeBlock | string;
  scheduledTime?: string;
  isDone: boolean;
  status?: TaskExecutionStatus | string;
  locked?: boolean;
  priority?: TargetPriority | string;
  dueDate?: string;
  dependsOnTaskIds?: string[];
  energyRequirement?: EnergyRequirement;
  preferredTimeOfDay?: PreferredTimeOfDay;
  flexibility?: TaskFlexibility;
  schedulingPreferences?: SchedulingPreferences;
  splittable?: boolean;
  recurrence?: TaskRecurrence;
  modules?: TaskModule[];
  splitGroupId?: string;
  partIndex?: number;
  partTotal?: number;
  parentTaskId?: string;
  aiRationale?: string;
  scheduleRevision?: number;
}

export interface AICandidateTaskProposal {
  targetId: string;
  title: string;
  plannedUnits: number;
  unitLabel: string;
  estimatedMinutes: number;
  dependsOnIndices?: number[];
  rationale: string;
  splittable?: boolean;
}

export interface AIProposalAdapterResult {
  proposalsByTargetId: Map<string, AICandidateTaskProposal[]>;
  strategySummary?: string;
  weeklyPacingNote?: string;
  aiMeta?: AIExecutionMeta;
  usedFallbackToManual: boolean;
  warnings: string[];
}

export interface DistributionEngineRequest {
  horizon: 'today' | 'week' | 'month' | 'custom';
  mode: 'plan' | 'rebalance';
  distributionMode: DistributionMode;
  todayDate: string;
  monthKey?: string;
  datesToPlan: string[];
  timeZone?: string;
  energyLevel?: EnergyLevel;
  situationNote?: string;
  availabilityMode?: CapacityMode;
  /** Minutes of `todayDate` that have already passed; nothing is planned in them. */
  elapsedTodayMinutes?: number;
  availableMinutes?: number | null;
  weekendMinutes?: number | null;
  weekendDays?: WeekdayNumber[];
  dailyAvailabilityOverrides?: Record<string, number>;
  recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
  recoveryBufferMinutes?: number;
  targets: DistributionTargetInput[];
  existingTasks?: DistributionTaskInput[];
  /** `false`: tasks waiting in the backlog stay there. */
  includeBacklog?: boolean;
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  classSessions?: EffectiveClassSession[];
  externalBusyBlocks?: CapacityBusyBlockInput[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  performanceProfile?: PerformanceProfile | null;
  preferredProvider?: AIProviderId;
  preferredModel?: string;
  aiProposalsOverride?: AICandidateTaskProposal[];
  unlimitedHorizon?: boolean;
  maxHorizonDays?: number;
  horizonChunkDays?: number;
}

export interface NormalizedWorkItem {
  /** Recurring work in session-count units (days, sessions): never schedule more days than units remain. */
  maxOccurrences?: number;
  /** Recurring work in amounts (pages, campaigns): what is left. Sessions after that carry 0 units. */
  unitsLeft?: number;
  /** Recurring target: days that already have a session (done, locked, running or skipped). */
  skipDates?: string[];
  /** Recurring target: the old task whose details the new session of that day keeps. */
  sourceTaskIdByDate?: Record<string, string>;
  /** One session that belongs on this day; it moves only when the day has no room. */
  pinnedDate?: string;
  /**
   * The day that a task of its own already has. It keeps this day and its time while there is room;
   * an appointment (a fixed time) never goes to another day.
   */
  ownDay?: string;
  /** Generated by spreading a target's work up to its target date. */
  isPacedSession?: boolean;
  workKey: string;
  sourceKind: 'existing_task' | 'target_work' | 'ai_proposal';
  sourceTaskId?: string;
  parentTaskId?: string;
  targetId: string;
  monthKey: string;
  title: string;
  category: TargetCategory;
  environmentCategoryId: string;
  subcategoryId?: string;
  subcategory?: string;
  matchedCategory?: EnvironmentCategory;
  matchedSubcategory?: SubcategoryEntity;
  environmentArchived: boolean;
  priority: EnginePriority;
  isRegularMust: boolean;
  isOneTime: boolean;
  isRecurring: boolean;
  isFixedTime: boolean;
  remainingMinutes: number;
  originalEstimatedMinutes: number;
  alreadyCompletedMinutes: number;
  plannedUnits: number;
  preservedCompletedUnits: number;
  unitLabel: string;
  startDate?: string;
  dueDate?: string;
  dependsOnWorkKeys: string[];
  effectivePrefs: SchedulingPreferences;
  provenance: PreferenceSource;
  splittable: boolean;
  explicitMinSessionMinutes?: number;
  explicitMaxSessionMinutes?: number;
  minSessionMinutes: number;
  maxSessionMinutes: number;
  requiredBreakMinutes: number;
  maxSessionsPerDay: number;
  energyRequirement?: EnergyRequirement;
  taskRecurrence?: TaskRecurrence;
  existingDayDate?: string;
  existingScheduledTime?: string;
  aiRationale: string;
  stableOrderIndex: number;
}

export interface NormalizationResult {
  workItems: NormalizedWorkItem[];
  preservedCompletedTasks: DistributionTaskInput[];
  preservedLockedTasks: DistributionTaskInput[];
  preservedInProgressTasks: DistributionTaskInput[];
  replacedTaskIds: string[];
  completedSourceIds: Set<string>;
  normalizationWarnings: string[];
}

export interface MandatoryOccurrence {
  occurrenceKey: string;
  workKey: string;
  dayDate: string;
  item: NormalizedWorkItem;
  estimatedMinutes: number;
  plannedUnits: number;
  reason: string;
}

export interface FlexibleWorkItem {
  item: NormalizedWorkItem;
  eligibleDates: string[];
  rejectionReasons: Array<{ dayDate: string; reasonCode: ConflictReasonCode; reason: string }>;
}

export interface IneligibleWorkDiagnostic {
  workKey: string;
  sourceTaskId?: string;
  targetId: string;
  title: string;
  dayDate?: string;
  priority: EnginePriority;
  estimatedMinutes: number;
  plannedUnits: number;
  unitLabel: string;
  dueDate?: string;
  reasonCode: ConflictReasonCode;
  reason: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
}

export interface RecurrenceResolutionResult {
  mandatoryByDate: Map<string, MandatoryOccurrence[]>;
  flexibleItems: FlexibleWorkItem[];
  ineligibleDiagnostics: IneligibleWorkDiagnostic[];
  resolvedRecurrenceCount: number;
}

export interface OccupiedInterval {
  startMin: number;
  endMin: number;
  kind: 'sleep' | 'class' | 'gcal' | 'blocked' | 'locked' | 'task';
  title: string;
  workKey?: string;
}

export interface DayAvailability {
  dayDate: string;
  computation: DayCapacityComputation;
  usableCapacityMinutes: number;
  /** Today, when some of it has already passed. */
  isPartlyOver?: boolean;
  /** Lower ceilings when the day's free gaps are too short for its sessions. */
  requiredWorkLimitMinutes?: number;
  /** The same for work that may also go to another day; counts all work of the day. */
  movableWorkLimitMinutes?: number;
  allocatedMinutes: number;
  remainingCapacityMinutes: number;
  baseFreeIntervals: Array<[number, number]>;
  freeIntervals: Array<[number, number]>;
  occupiedIntervals: OccupiedInterval[];
}

export interface CapacityCalculationResult {
  daysByDate: Map<string, DayAvailability>;
  orderedDates: string[];
  totalAvailableCapacityMinutes: number;
}

export interface AllocatedWorkChunk {
  chunkKey: string;
  occurrenceKey?: string;
  workKey: string;
  dayDate: string;
  item: NormalizedWorkItem;
  allocatedMinutes: number;
  /** Set when the session is shorter than planned because the day is crowded. */
  shortenedFromMinutes?: number;
  plannedUnits: number;
  isRegularMust: boolean;
  allocationReason: string;
}

export interface UnallocatedWorkRecord {
  workKey: string;
  sourceTaskId?: string;
  targetId: string;
  dayDate?: string;
  title: string;
  priority: EnginePriority;
  unallocatedMinutes: number;
  unallocatedUnits: number;
  unitLabel: string;
  dueDate?: string;
  reasonCode: ConflictReasonCode;
  reason: string;
  blockedByWorkKey?: string;
  blockedByStepTitle?: string;
  dependencyChain?: string[];
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
}

export interface PriorityAllocationResult {
  allocationsByDate: Map<string, AllocatedWorkChunk[]>;
  unallocatedRecords: UnallocatedWorkRecord[];
  allocatedMinutesByWorkKey: Map<string, number>;
  fullyAllocatedWorkKeys: Set<string>;
}

export interface SessionCandidate {
  sessionKey: string;
  chunkKey: string;
  workKey: string;
  dayDate: string;
  item: NormalizedWorkItem;
  estimatedMinutes: number;
  /** Set when the session is shorter than planned because the day is crowded. */
  shortenedFromMinutes?: number;
  plannedUnits: number;
  isRegularMust: boolean;
  splitGroupId?: string;
  partIndex?: number;
  partTotal?: number;
  dependsOnSessionKeys: string[];
  allocationReason: string;
}

export interface SessionSplittingResult {
  sessionsByDate: Map<string, SessionCandidate[]>;
  splitGroupCount: number;
}

export interface OrderedTimeWindow {
  key: string;
  startMin: number;
  endMin: number;
  label: string;
  isPreferred: boolean;
}

export interface PlacedSession {
  sessionKey: string;
  workKey: string;
  sourceTaskId?: string;
  targetId: string;
  monthKey: string;
  dayDate: string;
  startMin: number;
  endMin: number;
  scheduledTime: string;
  endTime: string;
  timeBlock: TimeBlock;
  estimatedMinutes: number;
  /** Set when the session is shorter than planned because the day is crowded. */
  shortenedFromMinutes?: number;
  plannedUnits: number;
  preservedCompletedUnits: number;
  alreadyCompletedMinutes: number;
  unitLabel: string;
  title: string;
  category: TargetCategory;
  environmentCategoryId: string;
  subcategoryId?: string;
  subcategory?: string;
  matchedCategory?: EnvironmentCategory;
  matchedSubcategory?: SubcategoryEntity;
  priority: EnginePriority;
  dueDate?: string;
  isRegularMust: boolean;
  isFixedTime: boolean;
  splitGroupId?: string;
  partIndex?: number;
  partTotal?: number;
  dependsOnSessionKeys: string[];
  dependsOnWorkKeys: string[];
  effectivePrefs: SchedulingPreferences;
  energyRequirement?: EnergyRequirement;
  aiRationale: string;
  preferenceMatch: TaskScheduleExplanation['preferenceMatch'];
  scheduleExplanation: TaskScheduleExplanation;
}

export interface UnplacedSessionRecord {
  session: SessionCandidate;
  reasonCode: ConflictReasonCode;
  reason: string;
  blockerTitle?: string;
  requestedWindow?: string;
}

export interface SoftShiftRecord {
  sessionKey: string;
  workKey: string;
  targetId: string;
  title: string;
  dayDate: string;
  requestedWindow: string;
  resolvedWindow: string;
  blockerTitle?: string;
  reason: string;
}

export interface TimeSlotOptimizationResult {
  placedSessions: PlacedSession[];
  unplacedSessions: UnplacedSessionRecord[];
  softShifts: SoftShiftRecord[];
}

export interface ValidationRejection {
  sessionKey: string;
  workKey: string;
  targetId: string;
  title: string;
  dayDate: string;
  scheduledTime: string;
  reasonCode: ConflictReasonCode;
  reason: string;
  blockerTitle?: string;
  blockedByStepTitle?: string;
}

export interface ConstraintValidationResult {
  valid: boolean;
  acceptedSessions: PlacedSession[];
  rejectedSessions: ValidationRejection[];
  violations: string[];
}

export interface PendingWorkItem {
  workKey: string;
  sourceTaskId?: string;
  targetId: string;
  dayDate?: string;
  title: string;
  category: TargetCategory;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  estimatedMinutes: number;
  plannedUnits: number;
  unitLabel: string;
  priority: EnginePriority;
  dueDate?: string;
  status: 'pending' | 'incomplete';
  reasonCode: ConflictReasonCode;
  conditionCode: StandardConflictConditionCode;
  reason: string;
  hardConstraint: boolean;
}

export interface BrandAnalyticsEntry {
  brandKey: string;
  subcategoryId?: string;
  subcategoryName: string;
  scheduledMinutes: number;
  pendingMinutes: number;
  taskCount: number;
  targetIds: string[];
}

export interface ConflictAnalysisResult {
  conflicts: SchedulingConflictDiagnostic[];
  unscheduledItems: UnscheduledTaskItem[];
  pendingItems: PendingWorkItem[];
  brandAnalytics: Record<string, BrandAnalyticsEntry>;
  dailyBreakdown: DailyCapacityBreakdown[];
  weeklyBalance: WeeklyBalanceSummary;
  accounting: ScheduleAccountingSummary;
}

export interface DistributionDraftOutput extends AIDistributedTaskDraft {
  workKey: string;
  completedUnits?: number;
  alreadyCompletedMinutes?: number;
  isRegularMust?: boolean;
  /** Set when the session is shorter than planned because the day is crowded. */
  shortenedFromMinutes?: number;
  dependsOnSessionKeys?: string[];
  recurrence?: TaskRecurrence;
}

export interface DistributionEngineResult {
  tasks: DistributionDraftOutput[];
  dailyBreakdown: DailyCapacityBreakdown[];
  weeklyBalance: WeeklyBalanceSummary;
  conflicts: SchedulingConflictDiagnostic[];
  unscheduledItems: UnscheduledTaskItem[];
  pendingItems: PendingWorkItem[];
  brandAnalytics: Record<string, BrandAnalyticsEntry>;
  accounting: ScheduleAccountingSummary;
  rebalanceSummary: RebalanceSummary;
  replacedTaskIds: string[];
  preservedCompletedCount: number;
  preservedLockedCount: number;
  preservedInProgressCount: number;
  strategySummary: string;
  weeklyPacingNote: string;
  distributionMode: DistributionMode;
  generationMethod: GenerationMethod;
  modelId?: string;
  aiMeta?: AIExecutionMeta;
  availabilitySourceSummary: Record<AvailabilitySource, number>;
  dayCapacityStatusByDate: Record<string, DayCapacityStatus>;
  validationViolations: string[];
  normalizationWarnings: string[];
  horizonStatus: 'complete' | 'complete_with_pending' | 'incomplete';
  safetyLimitReached: boolean;
  initialHorizonDays: number;
  effectiveHorizonDays: number;
  extendedDatesCount: number;
  maxHorizonDays?: number;
}
