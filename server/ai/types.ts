export type AIProviderId = 'gemini' | 'anthropic' | 'openai';

export type AITaskType =
  | 'daily_planning'
  | 'weekly_planning'
  | 'task_batching'
  | 'reminder_knock'
  | 'coach_chat'
  | 'goal_decomposition'
  | 'milestone_generation'
  | 'task_generation'
  | 'priority_analysis'
  | 'missed_task_recovery'
  | 'weekly_performance_review';

export type AIErrorCode =
  | 'timeout'
  | 'rate_limit'
  | 'server_error'
  | 'invalid_schema'
  | 'auth_error'
  | 'bad_request'
  | 'provider_unavailable'
  | 'unconfigured';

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

export class AIServiceError extends Error {
  readonly code: AIErrorCode;
  readonly provider?: AIProviderId;
  readonly model?: string;
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly executionTrace?: AIExecutionEvent[];
  readonly diagnostics?: AIErrorDiagnostics;

  constructor(params: {
    message: string;
    code: AIErrorCode;
    provider?: AIProviderId;
    model?: string;
    statusCode?: number;
    retryable?: boolean;
    executionTrace?: AIExecutionEvent[];
    diagnostics?: AIErrorDiagnostics;
    cause?: unknown;
  }) {
    super(params.message, params.cause ? { cause: params.cause } : undefined);
    this.name = 'AIServiceError';
    this.code = params.code;
    this.provider = params.provider;
    this.model = params.model;
    this.executionTrace = params.executionTrace;
    this.diagnostics = params.diagnostics;
    this.statusCode =
      params.statusCode ??
      (params.code === 'bad_request' || params.code === 'provider_unavailable'
        ? 400
        : params.code === 'invalid_schema'
        ? 502
        : params.code === 'timeout'
        ? 504
        : params.code === 'rate_limit'
        ? 429
        : 500);
    this.retryable =
      params.retryable ??
      (params.code === 'timeout' ||
        params.code === 'rate_limit' ||
        params.code === 'server_error' ||
        params.code === 'invalid_schema');
  }
}

export interface AIUsageMetrics {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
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
  provider: AIProviderId;
  model: string;
  attempt: number;
  maxRetries: number;
  fallbackModel?: string;
  errorCode?: AIErrorCode;
  statusCode?: number;
  delayMs?: number;
  diagnostics?: AIErrorDiagnostics;
  message: string;
  timestamp: string;
}

export interface AIExecutionMeta {
  requestId: string;
  taskType: AITaskType;
  provider: AIProviderId;
  model: string;
  latencyMs: number;
  attempts: number;
  usedFallback: boolean;
  attemptedModels?: string[];
  usage: AIUsageMetrics;
  timestamp: string;
  executionTrace?: AIExecutionEvent[];
}

export interface AIResponse<T> {
  data: T;
  meta: AIExecutionMeta;
}

export interface TextGenerationParams {
  model: string;
  systemInstruction?: string;
  prompt: string;
  temperature?: number;
  maxOutputTokens?: number;
  signal: AbortSignal;
}

export interface StructuredGenerationParams extends TextGenerationParams {
  schemaName: string;
  jsonSchema: Record<string, unknown>;
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface ChatGenerationParams {
  model: string;
  systemInstruction: string;
  history: ChatTurn[];
  message: string;
  temperature?: number;
  maxOutputTokens?: number;
  signal: AbortSignal;
}

export interface AdapterResult<T> {
  value: T;
  rawText?: string;
  inputTokens: number;
  outputTokens: number;
}

export interface AIProviderAdapter {
  readonly providerId: AIProviderId;
  isConfigured(): boolean;
  supportsModel(model: string): boolean;
  generateText(params: TextGenerationParams): Promise<AdapterResult<string>>;
  generateStructuredJSON<T>(params: StructuredGenerationParams): Promise<AdapterResult<T>>;
  chat(params: ChatGenerationParams): Promise<AdapterResult<string>>;
}

export interface ModelRouteCandidate {
  provider: AIProviderId;
  model: string;
}

export interface ModelRouteConfig {
  primary: ModelRouteCandidate;
  fallbacks: ModelRouteCandidate[];
  defaultTimeoutMs: number;
  defaultTemperature: number;
}

export interface ExecutionOptions {
  preferredProvider?: AIProviderId;
  strictProviderSelection?: boolean;
  preferredModel?: string;
  fallbackModels?: string[];
  speedMode?: 'balanced' | 'fast';
  timeoutMs?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  temperature?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  onExecutionEvent?: (event: AIExecutionEvent) => void | Promise<void>;
}
