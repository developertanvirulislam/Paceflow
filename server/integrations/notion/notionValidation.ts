import { z } from 'zod';

export function sanitizeNotionText(input: string): string {
  if (!input) return '';
  return input
    .replace(/ntn_[A-Za-z0-9_-]{8,}/g, '[REDACTED_NOTION_TOKEN]')
    .replace(/secret_[A-Za-z0-9_-]{8,}/g, '[REDACTED_NOTION_SECRET]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]');
}

export function getTokenHint(token: string): string {
  const trimmed = typeof token === 'string' ? token.trim() : '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function sanitizeFirestoreId(raw: string): string {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return cleaned || `id_${Date.now()}`;
}

export function normalizeNotionId(id: string): string {
  const raw = typeof id === 'string' ? id.trim() : '';
  const compact = raw.replace(/-/g, '');
  if (/^[0-9a-fA-F]{32}$/.test(compact)) {
    return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`.toLowerCase();
  }
  return raw;
}

export function isValidNotionUuid(id: string): boolean {
  const compact = id.trim().replace(/-/g, '');
  return /^[0-9a-fA-F]{32}$/.test(compact);
}

/**
 * Normalizes truly optional string inputs (undefined, null, or whitespace-only -> undefined).
 * Never used to mask required fields like notionToken.
 */
const optionalTrimmedString = (maxLen: number) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        return trimmed === '' ? undefined : trimmed;
      }
      return val;
    },
    z.string().max(maxLen).optional()
  );

const optionalNotionUuid = (label: string) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        return trimmed === '' ? undefined : trimmed;
      }
      return val;
    },
    z
      .string()
      .max(128, `${label} exceeds maximum length.`)
      .refine((v) => isValidNotionUuid(v), {
        message: `${label} must be a valid 32-character Notion page/database UUID.`,
      })
      .optional()
  );

export const optionalDatabaseIdsSchema = z
  .object({
    goalsDbId: optionalNotionUuid('Goals database ID'),
    milestonesDbId: optionalNotionUuid('Milestones database ID'),
    tasksDbId: optionalNotionUuid('Tasks database ID'),
    reviewsDbId: optionalNotionUuid('Reviews database ID'),
    projectsDbId: optionalNotionUuid('Projects database ID'),
  })
  .optional();

export const connectNotionSchema = z.object({
  notionToken: z.preprocess(
    (val) => {
      if (val === undefined) return undefined;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed === 'undefined' || trimmed === 'null') return '';
        return trimmed;
      }
      return val;
    },
    z
      .string({
        error: 'notionToken must be a valid Notion integration secret string.',
      })
      .min(10, 'notionToken is required and must be at least 10 characters.')
      .max(500, 'notionToken exceeds maximum length.')
      .optional()
  ),
  useStoredCredential: z.boolean().optional().default(false),
  parentPageId: optionalNotionUuid('parentPageId'),
  autoProvision: z.boolean().optional().default(true),
  syncGoals: z.boolean().optional().default(true),
  syncTasks: z.boolean().optional().default(true),
  syncPlanningHistory: z.boolean().optional().default(true),
  databaseIds: optionalDatabaseIdsSchema,
});

export const previewPagesSchema = z.object({
  notionToken: z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val === 'string' && val.trim() === '') return undefined;
      return typeof val === 'string' ? val.trim() : val;
    },
    z
      .string({
        error: 'notionToken must be a string when provided.',
      })
      .min(10, 'notionToken must be at least 10 characters when provided.')
      .max(500, 'notionToken exceeds maximum length.')
      .optional()
  ),
});

export const updateNotionConfigSchema = z.object({
  parentPageId: optionalNotionUuid('parentPageId'),
  syncGoals: z.boolean().optional(),
  syncTasks: z.boolean().optional(),
  syncPlanningHistory: z.boolean().optional(),
  provisionWorkspace: z.boolean().optional().default(false),
});

export const triggerNotionSyncSchema = z.object({
  mode: z.enum(['incremental', 'full']).optional().default('incremental'),
  events: z
    .array(
      z.object({
        entityType: z.enum(['goal', 'task', 'situationLog'], {
          error: 'entityType must be one of: goal, task, situationLog.',
        }),
        entityId: z
          .string({
            error: (issue) =>
              issue.input === undefined
                ? 'entityId is required (received undefined).'
                : 'entityId must be a valid PaceFlow record ID string.',
          })
          .trim()
          .min(1, 'entityId cannot be empty.')
          .max(128)
          .regex(/^[a-zA-Z0-9_-]+$/, 'entityId contains invalid characters.'),
        action: z.enum(['upsert', 'archive']).optional().default('upsert'),
      })
    )
    .max(100)
    .optional(),
});

export const retryNotionSyncSchema = z.object({
  eventId: z.preprocess(
    (val) => (val === undefined || val === null || (typeof val === 'string' && val.trim() === '') ? undefined : typeof val === 'string' ? val.trim() : val),
    z
      .string({
        error: 'eventId must be a string when provided.',
      })
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid event ID format.')
      .optional()
  ),
});

export const syncHistoryQuerySchema = z.object({
  status: z
    .enum(['all', 'pending', 'processing', 'success', 'synced', 'failed', 'retrying', 'skipped'])
    .optional()
    .default('all'),
  entityType: z
    .enum(['all', 'goal', 'task', 'situationLog', 'planningHistory'])
    .optional()
    .default('all'),
  page: z.coerce.number().int().min(1).max(1000).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(15),
});

export interface NotionValidationDiagnostic {
  success: false;
  error: string;
  message: string;
  code: 'NOTION_VALIDATION_ERROR' | 'NOTION_CONFIGURATION_MISSING';
  missingFields: string[];
  issues: Array<{ field: string; message: string }>;
}

export function formatNotionZodError(
  zodError: z.ZodError,
  fallbackContext = 'Notion request validation failed'
): NotionValidationDiagnostic {
  const missingFieldsSet = new Set<string>();
  const issues: Array<{ field: string; message: string }> = [];

  for (const issue of zodError.issues) {
    const field = issue.path.length > 0 ? issue.path.join('.') : 'payload';
    const rawMsg = sanitizeNotionText(issue.message || 'Invalid value.');
    const isUndefinedInput =
      (issue.code === 'invalid_type' && /received undefined/i.test(rawMsg)) ||
      /is required/i.test(rawMsg) ||
      (issue.code === 'too_small' && /minimum|at least|cannot be empty/i.test(rawMsg));

    if (isUndefinedInput && field !== 'payload') {
      missingFieldsSet.add(field);
    }

    const friendlyMessage =
      /expected string, received undefined/i.test(rawMsg)
        ? `${field} is required (received undefined).`
        : rawMsg;

    issues.push({ field, message: friendlyMessage });
  }

  const missingFields = Array.from(missingFieldsSet);
  const summary =
    missingFields.length > 0
      ? `Missing required Notion field(s): ${missingFields.join(', ')}. ${issues[0]?.message || ''}`.trim()
      : issues.length > 0
      ? `${fallbackContext}: ${issues.map((i) => `${i.field} — ${i.message}`).join('; ')}`
      : fallbackContext;

  return {
    success: false,
    error: summary,
    message: summary,
    code: 'NOTION_VALIDATION_ERROR',
    missingFields,
    issues,
  };
}

export interface NotionOptionalEnvOverrides {
  parentPageId?: string;
  databaseIds: {
    goalsDbId?: string;
    milestonesDbId?: string;
    tasksDbId?: string;
    reviewsDbId?: string;
    projectsDbId?: string;
  };
  encryptionKeyConfigured: boolean;
  encryptionKeyVersion: string;
  hasServerApiKey: boolean;
  invalidEnvFields: Array<{ field: string; message: string }>;
}

/**
 * Inspects optional Notion server environment configuration safely without requiring
 * optional database IDs before connection and without masking undefined values.
 */
export function inspectNotionEnvConfig(): NotionOptionalEnvOverrides {
  const invalidEnvFields: Array<{ field: string; message: string }> = [];
  const checkOptionalUuidEnv = (envName: string): string | undefined => {
    const raw = process.env[envName];
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (!isValidNotionUuid(trimmed)) {
      invalidEnvFields.push({
        field: envName,
        message: `${envName} must be a valid 32-character Notion UUID when set.`,
      });
      return undefined;
    }
    return normalizeNotionId(trimmed);
  };

  const encryptionKeyConfigured = Boolean(
    process.env.NOTION_TOKEN_ENCRYPTION_KEY?.trim() || process.env.NOTION_ENCRYPTION_KEY?.trim()
  );

  return {
    parentPageId: checkOptionalUuidEnv('NOTION_PARENT_PAGE_ID'),
    databaseIds: {
      goalsDbId: checkOptionalUuidEnv('NOTION_GOALS_DB_ID'),
      milestonesDbId: checkOptionalUuidEnv('NOTION_MILESTONES_DB_ID'),
      tasksDbId: checkOptionalUuidEnv('NOTION_TASKS_DB_ID'),
      reviewsDbId: checkOptionalUuidEnv('NOTION_REVIEWS_DB_ID'),
      projectsDbId: checkOptionalUuidEnv('NOTION_PROJECTS_DB_ID'),
    },
    encryptionKeyConfigured,
    encryptionKeyVersion: process.env.NOTION_ENCRYPTION_KEY_VERSION?.trim() || 'v1',
    hasServerApiKey: Boolean(process.env.NOTION_API_KEY?.trim()),
    invalidEnvFields,
  };
}

export { optionalTrimmedString };
