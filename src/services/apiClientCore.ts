import type {
  AIDistributedTaskDraft,
  AIExecutionEvent,
  AIPlanningMode,
  AIProvidersCatalogResponse,
  AIProviderTestResponse,
  AvailabilityMode,
  BlockedTimeWindow,
  CalendarBusyBlockInput,
  ClassRoutine,
  ClassScheduleException,
  CustomWorkloadValidationResponse,
  EffectiveClassSession,
  EnergyLevel,
  EnvironmentCategory,
  MonthlyTarget,
  MoveNextDayProposalResponse,
  NotificationPreferences,
  NotificationQueueItem,
  PlaceAlarm,
  PlaceAlarmCompletionBehavior,
  PlaceAlarmEvent,
  PlaceAlarmRepeatMode,
  PlaceAlarmTaskSnapshot,
  PlaceAlarmTriggerType,
  PreferredTimeOfDay,
  PushSubscriptionRecord,
  RebalanceSummary,
  RecurringWeekdayAvailability,
  ScheduleAccountingSummary,
  ScheduleRevisionProposal,
  SchedulingConflictDiagnostic,
  SchedulingPreferences,
  SelectableAIProvider,
  SleepOverride,
  SleepScheduleDay,
  SlotConflictDetail,
  SlotValidationResult,
  SubcategoryEntity,
  SwapTasksValidationResponse,
  SwitchTaskValidationResponse,
  TaskFlexibility,
  TaskSession,
  UnscheduledTaskItem,
  WeeklyBalanceSummary,
} from '../types';
import type { WeekdayNumber } from '../../shared/classRoutine';
import type { GeofenceEvaluationResult } from '../../shared/placeAlarm';
import type { PerformanceProfile } from '../../shared/adaptiveLearning';

export type ApiAuthMode = 'auto' | 'required' | 'none';

export interface ApiRequestOptions extends Omit<RequestInit, 'body'> {
  body?: BodyInit | null;
  bodyJson?: unknown;
  authMode?: ApiAuthMode;
  timeoutMs?: number;
}

export interface ApiClientDeps {
  fetchImpl?: typeof fetch;
  getAuthToken?: () => Promise<string | null> | string | null;
  logger?: Pick<Console, 'error'>;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly contentType: string;
  readonly isHtmlResponse: boolean;
  readonly isNetworkError: boolean;
  readonly missingFields?: string[];
  readonly conflicts?: SlotConflictDetail[];
  readonly suggestedFreeSlots?: Array<{ startTime: string; endTime: string }>;

  constructor(params: {
    message: string;
    status?: number;
    code?: string;
    contentType?: string;
    isHtmlResponse?: boolean;
    isNetworkError?: boolean;
    missingFields?: string[];
    conflicts?: SlotConflictDetail[];
    suggestedFreeSlots?: Array<{ startTime: string; endTime: string }>;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = 'ApiClientError';
    this.status = params.status ?? 0;
    this.code = params.code ?? 'api_error';
    this.contentType = params.contentType ?? '';
    this.isHtmlResponse = Boolean(params.isHtmlResponse);
    this.isNetworkError = Boolean(params.isNetworkError);
    this.missingFields = params.missingFields;
    this.conflicts = params.conflicts;
    this.suggestedFreeSlots = params.suggestedFreeSlots;
  }
}

export function sanitizeDiagnosticText(input: string, maxLen = 160): string {
  const cleaned = String(input || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(AIza[0-9A-Za-z_-]{16,}|sk-[A-Za-z0-9_-]{16,}|ntn_[A-Za-z0-9_-]{12,}|secret_[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}...`;
}

export function looksLikeHtmlResponse(contentType: string, rawText: string): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) {
    return true;
  }
  return /^\s*(?:<!doctype\b|<html\b|<head\b|<body\b|<script\b)/i.test(rawText);
}

function buildHtmlErrorMessage(status: number, rawText: string): string {
  const lower = rawText.toLowerCase();
  if (
    status === 401 ||
    status === 403 ||
    status === 302 ||
    lower.includes('__cookie_check') ||
    lower.includes('sign in') ||
    lower.includes('accounts.google.com')
  ) {
    return `Authentication session expired or proxy redirected to a login page (HTTP ${status || 'redirect'}). Refresh the page and sign in again.`;
  }
  if (status >= 500 || status === 502 || status === 504) {
    return `The server or gateway returned an HTML error page instead of JSON (HTTP ${status}). The AI request may have timed out or the backend is temporarily unavailable.`;
  }
  return `The server returned an HTML page instead of JSON (HTTP ${status || 'unknown'}). Check that the API service is running and refresh the page.`;
}

export function createApiClient(deps: ApiClientDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const getAuthToken = deps.getAuthToken ?? (async () => null);
  const logger = deps.logger ?? console;

  async function request<T>(url: string, options: ApiRequestOptions = {}): Promise<T> {
    const {
      bodyJson,
      body: explicitBody,
      authMode = 'auto',
      timeoutMs = 45000,
      headers: rawHeaders,
      signal: externalSignal,
      ...restInit
    } = options;

    const method = (restInit.method || (bodyJson !== undefined ? 'POST' : 'GET')).toUpperCase();
    const headers = new Headers(rawHeaders);

    if (bodyJson !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (!headers.has('Accept')) {
      headers.set('Accept', 'application/json');
    }

    if (authMode !== 'none') {
      let token: string | null = null;
      try {
        token = await getAuthToken();
      } catch (err) {
        if (authMode === 'required') {
          throw new ApiClientError({
            message: 'Unable to verify your sign-in session. Please sign in again.',
            status: 401,
            code: 'unauthorized',
            cause: err,
          });
        }
      }

      if (token && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
      } else if (authMode === 'required' && !headers.has('Authorization')) {
        throw new ApiClientError({
          message: 'Sign in is required to perform this action.',
          status: 401,
          code: 'unauthorized',
        });
      }
    }

    const controller = new AbortController();
    const timeoutHandle =
      timeoutMs > 0 ? setTimeout(() => controller.abort(new Error('timeout')), timeoutMs) : null;

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', () => controller.abort(externalSignal.reason), {
          once: true,
        });
      }
    }

    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...restInit,
        method,
        headers,
        body: bodyJson !== undefined ? JSON.stringify(bodyJson) : explicitBody,
        signal: controller.signal,
      });
    } catch (err) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      const isAbort =
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError');
      const error = isAbort
        ? new ApiClientError({
            message: 'Request timed out while waiting for the PaceFlow server. Please try again.',
            status: 504,
            code: 'timeout',
            isNetworkError: true,
            cause: err,
          })
        : new ApiClientError({
            message:
              'Unable to reach the PaceFlow backend service. Check your connection and try again.',
            status: 0,
            code: 'network_error',
            isNetworkError: true,
            cause: err,
          });

      logger.error('[PaceFlow API]', {
        url,
        method,
        status: error.status,
        code: error.code,
        message: error.message,
      });
      throw error;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    const contentType = response.headers?.get?.('content-type') || '';
    let rawText = '';
    try {
      rawText = await response.text();
    } catch (err) {
      const readErr = new ApiClientError({
        message: `Failed to read response from server (HTTP ${response.status}).`,
        status: response.status,
        code: 'read_error',
        contentType,
        cause: err,
      });
      logger.error('[PaceFlow API]', {
        url,
        method,
        status: response.status,
        contentType,
        code: readErr.code,
      });
      throw readErr;
    }

    // 1. Check for HTML responses BEFORE trying JSON.parse
    if (looksLikeHtmlResponse(contentType, rawText)) {
      const htmlErr = new ApiClientError({
        message: buildHtmlErrorMessage(response.status, rawText),
        status: response.status,
        code: 'html_response',
        contentType,
        isHtmlResponse: true,
      });
      logger.error('[PaceFlow API]', {
        url,
        method,
        status: response.status,
        contentType,
        code: htmlErr.code,
        snippet: sanitizeDiagnosticText(rawText),
      });
      throw htmlErr;
    }

    // 2. Handle empty body cleanly
    if (!rawText.trim()) {
      if (response.status === 204) {
        return undefined as T;
      }
      const emptyErr = new ApiClientError({
        message: response.ok
          ? `Server returned an empty response when JSON data was expected (HTTP ${response.status}).`
          : `Server returned an empty error response (HTTP ${response.status}).`,
        status: response.status,
        code: 'empty_response',
        contentType,
      });
      logger.error('[PaceFlow API]', {
        url,
        method,
        status: response.status,
        contentType,
        code: emptyErr.code,
      });
      throw emptyErr;
    }

    // 3. Parse JSON safely
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      const parseErr = new ApiClientError({
        message: response.ok
          ? `Server returned malformed JSON data (HTTP ${response.status}).`
          : `Server error (HTTP ${response.status}) returned an unreadable response.`,
        status: response.status,
        code: 'invalid_json',
        contentType,
        cause: err,
      });
      logger.error('[PaceFlow API]', {
        url,
        method,
        status: response.status,
        contentType,
        code: parseErr.code,
        snippet: sanitizeDiagnosticText(rawText),
      });
      throw parseErr;
    }

    // 4. Enforce HTTP status check with structured error extraction
    if (!response.ok) {
      const errObj =
        parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
      const serverMsg =
        typeof errObj.error === 'string' && errObj.error.trim()
          ? errObj.error.trim()
          : typeof errObj.message === 'string' && errObj.message.trim()
          ? errObj.message.trim()
          : `Request failed with HTTP ${response.status}.`;
      const serverCode =
        typeof errObj.code === 'string' && errObj.code.trim()
          ? errObj.code.trim()
          : `http_${response.status}`;
      const missingFields = Array.isArray(errObj.missingFields)
        ? errObj.missingFields.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        : undefined;
      const conflicts = Array.isArray(errObj.conflicts)
        ? (errObj.conflicts as SlotConflictDetail[])
        : undefined;
      const suggestedFreeSlots = Array.isArray(errObj.suggestedFreeSlots)
        ? (errObj.suggestedFreeSlots as Array<{ startTime: string; endTime: string }>)
        : undefined;

      const httpErr = new ApiClientError({
        message: sanitizeDiagnosticText(serverMsg, 320),
        status: response.status,
        code: serverCode,
        contentType,
        missingFields: missingFields && missingFields.length > 0 ? missingFields : undefined,
        conflicts,
        suggestedFreeSlots,
      });

      if (
        typeof window !== 'undefined' &&
        (response.status === 429 ||
          serverCode === 'RESOURCE_EXHAUSTED' ||
          serverCode === 'OVER_QUERY_LIMIT' ||
          errObj.quotaExceeded === true)
      ) {
        window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
      }

      logger.error('[PaceFlow API]', {
        url,
        method,
        status: response.status,
        contentType,
        code: httpErr.code,
        message: httpErr.message,
      });
      throw httpErr;
    }

    return parsed as T;
  }

  return { request };
}

export interface DistributeWorkloadParams {
  todayDate: string;
  monthKey: string;
  daysLeftInMonth: number;
  weekDates: string[];
  monthDates?: string[];
  horizon: 'today' | 'week' | 'month' | 'custom';
  customStartDate?: string;
  customEndDate?: string;
  customDates?: string[];
  availableMinutes: number;
  weekendMinutes?: number;
  availabilityMode?: AvailabilityMode;
  dailyAvailabilityOverrides?: Record<string, number>;
  recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
  dailyEnergyOverrides?: Record<string, EnergyLevel>;
  recoveryBufferMinutes?: number;
  mode?: 'plan' | 'rebalance';
  includePendingTasks?: boolean;
  splitLongTasks?: boolean;
  energyLevel: EnergyLevel;
  situationNote: string;
  targets: MonthlyTarget[];
  externalBusyBlocks?: CalendarBusyBlockInput[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  classSessions?: EffectiveClassSession[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  performanceProfile?: PerformanceProfile | null;
  taskExecutionLogs?: import('../../shared/executionHistory').TaskExecutionLog[];
  distributionMode?: 'manual' | 'ai';
  planningMode?: AIPlanningMode;
  preferredProvider?: SelectableAIProvider;
  preferredModel?: string;
  fallbackModels?: string[];
  idempotencyKey?: string;
  existingTasks: Array<{
    id?: string;
    dayDate: string;
    title: string;
    targetId: string;
    category?: string;
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
    plannedUnits: number;
    unitLabel?: string;
    estimatedMinutes?: number;
    timeBlock?: string;
    scheduledTime?: string;
    isDone: boolean;
    locked?: boolean;
    priority?: string;
    dueDate?: string;
    energyRequirement?: string;
    dependsOnTaskIds?: string[];
    preferredTimeOfDay?: PreferredTimeOfDay;
    flexibility?: TaskFlexibility;
    schedulingPreferences?: SchedulingPreferences;
    aiRationale?: string;
  }>;
}

export interface DistributeWorkloadResponse {
  mode?: 'plan' | 'rebalance';
  distributionMode?: 'manual' | 'ai';
  generationMethod?: 'deterministic' | 'ai';
  strategySummary: string;
  weeklyPacingNote: string;
  tasks: AIDistributedTaskDraft[];
  unscheduledTasks?: UnscheduledTaskItem[];
  weeklySummary?: WeeklyBalanceSummary;
  rebalanceSummary?: RebalanceSummary;
  conflictDiagnostics?: SchedulingConflictDiagnostic[];
  validationReport?: {
    conflictsResolved: number;
    capacityAdjustments: number;
    dependencyReorders: number;
    deadlineWarnings: string[];
    accounting?: ScheduleAccountingSummary;
  };
  _aiMeta?: {
    provider: string;
    model: string;
    attempts: number;
    usedFallback: boolean;
    latencyMs: number;
    executionTrace?: AIExecutionEvent[];
  };
}

export interface DistributionComparisonMetrics {
  distributionMode: 'manual' | 'ai';
  generationMethod: 'deterministic' | 'ai';
  provider: string;
  model: string;
  latencyMs: number;
  scheduledTaskCount: number;
  scheduledMinutes: number;
  unscheduledCount: number;
  utilizationPercent: number;
  conflictCount: number;
  preferenceMatchCounts: {
    exact_preferred: number;
    fixed_locked: number;
    fallback_window: number;
    flexible_fit: number;
  };
}

export interface CompareDistributionResponse {
  previewOnly: boolean;
  manual: {
    metrics: DistributionComparisonMetrics;
    result: DistributeWorkloadResponse;
  };
  ai: {
    metrics: DistributionComparisonMetrics;
    result: DistributeWorkloadResponse;
  } | null;
  aiError: {
    message: string;
    code: string;
  } | null;
}

export async function executeFetchAIProvidersCatalog(
  client: ReturnType<typeof createApiClient>,
  options: { discover?: boolean; refresh?: boolean } = { discover: true }
): Promise<AIProvidersCatalogResponse> {
  const qs = new URLSearchParams();
  if (options.discover !== false) qs.set('discover', '1');
  if (options.refresh) qs.set('refresh', '1');
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return client.request<AIProvidersCatalogResponse>(`/api/ai/providers${suffix}`, {
    method: 'GET',
    authMode: 'none',
    cache: 'no-store',
  });
}

export async function executeTestAIProviderConnection(
  client: ReturnType<typeof createApiClient>,
  params: { provider: SelectableAIProvider; model?: string }
): Promise<AIProviderTestResponse> {
  return client.request<AIProviderTestResponse>('/api/ai/providers/test', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
    timeoutMs: 15000,
  });
}

export interface ProposeScheduleRevisionParams {
  todayDate: string;
  monthKey: string;
  daysLeftInMonth: number;
  weekDates: string[];
  triggerReason: string;
  availableMinutes: number;
  weekendMinutes?: number;
  availabilityMode?: AvailabilityMode;
  recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
  recoveryBufferMinutes?: number;
  targets: MonthlyTarget[];
  existingTasks: Array<{
    id?: string;
    dayDate: string;
    title: string;
    targetId: string;
    category?: string;
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
    plannedUnits: number;
    unitLabel?: string;
    estimatedMinutes?: number;
    timeBlock?: string;
    scheduledTime?: string;
    isDone: boolean;
    locked?: boolean;
    priority?: string;
    dueDate?: string;
    dependsOnTaskIds?: string[];
    preferredTimeOfDay?: PreferredTimeOfDay;
    flexibility?: TaskFlexibility;
    schedulingPreferences?: SchedulingPreferences;
    aiRationale?: string;
  }>;
  externalBusyBlocks?: CalendarBusyBlockInput[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  classSessions?: EffectiveClassSession[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
}

export async function executeProposeScheduleRevision(
  client: ReturnType<typeof createApiClient>,
  params: ProposeScheduleRevisionParams
): Promise<ScheduleRevisionProposal> {
  return client.request<ScheduleRevisionProposal>('/api/schedule/propose-revision', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export interface ValidateSlotParams {
  dayDate: string;
  startTime: string;
  durationMinutes: number;
  ignoreTaskId?: string;
  routines?: ClassRoutine[];
  exceptions?: ClassScheduleException[];
  classSessions?: EffectiveClassSession[];
  externalBusyBlocks?: CalendarBusyBlockInput[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  existingTasks?: Array<{
    id: string;
    title: string;
    dayDate: string;
    scheduledTime?: string;
    timeBlock?: string;
    estimatedMinutes: number;
    isDone?: boolean;
    status?: string;
  }>;
}

export async function executeValidateScheduleSlot(
  client: ReturnType<typeof createApiClient>,
  params: ValidateSlotParams
): Promise<SlotValidationResult> {
  return client.request<SlotValidationResult>('/api/schedule/validate-slot', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export interface VapidPublicKeyResponse {
  status: string;
  configured: boolean;
  keyValid?: boolean;
  subjectValid?: boolean;
  publicKey: string;
  subject: string;
  source: 'env' | 'dev_cache' | 'missing';
  diagnostics?: {
    hasPublicKeyEnv: boolean;
    hasPrivateKeyEnv: boolean;
    nodeEnv: string;
    ephemeralDevFallback: boolean;
  };
  warning?: string;
  actionButtonsNote?: string;
}

export async function executeFetchVapidPublicKey(
  client: ReturnType<typeof createApiClient>
): Promise<VapidPublicKeyResponse> {
  return client.request<VapidPublicKeyResponse>('/api/notifications/vapid-public-key', {
    method: 'GET',
    authMode: 'none',
    cache: 'no-store',
  });
}

export async function executeFetchPushSubscriptions(
  client: ReturnType<typeof createApiClient>
): Promise<{ subscriptions: PushSubscriptionRecord[] }> {
  return client.request<{ subscriptions: PushSubscriptionRecord[] }>('/api/notifications/subscriptions', {
    method: 'GET',
    authMode: 'required',
    cache: 'no-store',
  });
}

export async function executeRegisterPushSubscription(
  client: ReturnType<typeof createApiClient>,
  params: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
    deviceLabel?: string;
    userAgent?: string;
  }
): Promise<{ subscription: PushSubscriptionRecord }> {
  return client.request<{ subscription: PushSubscriptionRecord }>('/api/notifications/subscribe', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executeRemovePushSubscription(
  client: ReturnType<typeof createApiClient>,
  subscriptionId: string
): Promise<{ removed: boolean; id: string }> {
  return client.request<{ removed: boolean; id: string }>(
    `/api/notifications/subscriptions/${encodeURIComponent(subscriptionId)}`,
    {
      method: 'DELETE',
      authMode: 'required',
    }
  );
}

export async function executeFetchNotificationPreferences(
  client: ReturnType<typeof createApiClient>
): Promise<{ preferences: NotificationPreferences }> {
  return client.request<{ preferences: NotificationPreferences }>('/api/notifications/preferences', {
    method: 'GET',
    authMode: 'required',
    cache: 'no-store',
  });
}

export async function executeSaveNotificationPreferences(
  client: ReturnType<typeof createApiClient>,
  prefs: Partial<Omit<NotificationPreferences, 'ownerId' | 'updatedAtIso'>>
): Promise<{ preferences: NotificationPreferences }> {
  return client.request<{ preferences: NotificationPreferences }>('/api/notifications/preferences', {
    method: 'PUT',
    authMode: 'required',
    bodyJson: prefs,
  });
}

export async function executeSyncNotificationQueue(
  client: ReturnType<typeof createApiClient>,
  params: {
    tasks: Array<{
      id: string;
      ownerId?: string;
      title: string;
      dayDate: string;
      scheduledTime?: string;
      timeBlock?: string;
      estimatedMinutes: number;
      isDone?: boolean;
      status?: string;
      alarmEnabled?: boolean;
      scheduleRevision?: number;
      dueDate?: string;
    }>;
    classSessions?: EffectiveClassSession[];
    routines?: ClassRoutine[];
    exceptions?: ClassScheduleException[];
    sleepSchedules?: SleepScheduleDay[];
    sleepOverrides?: SleepOverride[];
    dates?: string[];
  }
): Promise<{ status: string; scheduledCount: number; cancelledCount: number; totalExpected: number }> {
  return client.request('/api/notifications/sync-queue', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executeFetchNotificationHistory(
  client: ReturnType<typeof createApiClient>
): Promise<{ items: NotificationQueueItem[] }> {
  return client.request<{ items: NotificationQueueItem[] }>('/api/notifications/history', {
    method: 'GET',
    authMode: 'required',
    cache: 'no-store',
  });
}

export async function executeSendTestPushNotification(
  client: ReturnType<typeof createApiClient>
): Promise<{ deliveredCount: number; expiredRemoved: number }> {
  return client.request<{ deliveredCount: number; expiredRemoved: number }>(
    '/api/notifications/test',
    {
      method: 'POST',
      authMode: 'required',
      bodyJson: {},
    }
  );
}

export async function executeNotificationStartAction(
  client: ReturnType<typeof createApiClient>,
  params: { taskId: string; notificationId?: string }
): Promise<{ task: Record<string, unknown>; session: TaskSession; deduplicated: boolean }> {
  return client.request('/api/notifications/actions/start', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executeNotificationSnoozeAction(
  client: ReturnType<typeof createApiClient>,
  params: { taskId: string; notificationId?: string; minutes?: number }
): Promise<{
  snoozedUntilIso: string;
  snoozeMinutes: number;
  originalScheduledTime?: string;
  originalEstimatedMinutes: number;
  notification: NotificationQueueItem;
}> {
  return client.request('/api/notifications/actions/snooze', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executeNotificationRescheduleAction(
  client: ReturnType<typeof createApiClient>,
  params: {
    taskId: string;
    notificationId?: string;
    newDayDate: string;
    newScheduledTime: string;
    newEstimatedMinutes?: number;
    routines?: ClassRoutine[];
    exceptions?: ClassScheduleException[];
    classSessions?: EffectiveClassSession[];
    externalBusyBlocks?: CalendarBusyBlockInput[];
    blockedWindows?: BlockedTimeWindow[];
    sleepSchedules?: SleepScheduleDay[];
    sleepOverrides?: SleepOverride[];
    existingTasks?: Array<{
      id: string;
      title: string;
      dayDate: string;
      scheduledTime?: string;
      timeBlock?: string;
      estimatedMinutes: number;
      isDone?: boolean;
      status?: string;
    }>;
  }
): Promise<{
  task: Record<string, unknown>;
  scheduleRevision: number;
  cancelledOldNotifications: number;
  newReminder: NotificationQueueItem;
}> {
  return client.request('/api/notifications/actions/reschedule', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executeValidateCustomWorkload(
  client: ReturnType<typeof createApiClient>,
  params: Record<string, unknown>
): Promise<CustomWorkloadValidationResponse> {
  return client.request<CustomWorkloadValidationResponse>('/api/schedule/validate-custom-task', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executeProposeMoveNextDay(
  client: ReturnType<typeof createApiClient>,
  params: Record<string, unknown>
): Promise<MoveNextDayProposalResponse> {
  return client.request<MoveNextDayProposalResponse>('/api/schedule/propose-move-next-day', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executeValidateTaskSwap(
  client: ReturnType<typeof createApiClient>,
  params: Record<string, unknown>
): Promise<SwapTasksValidationResponse> {
  return client.request<SwapTasksValidationResponse>('/api/schedule/validate-swap', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executeValidateSwitchWithBacklog(
  client: ReturnType<typeof createApiClient>,
  params: Record<string, unknown>
): Promise<SwitchTaskValidationResponse> {
  return client.request<SwitchTaskValidationResponse>('/api/schedule/validate-switch', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export interface PlaceAlarmCapabilitiesResponse {
  status: string;
  mapsJsConfigured: boolean;
  geocodingConfigured: boolean;
  timezone: string;
}

export interface CreatePlaceAlarmPayload {
  id?: string;
  linkedTaskId?: string;
  createTask?: {
    title: string;
    description?: string;
    category?: 'reading' | 'skills' | 'business' | 'civic' | 'personal' | 'health';
    priority?: 'critical' | 'high' | 'medium' | 'low';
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
}

export async function executeFetchPlaceAlarmCapabilities(
  client: ReturnType<typeof createApiClient>
): Promise<PlaceAlarmCapabilitiesResponse> {
  return client.request<PlaceAlarmCapabilitiesResponse>('/api/place-alarms/capabilities', {
    method: 'GET',
    authMode: 'none',
    cache: 'no-store',
  });
}

export async function executeListPlaceAlarms(
  client: ReturnType<typeof createApiClient>
): Promise<{ alarms: PlaceAlarm[]; events: PlaceAlarmEvent[] }> {
  return client.request<{ alarms: PlaceAlarm[]; events: PlaceAlarmEvent[] }>('/api/place-alarms', {
    method: 'GET',
    authMode: 'required',
    cache: 'no-store',
  });
}

export async function executeCreatePlaceAlarm(
  client: ReturnType<typeof createApiClient>,
  payload: CreatePlaceAlarmPayload
): Promise<{ alarm: PlaceAlarm; createdTask?: Record<string, unknown> }> {
  return client.request('/api/place-alarms', {
    method: 'POST',
    authMode: 'required',
    bodyJson: payload,
  });
}

export async function executeUpdatePlaceAlarm(
  client: ReturnType<typeof createApiClient>,
  alarmId: string,
  patch: Partial<CreatePlaceAlarmPayload>
): Promise<{ alarm: PlaceAlarm }> {
  return client.request(`/api/place-alarms/${encodeURIComponent(alarmId)}`, {
    method: 'PATCH',
    authMode: 'required',
    bodyJson: patch,
  });
}

export async function executeDeletePlaceAlarm(
  client: ReturnType<typeof createApiClient>,
  alarmId: string
): Promise<{ deleted: boolean; id: string; deletedEventsCount: number }> {
  return client.request(`/api/place-alarms/${encodeURIComponent(alarmId)}`, {
    method: 'DELETE',
    authMode: 'required',
  });
}

export async function executeEvaluatePlaceAlarms(
  client: ReturnType<typeof createApiClient>,
  params: {
    latitude: number;
    longitude: number;
    accuracyMeters: number;
    occurredAtIso?: string;
    sendPushNotification?: boolean;
    tasksSnapshot?: PlaceAlarmTaskSnapshot[];
  }
): Promise<{
  evaluation: GeofenceEvaluationResult;
  createdEvents: PlaceAlarmEvent[];
  pushDeliveredCount: number;
}> {
  return client.request('/api/place-alarms/evaluate', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executePlaceAlarmStartAction(
  client: ReturnType<typeof createApiClient>,
  params: { alarmId: string; taskId?: string; eventId?: string }
): Promise<{ started: boolean; standalone: boolean; task?: Record<string, unknown>; session?: TaskSession }> {
  return client.request('/api/place-alarms/actions/start', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executePlaceAlarmCompleteAction(
  client: ReturnType<typeof createApiClient>,
  params: { alarmId: string; taskId?: string; eventId?: string; confirmed: boolean }
): Promise<{
  completed: boolean;
  alarmAction: 'disabled' | 'deleted' | 'kept_active';
  alarm: PlaceAlarm | null;
  task: PlaceAlarmTaskSnapshot | null;
}> {
  return client.request('/api/place-alarms/actions/complete', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executePlaceAlarmSnoozeAction(
  client: ReturnType<typeof createApiClient>,
  params: { alarmId: string; minutes: number; eventId?: string }
): Promise<{ snoozedUntilIso: string; snoozeMinutes: number; alarm: PlaceAlarm }> {
  return client.request('/api/place-alarms/actions/snooze', {
    method: 'POST',
    authMode: 'required',
    bodyJson: params,
  });
}

export async function executePlaceAlarmGeocode(
  client: ReturnType<typeof createApiClient>,
  address: string,
  regionCode = 'BD'
): Promise<{
  results: Array<{
    placeId: string;
    formattedAddress: string;
    latitude: number;
    longitude: number;
  }>;
}> {
  const qs = new URLSearchParams({ address, regionCode });
  return client.request(`/api/place-alarms/geocode?${qs.toString()}`, {
    method: 'GET',
    authMode: 'required',
    cache: 'no-store',
  });
}

export async function executePlaceAlarmReverseGeocode(
  client: ReturnType<typeof createApiClient>,
  lat: number,
  lng: number
): Promise<{ placeId: string; formattedAddress: string; suggestedName: string }> {
  const qs = new URLSearchParams({ lat: String(lat), lng: String(lng) });
  return client.request(`/api/place-alarms/reverse-geocode?${qs.toString()}`, {
    method: 'GET',
    authMode: 'required',
    cache: 'no-store',
  });
}


