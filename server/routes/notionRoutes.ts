import { Router, type Response } from 'express';
import {
  type AuthenticatedRequest,
  createFirebaseAuthMiddleware,
  type TokenVerifier,
} from '../integrations/notion/notionAuth.ts';
import { type NotionClientFactory, defaultNotionClientFactory } from '../integrations/notion/notionClient.ts';
import { NotionService } from '../integrations/notion/notionService.ts';
import { FirestoreNotionStore, type NotionStore } from '../integrations/notion/notionStore.ts';
import { NotionSyncEngine } from '../integrations/notion/notionSync.ts';
import { NotionIntegrationError } from '../integrations/notion/notionTypes.ts';
import {
  connectNotionSchema,
  formatNotionZodError,
  previewPagesSchema,
  retryNotionSyncSchema,
  sanitizeNotionText,
  syncHistoryQuerySchema,
  triggerNotionSyncSchema,
  updateNotionConfigSchema,
} from '../integrations/notion/notionValidation.ts';

export interface NotionRouterDeps {
  store?: NotionStore;
  clientFactory?: NotionClientFactory;
  tokenVerifier?: TokenVerifier;
  service?: NotionService;
  syncEngine?: NotionSyncEngine;
}

function respondWithNotionError(res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof NotionIntegrationError) {
    const safeMsg = sanitizeNotionText(err.message);
    res.status(err.statusCode).json({
      success: false,
      error: safeMsg,
      message: safeMsg,
      code: err.code,
      ...(err.missingFields && err.missingFields.length > 0
        ? { missingFields: err.missingFields }
        : {}),
    });
    return;
  }
  const safeMessage =
    err instanceof Error ? sanitizeNotionText(err.message) : fallbackMessage;
  res.status(500).json({
    success: false,
    error: safeMessage || fallbackMessage,
    message: safeMessage || fallbackMessage,
    code: 'notion_unavailable',
  });
}

export function createNotionRouter(deps?: NotionRouterDeps): Router {
  const store = deps?.store ?? new FirestoreNotionStore();
  const clientFactory = deps?.clientFactory ?? defaultNotionClientFactory;
  const service = deps?.service ?? new NotionService(store, clientFactory);
  const syncEngine = deps?.syncEngine ?? new NotionSyncEngine(service);

  const router = Router();
  router.use(createFirebaseAuthMiddleware(deps?.tokenVerifier));

  router.get('/status', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const status = await service.getStatus(authUser);
      res.json({ status });
    } catch (err) {
      console.error('Notion status error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to load Notion integration status.');
    }
  });

  router.get('/pages', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const pages = await service.listAccessiblePages(authUser);
      res.json({ pages });
    } catch (err) {
      console.error('Notion pages list error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to list accessible Notion pages.');
    }
  });

  router.post('/pages', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const parsed = previewPagesSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json(formatNotionZodError(parsed.error, 'Invalid Notion token preview payload'));
        return;
      }
      const pages = await service.listAccessiblePages(authUser, parsed.data.notionToken);
      res.json({ pages });
    } catch (err) {
      console.error('Notion pages preview error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to list accessible Notion pages.');
    }
  });

  router.post('/connect', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};

      // Explicitly detect misplaced field name (e.g. `{ token: ... }` instead of `{ notionToken: ... }`)
      if (rawBody.notionToken === undefined && rawBody.token !== undefined) {
        res.status(400).json({
          success: false,
          error:
            'Missing required Notion field(s): notionToken. Use "notionToken" rather than "token".',
          message:
            'Missing required Notion field(s): notionToken. Use "notionToken" rather than "token".',
          code: 'NOTION_VALIDATION_ERROR',
          missingFields: ['notionToken'],
          issues: [{ field: 'notionToken', message: 'Expected field name notionToken.' }],
        });
        return;
      }

      const parsed = connectNotionSchema.safeParse(rawBody);
      if (!parsed.success) {
        res.status(400).json(formatNotionZodError(parsed.error, 'Invalid Notion connection payload'));
        return;
      }

      const status = await service.connect(authUser, {
        notionToken: parsed.data.notionToken,
        useStoredCredential: parsed.data.useStoredCredential,
        parentPageId: parsed.data.parentPageId || undefined,
        autoProvision: parsed.data.autoProvision,
        syncGoals: parsed.data.syncGoals,
        syncTasks: parsed.data.syncTasks,
        syncPlanningHistory: parsed.data.syncPlanningHistory,
        databaseIds: parsed.data.databaseIds,
      });

      res.json({
        success: true,
        status,
        message: `Connected to ${status.workspaceName} and configured "${status.parentPageTitle}".`,
      });
    } catch (err) {
      console.error('Notion connect error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to connect Notion workspace.');
    }
  });

  router.post('/reconnect', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const parsed = connectNotionSchema.safeParse({
        ...rawBody,
        useStoredCredential: true,
      });
      if (!parsed.success) {
        res.status(400).json(formatNotionZodError(parsed.error, 'Invalid Notion reconnection payload'));
        return;
      }

      const status = await service.connect(authUser, {
        notionToken: parsed.data.notionToken,
        useStoredCredential: true,
        parentPageId: parsed.data.parentPageId || undefined,
        autoProvision: parsed.data.autoProvision,
        syncGoals: parsed.data.syncGoals,
        syncTasks: parsed.data.syncTasks,
        syncPlanningHistory: parsed.data.syncPlanningHistory,
        databaseIds: parsed.data.databaseIds,
      });

      res.json({
        success: true,
        status,
        message: `Reconnected to ${status.workspaceName} and verified "${status.parentPageTitle}".`,
      });
    } catch (err) {
      console.error('Notion reconnect error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to reconnect Notion workspace.');
    }
  });

  router.post('/config', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const parsed = updateNotionConfigSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json(formatNotionZodError(parsed.error, 'Invalid Notion configuration payload'));
        return;
      }

      const status = await service.updateConfig(authUser, parsed.data);
      res.json({ status });
    } catch (err) {
      console.error('Notion config update error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to update Notion integration settings.');
    }
  });

  router.post('/validate', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const result = await service.validateConnection(authUser);
      res.json(result);
    } catch (err) {
      console.error('Notion validate error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to validate Notion connection.');
    }
  });

  router.post('/test', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const result = await service.validateConnection(authUser);
      res.json(result);
    } catch (err) {
      console.error('Notion test error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to test Notion connection.');
    }
  });

  router.post('/sync', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const parsed = triggerNotionSyncSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json(formatNotionZodError(parsed.error, 'Invalid Notion sync request'));
        return;
      }

      const result = await syncEngine.runSync(authUser, {
        trigger: parsed.data.events && parsed.data.events.length > 0 ? 'auto' : 'manual',
        mode: parsed.data.mode,
        events: parsed.data.events,
      });

      res.json(result);
    } catch (err) {
      console.error('Notion sync error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to synchronize PaceFlow workspace with Notion.');
    }
  });

  router.post('/retry', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const parsed = retryNotionSyncSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json(formatNotionZodError(parsed.error, 'Invalid retry request payload'));
        return;
      }

      if (parsed.data.eventId) {
        const result = await syncEngine.retrySingleEvent(authUser, parsed.data.eventId);
        res.json(result);
        return;
      }

      const result = await syncEngine.runSync(authUser, {
        trigger: 'retry',
        includeFailedOrNotDue: true,
      });
      res.json(result);
    } catch (err) {
      console.error('Notion retry error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to retry Notion sync events.');
    }
  });

  router.post('/disconnect', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const status = await service.disconnect(authUser);
      res.json({
        status,
        message: 'Disconnected Notion credentials. Your Notion pages remain preserved.',
      });
    } catch (err) {
      console.error('Notion disconnect error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to disconnect Notion integration.');
    }
  });

  router.get('/sync-history', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.authUser!;
      const parsed = syncHistoryQuerySchema.safeParse(req.query ?? {});
      if (!parsed.success) {
        res.status(400).json(formatNotionZodError(parsed.error, 'Invalid sync history query parameters'));
        return;
      }
      const details = await service.getSyncHistoryDetails(authUser, parsed.data);
      res.json(details);
    } catch (err) {
      console.error('Notion sync history error:', sanitizeNotionText(String(err)));
      respondWithNotionError(res, err, 'Failed to load Notion sync history.');
    }
  });

  return router;
}
