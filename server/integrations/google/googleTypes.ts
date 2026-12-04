import type { EncryptedTokenPayload } from '../notion/notionAuth.ts';
import type { AuthenticatedFirebaseUser } from '../notion/notionTypes.ts';

export type GoogleConnectionState =
  | 'Connected'
  | 'Connecting'
  | 'Refreshing Token'
  | 'Temporarily Unavailable'
  | 'Reauthorization Required'
  | 'Disconnected'
  | 'Error';

export interface GoogleStoredSecret {
  ownerId: string;
  encryptedAccessToken: EncryptedTokenPayload;
  encryptedRefreshToken?: EncryptedTokenPayload;
  expiresAtIso: string;
  scopes: string[];
  tokenType: string;
  email?: string;
  connectedAtIso: string;
  updatedAtIso: string;
}

export interface GoogleIntegrationConfig {
  ownerId: string;
  connected: boolean;
  email?: string;
  selectedCalendarId: string;
  selectedTaskListId: string;
  timeZone: string;
  scopes: string[];
  hasRefreshToken: boolean;
  connectedAtIso?: string;
  lastSyncedAtIso?: string;
  lastRefreshAtIso?: string;
  lastError?: string;
  lastErrorCode?: 'reauthorization_required' | 'temporarily_unavailable' | 'error';
  updatedAtIso: string;
}

export interface GoogleStatusSummary {
  connected: boolean;
  connectionStatus: GoogleConnectionState;
  hasRefreshToken: boolean;
  offlineRefreshConfigured: boolean;
  clientId: string;
  scopes: string[];
  requiredPermissions: string[];
  email?: string;
  selectedCalendarId: string;
  selectedTaskListId: string;
  timeZone: string;
  connectedAtIso?: string;
  lastSyncedAtIso?: string;
  lastRefreshAtIso?: string;
  lastError?: string;
  tokenMode: 'offline_refresh' | 'session_only' | 'none';
}

export interface GoogleOAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  id_token?: string;
}

export interface GoogleOAuthAdapter {
  exchangeCode(params: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }): Promise<GoogleOAuthTokenResponse>;
  refreshToken(params: {
    refreshToken: string;
    clientId: string;
    clientSecret: string;
  }): Promise<GoogleOAuthTokenResponse>;
  inspectAccessToken(accessToken: string): Promise<{
    email?: string;
    scopes: string[];
    expiresInSeconds?: number;
  }>;
  revokeToken(token: string): Promise<void>;
  googleApiFetch(url: string, accessToken: string, init?: RequestInit): Promise<Response>;
}

export type GoogleErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'bad_request'
  | 'reauthorization_required'
  | 'temporarily_unavailable'
  | 'config_error'
  | 'google_api_error';

export class GoogleIntegrationError extends Error {
  readonly code: GoogleErrorCode;
  readonly statusCode: number;
  readonly retryable: boolean;

  constructor(params: {
    message: string;
    code: GoogleErrorCode;
    statusCode?: number;
    retryable?: boolean;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = 'GoogleIntegrationError';
    this.code = params.code;
    this.statusCode =
      params.statusCode ??
      (params.code === 'unauthorized' || params.code === 'reauthorization_required'
        ? 401
        : params.code === 'forbidden'
        ? 403
        : params.code === 'bad_request'
        ? 400
        : params.code === 'temporarily_unavailable'
        ? 503
        : 500);
    this.retryable = params.retryable ?? params.code === 'temporarily_unavailable';
  }
}

export type { AuthenticatedFirebaseUser };
