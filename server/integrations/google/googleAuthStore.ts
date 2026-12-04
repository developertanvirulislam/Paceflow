import fs from 'fs';
import os from 'os';
import path from 'path';
import { type Firestore, getFirestore } from 'firebase-admin/firestore';
import {
  getFirebaseAdminApp,
  getFirebaseAppletConfig,
  hasFirebaseServiceAccount,
} from '../notion/notionAuth.ts';
import { sanitizeFirestoreId, sanitizeNotionText } from '../notion/notionValidation.ts';
import {
  type AuthenticatedFirebaseUser,
  type GoogleIntegrationConfig,
  GoogleIntegrationError,
  type GoogleStoredSecret,
} from './googleTypes.ts';

export interface GoogleAuthStore {
  getConfig(authUser: AuthenticatedFirebaseUser): Promise<GoogleIntegrationConfig | null>;
  saveConfig(
    authUser: AuthenticatedFirebaseUser,
    config: Omit<GoogleIntegrationConfig, 'ownerId' | 'updatedAtIso'>
  ): Promise<GoogleIntegrationConfig>;
  patchConfig(
    authUser: AuthenticatedFirebaseUser,
    patch: Partial<Omit<GoogleIntegrationConfig, 'ownerId'>>
  ): Promise<void>;

  getSecret(authUser: AuthenticatedFirebaseUser): Promise<GoogleStoredSecret | null>;
  saveSecret(
    authUser: AuthenticatedFirebaseUser,
    secret: Omit<GoogleStoredSecret, 'ownerId' | 'updatedAtIso'>
  ): Promise<GoogleStoredSecret>;
  deleteSecret(authUser: AuthenticatedFirebaseUser): Promise<void>;
}

type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { timestampValue: string }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

function encodeFirestoreValue(val: unknown): FirestoreValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => encodeFirestoreValue(item)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = encodeFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function encodeFirestoreFields(obj: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = encodeFirestoreValue(v);
  }
  return fields;
}

function decodeFirestoreValue(val: FirestoreValue | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('stringValue' in val) return val.stringValue;
  if ('arrayValue' in val) return (val.arrayValue.values ?? []).map(decodeFirestoreValue);
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

function decodeFirestoreDoc(doc: {
  name: string;
  fields?: Record<string, FirestoreValue>;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc.fields ?? {})) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

export class InMemoryGoogleAuthStore implements GoogleAuthStore {
  private readonly configs = new Map<string, GoogleIntegrationConfig>();
  private readonly secrets = new Map<string, GoogleStoredSecret>();

  async getConfig(authUser: AuthenticatedFirebaseUser): Promise<GoogleIntegrationConfig | null> {
    return this.configs.get(authUser.uid) ?? null;
  }

  async saveConfig(
    authUser: AuthenticatedFirebaseUser,
    config: Omit<GoogleIntegrationConfig, 'ownerId' | 'updatedAtIso'>
  ): Promise<GoogleIntegrationConfig> {
    const record: GoogleIntegrationConfig = {
      ...config,
      ownerId: authUser.uid,
      updatedAtIso: new Date().toISOString(),
    };
    this.configs.set(authUser.uid, record);
    return record;
  }

  async patchConfig(
    authUser: AuthenticatedFirebaseUser,
    patch: Partial<Omit<GoogleIntegrationConfig, 'ownerId'>>
  ): Promise<void> {
    const existing = this.configs.get(authUser.uid);
    if (!existing) return;
    this.configs.set(authUser.uid, {
      ...existing,
      ...patch,
      ownerId: authUser.uid,
      updatedAtIso: new Date().toISOString(),
    });
  }

  async getSecret(authUser: AuthenticatedFirebaseUser): Promise<GoogleStoredSecret | null> {
    return this.secrets.get(authUser.uid) ?? null;
  }

  async saveSecret(
    authUser: AuthenticatedFirebaseUser,
    secret: Omit<GoogleStoredSecret, 'ownerId' | 'updatedAtIso'>
  ): Promise<GoogleStoredSecret> {
    const record: GoogleStoredSecret = {
      ...secret,
      ownerId: authUser.uid,
      updatedAtIso: new Date().toISOString(),
    };
    this.secrets.set(authUser.uid, record);
    return record;
  }

  async deleteSecret(authUser: AuthenticatedFirebaseUser): Promise<void> {
    this.secrets.delete(authUser.uid);
  }
}

/**
 * Dual-backed durable store:
 * - Persists encrypted credentials & integration metadata in Cloud Firestore (Admin SDK or user REST token)
 * - Mirrors encrypted payloads atomically to local temp storage (0o600) so server restarts preserve state
 *   even when FIREBASE_SERVICE_ACCOUNT_JSON is unset.
 */
export class FirestoreGoogleAuthStore implements GoogleAuthStore {
  private readonly baseDocPath: string;
  private readonly baseRestUrl: string;
  private readonly useAdminSdk: boolean;
  private readonly diskDir: string;
  private adminDb: Firestore | null = null;

  constructor(diskDir = path.join(os.tmpdir(), 'paceflow-google-store')) {
    const cfg = getFirebaseAppletConfig();
    this.baseDocPath = `projects/${cfg.projectId}/databases/${cfg.firestoreDatabaseId}/documents`;
    this.baseRestUrl = `https://firestore.googleapis.com/v1/${this.baseDocPath}`;
    this.useAdminSdk = hasFirebaseServiceAccount();
    this.diskDir = diskDir;
    if (this.useAdminSdk) {
      this.adminDb = getFirestore(getFirebaseAdminApp(), cfg.firestoreDatabaseId);
    }
  }

  private getDiskPath(uid: string, kind: 'config' | 'secret'): string {
    return path.join(this.diskDir, `${sanitizeFirestoreId(uid)}_${kind}.json`);
  }

  private readDisk<T>(uid: string, kind: 'config' | 'secret'): T | null {
    try {
      const fp = this.getDiskPath(uid, kind);
      if (!fs.existsSync(fp)) return null;
      return JSON.parse(fs.readFileSync(fp, 'utf8')) as T;
    } catch {
      return null;
    }
  }

  private writeDisk(uid: string, kind: 'config' | 'secret', data: unknown): void {
    try {
      fs.mkdirSync(this.diskDir, { recursive: true, mode: 0o700 });
      const fp = this.getDiskPath(uid, kind);
      const tmp = `${fp}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, fp);
    } catch {
      // Best-effort local durability mirror
    }
  }

  private deleteDisk(uid: string, kind: 'config' | 'secret'): void {
    try {
      const fp = this.getDiskPath(uid, kind);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // Ignore cleanup error
    }
  }

  private async restGetDoc(
    authUser: AuthenticatedFirebaseUser,
    relativePath: string
  ): Promise<Record<string, unknown> | null> {
    if (!authUser.idToken) return null;
    const res = await fetch(`${this.baseRestUrl}/${relativePath}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${authUser.idToken}` },
    });
    if (res.status === 404 || res.status === 403 || res.status === 401) return null;
    if (!res.ok) {
      const txt = await res.text();
      throw new GoogleIntegrationError({
        message: `Firestore read failed (${res.status}): ${sanitizeNotionText(txt).slice(0, 160)}`,
        code: 'temporarily_unavailable',
        statusCode: 503,
      });
    }
    const json = (await res.json()) as { name: string; fields?: Record<string, FirestoreValue> };
    return decodeFirestoreDoc(json);
  }

  private async restUpsertDoc(
    authUser: AuthenticatedFirebaseUser,
    relativePath: string,
    fieldsObj: Record<string, unknown>
  ): Promise<void> {
    if (!authUser.idToken) return;
    const res = await fetch(`${this.baseRestUrl}:commit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authUser.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: `${this.baseDocPath}/${relativePath}`,
              fields: encodeFirestoreFields(fieldsObj),
            },
          },
        ],
      }),
    });
    if (!res.ok) {
      const txt = await res.text();
      console.warn(
        '[Google Auth Store] Firestore REST write warning:',
        res.status,
        sanitizeNotionText(txt).slice(0, 160)
      );
    }
  }

  private async restDeleteDoc(
    authUser: AuthenticatedFirebaseUser,
    relativePath: string
  ): Promise<void> {
    if (!authUser.idToken) return;
    await fetch(`${this.baseRestUrl}/${relativePath}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authUser.idToken}` },
    }).catch(() => undefined);
  }

  async getConfig(authUser: AuthenticatedFirebaseUser): Promise<GoogleIntegrationConfig | null> {
    const rel = `users/${authUser.uid}/integrations/google`;
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb.doc(rel).get();
      if (snap.exists) {
        const cfg = snap.data() as GoogleIntegrationConfig;
        this.writeDisk(authUser.uid, 'config', cfg);
        return cfg;
      }
    } else {
      try {
        const remote = await this.restGetDoc(authUser, rel);
        if (remote) {
          const cfg = remote as unknown as GoogleIntegrationConfig;
          this.writeDisk(authUser.uid, 'config', cfg);
          return cfg;
        }
      } catch {
        // Fallback to disk mirror below
      }
    }
    return this.readDisk<GoogleIntegrationConfig>(authUser.uid, 'config');
  }

  async saveConfig(
    authUser: AuthenticatedFirebaseUser,
    config: Omit<GoogleIntegrationConfig, 'ownerId' | 'updatedAtIso'>
  ): Promise<GoogleIntegrationConfig> {
    const record: GoogleIntegrationConfig = {
      ...config,
      ownerId: authUser.uid,
      updatedAtIso: new Date().toISOString(),
    };
    this.writeDisk(authUser.uid, 'config', record);
    const rel = `users/${authUser.uid}/integrations/google`;
    if (this.useAdminSdk && this.adminDb) {
      await this.adminDb.doc(rel).set(record, { merge: false });
    } else {
      await this.restUpsertDoc(authUser, rel, record as unknown as Record<string, unknown>);
    }
    return record;
  }

  async patchConfig(
    authUser: AuthenticatedFirebaseUser,
    patch: Partial<Omit<GoogleIntegrationConfig, 'ownerId'>>
  ): Promise<void> {
    const current = (await this.getConfig(authUser)) ?? {
      ownerId: authUser.uid,
      connected: false,
      selectedCalendarId: 'primary',
      selectedTaskListId: '',
      timeZone: 'Asia/Dhaka',
      scopes: [],
      hasRefreshToken: false,
      updatedAtIso: new Date().toISOString(),
    };
    const next: GoogleIntegrationConfig = {
      ...current,
      ...patch,
      ownerId: authUser.uid,
      updatedAtIso: new Date().toISOString(),
    };
    this.writeDisk(authUser.uid, 'config', next);
    const rel = `users/${authUser.uid}/integrations/google`;
    if (this.useAdminSdk && this.adminDb) {
      await this.adminDb.doc(rel).set(next, { merge: true });
    } else {
      await this.restUpsertDoc(authUser, rel, next as unknown as Record<string, unknown>);
    }
  }

  async getSecret(authUser: AuthenticatedFirebaseUser): Promise<GoogleStoredSecret | null> {
    const rel = `users/${authUser.uid}/googleSecrets/default`;
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb.doc(rel).get();
      if (snap.exists) {
        const sec = snap.data() as GoogleStoredSecret;
        this.writeDisk(authUser.uid, 'secret', sec);
        return sec;
      }
    } else {
      try {
        const remote = await this.restGetDoc(authUser, rel);
        if (remote && remote.encryptedAccessToken) {
          const sec = remote as unknown as GoogleStoredSecret;
          this.writeDisk(authUser.uid, 'secret', sec);
          return sec;
        }
      } catch {
        // Fallback to disk mirror below
      }
    }
    return this.readDisk<GoogleStoredSecret>(authUser.uid, 'secret');
  }

  async saveSecret(
    authUser: AuthenticatedFirebaseUser,
    secret: Omit<GoogleStoredSecret, 'ownerId' | 'updatedAtIso'>
  ): Promise<GoogleStoredSecret> {
    const record: GoogleStoredSecret = {
      ...secret,
      ownerId: authUser.uid,
      updatedAtIso: new Date().toISOString(),
    };
    this.writeDisk(authUser.uid, 'secret', record);
    const rel = `users/${authUser.uid}/googleSecrets/default`;
    if (this.useAdminSdk && this.adminDb) {
      await this.adminDb.doc(rel).set(record, { merge: false });
    } else {
      await this.restUpsertDoc(authUser, rel, record as unknown as Record<string, unknown>);
    }
    return record;
  }

  async deleteSecret(authUser: AuthenticatedFirebaseUser): Promise<void> {
    this.deleteDisk(authUser.uid, 'secret');
    const rel = `users/${authUser.uid}/googleSecrets/default`;
    if (this.useAdminSdk && this.adminDb) {
      await this.adminDb.doc(rel).delete().catch(() => undefined);
    } else {
      await this.restDeleteDoc(authUser, rel);
    }
  }
}
