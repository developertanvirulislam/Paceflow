import {
  type AIErrorDiagnostics,
  type AIProviderId,
  type AIQuotaClassification,
  AIServiceError,
} from './types.ts';
import { sanitizeSecretText } from './validation.ts';

function extractHeaderValue(err: unknown, headerName: string): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as Record<string, unknown>;
  const target = headerName.toLowerCase();

  const readFromContainer = (container: unknown): string | undefined => {
    if (!container || typeof container !== 'object') return undefined;
    const maybeHeaders = container as {
      get?: (name: string) => string | null;
      [key: string]: unknown;
    };
    if (typeof maybeHeaders.get === 'function') {
      const val = maybeHeaders.get(headerName) ?? maybeHeaders.get(target);
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
    for (const [k, v] of Object.entries(maybeHeaders)) {
      if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
    return undefined;
  };

  return (
    readFromContainer(obj.headers) ??
    readFromContainer((obj.response as Record<string, unknown> | undefined)?.headers)
  );
}

function parseRetryAfterMs(rawHeader?: string): number | undefined {
  if (!rawHeader) return undefined;
  const trimmed = rawHeader.trim();
  if (!trimmed) return undefined;
  const numericSec = Number(trimmed);
  if (Number.isFinite(numericSec) && numericSec >= 0) {
    return Math.round(numericSec * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

function parseDurationStringMs(raw?: string): number | undefined {
  if (!raw) return undefined;
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return undefined;
  const unit = (match[2] || 's').toLowerCase();
  if (unit === 'ms') return Math.round(value);
  if (unit === 'm') return Math.round(value * 60_000);
  return Math.round(value * 1000);
}

function safeTryParseErrorPayload(err: unknown, rawMsg: string): Record<string, unknown> | null {
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if (obj.error && typeof obj.error === 'object') {
      return obj.error as Record<string, unknown>;
    }
    if (Array.isArray(obj.details) || typeof obj.status === 'string') {
      return obj;
    }
  }
  const firstBrace = rawMsg.indexOf('{');
  const lastBrace = rawMsg.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(rawMsg.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
      if (parsed.error && typeof parsed.error === 'object') {
        return parsed.error as Record<string, unknown>;
      }
      return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function getNumericStatus(err: unknown, parsedPayload: Record<string, unknown> | null): number | undefined {
  if (!err || typeof err !== 'object') {
    if (parsedPayload && typeof parsedPayload.code === 'number') return parsedPayload.code;
    return undefined;
  }
  const obj = err as Record<string, unknown>;
  if (typeof obj.status === 'number') return obj.status;
  if (typeof obj.statusCode === 'number') return obj.statusCode;
  if (typeof obj.code === 'number') return obj.code;
  if (parsedPayload) {
    if (typeof parsedPayload.code === 'number') return parsedPayload.code;
    if (typeof parsedPayload.statusCode === 'number') return parsedPayload.statusCode;
    if (typeof parsedPayload.status === 'number') return parsedPayload.status;
  }
  if (obj.response && typeof obj.response === 'object') {
    const resp = obj.response as Record<string, unknown>;
    if (typeof resp.status === 'number') return resp.status;
  }
  if (obj instanceof Error || typeof obj.message === 'string') {
    const msg = String(obj instanceof Error ? obj.message : obj.message);
    const jsonCodeMatch = msg.match(/"(?:code|status)"\s*:\s*(\d{3})\b/i);
    if (jsonCodeMatch) return Number(jsonCodeMatch[1]);
    const httpMatch = msg.match(/\b(400|401|402|403|404|429|500|502|503|504)\b/);
    if (httpMatch) return Number(httpMatch[1]);
  }
  return undefined;
}

function sanitizeProviderSnippet(text: string): string {
  return sanitizeSecretText(String(text || ''))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260);
}

export function extractProviderErrorDiagnostics(
  err: unknown,
  _provider: AIProviderId,
  model: string,
  attempt?: number
): AIErrorDiagnostics {
  const rawMsg = err instanceof Error ? err.message : String(err || 'Unknown AI provider error');
  const parsed = safeTryParseErrorPayload(err, rawMsg);
  const httpStatus = getNumericStatus(err, parsed);
  const apiErrorCode =
    parsed && (typeof parsed.code === 'string' || typeof parsed.code === 'number')
      ? parsed.code
      : httpStatus;
  const providerStatus =
    parsed && typeof parsed.status === 'string'
      ? sanitizeProviderSnippet(parsed.status)
      : undefined;
  const rawProviderMessage =
    parsed && typeof parsed.message === 'string' ? parsed.message : rawMsg;
  const providerMessage = sanitizeProviderSnippet(rawProviderMessage);

  const retryAfterHeader = extractHeaderValue(err, 'retry-after');
  let retryAfterMs = parseRetryAfterMs(retryAfterHeader);

  let quotaMetric: string | undefined;
  let quotaId: string | undefined;
  let quotaLimitValue: string | undefined;

  const details = Array.isArray(parsed?.details)
    ? (parsed!.details as Array<Record<string, unknown>>)
    : [];
  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue;
    const typeUrl = String(detail['@type'] || '');
    if (typeUrl.includes('RetryInfo') || typeof detail.retryDelay === 'string') {
      const parsedDelay = parseDurationStringMs(
        typeof detail.retryDelay === 'string' ? detail.retryDelay : undefined
      );
      if (parsedDelay !== undefined && (retryAfterMs === undefined || parsedDelay > retryAfterMs)) {
        retryAfterMs = parsedDelay;
      }
    }
    if (typeUrl.includes('QuotaFailure') || Array.isArray(detail.violations)) {
      const violations = Array.isArray(detail.violations)
        ? (detail.violations as Array<Record<string, unknown>>)
        : [];
      const first = violations[0];
      if (first) {
        if (typeof first.quotaMetric === 'string') {
          quotaMetric = sanitizeProviderSnippet(first.quotaMetric);
        }
        if (typeof first.quotaId === 'string') {
          quotaId = sanitizeProviderSnippet(first.quotaId);
        }
        if (first.quotaValue !== undefined) {
          quotaLimitValue = sanitizeProviderSnippet(String(first.quotaValue));
        }
      }
    }
  }

  if (retryAfterMs === undefined) {
    const inlineRetryMatch = providerMessage.match(/retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes)\b/i);
    if (inlineRetryMatch) {
      const unitRaw = inlineRetryMatch[2].toLowerCase();
      const unit = unitRaw.startsWith('ms') ? 'ms' : unitRaw.startsWith('m') ? 'm' : 's';
      retryAfterMs = parseDurationStringMs(`${inlineRetryMatch[1]}${unit}`);
    }
  }

  const lowerAll = `${providerMessage} ${providerStatus || ''} ${quotaId || ''} ${quotaMetric || ''}`.toLowerCase();
  const isAbortOrTimeout =
    (err instanceof Error && err.name === 'AbortError') ||
    lowerAll.includes('timed out') ||
    lowerAll.includes('timeout') ||
    lowerAll.includes('aborted');

  let quotaClassification: AIQuotaClassification = 'unknown';
  let hardQuotaExhausted = false;
  let sharesProjectQuota = false;

  const hasBillingSignal =
    httpStatus === 402 ||
    lowerAll.includes('credit balance') ||
    lowerAll.includes('insufficient credit') ||
    lowerAll.includes('insufficient_quota') ||
    lowerAll.includes('billing') ||
    lowerAll.includes('paid plan') ||
    lowerAll.includes('spend limit') ||
    quotaLimitValue === '0' ||
    /\blimit:\s*0\b/i.test(providerMessage);

  const hasDailySignal =
    lowerAll.includes('perday') ||
    lowerAll.includes('requestsperday') ||
    lowerAll.includes('per_day') ||
    lowerAll.includes('daily') ||
    lowerAll.includes('rpd');

  const hasTpmSignal =
    lowerAll.includes('tokensperminute') ||
    lowerAll.includes('inputtokens') ||
    lowerAll.includes('tokens_per_minute') ||
    lowerAll.includes('tokens per minute') ||
    /\btpm\b/i.test(lowerAll);

  const hasRpmSignal =
    lowerAll.includes('requestsperminute') ||
    lowerAll.includes('requests_per_minute') ||
    lowerAll.includes('requests per minute') ||
    lowerAll.includes('perminute') ||
    /\brpm\b/i.test(lowerAll);

  if (isAbortOrTimeout) {
    quotaClassification = 'timeout';
  } else if (hasBillingSignal) {
    quotaClassification = 'billing_restriction';
    hardQuotaExhausted = true;
    sharesProjectQuota = true;
  } else if (httpStatus === 401 || httpStatus === 403 || lowerAll.includes('permission_denied') || lowerAll.includes('unauthenticated') || lowerAll.includes('api key')) {
    quotaClassification = 'auth_restriction';
    hardQuotaExhausted = true;
    sharesProjectQuota = true;
  } else if (httpStatus === 404 || lowerAll.includes('not_found') || lowerAll.includes('no longer available')) {
    quotaClassification = 'model_unavailable';
    hardQuotaExhausted = true;
  } else if (httpStatus === 400 || lowerAll.includes('invalid_argument') || lowerAll.includes('invalid argument')) {
    quotaClassification = 'invalid_request';
  } else if (
    httpStatus === 429 ||
    providerStatus === 'RESOURCE_EXHAUSTED' ||
    lowerAll.includes('resource_exhausted') ||
    lowerAll.includes('rate limit') ||
    lowerAll.includes('quota')
  ) {
    if (hasDailySignal) {
      quotaClassification = 'daily_quota';
      hardQuotaExhausted = true;
      sharesProjectQuota = !lowerAll.includes('permodel');
    } else if (hasTpmSignal) {
      quotaClassification = 'tpm_limit';
    } else if (hasRpmSignal) {
      quotaClassification = 'rpm_limit';
    } else if (retryAfterMs !== undefined && retryAfterMs >= 60_000) {
      quotaClassification = 'daily_quota';
      hardQuotaExhausted = true;
    } else {
      quotaClassification = 'rpm_limit';
    }
  } else if (
    httpStatus === 503 ||
    providerStatus === 'UNAVAILABLE' ||
    lowerAll.includes('service unavailable') ||
    lowerAll.includes('service_unavailable') ||
    lowerAll.includes('high demand') ||
    lowerAll.includes('overloaded') ||
    lowerAll.includes('unavailable')
  ) {
    quotaClassification = 'temporary_overload';
  }

  return {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(apiErrorCode !== undefined ? { apiErrorCode } : {}),
    ...(providerStatus ? { providerStatus } : {}),
    providerMessage,
    ...(retryAfterHeader ? { retryAfterHeader } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    model,
    ...(attempt !== undefined ? { attempt } : {}),
    quotaClassification,
    ...(quotaMetric ? { quotaMetric } : {}),
    ...(quotaId ? { quotaId } : {}),
    ...(quotaLimitValue ? { quotaLimitValue } : {}),
    ...(hardQuotaExhausted ? { hardQuotaExhausted } : {}),
    ...(sharesProjectQuota ? { sharesProjectQuota } : {}),
  };
}

export function normalizeProviderError(
  err: unknown,
  provider: AIProviderId,
  model: string,
  attempt?: number
): AIServiceError {
  if (err instanceof AIServiceError) {
    if (err.diagnostics || attempt === undefined) return err;
    return new AIServiceError({
      message: err.message,
      code: err.code,
      provider: err.provider ?? provider,
      model: err.model ?? model,
      statusCode: err.statusCode,
      retryable: err.retryable,
      executionTrace: err.executionTrace,
      diagnostics: {
        httpStatus: err.statusCode,
        model: err.model ?? model,
        attempt,
        quotaClassification:
          err.code === 'timeout'
            ? 'timeout'
            : err.code === 'rate_limit'
            ? 'rpm_limit'
            : err.code === 'auth_error'
            ? 'auth_restriction'
            : err.code === 'bad_request'
            ? 'invalid_request'
            : 'temporary_overload',
        providerMessage: sanitizeProviderSnippet(err.message),
      },
      cause: err,
    });
  }

  const diag = extractProviderErrorDiagnostics(err, provider, model, attempt);
  const status = diag.httpStatus;
  const safeMsg = diag.providerMessage || 'Unknown AI provider error';

  if (diag.quotaClassification === 'timeout') {
    return new AIServiceError({
      message: `${provider} (${model}) request timed out.`,
      code: 'timeout',
      provider,
      model,
      statusCode: 504,
      retryable: true,
      diagnostics: diag,
      cause: err,
    });
  }

  if (diag.quotaClassification === 'billing_restriction') {
    return new AIServiceError({
      message: `${provider} (${model}) blocked by billing or quota credit limits: ${safeMsg}`,
      code: 'unconfigured',
      provider,
      model,
      statusCode: status === 402 ? 402 : 429,
      retryable: false,
      diagnostics: diag,
      cause: err,
    });
  }

  if (diag.quotaClassification === 'auth_restriction') {
    return new AIServiceError({
      message: `${provider} authentication or permission failed (${status === 403 ? 403 : 401}). Verify server GEMINI_API_KEY configuration.`,
      code: 'auth_error',
      provider,
      model,
      statusCode: status === 401 || status === 403 ? status : 401,
      retryable: false,
      diagnostics: diag,
      cause: err,
    });
  }

  if (diag.quotaClassification === 'model_unavailable') {
    return new AIServiceError({
      message: `${provider} (${model}) was not found or is unavailable (404): ${safeMsg}`,
      code: 'server_error',
      provider,
      model,
      statusCode: 404,
      retryable: false,
      diagnostics: diag,
      cause: err,
    });
  }

  if (diag.quotaClassification === 'invalid_request') {
    return new AIServiceError({
      message: `${provider} (${model}) rejected request payload (400): ${safeMsg}`,
      code: 'bad_request',
      provider,
      model,
      statusCode: 400,
      retryable: false,
      diagnostics: diag,
      cause: err,
    });
  }

  if (
    diag.quotaClassification === 'daily_quota' ||
    diag.quotaClassification === 'rpm_limit' ||
    diag.quotaClassification === 'tpm_limit'
  ) {
    const label =
      diag.quotaClassification === 'daily_quota'
        ? 'daily quota exhausted'
        : diag.quotaClassification === 'tpm_limit'
        ? 'token-per-minute (TPM) limit exceeded'
        : 'requests-per-minute (RPM) limit exceeded';
    return new AIServiceError({
      message: `${provider} (${model}) ${label} (429)${
        diag.retryAfterMs ? ` · retry after ${Math.ceil(diag.retryAfterMs / 1000)}s` : ''
      }.`,
      code: 'rate_limit',
      provider,
      model,
      statusCode: 429,
      // Hard daily quota exhaustion should immediately move to fallback or abort rather than wasting retries
      retryable: !diag.hardQuotaExhausted,
      diagnostics: diag,
      cause: err,
    });
  }

  if (diag.quotaClassification === 'temporary_overload') {
    return new AIServiceError({
      message: `${provider} (${model}) is temporarily unavailable (503 UNAVAILABLE).`,
      code: 'server_error',
      provider,
      model,
      statusCode: 503,
      retryable: true,
      diagnostics: diag,
      cause: err,
    });
  }

  return new AIServiceError({
    message: `${provider} (${model}) failed: ${safeMsg}`,
    code: 'server_error',
    provider,
    model,
    statusCode: status && status >= 500 ? status : 502,
    retryable: true,
    diagnostics: diag,
    cause: err,
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(
      Object.assign(new Error('Operation aborted while waiting to retry.'), { name: 'AbortError' })
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        Object.assign(new Error('Operation aborted while waiting to retry.'), { name: 'AbortError' })
      );
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const MAX_INLINE_RETRY_WAIT_MS = 8000;

export async function withTimeoutAndRetry<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  opts: {
    provider: AIProviderId;
    model: string;
    timeoutMs: number;
    maxRetries: number;
    backoffBaseMs?: number;
    signal?: AbortSignal;
    onAttemptStart?: (info: { attempt: number; totalMaxAttempts: number }) => void | Promise<void>;
    onAttemptError?: (info: {
      attempt: number;
      totalMaxAttempts: number;
      error: AIServiceError;
    }) => void | Promise<void>;
    onRetry?: (info: {
      attempt: number;
      maxRetries: number;
      delayMs: number;
      error: AIServiceError;
    }) => void | Promise<void>;
  }
): Promise<{ result: T; attempts: number }> {
  let lastError: AIServiceError | null = null;
  const totalMaxAttempts = Math.max(1, opts.maxRetries + 1);
  const baseUnitMs = Math.max(1, Math.min(2000, opts.backoffBaseMs ?? 450));

  for (let attempt = 1; attempt <= totalMaxAttempts; attempt++) {
    if (opts.signal?.aborted) {
      throw Object.assign(new Error('Planning job aborted before AI attempt.'), {
        name: 'AbortError',
      });
    }

    await opts.onAttemptStart?.({ attempt, totalMaxAttempts });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onExternalAbort = () => {
      controller.abort(opts.signal?.reason);
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        controller.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = Object.assign(
            new Error(`${opts.provider} (${opts.model}) request timed out after ${opts.timeoutMs}ms.`),
            { name: 'AbortError' }
          );
          controller.abort(timeoutErr);
          reject(timeoutErr);
        }, Math.max(1, opts.timeoutMs));
      });

      const externalAbortPromise = opts.signal
        ? new Promise<never>((_, reject) => {
            if (opts.signal!.aborted) {
              reject(
                Object.assign(new Error('Operation aborted by caller.'), { name: 'AbortError' })
              );
              return;
            }
            opts.signal!.addEventListener(
              'abort',
              () =>
                reject(
                  Object.assign(new Error('Operation aborted by caller.'), { name: 'AbortError' })
                ),
              { once: true }
            );
          })
        : null;

      const racers: Array<Promise<T>> = [operation(controller.signal), timeoutPromise];
      if (externalAbortPromise) racers.push(externalAbortPromise);

      const result = await Promise.race(racers);
      return { result, attempts: attempt };
    } catch (err) {
      if (opts.signal?.aborted) {
        throw err;
      }
      const normalized = normalizeProviderError(err, opts.provider, opts.model, attempt);
      lastError = normalized;

      await opts.onAttemptError?.({ attempt, totalMaxAttempts, error: normalized });

      const recommendedWaitMs = normalized.diagnostics?.retryAfterMs;
      // Respect provider Retry-After wait time up to interactive ceiling; if provider tells us to wait longer than ceiling, stop retrying this candidate immediately so fallback can run cleanly.
      const waitExceedsCeiling =
        recommendedWaitMs !== undefined && recommendedWaitMs > MAX_INLINE_RETRY_WAIT_MS;

      const canRetry =
        normalized.retryable &&
        !normalized.diagnostics?.hardQuotaExhausted &&
        !waitExceedsCeiling &&
        attempt < totalMaxAttempts;

      if (!canRetry) {
        throw normalized;
      }

      const expDelay = Math.min(4000, baseUnitMs * Math.pow(2, attempt - 1));
      const jitterCap = Math.min(250, Math.max(5, Math.round(baseUnitMs * 0.5)));
      const jitter = Math.floor(Math.random() * jitterCap);
      const baseWithJitter = expDelay + jitter;
      const delayMs =
        recommendedWaitMs !== undefined
          ? Math.min(MAX_INLINE_RETRY_WAIT_MS, Math.max(baseWithJitter, recommendedWaitMs))
          : baseWithJitter;

      if (normalized.diagnostics) {
        normalized.diagnostics.retryDelayMs = delayMs;
      }

      await opts.onRetry?.({
        attempt,
        maxRetries: Math.max(0, totalMaxAttempts - 1),
        delayMs,
        error: normalized,
      });
      await sleep(delayMs, opts.signal);
    } finally {
      if (timer) clearTimeout(timer);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  throw (
    lastError ??
    new AIServiceError({
      message: `${opts.provider} (${opts.model}) failed after retries.`,
      code: 'server_error',
      provider: opts.provider,
      model: opts.model,
    })
  );
}
