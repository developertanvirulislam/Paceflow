import type { NextFunction, Request, Response } from 'express';

// Per-user request budget for endpoints that cost money or send messages
// (AI providers, WhatsApp knocks). Fixed window, kept in process memory: it
// caps runaway clients and abuse on a single instance. With several instances
// each one keeps its own budget, so the effective limit scales with the
// instance count; it is a cost guard, not a billing system.

export interface PerUserRateLimitOptions {
  /** Label used in the error message and in the counter key. */
  scope: string;
  /** Requests allowed per user in one window. */
  max: number;
  windowMs: number;
  now?: () => number;
}

interface WindowState {
  startedAtMs: number;
  count: number;
}

const MAX_TRACKED_USERS = 50_000;

export function createPerUserRateLimit(options: PerUserRateLimitOptions) {
  const now = options.now ?? Date.now;
  const windows = new Map<string, WindowState>();

  return (req: Request, res: Response, next: NextFunction) => {
    const uid = (req as Request & { authUser?: { uid?: string } }).authUser?.uid;
    if (!uid) {
      // Mount after the auth middleware: without a user there is nothing to key on.
      res.status(401).json({ error: 'Sign in required.', code: 'unauthorized' });
      return;
    }

    const nowMs = now();
    let state = windows.get(uid);
    if (!state || nowMs - state.startedAtMs >= options.windowMs) {
      if (!state && windows.size >= MAX_TRACKED_USERS) {
        // Drop windows that have already ended; the map never grows without bound.
        for (const [key, value] of windows) {
          if (nowMs - value.startedAtMs >= options.windowMs) windows.delete(key);
        }
      }
      state = { startedAtMs: nowMs, count: 0 };
      windows.set(uid, state);
    }

    if (state.count >= options.max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((state.startedAtMs + options.windowMs - nowMs) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: `Too many ${options.scope} requests. Try again in ${retryAfterSeconds} seconds.`,
        code: 'rate_limited',
        retryAfterSeconds,
      });
      return;
    }

    state.count += 1;
    next();
  };
}

/** Shared budget for all AI endpoints: generous for a person, a hard stop for a runaway loop. */
export const AI_RATE_LIMIT = { max: 40, windowMs: 10 * 60 * 1000 } as const;
/** WhatsApp reminder knocks send real messages. */
export const KNOCK_RATE_LIMIT = { max: 10, windowMs: 10 * 60 * 1000 } as const;
