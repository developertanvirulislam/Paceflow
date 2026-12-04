import { z } from 'zod';
import { type AIProviderId, AIServiceError } from './types.ts';

export function sanitizeSecretText(message: string): string {
  return message
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/sk-ant-[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[0-9A-Za-z._-]+/gi, 'Bearer [REDACTED_TOKEN]');
}

export function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    const firstNewline = trimmed.indexOf('\n');
    const lastFence = trimmed.lastIndexOf('```');
    if (firstNewline !== -1 && lastFence > firstNewline) {
      return trimmed.slice(firstNewline + 1, lastFence).trim();
    }
  }
  return trimmed;
}

export function parseAndValidateJson<T>(
  rawOrObject: unknown,
  schema: z.ZodType<T>,
  provider?: AIProviderId,
  model?: string
): T {
  let candidate: unknown = rawOrObject;

  if (typeof rawOrObject === 'string') {
    const cleaned = extractJsonText(rawOrObject);
    if (!cleaned) {
      throw new AIServiceError({
        message: 'AI returned an empty JSON response.',
        code: 'invalid_schema',
        provider,
        model,
        statusCode: 502,
        retryable: true,
      });
    }
    try {
      candidate = JSON.parse(cleaned);
    } catch (err) {
      throw new AIServiceError({
        message: 'AI returned malformed JSON output.',
        code: 'invalid_schema',
        provider,
        model,
        statusCode: 502,
        retryable: true,
        cause: err,
      });
    }
  }

  const result = schema.safeParse(candidate);
  if (!result.success) {
    const issueSummary = result.error.issues
      .slice(0, 4)
      .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
      .join('; ');
    throw new AIServiceError({
      message: `AI JSON failed schema validation (${issueSummary}).`,
      code: 'invalid_schema',
      provider,
      model,
      statusCode: 502,
      retryable: true,
      cause: result.error,
    });
  }

  return result.data;
}
