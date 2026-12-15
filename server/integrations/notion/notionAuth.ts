import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { NextFunction, Request, Response } from 'express';
import { type App, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { type AuthenticatedFirebaseUser, NotionIntegrationError } from './notionTypes.ts';
import { sanitizeNotionText } from './notionValidation.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');

export interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId: string;
}

let cachedFirebaseConfig: FirebaseAppletConfig | null = null;

export function getFirebaseAppletConfig(): FirebaseAppletConfig {
  if (cachedFirebaseConfig) return cachedFirebaseConfig;
  const configPath = path.join(ROOT_DIR, 'firebase-applet-config.json');
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw) as { projectId?: string; firestoreDatabaseId?: string };
  if (!parsed.projectId || !parsed.firestoreDatabaseId) {
    throw new NotionIntegrationError({
      message: 'Missing projectId or firestoreDatabaseId in firebase-applet-config.json.',
      code: 'config_error',
      statusCode: 500,
    });
  }
  cachedFirebaseConfig = {
    projectId: parsed.projectId,
    firestoreDatabaseId: parsed.firestoreDatabaseId,
  };
  return cachedFirebaseConfig;
}

let cachedAdminApp: App | null = null;
let serviceAccountConfigured = false;

export function hasFirebaseServiceAccount(): boolean {
  getFirebaseAdminApp();
  return serviceAccountConfigured;
}

export function shouldUseFirebaseAdminFirestore(
  env: Record<string, string | undefined>,
  hasServiceAccount: boolean
): boolean {
  if (hasServiceAccount) return true;
  return env.PACEFLOW_FIRESTORE_ADMIN_ADC?.trim().toLowerCase() === 'true';
}

export function isFirebaseAdminFirestoreEnabled(): boolean {
  return shouldUseFirebaseAdminFirestore(process.env, hasFirebaseServiceAccount());
}

export function getFirebaseAdminApp(): App {
  if (cachedAdminApp) return cachedAdminApp;
  const existing = getApps();
  if (existing.length > 0) {
    cachedAdminApp = existing[0];
    serviceAccountConfigured = Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim());
    return cachedAdminApp;
  }

  const fbConfig = getFirebaseAppletConfig();
  const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawSa) {
    try {
      const saObj = JSON.parse(rawSa) as Record<string, unknown>;
      cachedAdminApp = initializeApp({
        credential: cert(saObj),
        projectId: fbConfig.projectId,
      });
      serviceAccountConfigured = true;
      return cachedAdminApp;
    } catch (err) {
      throw new NotionIntegrationError({
        message: 'Invalid FIREBASE_SERVICE_ACCOUNT_JSON configuration.',
        code: 'config_error',
        statusCode: 500,
        cause: err,
      });
    }
  }

  serviceAccountConfigured = false;
  cachedAdminApp = initializeApp({
    projectId: fbConfig.projectId,
  });
  return cachedAdminApp;
}

export async function verifyFirebaseIdToken(
  idToken: string,
  options?: { requireEmailVerified?: boolean }
): Promise<AuthenticatedFirebaseUser> {
  const token = idToken.trim();
  if (!token) {
    throw new NotionIntegrationError({
      message: 'Authentication required. Missing Firebase ID token.',
      code: 'unauthorized',
      statusCode: 401,
    });
  }

  try {
    const decoded = await getAuth(getFirebaseAdminApp()).verifyIdToken(token);
    if (!decoded.uid) {
      throw new NotionIntegrationError({
        message: 'Invalid Firebase ID token payload.',
        code: 'unauthorized',
        statusCode: 401,
      });
    }
    const requireEmailVerified = options?.requireEmailVerified !== false;
    if (requireEmailVerified && decoded.email_verified !== true) {
      throw new NotionIntegrationError({
        message: 'Verified email is required to configure Notion integrations.',
        code: 'forbidden',
        statusCode: 403,
      });
    }
    return {
      uid: decoded.uid,
      email: decoded.email,
      emailVerified: decoded.email_verified === true,
      idToken: token,
    };
  } catch (err) {
    if (err instanceof NotionIntegrationError) {
      throw err;
    }
    throw new NotionIntegrationError({
      message: 'Invalid or expired Firebase authentication token.',
      code: 'unauthorized',
      statusCode: 401,
      cause: err,
    });
  }
}

export async function verifyFirebaseUserToken(
  idToken: string
): Promise<AuthenticatedFirebaseUser> {
  return verifyFirebaseIdToken(idToken, { requireEmailVerified: false });
}

export interface AuthenticatedRequest extends Request {
  authUser?: AuthenticatedFirebaseUser;
}

export type TokenVerifier = (idToken: string) => Promise<AuthenticatedFirebaseUser>;

export function createFirebaseAuthMiddleware(verifier: TokenVerifier = verifyFirebaseIdToken) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.header('authorization') || req.header('Authorization') || '';
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (!match || !match[1]) {
        res.status(401).json({
          error: 'Authorization header with Bearer Firebase ID token is required.',
          code: 'unauthorized',
        });
        return;
      }

      const verifiedUser = await verifier(match[1]);
      req.authUser = verifiedUser;
      next();
    } catch (err) {
      if (err instanceof NotionIntegrationError) {
        res.status(err.statusCode).json({
          error: sanitizeNotionText(err.message),
          code: err.code,
        });
        return;
      }
      res.status(401).json({
        error: 'Authentication verification failed.',
        code: 'unauthorized',
      });
    }
  };
}

import os from 'os';

const DEV_KEY_DIR = path.join(os.tmpdir(), 'paceflow-secrets');
const DEV_KEY_FILE = path.join(DEV_KEY_DIR, 'dev-encryption.key');
let cachedDevEncryptionKey: Buffer | null = null;
let warnedMissingEncryptionKey = false;

export function getNotionEncryptionKeyFromEnv(): string {
  const candidates = [
    process.env.NOTION_TOKEN_ENCRYPTION_KEY,
    process.env.NOTION_ENCRYPTION_KEY,
    process.env.PACEFLOW_TOKEN_ENCRYPTION_KEY,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function loadOrCreatePersistentDevKey(): Buffer {
  if (cachedDevEncryptionKey) return cachedDevEncryptionKey;
  try {
    if (fs.existsSync(DEV_KEY_FILE)) {
      const hex = fs.readFileSync(DEV_KEY_FILE, 'utf8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(hex)) {
        cachedDevEncryptionKey = Buffer.from(hex, 'hex');
        return cachedDevEncryptionKey;
      }
    }
    fs.mkdirSync(DEV_KEY_DIR, { recursive: true, mode: 0o700 });
    const fresh = crypto.randomBytes(32);
    fs.writeFileSync(DEV_KEY_FILE, fresh.toString('hex'), { mode: 0o600 });
    cachedDevEncryptionKey = fresh;
    return fresh;
  } catch {
    cachedDevEncryptionKey = crypto.randomBytes(32);
    return cachedDevEncryptionKey;
  }
}

export function resolveEncryptionKey(explicitKeyMaterial?: string): Buffer {
  const raw =
    typeof explicitKeyMaterial === 'string'
      ? explicitKeyMaterial.trim()
      : getNotionEncryptionKeyFromEnv();

  if (!raw) {
    if (process.env.NODE_ENV === 'production') {
      throw new NotionIntegrationError({
        message:
          'NOTION_TOKEN_ENCRYPTION_KEY (or NOTION_ENCRYPTION_KEY) server secret is required in production.',
        code: 'NOTION_CONFIGURATION_MISSING',
        statusCode: 500,
        missingFields: ['NOTION_ENCRYPTION_KEY'],
      });
    }
    const devKey = loadOrCreatePersistentDevKey();
    if (!warnedMissingEncryptionKey) {
      warnedMissingEncryptionKey = true;
      console.warn(
        '[Integration Auth] NOTION_TOKEN_ENCRYPTION_KEY / PACEFLOW_TOKEN_ENCRYPTION_KEY is not set; using persistent local dev encryption key.'
      );
    }
    return devKey;
  }

  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }

  try {
    const b64 = Buffer.from(raw, 'base64');
    if (b64.length === 32 && b64.toString('base64').replace(/=+$/, '') === raw.replace(/=+$/, '')) {
      return b64;
    }
  } catch {
    // Fallback to SHA-256 derivation below
  }

  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export interface EncryptedTokenPayload {
  encryptedToken: string;
  iv: string;
  authTag: string;
  keyVersion: string;
}

export function encryptServerSecret(
  plaintextSecret: string,
  explicitKeyMaterial?: string
): EncryptedTokenPayload {
  const trimmed = typeof plaintextSecret === 'string' ? plaintextSecret.trim() : '';
  if (!trimmed) {
    throw new NotionIntegrationError({
      message: 'Cannot encrypt an empty or undefined secret.',
      code: 'NOTION_VALIDATION_ERROR',
      statusCode: 400,
    });
  }

  const key = resolveEncryptionKey(explicitKeyMaterial);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    encryptedToken: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    keyVersion: process.env.NOTION_ENCRYPTION_KEY_VERSION?.trim() || 'v1',
  };
}

export function decryptServerSecret(
  payload: Pick<EncryptedTokenPayload, 'encryptedToken' | 'iv' | 'authTag'>,
  explicitKeyMaterial?: string
): string {
  const key = resolveEncryptionKey(explicitKeyMaterial);
  const iv = Buffer.from(payload.iv, 'base64');
  const authTag = Buffer.from(payload.authTag, 'base64');
  const ciphertext = Buffer.from(payload.encryptedToken, 'base64');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function encryptNotionToken(
  plaintextToken: string,
  explicitKeyMaterial?: string
): EncryptedTokenPayload {
  const trimmed = typeof plaintextToken === 'string' ? plaintextToken.trim() : '';
  if (!trimmed) {
    throw new NotionIntegrationError({
      message: 'Cannot encrypt an empty or undefined Notion token.',
      code: 'NOTION_VALIDATION_ERROR',
      statusCode: 400,
      missingFields: ['notionToken'],
    });
  }
  return encryptServerSecret(trimmed, explicitKeyMaterial);
}

export function decryptNotionToken(
  payload: Pick<EncryptedTokenPayload, 'encryptedToken' | 'iv' | 'authTag'>,
  explicitKeyMaterial?: string
): string {
  try {
    return decryptServerSecret(payload, explicitKeyMaterial);
  } catch (err) {
    throw new NotionIntegrationError({
      message: 'Failed to decrypt Notion integration credentials. Reconnect your Notion token.',
      code: 'encryption_error',
      statusCode: 500,
      cause: err,
    });
  }
}
