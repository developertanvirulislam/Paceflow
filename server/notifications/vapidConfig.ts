import { createRequire } from 'node:module';
import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const webpush = require('web-push') as typeof import('web-push');

export interface VapidDiagnostics {
  hasPublicKeyEnv: boolean;
  hasPrivateKeyEnv: boolean;
  nodeEnv: string;
  ephemeralDevFallback: boolean;
}

export interface VapidConfigStatus {
  configured: boolean;
  source: 'env' | 'dev_cache' | 'missing';
  keyValid: boolean;
  subjectValid: boolean;
  publicKey: string;
  subject: string;
  diagnostics: VapidDiagnostics;
  warning?: string;
}

interface InternalVapidPair {
  publicKey: string;
  privateKey: string;
  subject: string;
  source: 'env' | 'dev_cache' | 'missing';
  keyValid: boolean;
  subjectValid: boolean;
  diagnostics: VapidDiagnostics;
  warning?: string;
}

const DEV_VAPID_FILE = path.join(os.tmpdir(), 'paceflow-dev-vapid-v1.json');

let cachedDevPair: { publicKey: string; privateKey: string } | null = null;

function decodeBase64Url(value: string): Buffer | null {
  const cleaned = value.trim();
  if (!cleaned || !/^[A-Za-z0-9\-_]+={0,2}$/.test(cleaned)) {
    return null;
  }
  const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const padding = '='.repeat((4 - (normalized.length % 4)) % 4);
  try {
    return Buffer.from(normalized + padding, 'base64');
  } catch {
    return null;
  }
}

export function validateVapidSubject(subject: string): boolean {
  const trimmed = subject.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('mailto:')) {
    return trimmed.length > 8 && trimmed.includes('@');
  }
  if (trimmed.startsWith('https://')) {
    try {
      const url = new URL(trimmed);
      return url.protocol === 'https:' && Boolean(url.hostname);
    } catch {
      return false;
    }
  }
  return false;
}

export function validateVapidKeyPair(
  publicKey: string,
  privateKey: string
): { valid: boolean; reason?: string } {
  if (!publicKey || !privateKey) {
    return { valid: false, reason: 'VAPID public or private key is missing.' };
  }

  const pubBuf = decodeBase64Url(publicKey);
  if (!pubBuf || pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    return {
      valid: false,
      reason: 'VAPID_PUBLIC_KEY must be an uncompressed 65-byte base64url ECDSA P-256 public key.',
    };
  }

  const privBuf = decodeBase64Url(privateKey);
  if (!privBuf || privBuf.length !== 32) {
    return {
      valid: false,
      reason: 'VAPID_PRIVATE_KEY must be a 32-byte base64url ECDSA P-256 private key.',
    };
  }

  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privBuf);
    const derivedPub = ecdh.getPublicKey(undefined, 'uncompressed');
    if (derivedPub.length !== 65 || !crypto.timingSafeEqual(derivedPub, pubBuf)) {
      return {
        valid: false,
        reason: 'VAPID_PUBLIC_KEY does not match VAPID_PRIVATE_KEY.',
      };
    }
    return { valid: true };
  } catch {
    return {
      valid: false,
      reason: 'VAPID private key is outside the valid ECDSA P-256 curve range.',
    };
  }
}

function loadOrCreateDevVapidKeys(): { publicKey: string; privateKey: string } {
  if (cachedDevPair && validateVapidKeyPair(cachedDevPair.publicKey, cachedDevPair.privateKey).valid) {
    return cachedDevPair;
  }

  try {
    if (fs.existsSync(DEV_VAPID_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DEV_VAPID_FILE, 'utf8')) as {
        publicKey?: string;
        privateKey?: string;
      };
      if (
        parsed.publicKey &&
        parsed.privateKey &&
        validateVapidKeyPair(parsed.publicKey, parsed.privateKey).valid
      ) {
        cachedDevPair = { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
        return cachedDevPair;
      }
    }
  } catch {
    // Regenerate below
  }

  const generated = webpush.generateVAPIDKeys();
  cachedDevPair = {
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
  };
  try {
    fs.writeFileSync(DEV_VAPID_FILE, JSON.stringify(cachedDevPair), { mode: 0o600 });
  } catch {
    // Non-fatal in read-only environments
  }
  return cachedDevPair;
}

export function resolveVapidConfig(): InternalVapidPair {
  const envPublic = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPrivate = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = String(process.env.VAPID_SUBJECT || 'mailto:support@paceflow.app').trim();
  const nodeEnv = String(process.env.NODE_ENV || 'development').trim() || 'development';
  const subjectValid = validateVapidSubject(subject);

  const diagnostics: VapidDiagnostics = {
    hasPublicKeyEnv: Boolean(envPublic),
    hasPrivateKeyEnv: Boolean(envPrivate),
    nodeEnv,
    ephemeralDevFallback: false,
  };

  if (envPublic && envPrivate) {
    const pairCheck = validateVapidKeyPair(envPublic, envPrivate);
    const warnings: string[] = [];
    if (!pairCheck.valid && pairCheck.reason) warnings.push(pairCheck.reason);
    if (!subjectValid) {
      warnings.push('VAPID_SUBJECT must start with mailto: or https://.');
    }
    return {
      publicKey: envPublic,
      privateKey: envPrivate,
      subject,
      source: 'env',
      keyValid: pairCheck.valid,
      subjectValid,
      diagnostics,
      ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
    };
  }

  if (envPublic || envPrivate) {
    return {
      publicKey: '',
      privateKey: '',
      subject,
      source: 'missing',
      keyValid: false,
      subjectValid,
      diagnostics,
      warning:
        'Partial VAPID environment configuration: both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together.',
    };
  }

  if (nodeEnv === 'production') {
    return {
      publicKey: '',
      privateKey: '',
      subject,
      source: 'missing',
      keyValid: false,
      subjectValid,
      diagnostics,
      warning:
        'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are not configured on the production server. Web Push delivery is disabled until set.',
    };
  }

  const devPair = loadOrCreateDevVapidKeys();
  const devPairCheck = validateVapidKeyPair(devPair.publicKey, devPair.privateKey);
  const warnings = [
    'Using ephemeral development VAPID keys. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY in environment variables so mobile subscriptions survive server restarts.',
  ];
  if (!subjectValid) {
    warnings.unshift('VAPID_SUBJECT must start with mailto: or https://.');
  }

  return {
    publicKey: devPair.publicKey,
    privateKey: devPair.privateKey,
    subject,
    source: 'dev_cache',
    keyValid: devPairCheck.valid,
    subjectValid,
    diagnostics: {
      ...diagnostics,
      ephemeralDevFallback: true,
    },
    warning: warnings.join(' '),
  };
}

export function getPublicVapidStatus(): VapidConfigStatus {
  const cfg = resolveVapidConfig();
  return {
    configured: Boolean(cfg.publicKey && cfg.privateKey && cfg.keyValid && cfg.subjectValid),
    source: cfg.source,
    keyValid: cfg.keyValid,
    subjectValid: cfg.subjectValid,
    publicKey: cfg.keyValid && cfg.subjectValid ? cfg.publicKey : '',
    subject: cfg.subject,
    diagnostics: cfg.diagnostics,
    ...(cfg.warning ? { warning: cfg.warning } : {}),
  };
}

// Abort Web Push requests that stop receiving socket activity for too long.
// This is a socket inactivity timeout, not a total request deadline.
export const DEFAULT_WEB_PUSH_SOCKET_TIMEOUT_MS = 20_000;

// Total time a single push request may take, enforced by destroying its socket
// (see createDeadlineAgent). Destroying the socket really ends the request; it
// does not prove the push service did not accept it, so a request cut off this
// way is reported as an unknown outcome, never as a retryable failure.
export const DEFAULT_WEB_PUSH_DEADLINE_MS = 30_000;

export interface WebPushSendPayload {
  title: string;
  body: string;
  taskId: string;
  notificationId: string;
  type: string;
  scheduledTime: string;
  url?: string;
  actionToken?: string;
  placeAlarmIds?: string[];
  placeAlarmGroupKey?: string;
  locationName?: string;
  transition?: 'ENTER' | 'EXIT';
}

/**
 * - `delivered`: the push service accepted the request (2xx).
 * - `rejected`: a response, or a failure before any connection was made, proves
 *   the request was not accepted. `retryable` says whether trying again later
 *   may succeed.
 * - `unknown`: the request may have been accepted (timeout, reset connection,
 *   gateway error, unexpected failure). Callers must never retry it
 *   automatically.
 *
 * `outcome` is optional for compatibility with simple senders; callers classify
 * a result without one from `ok` and `statusCode` (see classifySendResult).
 */
export interface WebPushSendResult {
  ok: boolean;
  statusCode?: number;
  errorMessage?: string;
  outcome?: 'delivered' | 'rejected' | 'unknown';
  retryable?: boolean;
  /** Short, sanitized classification; never endpoint, key or payload data. */
  errorCode?: string;
}

export type WebPushSender = (
  subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  },
  payload: WebPushSendPayload
) => Promise<WebPushSendResult>;

type WebPushSubscriptionInput = Parameters<WebPushSender>[0];
type WebPushRequestOptions = Parameters<typeof webpush.sendNotification>[2];

/** The subset of the web-push module the sender uses; injectable for tests. */
export interface WebPushTransport {
  generateRequestDetails(
    subscription: WebPushSubscriptionInput,
    payload: string,
    options: WebPushRequestOptions
  ): unknown;
  sendNotification(
    subscription: WebPushSubscriptionInput,
    payload: string,
    options: WebPushRequestOptions
  ): Promise<{ statusCode: number }>;
}

export interface WebPushSenderOptions {
  socketTimeoutMs?: number;
  deadlineMs?: number;
  resolveConfig?: () => Pick<
    InternalVapidPair,
    'publicKey' | 'privateKey' | 'subject' | 'keyValid' | 'subjectValid' | 'warning'
  >;
  transport?: WebPushTransport;
}

// Failures that happen before a connection to the push service exists: the
// request cannot have been received.
const PRE_CONNECT_ERROR_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);

export const WEB_PUSH_DEADLINE_ERROR_CODE = 'PACEFLOW_PUSH_DEADLINE';

/**
 * A one-request HTTPS agent that destroys its socket once `deadlineMs` has
 * passed since the connection began (DNS, connect, TLS, request and response
 * all count). Use a new agent per request: keep-alive is off, so the socket
 * lives exactly as long as the request.
 */
export function createDeadlineAgent(deadlineMs: number): https.Agent {
  class DeadlineAgent extends https.Agent {
    override createConnection(
      ...args: Parameters<https.Agent['createConnection']>
    ): ReturnType<https.Agent['createConnection']> {
      const socket = super.createConnection(...args);
      if (socket) {
        const timer = setTimeout(() => {
          const error = new Error('Web Push request deadline exceeded.') as NodeJS.ErrnoException;
          error.code = WEB_PUSH_DEADLINE_ERROR_CODE;
          socket.destroy(error);
        }, deadlineMs);
        timer.unref?.();
        socket.once('close', () => clearTimeout(timer));
      }
      return socket;
    }
  }
  return new DeadlineAgent({ keepAlive: false });
}

/**
 * Classify a failed web-push request. Only a push-service response or a
 * failure before connecting counts as a rejection; everything else may have
 * reached the push service and is unknown.
 */
export function classifyWebPushFailure(err: unknown): WebPushSendResult {
  const failure = (err ?? {}) as { statusCode?: unknown; code?: unknown };
  if (typeof failure.statusCode === 'number') {
    return {
      ok: false,
      statusCode: failure.statusCode,
      errorMessage: `Push service responded ${failure.statusCode}.`,
    };
  }
  const code = typeof failure.code === 'string' ? failure.code : '';
  if (PRE_CONNECT_ERROR_CODES.has(code)) {
    return {
      ok: false,
      outcome: 'rejected',
      retryable: true,
      errorCode: 'connect_failed',
      errorMessage: 'Could not connect to the push service.',
    };
  }
  if (code === WEB_PUSH_DEADLINE_ERROR_CODE) {
    return {
      ok: false,
      outcome: 'unknown',
      errorCode: 'transport_deadline',
      errorMessage: 'Push request exceeded its deadline; delivery outcome unknown.',
    };
  }
  return {
    ok: false,
    outcome: 'unknown',
    errorCode: 'transport_error',
    errorMessage: 'Push request failed without a response; delivery outcome unknown.',
  };
}

export function createWebPushSender(options: WebPushSenderOptions = {}): WebPushSender {
  const socketTimeoutMs = options.socketTimeoutMs ?? DEFAULT_WEB_PUSH_SOCKET_TIMEOUT_MS;
  const deadlineMs = options.deadlineMs ?? DEFAULT_WEB_PUSH_DEADLINE_MS;
  const resolveConfig = options.resolveConfig ?? resolveVapidConfig;
  const transport: WebPushTransport = options.transport ?? (webpush as unknown as WebPushTransport);

  return async (subscription, payload) => {
    const cfg = resolveConfig();
    if (!cfg.publicKey || !cfg.privateKey || !cfg.keyValid || !cfg.subjectValid) {
      return {
        ok: false,
        statusCode: 503,
        outcome: 'rejected',
        retryable: true,
        errorCode: 'vapid_unavailable',
        errorMessage: cfg.warning || 'VAPID keys are not configured or failed ECDSA validation.',
      };
    }

    const target: WebPushSubscriptionInput = {
      endpoint: subscription.endpoint,
      keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
    };
    const body = JSON.stringify(payload);
    const vapidDetails = { subject: cfg.subject, publicKey: cfg.publicKey, privateKey: cfg.privateKey };

    // Build (and discard) the request first: a subscription, payload or VAPID
    // problem fails here, before any network I/O, so it is a definite rejection.
    try {
      transport.generateRequestDetails(target, body, { TTL: 300, vapidDetails });
    } catch {
      return {
        ok: false,
        outcome: 'rejected',
        retryable: false,
        errorCode: 'request_invalid',
        errorMessage: 'Push request could not be built for this subscription.',
      };
    }

    try {
      const res = await transport.sendNotification(target, body, {
        TTL: 300,
        timeout: socketTimeoutMs,
        agent: createDeadlineAgent(deadlineMs),
        vapidDetails,
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return { ok: true, statusCode: res.statusCode, outcome: 'delivered' };
      }
      return classifyWebPushFailure(res);
    } catch (err: unknown) {
      return classifyWebPushFailure(err);
    }
  };
}

export const defaultWebPushSender: WebPushSender = createWebPushSender();
