import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { decryptServerSecret, encryptServerSecret } from '../notion/notionAuth.ts';
import { sanitizeSecretText } from '../../ai/validation.ts';
import type { GoogleAuthStore } from './googleAuthStore.ts';
import {
  type AuthenticatedFirebaseUser,
  type GoogleConnectionState,
  GoogleIntegrationError,
  type GoogleOAuthAdapter,
  type GoogleOAuthTokenResponse,
  type GoogleStatusSummary,
} from './googleTypes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');

const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
const TASKS_API_BASE = 'https://tasks.googleapis.com/tasks/v1';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const OAUTH_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

export const DEFAULT_GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/tasks.readonly',
];

/** Google grants over 20 scopes at sign-in, more than the database rules accept; these are the ones used. */
function usedScopes(granted: string[]): string[] {
  const used = granted.filter((scope) => DEFAULT_GOOGLE_SCOPES.includes(scope));
  return used.length > 0 ? used : granted.slice(0, 20);
}

const REQUIRED_PERMISSION_DESCRIPTIONS = [
  'View and edit your Google Calendars & Events',
  'Read busy/free availability blocks for conflict detection',
  'View and manage your Google Tasks lists and items',
];

let cachedOAuthClientIdFromConfig: string | null = null;

function readOAuthClientIdFromFirebaseConfig(): string {
  if (cachedOAuthClientIdFromConfig !== null) return cachedOAuthClientIdFromConfig;
  try {
    const raw = fs.readFileSync(path.join(ROOT_DIR, 'firebase-applet-config.json'), 'utf8');
    const parsed = JSON.parse(raw) as { oAuthClientId?: string };
    cachedOAuthClientIdFromConfig = String(parsed.oAuthClientId || '').trim();
  } catch {
    cachedOAuthClientIdFromConfig = '';
  }
  return cachedOAuthClientIdFromConfig;
}

export function resolveGoogleClientConfig(): {
  clientId: string;
  clientSecret: string;
  offlineRefreshConfigured: boolean;
} {
  const clientId =
    process.env.GOOGLE_CLIENT_ID?.trim() || readOAuthClientIdFromFirebaseConfig();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
  return {
    clientId,
    clientSecret,
    offlineRefreshConfigured: Boolean(clientId && clientSecret),
  };
}

function classifyOAuthTokenError(status: number, rawBody: string): GoogleIntegrationError {
  const lower = rawBody.toLowerCase();
  if (
    status === 400 ||
    status === 401 ||
    lower.includes('invalid_grant') ||
    lower.includes('invalid_client') ||
    lower.includes('unauthorized_client') ||
    lower.includes('token has been expired or revoked')
  ) {
    return new GoogleIntegrationError({
      message: 'Google authorization expired or was revoked. Reconnect your Google account.',
      code: 'reauthorization_required',
      statusCode: 401,
      retryable: false,
    });
  }
  return new GoogleIntegrationError({
    message: `Google OAuth service temporarily unavailable (${status}).`,
    code: 'temporarily_unavailable',
    statusCode: 503,
    retryable: true,
  });
}

export const defaultGoogleOAuthAdapter: GoogleOAuthAdapter = {
  async exchangeCode({ code, clientId, clientSecret, redirectUri }) {
    const params = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri || 'postmessage',
      grant_type: 'authorization_code',
    });

    let res: Response;
    try {
      res = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
    } catch (err) {
      throw new GoogleIntegrationError({
        message: 'Network error reaching Google OAuth token endpoint.',
        code: 'temporarily_unavailable',
        statusCode: 503,
        retryable: true,
        cause: err,
      });
    }

    const text = await res.text();
    if (!res.ok) {
      throw classifyOAuthTokenError(res.status, text);
    }
    return JSON.parse(text) as GoogleOAuthTokenResponse;
  },

  async refreshToken({ refreshToken, clientId, clientSecret }) {
    const params = new URLSearchParams({
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
    });

    let res: Response;
    try {
      res = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
    } catch (err) {
      throw new GoogleIntegrationError({
        message: 'Network error refreshing Google access token.',
        code: 'temporarily_unavailable',
        statusCode: 503,
        retryable: true,
        cause: err,
      });
    }

    const text = await res.text();
    if (!res.ok) {
      throw classifyOAuthTokenError(res.status, text);
    }
    return JSON.parse(text) as GoogleOAuthTokenResponse;
  },

  async inspectAccessToken(accessToken) {
    try {
      const infoRes = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`
      );
      if (infoRes.ok) {
        const info = (await infoRes.json()) as {
          email?: string;
          scope?: string;
          expires_in?: string | number;
        };
        return {
          email: info.email,
          scopes: typeof info.scope === 'string' ? info.scope.split(/\s+/).filter(Boolean) : [],
          expiresInSeconds: info.expires_in ? Number(info.expires_in) : 3500,
        };
      }
      if (infoRes.status === 400 || infoRes.status === 401) {
        throw new GoogleIntegrationError({
          message: 'Provided Google access token is invalid or expired.',
          code: 'reauthorization_required',
          statusCode: 401,
        });
      }
    } catch (err) {
      if (err instanceof GoogleIntegrationError) throw err;
    }

    // Fallback when tokeninfo endpoint is unreachable: validate against calendarList
    const calRes = await fetch(`${CALENDAR_API_BASE}/users/me/calendarList?maxResults=1`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (calRes.status === 401) {
      throw new GoogleIntegrationError({
        message: 'Google access token expired or unauthorized.',
        code: 'reauthorization_required',
        statusCode: 401,
      });
    }
    if (!calRes.ok) {
      throw new GoogleIntegrationError({
        message: `Google verification failed (${calRes.status}).`,
        code: calRes.status >= 500 ? 'temporarily_unavailable' : 'google_api_error',
        statusCode: calRes.status >= 500 ? 503 : calRes.status,
      });
    }
    return {
      scopes: [...DEFAULT_GOOGLE_SCOPES],
      expiresInSeconds: 3500,
    };
  },

  async revokeToken(token) {
    await fetch(`${OAUTH_REVOKE_URL}?token=${encodeURIComponent(token)}`, {
      method: 'POST',
    }).catch(() => undefined);
  },

  async googleApiFetch(url, accessToken, init = {}) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${accessToken}`);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(url, {
      ...init,
      headers,
    });
  },
};

function formatDateInTimeZone(date: Date, timeZone: string): { dayDate: string; hhmm: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
    const hourRaw = get('hour');
    const safeHour = hourRaw === '24' ? '00' : hourRaw;
    return {
      dayDate: `${get('year')}-${get('month')}-${get('day')}`,
      hhmm: `${safeHour}:${get('minute')}`,
    };
  } catch {
    return {
      dayDate: date.toISOString().slice(0, 10),
      hhmm: date.toISOString().slice(11, 16),
    };
  }
}

function getTimeZoneOffsetString(timeZone: string): string {
  if (timeZone === 'Asia/Dhaka') return '+06:00';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    }).formatToParts(new Date());
    const tzName = parts.find((p) => p.type === 'timeZoneName')?.value || '';
    const match = tzName.match(/GMT([+-]\d{2}:\d{2})/);
    if (match) return match[1];
  } catch {
    // Fallback
  }
  return '+06:00';
}

function minutesToHHMM(total: number): string {
  const clamped = ((Math.round(total) % 1440) + 1440) % 1440;
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

function hhmmToMinutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return 9 * 60;
  return Math.min(1439, Math.max(0, Number(m[1]) * 60 + Number(m[2])));
}

export function normalizeCalendarEvent(raw: Record<string, unknown>, calendarId: string, timeZone: string) {
  const id = String(raw.id || '');
  const status = typeof raw.status === 'string' ? raw.status : undefined;
  if (!id || status === 'cancelled') return null;

  const start = (raw.start || {}) as { date?: string; dateTime?: string };
  const end = (raw.end || {}) as { date?: string; dateTime?: string };
  const extended = (raw.extendedProperties || {}) as { private?: Record<string, string> };
  const paceflowTaskId = extended.private?.paceflowTaskId;
  const paceflowOwnerId = extended.private?.paceflowOwnerId;

  if (start.date && !start.dateTime) {
    return {
      id,
      calendarId,
      summary: String(raw.summary || '(Untitled Event)').trim(),
      description: typeof raw.description === 'string' ? raw.description : undefined,
      location: typeof raw.location === 'string' ? raw.location : undefined,
      htmlLink: typeof raw.htmlLink === 'string' ? raw.htmlLink : undefined,
      startIso: start.date,
      endIso: end.date || start.date,
      dayDate: start.date,
      startTime: '00:00',
      endTime: '23:59',
      durationMinutes: 0,
      isAllDay: true,
      isBusy: raw.transparency !== 'transparent',
      paceflowTaskId,
      paceflowOwnerId,
      status,
    };
  }

  if (!start.dateTime || !end.dateTime) return null;
  const startDt = new Date(start.dateTime);
  const endDt = new Date(end.dateTime);
  const startFmt = formatDateInTimeZone(startDt, timeZone);
  const endFmt = formatDateInTimeZone(endDt, timeZone);

  return {
    id,
    calendarId,
    summary: String(raw.summary || '(Untitled Event)').trim(),
    description: typeof raw.description === 'string' ? raw.description : undefined,
    location: typeof raw.location === 'string' ? raw.location : undefined,
    htmlLink: typeof raw.htmlLink === 'string' ? raw.htmlLink : undefined,
    startIso: start.dateTime,
    endIso: end.dateTime,
    dayDate: startFmt.dayDate,
    startTime: startFmt.hhmm,
    endTime: endFmt.dayDate === startFmt.dayDate ? endFmt.hhmm : '23:59',
    durationMinutes: Math.max(1, Math.round((endDt.getTime() - startDt.getTime()) / 60000)),
    isAllDay: false,
    isBusy: raw.transparency !== 'transparent',
    paceflowTaskId,
    paceflowOwnerId,
    status,
  };
}

export function normalizeGoogleTask(raw: Record<string, unknown>, taskListId: string) {
  const id = String(raw.id || '');
  if (!id || raw.deleted === true) return null;
  const notes = typeof raw.notes === 'string' ? raw.notes : undefined;
  const due = typeof raw.due === 'string' ? raw.due : undefined;
  const match = notes ? notes.match(/\[paceflow:([a-zA-Z0-9_-]+)\]/) : null;
  return {
    id,
    taskListId,
    title: String(raw.title || '(Untitled Task)').trim(),
    notes,
    status: raw.status === 'completed' ? ('completed' as const) : ('needsAction' as const),
    due,
    dueDate: due ? due.slice(0, 10) : undefined,
    completed: typeof raw.completed === 'string' ? raw.completed : undefined,
    updated: typeof raw.updated === 'string' ? raw.updated : undefined,
    paceflowTaskId: match?.[1],
    webViewLink: typeof raw.webViewLink === 'string' ? raw.webViewLink : undefined,
  };
}

export class GoogleWorkspaceService {
  private readonly store: GoogleAuthStore;
  private readonly adapter: GoogleOAuthAdapter;

  constructor(store: GoogleAuthStore, adapter: GoogleOAuthAdapter = defaultGoogleOAuthAdapter) {
    this.store = store;
    this.adapter = adapter;
  }

  getStore(): GoogleAuthStore {
    return this.store;
  }

  private deriveConnectionStatus(
    config: Awaited<ReturnType<GoogleAuthStore['getConfig']>>,
    secret: Awaited<ReturnType<GoogleAuthStore['getSecret']>>
  ): { connected: boolean; connectionStatus: GoogleConnectionState } {
    if (!config || !config.connected || !secret) {
      if (config?.lastErrorCode === 'reauthorization_required') {
        return { connected: false, connectionStatus: 'Reauthorization Required' };
      }
      return { connected: false, connectionStatus: 'Disconnected' };
    }

    if (config.lastErrorCode === 'reauthorization_required') {
      return { connected: false, connectionStatus: 'Reauthorization Required' };
    }
    if (config.lastErrorCode === 'temporarily_unavailable') {
      return { connected: true, connectionStatus: 'Temporarily Unavailable' };
    }
    if (config.lastErrorCode === 'error') {
      return { connected: true, connectionStatus: 'Error' };
    }

    const expiresMs = Date.parse(secret.expiresAtIso || '');
    const expired = Number.isFinite(expiresMs) && expiresMs <= Date.now() + 30_000;
    const { offlineRefreshConfigured } = resolveGoogleClientConfig();
    const canRefresh = Boolean(secret.encryptedRefreshToken && offlineRefreshConfigured);

    if (expired && !canRefresh) {
      return { connected: false, connectionStatus: 'Reauthorization Required' };
    }

    return { connected: true, connectionStatus: 'Connected' };
  }

  async getStatus(authUser: AuthenticatedFirebaseUser, tryAutoRefresh = true): Promise<GoogleStatusSummary> {
    const clientCfg = resolveGoogleClientConfig();
    let [config, secret] = await Promise.all([
      this.store.getConfig(authUser),
      this.store.getSecret(authUser),
    ]);

    if (
      tryAutoRefresh &&
      config?.connected &&
      secret?.encryptedRefreshToken &&
      clientCfg.offlineRefreshConfigured
    ) {
      const expiresMs = Date.parse(secret.expiresAtIso || '');
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now() + 60_000) {
        try {
          await this.getAuthorizedAccessToken(authUser, true);
          [config, secret] = await Promise.all([
            this.store.getConfig(authUser),
            this.store.getSecret(authUser),
          ]);
        } catch {
          [config, secret] = await Promise.all([
            this.store.getConfig(authUser),
            this.store.getSecret(authUser),
          ]);
        }
      }
    }

    const { connected, connectionStatus } = this.deriveConnectionStatus(config, secret);
    const hasRefreshToken = Boolean(secret?.encryptedRefreshToken || config?.hasRefreshToken);

    return {
      connected,
      connectionStatus,
      hasRefreshToken,
      offlineRefreshConfigured: clientCfg.offlineRefreshConfigured,
      clientId: clientCfg.clientId,
      scopes: config?.scopes ?? secret?.scopes ?? [],
      requiredPermissions: REQUIRED_PERMISSION_DESCRIPTIONS,
      email: config?.email ?? secret?.email ?? authUser.email,
      selectedCalendarId: config?.selectedCalendarId || 'primary',
      selectedTaskListId: config?.selectedTaskListId || '',
      timeZone: config?.timeZone || 'Asia/Dhaka',
      connectedAtIso: config?.connectedAtIso ?? secret?.connectedAtIso,
      lastSyncedAtIso: config?.lastSyncedAtIso,
      lastRefreshAtIso: config?.lastRefreshAtIso,
      lastError: config?.lastError,
      tokenMode: hasRefreshToken
        ? 'offline_refresh'
        : secret
        ? 'session_only'
        : 'none',
    };
  }

  async exchangeAuthCode(
    authUser: AuthenticatedFirebaseUser,
    input: { code: string; redirectUri?: string }
  ): Promise<GoogleStatusSummary> {
    const code = String(input.code || '').trim();
    if (!code) {
      throw new GoogleIntegrationError({
        message: 'Google authorization code is required.',
        code: 'bad_request',
        statusCode: 400,
      });
    }

    const clientCfg = resolveGoogleClientConfig();
    if (!clientCfg.clientId || !clientCfg.clientSecret) {
      throw new GoogleIntegrationError({
        message:
          'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured on the server to exchange offline authorization codes.',
        code: 'config_error',
        statusCode: 500,
      });
    }

    const tokenData = await this.adapter.exchangeCode({
      code,
      clientId: clientCfg.clientId,
      clientSecret: clientCfg.clientSecret,
      redirectUri: input.redirectUri || 'postmessage',
    });

    const [existingSecret, existingConfig] = await Promise.all([
      this.store.getSecret(authUser),
      this.store.getConfig(authUser),
    ]);

    const inspected = await this.adapter
      .inspectAccessToken(tokenData.access_token)
      .catch(() => ({ email: authUser.email, scopes: [], expiresInSeconds: tokenData.expires_in }));

    const scopes = tokenData.scope
      ? usedScopes(tokenData.scope.split(/\s+/).filter(Boolean))
      : inspected.scopes.length > 0
      ? usedScopes(inspected.scopes)
      : [...DEFAULT_GOOGLE_SCOPES];

    const expiresInSec = Math.max(60, Number(tokenData.expires_in || inspected.expiresInSeconds || 3500));
    const expiresAtIso = new Date(Date.now() + expiresInSec * 1000).toISOString();
    const nowIso = new Date().toISOString();

    const encryptedRefreshToken = tokenData.refresh_token
      ? encryptServerSecret(tokenData.refresh_token)
      : existingSecret?.encryptedRefreshToken;

    await this.store.saveSecret(authUser, {
      encryptedAccessToken: encryptServerSecret(tokenData.access_token),
      encryptedRefreshToken,
      expiresAtIso,
      scopes,
      tokenType: tokenData.token_type || 'Bearer',
      email: inspected.email || existingConfig?.email || authUser.email,
      connectedAtIso: existingConfig?.connectedAtIso || nowIso,
    });

    await this.store.saveConfig(authUser, {
      connected: true,
      email: inspected.email || existingConfig?.email || authUser.email,
      selectedCalendarId: existingConfig?.selectedCalendarId || 'primary',
      selectedTaskListId: existingConfig?.selectedTaskListId || '',
      timeZone: existingConfig?.timeZone || 'Asia/Dhaka',
      scopes,
      hasRefreshToken: Boolean(encryptedRefreshToken),
      connectedAtIso: existingConfig?.connectedAtIso || nowIso,
      lastSyncedAtIso: existingConfig?.lastSyncedAtIso,
      lastRefreshAtIso: nowIso,
      lastError: undefined,
      lastErrorCode: undefined,
    });

    return this.getStatus(authUser, false);
  }

  async storeSessionAccessToken(
    authUser: AuthenticatedFirebaseUser,
    input: { accessToken: string; expiresInSeconds?: number; email?: string }
  ): Promise<GoogleStatusSummary> {
    const accessToken = String(input.accessToken || '').trim();
    if (!accessToken || accessToken === 'undefined' || accessToken === 'null') {
      throw new GoogleIntegrationError({
        message: 'Valid Google access token is required.',
        code: 'bad_request',
        statusCode: 400,
      });
    }

    const inspected = await this.adapter.inspectAccessToken(accessToken);
    const [existingSecret, existingConfig] = await Promise.all([
      this.store.getSecret(authUser),
      this.store.getConfig(authUser),
    ]);

    const expiresInSec = Math.max(
      120,
      Number(input.expiresInSeconds || inspected.expiresInSeconds || 3500)
    );
    const expiresAtIso = new Date(Date.now() + expiresInSec * 1000).toISOString();
    const nowIso = new Date().toISOString();
    const scopes =
      inspected.scopes.length > 0 ? usedScopes(inspected.scopes) : [...DEFAULT_GOOGLE_SCOPES];

    await this.store.saveSecret(authUser, {
      encryptedAccessToken: encryptServerSecret(accessToken),
      encryptedRefreshToken: existingSecret?.encryptedRefreshToken,
      expiresAtIso,
      scopes,
      tokenType: 'Bearer',
      email: inspected.email || input.email || existingConfig?.email || authUser.email,
      connectedAtIso: existingConfig?.connectedAtIso || nowIso,
    });

    await this.store.saveConfig(authUser, {
      connected: true,
      email: inspected.email || input.email || existingConfig?.email || authUser.email,
      selectedCalendarId: existingConfig?.selectedCalendarId || 'primary',
      selectedTaskListId: existingConfig?.selectedTaskListId || '',
      timeZone: existingConfig?.timeZone || 'Asia/Dhaka',
      scopes,
      hasRefreshToken: Boolean(existingSecret?.encryptedRefreshToken),
      connectedAtIso: existingConfig?.connectedAtIso || nowIso,
      lastSyncedAtIso: existingConfig?.lastSyncedAtIso,
      lastRefreshAtIso: existingConfig?.lastRefreshAtIso,
      lastError: undefined,
      lastErrorCode: undefined,
    });

    return this.getStatus(authUser, false);
  }

  async getAuthorizedAccessToken(
    authUser: AuthenticatedFirebaseUser,
    forceRefresh = false
  ): Promise<string> {
    const [config, secret] = await Promise.all([
      this.store.getConfig(authUser),
      this.store.getSecret(authUser),
    ]);

    if (!config || !config.connected || !secret) {
      throw new GoogleIntegrationError({
        message: 'Google Calendar & Tasks are not connected.',
        code: 'reauthorization_required',
        statusCode: 401,
      });
    }

    let decryptedAccess = '';
    try {
      decryptedAccess = decryptServerSecret(secret.encryptedAccessToken);
    } catch {
      decryptedAccess = '';
    }

    const expiresMs = Date.parse(secret.expiresAtIso || '');
    const needsRefresh =
      forceRefresh ||
      !decryptedAccess ||
      !Number.isFinite(expiresMs) ||
      expiresMs <= Date.now() + 60_000;

    if (!needsRefresh) {
      return decryptedAccess;
    }

    if (!secret.encryptedRefreshToken) {
      await this.store.patchConfig(authUser, {
        connected: false,
        lastError: 'Google session token expired. Reauthorize to reconnect.',
        lastErrorCode: 'reauthorization_required',
      });
      throw new GoogleIntegrationError({
        message: 'Google session expired. Please reconnect your Google account.',
        code: 'reauthorization_required',
        statusCode: 401,
      });
    }

    const clientCfg = resolveGoogleClientConfig();
    if (!clientCfg.offlineRefreshConfigured) {
      await this.store.patchConfig(authUser, {
        connected: false,
        lastError: 'Server GOOGLE_CLIENT_SECRET missing for offline token refresh.',
        lastErrorCode: 'reauthorization_required',
      });
      throw new GoogleIntegrationError({
        message: 'Google token expired and offline refresh is not configured on this server.',
        code: 'reauthorization_required',
        statusCode: 401,
      });
    }

    let plainRefreshToken = '';
    try {
      plainRefreshToken = decryptServerSecret(secret.encryptedRefreshToken);
    } catch {
      await this.store.patchConfig(authUser, {
        connected: false,
        lastError: 'Stored Google credentials could not be decrypted. Please reconnect.',
        lastErrorCode: 'reauthorization_required',
      });
      throw new GoogleIntegrationError({
        message: 'Stored Google credentials need reauthorization.',
        code: 'reauthorization_required',
        statusCode: 401,
      });
    }

    try {
      const refreshed = await this.adapter.refreshToken({
        refreshToken: plainRefreshToken,
        clientId: clientCfg.clientId,
        clientSecret: clientCfg.clientSecret,
      });

      const nextExpiresIn = Math.max(60, Number(refreshed.expires_in || 3500));
      const nextExpiresAtIso = new Date(Date.now() + nextExpiresIn * 1000).toISOString();
      const nowIso = new Date().toISOString();
      const nextScopes = refreshed.scope
        ? usedScopes(refreshed.scope.split(/\s+/).filter(Boolean))
        : usedScopes(secret.scopes);

      await this.store.saveSecret(authUser, {
        ...secret,
        encryptedAccessToken: encryptServerSecret(refreshed.access_token),
        encryptedRefreshToken: refreshed.refresh_token
          ? encryptServerSecret(refreshed.refresh_token)
          : secret.encryptedRefreshToken,
        expiresAtIso: nextExpiresAtIso,
        scopes: nextScopes,
      });

      await this.store.patchConfig(authUser, {
        connected: true,
        scopes: nextScopes,
        hasRefreshToken: true,
        lastRefreshAtIso: nowIso,
        lastError: undefined,
        lastErrorCode: undefined,
      });

      return refreshed.access_token;
    } catch (err) {
      if (err instanceof GoogleIntegrationError && err.code === 'reauthorization_required') {
        await this.store.patchConfig(authUser, {
          connected: false,
          lastError: sanitizeSecretText(err.message),
          lastErrorCode: 'reauthorization_required',
        });
      } else {
        await this.store.patchConfig(authUser, {
          lastError: err instanceof Error ? sanitizeSecretText(err.message) : 'Token refresh failed.',
          lastErrorCode: 'temporarily_unavailable',
        });
      }
      throw err;
    }
  }

  private async fetchGoogleJson<T>(
    authUser: AuthenticatedFirebaseUser,
    url: string,
    init: RequestInit = {}
  ): Promise<T> {
    let token = await this.getAuthorizedAccessToken(authUser, false);
    let res = await this.adapter.googleApiFetch(url, token, init);

    if (res.status === 401) {
      token = await this.getAuthorizedAccessToken(authUser, true);
      res = await this.adapter.googleApiFetch(url, token, init);
    }

    if (res.status === 401) {
      await this.store.patchConfig(authUser, {
        connected: false,
        lastError: 'Google authorization rejected (401). Please reconnect.',
        lastErrorCode: 'reauthorization_required',
      });
      throw new GoogleIntegrationError({
        message: 'Google authorization expired. Please reconnect.',
        code: 'reauthorization_required',
        statusCode: 401,
      });
    }

    if (res.status === 204) {
      return undefined as T;
    }

    const raw = await res.text();
    let parsed: unknown = {};
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = { error: { message: raw } };
      }
    }

    if (!res.ok) {
      const msg =
        (parsed as { error?: { message?: string } })?.error?.message ||
        `Google API error (${res.status}).`;
      const isTransient = res.status === 429 || res.status >= 500;
      if (isTransient) {
        await this.store.patchConfig(authUser, {
          lastError: sanitizeSecretText(msg),
          lastErrorCode: 'temporarily_unavailable',
        });
      }
      throw new GoogleIntegrationError({
        message: sanitizeSecretText(msg),
        code: isTransient ? 'temporarily_unavailable' : 'google_api_error',
        statusCode: isTransient ? 503 : res.status,
      });
    }

    return parsed as T;
  }

  async testConnection(authUser: AuthenticatedFirebaseUser) {
    const [calendarsRes, taskListsRes] = await Promise.all([
      this.fetchGoogleJson<{ items?: unknown[] }>(
        authUser,
        `${CALENDAR_API_BASE}/users/me/calendarList?maxResults=5`
      ),
      this.fetchGoogleJson<{ items?: unknown[] }>(
        authUser,
        `${TASKS_API_BASE}/users/@me/lists?maxResults=5`
      ),
    ]);
    await this.store.patchConfig(authUser, {
      lastError: undefined,
      lastErrorCode: undefined,
    });
    const status = await this.getStatus(authUser, false);
    return {
      ok: true,
      calendarCount: (calendarsRes.items || []).length,
      taskListCount: (taskListsRes.items || []).length,
      status,
    };
  }

  async disconnect(authUser: AuthenticatedFirebaseUser): Promise<GoogleStatusSummary> {
    const secret = await this.store.getSecret(authUser);
    if (secret) {
      try {
        const token = secret.encryptedRefreshToken
          ? decryptServerSecret(secret.encryptedRefreshToken)
          : decryptServerSecret(secret.encryptedAccessToken);
        await this.adapter.revokeToken(token);
      } catch {
        // Best effort revoke
      }
    }
    await this.store.deleteSecret(authUser);
    await this.store.patchConfig(authUser, {
      connected: false,
      hasRefreshToken: false,
      lastError: undefined,
      lastErrorCode: undefined,
    });
    return this.getStatus(authUser, false);
  }

  async listCalendars(authUser: AuthenticatedFirebaseUser) {
    const [calData, tzData] = await Promise.all([
      this.fetchGoogleJson<{ items?: Array<Record<string, unknown>> }>(
        authUser,
        `${CALENDAR_API_BASE}/users/me/calendarList?minAccessRole=reader`
      ),
      this.fetchGoogleJson<{ value?: string }>(
        authUser,
        `${CALENDAR_API_BASE}/users/me/settings/timezone`
      ).catch(() => ({ value: 'Asia/Dhaka' })),
    ]);

    const calendars = (calData.items || [])
      .map((item) => ({
        id: String(item.id || ''),
        summary: String(item.summary || (item.primary ? 'Primary Calendar' : item.id || 'Calendar')),
        primary: Boolean(item.primary),
        timeZone: String(item.timeZone || tzData.value || 'Asia/Dhaka'),
        accessRole: String(item.accessRole || 'reader'),
        backgroundColor: typeof item.backgroundColor === 'string' ? item.backgroundColor : undefined,
      }))
      .sort((a, b) => Number(b.primary) - Number(a.primary));

    return {
      calendars,
      timeZone: tzData.value || calendars.find((c) => c.primary)?.timeZone || 'Asia/Dhaka',
    };
  }

  async listEvents(
    authUser: AuthenticatedFirebaseUser,
    input: {
      calendarId?: string;
      timeMin: string;
      timeMax: string;
      timeZone?: string;
    }
  ) {
    const calendarId = input.calendarId || 'primary';
    const timeZone = input.timeZone || 'Asia/Dhaka';
    const params = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      timeMin: input.timeMin,
      timeMax: input.timeMax,
      timeZone,
      maxResults: '2500',
    });

    const items: Array<Record<string, unknown>> = [];
    let pageToken: string | undefined;
    do {
      if (pageToken) params.set('pageToken', pageToken);
      const page: { items?: Array<Record<string, unknown>>; nextPageToken?: string } =
        await this.fetchGoogleJson(
          authUser,
          `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`
        );
      items.push(...(page.items || []));
      pageToken = page.nextPageToken;
    } while (pageToken);

    const events = items
      .map((raw) => normalizeCalendarEvent(raw, calendarId, timeZone))
      .filter((ev): ev is NonNullable<typeof ev> => ev !== null);

    await this.store.patchConfig(authUser, {
      selectedCalendarId: calendarId,
      timeZone,
      lastSyncedAtIso: new Date().toISOString(),
      lastError: undefined,
      lastErrorCode: undefined,
    });

    return { events };
  }

  async syncCalendarActions(
    authUser: AuthenticatedFirebaseUser,
    input: {
      calendarId?: string;
      timeZone?: string;
      actions: Array<{
        action: 'create' | 'update' | 'delete';
        taskId?: string;
        eventId?: string;
        title?: string;
        dayDate?: string;
        startTime?: string;
        durationMinutes?: number;
        description?: string;
        category?: string;
      }>;
    }
  ) {
    const calendarId = input.calendarId || 'primary';
    const timeZone = input.timeZone || 'Asia/Dhaka';
    const offset = getTimeZoneOffsetString(timeZone);
    const results: Array<{ action: string; ok: boolean; eventId?: string }> = [];

    for (const item of input.actions) {
      if (item.action === 'delete' && item.eventId) {
        await this.fetchGoogleJson<void>(
          authUser,
          `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(
            item.eventId
          )}`,
          { method: 'DELETE' }
        ).catch((err: unknown) => {
          // Deleted by hand in the meantime: the calendar is already as it should be.
          const isGone =
            err instanceof GoogleIntegrationError && (err.statusCode === 404 || err.statusCode === 410);
          if (!isGone) throw err;
        });
        results.push({ action: 'delete', ok: true, eventId: item.eventId });
        continue;
      }

      if ((item.action === 'create' || item.action === 'update') && item.dayDate && item.title) {
        const startTime = item.startTime || '09:00';
        const startMin = hhmmToMinutes(startTime);
        const duration = Math.max(5, Number(item.durationMinutes || 30));
        const endMin = startMin + duration;
        let endDayDate = item.dayDate;
        let endTimeStr = minutesToHHMM(endMin);
        if (endMin >= 1440) {
          const [y, m, d] = item.dayDate.split('-').map(Number);
          const next = new Date(y, (m || 1) - 1, d || 1);
          next.setDate(next.getDate() + 1);
          endDayDate = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(
            next.getDate()
          ).padStart(2, '0')}`;
          endTimeStr = minutesToHHMM(endMin % 1440);
        }

        const payload = {
          summary: item.title.startsWith('[PaceFlow]') ? item.title : `[PaceFlow] ${item.title}`,
          description: item.description || 'Synced from PaceFlow Growth OS.',
          start: { dateTime: `${item.dayDate}T${startTime}:00${offset}`, timeZone },
          end: { dateTime: `${endDayDate}T${endTimeStr}:00${offset}`, timeZone },
          extendedProperties: {
            private: {
              paceflowOwnerId: authUser.uid,
              ...(item.taskId ? { paceflowTaskId: item.taskId } : {}),
              ...(item.category ? { paceflowCategory: item.category } : {}),
            },
          },
        };

        if (item.action === 'create') {
          const created = await this.fetchGoogleJson<{ id?: string }>(
            authUser,
            `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`,
            { method: 'POST', body: JSON.stringify(payload) }
          );
          results.push({ action: 'create', ok: true, eventId: created?.id });
        } else if (item.eventId) {
          const updated = await this.fetchGoogleJson<{ id?: string }>(
            authUser,
            `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(
              item.eventId
            )}`,
            { method: 'PATCH', body: JSON.stringify(payload) }
          );
          results.push({ action: 'update', ok: true, eventId: updated?.id || item.eventId });
        }
      }
    }

    await this.store.patchConfig(authUser, {
      selectedCalendarId: calendarId,
      timeZone,
      lastSyncedAtIso: new Date().toISOString(),
      lastError: undefined,
      lastErrorCode: undefined,
    });

    return { syncedCount: results.length, results };
  }

  async listTaskLists(authUser: AuthenticatedFirebaseUser) {
    const data = await this.fetchGoogleJson<{ items?: Array<Record<string, unknown>> }>(
      authUser,
      `${TASKS_API_BASE}/users/@me/lists?maxResults=50`
    );
    const taskLists = (data.items || []).map((item) => ({
      id: String(item.id || ''),
      title: String(item.title || 'My Tasks'),
      updated: typeof item.updated === 'string' ? item.updated : undefined,
    }));
    return { taskLists };
  }

  async listTaskItems(authUser: AuthenticatedFirebaseUser, taskListId: string) {
    const params = new URLSearchParams({
      showCompleted: 'true',
      showHidden: 'false',
      maxResults: '100',
    });
    const data = await this.fetchGoogleJson<{ items?: Array<Record<string, unknown>> }>(
      authUser,
      `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks?${params.toString()}`
    );

    const items = (data.items || [])
      .map((raw) => normalizeGoogleTask(raw, taskListId))
      .filter((it): it is NonNullable<typeof it> => it !== null);

    await this.store.patchConfig(authUser, {
      selectedTaskListId: taskListId,
      lastSyncedAtIso: new Date().toISOString(),
      lastError: undefined,
      lastErrorCode: undefined,
    });

    return { items };
  }

  async syncTaskActions(
    authUser: AuthenticatedFirebaseUser,
    input: {
      taskListId: string;
      actions: Array<{
        action: 'create' | 'update' | 'complete' | 'reopen' | 'delete';
        taskId?: string;
        googleTaskId?: string;
        title?: string;
        dayDate?: string;
        notes?: string;
        status?: 'needsAction' | 'completed';
      }>;
    }
  ) {
    const { taskListId, actions } = input;
    const results: Array<{ action: string; ok: boolean; googleTaskId?: string }> = [];

    for (const item of actions) {
      if (item.action === 'create' && item.title) {
        const body: Record<string, unknown> = {
          title: item.title,
          notes: item.notes || (item.taskId ? `[paceflow:${item.taskId}]` : ''),
          ...(item.dayDate ? { due: `${item.dayDate}T00:00:00.000Z` } : {}),
          status: item.status === 'completed' ? 'completed' : 'needsAction',
          ...(item.status === 'completed' ? { completed: new Date().toISOString() } : {}),
        };
        const created = await this.fetchGoogleJson<{ id?: string }>(
          authUser,
          `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks`,
          { method: 'POST', body: JSON.stringify(body) }
        );
        results.push({ action: 'create', ok: true, googleTaskId: created?.id });
      } else if (item.action === 'update' && item.googleTaskId && item.title) {
        const body: Record<string, unknown> = {
          title: item.title,
          notes: item.notes || '',
          ...(item.dayDate ? { due: `${item.dayDate}T00:00:00.000Z` } : {}),
          status: item.status === 'completed' ? 'completed' : 'needsAction',
          completed: item.status === 'completed' ? new Date().toISOString() : null,
        };
        await this.fetchGoogleJson(
          authUser,
          `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(
            item.googleTaskId
          )}`,
          { method: 'PATCH', body: JSON.stringify(body) }
        );
        results.push({ action: 'update', ok: true, googleTaskId: item.googleTaskId });
      } else if ((item.action === 'complete' || item.action === 'reopen') && item.googleTaskId) {
        const completed = item.action === 'complete';
        await this.fetchGoogleJson(
          authUser,
          `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(
            item.googleTaskId
          )}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              status: completed ? 'completed' : 'needsAction',
              completed: completed ? new Date().toISOString() : null,
            }),
          }
        );
        results.push({ action: item.action, ok: true, googleTaskId: item.googleTaskId });
      } else if (item.action === 'delete' && item.googleTaskId) {
        await this.fetchGoogleJson<void>(
          authUser,
          `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(
            item.googleTaskId
          )}`,
          { method: 'DELETE' }
        );
        results.push({ action: 'delete', ok: true, googleTaskId: item.googleTaskId });
      }
    }

    await this.store.patchConfig(authUser, {
      selectedTaskListId: taskListId,
      lastSyncedAtIso: new Date().toISOString(),
      lastError: undefined,
      lastErrorCode: undefined,
    });

    return { syncedCount: results.length, results };
  }
}
