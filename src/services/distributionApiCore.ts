import type {
  AvailabilityMode,
  BlockedTimeWindow,
  CalendarBusyBlockInput,
  ClassRoutine,
  ClassScheduleException,
  DailyCapacityBreakdown,
  DistributionMode,
  EnergyLevel,
  EnvironmentCategory,
  GenerationMethod,
  MonthlyTarget,
  PreferredTimeOfDay,
  RecurringWeekdayAvailability,
  ScheduleAccountingSummary,
  SchedulingConflictDiagnostic,
  SchedulingPreferences,
  SleepOverride,
  SleepScheduleDay,
  SubcategoryEntity,
  TargetCategory,
  TargetPriority,
  TaskFlexibility,
  TaskRecurrence,
  TimeBlock,
  WeeklyBalanceSummary,
} from '../types';
import {
  looksLikeHtmlResponse,
  sanitizeDiagnosticText,
} from './apiClientCore';
import type { WeekdayNumber } from '../../shared/classRoutine';
import type { TaskScheduleExplanation, ConflictReasonCode, StandardConflictConditionCode } from '../../shared/schedulingPreferences';
import type { DayCapacityStatus } from '../../shared/capacityEngine';

export type DistributionHorizon = 'today' | 'week' | 'month' | 'custom';
export type DistributionPlanningActionMode = 'plan' | 'rebalance';
export type DistributionJobStatus =
  | 'queued'
  | 'running'
  | 'preview_ready'
  | 'applying'
  | 'apply_failed'
  | 'approved'
  | 'rolled_back'
  | 'failed';

export interface DistributionDraftTask {
  workKey: string;
  targetId: string;
  dayDate: string;
  title: string;
  category: TargetCategory;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  plannedUnits: number;
  completedUnits?: number;
  alreadyCompletedMinutes?: number;
  unitLabel: string;
  estimatedMinutes: number;
  /** The wanted length, when the session had to be shorter so that the day's work fits. */
  shortenedFromMinutes?: number;
  timeBlock: TimeBlock;
  scheduledTime?: string;
  endTime?: string;
  aiRationale: string;
  priority?: TargetPriority;
  dueDate?: string;
  isRegularMust?: boolean;
  sourceTaskId?: string;
  splitGroupId?: string;
  partIndex?: number;
  partTotal?: number;
  parentTaskId?: string;
  preferredTimeOfDay?: PreferredTimeOfDay;
  flexibility?: TaskFlexibility;
  schedulingPreferences?: SchedulingPreferences;
  scheduleExplanation?: TaskScheduleExplanation;
  recurrence?: TaskRecurrence;
}

export interface DistributionPendingItem {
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
  priority: TargetPriority;
  dueDate?: string;
  status: 'pending' | 'incomplete';
  reasonCode: ConflictReasonCode;
  conditionCode: StandardConflictConditionCode;
  reason: string;
  hardConstraint: boolean;
}

export interface DistributionBrandAnalyticsEntry {
  brandKey: string;
  subcategoryId?: string;
  subcategoryName: string;
  scheduledMinutes: number;
  pendingMinutes: number;
  taskCount: number;
  targetIds: string[];
}

export interface DistributionPreviewResult {
  tasks: DistributionDraftTask[];
  dailyBreakdown: DailyCapacityBreakdown[];
  weeklyBalance: WeeklyBalanceSummary;
  conflicts: SchedulingConflictDiagnostic[];
  pendingItems: DistributionPendingItem[];
  brandAnalytics: Record<string, DistributionBrandAnalyticsEntry>;
  accounting: ScheduleAccountingSummary;
  replacedTaskIds: string[];
  preservedCompletedCount: number;
  preservedLockedCount: number;
  preservedInProgressCount: number;
  strategySummary: string;
  weeklyPacingNote: string;
  distributionMode: DistributionMode;
  generationMethod: GenerationMethod;
  modelId?: string;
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

export interface DistributionApplyProgressSummary {
  revisionId: string;
  scheduleRevisionNumber: number;
  totalCreateBatches: number;
  completedCreateBatches: number;
  stagedTaskCount: number;
  stagedTaskIds: string[];
  totalRetireBatches: number;
  completedRetireBatches: number;
  retiredTaskIds: string[];
  activatedAtIso?: string;
  rolledBack?: boolean;
  rolledBackAtIso?: string;
  recoverable?: boolean;
  failedStage?: 'preflight' | 'stage_tasks' | 'retire_replaced' | 'activate_revision';
  failedBatchIndex?: number;
  lastError?: string;
  lastErrorCode?: string;
}

export interface DistributionJobSummary {
  jobId: string;
  ownerId: string;
  revisionId: string;
  status: DistributionJobStatus;
  distributionMode: DistributionMode;
  horizon: DistributionHorizon;
  unlimitedHorizon: boolean;
  maxHorizonDays?: number;
  horizonStatus?: 'complete' | 'complete_with_pending' | 'incomplete';
  safetyLimitReached?: boolean;
  idempotencyKey?: string;
  error?: string;
  errorCode?: string;
  applyProgress?: DistributionApplyProgressSummary;
  createdAtIso: string;
  updatedAtIso: string;
  approvedAtIso?: string;
  resultSummary?: {
    generationMethod: GenerationMethod;
    modelId?: string;
    scheduledTaskCount: number;
    replacedTaskCount: number;
    preservedCompletedCount: number;
    preservedLockedCount: number;
    preservedInProgressCount: number;
    horizonStatus: 'complete' | 'complete_with_pending' | 'incomplete';
    safetyLimitReached: boolean;
    initialHorizonDays: number;
    effectiveHorizonDays: number;
    extendedDatesCount: number;
    pendingItemCount: number;
    conflictCount: number;
    brandAnalytics: Record<string, DistributionBrandAnalyticsEntry>;
    accounting: ScheduleAccountingSummary;
  };
  result?: DistributionPreviewResult;
}

export interface DistributionPreviewRequest {
  horizon: DistributionHorizon;
  mode?: DistributionPlanningActionMode;
  distributionMode: DistributionMode;
  todayDate: string;
  monthKey?: string;
  customStartDate?: string;
  customEndDate?: string;
  timeZone?: string;
  energyLevel?: EnergyLevel;
  situationNote?: string;
  availabilityMode?: AvailabilityMode;
  availableMinutes?: number | null;
  weekendMinutes?: number | null;
  weekendDays?: WeekdayNumber[];
  dailyAvailabilityOverrides?: Record<string, number>;
  recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
  recoveryBufferMinutes?: number;
  loadFromFirestore?: boolean;
  /** `false`: tasks waiting in the backlog stay there. */
  includeBacklog?: boolean;
  targets?: MonthlyTarget[];
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  externalBusyBlocks?: CalendarBusyBlockInput[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  preferredProvider?: 'gemini' | 'anthropic' | 'openai';
  preferredModel?: string;
  unlimitedHorizon?: boolean;
  maxHorizonDays?: number;
  horizonChunkDays?: number;
  idempotencyKey?: string;
  forceRefresh?: boolean;
}

export interface DistributionPreviewResponse {
  preview: true;
  deduplicated: boolean;
  jobId: string;
  revisionId: string;
  job: DistributionJobSummary;
  result: DistributionPreviewResult;
}

export interface DistributionApplyRequest {
  jobId?: string;
  revisionId?: string;
  idempotencyKey?: string;
  revisionTag?: string;
  triggerReason?: string;
  rollbackOnFailure?: boolean;
}

export interface DistributionApplyResponse {
  ok: true;
  idempotent: boolean;
  alreadyApplied: boolean;
  recoveredFromFirestore?: boolean;
  recoveredFromPartialFailure: boolean;
  storageLossDetected?: boolean;
  revisionId: string;
  scheduleRevisionNumber: number;
  createdTaskIds: string[];
  skippedExistingTaskIds: string[];
  retiredTaskIds: string[];
  preservedProtectedTaskCount: number;
  job: DistributionJobSummary | null;
}

export interface AIProviderCapabilityStatus {
  enabled: boolean;
  configured: boolean;
  status: 'active' | 'disabled' | 'unconfigured';
  reason?: string;
}

export interface AICapabilitiesResponse {
  status?: string;
  providers: Record<'gemini' | 'anthropic' | 'openai', boolean>;
  providerStatus?: Partial<
    Record<'gemini' | 'anthropic' | 'openai', AIProviderCapabilityStatus>
  >;
  activeProviders?: Array<'gemini' | 'anthropic' | 'openai'>;
  disabledProviders?: Array<'gemini' | 'anthropic' | 'openai'>;
  anyConfigured: boolean;
  allowedModels?: Record<string, string[]>;
}

export interface DistributionJobListResponse {
  jobs: DistributionJobSummary[];
  storePersistence?: {
    durableMode: boolean;
    storageScope?: 'firestore_admin' | 'configured_directory' | 'ephemeral_tmp' | 'in_memory';
    isEphemeralStorage?: boolean;
    multiInstanceShared?: boolean;
    concurrencyLockScope?: 'distributed_firestore' | 'single_instance';
    singleInstanceRequired?: boolean;
    multiInstanceBlockedByConfig?: boolean;
    staleLockTtlMs?: number;
    restartedWithPersistedJobs: boolean;
    persistedJobCountOnBoot: number;
    corruptFilesSkipped: number;
    writeErrorCount: number;
    lastWriteAtIso?: string;
  };
}

export interface DistributionJobDetailResponse {
  job: DistributionJobSummary;
}

export interface DistributionRevisionRecord {
  id: string;
  ownerId: string;
  triggerReason: string;
  affectedTaskCount: number;
  approved: boolean;
  summaryNote: string;
  distributionMode?: DistributionMode;
  generationMethod?: GenerationMethod;
  modelId?: string;
  revisionTag?: string;
  createdAt?: string;
  jobId?: string;
  status?: DistributionJobStatus;
  horizonStatus?: 'complete' | 'complete_with_pending' | 'incomplete';
  safetyLimitReached?: boolean;
  jobStateAvailable?: boolean;
  applyProgress?: {
    stagedTaskCount: number;
    retiredTaskCount: number;
    rolledBack?: boolean;
  };
}

export interface DistributionRevisionsResponse {
  revisions: DistributionRevisionRecord[];
}

export interface DistributionRevisionDetailResponse {
  revision: DistributionRevisionRecord;
  job: DistributionJobSummary | null;
  jobStateAvailable: boolean;
  storageLossDetected: boolean;
  rolledBackInFirestore: boolean;
}

export interface DistributionRollbackResponse {
  ok: true;
  rolledBack: boolean;
  alreadyRolledBack?: boolean;
  recoveredFromFirestore?: boolean;
  storageLossDetected?: boolean;
  deletedStagedTaskIds: string[];
  restoredTaskIds: string[];
  rollbackAuditRevisionId?: string;
  job: DistributionJobSummary | null;
}

export class DistributionApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly isTimeout: boolean;
  readonly isCancelled: boolean;
  readonly isNetworkError: boolean;
  readonly storageLossDetected: boolean;
  readonly rolledBack: boolean;
  readonly failedStage?: string;
  readonly failedBatchIndex?: number;
  readonly path?: string;
  readonly job?: DistributionJobSummary | null;

  constructor(params: {
    message: string;
    status?: number;
    code?: string;
    retryable?: boolean;
    isTimeout?: boolean;
    isCancelled?: boolean;
    isNetworkError?: boolean;
    storageLossDetected?: boolean;
    rolledBack?: boolean;
    failedStage?: string;
    failedBatchIndex?: number;
    path?: string;
    job?: DistributionJobSummary | null;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = 'DistributionApiError';
    this.status = params.status ?? 0;
    this.code = params.code ?? 'distribution_api_error';
    this.retryable = Boolean(params.retryable);
    this.isTimeout = Boolean(params.isTimeout);
    this.isCancelled = Boolean(params.isCancelled);
    this.isNetworkError = Boolean(params.isNetworkError);
    this.storageLossDetected = Boolean(params.storageLossDetected);
    this.rolledBack = Boolean(params.rolledBack);
    this.failedStage = params.failedStage;
    this.failedBatchIndex = params.failedBatchIndex;
    this.path = params.path;
    this.job = params.job;
  }
}

export interface DistributionApiDeps {
  fetchImpl?: typeof fetch;
  getAuthToken?: () => Promise<string | null> | string | null;
  baseUrl?: string;
}

export function createDistributionApiClient(deps: DistributionApiDeps = {}) {
  const fetchImpl =
    deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const getAuthToken = deps.getAuthToken ?? (async () => null);
  const baseUrl = (deps.baseUrl ?? '').replace(/\/+$/, '');

  async function request<T>(
    endpointPath: string,
    options: {
      method?: 'GET' | 'POST';
      bodyJson?: unknown;
      timeoutMs?: number;
      signal?: AbortSignal;
      requireAuth?: boolean;
    } = {}
  ): Promise<T> {
    const method = options.method ?? (options.bodyJson !== undefined ? 'POST' : 'GET');
    const timeoutMs = options.timeoutMs ?? 45000;
    const requireAuth = options.requireAuth !== false;
    const url = `${baseUrl}${endpointPath}`;
    const headers = new Headers({
      Accept: 'application/json',
    });

    if (options.bodyJson !== undefined) {
      headers.set('Content-Type', 'application/json');
    }

    let token: string | null = null;
    try {
      token = await getAuthToken();
    } catch (err) {
      if (requireAuth) {
        throw new DistributionApiError({
          message: 'Unable to verify your authentication session. Please sign in again.',
          status: 401,
          code: 'unauthenticated',
          retryable: false,
          cause: err,
        });
      }
    }

    if (!token && requireAuth) {
      throw new DistributionApiError({
        message: 'Sign in is required to access the schedule distribution service.',
        status: 401,
        code: 'unauthorized',
        retryable: false,
      });
    }
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    const controller = new AbortController();
    let didTimeout = false;
    let cancelledByCaller = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            didTimeout = true;
            controller.abort(new Error('timeout'));
          }, timeoutMs)
        : null;

    const externalSignal = options.signal;
    const onExternalAbort = () => {
      cancelledByCaller = true;
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: options.bodyJson !== undefined ? JSON.stringify(options.bodyJson) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      if (timer) clearTimeout(timer);
      if ((cancelledByCaller || externalSignal?.aborted) && !didTimeout) {
        throw new DistributionApiError({
          message: 'Preview request cancelled.',
          status: 0,
          code: 'cancelled',
          retryable: false,
          isTimeout: false,
          isCancelled: true,
          isNetworkError: false,
          cause: err,
        });
      }
      const isTimeout =
        didTimeout ||
        (!cancelledByCaller &&
          (controller.signal.aborted ||
            (err instanceof Error && (err.name === 'AbortError' || err.message === 'timeout'))));
      if (isTimeout) {
        throw new DistributionApiError({
          message:
            'The distribution request timed out before the server responded. You can retry safely.',
          status: 504,
          code: 'timeout',
          retryable: true,
          isTimeout: true,
          isCancelled: false,
          isNetworkError: true,
          cause: err,
        });
      }
      throw new DistributionApiError({
        message: 'Unable to reach the PaceFlow distribution API. Check your connection and retry.',
        status: 0,
        code: 'network_error',
        retryable: true,
        isNetworkError: true,
        cause: err,
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }

    const contentType = response.headers?.get?.('content-type') || '';
    let rawText = '';
    try {
      rawText = await response.text();
    } catch (err) {
      throw new DistributionApiError({
        message: `Failed to read response from distribution service (HTTP ${response.status}).`,
        status: response.status,
        code: 'read_error',
        retryable: response.status >= 500,
        cause: err,
      });
    }

    if (looksLikeHtmlResponse(contentType, rawText)) {
      throw new DistributionApiError({
        message:
          response.status === 401 || response.status === 403
            ? `Authentication session expired (HTTP ${response.status}). Refresh and sign in again.`
            : `Distribution API returned HTML instead of JSON (HTTP ${response.status}).`,
        status: response.status,
        code: 'html_response',
        retryable: response.status >= 500,
      });
    }

    let parsed: unknown;
    try {
      parsed = rawText.trim() ? JSON.parse(rawText) : {};
    } catch (err) {
      throw new DistributionApiError({
        message: `Distribution API returned invalid JSON (HTTP ${response.status}).`,
        status: response.status,
        code: 'invalid_json',
        retryable: response.status >= 500,
        cause: err,
      });
    }

    if (!response.ok) {
      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
      const nestedErr =
        obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : null;
      const messageRaw =
        (typeof obj.error === 'string' && obj.error.trim()) ||
        (nestedErr && typeof nestedErr.message === 'string' && nestedErr.message.trim()) ||
        (typeof obj.message === 'string' && obj.message.trim()) ||
        `Distribution request failed (HTTP ${response.status}).`;
      const code =
        (typeof obj.code === 'string' && obj.code.trim()) ||
        (nestedErr && typeof nestedErr.code === 'string' && nestedErr.code.trim()) ||
        `http_${response.status}`;
      const retryable = Boolean(
        obj.retryable ?? nestedErr?.retryable ?? (response.status >= 500 || response.status === 408 || response.status === 429)
      );

      throw new DistributionApiError({
        message: sanitizeDiagnosticText(String(messageRaw), 360),
        status: response.status,
        code,
        retryable,
        isTimeout: response.status === 504 || code === 'timeout',
        storageLossDetected: Boolean(obj.storageLossDetected),
        rolledBack: Boolean(nestedErr?.rolledBack ?? obj.rolledBack),
        failedStage:
          typeof nestedErr?.failedStage === 'string' ? nestedErr.failedStage : undefined,
        failedBatchIndex:
          typeof nestedErr?.failedBatchIndex === 'number' ? nestedErr.failedBatchIndex : undefined,
        path:
          typeof obj.path === 'string'
            ? obj.path
            : typeof nestedErr?.path === 'string'
            ? nestedErr.path
            : undefined,
        job: (obj.job as DistributionJobSummary | null | undefined) ?? undefined,
      });
    }

    return parsed as T;
  }

  return {
    previewDistribution(payload: DistributionPreviewRequest, signal?: AbortSignal) {
      return request<DistributionPreviewResponse>('/api/distribution/preview', {
        method: 'POST',
        bodyJson: payload,
        timeoutMs: 65000,
        signal,
      });
    },

    applyDistribution(payload: DistributionApplyRequest, signal?: AbortSignal) {
      return request<DistributionApplyResponse>('/api/distribution/apply', {
        method: 'POST',
        bodyJson: payload,
        timeoutMs: 65000,
        signal,
      });
    },

    listDistributionJobs(limit = 20, signal?: AbortSignal) {
      return request<DistributionJobListResponse>(
        `/api/distribution/jobs?limit=${encodeURIComponent(String(limit))}`,
        { method: 'GET', timeoutMs: 20000, signal }
      );
    },

    getDistributionJob(jobId: string, signal?: AbortSignal) {
      return request<DistributionJobDetailResponse>(
        `/api/distribution/jobs/${encodeURIComponent(jobId)}`,
        { method: 'GET', timeoutMs: 20000, signal }
      );
    },

    listDistributionRevisions(limit = 30, signal?: AbortSignal) {
      return request<DistributionRevisionsResponse>(
        `/api/distribution/revisions?limit=${encodeURIComponent(String(limit))}`,
        { method: 'GET', timeoutMs: 20000, signal }
      );
    },

    getDistributionRevision(revisionId: string, signal?: AbortSignal) {
      return request<DistributionRevisionDetailResponse>(
        `/api/distribution/revisions/${encodeURIComponent(revisionId)}`,
        { method: 'GET', timeoutMs: 20000, signal }
      );
    },

    getAICapabilities(signal?: AbortSignal) {
      return request<AICapabilitiesResponse>('/api/ai/capabilities', {
        method: 'GET',
        timeoutMs: 12000,
        signal,
        requireAuth: false,
      });
    },

    rollbackDistributionRevision(revisionId: string, signal?: AbortSignal) {
      return request<DistributionRollbackResponse>(
        `/api/distribution/revisions/${encodeURIComponent(revisionId)}/rollback`,
        { method: 'POST', bodyJson: {}, timeoutMs: 65000, signal }
      );
    },
  };
}
