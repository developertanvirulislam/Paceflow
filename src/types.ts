import type {
  ConflictReasonCode,
  SchedulingConflictDiagnostic,
  SchedulingPreferences,
  StandardConflictConditionCode,
  TaskScheduleExplanation,
} from '../shared/schedulingPreferences.ts';

export type TargetCategory =
  | 'reading'
  | 'skills'
  | 'business'
  | 'civic'
  | 'personal'
  | 'health';

export type TargetPriority = 'critical' | 'high' | 'medium' | 'low';

export type TimeBlock = 'morning' | 'afternoon' | 'evening' | 'anytime';

export type EnergyLevel = 'low' | 'balanced' | 'high';

export type EnergyRequirement = 'deep_focus' | 'moderate_focus' | 'light' | 'low_energy';

export type PreferredTimeOfDay = 'morning' | 'afternoon' | 'evening' | 'any';

export type TaskFlexibility = 'fixed' | 'flexible';

export type KnockStyle = 'banglish' | 'english' | 'coach';

export type ActiveTab =
  | 'today'
  | 'week'
  | 'month'
  | 'classes'
  | 'sleep'
  | 'environments'
  | 'distribution'
  | 'calendar'
  | 'alarms'
  | 'places'
  | 'insights'
  | 'chat'
  | 'settings';

export type TaskExecutionStatus =
  | 'pending'
  | 'in_progress'
  | 'partially_complete'
  | 'unscheduled'
  | 'done'
  | 'cancelled';

export type TaskMeasurementUnit =
  | 'minutes'
  | 'hours'
  | 'modules'
  | 'units'
  | 'chapters'
  | 'pages'
  | 'sessions'
  | 'custom';

export interface TaskRecurrence {
  frequency: 'none' | 'daily' | 'weekdays' | 'weekly' | 'custom';
  interval?: number;
  daysOfWeek?: number[];
  endDate?: string;
}

export interface TaskUnit {
  id: string;
  title: string;
  status: 'pending' | 'done';
  estimatedMinutes?: number;
  energyRequirement?: EnergyRequirement;
}

export interface TaskModule {
  id: string;
  title: string;
  description?: string;
  estimatedMinutes: number;
  actualMinutes?: number;
  status: 'pending' | 'in_progress' | 'done';
  priority?: TargetPriority;
  dueDate?: string;
  energyRequirement?: EnergyRequirement;
  notes?: string;
  units?: TaskUnit[];
}

export type CoachRole = 'coach' | 'strategist' | 'banglish';

export type ChatSpeedMode = 'balanced' | 'fast';

export interface GoogleCalendarSummary {
  id: string;
  summary: string;
  primary: boolean;
  timeZone: string;
  accessRole: 'owner' | 'writer' | 'reader' | 'freeBusyReader' | string;
  backgroundColor?: string;
}

export interface GoogleCalendarEvent {
  id: string;
  calendarId: string;
  summary: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  startIso: string;
  endIso: string;
  dayDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  isAllDay: boolean;
  isBusy: boolean;
  paceflowTaskId?: string;
  /** The PaceFlow account that made the entry; entries from before 2026-12-19 have none. */
  paceflowOwnerId?: string;
  status?: string;
}

export interface CalendarBusyBlockInput {
  dayDate: string;
  startTime: string;
  endTime: string;
  title: string;
  durationMinutes: number;
}

export interface CalendarConflict {
  taskId: string;
  taskTitle: string;
  dayDate: string;
  taskStart: string;
  taskEnd: string;
  eventId: string;
  eventTitle: string;
  eventStart: string;
  eventEnd: string;
  overlapMinutes: number;
}

export interface CalendarSyncActionItem {
  action: 'create' | 'update' | 'delete';
  taskId?: string;
  eventId?: string;
  title: string;
  dayDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  description?: string;
}

export interface GoogleTaskList {
  id: string;
  title: string;
  updated?: string;
}

export interface GoogleTaskItem {
  id: string;
  taskListId: string;
  title: string;
  notes?: string;
  status: 'needsAction' | 'completed';
  due?: string;
  dueDate?: string;
  completed?: string;
  updated?: string;
  paceflowTaskId?: string;
  webViewLink?: string;
}

export interface GoogleTasksSyncActionItem {
  action: 'create' | 'update' | 'complete' | 'reopen' | 'delete';
  taskId?: string;
  googleTaskId?: string;
  title: string;
  dayDate?: string;
  notes?: string;
  status?: 'needsAction' | 'completed';
}

export interface CoachChatMessage {
  id: string;
  role: 'user' | 'model';
  text: string;
  timestamp: string;
  modelUsed?: string;
}

export const FIELD_LIMITS = {
  DISPLAY_NAME_MAX: 100,
  TITLE_MAX: 160,
  TASK_TITLE_MAX: 200,
  UNIT_LABEL_MAX: 40,
  NOTES_MAX: 1000,
  AI_RATIONALE_MAX: 400,
  SITUATION_NOTE_MAX: 600,
  STRATEGY_SUMMARY_MAX: 1200,
  WEEKLY_PACING_MAX: 1000,
  JOURNAL_NOTE_MAX: 2000,
  WHATSAPP_MAX: 24,
  ID_PATTERN: /^[a-zA-Z0-9_-]+$/,
} as const;

export type AvailabilityMode = 'focus_budget' | 'raw_window';

/** 'full_day' is how the app counts a day when it plans; a profile never stores it. */
export type CapacityMode = AvailabilityMode | 'full_day';

export type AvailabilitySource =
  | 'daily_override'
  | 'recurring_weekday'
  | 'weekend_rule'
  | 'weekday_rule'
  | 'missing_fallback';

export type DayCapacityStatus =
  | 'ok'
  | 'rest_day'
  | 'no_availability_configured'
  | 'unavailable_override'
  | 'fully_blocked_by_commitments'
  | 'sleep_constrained'
  | 'locked_out';

export interface RecurringWeekdayAvailability {
  enabled: boolean;
  minutes: number;
  startTime?: string;
  endTime?: string;
}

export type AppLanguage = 'bn' | 'en';

export interface UserProfile {
  uid: string;
  displayName: string;
  dailyCapacityMinutes: number;
  weekendCapacityMinutes: number;
  availabilityMode?: AvailabilityMode;
  activeMonth: string;
  whatsappNumber?: string;
  knockStyle?: KnockStyle;
  autoAlarmEnabled?: boolean;
  preferredLanguage?: AppLanguage;
}

export interface ScheduleResetPreview {
  pendingScheduledTasksCount: number;
  backlogTasksCount: number;
  completedTasksCount: number;
  aiPlanLogsCount: number;
  scheduleRevisionsCount: number;
  pendingNotificationsCount: number;
  planningJobsCount: number;
  linkedActiveAlarmsCount: number;
  preservedTargetsCount: number;
  preservedCategoriesCount: number;
  preservedSubcategoriesCount: number;
  preservedExecutionLogsCount: number;
  preservedDailyReviewsCount: number;
  preservedJournalLogsCount: number;
  preservedClassRoutinesCount: number;
  preservedSleepSchedulesCount: number;
}

export interface ScheduleResetResult {
  deletedTasksCount: number;
  deletedAiPlanLogsCount: number;
  deletedScheduleRevisionsCount: number;
  deletedNotificationsCount: number;
  deactivatedPlaceAlarmsCount: number;
  clearedBackendJobsCount: number;
  includeCompletedTasks: boolean;
  preservedTargetsCount: number;
  resetAtIso: string;
}

export interface MonthlyTarget {
  id: string;
  ownerId: string;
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
  difficultyLevel?: 'easy' | 'moderate' | 'challenging' | 'intensive';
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
  paused: boolean;
  notes: string;
}

export interface DailyTask {
  id: string;
  ownerId: string;
  targetId: string;
  monthKey: string;
  dayDate: string;
  title: string;
  category: TargetCategory;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  plannedUnits: number;
  completedUnits: number;
  unitLabel: string;
  estimatedMinutes: number;
  timeBlock: TimeBlock;
  scheduledTime?: string;
  alarmEnabled?: boolean;
  priorityOrder?: number;
  isDone: boolean;
  status?: TaskExecutionStatus;
  actualStartTime?: string;
  scheduleRevision?: number;
  dependsOnTaskIds?: string[];
  locked?: boolean;
  priority?: TargetPriority;
  dueDate?: string;
  energyRequirement?: EnergyRequirement;
  cognitiveIntensity?: number;
  preferredTimeOfDay?: PreferredTimeOfDay;
  flexibility?: TaskFlexibility;
  schedulingPreferences?: SchedulingPreferences;
  scheduleExplanation?: TaskScheduleExplanation;
  splittable?: boolean;
  description?: string;
  notes?: string;
  measurementUnit?: TaskMeasurementUnit;
  recurrence?: TaskRecurrence;
  modules?: TaskModule[];
  isCustom?: boolean;
  splitGroupId?: string;
  partIndex?: number;
  partTotal?: number;
  parentTaskId?: string;
  aiRationale: string;
}

export type DistributionMode = 'manual' | 'ai';

export type GenerationMethod = 'deterministic' | 'ai';

export interface SituationLog {
  id: string;
  ownerId: string;
  dayDate: string;
  energyLevel: EnergyLevel;
  availableMinutes: number;
  situationNote: string;
  strategySummary: string;
  weeklyPacingNote: string;
  entryType?: 'ai_plan' | 'journal';
  journalNote?: string;
  tags?: string[];
  distributionMode?: DistributionMode;
  generationMethod?: GenerationMethod;
  modelId?: string;
  createdAtIso?: string;
}

export type AIPlanningMode = 'gemini' | 'chatgpt' | 'manual';

export type SelectableAIProvider = 'gemini' | 'openai';

export type GeminiModelAvailability =
  | 'available'
  | 'unverified'
  | 'unavailable'
  | 'requires_paid_key';

export type AIQuotaClassification =
  | 'rpm_limit'
  | 'tpm_limit'
  | 'daily_quota'
  | 'billing_restriction'
  | 'temporary_overload'
  | 'model_unavailable'
  | 'auth_restriction'
  | 'invalid_request'
  | 'timeout'
  | 'unknown';

export interface AIErrorDiagnostics {
  httpStatus?: number;
  apiErrorCode?: string | number;
  providerStatus?: string;
  providerMessage?: string;
  retryAfterHeader?: string;
  retryAfterMs?: number;
  retryDelayMs?: number;
  model: string;
  attempt?: number;
  quotaClassification: AIQuotaClassification;
  quotaMetric?: string;
  quotaId?: string;
  quotaLimitValue?: string;
  hardQuotaExhausted?: boolean;
  sharesProjectQuota?: boolean;
}

export interface GeminiModelHealthDiagnostics {
  model: string;
  discoveredInApi?: boolean;
  lastSuccessfulTestAtIso?: string;
  lastConnectionTest?: {
    ok: boolean;
    testedAtIso: string;
    latencyMs: number;
    httpStatus?: number;
    message: string;
    quotaClassification?: AIQuotaClassification;
  };
  lastGenerationResult?: {
    ok: boolean;
    atIso: string;
    latencyMs?: number;
    httpStatus?: number;
    taskType?: string;
    message: string;
    quotaClassification?: AIQuotaClassification;
  };
  recent429Count: number;
  last429AtIso?: string;
  recent503Count: number;
  last503AtIso?: string;
  last404AtIso?: string;
  billingOrQuotaRestriction?: {
    active: boolean;
    classification: AIQuotaClassification;
    message: string;
    detectedAtIso: string;
    quotaMetric?: string;
  };
  eligibleForFallback: boolean;
  ineligibleReason?: string;
}

export interface GeminiModelOption {
  id: string;
  displayName: string;
  tier: 'flagship' | 'fast' | 'legacy' | 'requested_unverified';
  verifiedInCatalog: boolean;
  availability: GeminiModelAvailability;
  reason?: string;
  supportsStructuredJson: boolean;
  recommendedFor?: string;
  discoveredInApi?: boolean;
  health?: GeminiModelHealthDiagnostics;
}

export interface ChatGPTAccountStatus {
  provider: 'openai_chatgpt';
  authMethod: 'oauth_pkce';
  supported: boolean;
  configured: boolean;
  connected: boolean;
  status: 'connected' | 'available' | 'unavailable';
  requiresOfficialOAuthApproval: boolean;
  message: string;
}

export interface AIProvidersCatalogResponse {
  status: string;
  timestamp: string;
  gemini: {
    configured: boolean;
    enabled: boolean;
    defaultPrimaryModel: string;
    defaultFallbackModels: string[];
    models: GeminiModelOption[];
    discoveredModels?: string[];
    discoveryError?: string;
  };
  chatgpt: ChatGPTAccountStatus;
  supportedPlanningModes: AIPlanningMode[];
}

export interface AIExecutionEvent {
  stage:
    | 'attempt_start'
    | 'retrying'
    | 'primary_exhausted'
    | 'switching_fallback'
    | 'fallback_succeeded'
    | 'no_fallback_configured'
    | 'failed';
  provider: 'gemini' | 'anthropic' | 'openai';
  model: string;
  attempt: number;
  maxRetries: number;
  fallbackModel?: string;
  errorCode?: string;
  statusCode?: number;
  delayMs?: number;
  diagnostics?: AIErrorDiagnostics;
  message: string;
  timestamp: string;
}

export interface AIProviderTestResponse {
  ok: boolean;
  provider: SelectableAIProvider;
  model: string;
  status: 'connected' | 'unavailable' | 'error';
  latencyMs: number;
  testedAtIso: string;
  message: string;
  httpStatus?: number;
  errorCode?: string;
  diagnostics?: AIErrorDiagnostics;
  verifiedByLiveApi?: boolean;
}

export interface AIProviderPreferences {
  ownerId?: string;
  distributionMode: DistributionMode;
  planningMode: AIPlanningMode;
  selectedProvider: SelectableAIProvider;
  primaryModel: string;
  fallbackModels: string[];
  connectionStatus: 'untested' | 'connected' | 'unavailable' | 'error';
  lastTestedAtIso?: string;
  lastTestMessage?: string;
  lastSuccessfulDistributionMode?: DistributionMode;
  lastDistributionStatus?: 'idle' | 'succeeded' | 'failed';
  lastDistributionAtIso?: string;
  lastDistributionMessage?: string;
}

export interface AIDistributedTaskDraft {
  targetId: string;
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
  endTime?: string;
  aiRationale: string;
  priority?: TargetPriority;
  dueDate?: string;
  deadline?: string;
  energyRequirement?: EnergyRequirement;
  recurrenceSummary?: string;
  preferenceCompatibility?:
    | 'exact_preferred'
    | 'fallback_window'
    | 'fixed_locked'
    | 'flexible_fit'
    | 'conflict_unscheduled';
  warnings?: string[];
  sourceTaskId?: string;
  splitGroupId?: string;
  partIndex?: number;
  partTotal?: number;
  stepNumber?: number;
  stepTotal?: number;
  dependencyIndex?: number[];
  parentTaskId?: string;
  contextBlockId?: string;
  preferredTimeOfDay?: PreferredTimeOfDay;
  flexibility?: TaskFlexibility;
  schedulingPreferences?: SchedulingPreferences;
  scheduleExplanation?: TaskScheduleExplanation;
}

export interface ContextBlockGroup {
  id: string;
  dayDate: string;
  environmentCategoryId: string;
  environmentName: string;
  startTime: string;
  endTime: string;
  totalMinutes: number;
  taskTitles: string[];
}

export interface ScheduledBreakBlock {
  dayDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  kind: 'transition_break' | 'recovery_break';
  label: string;
}

export interface DailyCapacityBreakdown {
  dayDate: string;
  userAvailabilityMinutes: number;
  configuredBudgetMinutes?: number;
  rawAvailabilityMinutes?: number;
  availabilityMode?: CapacityMode;
  availabilitySource?: AvailabilitySource;
  sleepMinutes?: number;
  windDownMinutes?: number;
  wakePrepMinutes?: number;
  totalAwakeWindowMinutes?: number;
  classMinutes?: number;
  fixedCalendarMinutes: number;
  blockedMinutes?: number;
  totalNonTaskBlockedMinutes?: number;
  freeAwakeMinutes?: number;
  recoveryBufferMinutes: number;
  lockedTaskMinutes: number;
  availableCapacityMinutes: number;
  scheduledMinutes: number;
  remainingMinutes: number;
  utilizationPercent: number;
  taskCount: number;
  environmentBreakdown?: Record<string, number>;
  contextBlocks?: ContextBlockGroup[];
  scheduledBreaks?: ScheduledBreakBlock[];
  capacityStatus?: DayCapacityStatus;
  zeroCapacityReason?: string;
  status: 'balanced' | 'light' | 'near_limit' | 'unavailable';
}

export interface UnscheduledTaskItem {
  id: string;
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
  priority: TargetPriority;
  dueDate?: string;
  isOverdue?: boolean;
  reasonCode?: ConflictReasonCode;
  conditionCode?: StandardConflictConditionCode;
  reason: string;
  blockedByStepTitle?: string;
  rootCauseStepTitle?: string;
  rootCauseConditionCode?: StandardConflictConditionCode;
  dependencyChain?: string[];
}

export interface ScheduleAccountingSummary {
  activeTargetsCount: number;
  uniqueTargetsCount: number;
  uniqueTasksCount: number;
  logicalStepsCount: number;
  targetStepsCount: number;
  fullyScheduledStepsCount: number;
  scheduledSessionsCount: number;
  unscheduledStepsCount: number;
  partiallyScheduledStepsCount: number;
  overdueItemsCount: number;
  resolvedSoftShiftsCount: number;
  unresolvedConflictsCount: number;
  rejectedByAuditCount: number;
  dataIntegrityStatus: 'passed' | 'failed';
  constraintValidationStatus: 'passed' | 'failed';
  schedulingCompleteness: 'complete' | 'partial' | 'incomplete';
  dailyAccountingClean?: boolean;
  integrityPassed: boolean;
  auditViolations: string[];
}

export interface ApplyValidationIssue {
  code: ConflictReasonCode | 'EMPTY_SCHEDULE' | 'DUPLICATE_SESSION' | 'STEP_ORDER_VIOLATION';
  severity: 'error' | 'warning';
  taskTitle?: string;
  dayDate?: string;
  message: string;
}

export interface DraftPlanApplyValidationResult {
  canApply: boolean;
  requiresPartialConfirmation: boolean;
  blockingErrors: ApplyValidationIssue[];
  warnings: ApplyValidationIssue[];
  hasUnresolvedConflicts: boolean;
  unresolvedConflictsCount: number;
  unscheduledStepsCount: number;
  unscheduledMinutes: number;
}

export interface RebalanceSummary {
  mode: 'plan' | 'rebalance';
  preservedCompletedCount: number;
  preservedLockedCount: number;
  missedTasksConsideredCount: number;
  rescheduledPendingCount: number;
  replacedTaskIds: string[];
}

export interface WeeklyBalanceSummary {
  horizonDays: number;
  totalEstimatedMinutes: number;
  totalScheduledMinutes: number;
  totalUnscheduledMinutes: number;
  totalUserAvailabilityMinutes: number;
  totalSleepMinutes?: number;
  totalClassMinutes?: number;
  totalFixedCalendarMinutes: number;
  totalBlockedMinutes?: number;
  totalRecoveryBufferMinutes: number;
  totalAvailableCapacityMinutes: number;
  totalRemainingCapacityMinutes?: number;
  totalOverloadMinutes?: number;
  overallUtilizationPercent: number;
  utilizationSpreadPercent: number;
  splitTasksCount: number;
  contextSwitchesCount?: number;
  dailyBreakdown: DailyCapacityBreakdown[];
  balanceWarnings: string[];
  deadlineInSleepWarnings?: string[];
}

export const CATEGORY_LABELS: Record<TargetCategory, string> = {
  reading: 'Reading',
  skills: 'Personal Skills',
  business: 'Brand & Business',
  civic: 'Civic & Political',
  personal: 'Family & Friends',
  health: 'Health & Routine',
};

export const TIME_BLOCK_LABELS: Record<TimeBlock, string> = {
  morning: 'Morning',
  afternoon: 'Afternoon',
  evening: 'Evening',
  anytime: 'Flexible',
};

export interface NotionDatabaseRef {
  databaseId: string;
  dataSourceId: string;
  title: string;
  url?: string;
}

export interface NotionPageRef {
  pageId: string;
  title: string;
  url?: string;
}

export type NotionSectionKey =
  | 'goals'
  | 'tasks'
  | 'milestones'
  | 'knowledgeBase'
  | 'businessProjects'
  | 'weeklyReviews'
  | 'monthlyReviews'
  | 'planningHistory';

export interface NotionPageOption {
  id: string;
  title: string;
  url?: string;
}

export interface NotionSyncCounts {
  pending: number;
  processing: number;
  retrying: number;
  failed: number;
  synced: number;
}

export interface NotionSyncHistoryItem {
  id: string;
  trigger: 'manual' | 'auto' | 'retry' | 'connect';
  status: 'completed' | 'partial' | 'failed';
  processedCount: number;
  syncedCount: number;
  failedCount: number;
  skippedCount: number;
  errorSummary?: string;
  startedAt: string;
  finishedAt: string;
}

export type NotionSyncEventDisplayStatus =
  | 'pending'
  | 'processing'
  | 'success'
  | 'failed'
  | 'retrying'
  | 'skipped';

export type NotionSyncHistoryStatusFilter =
  | 'all'
  | 'pending'
  | 'processing'
  | 'success'
  | 'failed'
  | 'retrying';

export type NotionSyncHistoryEntityFilter =
  | 'all'
  | 'goal'
  | 'task'
  | 'situationLog';

export interface NotionSyncHistoryEventItem {
  id: string;
  entityType: 'goal' | 'task' | 'situationLog';
  entityTypeLabel: 'Goal' | 'Task' | 'Planning History';
  entityId: string;
  entityName: string;
  entityExists: boolean;
  action: 'upsert' | 'archive';
  status: NotionSyncEventDisplayStatus;
  rawStatus: 'pending' | 'processing' | 'synced' | 'retrying' | 'failed';
  notionConfirmed: boolean;
  attempts: number;
  payloadVersion: number;
  errorMessage?: string;
  notionPageId?: string;
  notionUrl?: string;
  syncedAt?: string;
  nextRetryAt?: string;
  lastAttemptAt?: string;
  createdAt?: string;
  timestamp: string;
  retryEligible: boolean;
}

export interface NotionSyncHistorySummary {
  totalEvents: number;
  confirmedSuccessCount: number;
  confirmedRecordsCount: number;
  totalAttempts: number;
  pendingCount: number;
  processingCount: number;
  retryingCount: number;
  failedCount: number;
  skippedCount: number;
}

export interface NotionSyncHistoryPagination {
  page: number;
  limit: number;
  totalItems: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

export interface NotionSyncHistoryResponse {
  connected: boolean;
  events: NotionSyncHistoryEventItem[];
  summary: NotionSyncHistorySummary;
  pagination: NotionSyncHistoryPagination;
  history: NotionSyncHistoryItem[];
}

export type IntegrationConnectionStatus =
  | 'Connected'
  | 'Connecting'
  | 'Refreshing Token'
  | 'Temporarily Unavailable'
  | 'Reauthorization Required'
  | 'Disconnected'
  | 'Error';

export interface NotionConnectionStatus {
  connected: boolean;
  connectionStatus?: IntegrationConnectionStatus;
  hasStoredCredential?: boolean;
  tokenSource?: 'user_secret' | 'server_env' | 'none';
  envConfigured?: {
    hasServerApiKey: boolean;
    encryptionKeyConfigured: boolean;
  };
  requiredPermissions?: string[];
  tokenHint?: string;
  workspaceName: string;
  workspaceIcon?: string;
  botId: string;
  parentPageId: string;
  parentPageTitle: string;
  parentPageUrl?: string;
  databases: Partial<Record<NotionSectionKey, NotionDatabaseRef>>;
  businessPages: {
    fabricode?: NotionPageRef;
    tara?: NotionPageRef;
  };
  syncGoals: boolean;
  syncTasks: boolean;
  syncPlanningHistory: boolean;
  lastConnectedAt?: string;
  lastSuccessfulSyncAt?: string;
  lastSyncStatus: 'idle' | 'syncing' | 'synced' | 'partial' | 'failed';
  lastSyncError?: string;
  counts: NotionSyncCounts;
  recentHistory: NotionSyncHistoryItem[];
}

export interface NotionSyncErrorDetail {
  entityType: 'goal' | 'task' | 'situationLog';
  entityId: string;
  entityName?: string;
  httpStatus?: number;
  notionCode?: string;
  message: string;
  retryable: boolean;
}

export interface NotionSyncRunResult {
  syncRunId: string;
  mode: 'incremental' | 'full' | 'retry';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  discoveredCounts: {
    goals: number;
    tasks: number;
    situationLogs: number;
  };
  queuedCount: number;
  processedCount: number;
  syncedCount: number;
  createdCount: number;
  updatedCount: number;
  failedCount: number;
  skippedCount: number;
  errorSummary?: string;
  errorDetails: NotionSyncErrorDetail[];
  note?: string;
  status: NotionConnectionStatus;
}

export interface GoogleWorkspaceStatus {
  connected: boolean;
  connectionStatus: IntegrationConnectionStatus;
  hasRefreshToken: boolean;
  offlineRefreshConfigured: boolean;
  clientId: string;
  scopes: string[];
  requiredPermissions: string[];
  email?: string;
  selectedCalendarId: string;
  selectedTaskListId: string;
  timeZone: string;
  connectedAtIso?: string;
  lastSyncedAtIso?: string;
  lastRefreshAtIso?: string;
  lastError?: string;
  tokenMode: 'offline_refresh' | 'session_only' | 'none';
}

export type PlanningJobStatus =
  | 'queued'
  | 'processing'
  | 'analyzing'
  | 'ai_generating'
  | 'optimizing'
  | 'validating'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type PlanningExecutionStage =
  | 'JOB_CREATED'
  | 'JOB_STARTED'
  | 'DATA_RETRIEVED'
  | 'CAPACITY_CALCULATED'
  | 'RECURRENCE_RESOLVED'
  | 'PREFERENCES_RESOLVED'
  | 'OPTIMIZATION_STARTED'
  | 'OPTIMIZATION_COMPLETED'
  | 'VALIDATION_COMPLETED'
  | 'PREVIEW_GENERATED'
  | 'JOB_COMPLETED'
  | 'JOB_FAILED'
  | 'JOB_CANCELLED';

export interface PlanningStageHistoryEntry {
  stage: PlanningExecutionStage;
  label: string;
  timestamp: string;
  durationMs?: number;
}

export interface PlanningJobRecord<TResult = unknown> {
  jobId: string;
  ownerId: string;
  status: PlanningJobStatus;
  currentExecutionStage?: PlanningExecutionStage;
  stageLabel: string;
  progressPercent: number;
  stageHistory?: PlanningStageHistoryEntry[];
  horizon: 'today' | 'week' | 'month' | 'custom';
  customStartDate?: string;
  customEndDate?: string;
  mode: 'plan' | 'rebalance';
  distributionMode?: DistributionMode;
  idempotencyKey?: string;
  attempts: number;
  selectedPrimaryModel?: string;
  selectedFallbackModels?: string[];
  executionTrace?: AIExecutionEvent[];
  approvedAtIso?: string;
  error?: string;
  errorCode?: string;
  errorStage?: PlanningExecutionStage | string;
  errorStack?: string;
  durationMs?: number;
  result?: TResult;
  createdAtIso: string;
  updatedAtIso: string;
  completedAtIso?: string;
}

export type {
  BlockedTimeWindow,
  ClassExceptionAction,
  ClassRoutine,
  ClassScheduleException,
  ClassTaskOverlap,
  EffectiveClassSession,
  SlotConflictDetail,
  SlotValidationResult,
  WeekdayNumber,
} from '../shared/classRoutine.ts';

export type {
  DaySleepSummary,
  SleepOverride,
  SleepProtectedInterval,
  SleepScheduleDay,
} from '../shared/sleepSchedule.ts';

export type {
  ContextPriorityTier,
  EnergyTier,
  EnvironmentCategory,
  EnvironmentColorToken,
} from '../shared/environments.ts';

export type {
  GeofenceEvaluationResult,
  GeofencePositionReading,
  GeofencePresenceState,
  GeofenceSuppressedAlarm,
  GeofenceTriggeredAlarmItem,
  GroupedPlaceAlarmTrigger,
  LocationPermissionState,
  PlaceAlarm,
  PlaceAlarmCompletionBehavior,
  PlaceAlarmEvent,
  PlaceAlarmRepeatMode,
  PlaceAlarmTaskSnapshot,
  PlaceAlarmTriggeredLocationSnapshot,
  PlaceAlarmTriggerType,
  PlatformGeofenceCapability,
  PlatformGeofenceRuntime,
} from '../shared/placeAlarm.ts';

export type {
  DailyReview,
  DailyReviewComputedStats,
  TaskExecutionLog,
  TaskExecutionOutcome,
} from '../shared/executionHistory.ts';

export type {
  CategoryLearningMetric,
  ConfidenceStage,
  PerformanceProfile,
  PerformanceSnapshot,
  SchedulingFeedback,
  TimeWindowKey,
  TimeWindowProductivityMetric,
} from '../shared/adaptiveLearning.ts';

export type {
  CompletionUrgency,
  ConflictAlternativeOption,
  ConflictReasonCode,
  CustomTimeRange,
  PreferenceContradictionIssue,
  PreferenceSource,
  SchedulingConflictDiagnostic,
  SchedulingPreferences,
  StandardConflictConditionCode,
  StepProgressionMode,
  TaskScheduleExplanation,
  TimeFlexibility,
  TimeWindowKeyExtended,
  WorkFrequency,
} from '../shared/schedulingPreferences.ts';

export {
  COMPLETION_URGENCY_LABELS,
  STEP_PROGRESSION_MODE_LABELS,
  TIME_FLEXIBILITY_LABELS,
  TIME_WINDOW_BOUNDS,
  WORK_FREQUENCY_LABELS,
  formatPreferenceSummary,
  inferTimeBlockFromHHMMShared,
  resolveEffectivePreferences,
  sanitizeSchedulingPreferences,
  validatePreferenceContradictions,
} from '../shared/schedulingPreferences.ts';

export type NotificationType =
  | 'task_starting'
  | 'upcoming_reminder'
  | 'session_ending'
  | 'break_reminder'
  | 'missed_task'
  | 'schedule_change'
  | 'rescheduled_reminder'
  | 'deadline_approaching';

export interface NotificationPreferences {
  ownerId: string;
  enabled: boolean;
  timezone: string; // default 'Asia/Dhaka'
  leadMinutes: number; // 5 | 10 | 15 | 30
  quietHoursEnabled: boolean;
  quietHoursStart: string; // HH:MM
  quietHoursEnd: string; // HH:MM
  weekendNotificationsEnabled: boolean;
  retryEnabled?: boolean;
  retryIntervalSeconds?: number;
  maxRetryAttempts?: number;
  enabledTypes: Record<NotificationType, boolean>;
  updatedAtIso?: string;
}

export interface PushSubscriptionRecord {
  id: string;
  ownerId: string;
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  deviceLabel: string;
  userAgent: string;
  active: boolean;
  createdAtIso: string;
  updatedAtIso: string;
}

export interface NotificationQueueItem {
  id: string;
  ownerId: string;
  taskId: string;
  taskTitle: string;
  type: NotificationType;
  idempotencyKey: string;
  scheduleRevision: number;
  dayDate: string;
  scheduledTime: string;
  triggerAtIso: string;
  title: string;
  body: string;
  status: 'scheduled' | 'sending' | 'sent' | 'failed' | 'cancelled' | 'snoozed';
  attempts: number;
  retryAttempt?: number;
  dismissalCount?: number;
  suppressedReason?: string;
  lastError?: string;
  sentAtIso?: string;
  actionTaken?: 'start' | 'snooze_10' | 'reschedule' | 'dismiss_permanently';
  createdAtIso: string;
  updatedAtIso: string;
}

export interface TaskSession {
  id: string;
  ownerId: string;
  taskId: string;
  taskTitle: string;
  status: 'active' | 'completed' | 'abandoned';
  startedAtIso: string;
  endedAtIso?: string;
  plannedMinutes: number;
  actualMinutes?: number;
}

export interface ScheduleRevisionDiffItem {
  taskId?: string;
  title: string;
  changeType: 'rescheduled' | 'kept' | 'unscheduled';
  previousDayDate?: string;
  previousTime?: string;
  newDayDate?: string;
  newTime?: string;
  reason?: string;
}

export interface ScheduleRevisionProposal {
  proposalId: string;
  triggerReason: string;
  affectedTaskCount: number;
  diffItems: ScheduleRevisionDiffItem[];
  proposedTasks: AIDistributedTaskDraft[];
  unscheduledTasks: UnscheduledTaskItem[];
  replacedTaskIds: string[];
  weeklySummary: WeeklyBalanceSummary;
  rebalanceSummary: RebalanceSummary;
  conflictDiagnostics?: SchedulingConflictDiagnostic[];
  requiresApproval: boolean;
  createdAtIso: string;
}

export interface CustomTaskOverloadAlternative {
  kind:
    | 'move_other_task'
    | 'move_new_to_another_day'
    | 'split_new_task'
    | 'swap_with_existing'
    | 'save_as_backlog';
  label: string;
  description: string;
  suggestedDate?: string;
  suggestedStartTime?: string;
  targetTaskId?: string;
  targetTaskTitle?: string;
  targetTaskNewDate?: string;
  targetTaskNewTime?: string;
  splitSessions?: Array<{
    dayDate: string;
    startTime: string;
    estimatedMinutes: number;
    plannedUnits: number;
  }>;
}

export interface CustomWorkloadValidationResponse {
  canScheduleDirectly: boolean;
  dayDate: string;
  suggestedStartTime: string;
  dailyCapacityMinutes: number;
  usedMinutesBefore: number;
  usedMinutesAfter: number;
  remainingMinutesAfter: number;
  overloadMinutes: number;
  conflicts: Array<{
    type: string;
    title: string;
    startTime: string;
    endTime: string;
    overlapMinutes: number;
  }>;
  dependencyWarnings: string[];
  deadlineWarnings: string[];
  recurrenceWarnings?: string[];
  alternatives: CustomTaskOverloadAlternative[];
}

export interface MoveNextDayProposalResponse {
  canMoveDirectly: boolean;
  fromDate: string;
  toDate: string;
  suggestedStartTime?: string;
  nextDayUsedMinutes: number;
  nextDayCapacityMinutes: number;
  overloadMinutes: number;
  conflicts: Array<{
    type: string;
    title: string;
    startTime: string;
    endTime: string;
    overlapMinutes: number;
  }>;
  recurrenceWarnings?: string[];
  alternativeDates: Array<{
    dayDate: string;
    startTime: string;
    remainingMinutes: number;
  }>;
  requiresConfirmation: boolean;
  summary: string;
}

export interface SwapTasksValidationResponse {
  valid: boolean;
  errors: string[];
  warnings: string[];
  recurrenceWarnings?: string[];
  taskANewDate: string;
  taskANewTime: string;
  taskBNewDate: string;
  taskBNewTime: string;
  environmentCoherenceNote?: string;
}

export interface SwitchTaskValidationResponse {
  valid: boolean;
  warnings: string[];
  recurrenceWarnings?: string[];
  errors: string[];
  incomingTaskDate: string;
  incomingTaskTime: string;
  displacedAction: 'backlog' | 'reschedule';
  displacedSuggestedDate?: string;
  displacedSuggestedTime?: string;
}

export type {
  CustomRecurrenceRule,
  RecurrenceConfig,
  RecurrenceType,
  RecurrenceValidationResult,
  SubcategoryEntity,
  SubcategoryStatus,
} from '../shared/recurrenceEngine.ts';
export {
  RECURRENCE_TYPE_LABELS,
  SUBCATEGORY_STATUS_LABELS,
  VALID_RECURRENCE_TYPES,
  doesDateMatchRecurrence,
  formatRecurrenceSummary,
  getNextMatchingDates,
  isSubcategoryActiveOnDate,
  mergeRecurrenceWithPreferences,
  sanitizeRecurrenceConfig,
  validateRecurrenceConfig,
} from '../shared/recurrenceEngine.ts';




