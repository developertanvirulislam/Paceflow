import { FieldValue, type Firestore, getFirestore } from 'firebase-admin/firestore';
import {
  getFirebaseAdminApp,
  getFirebaseAppletConfig,
  hasFirebaseServiceAccount,
} from './notionAuth.ts';
import {
  type AuthenticatedFirebaseUser,
  type NotionEncryptedSecret,
  type NotionEntityMapping,
  type NotionEntityType,
  type NotionIntegrationConfig,
  NotionIntegrationError,
  type NotionOutboxEvent,
  type NotionSyncHistoryEntry,
  type PaceFlowDailyTaskRecord,
  type PaceFlowMonthlyTargetRecord,
  type PaceFlowSituationLogRecord,
} from './notionTypes.ts';
import { sanitizeFirestoreId, sanitizeNotionText } from './notionValidation.ts';

export interface NotionStore {
  getConfig(authUser: AuthenticatedFirebaseUser): Promise<NotionIntegrationConfig | null>;
  saveConfig(
    authUser: AuthenticatedFirebaseUser,
    config: Omit<NotionIntegrationConfig, 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<NotionIntegrationConfig>;
  patchConfig(
    authUser: AuthenticatedFirebaseUser,
    patch: Partial<Omit<NotionIntegrationConfig, 'ownerId' | 'createdAt' | 'updatedAt'>>
  ): Promise<void>;

  getSecret(authUser: AuthenticatedFirebaseUser): Promise<NotionEncryptedSecret | null>;
  saveSecret(
    authUser: AuthenticatedFirebaseUser,
    secret: Omit<NotionEncryptedSecret, 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<void>;
  deleteSecret(authUser: AuthenticatedFirebaseUser): Promise<void>;

  listOutboxEvents(authUser: AuthenticatedFirebaseUser): Promise<NotionOutboxEvent[]>;
  upsertOutboxEvent(
    authUser: AuthenticatedFirebaseUser,
    event: Omit<NotionOutboxEvent, 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<NotionOutboxEvent>;
  updateOutboxEvent(
    authUser: AuthenticatedFirebaseUser,
    eventId: string,
    patch: Partial<
      Pick<
        NotionOutboxEvent,
        'status' | 'attempts' | 'nextRetryAt' | 'lastError' | 'notionPageId' | 'syncedAt'
      >
    >
  ): Promise<void>;

  listMappings(authUser: AuthenticatedFirebaseUser): Promise<NotionEntityMapping[]>;
  getMapping(
    authUser: AuthenticatedFirebaseUser,
    entityType: NotionEntityType,
    paceflowId: string
  ): Promise<NotionEntityMapping | null>;
  saveMapping(
    authUser: AuthenticatedFirebaseUser,
    mapping: Omit<NotionEntityMapping, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<NotionEntityMapping>;

  listSyncHistory(authUser: AuthenticatedFirebaseUser): Promise<NotionSyncHistoryEntry[]>;
  appendSyncHistory(
    authUser: AuthenticatedFirebaseUser,
    entry: Omit<NotionSyncHistoryEntry, 'id' | 'ownerId' | 'createdAt'>
  ): Promise<NotionSyncHistoryEntry>;

  listTargets(authUser: AuthenticatedFirebaseUser): Promise<PaceFlowMonthlyTargetRecord[]>;
  getTarget(
    authUser: AuthenticatedFirebaseUser,
    targetId: string
  ): Promise<PaceFlowMonthlyTargetRecord | null>;
  listTasks(authUser: AuthenticatedFirebaseUser): Promise<PaceFlowDailyTaskRecord[]>;
  getTask(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<PaceFlowDailyTaskRecord | null>;
  listSituationLogs(authUser: AuthenticatedFirebaseUser): Promise<PaceFlowSituationLogRecord[]>;
  getSituationLog(
    authUser: AuthenticatedFirebaseUser,
    logId: string
  ): Promise<PaceFlowSituationLogRecord | null>;
}

export function makeMappingDocId(entityType: NotionEntityType, paceflowId: string): string {
  return sanitizeFirestoreId(`${entityType}__${paceflowId}`);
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
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (typeof val === 'boolean') {
    return { booleanValue: val };
  }
  if (typeof val === 'number') {
    if (Number.isInteger(val)) {
      return { integerValue: String(val) };
    }
    return { doubleValue: val };
  }
  if (typeof val === 'string') {
    return { stringValue: val };
  }
  if (val instanceof Date) {
    return { timestampValue: val.toISOString() };
  }
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.map((item) => encodeFirestoreValue(item)),
      },
    };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = encodeFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function encodeFirestoreFields(obj: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      fields[k] = encodeFirestoreValue(v);
    }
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
  if ('arrayValue' in val) {
    return (val.arrayValue.values ?? []).map((item) => decodeFirestoreValue(item));
  }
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
}): Record<string, unknown> & { id: string } {
  const parts = doc.name.split('/');
  const id = parts[parts.length - 1] || '';
  const out: Record<string, unknown> & { id: string } = { id };
  for (const [k, v] of Object.entries(doc.fields ?? {})) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

function serializeTimestamp(val: unknown): string | undefined {
  if (!val) return undefined;
  if (typeof val === 'string') return val;
  if (typeof (val as { toDate?: () => Date }).toDate === 'function') {
    return (val as { toDate: () => Date }).toDate().toISOString();
  }
  if (val instanceof Date) return val.toISOString();
  return undefined;
}

export class FirestoreNotionStore implements NotionStore {
  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly baseDocPath: string;
  private readonly baseRestUrl: string;
  private readonly useAdminSdk: boolean;
  private adminDb: Firestore | null = null;

  constructor() {
    const cfg = getFirebaseAppletConfig();
    this.projectId = cfg.projectId;
    this.databaseId = cfg.firestoreDatabaseId;
    this.baseDocPath = `projects/${this.projectId}/databases/${this.databaseId}/documents`;
    this.baseRestUrl = `https://firestore.googleapis.com/v1/${this.baseDocPath}`;
    this.useAdminSdk = hasFirebaseServiceAccount();
    if (this.useAdminSdk) {
      this.adminDb = getFirestore(getFirebaseAdminApp(), this.databaseId);
    }
  }

  private async restGetDoc(
    authUser: AuthenticatedFirebaseUser,
    relativePath: string
  ): Promise<(Record<string, unknown> & { id: string }) | null> {
    const res = await fetch(`${this.baseRestUrl}/${relativePath}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${authUser.idToken}`,
      },
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const text = await res.text();
      throw new NotionIntegrationError({
        message: `Firestore read failed (${res.status}): ${sanitizeNotionText(text).slice(0, 200)}`,
        code: res.status === 403 ? 'forbidden' : 'notion_unavailable',
        statusCode: res.status === 403 ? 403 : 502,
      });
    }
    const json = (await res.json()) as { name: string; fields?: Record<string, FirestoreValue> };
    return decodeFirestoreDoc(json);
  }

  private async restQuerySubcollection(
    authUser: AuthenticatedFirebaseUser,
    collectionId: string,
    limit = 200
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const res = await fetch(`${this.baseRestUrl}/users/${authUser.uid}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authUser.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'ownerId' },
              op: 'EQUAL',
              value: { stringValue: authUser.uid },
            },
          },
          limit,
        },
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new NotionIntegrationError({
        message: `Firestore query failed (${res.status}): ${sanitizeNotionText(text).slice(0, 200)}`,
        code: res.status === 403 ? 'forbidden' : 'notion_unavailable',
        statusCode: res.status === 403 ? 403 : 502,
      });
    }

    const rows = (await res.json()) as Array<{
      document?: { name: string; fields?: Record<string, FirestoreValue> };
    }>;
    const docs: Array<Record<string, unknown> & { id: string }> = [];
    for (const row of rows) {
      if (row.document) {
        docs.push(decodeFirestoreDoc(row.document));
      }
    }
    return docs;
  }

  private async restCommitDoc(
    authUser: AuthenticatedFirebaseUser,
    relativePath: string,
    fieldsObj: Record<string, unknown>,
    options: {
      mode: 'create' | 'update';
      setCreatedAt?: boolean;
      setUpdatedAt?: boolean;
    }
  ): Promise<void> {
    const write: Record<string, unknown> = {
      update: {
        name: `${this.baseDocPath}/${relativePath}`,
        fields: encodeFirestoreFields(fieldsObj),
      },
    };

    if (options.mode === 'create') {
      write.currentDocument = { exists: false };
    } else {
      write.currentDocument = { exists: true };
      write.updateMask = {
        fieldPaths: Object.keys(fieldsObj).filter((k) => fieldsObj[k] !== undefined),
      };
    }

    const transforms: Array<{ fieldPath: string; setToServerValue: 'REQUEST_TIME' }> = [];
    if (options.setCreatedAt) {
      transforms.push({ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' });
    }
    if (options.setUpdatedAt) {
      transforms.push({ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' });
    }
    if (transforms.length > 0) {
      write.updateTransforms = transforms;
    }

    const res = await fetch(`${this.baseRestUrl}:commit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authUser.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ writes: [write] }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new NotionIntegrationError({
        message: `Firestore write failed (${res.status}): ${sanitizeNotionText(text).slice(0, 220)}`,
        code: res.status === 403 ? 'forbidden' : 'notion_unavailable',
        statusCode: res.status === 403 ? 403 : 502,
      });
    }
  }

  private async restDeleteDoc(
    authUser: AuthenticatedFirebaseUser,
    relativePath: string
  ): Promise<void> {
    const res = await fetch(`${this.baseRestUrl}/${relativePath}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${authUser.idToken}`,
      },
    });
    if (res.status === 404) return;
    if (!res.ok) {
      const text = await res.text();
      throw new NotionIntegrationError({
        message: `Firestore delete failed (${res.status}): ${sanitizeNotionText(text).slice(0, 200)}`,
        code: res.status === 403 ? 'forbidden' : 'notion_unavailable',
        statusCode: res.status === 403 ? 403 : 502,
      });
    }
  }

  private mapConfig(raw: Record<string, unknown>, uid: string): NotionIntegrationConfig {
    return {
      ownerId: String(raw.ownerId || uid),
      connected: Boolean(raw.connected),
      workspaceName: String(raw.workspaceName || ''),
      workspaceIcon: raw.workspaceIcon ? String(raw.workspaceIcon) : undefined,
      botId: String(raw.botId || ''),
      parentPageId: String(raw.parentPageId || ''),
      parentPageTitle: String(raw.parentPageTitle || ''),
      parentPageUrl: raw.parentPageUrl ? String(raw.parentPageUrl) : undefined,
      databases: (raw.databases as NotionIntegrationConfig['databases']) || {},
      businessPages: (raw.businessPages as NotionIntegrationConfig['businessPages']) || {},
      syncGoals: raw.syncGoals !== false,
      syncTasks: raw.syncTasks !== false,
      syncPlanningHistory: raw.syncPlanningHistory !== false,
      lastSuccessfulSyncAt: raw.lastSuccessfulSyncAt
        ? String(raw.lastSuccessfulSyncAt)
        : undefined,
      lastSyncStatus:
        (raw.lastSyncStatus as NotionIntegrationConfig['lastSyncStatus']) || 'idle',
      lastSyncError: raw.lastSyncError ? String(raw.lastSyncError) : undefined,
      createdAt: serializeTimestamp(raw.createdAt),
      updatedAt: serializeTimestamp(raw.updatedAt),
    };
  }

  async getConfig(authUser: AuthenticatedFirebaseUser): Promise<NotionIntegrationConfig | null> {
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb.doc(`users/${authUser.uid}/integrations/notion`).get();
      if (!snap.exists) return null;
      return this.mapConfig(snap.data() || {}, authUser.uid);
    }
    const doc = await this.restGetDoc(authUser, `users/${authUser.uid}/integrations/notion`);
    return doc ? this.mapConfig(doc, authUser.uid) : null;
  }

  async saveConfig(
    authUser: AuthenticatedFirebaseUser,
    config: Omit<NotionIntegrationConfig, 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<NotionIntegrationConfig> {
    const existing = await this.getConfig(authUser);
    const cleanPayload: Record<string, unknown> = {
      connected: config.connected,
      workspaceName: config.workspaceName.slice(0, 120),
      ...(config.workspaceIcon ? { workspaceIcon: config.workspaceIcon.slice(0, 200) } : {}),
      botId: config.botId.slice(0, 128),
      parentPageId: config.parentPageId.slice(0, 128),
      parentPageTitle: config.parentPageTitle.slice(0, 200),
      ...(config.parentPageUrl ? { parentPageUrl: config.parentPageUrl.slice(0, 500) } : {}),
      databases: config.databases || {},
      businessPages: config.businessPages || {},
      syncGoals: config.syncGoals,
      syncTasks: config.syncTasks,
      syncPlanningHistory: config.syncPlanningHistory,
      ...(config.lastSuccessfulSyncAt
        ? { lastSuccessfulSyncAt: config.lastSuccessfulSyncAt.slice(0, 64) }
        : {}),
      lastSyncStatus: config.lastSyncStatus,
      ...(config.lastSyncError ? { lastSyncError: config.lastSyncError.slice(0, 500) } : {}),
    };

    if (this.useAdminSdk && this.adminDb) {
      const ref = this.adminDb.doc(`users/${authUser.uid}/integrations/notion`);
      if (existing) {
        await ref.update({
          ...cleanPayload,
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        await ref.set({
          ownerId: authUser.uid,
          ...cleanPayload,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      return (await this.getConfig(authUser))!;
    }

    if (existing) {
      await this.restCommitDoc(authUser, `users/${authUser.uid}/integrations/notion`, cleanPayload, {
        mode: 'update',
        setUpdatedAt: true,
      });
    } else {
      await this.restCommitDoc(
        authUser,
        `users/${authUser.uid}/integrations/notion`,
        {
          ownerId: authUser.uid,
          ...cleanPayload,
        },
        {
          mode: 'create',
          setCreatedAt: true,
          setUpdatedAt: true,
        }
      );
    }

    return (await this.getConfig(authUser))!;
  }

  async patchConfig(
    authUser: AuthenticatedFirebaseUser,
    patch: Partial<Omit<NotionIntegrationConfig, 'ownerId' | 'createdAt' | 'updatedAt'>>
  ): Promise<void> {
    const cleanPatch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        cleanPatch[k] = typeof v === 'string' && k === 'lastSyncError' ? v.slice(0, 500) : v;
      }
    }
    if (Object.keys(cleanPatch).length === 0) return;

    if (this.useAdminSdk && this.adminDb) {
      await this.adminDb.doc(`users/${authUser.uid}/integrations/notion`).update({
        ...cleanPatch,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    await this.restCommitDoc(authUser, `users/${authUser.uid}/integrations/notion`, cleanPatch, {
      mode: 'update',
      setUpdatedAt: true,
    });
  }

  async getSecret(authUser: AuthenticatedFirebaseUser): Promise<NotionEncryptedSecret | null> {
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb.doc(`users/${authUser.uid}/notionSecrets/default`).get();
      if (!snap.exists) return null;
      const d = snap.data() || {};
      return {
        ownerId: String(d.ownerId || authUser.uid),
        encryptedToken: String(d.encryptedToken || ''),
        iv: String(d.iv || ''),
        authTag: String(d.authTag || ''),
        keyVersion: String(d.keyVersion || 'v1'),
        tokenHint: d.tokenHint ? String(d.tokenHint) : undefined,
        rotatedAt: d.rotatedAt ? String(d.rotatedAt) : undefined,
        createdAt: serializeTimestamp(d.createdAt),
        updatedAt: serializeTimestamp(d.updatedAt),
      };
    }

    const doc = await this.restGetDoc(authUser, `users/${authUser.uid}/notionSecrets/default`);
    if (!doc) return null;
    return {
      ownerId: String(doc.ownerId || authUser.uid),
      encryptedToken: String(doc.encryptedToken || ''),
      iv: String(doc.iv || ''),
      authTag: String(doc.authTag || ''),
      keyVersion: String(doc.keyVersion || 'v1'),
      tokenHint: doc.tokenHint ? String(doc.tokenHint) : undefined,
      rotatedAt: doc.rotatedAt ? String(doc.rotatedAt) : undefined,
      createdAt: serializeTimestamp(doc.createdAt),
      updatedAt: serializeTimestamp(doc.updatedAt),
    };
  }

  async saveSecret(
    authUser: AuthenticatedFirebaseUser,
    secret: Omit<NotionEncryptedSecret, 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<void> {
    const existing = await this.getSecret(authUser);
    const payload: Record<string, unknown> = {
      encryptedToken: secret.encryptedToken,
      iv: secret.iv,
      authTag: secret.authTag,
      keyVersion: secret.keyVersion,
      ...(secret.tokenHint ? { tokenHint: secret.tokenHint.slice(0, 32) } : {}),
      ...(secret.rotatedAt ? { rotatedAt: secret.rotatedAt.slice(0, 64) } : {}),
    };

    if (this.useAdminSdk && this.adminDb) {
      const ref = this.adminDb.doc(`users/${authUser.uid}/notionSecrets/default`);
      if (existing) {
        await ref.update({
          ...payload,
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        await ref.set({
          ownerId: authUser.uid,
          ...payload,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      return;
    }

    if (existing) {
      await this.restCommitDoc(authUser, `users/${authUser.uid}/notionSecrets/default`, payload, {
        mode: 'update',
        setUpdatedAt: true,
      });
    } else {
      await this.restCommitDoc(
        authUser,
        `users/${authUser.uid}/notionSecrets/default`,
        {
          ownerId: authUser.uid,
          ...payload,
        },
        {
          mode: 'create',
          setCreatedAt: true,
          setUpdatedAt: true,
        }
      );
    }
  }

  async deleteSecret(authUser: AuthenticatedFirebaseUser): Promise<void> {
    if (this.useAdminSdk && this.adminDb) {
      await this.adminDb.doc(`users/${authUser.uid}/notionSecrets/default`).delete();
      return;
    }
    await this.restDeleteDoc(authUser, `users/${authUser.uid}/notionSecrets/default`);
  }

  private mapOutboxEvent(d: Record<string, unknown>, id: string, uid: string): NotionOutboxEvent {
    return {
      id,
      ownerId: String(d.ownerId || uid),
      entityType: d.entityType as NotionEntityType,
      entityId: String(d.entityId || ''),
      action: (d.action as 'upsert' | 'archive') || 'upsert',
      payloadVersion: Number(d.payloadVersion) || 1,
      idempotencyKey: String(d.idempotencyKey || ''),
      status: (d.status as NotionOutboxEvent['status']) || 'pending',
      attempts: Number(d.attempts) || 0,
      nextRetryAt: d.nextRetryAt ? String(d.nextRetryAt) : undefined,
      lastError: d.lastError ? String(d.lastError) : undefined,
      notionPageId: d.notionPageId ? String(d.notionPageId) : undefined,
      syncedAt: d.syncedAt ? String(d.syncedAt) : undefined,
      createdAt: serializeTimestamp(d.createdAt),
      updatedAt: serializeTimestamp(d.updatedAt),
    };
  }

  async listOutboxEvents(authUser: AuthenticatedFirebaseUser): Promise<NotionOutboxEvent[]> {
    const raw =
      this.useAdminSdk && this.adminDb
        ? (
            await this.adminDb
              .collection(`users/${authUser.uid}/notionOutbox`)
              .where('ownerId', '==', authUser.uid)
              .limit(1000)
              .get()
          ).docs.map((doc) => this.mapOutboxEvent(doc.data(), doc.id, authUser.uid))
        : (await this.restQuerySubcollection(authUser, 'notionOutbox', 1000)).map((d) =>
            this.mapOutboxEvent(d, d.id, authUser.uid)
          );
    return raw.sort((a, b) => (a.updatedAt || '').localeCompare(b.updatedAt || ''));
  }

  async upsertOutboxEvent(
    authUser: AuthenticatedFirebaseUser,
    event: Omit<NotionOutboxEvent, 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<NotionOutboxEvent> {
    const safeId = sanitizeFirestoreId(event.id);
    const payload: Record<string, unknown> = {
      ownerId: authUser.uid,
      entityType: event.entityType,
      entityId: sanitizeFirestoreId(event.entityId),
      action: event.action,
      payloadVersion: Math.max(1, Math.round(event.payloadVersion)),
      idempotencyKey: event.idempotencyKey.slice(0, 200),
      status: event.status,
      attempts: Math.max(0, Math.round(event.attempts)),
      ...(event.nextRetryAt ? { nextRetryAt: event.nextRetryAt.slice(0, 64) } : {}),
      ...(event.lastError ? { lastError: event.lastError.slice(0, 500) } : {}),
      ...(event.notionPageId ? { notionPageId: event.notionPageId.slice(0, 128) } : {}),
      ...(event.syncedAt ? { syncedAt: event.syncedAt.slice(0, 64) } : {}),
    };

    if (this.useAdminSdk && this.adminDb) {
      const ref = this.adminDb.doc(`users/${authUser.uid}/notionOutbox/${safeId}`);
      const existing = await ref.get();
      if (existing.exists) {
        if (existing.data()?.status === 'synced') {
          return this.mapOutboxEvent(existing.data() || {}, safeId, authUser.uid);
        }
        const { ownerId: _o, entityType: _et, entityId: _eid, action: _a, payloadVersion: _pv, idempotencyKey: _ik, ...patch } =
          payload;
        await ref.update({
          ...patch,
          updatedAt: FieldValue.serverTimestamp(),
        });
        const fresh = await ref.get();
        return this.mapOutboxEvent(fresh.data() || {}, safeId, authUser.uid);
      }
      await ref.set({
        ...payload,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      const fresh = await ref.get();
      return this.mapOutboxEvent(fresh.data() || {}, safeId, authUser.uid);
    }

    const existing = await this.restGetDoc(
      authUser,
      `users/${authUser.uid}/notionOutbox/${safeId}`
    );
    if (existing) {
      if (existing.status === 'synced') {
        return this.mapOutboxEvent(existing, safeId, authUser.uid);
      }
      const { ownerId: _o, entityType: _et, entityId: _eid, action: _a, payloadVersion: _pv, idempotencyKey: _ik, ...patch } =
        payload;
      await this.restCommitDoc(authUser, `users/${authUser.uid}/notionOutbox/${safeId}`, patch, {
        mode: 'update',
        setUpdatedAt: true,
      });
      const fresh = await this.restGetDoc(authUser, `users/${authUser.uid}/notionOutbox/${safeId}`);
      return this.mapOutboxEvent(fresh || { ...existing, ...patch }, safeId, authUser.uid);
    }

    await this.restCommitDoc(authUser, `users/${authUser.uid}/notionOutbox/${safeId}`, payload, {
      mode: 'create',
      setCreatedAt: true,
      setUpdatedAt: true,
    });
    return {
      ...event,
      id: safeId,
      ownerId: authUser.uid,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  async updateOutboxEvent(
    authUser: AuthenticatedFirebaseUser,
    eventId: string,
    patch: Partial<
      Pick<
        NotionOutboxEvent,
        'status' | 'attempts' | 'nextRetryAt' | 'lastError' | 'notionPageId' | 'syncedAt'
      >
    >
  ): Promise<void> {
    const safeId = sanitizeFirestoreId(eventId);
    const cleanPatch: Record<string, unknown> = {};
    if (patch.status !== undefined) cleanPatch.status = patch.status;
    if (patch.attempts !== undefined) cleanPatch.attempts = Math.max(0, Math.round(patch.attempts));
    if (patch.nextRetryAt !== undefined) cleanPatch.nextRetryAt = patch.nextRetryAt.slice(0, 64);
    if (patch.lastError !== undefined) cleanPatch.lastError = patch.lastError.slice(0, 500);
    if (patch.notionPageId !== undefined) cleanPatch.notionPageId = patch.notionPageId.slice(0, 128);
    if (patch.syncedAt !== undefined) cleanPatch.syncedAt = patch.syncedAt.slice(0, 64);
    if (Object.keys(cleanPatch).length === 0) return;

    if (this.useAdminSdk && this.adminDb) {
      await this.adminDb.doc(`users/${authUser.uid}/notionOutbox/${safeId}`).update({
        ...cleanPatch,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    await this.restCommitDoc(authUser, `users/${authUser.uid}/notionOutbox/${safeId}`, cleanPatch, {
      mode: 'update',
      setUpdatedAt: true,
    });
  }

  private mapEntityMapping(d: Record<string, unknown>, id: string, uid: string): NotionEntityMapping {
    return {
      id,
      ownerId: String(d.ownerId || uid),
      entityType: d.entityType as NotionEntityType,
      paceflowId: String(d.paceflowId || ''),
      notionPageId: String(d.notionPageId || ''),
      notionUrl: d.notionUrl ? String(d.notionUrl) : undefined,
      lastSyncedVersion: Number(d.lastSyncedVersion) || 1,
      lastSyncedAt: String(d.lastSyncedAt || ''),
      syncStatus: (d.syncStatus as NotionEntityMapping['syncStatus']) || 'synced',
      createdAt: serializeTimestamp(d.createdAt),
      updatedAt: serializeTimestamp(d.updatedAt),
    };
  }

  async listMappings(authUser: AuthenticatedFirebaseUser): Promise<NotionEntityMapping[]> {
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb
        .collection(`users/${authUser.uid}/notionMappings`)
        .where('ownerId', '==', authUser.uid)
        .limit(1000)
        .get();
      return snap.docs.map((doc) => this.mapEntityMapping(doc.data(), doc.id, authUser.uid));
    }

    const docs = await this.restQuerySubcollection(authUser, 'notionMappings', 1000);
    return docs.map((d) => this.mapEntityMapping(d, d.id, authUser.uid));
  }

  async getMapping(
    authUser: AuthenticatedFirebaseUser,
    entityType: NotionEntityType,
    paceflowId: string
  ): Promise<NotionEntityMapping | null> {
    const id = makeMappingDocId(entityType, paceflowId);
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb.doc(`users/${authUser.uid}/notionMappings/${id}`).get();
      if (!snap.exists) return null;
      return this.mapEntityMapping(snap.data() || {}, snap.id, authUser.uid);
    }

    const doc = await this.restGetDoc(authUser, `users/${authUser.uid}/notionMappings/${id}`);
    return doc ? this.mapEntityMapping(doc, id, authUser.uid) : null;
  }

  async saveMapping(
    authUser: AuthenticatedFirebaseUser,
    mapping: Omit<NotionEntityMapping, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<NotionEntityMapping> {
    const id = makeMappingDocId(mapping.entityType, mapping.paceflowId);
    const existing = await this.getMapping(authUser, mapping.entityType, mapping.paceflowId);
    const updatePayload: Record<string, unknown> = {
      notionPageId: mapping.notionPageId.slice(0, 128),
      ...(mapping.notionUrl ? { notionUrl: mapping.notionUrl.slice(0, 500) } : {}),
      lastSyncedVersion: Math.max(1, Math.round(mapping.lastSyncedVersion)),
      lastSyncedAt: mapping.lastSyncedAt.slice(0, 64),
      syncStatus: mapping.syncStatus,
    };

    if (this.useAdminSdk && this.adminDb) {
      const ref = this.adminDb.doc(`users/${authUser.uid}/notionMappings/${id}`);
      if (existing) {
        await ref.update({
          ...updatePayload,
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        await ref.set({
          ownerId: authUser.uid,
          entityType: mapping.entityType,
          paceflowId: sanitizeFirestoreId(mapping.paceflowId),
          ...updatePayload,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      return (await this.getMapping(authUser, mapping.entityType, mapping.paceflowId))!;
    }

    if (existing) {
      await this.restCommitDoc(authUser, `users/${authUser.uid}/notionMappings/${id}`, updatePayload, {
        mode: 'update',
        setUpdatedAt: true,
      });
    } else {
      await this.restCommitDoc(
        authUser,
        `users/${authUser.uid}/notionMappings/${id}`,
        {
          ownerId: authUser.uid,
          entityType: mapping.entityType,
          paceflowId: sanitizeFirestoreId(mapping.paceflowId),
          ...updatePayload,
        },
        {
          mode: 'create',
          setCreatedAt: true,
          setUpdatedAt: true,
        }
      );
    }
    return {
      ...mapping,
      id,
      ownerId: authUser.uid,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  private mapHistoryEntry(d: Record<string, unknown>, id: string, uid: string): NotionSyncHistoryEntry {
    return {
      id,
      ownerId: String(d.ownerId || uid),
      trigger: (d.trigger as NotionSyncHistoryEntry['trigger']) || 'manual',
      status: (d.status as NotionSyncHistoryEntry['status']) || 'completed',
      processedCount: Number(d.processedCount) || 0,
      syncedCount: Number(d.syncedCount) || 0,
      failedCount: Number(d.failedCount) || 0,
      skippedCount: Number(d.skippedCount) || 0,
      errorSummary: d.errorSummary ? String(d.errorSummary) : undefined,
      startedAt: String(d.startedAt || ''),
      finishedAt: String(d.finishedAt || ''),
      createdAt: serializeTimestamp(d.createdAt),
    };
  }

  async listSyncHistory(authUser: AuthenticatedFirebaseUser): Promise<NotionSyncHistoryEntry[]> {
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb
        .collection(`users/${authUser.uid}/notionSyncHistory`)
        .where('ownerId', '==', authUser.uid)
        .limit(20)
        .get();
      return snap.docs
        .map((doc) => this.mapHistoryEntry(doc.data(), doc.id, authUser.uid))
        .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
    }

    const docs = await this.restQuerySubcollection(authUser, 'notionSyncHistory', 20);
    return docs
      .map((d) => this.mapHistoryEntry(d, d.id, authUser.uid))
      .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
  }

  async appendSyncHistory(
    authUser: AuthenticatedFirebaseUser,
    entry: Omit<NotionSyncHistoryEntry, 'id' | 'ownerId' | 'createdAt'>
  ): Promise<NotionSyncHistoryEntry> {
    const id = sanitizeFirestoreId(`run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
    const payload: Record<string, unknown> = {
      ownerId: authUser.uid,
      trigger: entry.trigger,
      status: entry.status,
      processedCount: Math.max(0, Math.round(entry.processedCount)),
      syncedCount: Math.max(0, Math.round(entry.syncedCount)),
      failedCount: Math.max(0, Math.round(entry.failedCount)),
      skippedCount: Math.max(0, Math.round(entry.skippedCount)),
      ...(entry.errorSummary ? { errorSummary: entry.errorSummary.slice(0, 500) } : {}),
      startedAt: entry.startedAt.slice(0, 64),
      finishedAt: entry.finishedAt.slice(0, 64),
    };

    if (this.useAdminSdk && this.adminDb) {
      await this.adminDb.doc(`users/${authUser.uid}/notionSyncHistory/${id}`).set({
        ...payload,
        createdAt: FieldValue.serverTimestamp(),
      });
    } else {
      await this.restCommitDoc(authUser, `users/${authUser.uid}/notionSyncHistory/${id}`, payload, {
        mode: 'create',
        setCreatedAt: true,
      });
    }

    return {
      ...entry,
      id,
      ownerId: authUser.uid,
      createdAt: new Date().toISOString(),
    };
  }

  private mapTarget(d: Record<string, unknown>, id: string, uid: string): PaceFlowMonthlyTargetRecord {
    return {
      id,
      ownerId: String(d.ownerId || uid),
      monthKey: String(d.monthKey || ''),
      title: String(d.title || ''),
      category: String(d.category || 'personal'),
      ...(d.environmentCategoryId ? { environmentCategoryId: String(d.environmentCategoryId) } : {}),
      ...(d.subcategoryId ? { subcategoryId: String(d.subcategoryId) } : {}),
      ...(d.subcategory ? { subcategory: String(d.subcategory) } : {}),
      unitLabel: String(d.unitLabel || 'units'),
      totalUnits: Number(d.totalUnits) || 1,
      completedUnits: Number(d.completedUnits) || 0,
      priority: String(d.priority || 'medium'),
      paused: Boolean(d.paused),
      notes: String(d.notes || ''),
      updatedAt: serializeTimestamp(d.updatedAt),
    };
  }

  async listTargets(authUser: AuthenticatedFirebaseUser): Promise<PaceFlowMonthlyTargetRecord[]> {
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb
        .collection(`users/${authUser.uid}/targets`)
        .where('ownerId', '==', authUser.uid)
        .get();
      return snap.docs.map((doc) => this.mapTarget(doc.data(), doc.id, authUser.uid));
    }

    const docs = await this.restQuerySubcollection(authUser, 'targets', 500);
    return docs.map((d) => this.mapTarget(d, d.id, authUser.uid));
  }

  async getTarget(
    authUser: AuthenticatedFirebaseUser,
    targetId: string
  ): Promise<PaceFlowMonthlyTargetRecord | null> {
    const safeId = sanitizeFirestoreId(targetId);
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb.doc(`users/${authUser.uid}/targets/${safeId}`).get();
      if (!snap.exists) return null;
      return this.mapTarget(snap.data() || {}, snap.id, authUser.uid);
    }

    const doc = await this.restGetDoc(authUser, `users/${authUser.uid}/targets/${safeId}`);
    return doc ? this.mapTarget(doc, safeId, authUser.uid) : null;
  }

  private mapTask(d: Record<string, unknown>, id: string, uid: string): PaceFlowDailyTaskRecord {
    return {
      id,
      ownerId: String(d.ownerId || uid),
      targetId: String(d.targetId || 'general'),
      monthKey: String(d.monthKey || ''),
      dayDate: String(d.dayDate || ''),
      title: String(d.title || ''),
      category: String(d.category || 'personal'),
      ...(d.environmentCategoryId ? { environmentCategoryId: String(d.environmentCategoryId) } : {}),
      ...(d.subcategoryId ? { subcategoryId: String(d.subcategoryId) } : {}),
      ...(d.subcategory ? { subcategory: String(d.subcategory) } : {}),
      plannedUnits: Number(d.plannedUnits) || 0,
      completedUnits: Number(d.completedUnits) || 0,
      unitLabel: String(d.unitLabel || 'step'),
      estimatedMinutes: Number(d.estimatedMinutes) || 30,
      timeBlock: String(d.timeBlock || 'anytime'),
      scheduledTime: d.scheduledTime ? String(d.scheduledTime) : undefined,
      isDone: Boolean(d.isDone),
      aiRationale: String(d.aiRationale || ''),
      updatedAt: serializeTimestamp(d.updatedAt),
    };
  }

  async listTasks(authUser: AuthenticatedFirebaseUser): Promise<PaceFlowDailyTaskRecord[]> {
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb
        .collection(`users/${authUser.uid}/tasks`)
        .where('ownerId', '==', authUser.uid)
        .get();
      return snap.docs.map((doc) => this.mapTask(doc.data(), doc.id, authUser.uid));
    }

    const docs = await this.restQuerySubcollection(authUser, 'tasks', 1000);
    return docs.map((d) => this.mapTask(d, d.id, authUser.uid));
  }

  async getTask(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<PaceFlowDailyTaskRecord | null> {
    const safeId = sanitizeFirestoreId(taskId);
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb.doc(`users/${authUser.uid}/tasks/${safeId}`).get();
      if (!snap.exists) return null;
      return this.mapTask(snap.data() || {}, snap.id, authUser.uid);
    }

    const doc = await this.restGetDoc(authUser, `users/${authUser.uid}/tasks/${safeId}`);
    return doc ? this.mapTask(doc, safeId, authUser.uid) : null;
  }

  private mapSituationLog(
    d: Record<string, unknown>,
    id: string,
    uid: string
  ): PaceFlowSituationLogRecord {
    return {
      id,
      ownerId: String(d.ownerId || uid),
      dayDate: String(d.dayDate || ''),
      energyLevel: String(d.energyLevel || 'balanced'),
      availableMinutes: Number(d.availableMinutes) || 180,
      situationNote: String(d.situationNote || ''),
      strategySummary: String(d.strategySummary || ''),
      weeklyPacingNote: String(d.weeklyPacingNote || ''),
      entryType: d.entryType === 'journal' ? 'journal' : 'ai_plan',
      journalNote: d.journalNote ? String(d.journalNote) : '',
      tags: Array.isArray(d.tags)
        ? d.tags.filter((t): t is string => typeof t === 'string')
        : [],
      createdAt: serializeTimestamp(d.createdAt),
      updatedAt: serializeTimestamp(d.updatedAt),
    };
  }

  async listSituationLogs(
    authUser: AuthenticatedFirebaseUser
  ): Promise<PaceFlowSituationLogRecord[]> {
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb
        .collection(`users/${authUser.uid}/situationLogs`)
        .where('ownerId', '==', authUser.uid)
        .get();
      return snap.docs.map((doc) => this.mapSituationLog(doc.data(), doc.id, authUser.uid));
    }

    const docs = await this.restQuerySubcollection(authUser, 'situationLogs', 500);
    return docs.map((d) => this.mapSituationLog(d, d.id, authUser.uid));
  }

  async getSituationLog(
    authUser: AuthenticatedFirebaseUser,
    logId: string
  ): Promise<PaceFlowSituationLogRecord | null> {
    const safeId = sanitizeFirestoreId(logId);
    if (this.useAdminSdk && this.adminDb) {
      const snap = await this.adminDb.doc(`users/${authUser.uid}/situationLogs/${safeId}`).get();
      if (!snap.exists) return null;
      return this.mapSituationLog(snap.data() || {}, snap.id, authUser.uid);
    }

    const doc = await this.restGetDoc(authUser, `users/${authUser.uid}/situationLogs/${safeId}`);
    return doc ? this.mapSituationLog(doc, safeId, authUser.uid) : null;
  }
}

export class InMemoryNotionStore implements NotionStore {
  private readonly configs = new Map<string, NotionIntegrationConfig>();
  private readonly secrets = new Map<string, NotionEncryptedSecret>();
  private readonly outbox = new Map<string, Map<string, NotionOutboxEvent>>();
  private readonly mappings = new Map<string, Map<string, NotionEntityMapping>>();
  private readonly history = new Map<string, NotionSyncHistoryEntry[]>();
  private readonly targets = new Map<string, Map<string, PaceFlowMonthlyTargetRecord>>();
  private readonly tasks = new Map<string, Map<string, PaceFlowDailyTaskRecord>>();
  private readonly logs = new Map<string, Map<string, PaceFlowSituationLogRecord>>();

  seedUserEntity(
    uid: string,
    params: {
      targets?: PaceFlowMonthlyTargetRecord[];
      tasks?: PaceFlowDailyTaskRecord[];
      logs?: PaceFlowSituationLogRecord[];
    }
  ) {
    if (params.targets) {
      const map = this.targets.get(uid) ?? new Map();
      for (const t of params.targets) map.set(t.id, t);
      this.targets.set(uid, map);
    }
    if (params.tasks) {
      const map = this.tasks.get(uid) ?? new Map();
      for (const t of params.tasks) map.set(t.id, t);
      this.tasks.set(uid, map);
    }
    if (params.logs) {
      const map = this.logs.get(uid) ?? new Map();
      for (const l of params.logs) map.set(l.id, l);
      this.logs.set(uid, map);
    }
  }

  async getConfig(authUser: AuthenticatedFirebaseUser): Promise<NotionIntegrationConfig | null> {
    const cfg = this.configs.get(authUser.uid);
    return cfg ? structuredClone(cfg) : null;
  }

  async saveConfig(
    authUser: AuthenticatedFirebaseUser,
    config: Omit<NotionIntegrationConfig, 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<NotionIntegrationConfig> {
    const now = new Date().toISOString();
    const existing = this.configs.get(authUser.uid);
    const full: NotionIntegrationConfig = {
      ...structuredClone(config),
      ownerId: authUser.uid,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.configs.set(authUser.uid, full);
    return structuredClone(full);
  }

  async patchConfig(
    authUser: AuthenticatedFirebaseUser,
    patch: Partial<Omit<NotionIntegrationConfig, 'ownerId' | 'createdAt' | 'updatedAt'>>
  ): Promise<void> {
    const existing = this.configs.get(authUser.uid);
    if (!existing) throw new Error('Config not found');
    this.configs.set(authUser.uid, {
      ...existing,
      ...structuredClone(patch),
      updatedAt: new Date().toISOString(),
    });
  }

  async getSecret(authUser: AuthenticatedFirebaseUser): Promise<NotionEncryptedSecret | null> {
    const s = this.secrets.get(authUser.uid);
    return s ? structuredClone(s) : null;
  }

  async saveSecret(
    authUser: AuthenticatedFirebaseUser,
    secret: Omit<NotionEncryptedSecret, 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<void> {
    const now = new Date().toISOString();
    const existing = this.secrets.get(authUser.uid);
    this.secrets.set(authUser.uid, {
      ...structuredClone(secret),
      ownerId: authUser.uid,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    });
  }

  async deleteSecret(authUser: AuthenticatedFirebaseUser): Promise<void> {
    this.secrets.delete(authUser.uid);
  }

  async listOutboxEvents(authUser: AuthenticatedFirebaseUser): Promise<NotionOutboxEvent[]> {
    return Array.from((this.outbox.get(authUser.uid) ?? new Map()).values()).map((e) =>
      structuredClone(e)
    );
  }

  async upsertOutboxEvent(
    authUser: AuthenticatedFirebaseUser,
    event: Omit<NotionOutboxEvent, 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<NotionOutboxEvent> {
    const map = this.outbox.get(authUser.uid) ?? new Map();
    const now = new Date().toISOString();
    const existing = map.get(event.id);
    if (existing && existing.status === 'synced') {
      return structuredClone(existing);
    }
    const next: NotionOutboxEvent = {
      ...structuredClone(event),
      ownerId: authUser.uid,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    map.set(event.id, next);
    this.outbox.set(authUser.uid, map);
    return structuredClone(next);
  }

  async updateOutboxEvent(
    authUser: AuthenticatedFirebaseUser,
    eventId: string,
    patch: Partial<
      Pick<
        NotionOutboxEvent,
        'status' | 'attempts' | 'nextRetryAt' | 'lastError' | 'notionPageId' | 'syncedAt'
      >
    >
  ): Promise<void> {
    const map = this.outbox.get(authUser.uid);
    const existing = map?.get(eventId);
    if (!existing) throw new Error(`Outbox event ${eventId} not found`);
    map!.set(eventId, {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
  }

  async listMappings(authUser: AuthenticatedFirebaseUser): Promise<NotionEntityMapping[]> {
    return Array.from((this.mappings.get(authUser.uid) ?? new Map()).values()).map((m) =>
      structuredClone(m)
    );
  }

  async getMapping(
    authUser: AuthenticatedFirebaseUser,
    entityType: NotionEntityType,
    paceflowId: string
  ): Promise<NotionEntityMapping | null> {
    const id = makeMappingDocId(entityType, paceflowId);
    const found = this.mappings.get(authUser.uid)?.get(id);
    return found ? structuredClone(found) : null;
  }

  async saveMapping(
    authUser: AuthenticatedFirebaseUser,
    mapping: Omit<NotionEntityMapping, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
  ): Promise<NotionEntityMapping> {
    const id = makeMappingDocId(mapping.entityType, mapping.paceflowId);
    const map = this.mappings.get(authUser.uid) ?? new Map();
    const existing = map.get(id);
    const now = new Date().toISOString();
    const next: NotionEntityMapping = {
      ...structuredClone(mapping),
      id,
      ownerId: authUser.uid,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    map.set(id, next);
    this.mappings.set(authUser.uid, map);
    return structuredClone(next);
  }

  async listSyncHistory(authUser: AuthenticatedFirebaseUser): Promise<NotionSyncHistoryEntry[]> {
    return structuredClone(this.history.get(authUser.uid) ?? []);
  }

  async appendSyncHistory(
    authUser: AuthenticatedFirebaseUser,
    entry: Omit<NotionSyncHistoryEntry, 'id' | 'ownerId' | 'createdAt'>
  ): Promise<NotionSyncHistoryEntry> {
    const list = this.history.get(authUser.uid) ?? [];
    const created: NotionSyncHistoryEntry = {
      ...structuredClone(entry),
      id: `run_${Date.now()}_${list.length + 1}`,
      ownerId: authUser.uid,
      createdAt: new Date().toISOString(),
    };
    list.unshift(created);
    this.history.set(authUser.uid, list.slice(0, 20));
    return structuredClone(created);
  }

  async listTargets(authUser: AuthenticatedFirebaseUser): Promise<PaceFlowMonthlyTargetRecord[]> {
    return Array.from((this.targets.get(authUser.uid) ?? new Map()).values()).map((t) =>
      structuredClone(t)
    );
  }

  async getTarget(
    authUser: AuthenticatedFirebaseUser,
    targetId: string
  ): Promise<PaceFlowMonthlyTargetRecord | null> {
    const t = this.targets.get(authUser.uid)?.get(targetId);
    return t ? structuredClone(t) : null;
  }

  async listTasks(authUser: AuthenticatedFirebaseUser): Promise<PaceFlowDailyTaskRecord[]> {
    return Array.from((this.tasks.get(authUser.uid) ?? new Map()).values()).map((t) =>
      structuredClone(t)
    );
  }

  async getTask(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<PaceFlowDailyTaskRecord | null> {
    const t = this.tasks.get(authUser.uid)?.get(taskId);
    return t ? structuredClone(t) : null;
  }

  async listSituationLogs(
    authUser: AuthenticatedFirebaseUser
  ): Promise<PaceFlowSituationLogRecord[]> {
    return Array.from((this.logs.get(authUser.uid) ?? new Map()).values()).map((l) =>
      structuredClone(l)
    );
  }

  async getSituationLog(
    authUser: AuthenticatedFirebaseUser,
    logId: string
  ): Promise<PaceFlowSituationLogRecord | null> {
    const l = this.logs.get(authUser.uid)?.get(logId);
    return l ? structuredClone(l) : null;
  }
}
