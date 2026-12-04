import crypto from 'crypto';

// Session/HMAC signing key: read from process.env with an in-memory random fallback (never hardcoded).
let fallbackHmacSecret: string | null = null;

function getNotificationActionSecret(): string {
  const configured = String(process.env.NOTIFICATION_ACTION_SECRET || '').trim();
  if (configured) return configured;
  if (!fallbackHmacSecret) {
    fallbackHmacSecret = crypto.randomBytes(32).toString('hex');
  }
  return fallbackHmacSecret;
}

export interface NotificationActionTokenPayload {
  ownerId: string;
  notificationId: string;
  taskId: string;
  exp: number;
}

export function signNotificationActionToken(params: {
  ownerId: string;
  notificationId: string;
  taskId: string;
  ttlSeconds?: number;
  nowMs?: number;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = Math.max(60, Math.min(7 * 24 * 3600, params.ttlSeconds ?? 24 * 3600)) * 1000;
  const payload: NotificationActionTokenPayload = {
    ownerId: params.ownerId,
    notificationId: params.notificationId,
    taskId: params.taskId,
    exp: nowMs + ttlMs,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getNotificationActionSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyNotificationActionToken(
  token: string,
  expected: { notificationId: string; taskId?: string; nowMs?: number }
):
  | { valid: true; payload: NotificationActionTokenPayload }
  | { valid: false; reason: string } {
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'Missing action token.' };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { valid: false, reason: 'Malformed action token.' };
  }
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) {
    return { valid: false, reason: 'Malformed action token.' };
  }

  const expectedSig = crypto
    .createHmac('sha256', getNotificationActionSecret())
    .update(encoded)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { valid: false, reason: 'Invalid action token signature.' };
  }

  try {
    const raw = Buffer.from(encoded, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as Partial<NotificationActionTokenPayload>;
    if (
      !parsed.ownerId ||
      !parsed.notificationId ||
      typeof parsed.taskId !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return { valid: false, reason: 'Incomplete action token payload.' };
    }
    const nowMs = expected.nowMs ?? Date.now();
    if (parsed.exp < nowMs) {
      return { valid: false, reason: 'Action token expired.' };
    }
    if (parsed.notificationId !== expected.notificationId) {
      return { valid: false, reason: 'Action token notificationId mismatch.' };
    }
    if (expected.taskId && parsed.taskId && parsed.taskId !== expected.taskId) {
      return { valid: false, reason: 'Action token taskId mismatch.' };
    }
    return {
      valid: true,
      payload: {
        ownerId: parsed.ownerId,
        notificationId: parsed.notificationId,
        taskId: parsed.taskId,
        exp: parsed.exp,
      },
    };
  } catch {
    return { valid: false, reason: 'Corrupt action token payload.' };
  }
}
