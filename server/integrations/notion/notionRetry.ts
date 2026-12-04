import { NotionIntegrationError } from './notionTypes.ts';
import { sanitizeNotionText } from './notionValidation.ts';

export interface ClassifiedNotionError {
  retryable: boolean;
  rateLimited: boolean;
  retryAfterMs?: number;
  message: string;
  statusCode?: number;
  notionCode?: string;
}

export function classifyNotionError(err: unknown): ClassifiedNotionError {
  if (err instanceof NotionIntegrationError) {
    return {
      retryable: err.retryable,
      rateLimited: err.code === 'rate_limit',
      retryAfterMs: err.retryAfterMs,
      message: sanitizeNotionText(err.message),
      statusCode: err.statusCode,
      notionCode: err.notionCode || err.code,
    };
  }

  const anyErr = err as {
    status?: number;
    code?: string;
    message?: string;
    headers?: Record<string, string | string[] | undefined>;
  };

  const status = typeof anyErr?.status === 'number' ? anyErr.status : undefined;
  const code = typeof anyErr?.code === 'string' ? anyErr.code : '';
  const rawMessage = sanitizeNotionText(
    anyErr?.message || (err instanceof Error ? err.message : String(err))
  );

  // Extract Retry-After header when present on HTTP 429
  let retryAfterMs: number | undefined;
  const rawRetryHeader =
    anyErr?.headers?.['retry-after'] ?? anyErr?.headers?.['Retry-After'];
  const headerStr = Array.isArray(rawRetryHeader) ? rawRetryHeader[0] : rawRetryHeader;
  if (headerStr) {
    const seconds = Number(headerStr);
    if (Number.isFinite(seconds) && seconds > 0) {
      retryAfterMs = Math.min(120000, Math.round(seconds * 1000));
    }
  }

  if (status === 429 || code === 'rate_limited') {
    return {
      retryable: true,
      rateLimited: true,
      retryAfterMs: retryAfterMs ?? 2000,
      message: rawMessage || 'Notion API rate limit reached.',
      statusCode: 429,
      notionCode: code || 'rate_limited',
    };
  }

  if (
    status === 401 ||
    code === 'unauthorized' ||
    /api token is invalid/i.test(rawMessage)
  ) {
    return {
      retryable: false,
      rateLimited: false,
      message: 'Notion integration token is invalid or revoked.',
      statusCode: 401,
      notionCode: code || 'unauthorized',
    };
  }

  if (status === 403 || code === 'restricted_resource') {
    return {
      retryable: false,
      rateLimited: false,
      message:
        'Notion integration does not have access to the selected page or database. Share the parent page with your Notion integration.',
      statusCode: 403,
      notionCode: code || 'restricted_resource',
    };
  }

  if (
    (status && status >= 500) ||
    code === 'service_unavailable' ||
    code === 'internal_server_error' ||
    code === 'notionhq_client_request_timeout' ||
    /ECONNRESET|ETIMEDOUT|ENOTFOUND|network|timeout/i.test(rawMessage)
  ) {
    return {
      retryable: true,
      rateLimited: false,
      message: rawMessage || 'Notion service is temporarily unavailable.',
      statusCode: status ?? 502,
      notionCode: code || 'service_unavailable',
    };
  }

  return {
    retryable: false,
    rateLimited: false,
    message: rawMessage || 'Notion API request failed.',
    statusCode: status ?? 400,
    notionCode: code || undefined,
  };
}

export function computeExponentialBackoffMs(
  attempt: number,
  options?: { baseMs?: number; maxMs?: number; retryAfterMs?: number; jitter?: boolean }
): number {
  const baseMs = options?.baseMs ?? 1000;
  const maxMs = options?.maxMs ?? 60 * 60 * 1000; // cap 1 hour for durable retries
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  const withFloor = options?.retryAfterMs ? Math.max(exp, options.retryAfterMs) : exp;
  if (options?.jitter === false) {
    return Math.min(maxMs, Math.round(withFloor));
  }
  const jitterRatio = 0.85 + Math.random() * 0.3;
  return Math.min(maxMs, Math.round(withFloor * jitterRatio));
}

export async function withNotionRetry<T>(
  operation: () => Promise<T>,
  options?: {
    maxAttempts?: number;
    baseDelayMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
  }
): Promise<T> {
  const maxAttempts = options?.maxAttempts ?? 3;
  const baseDelayMs = options?.baseDelayMs ?? 400;
  const sleep =
    options?.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastClassified: ClassifiedNotionError | null = null;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      const classified = classifyNotionError(err);
      lastClassified = classified;

      if (!classified.retryable || attempt >= maxAttempts) {
        throw new NotionIntegrationError({
          message: classified.message,
          code: classified.rateLimited
            ? 'rate_limit'
            : classified.statusCode === 401
            ? 'unauthorized'
            : classified.statusCode === 403
            ? 'forbidden'
            : classified.statusCode === 404
            ? 'not_found'
            : classified.retryable
            ? 'notion_unavailable'
            : 'bad_request',
          notionCode: classified.notionCode,
          statusCode: classified.statusCode,
          retryable: classified.retryable,
          retryAfterMs: classified.retryAfterMs,
          cause: err,
        });
      }

      const delayMs = computeExponentialBackoffMs(attempt, {
        baseMs: baseDelayMs,
        maxMs: 15000,
        retryAfterMs: classified.retryAfterMs,
      });
      await sleep(delayMs);
    }
  }

  throw new NotionIntegrationError({
    message: lastClassified?.message || 'Notion operation failed after retries.',
    code: lastClassified?.rateLimited ? 'rate_limit' : 'notion_unavailable',
    statusCode: lastClassified?.statusCode ?? 502,
    retryable: true,
    cause: lastError,
  });
}
