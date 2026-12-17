import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type {
  AvailabilityMode,
  RecurringWeekdayAvailability,
} from '../shared/capacityEngine.ts';
import {
  type BlockedTimeWindow,
  type ClassRoutine,
  type ClassScheduleException,
  computeEffectiveClassSessions,
  DEFAULT_USER_TIMEZONE,
  detectTasksAffectedByClassSessions,
  type EffectiveClassSession,
  getTodayDateInTimeZone,
  validateTaskTimeSlot,
  type WeekdayNumber,
} from '../shared/classRoutine.ts';
import type { EnvironmentCategory } from '../shared/environments.ts';
import type { SubcategoryEntity } from '../shared/recurrenceEngine.ts';
import {
  expandSleepWindowsForDates,
  isTimeInSleepProtectedWindow,
  type SleepOverride,
  type SleepScheduleDay,
} from '../shared/sleepSchedule.ts';
import { aiService as defaultAIService, type AIProviderId } from './ai/aiService.ts';
import {
  getAIProvidersCatalog,
  getAIProvidersCatalogWithDiscovery,
  getChatGPTAccountStatus,
  testProviderConnection,
} from './ai/providers.ts';
import { AIServiceError } from './ai/types.ts';
import { AI_RATE_LIMIT, KNOCK_RATE_LIMIT, createPerUserRateLimit } from './http/perUserRateLimit.ts';
import { sanitizeSecretText } from './ai/validation.ts';
import {
  createFirebaseAuthMiddleware,
  type TokenVerifier,
  verifyFirebaseIdToken,
  verifyFirebaseUserToken,
} from './integrations/notion/notionAuth.ts';
import { defaultNotionClientFactory } from './integrations/notion/notionClient.ts';
import type { OutboxEnqueueInput } from './integrations/notion/notionQueue.ts';
import { NotionService } from './integrations/notion/notionService.ts';
import { FirestoreNotionStore } from './integrations/notion/notionStore.ts';
import { NotionSyncEngine } from './integrations/notion/notionSync.ts';
import { sanitizeNotionText } from './integrations/notion/notionValidation.ts';
import { FirestoreGoogleAuthStore } from './integrations/google/googleAuthStore.ts';
import {
  defaultGoogleOAuthAdapter,
  GoogleWorkspaceService,
} from './integrations/google/googleService.ts';
import { createDistributionRouter, type DistributionRouterDeps } from './routes/distributionRoutes.ts';
import { createGoogleRouter, type GoogleRouterDeps } from './routes/googleRoutes.ts';
import {
  createNotificationRouter,
  type NotificationRouterDeps,
} from './routes/notificationRoutes.ts';
import { createNotionRouter, type NotionRouterDeps } from './routes/notionRoutes.ts';
import {
  createPlaceAlarmRouter,
  type PlaceAlarmRouterDeps,
} from './routes/placeAlarmRoutes.ts';
import {
  proposeMoveToNextDay,
  validateCustomWorkloadPlacement,
  validateSwitchWithBacklog,
  validateTaskSwap,
} from './scheduling/manualControl.ts';
import { type ExternalBusyBlock, validateAndResolveSchedule } from './scheduling/validator.ts';
import { createWhatsAppWebhookHandler } from '../src/utils/webhookHelper.ts';

interface RequestWithRawBody extends Request {
  rawBody?: Buffer;
}

interface TargetInput {
  id: string;
  title: string;
  category: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  unitLabel: string;
  totalUnits: number;
  completedUnits: number;
  priority: string;
  paused: boolean;
  notes: string;
  dueDate?: string;
}

interface ExistingTaskInput {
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
  priority?: 'critical' | 'high' | 'medium' | 'low' | string;
  dueDate?: string;
  aiRationale?: string;
}

interface BatchTaskInput {
  id: string;
  title: string;
  category: string;
  estimatedMinutes: number;
  timeBlock: string;
  scheduledTime?: string;
  aiRationale?: string;
}

interface BatchRequestBody {
  todayDate: string;
  tasks: BatchTaskInput[];
  preferredProvider?: AIProviderId;
  preferredModel?: string;
}

interface KnockRequestBody {
  taskTitle: string;
  scheduledTime: string;
  plannedUnits?: number;
  unitLabel?: string;
  estimatedMinutes?: number;
  category?: string;
  whatsappNumber?: string;
  knockStyle?: 'banglish' | 'english' | 'coach';
}

interface ChatTurnInput {
  role: 'user' | 'model';
  text: string;
}

interface ChatRequestBody {
  history?: ChatTurnInput[];
  message: string;
  coachRole?: 'coach' | 'strategist' | 'banglish';
  speedMode?: 'balanced' | 'fast';
  preferredProvider?: AIProviderId;
  preferredModel?: string;
  workspaceContext?: {
    todayDate?: string;
    monthKey?: string;
    activeTargets?: Array<{
      title: string;
      completedUnits: number;
      totalUnits: number;
      unitLabel: string;
    }>;
    todayTasks?: Array<{
      title: string;
      scheduledTime?: string;
      isDone: boolean;
      estimatedMinutes: number;
    }>;
  };
}

interface PlanHelperRequestBody {
  taskType: 'goal_decomposition' | 'task_generation' | 'missed_task_recovery';
  goalTitle: string;
  unitLabel?: string;
  remainingUnits?: number;
  daysLeftInMonth?: number;
  dailyCapacityMinutes?: number;
  missedTaskTitle?: string;
  contextNote?: string;
  preferredProvider?: AIProviderId;
  preferredModel?: string;
}



const batchOutputZod = z.object({
  summary: z.string(),
  batches: z.array(
    z.object({
      batchName: z.string(),
      contextTag: z.string(),
      recommendedTimeBlock: z.string(),
      startTime: z.string(),
      switchingSavingsNote: z.string(),
      items: z.array(
        z.object({
          taskId: z.string(),
          suggestedTime: z.string(),
        })
      ),
    })
  ),
});

const BATCH_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: '1-2 sentence overview of how batching reduces daily switching overhead.',
    },
    batches: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          batchName: { type: 'string' },
          contextTag: { type: 'string' },
          recommendedTimeBlock: { type: 'string' },
          startTime: { type: 'string' },
          switchingSavingsNote: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                taskId: { type: 'string' },
                suggestedTime: { type: 'string' },
              },
              required: ['taskId', 'suggestedTime'],
            },
          },
        },
        required: [
          'batchName',
          'contextTag',
          'recommendedTimeBlock',
          'startTime',
          'switchingSavingsNote',
          'items',
        ],
      },
    },
  },
  required: ['summary', 'batches'],
};

const planHelperOutputZod = z.object({
  summary: z.string(),
  steps: z.array(
    z.object({
      title: z.string(),
      plannedUnits: z.number(),
      estimatedMinutes: z.number(),
      recommendedTimeBlock: z.string(),
      rationale: z.string(),
    })
  ),
});

const PLAN_HELPER_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          plannedUnits: { type: 'number' },
          estimatedMinutes: { type: 'number' },
          recommendedTimeBlock: { type: 'string' },
          rationale: { type: 'string' },
        },
        required: ['title', 'plannedUnits', 'estimatedMinutes', 'recommendedTimeBlock', 'rationale'],
      },
    },
  },
  required: ['summary', 'steps'],
};

function respondWithAIError(res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof AIServiceError) {
    res.status(err.statusCode).json({
      error: sanitizeSecretText(err.message),
      code: err.code,
    });
    return;
  }
  const msg = err instanceof Error ? sanitizeSecretText(err.message) : fallbackMessage;
  res.status(500).json({
    error: msg || fallbackMessage,
    code: 'server_error',
  });
}

export interface ServerAppDeps {
  aiService?: Pick<
    typeof defaultAIService,
    'getCapabilities' | 'getUsageSummary' | 'generateText' | 'generateStructured' | 'chat'
  >;
  tokenVerifier?: TokenVerifier;
  notionTokenVerifier?: TokenVerifier;
  notionDeps?: NotionRouterDeps;
  googleDeps?: GoogleRouterDeps;
  distributionDeps?: DistributionRouterDeps;
  notificationDeps?: NotificationRouterDeps;
  placeAlarmDeps?: PlaceAlarmRouterDeps;
  onNotificationProcessorReady?: (runDue: (now?: Date) => Promise<unknown>) => void;
  providerTester?: typeof testProviderConnection;
  providersCatalogFn?: typeof getAIProvidersCatalog;
  /** Per-user budgets for paid or message-sending endpoints (tests shrink them). */
  aiRateLimit?: { max: number; windowMs: number };
  knockRateLimit?: { max: number; windowMs: number };
}

export function createServerApp(deps: ServerAppDeps = {}): Express {
  const aiService = deps.aiService ?? defaultAIService;
  const apiTokenVerifier = deps.tokenVerifier ?? verifyFirebaseUserToken;
  const notionTokenVerifier = deps.notionTokenVerifier ?? deps.tokenVerifier ?? verifyFirebaseIdToken;
  const requireApiAuth = createFirebaseAuthMiddleware(apiTokenVerifier);
  const aiRateLimit = createPerUserRateLimit({ scope: 'AI', ...(deps.aiRateLimit ?? AI_RATE_LIMIT) });
  const knockRateLimit = createPerUserRateLimit({ scope: 'reminder', ...(deps.knockRateLimit ?? KNOCK_RATE_LIMIT) });

  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(
    express.json({
      limit: '2mb',
      verify: (req: RequestWithRawBody, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  // Public health & capability discovery endpoints
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  app.get('/api/ai/capabilities', (_req, res) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      ...aiService.getCapabilities(),
    });
  });

  app.get('/api/ai/usage', (_req, res) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      ...aiService.getUsageSummary(),
    });
  });

  app.get('/api/ai/providers', async (req, res) => {
    let uid: string | undefined;
    try {
      const authHeader = req.header('authorization') || req.header('Authorization') || '';
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (match?.[1]) {
        const verified = await apiTokenVerifier(match[1].trim());
        uid = verified.uid;
      }
    } catch {
      // Optional auth lookup for user-scoped OAuth status; fallback safely to anonymous catalog
    }
    const shouldDiscover = req.query.discover === '1' || req.query.discover === 'true';
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    if (deps.providersCatalogFn) {
      res.json(deps.providersCatalogFn(uid));
      return;
    }
    if (shouldDiscover) {
      res.json(await getAIProvidersCatalogWithDiscovery(uid, forceRefresh));
      return;
    }
    res.json(getAIProvidersCatalog(uid));
  });

  app.post('/api/ai/providers/test', requireApiAuth, aiRateLimit, async (req, res) => {
    try {
      const body = (req.body || {}) as { provider?: string; model?: string };
      const provider = body.provider === 'openai' ? 'openai' : body.provider === 'gemini' ? 'gemini' : null;
      if (!provider) {
        res.status(400).json({
          error: 'provider must be "gemini" or "openai".',
          code: 'bad_request',
        });
        return;
      }
      const model = typeof body.model === 'string' ? body.model.trim() : undefined;
      const uid = (req as { authUser?: { uid: string } }).authUser?.uid;
      const tester = deps.providerTester ?? testProviderConnection;
      const result = await tester({ provider, model, uid });
      res.status(200).json(result);
    } catch (err: unknown) {
      respondWithAIError(res, err, 'Failed to test AI provider connection.');
    }
  });

  app.get('/api/ai/oauth/chatgpt/start', requireApiAuth, (req, res) => {
    const uid = (req as { authUser?: { uid: string } }).authUser?.uid;
    const status = getChatGPTAccountStatus(uid);
    if (!status.configured) {
      res.status(503).json({
        error: status.message,
        code: 'chatgpt_oauth_unconfigured',
        status,
      });
      return;
    }
    res.status(501).json({
      error: 'Interactive ChatGPT OAuth PKCE authorization redirect is not enabled on this deployment.',
      code: 'chatgpt_oauth_not_implemented',
      status,
    });
  });

  app.get('/api/ai/oauth/chatgpt/callback', (_req, res) => {
    const status = getChatGPTAccountStatus();
    res.status(status.configured ? 501 : 503).json({
      error: status.message,
      code: status.configured ? 'chatgpt_oauth_not_implemented' : 'chatgpt_oauth_unconfigured',
    });
  });

  app.get('/api/reminders/capabilities', (_req, res) => {
    const hasCloudToken = Boolean(process.env.WHATSAPP_CLOUD_TOKEN);
    const hasPhoneNumberId = Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID);
    const hasCloudApi = hasCloudToken && hasPhoneNumberId;
    const hasWebhook = Boolean(process.env.WHATSAPP_WEBHOOK_URL);
    const aiCaps = aiService.getCapabilities();
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      whatsappCloudConfigured: hasCloudApi,
      hasCloudToken,
      hasPhoneNumberId,
      webhookConfigured: hasWebhook,
      geminiConfigured: aiCaps.providers.gemini,
      aiProviders: aiCaps.providers,
    });
  });

  // Legacy /api/ai/distribute endpoint retired in favor of /api/distribution/preview and /api/distribution/apply
  app.all('/api/ai/distribute', requireApiAuth, (_req, res) => {
    res.status(410).json({
      error:
        'Legacy /api/ai/distribute endpoint has been retired. Use /api/distribution/preview and /api/distribution/apply.',
      code: 'legacy_endpoint_retired',
    });
  });

  app.post('/api/ai/batch', requireApiAuth, aiRateLimit, async (req, res) => {
    try {
      const body = req.body as BatchRequestBody;
      const rawTasks = Array.isArray(body?.tasks) ? body.tasks : [];
      if (rawTasks.length < 2) {
        res.status(400).json({
          error: 'At least 2 pending tasks are needed to suggest context batches.',
          code: 'bad_request',
        });
        return;
      }

      const validTaskMap = new Map(rawTasks.map((t) => [t.id, t]));

      const prompt = `You are PaceFlow's context-switching minimization expert.
Analyze the user's pending tasks for ${body.todayDate || 'today'} and group them into 2 to 4 cohesive batches so similar cognitive modes, tools, or domains happen back-to-back without context switching.

Pending Tasks:
${JSON.stringify(rawTasks.slice(0, 25), null, 2)}

Rules:
1. Assign EVERY provided task id to exactly ONE batch. Do not invent or omit task IDs.
2. Group tasks that share context (e.g., deep reading/study together, Fabricode & TaRar creative/campaign work together, calls/outreach/civic coordination together, family/errands together).
3. Recommend one "recommendedTimeBlock" per batch ('morning' | 'afternoon' | 'evening' | 'anytime') and a realistic "startTime" ("HH:MM" 24-hour).
4. Within each batch, assign contiguous back-to-back "suggestedTime" ("HH:MM" 24-hour) values starting at the batch's startTime based on each task's estimatedMinutes.
5. Keep batchName concise (max 60 chars), contextTag short (max 30 chars), and switchingSavingsNote practical (1 short sentence).`;

      const { data: parsed, meta } = await aiService.generateStructured({
        taskType: 'task_batching',
        schemaName: 'paceflow_task_batching',
        jsonSchema: BATCH_JSON_SCHEMA,
        zodSchema: batchOutputZod,
        systemInstruction:
          'You are PaceFlow AI Batching Engine. Return strictly valid JSON matching the schema and use only exact task IDs from the input.',
        prompt,
        options: {
          preferredProvider: body.preferredProvider,
          preferredModel: body.preferredModel,
        },
      });

      const allowedBlocks = new Set(['morning', 'afternoon', 'evening', 'anytime']);
      const blockDefaults: Record<string, string> = {
        morning: '08:30',
        afternoon: '14:00',
        evening: '19:30',
        anytime: '11:00',
      };
      const seenTaskIds = new Set<string>();

      const sanitizedBatches = (parsed.batches ?? [])
        .map((batch) => {
          const block = allowedBlocks.has(String(batch.recommendedTimeBlock))
            ? String(batch.recommendedTimeBlock)
            : 'anytime';
          const rawStart = String(batch.startTime || '').trim();
          const startTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawStart)
            ? rawStart
            : blockDefaults[block] || '09:00';

          const cleanItems = (batch.items ?? [])
            .filter((it) => {
              const id = String(it?.taskId || '');
              if (!id || !validTaskMap.has(id) || seenTaskIds.has(id)) return false;
              seenTaskIds.add(id);
              return true;
            })
            .map((it) => {
              const id = String(it.taskId);
              const rawT = String(it.suggestedTime || '').trim();
              const suggestedTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawT) ? rawT : startTime;
              return { taskId: id, suggestedTime };
            });

          return {
            batchName: String(batch.batchName || 'Focused Context Block').slice(0, 80),
            contextTag: String(batch.contextTag || 'Focused Context').slice(0, 40),
            recommendedTimeBlock: block,
            startTime,
            switchingSavingsNote: String(
              batch.switchingSavingsNote || 'Groups similar work to preserve momentum.'
            ).slice(0, 240),
            items: cleanItems,
          };
        })
        .filter((b) => b.items.length > 0);

      const missingTasks = rawTasks.filter((t) => !seenTaskIds.has(t.id));
      if (missingTasks.length > 0) {
        sanitizedBatches.push({
          batchName: 'Remaining Flexible Items',
          contextTag: 'Flexible Wrap-Up',
          recommendedTimeBlock: 'anytime',
          startTime: '17:00',
          switchingSavingsNote: 'Batches remaining standalone steps together at the end of your day.',
          items: missingTasks.map((t) => ({
            taskId: t.id,
            suggestedTime:
              t.scheduledTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(t.scheduledTime)
                ? t.scheduledTime
                : '17:00',
          })),
        });
      }

      res.json({
        summary: String(
          parsed.summary || 'Grouped related tasks into contiguous blocks to reduce context switching.'
        ).slice(0, 400),
        batches: sanitizedBatches,
        _aiMeta: meta,
      });
    } catch (err: unknown) {
      console.error('AI task batching error:', sanitizeSecretText(String(err)));
      respondWithAIError(res, err, 'Failed to generate AI task batches.');
    }
  });

  app.post('/api/reminders/knock', requireApiAuth, knockRateLimit, async (req, res) => {
    try {
      const body = req.body as KnockRequestBody;
      if (!body || !body.taskTitle) {
        res.status(400).json({ error: 'taskTitle is required.', code: 'bad_request' });
        return;
      }

      const style = body.knockStyle || 'banglish';
      const timeStr = body.scheduledTime || 'Now';
      const unitsNote =
        body.plannedUnits && body.plannedUnits > 0
          ? `${body.plannedUnits} ${body.unitLabel || 'units'}`
          : `${body.estimatedMinutes || 30} mins`;

      let message = `PaceFlow Reminder (${timeStr}): Time for "${body.taskTitle}" (${unitsNote}).`;
      let aiMeta = undefined;

      try {
        const toneGuide =
          style === 'banglish'
            ? 'Write in warm, natural Banglish (Bengali written in English letters, e.g., "Vaiya, ekhon ... korar shomoy hoyeche!"). Keep it crisp, 2 short sentences max.'
            : style === 'coach'
            ? 'Write like a focused accountability coach in energetic English. 2 short sentences max.'
            : 'Write in polite, clear English. 2 short sentences max.';

        const resp = await aiService.generateText({
          taskType: 'reminder_knock',
          prompt: `Create a short WhatsApp reminder knock message for this scheduled task:\nTask: "${body.taskTitle}"\nScheduled Time: ${timeStr}\nTarget Volume: ${unitsNote}\nEstimated Duration: ${body.estimatedMinutes || 30} minutes\n\nStyle instruction: ${toneGuide}\nOutput plain text only, no quotes or markdown.`,
        });
        if (resp.data && resp.data.trim()) {
          message = resp.data.trim().slice(0, 480);
        }
        aiMeta = resp.meta;
      } catch (aiErr) {
        console.warn('AI knock phrasing fallback used:', sanitizeSecretText(String(aiErr)));
      }

      const cleanDigits = String(body.whatsappNumber || '').replace(/[^\d]/g, '');
      const waMeUrl = cleanDigits
        ? `https://wa.me/${cleanDigits}?text=${encodeURIComponent(message)}`
        : `https://wa.me/?text=${encodeURIComponent(message)}`;

      const cloudToken = process.env.WHATSAPP_CLOUD_TOKEN;
      const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
      const webhookUrl = process.env.WHATSAPP_WEBHOOK_URL;

      if (cloudToken && phoneId && cleanDigits) {
        const metaRes = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cloudToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: cleanDigits,
            type: 'text',
            text: { body: message },
          }),
        });

        if (metaRes.ok) {
          res.json({
            deliveredVia: 'whatsapp_cloud',
            message,
            waMeUrl,
            _aiMeta: aiMeta,
          });
          return;
        }
        const errText = await metaRes.text();
        console.warn('Meta WhatsApp Cloud API failed, falling back:', sanitizeSecretText(errText));
      }

      if (webhookUrl) {
        const hookRes = await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: body.whatsappNumber || '',
            digits: cleanDigits,
            message,
            taskTitle: body.taskTitle,
            scheduledTime: timeStr,
            timestamp: new Date().toISOString(),
          }),
        });
        if (hookRes.ok) {
          res.json({
            deliveredVia: 'webhook',
            message,
            waMeUrl,
            _aiMeta: aiMeta,
          });
          return;
        }
      }

      res.json({
        deliveredVia: 'wa_me_link',
        message,
        waMeUrl,
        _aiMeta: aiMeta,
      });
    } catch (err: unknown) {
      console.error('WhatsApp knock error:', sanitizeSecretText(String(err)));
      const msg = err instanceof Error ? sanitizeSecretText(err.message) : 'Failed to prepare WhatsApp knock.';
      res.status(500).json({ error: msg, code: 'server_error' });
    }
  });

  app.post('/api/ai/chat', requireApiAuth, aiRateLimit, async (req, res) => {
    try {
      const body = req.body as ChatRequestBody;
      const message = String(body?.message || '').trim();
      if (!message) {
        res.status(400).json({ error: 'Message text is required.', code: 'bad_request' });
        return;
      }

      const ctx = body.workspaceContext;
      const targetsBlock =
        ctx?.activeTargets && ctx.activeTargets.length > 0
          ? ctx.activeTargets
              .slice(0, 12)
              .map(
                (t) =>
                  `- ${t.title}: ${t.completedUnits}/${t.totalUnits} ${t.unitLabel}`
              )
              .join('\n')
          : 'No active monthly targets provided yet.';

      const tasksBlock =
        ctx?.todayTasks && ctx.todayTasks.length > 0
          ? ctx.todayTasks
              .slice(0, 15)
              .map(
                (t) =>
                  `- [${t.isDone ? 'DONE' : 'TODO'}] ${t.scheduledTime || 'anytime'}: ${t.title} (${t.estimatedMinutes}m)`
              )
              .join('\n')
          : 'No tasks scheduled for today yet.';

      const rolePrompts: Record<'coach' | 'strategist' | 'banglish', string> = {
        coach:
          'You are the PaceFlow Daily Coach: calm, pragmatic, and grounded. Help the user execute today’s tasks without burnout, adjust to sudden schedule changes, and pick the next high-leverage block. Keep answers concise (under 180 words unless asked for detail).',
        strategist:
          'You are the PaceFlow Target Strategist: sharp on pacing math, weekly sprints, and decomposing large monthly goals (reading pages, course modules, brand collections, campaigns, civic & personal goals) into realistic steps. Be structured and actionable.',
        banglish:
          'You are the PaceFlow Banglish Buddy: warm, motivating, and practical. Reply primarily in natural Banglish (Bengali written in clean English letters) mixed with clear English productivity terms when helpful. Keep responses encouraging and concise.',
      };

      const chosenRole = body.coachRole || 'coach';
      const systemInstruction = `${rolePrompts[chosenRole]}

Current Workspace Snapshot (${ctx?.todayDate || 'Today'}, Month ${ctx?.monthKey || ''}):
Active Monthly Targets:
${targetsBlock}

Today's Schedule:
${tasksBlock}`;

      const sanitizedHistory = Array.isArray(body.history)
        ? body.history
            .filter(
              (turn) =>
                turn &&
                (turn.role === 'user' || turn.role === 'model') &&
                typeof turn.text === 'string' &&
                turn.text.trim().length > 0
            )
            .slice(-24)
            .map((turn) => ({
              role: (turn.role === 'model' ? 'assistant' : 'user') as 'user' | 'assistant',
              text: turn.text.trim().slice(0, 4000),
            }))
        : [];

      const { data: reply, meta } = await aiService.chat({
        taskType: 'coach_chat',
        systemInstruction,
        history: sanitizedHistory,
        message: message.slice(0, 4000),
        options: {
          speedMode: body.speedMode,
          preferredProvider: body.preferredProvider,
          preferredModel: body.preferredModel,
        },
      });

      if (!reply) {
        res.status(502).json({ error: 'AI returned an empty reply. Please try again.', code: 'empty_ai_reply' });
        return;
      }

      res.json({
        reply,
        modelUsed: meta.model,
        providerUsed: meta.provider,
        _aiMeta: meta,
      });
    } catch (err: unknown) {
      console.error('AI chat error:', sanitizeSecretText(String(err)));
      respondWithAIError(res, err, 'Failed to generate chat response.');
    }
  });

  app.post('/api/ai/plan-helper', requireApiAuth, aiRateLimit, async (req, res) => {
    try {
      const body = req.body as PlanHelperRequestBody;
      const allowedTaskTypes = new Set([
        'goal_decomposition',
        'task_generation',
        'missed_task_recovery',
      ]);
      if (!body || !allowedTaskTypes.has(body.taskType) || !String(body.goalTitle || '').trim()) {
        res.status(400).json({
          error: 'Valid taskType (goal_decomposition | task_generation | missed_task_recovery) and goalTitle are required.',
          code: 'bad_request',
        });
        return;
      }

      const prompt = `Task Type: ${body.taskType}
Goal Title: ${String(body.goalTitle).slice(0, 160)}
Unit Label: ${String(body.unitLabel || 'units').slice(0, 40)}
Remaining Units: ${Number(body.remainingUnits ?? 10)}
Days Left in Month: ${Number(body.daysLeftInMonth ?? 14)}
Daily Focus Capacity: ${Number(body.dailyCapacityMinutes ?? 180)} minutes
${body.missedTaskTitle ? `Missed Task: ${String(body.missedTaskTitle).slice(0, 160)}` : ''}
Context Note: ${String(body.contextNote || 'Keep steps realistic and actionable.').slice(0, 400)}

Return 2 to 4 concrete, actionable steps sized for a calm daily workflow. recommendedTimeBlock must be one of: morning, afternoon, evening, anytime.`;

      const { data, meta } = await aiService.generateStructured({
        taskType: body.taskType,
        schemaName: `paceflow_${body.taskType}`,
        jsonSchema: PLAN_HELPER_JSON_SCHEMA,
        zodSchema: planHelperOutputZod,
        systemInstruction:
          'You are PaceFlow AI Planning Engine. Output strictly valid JSON matching the schema.',
        prompt,
        options: {
          preferredProvider: body.preferredProvider,
          preferredModel: body.preferredModel,
        },
      });

      res.json({
        ...data,
        _aiMeta: meta,
      });
    } catch (err: unknown) {
      console.error('AI plan helper error:', sanitizeSecretText(String(err)));
      respondWithAIError(res, err, 'Failed to generate AI planning steps.');
    }
  });

  // Deterministic schedule revision proposal (requires explicit user approval before saving)
  app.post('/api/schedule/propose-revision', requireApiAuth, (req, res) => {
    try {
      const body = (req.body || {}) as {
        todayDate?: string;
        monthKey?: string;
        daysLeftInMonth?: number;
        weekDates?: string[];
        triggerReason?: string;
        availableMinutes?: number;
        weekendMinutes?: number;
        availabilityMode?: AvailabilityMode;
        recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
        recoveryBufferMinutes?: number;
        targets?: TargetInput[];
        existingTasks?: ExistingTaskInput[];
        externalBusyBlocks?: ExternalBusyBlock[];
        classRoutines?: ClassRoutine[];
        classExceptions?: ClassScheduleException[];
        classSessions?: EffectiveClassSession[];
        blockedWindows?: BlockedTimeWindow[];
        sleepSchedules?: SleepScheduleDay[];
        sleepOverrides?: SleepOverride[];
        environmentCategories?: EnvironmentCategory[];
        subcategories?: SubcategoryEntity[];
      };

      const todayDate = String(body.todayDate || getTodayDateInTimeZone(DEFAULT_USER_TIMEZONE));
      const monthKey = String(body.monthKey || todayDate.slice(0, 7));
      const datesToPlan =
        Array.isArray(body.weekDates) && body.weekDates.length > 0
          ? body.weekDates.filter((d) => typeof d === 'string' && d >= todayDate)
          : [todayDate];
      const existingTasks = Array.isArray(body.existingTasks) ? body.existingTasks : [];
      const targets = Array.isArray(body.targets) ? body.targets : [];
      const externalBusy = Array.isArray(body.externalBusyBlocks) ? body.externalBusyBlocks : [];
      const blockedWindows = Array.isArray(body.blockedWindows) ? body.blockedWindows : [];
      const sleepSchedules = Array.isArray(body.sleepSchedules) ? body.sleepSchedules : [];
      const sleepOverrides = Array.isArray(body.sleepOverrides) ? body.sleepOverrides : [];
      const environmentCategories = Array.isArray(body.environmentCategories)
        ? body.environmentCategories
        : undefined;
      const subcategories = Array.isArray(body.subcategories) ? body.subcategories : undefined;
      const effectiveClassSessions =
        Array.isArray(body.classSessions) && body.classSessions.length > 0
          ? body.classSessions
          : computeEffectiveClassSessions({
              routines: Array.isArray(body.classRoutines) ? body.classRoutines : [],
              exceptions: Array.isArray(body.classExceptions) ? body.classExceptions : [],
              dates: datesToPlan,
              includeCancelled: false,
            });

      const classOverlaps = detectTasksAffectedByClassSessions(
        existingTasks
          .filter((t) => t && t.id && !t.isDone)
          .map((t) => ({
            id: t.id!,
            title: t.title,
            dayDate: t.dayDate,
            scheduledTime: t.scheduledTime,
            timeBlock: t.timeBlock,
            estimatedMinutes: Number(t.estimatedMinutes) || 30,
            isDone: t.isDone,
            locked: t.locked,
          })),
        effectiveClassSessions
      );

      const sleepSummaries =
        sleepSchedules.length > 0 || sleepOverrides.length > 0
          ? expandSleepWindowsForDates({
              dates: datesToPlan,
              schedules: sleepSchedules,
              overrides: sleepOverrides,
            })
          : new Map();

      const sleepOverlaps =
        sleepSummaries.size > 0
          ? existingTasks
              .filter((t) => t && t.id && !t.isDone && datesToPlan.includes(t.dayDate))
              .flatMap((t) => {
                const startHHMM =
                  t.scheduledTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(t.scheduledTime)
                    ? t.scheduledTime
                    : t.timeBlock === 'morning'
                    ? '08:30'
                    : t.timeBlock === 'afternoon'
                    ? '14:30'
                    : t.timeBlock === 'evening'
                    ? '20:00'
                    : '11:30';
                const hit = isTimeInSleepProtectedWindow({
                  dayDate: t.dayDate,
                  startTime: startHHMM,
                  durationMinutes: Number(t.estimatedMinutes) || 30,
                  sleepSummaries,
                });
                if (!hit.blocked || !hit.matchingInterval) return [];
                return [
                  {
                    taskId: t.id!,
                    taskTitle: t.title,
                    dayDate: t.dayDate,
                    taskStart: startHHMM,
                    taskEnd: startHHMM,
                    sessionKey: `sleep_${t.dayDate}_${hit.matchingInterval.kind}`,
                    courseLabel: `${hit.matchingInterval.label} (${hit.matchingInterval.startTime}–${hit.matchingInterval.endTime})`,
                    overlapMinutes: Number(t.estimatedMinutes) || 30,
                    locked: Boolean(t.locked),
                  },
                ];
              })
          : [];

      const affectedOverlaps = [...classOverlaps, ...sleepOverlaps];

      const resolved = validateAndResolveSchedule({
        proposedTasks: [],
        datesToPlan: datesToPlan.length > 0 ? datesToPlan : [todayDate],
        todayDate,
        monthKey,
        daysLeftInMonth: Number(body.daysLeftInMonth ?? 14),
        availableMinutes: Number(body.availableMinutes ?? 240),
        weekendMinutes: Number(body.weekendMinutes ?? body.availableMinutes ?? 300),
        availabilityMode: body.availabilityMode,
        recurringWeeklyAvailability: body.recurringWeeklyAvailability,
        recoveryBufferMinutes: body.recoveryBufferMinutes,
        mode: 'rebalance',
        includePendingTasks: true,
        splitLongTasks: true,
        targets,
        existingTasks,
        externalBusyBlocks: externalBusy,
        classSessions: effectiveClassSessions,
        blockedWindows,
        sleepSchedules,
        sleepOverrides,
        environmentCategories,
        subcategories,
      });

      const existingById = new Map(
        existingTasks.filter((t) => t?.id).map((t) => [t.id!, t])
      );

      const diffItems: Array<{
        taskId?: string;
        title: string;
        changeType: 'rescheduled' | 'kept' | 'unscheduled';
        previousDayDate?: string;
        previousTime?: string;
        newDayDate?: string;
        newTime?: string;
        reason: string;
      }> = resolved.tasks.map((proposed) => {
        const prev = proposed.sourceTaskId ? existingById.get(proposed.sourceTaskId) : undefined;
        const moved =
          !prev ||
          prev.dayDate !== proposed.dayDate ||
          (prev.scheduledTime || '') !== proposed.scheduledTime;
        return {
          taskId: proposed.sourceTaskId,
          title: proposed.title,
          changeType: moved ? 'rescheduled' : 'kept',
          previousDayDate: prev?.dayDate,
          previousTime: prev?.scheduledTime,
          newDayDate: proposed.dayDate,
          newTime: proposed.scheduledTime,
          reason: moved
            ? 'Adjusted to avoid sleep, class, or calendar commitments and keep daily workload balanced.'
            : 'Fits cleanly in current slot.',
        };
      });

      for (const unsched of resolved.unscheduledTasks) {
        diffItems.push({
          taskId: unsched.sourceTaskId,
          title: unsched.title,
          changeType: 'unscheduled',
          previousDayDate: unsched.sourceTaskId
            ? existingById.get(unsched.sourceTaskId)?.dayDate
            : undefined,
          previousTime: unsched.sourceTaskId
            ? existingById.get(unsched.sourceTaskId)?.scheduledTime
            : undefined,
          newDayDate: undefined,
          newTime: undefined,
          reason: unsched.reason,
        });
      }

      res.json({
        proposalId: `prop_${Date.now()}`,
        triggerReason: String(
          body.triggerReason || 'Schedule update triggered adaptive capacity check.'
        ).slice(0, 240),
        affectedTaskCount: affectedOverlaps.length,
        affectedOverlaps,
        diffItems,
        proposedTasks: resolved.tasks,
        unscheduledTasks: resolved.unscheduledTasks,
        replacedTaskIds: resolved.rebalanceSummary.replacedTaskIds,
        weeklySummary: resolved.weeklySummary,
        rebalanceSummary: resolved.rebalanceSummary,
        conflictDiagnostics: resolved.conflictDiagnostics,
        requiresApproval: true,
        createdAtIso: new Date().toISOString(),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to compute schedule revision proposal.',
        code: 'server_error',
      });
    }
  });

  app.post('/api/schedule/validate-slot', requireApiAuth, (req, res) => {
    const body = (req.body || {}) as {
      dayDate?: string;
      startTime?: string;
      durationMinutes?: number;
      ignoreTaskId?: string;
      routines?: ClassRoutine[];
      exceptions?: ClassScheduleException[];
      classSessions?: EffectiveClassSession[];
      externalBusyBlocks?: ExternalBusyBlock[];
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
      }>;
    };

    if (!body.dayDate || !body.startTime) {
      res.status(400).json({ error: 'dayDate and startTime are required.', code: 'bad_request' });
      return;
    }

    const sessions =
      Array.isArray(body.classSessions) && body.classSessions.length > 0
        ? body.classSessions
        : computeEffectiveClassSessions({
            routines: Array.isArray(body.routines) ? body.routines : [],
            exceptions: Array.isArray(body.exceptions) ? body.exceptions : [],
            dates: [body.dayDate],
          });

    const sleepSummaries =
      Array.isArray(body.sleepSchedules) || Array.isArray(body.sleepOverrides)
        ? expandSleepWindowsForDates({
            dates: [body.dayDate],
            schedules: Array.isArray(body.sleepSchedules) ? body.sleepSchedules : [],
            overrides: Array.isArray(body.sleepOverrides) ? body.sleepOverrides : [],
          })
        : null;
    const sleepProtectedIntervals = sleepSummaries?.get(body.dayDate)?.protectedIntervals ?? [];

    const validation = validateTaskTimeSlot({
      dayDate: body.dayDate,
      startTime: body.startTime,
      durationMinutes: Number(body.durationMinutes ?? 30),
      ignoreTaskId: body.ignoreTaskId,
      classSessions: sessions,
      externalBusyBlocks: Array.isArray(body.externalBusyBlocks) ? body.externalBusyBlocks : [],
      blockedWindows: Array.isArray(body.blockedWindows) ? body.blockedWindows : [],
      sleepProtectedIntervals,
      existingTasks: Array.isArray(body.existingTasks) ? body.existingTasks : [],
    });

    res.json(validation);
  });

  app.post('/api/schedule/validate-custom-task', requireApiAuth, (req, res) => {
    try {
      const body = (req.body || {}) as Parameters<typeof validateCustomWorkloadPlacement>[0];
      if (!body.dayDate || !body.title) {
        res.status(400).json({ error: 'dayDate and title are required.', code: 'bad_request' });
        return;
      }
      const result = validateCustomWorkloadPlacement(body);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to validate custom workload placement.',
        code: 'bad_request',
      });
    }
  });

  app.post('/api/schedule/propose-move-next-day', requireApiAuth, (req, res) => {
    try {
      const body = (req.body || {}) as Parameters<typeof proposeMoveToNextDay>[0];
      if (!body.taskId) {
        res.status(400).json({ error: 'taskId is required.', code: 'bad_request' });
        return;
      }
      const result = proposeMoveToNextDay(body);
      res.json(result);
    } catch (err) {
      res.status(404).json({
        error: err instanceof Error ? err.message : 'Task not found.',
        code: 'not_found',
      });
    }
  });

  app.post('/api/schedule/validate-swap', requireApiAuth, (req, res) => {
    try {
      const body = (req.body || {}) as Parameters<typeof validateTaskSwap>[0];
      if (!body.taskAId || !body.taskBId) {
        res.status(400).json({ error: 'taskAId and taskBId are required.', code: 'bad_request' });
        return;
      }
      const result = validateTaskSwap(body);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to validate task swap.',
        code: 'bad_request',
      });
    }
  });

  app.post('/api/schedule/validate-switch', requireApiAuth, (req, res) => {
    try {
      const body = (req.body || {}) as Parameters<typeof validateSwitchWithBacklog>[0];
      if (!body.scheduledTaskId || !body.backlogTaskId) {
        res.status(400).json({
          error: 'scheduledTaskId and backlogTaskId are required.',
          code: 'bad_request',
        });
        return;
      }
      const result = validateSwitchWithBacklog(body);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to validate switch with backlog.',
        code: 'bad_request',
      });
    }
  });

  // Legacy /api/planning/* endpoints retired in favor of /api/distribution/*
  app.use('/api/planning', requireApiAuth, (_req, res) => {
    res.status(410).json({
      error: 'Legacy /api/planning/* endpoints have been retired. Use /api/distribution/* instead.',
      code: 'legacy_endpoint_retired',
    });
  });

  const googleStore = deps.googleDeps?.store ?? new FirestoreGoogleAuthStore();
  const googleAdapter = deps.googleDeps?.adapter ?? defaultGoogleOAuthAdapter;
  const googleService = new GoogleWorkspaceService(googleStore, googleAdapter);

  const shouldUseGoogleBusyLoader =
    !deps.distributionDeps?.loadExternalBusyBlocks &&
    (Boolean(deps.googleDeps) || !deps.distributionDeps?.client);

  const defaultLoadExternalBusyBlocks: DistributionRouterDeps['loadExternalBusyBlocks'] =
    shouldUseGoogleBusyLoader
      ? async ({ authUser, datesToPlan, timeZone }) => {
          if (datesToPlan.length === 0) return [];
          try {
            const status = await googleService.getStatus(authUser, true);
            if (!status.connected) return [];
            const sortedDates = [...datesToPlan].sort();
            const firstMs = Date.parse(`${sortedDates[0]}T12:00:00Z`);
            const lastMs = Date.parse(`${sortedDates[sortedDates.length - 1]}T12:00:00Z`);
            if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs)) return [];
            const timeMin = `${new Date(firstMs - 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`;
            const timeMax = `${new Date(lastMs + 86_400_000).toISOString().slice(0, 10)}T23:59:59Z`;
            const plannedSet = new Set(sortedDates);
            const { events } = await googleService.listEvents(authUser, {
              calendarId: status.selectedCalendarId,
              timeMin,
              timeMax,
              timeZone: status.timeZone || timeZone,
            });
            return events
              .filter(
                (ev) =>
                  ev.isBusy &&
                  !ev.isAllDay &&
                  !ev.paceflowTaskId &&
                  ev.durationMinutes > 0 &&
                  plannedSet.has(ev.dayDate)
              )
              .map((ev) => ({
                dayDate: ev.dayDate,
                startTime: ev.startTime,
                endTime: ev.endTime,
                title: ev.summary,
                durationMinutes: ev.durationMinutes,
              }));
          } catch {
            return [];
          }
        }
      : undefined;

  const notionStore = deps.notionDeps?.store ?? new FirestoreNotionStore();
  const notionClientFactory = deps.notionDeps?.clientFactory ?? defaultNotionClientFactory;
  const notionService = deps.notionDeps?.service ?? new NotionService(notionStore, notionClientFactory);
  const notionSyncEngine = deps.notionDeps?.syncEngine ?? new NotionSyncEngine(notionService);

  const shouldUseNotionPostApplySync =
    !deps.distributionDeps?.onAfterActivate &&
    (Boolean(deps.notionDeps) || !deps.distributionDeps?.client);

  const defaultOnAfterActivate: DistributionRouterDeps['onAfterActivate'] =
    shouldUseNotionPostApplySync
      ? async ({ authUser, job, createdTaskIds, retiredTaskIds }) => {
          try {
            const cfg = await notionStore.getConfig(authUser);
            if (!cfg || !cfg.connected) return;

            const events: OutboxEnqueueInput[] = [];
            const seenGoalIds = new Set<string>();
            const seenTaskKeys = new Set<string>();

            for (const draft of job.result?.tasks ?? []) {
              const targetId = typeof draft.targetId === 'string' ? draft.targetId.trim() : '';
              if (targetId && targetId !== 'general' && !seenGoalIds.has(targetId)) {
                seenGoalIds.add(targetId);
                events.push({
                  entityType: 'goal',
                  entityId: targetId,
                  action: 'upsert',
                });
              }
            }

            for (const taskId of createdTaskIds) {
              if (!taskId) continue;
              const key = `upsert:${taskId}`;
              if (seenTaskKeys.has(key)) continue;
              seenTaskKeys.add(key);
              events.push({
                entityType: 'task',
                entityId: taskId,
                action: 'upsert',
              });
            }

            for (const retiredId of retiredTaskIds) {
              if (!retiredId) continue;
              const key = `archive:${retiredId}`;
              if (seenTaskKeys.has(key)) continue;
              seenTaskKeys.add(key);
              events.push({
                entityType: 'task',
                entityId: retiredId,
                action: 'archive',
              });
            }

            if (events.length === 0) return;

            await notionSyncEngine.runSync(authUser, {
              trigger: 'auto',
              events,
            });
          } catch (err) {
            console.warn(
              '[Distribution] Post-apply Notion outbox sync failed (non-fatal):',
              sanitizeNotionText(err instanceof Error ? err.message : String(err))
            );
          }
        }
      : undefined;

  const distributionSystem = createDistributionRouter({
    aiService,
    tokenVerifier: apiTokenVerifier,
    ...(deps.distributionDeps ?? {}),
    loadExternalBusyBlocks:
      deps.distributionDeps?.loadExternalBusyBlocks ?? defaultLoadExternalBusyBlocks,
    onAfterActivate: deps.distributionDeps?.onAfterActivate ?? defaultOnAfterActivate,
  });
  app.use('/api/distribution', distributionSystem.router);

  app.use(
    '/api/google',
    createGoogleRouter({
      tokenVerifier: apiTokenVerifier,
      store: googleStore,
      adapter: googleAdapter,
    })
  );

  const notificationSystem = createNotificationRouter({
    tokenVerifier: notionTokenVerifier,
    ...(deps.notificationDeps ?? {}),
  });
  deps.onNotificationProcessorReady?.(notificationSystem.runDueProcessor);
  app.use('/api/notifications', notificationSystem.router);

  const placeAlarmSystem = createPlaceAlarmRouter({
    tokenVerifier: apiTokenVerifier,
    notificationStore: notificationSystem.store,
    ...(deps.placeAlarmDeps ?? {}),
  });
  app.use('/api/place-alarms', placeAlarmSystem.router);

  app.use(
    '/api/integrations/notion',
    createNotionRouter({
      tokenVerifier: notionTokenVerifier,
      store: notionStore,
      clientFactory: notionClientFactory,
      service: notionService,
      syncEngine: notionSyncEngine,
      ...(deps.notionDeps ?? {}),
    })
  );

  const whatsappWebhookHandler = createWhatsAppWebhookHandler({
    onStatusUpdate: (statusUpdate) => {
      console.log(
        `[WhatsApp Webhook] Status=${statusUpdate.status} id=${statusUpdate.id} recipient=${statusUpdate.recipientId}`
      );
    },
    onInboundMessage: (inbound) => {
      console.log(
        `[WhatsApp Webhook] Inbound from=${inbound.from} type=${inbound.type}`
      );
    },
  });

  app.get('/api/webhooks/whatsapp', (req, res) => {
    const result = whatsappWebhookHandler.verifyChallenge(req.query as Record<string, unknown>);
    if (result.ok) {
      res.status(200).send(result.challenge ?? '');
      return;
    }
    res.status(403).json({ error: 'Webhook verification failed.', code: 'forbidden' });
  });

  app.post('/api/webhooks/whatsapp', async (req: RequestWithRawBody, res) => {
    const signature = req.header('x-hub-signature-256');
    const hasSecret = Boolean(process.env.WHATSAPP_CLOUD_TOKEN);
    if (hasSecret) {
      const valid = await whatsappWebhookHandler.validateSignature(req.rawBody, signature);
      if (!valid) {
        res.status(401).json({ error: 'Invalid webhook signature.', code: 'unauthorized' });
        return;
      }
    }
    res.sendStatus(200);
    void whatsappWebhookHandler.handlePayload(req.body);
  });

  // Ensure unmatched /api/* routes (including wrong HTTP methods) NEVER fall through to Vite / SPA HTML fallback
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: `API endpoint not found: ${req.method} ${req.originalUrl}`,
      code: 'not_found',
    });
  });

  // Structured JSON error handler for all /api/* middleware/body-parser/route failures (never Express HTML)
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;

    const errObj = err as { type?: string; status?: number; statusCode?: number; message?: string };
    if (errObj?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      res.status(400).json({
        error: 'Malformed JSON in request body.',
        code: 'invalid_json',
      });
      return;
    }
    if (errObj?.type === 'entity.too.large' || errObj?.status === 413) {
      res.status(413).json({
        error: 'Request payload is too large. Reduce the number of tasks or notes and try again.',
        code: 'payload_too_large',
      });
      return;
    }

    if (err instanceof AIServiceError) {
      res.status(err.statusCode).json({
        error: sanitizeSecretText(err.message),
        code: err.code,
      });
      return;
    }

    const status =
      typeof errObj?.statusCode === 'number'
        ? errObj.statusCode
        : typeof errObj?.status === 'number'
        ? errObj.status
        : 500;
    const message =
      err instanceof Error
        ? sanitizeSecretText(err.message)
        : 'Unexpected API server error.';

    res.status(status >= 400 && status < 600 ? status : 500).json({
      error: message || 'Unexpected API server error.',
      code: 'server_error',
    });
  });

  return app;
}
