import { Router, type Response } from 'express';
import { z } from 'zod';
import {
  type AuthenticatedRequest,
  createFirebaseAuthMiddleware,
  type TokenVerifier,
  verifyFirebaseUserToken,
} from '../integrations/notion/notionAuth.ts';
import { sanitizeSecretText } from '../ai/validation.ts';
import { FirestoreGoogleAuthStore, type GoogleAuthStore } from '../integrations/google/googleAuthStore.ts';
import { defaultGoogleOAuthAdapter, GoogleWorkspaceService } from '../integrations/google/googleService.ts';
import { GoogleIntegrationError, type GoogleOAuthAdapter } from '../integrations/google/googleTypes.ts';

export interface GoogleRouterDeps {
  store?: GoogleAuthStore;
  adapter?: GoogleOAuthAdapter;
  tokenVerifier?: TokenVerifier;
}

function respondWithGoogleError(res: Response, err: unknown, fallback: string) {
  if (err instanceof GoogleIntegrationError) {
    res.status(err.statusCode).json({
      success: false,
      error: sanitizeSecretText(err.message),
      code: err.code,
      retryable: err.retryable,
    });
    return;
  }
  const msg = err instanceof Error ? sanitizeSecretText(err.message) : fallback;
  res.status(500).json({
    success: false,
    error: msg || fallback,
    code: 'google_api_error',
  });
}

const exchangeSchema = z.object({
  code: z.string().trim().min(1, 'Authorization code is required.'),
  redirectUri: z.string().trim().optional(),
});

const sessionTokenSchema = z.object({
  accessToken: z.string().trim().min(10, 'Valid Google access token is required.'),
  expiresInSeconds: z.number().int().min(60).max(86400).optional(),
  email: z.string().trim().email().optional(),
});

const calendarSyncSchema = z.object({
  calendarId: z.string().trim().optional(),
  timeZone: z.string().trim().optional(),
  actions: z
    .array(
      z.object({
        action: z.enum(['create', 'update', 'delete']),
        taskId: z.string().optional(),
        eventId: z.string().optional(),
        title: z.string().optional(),
        dayDate: z.string().optional(),
        startTime: z.string().optional(),
        durationMinutes: z.number().optional(),
        description: z.string().optional(),
        category: z.string().optional(),
      })
    )
    .max(100),
});

const tasksSyncSchema = z.object({
  taskListId: z.string().trim().min(1, 'taskListId is required.'),
  actions: z
    .array(
      z.object({
        action: z.enum(['create', 'update', 'complete', 'reopen', 'delete']),
        taskId: z.string().optional(),
        googleTaskId: z.string().optional(),
        title: z.string().optional(),
        dayDate: z.string().optional(),
        notes: z.string().optional(),
        status: z.enum(['needsAction', 'completed']).optional(),
      })
    )
    .max(100),
});

export function createGoogleRouter(deps?: GoogleRouterDeps): Router {
  const store = deps?.store ?? new FirestoreGoogleAuthStore();
  const adapter = deps?.adapter ?? defaultGoogleOAuthAdapter;
  const service = new GoogleWorkspaceService(store, adapter);

  const router = Router();
  router.use(createFirebaseAuthMiddleware(deps?.tokenVerifier ?? verifyFirebaseUserToken));

  router.get('/status', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const status = await service.getStatus(req.authUser!, true);
      res.json({ status });
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to check Google integration status.');
    }
  });

  router.post('/oauth/exchange', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const parsed = exchangeSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: parsed.error.issues[0]?.message || 'Invalid authorization code payload.',
          code: 'bad_request',
        });
        return;
      }
      const status = await service.exchangeAuthCode(req.authUser!, {
        code: parsed.data.code,
        redirectUri: parsed.data.redirectUri,
      });
      res.json({ success: true, status });
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to exchange Google OAuth code.');
    }
  });

  router.post('/oauth/session', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const parsed = sessionTokenSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: parsed.error.issues[0]?.message || 'Invalid session token payload.',
          code: 'bad_request',
        });
        return;
      }
      const status = await service.storeSessionAccessToken(req.authUser!, {
        accessToken: parsed.data.accessToken,
        expiresInSeconds: parsed.data.expiresInSeconds,
        email: parsed.data.email,
      });
      res.json({ success: true, status });
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to store Google session credential.');
    }
  });

  router.post('/test', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await service.testConnection(req.authUser!);
      res.json(result);
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to verify Google Calendar & Tasks access.');
    }
  });

  router.post('/disconnect', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const status = await service.disconnect(req.authUser!);
      res.json({ success: true, status });
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to disconnect Google Workspace.');
    }
  });

  router.get('/calendar/list', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await service.listCalendars(req.authUser!);
      res.json(result);
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to fetch Google Calendars.');
    }
  });

  router.get('/calendar/events', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const timeMin = String(req.query.timeMin || '').trim();
      const timeMax = String(req.query.timeMax || '').trim();
      if (!timeMin || !timeMax) {
        res.status(400).json({
          success: false,
          error: 'timeMin and timeMax query parameters are required.',
          code: 'bad_request',
        });
        return;
      }
      const calendarId = typeof req.query.calendarId === 'string' ? req.query.calendarId : 'primary';
      const timeZone = typeof req.query.timeZone === 'string' ? req.query.timeZone : 'Asia/Dhaka';
      const result = await service.listEvents(req.authUser!, {
        calendarId,
        timeMin,
        timeMax,
        timeZone,
      });
      res.json(result);
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to fetch Google Calendar events.');
    }
  });

  router.post('/calendar/sync', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const parsed = calendarSyncSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: parsed.error.issues[0]?.message || 'Invalid Google Calendar sync payload.',
          code: 'bad_request',
        });
        return;
      }
      const result = await service.syncCalendarActions(req.authUser!, {
        calendarId: parsed.data.calendarId,
        timeZone: parsed.data.timeZone,
        actions: parsed.data.actions as Array<{
          action: 'create' | 'update' | 'delete';
          taskId?: string;
          eventId?: string;
          title?: string;
          dayDate?: string;
          startTime?: string;
          durationMinutes?: number;
          description?: string;
          category?: string;
        }>,
      });
      res.json(result);
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to sync schedule blocks to Google Calendar.');
    }
  });

  router.get('/tasks/lists', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await service.listTaskLists(req.authUser!);
      res.json(result);
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to fetch Google Task lists.');
    }
  });

  router.get('/tasks/items', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const taskListId = String(req.query.taskListId || '').trim();
      if (!taskListId) {
        res.status(400).json({
          success: false,
          error: 'taskListId query parameter is required.',
          code: 'bad_request',
        });
        return;
      }
      const result = await service.listTaskItems(req.authUser!, taskListId);
      res.json(result);
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to fetch Google Tasks items.');
    }
  });

  router.post('/tasks/sync', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const parsed = tasksSyncSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: parsed.error.issues[0]?.message || 'Invalid Google Tasks sync payload.',
          code: 'bad_request',
        });
        return;
      }
      const result = await service.syncTaskActions(req.authUser!, {
        taskListId: parsed.data.taskListId,
        actions: parsed.data.actions as Array<{
          action: 'create' | 'update' | 'complete' | 'reopen' | 'delete';
          taskId?: string;
          googleTaskId?: string;
          title?: string;
          dayDate?: string;
          notes?: string;
          status?: 'needsAction' | 'completed';
        }>,
      });
      res.json(result);
    } catch (err) {
      respondWithGoogleError(res, err, 'Failed to sync tasks with Google Tasks.');
    }
  });

  return router;
}
