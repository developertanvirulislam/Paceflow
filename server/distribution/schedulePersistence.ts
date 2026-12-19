import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FieldPath, FieldValue, getFirestore, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { PerformanceProfile } from '../../shared/adaptiveLearning.ts';
import type { AvailabilityMode, CapacityBusyBlockInput } from '../../shared/capacityEngine.ts';
import type { ClassRoutine, ClassScheduleException, WeekdayNumber } from '../../shared/classRoutine.ts';
import type { EnvironmentCategory } from '../../shared/environments.ts';
import type { SubcategoryEntity } from '../../shared/recurrenceEngine.ts';
import type { SleepOverride, SleepScheduleDay } from '../../shared/sleepSchedule.ts';
import { stepsForSessions } from '../../shared/taskSteps.ts';
import type { DailyTask } from '../../src/types.ts';
import { chunkBatchOpsByLookupBudget, FIRESTORE_SAFE_BATCH_LOOKUPS } from '../../src/utils/firestoreSanitizers.ts';
import { sanitizeSecretText } from '../ai/validation.ts';
import {
  getFirebaseAdminApp,
  getFirebaseAppletConfig,
  isFirebaseAdminFirestoreEnabled,
} from '../integrations/notion/notionAuth.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';
import {
  buildScheduleRevisionDocPayload,
  buildTaskDocPayloadFromDraft,
  computeTaskCreateRuleLookups,
  isValidFirestoreDocId,
  sanitizeTaskSnapshotForRestore,
  validateScheduleRevisionDocForFirestoreRules,
  validateTaskDocForFirestoreRules,
} from './firestoreRulesValidator.ts';
import type {
  DistributionEngineRequest,
  DistributionEngineResult,
  DistributionTargetInput,
  DistributionTaskInput,
} from './types.ts';

export class FirestorePersistenceError extends Error {
  readonly code:
    | 'permission_denied'
    | 'validation_failed'
    | 'unauthenticated'
    | 'transient_failure'
    | 'conflict'
    | 'not_found';
  readonly httpStatus: number;
  readonly path?: string;
  readonly retryable: boolean;

  constructor(params: {
    message: string;
    code:
      | 'permission_denied'
      | 'validation_failed'
      | 'unauthenticated'
      | 'transient_failure'
      | 'conflict'
      | 'not_found';
    httpStatus: number;
    path?: string;
    retryable: boolean;
  }) {
    super(sanitizeSecretText(params.message));
    this.name = 'FirestorePersistenceError';
    this.code = params.code;
    this.httpStatus = params.httpStatus;
    this.path = params.path;
    this.retryable = params.retryable;
  }
}

export interface BatchWriteOperation {
  kind: 'create' | 'delete';
  collection: 'tasks' | 'scheduleRevisions' | 'situationLogs';
  docId: string;
  relPath: string;
  data?: Record<string, unknown>;
  ruleLookups: number;
  withCreatedAt?: boolean;
  withUpdatedAt?: boolean;
}

export interface StoredRevisionRecord {
  id: string;
  ownerId: string;
  triggerReason: string;
  affectedTaskCount: number;
  approved: boolean;
  summaryNote: string;
  distributionMode?: 'manual' | 'ai';
  generationMethod?: 'deterministic' | 'ai';
  modelId?: string;
  revisionTag?: string;
  createdAt?: string;
}

export interface LoadedUserProfile {
  uid?: string;
  dailyCapacityMinutes: number;
  weekendCapacityMinutes: number;
  availabilityMode?: AvailabilityMode;
  activeMonth?: string;
  weekendDays?: WeekdayNumber[];
  recoveryBufferMinutes?: number;
}

export interface LoadedWorkspaceContext {
  userProfile?: LoadedUserProfile | null;
  targets: DistributionTargetInput[];
  existingTasks: DistributionTaskInput[];
  environmentCategories: EnvironmentCategory[];
  subcategories: SubcategoryEntity[];
  classRoutines: ClassRoutine[];
  classExceptions: ClassScheduleException[];
  sleepSchedules: SleepScheduleDay[];
  sleepOverrides: SleepOverride[];
  performanceProfile: PerformanceProfile | null;
  externalBusyBlocks?: CapacityBusyBlockInput[];
}

export interface DistributionFirestoreClient {
  usesUserTokenRules(): boolean;
  verifyUserDocumentExists(authUser: AuthenticatedFirebaseUser): Promise<boolean>;
  listTargets(authUser: AuthenticatedFirebaseUser): Promise<DistributionTargetInput[]>;
  listTasks(authUser: AuthenticatedFirebaseUser): Promise<Array<DistributionTaskInput & Record<string, unknown>>>;
  listRevisions(authUser: AuthenticatedFirebaseUser, limit?: number): Promise<StoredRevisionRecord[]>;
  getRevision(authUser: AuthenticatedFirebaseUser, revisionId: string): Promise<StoredRevisionRecord | null>;
  loadWorkspaceContext(authUser: AuthenticatedFirebaseUser): Promise<LoadedWorkspaceContext>;
  commitBatch(
    authUser: AuthenticatedFirebaseUser,
    ops: BatchWriteOperation[],
    lockLease?: DistributionLockLease
  ): Promise<void>;
}

// Firestore REST value helpers
type FirestoreVal =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { timestampValue: string }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreVal[] } }
  | { mapValue: { fields?: Record<string, FirestoreVal> } };

function encodeVal(val: unknown): FirestoreVal {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) return { arrayValue: { values: val.map((v) => encodeVal(v)) } };
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreVal> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = encodeVal(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function encodeFields(obj: Record<string, unknown>): Record<string, FirestoreVal> {
  const fields: Record<string, FirestoreVal> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = encodeVal(v);
  }
  return fields;
}

function decodeVal(val: FirestoreVal | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('stringValue' in val) return val.stringValue;
  if ('arrayValue' in val) return (val.arrayValue.values ?? []).map(decodeVal);
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = decodeVal(v);
    }
    return out;
  }
  return undefined;
}

function decodeDoc(doc: { name: string; fields?: Record<string, FirestoreVal> }) {
  const id = doc.name.split('/').pop() || '';
  const out: Record<string, unknown> & { id: string } = { id };
  for (const [k, v] of Object.entries(doc.fields ?? {})) {
    out[k] = decodeVal(v);
  }
  return out;
}

function classifyHttpFirestoreError(
  status: number,
  bodyText: string,
  targetPath?: string
): FirestorePersistenceError {
  const lower = bodyText.toLowerCase();
  if (status === 403 || lower.includes('permission_denied') || lower.includes('missing or insufficient permissions')) {
    return new FirestorePersistenceError({
      message: `Firestore permission denied${targetPath ? ` at ${targetPath}` : ''}: ${bodyText.slice(0, 220)}`,
      code: 'permission_denied',
      httpStatus: 403,
      path: targetPath,
      retryable: false,
    });
  }
  if (status === 401 || lower.includes('unauthenticated')) {
    return new FirestorePersistenceError({
      message: `Firestore authentication rejected: ${bodyText.slice(0, 200)}`,
      code: 'unauthenticated',
      httpStatus: 401,
      path: targetPath,
      retryable: false,
    });
  }
  if (status === 400 || lower.includes('invalid_argument')) {
    return new FirestorePersistenceError({
      message: `Firestore rejected invalid payload${targetPath ? ` at ${targetPath}` : ''}: ${bodyText.slice(0, 220)}`,
      code: 'validation_failed',
      httpStatus: 422,
      path: targetPath,
      retryable: false,
    });
  }
  if (status === 409 || lower.includes('already_exists') || lower.includes('failed_precondition')) {
    return new FirestorePersistenceError({
      message: `Firestore precondition/conflict${targetPath ? ` at ${targetPath}` : ''}: ${bodyText.slice(0, 220)}`,
      code: 'conflict',
      httpStatus: 409,
      path: targetPath,
      retryable: true,
    });
  }
  return new FirestorePersistenceError({
    message: `Firestore transient failure (${status})${targetPath ? ` at ${targetPath}` : ''}: ${bodyText.slice(0, 200)}`,
    code: 'transient_failure',
    httpStatus: status >= 500 ? status : 503,
    path: targetPath,
    retryable: true,
  });
}

function classifyAdminFirestoreError(
  err: unknown,
  targetPath?: string
): FirestorePersistenceError {
  if (err instanceof FirestorePersistenceError) return err;
  const e = err as { code?: number | string; message?: string } | null;
  const rawCode = e?.code;
  const msg = e?.message || (err instanceof Error ? err.message : String(err));
  const lower = msg.toLowerCase();

  if (
    rawCode === 7 ||
    rawCode === 'permission-denied' ||
    rawCode === 'PERMISSION_DENIED' ||
    lower.includes('permission_denied') ||
    lower.includes('missing or insufficient permissions')
  ) {
    return new FirestorePersistenceError({
      message: `Firestore Admin permission denied${targetPath ? ` at ${targetPath}` : ''}: ${msg.slice(0, 220)}`,
      code: 'permission_denied',
      httpStatus: 403,
      path: targetPath,
      retryable: false,
    });
  }
  if (rawCode === 16 || rawCode === 'unauthenticated' || lower.includes('unauthenticated')) {
    return new FirestorePersistenceError({
      message: `Firestore Admin authentication rejected: ${msg.slice(0, 200)}`,
      code: 'unauthenticated',
      httpStatus: 401,
      path: targetPath,
      retryable: false,
    });
  }
  if (rawCode === 3 || rawCode === 'invalid-argument' || lower.includes('invalid_argument')) {
    return new FirestorePersistenceError({
      message: `Firestore rejected invalid payload${targetPath ? ` at ${targetPath}` : ''}: ${msg.slice(0, 220)}`,
      code: 'validation_failed',
      httpStatus: 422,
      path: targetPath,
      retryable: false,
    });
  }
  if (
    rawCode === 6 ||
    rawCode === 9 ||
    rawCode === 10 ||
    rawCode === 'already-exists' ||
    rawCode === 'failed-precondition' ||
    rawCode === 'aborted' ||
    lower.includes('already_exists') ||
    lower.includes('failed_precondition')
  ) {
    return new FirestorePersistenceError({
      message: `Firestore precondition/conflict${targetPath ? ` at ${targetPath}` : ''}: ${msg.slice(0, 220)}`,
      code: 'conflict',
      httpStatus: 409,
      path: targetPath,
      retryable: true,
    });
  }
  return new FirestorePersistenceError({
    message: `Firestore Admin transient failure${targetPath ? ` at ${targetPath}` : ''}: ${msg.slice(0, 200)}`,
    code: 'transient_failure',
    httpStatus: 503,
    path: targetPath,
    retryable: true,
  });
}

function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value instanceof Date) return value;
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

export class ProductionDistributionFirestoreClient implements DistributionFirestoreClient {
  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly baseDocPath: string;
  private readonly baseRestUrl: string;
  private readonly fetchImpl: typeof fetch;
  private adminDb: Firestore | null = null;

  constructor(deps: { fetchImpl?: typeof fetch; adminDb?: Firestore | null } = {}) {
    const cfg = getFirebaseAppletConfig();
    this.projectId = cfg.projectId;
    this.databaseId = cfg.firestoreDatabaseId;
    this.baseDocPath = `projects/${this.projectId}/databases/${this.databaseId}/documents`;
    this.baseRestUrl = `https://firestore.googleapis.com/v1/${this.baseDocPath}`;
    this.fetchImpl =
      deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    if (deps.adminDb !== undefined) {
      this.adminDb = deps.adminDb;
    } else if (isFirebaseAdminFirestoreEnabled()) {
      this.adminDb = getFirestore(getFirebaseAdminApp(), this.databaseId);
    }
  }

  usesUserTokenRules(): boolean {
    return !this.adminDb;
  }

  private async restGetDoc(authUser: AuthenticatedFirebaseUser, relPath: string) {
    if (!authUser.idToken) {
      throw new FirestorePersistenceError({
        message: 'Firebase ID token is required for Firestore access.',
        code: 'unauthenticated',
        httpStatus: 401,
        path: relPath,
        retryable: false,
      });
    }
    const res = await this.fetchImpl(`${this.baseRestUrl}/${relPath}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${authUser.idToken}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const txt = await res.text();
      throw classifyHttpFirestoreError(res.status, txt, relPath);
    }
    const json = (await res.json()) as { name: string; fields?: Record<string, FirestoreVal> };
    return decodeDoc(json);
  }

  private async restQuerySubcollection(
    authUser: AuthenticatedFirebaseUser,
    collectionId: string,
    options: { pageSize?: number; maxPages?: number } = {}
  ) {
    if (!authUser.idToken) {
      throw new FirestorePersistenceError({
        message: 'Firebase ID token is required for Firestore query.',
        code: 'unauthenticated',
        httpStatus: 401,
        path: `users/${authUser.uid}/${collectionId}`,
        retryable: false,
      });
    }

    const pageSize = Math.max(1, Math.min(1000, options.pageSize ?? 300));
    const maxPages = Math.max(1, Math.min(100, options.maxPages ?? 50));
    const results: Array<Record<string, unknown> & { id: string }> = [];
    const seenIds = new Set<string>();
    let cursorName: string | undefined;

    for (let page = 0; page < maxPages; page++) {
      const structuredQuery: Record<string, unknown> = {
        from: [{ collectionId }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'ownerId' },
            op: 'EQUAL',
            value: { stringValue: authUser.uid },
          },
        },
        orderBy: [
          {
            field: { fieldPath: '__name__' },
            direction: 'ASCENDING',
          },
        ],
        limit: pageSize,
      };
      if (cursorName) {
        structuredQuery.startAt = {
          values: [{ referenceValue: cursorName }],
          before: false,
        };
      }

      const res = await this.fetchImpl(`${this.baseRestUrl}/users/${authUser.uid}:runQuery`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authUser.idToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ structuredQuery }),
      });
      if (!res.ok) {
        const txt = await res.text();
        throw classifyHttpFirestoreError(res.status, txt, `users/${authUser.uid}/${collectionId}`);
      }
      const rows = (await res.json()) as Array<{
        document?: { name: string; fields?: Record<string, FirestoreVal> };
      }>;
      const pageDocs = rows.filter(
        (r): r is { document: { name: string; fields?: Record<string, FirestoreVal> } } =>
          Boolean(r.document)
      );

      for (const row of pageDocs) {
        const decoded = decodeDoc(row.document);
        if (!seenIds.has(decoded.id)) {
          seenIds.add(decoded.id);
          results.push(decoded);
        }
      }

      if (pageDocs.length < pageSize) {
        break;
      }
      const nextCursor = pageDocs[pageDocs.length - 1]?.document.name;
      if (!nextCursor || nextCursor === cursorName) {
        break;
      }
      cursorName = nextCursor;
    }

    return results;
  }

  private async adminQuerySubcollection(
    authUser: AuthenticatedFirebaseUser,
    collectionId: string,
    options: { pageSize?: number; maxPages?: number } = {}
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    if (!this.adminDb) return [];
    const pageSize = Math.max(1, Math.min(1000, options.pageSize ?? 300));
    const maxPages = Math.max(1, Math.min(100, options.maxPages ?? 50));
    const colRef = this.adminDb.collection(`users/${authUser.uid}/${collectionId}`);
    const results: Array<Record<string, unknown> & { id: string }> = [];
    const seenIds = new Set<string>();
    let lastSnap: FirebaseFirestore.QueryDocumentSnapshot | undefined;

    for (let page = 0; page < maxPages; page++) {
      let query = colRef
        .where('ownerId', '==', authUser.uid)
        .orderBy(FieldPath.documentId())
        .limit(pageSize);
      if (lastSnap) {
        query = query.startAfter(lastSnap);
      }
      const snap = await query.get();
      for (const d of snap.docs) {
        if (!seenIds.has(d.id)) {
          seenIds.add(d.id);
          results.push({ id: d.id, ...d.data() });
        }
      }
      if (snap.docs.length < pageSize) {
        break;
      }
      const nextSnap = snap.docs[snap.docs.length - 1];
      if (!nextSnap || nextSnap.id === lastSnap?.id) {
        break;
      }
      lastSnap = nextSnap;
    }

    return results;
  }

  private async querySubcollection(
    authUser: AuthenticatedFirebaseUser,
    collectionId: string,
    options: { pageSize?: number; maxPages?: number } = {}
  ) {
    try {
      if (this.adminDb) {
        return await this.adminQuerySubcollection(authUser, collectionId, options);
      }
      return await this.restQuerySubcollection(authUser, collectionId, options);
    } catch (err) {
      if (this.adminDb) {
        throw classifyAdminFirestoreError(err, `users/${authUser.uid}/${collectionId}`);
      }
      throw err;
    }
  }

  async verifyUserDocumentExists(authUser: AuthenticatedFirebaseUser): Promise<boolean> {
    if (this.adminDb) {
      try {
        const snap = await this.adminDb.doc(`users/${authUser.uid}`).get();
        return snap.exists;
      } catch (err) {
        throw classifyAdminFirestoreError(err, `users/${authUser.uid}`);
      }
    }
    const doc = await this.restGetDoc(authUser, `users/${authUser.uid}`);
    return Boolean(doc);
  }

  async listTargets(authUser: AuthenticatedFirebaseUser): Promise<DistributionTargetInput[]> {
    return (await this.querySubcollection(authUser, 'targets', {
      pageSize: 300,
      maxPages: 50,
    })) as unknown as DistributionTargetInput[];
  }

  async listTasks(
    authUser: AuthenticatedFirebaseUser
  ): Promise<Array<DistributionTaskInput & Record<string, unknown>>> {
    return (await this.querySubcollection(authUser, 'tasks', {
      pageSize: 300,
      maxPages: 50,
    })) as unknown as Array<DistributionTaskInput & Record<string, unknown>>;
  }

  async listRevisions(
    authUser: AuthenticatedFirebaseUser,
    limit = 30
  ): Promise<StoredRevisionRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit) || 30));
    const docs = await this.querySubcollection(authUser, 'scheduleRevisions', {
      pageSize: 200,
      maxPages: 15,
    });
    return (docs as unknown as StoredRevisionRecord[])
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, safeLimit);
  }

  async getRevision(
    authUser: AuthenticatedFirebaseUser,
    revisionId: string
  ): Promise<StoredRevisionRecord | null> {
    if (!isValidFirestoreDocId(revisionId)) return null;
    if (this.adminDb) {
      try {
        const snap = await this.adminDb
          .doc(`users/${authUser.uid}/scheduleRevisions/${revisionId}`)
          .get();
        return snap.exists ? ({ id: snap.id, ...snap.data() } as unknown as StoredRevisionRecord) : null;
      } catch (err) {
        throw classifyAdminFirestoreError(err, `users/${authUser.uid}/scheduleRevisions/${revisionId}`);
      }
    }
    const d = await this.restGetDoc(
      authUser,
      `users/${authUser.uid}/scheduleRevisions/${revisionId}`
    );
    return d as unknown as StoredRevisionRecord | null;
  }

  async loadWorkspaceContext(authUser: AuthenticatedFirebaseUser): Promise<LoadedWorkspaceContext> {
    const [
      userDoc,
      targets,
      existingTasks,
      envCats,
      subcats,
      routines,
      exceptions,
      sleepScheds,
      sleepOvs,
      perfProfile,
    ] = await Promise.all([
      this.adminDb
        ? this.adminDb
            .doc(`users/${authUser.uid}`)
            .get()
            .then((s) => (s.exists ? { id: s.id, ...s.data() } : null))
            .catch((err) => {
              throw classifyAdminFirestoreError(err, `users/${authUser.uid}`);
            })
        : this.restGetDoc(authUser, `users/${authUser.uid}`),
      this.listTargets(authUser),
      this.listTasks(authUser),
      this.querySubcollection(authUser, 'environmentCategories', { pageSize: 100, maxPages: 10 }),
      this.querySubcollection(authUser, 'subcategories', { pageSize: 200, maxPages: 20 }),
      this.querySubcollection(authUser, 'classRoutines', { pageSize: 200, maxPages: 10 }),
      this.querySubcollection(authUser, 'classScheduleExceptions', { pageSize: 200, maxPages: 20 }),
      this.querySubcollection(authUser, 'sleepSchedules', { pageSize: 50, maxPages: 5 }),
      this.querySubcollection(authUser, 'sleepOverrides', { pageSize: 200, maxPages: 20 }),
      this.adminDb
        ? this.adminDb
            .doc(`users/${authUser.uid}/performanceProfiles/default`)
            .get()
            .then((s) => (s.exists ? { id: s.id, ...s.data() } : null))
        : this.restGetDoc(authUser, `users/${authUser.uid}/performanceProfiles/default`).catch(
            () => null
          ),
    ]);

    const rawProfile = userDoc as Record<string, unknown> | null;
    const userProfile: LoadedUserProfile | null = rawProfile
      ? {
          uid: typeof rawProfile.uid === 'string' ? rawProfile.uid : authUser.uid,
          dailyCapacityMinutes:
            typeof rawProfile.dailyCapacityMinutes === 'number' &&
            Number.isFinite(rawProfile.dailyCapacityMinutes)
              ? rawProfile.dailyCapacityMinutes
              : 240,
          weekendCapacityMinutes:
            typeof rawProfile.weekendCapacityMinutes === 'number' &&
            Number.isFinite(rawProfile.weekendCapacityMinutes)
              ? rawProfile.weekendCapacityMinutes
              : 300,
          availabilityMode:
            rawProfile.availabilityMode === 'raw_window' ? 'raw_window' : 'focus_budget',
          activeMonth:
            typeof rawProfile.activeMonth === 'string' ? rawProfile.activeMonth : undefined,
        }
      : null;

    return {
      userProfile,
      targets,
      existingTasks,
      environmentCategories: envCats as unknown as EnvironmentCategory[],
      subcategories: subcats as unknown as SubcategoryEntity[],
      classRoutines: routines as unknown as ClassRoutine[],
      classExceptions: exceptions as unknown as ClassScheduleException[],
      sleepSchedules: sleepScheds as unknown as SleepScheduleDay[],
      sleepOverrides: sleepOvs as unknown as SleepOverride[],
      performanceProfile: (perfProfile as unknown as PerformanceProfile) ?? null,
    };
  }

  async commitBatch(
    authUser: AuthenticatedFirebaseUser,
    ops: BatchWriteOperation[],
    lockLease?: DistributionLockLease
  ): Promise<void> {
    if (ops.length === 0) return;
    if (ops.length > 450) {
      throw new FirestorePersistenceError({
        message: `Batch exceeds Firestore safety limit (${ops.length} ops > 450).`,
        code: 'validation_failed',
        httpStatus: 422,
        retryable: false,
      });
    }
    const totalLookups = ops.reduce((sum, op) => sum + op.ruleLookups, 0);
    if (totalLookups > FIRESTORE_SAFE_BATCH_LOOKUPS) {
      throw new FirestorePersistenceError({
        message: `Batch exceeds Firestore Security Rules lookup safety budget (${totalLookups} > ${FIRESTORE_SAFE_BATCH_LOOKUPS}).`,
        code: 'validation_failed',
        httpStatus: 422,
        retryable: false,
      });
    }

    const adminDb = this.adminDb;
    if (adminDb) {
      try {
        if (lockLease) {
          if (
            lockLease.scope !== 'distributed_firestore' ||
            lockLease.ownerId !== authUser.uid ||
            !Number.isFinite(lockLease.fencingToken)
          ) {
            throw new FirestorePersistenceError({
              message: 'A valid distributed lock lease is required for fenced Firestore mutations.',
              code: 'conflict',
              httpStatus: 409,
              path: `users/${authUser.uid}/distributionLocks/activeMutation`,
              retryable: false,
            });
          }

          const lockRef = adminDb.doc(
            `users/${authUser.uid}/distributionLocks/activeMutation`
          );
          await adminDb.runTransaction(async (tx) => {
            // Reading the lock in the same transaction as the task/revision writes
            // makes Firestore reject a stale writer if a newer lease wins the race.
            const lockSnap = await tx.get(lockRef);
            const lockData = lockSnap.exists
              ? (lockSnap.data() as Record<string, unknown> | undefined)
              : undefined;
            const expiresAtMs = Number(lockData?.expiresAtMs);
            if (
              !lockData ||
              lockData.released === true ||
              lockData.lockId !== lockLease.lockId ||
              lockData.ownerId !== lockLease.ownerId ||
              lockData.instanceId !== lockLease.instanceId ||
              Number(lockData.fencingToken) !== lockLease.fencingToken ||
              !Number.isFinite(expiresAtMs) ||
              expiresAtMs <= Date.now()
            ) {
              throw new FirestorePersistenceError({
                message: 'Distributed schedule mutation lock expired or was superseded before commit.',
                code: 'conflict',
                httpStatus: 409,
                path: lockRef.path,
                retryable: true,
              });
            }

            for (const op of ops) {
              const ref = adminDb.doc(op.relPath);
              if (op.kind === 'delete') {
                tx.delete(ref);
              } else {
                const docData: Record<string, unknown> = stripUndefinedDeep({ ...(op.data ?? {}) });
                if (op.withCreatedAt) docData.createdAt = FieldValue.serverTimestamp();
                if (op.withUpdatedAt) docData.updatedAt = FieldValue.serverTimestamp();
                tx.create(ref, docData);
              }
            }
          });
          return;
        }

        const batch = adminDb.batch();
        for (const op of ops) {
          const ref = adminDb.doc(op.relPath);
          if (op.kind === 'delete') {
            batch.delete(ref);
          } else {
            const docData: Record<string, unknown> = stripUndefinedDeep({ ...(op.data ?? {}) });
            if (op.withCreatedAt) docData.createdAt = FieldValue.serverTimestamp();
            if (op.withUpdatedAt) docData.updatedAt = FieldValue.serverTimestamp();
            batch.create(ref, docData);
          }
        }
        await batch.commit();
        return;
      } catch (err) {
        throw classifyAdminFirestoreError(err, ops[0]?.relPath);
      }
    }

    if (lockLease) {
      throw new FirestorePersistenceError({
        message: 'Distributed fenced mutations require the shared Admin Firestore client.',
        code: 'conflict',
        httpStatus: 409,
        path: `users/${authUser.uid}/distributionLocks/activeMutation`,
        retryable: false,
      });
    }

    if (!authUser.idToken) {
      throw new FirestorePersistenceError({
        message: 'Firebase ID token is required to commit schedule writes.',
        code: 'unauthenticated',
        httpStatus: 401,
        retryable: false,
      });
    }

    const writes = ops.map((op) => {
      if (op.kind === 'delete') {
        return { delete: `${this.baseDocPath}/${op.relPath}` };
      }
      const updateTransforms: Array<{ fieldPath: string; setToServerValue: 'REQUEST_TIME' }> = [];
      if (op.withCreatedAt) {
        updateTransforms.push({ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' });
      }
      if (op.withUpdatedAt) {
        updateTransforms.push({ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' });
      }
      return {
        update: {
          name: `${this.baseDocPath}/${op.relPath}`,
          fields: encodeFields(op.data ?? {}),
        },
        ...(updateTransforms.length > 0 ? { updateTransforms } : {}),
        currentDocument: { exists: false },
      };
    });

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseRestUrl}:commit`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authUser.idToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ writes }),
      });
    } catch (err) {
      throw new FirestorePersistenceError({
        message: `Firestore network failure during commit: ${err instanceof Error ? err.message : String(err)}`,
        code: 'transient_failure',
        httpStatus: 503,
        path: ops[0]?.relPath,
        retryable: true,
      });
    }

    if (!res.ok) {
      const txt = await res.text();
      throw classifyHttpFirestoreError(res.status, txt, ops[0]?.relPath);
    }
  }
}

export interface ReplacedTaskSnapshot {
  taskId: string;
  data: Record<string, unknown>;
}

export interface DistributionApplyProgress {
  revisionId: string;
  scheduleRevisionNumber: number;
  applyIdempotencyKey?: string;
  totalCreateBatches: number;
  completedCreateBatches: number;
  stagedTaskIds: string[];
  totalRetireBatches: number;
  completedRetireBatches: number;
  retiredTaskIds: string[];
  replacedTaskSnapshots: ReplacedTaskSnapshot[];
  activatedAtIso?: string;
  rolledBack?: boolean;
  rolledBackAtIso?: string;
  recoverable?: boolean;
  failedStage?: 'preflight' | 'stage_tasks' | 'retire_replaced' | 'activate_revision';
  failedBatchIndex?: number;
  lastError?: string;
  lastErrorCode?: string;
}

export type DistributionJobStatus =
  | 'queued'
  | 'running'
  | 'preview_ready'
  | 'applying'
  | 'apply_failed'
  | 'approved'
  | 'rolled_back'
  | 'failed';

export interface DistributionJobRecord {
  jobId: string;
  ownerId: string;
  revisionId: string;
  status: DistributionJobStatus;
  distributionMode: 'manual' | 'ai';
  horizon: 'today' | 'week' | 'month' | 'custom';
  unlimitedHorizon: boolean;
  maxHorizonDays?: number;
  horizonStatus?: DistributionEngineResult['horizonStatus'];
  safetyLimitReached?: boolean;
  idempotencyKey?: string;
  requestSnapshot: DistributionEngineRequest;
  result?: DistributionEngineResult;
  applyProgress?: DistributionApplyProgress;
  error?: string;
  errorCode?: string;
  createdAtIso: string;
  updatedAtIso: string;
  approvedAtIso?: string;
}

export interface DistributionJobStoreDiagnostics {
  durableMode: boolean;
  storageScope: 'firestore_admin' | 'configured_directory' | 'ephemeral_tmp' | 'in_memory';
  isEphemeralStorage: boolean;
  multiInstanceShared: boolean;
  concurrencyLockScope: 'distributed_firestore' | 'single_instance';
  singleInstanceRequired: boolean;
  staleLockTtlMs?: number;
  instanceId: string;
  bootTimestampIso: string;
  restartedWithPersistedJobs: boolean;
  metaManifestPresentOnBoot: boolean;
  persistedJobCountOnBoot: number;
  corruptFilesSkipped: number;
  corruptFileNames: string[];
  lastWriteAtIso?: string;
  writeErrorCount: number;
}

export interface DistributionJobStore {
  createJob(job: DistributionJobRecord): Promise<DistributionJobRecord>;
  getJob(uid: string, jobId: string): Promise<DistributionJobRecord | null>;
  getJobByRevisionId(uid: string, revisionId: string): Promise<DistributionJobRecord | null>;
  getJobByIdempotencyKey(uid: string, idempotencyKey: string): Promise<DistributionJobRecord | null>;
  getJobByApplyIdempotencyKey?(
    uid: string,
    applyIdempotencyKey: string
  ): Promise<DistributionJobRecord | null>;
  listJobs(uid: string, limit?: number): Promise<DistributionJobRecord[]>;
  updateJob(
    uid: string,
    jobId: string,
    patch: Partial<DistributionJobRecord>,
    lockLease?: DistributionLockLease
  ): Promise<DistributionJobRecord | null>;
  getDiagnostics?(): DistributionJobStoreDiagnostics;
}

const ENV_DISTRIBUTION_JOBS_DIR = process.env.PACEFLOW_DISTRIBUTION_JOBS_DIR?.trim() || '';
const DEFAULT_DISTRIBUTION_JOBS_DIR =
  ENV_DISTRIBUTION_JOBS_DIR || path.join(os.tmpdir(), 'paceflow-distribution-jobs');

interface StoreMetaManifest {
  schemaVersion: number;
  instanceId: string;
  createdAtIso: string;
  lastWriteAtIso?: string;
  jobCount: number;
}

export class DurableDistributionJobStore implements DistributionJobStore {
  private readonly dir?: string;
  private readonly storageScope: 'configured_directory' | 'ephemeral_tmp' | 'in_memory';
  private readonly isEphemeralStorage: boolean;
  private readonly jobs = new Map<string, DistributionJobRecord>();
  private readonly instanceId = `dstore_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  private readonly bootTimestampIso = new Date().toISOString();
  private restartedWithPersistedJobs = false;
  private metaManifestPresentOnBoot = false;
  private persistedJobCountOnBoot = 0;
  private corruptFilesSkipped = 0;
  private readonly corruptFileNames: string[] = [];
  private lastWriteAtIso?: string;
  private writeErrorCount = 0;

  constructor(options: { dir?: string; inMemoryOnly?: boolean } = {}) {
    if (options.inMemoryOnly) {
      this.dir = undefined;
      this.storageScope = 'in_memory';
      this.isEphemeralStorage = true;
    } else if (options.dir) {
      this.dir = options.dir;
      this.storageScope = 'configured_directory';
      this.isEphemeralStorage = false;
    } else {
      const envDir = process.env.PACEFLOW_DISTRIBUTION_JOBS_DIR?.trim() || '';
      this.dir = envDir || DEFAULT_DISTRIBUTION_JOBS_DIR;
      this.storageScope = envDir ? 'configured_directory' : 'ephemeral_tmp';
      this.isEphemeralStorage = !envDir;
    }

    if (this.storageScope === 'ephemeral_tmp' && process.env.NODE_ENV === 'production') {
      console.warn(
        '[DistributionStore] PACEFLOW_DISTRIBUTION_JOBS_DIR is not set; using ephemeral os.tmpdir() storage which resets across container recreations.'
      );
    }

    if (this.dir) {
      this.loadFromDisk();
    }
  }

  getDiagnostics(): DistributionJobStoreDiagnostics {
    return {
      durableMode: Boolean(this.dir),
      storageScope: this.storageScope,
      isEphemeralStorage: this.isEphemeralStorage,
      multiInstanceShared: false,
      concurrencyLockScope: 'single_instance',
      singleInstanceRequired: true,
      instanceId: this.instanceId,
      bootTimestampIso: this.bootTimestampIso,
      restartedWithPersistedJobs: this.restartedWithPersistedJobs,
      metaManifestPresentOnBoot: this.metaManifestPresentOnBoot,
      persistedJobCountOnBoot: this.persistedJobCountOnBoot,
      corruptFilesSkipped: this.corruptFilesSkipped,
      corruptFileNames: [...this.corruptFileNames],
      lastWriteAtIso: this.lastWriteAtIso,
      writeErrorCount: this.writeErrorCount,
    };
  }

  private fileFor(jobId: string): string {
    const baseDir = path.resolve(this.dir!);
    const safe = jobId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const resolved = path.resolve(baseDir, `${safe}.json`);
    if (!resolved.startsWith(baseDir + path.sep)) {
      throw new Error('Invalid job file path resolution.');
    }
    return resolved;
  }

  private metaFilePath(): string {
    return path.join(path.resolve(this.dir!), '.store-meta.json');
  }

  private loadFromDisk(): void {
    if (!this.dir) return;
    try {
      if (!fs.existsSync(this.dir)) return;

      const metaPath = this.metaFilePath();
      if (fs.existsSync(metaPath)) {
        try {
          const metaRaw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoreMetaManifest;
          if (metaRaw && typeof metaRaw.schemaVersion === 'number') {
            this.metaManifestPresentOnBoot = true;
            this.lastWriteAtIso = metaRaw.lastWriteAtIso;
          }
        } catch {
          this.corruptFilesSkipped++;
          if (this.corruptFileNames.length < 20) this.corruptFileNames.push('.store-meta.json');
        }
      }

      for (const file of fs.readdirSync(this.dir)) {
        if (!file.endsWith('.json') || file.startsWith('.')) continue;
        try {
          const raw = fs.readFileSync(path.join(this.dir, file), 'utf8');
          const parsed = JSON.parse(raw) as DistributionJobRecord;
          if (parsed?.jobId && parsed?.ownerId) {
            this.jobs.set(parsed.jobId, parsed);
          } else {
            this.corruptFilesSkipped++;
            if (this.corruptFileNames.length < 20) this.corruptFileNames.push(file);
          }
        } catch {
          this.corruptFilesSkipped++;
          if (this.corruptFileNames.length < 20) this.corruptFileNames.push(file);
        }
      }

      this.persistedJobCountOnBoot = this.jobs.size;
      this.restartedWithPersistedJobs =
        this.metaManifestPresentOnBoot || this.persistedJobCountOnBoot > 0;
    } catch {
      this.writeErrorCount++;
    }
  }

  private atomicWriteJson(targetPath: string, payload: unknown): void {
    const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
      try {
        fs.fsyncSync(fd);
      } catch {
        // fsync may be unsupported on some tmpfs/virtual mounts
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, targetPath);
  }

  private persist(job: DistributionJobRecord): void {
    if (!this.dir) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.atomicWriteJson(this.fileFor(job.jobId), job);
      const nowIso = new Date().toISOString();
      const meta: StoreMetaManifest = {
        schemaVersion: 1,
        instanceId: this.instanceId,
        createdAtIso: this.bootTimestampIso,
        lastWriteAtIso: nowIso,
        jobCount: this.jobs.size,
      };
      this.atomicWriteJson(this.metaFilePath(), meta);
      this.lastWriteAtIso = nowIso;
    } catch (err) {
      this.writeErrorCount++;
      throw err;
    }
  }

  async createJob(job: DistributionJobRecord): Promise<DistributionJobRecord> {
    const previous = this.jobs.get(job.jobId);
    this.jobs.set(job.jobId, job);
    try {
      this.persist(job);
      return job;
    } catch (err) {
      if (previous) this.jobs.set(job.jobId, previous);
      else this.jobs.delete(job.jobId);
      throw err;
    }
  }

  async getJob(uid: string, jobId: string): Promise<DistributionJobRecord | null> {
    const found = this.jobs.get(jobId);
    if (!found || found.ownerId !== uid) return null;
    return found;
  }

  async getJobByRevisionId(uid: string, revisionId: string): Promise<DistributionJobRecord | null> {
    for (const j of this.jobs.values()) {
      if (j.ownerId === uid && j.revisionId === revisionId) return j;
    }
    return null;
  }

  async getJobByIdempotencyKey(
    uid: string,
    idempotencyKey: string
  ): Promise<DistributionJobRecord | null> {
    const clean = idempotencyKey.trim();
    if (!clean) return null;
    const matches = Array.from(this.jobs.values())
      .filter((j) => j.ownerId === uid && j.idempotencyKey === clean)
      .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
    return matches[0] ?? null;
  }

  async getJobByApplyIdempotencyKey(
    uid: string,
    applyIdempotencyKey: string
  ): Promise<DistributionJobRecord | null> {
    const clean = applyIdempotencyKey.trim();
    if (!clean) return null;
    const matches = Array.from(this.jobs.values())
      .filter((j) => j.ownerId === uid && j.applyProgress?.applyIdempotencyKey === clean)
      .sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso));
    return matches[0] ?? null;
  }

  async listJobs(uid: string, limit = 25): Promise<DistributionJobRecord[]> {
    return Array.from(this.jobs.values())
      .filter((j) => j.ownerId === uid)
      .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso))
      .slice(0, Math.max(1, Math.min(100, limit)));
  }

  async updateJob(
    uid: string,
    jobId: string,
    patch: Partial<DistributionJobRecord>
  ): Promise<DistributionJobRecord | null> {
    const existing = this.jobs.get(jobId);
    if (!existing || existing.ownerId !== uid) return null;
    const updated: DistributionJobRecord = {
      ...existing,
      ...patch,
      jobId: existing.jobId,
      ownerId: existing.ownerId,
      updatedAtIso: new Date().toISOString(),
    };
    this.jobs.set(jobId, updated);
    try {
      this.persist(updated);
      return updated;
    } catch (err) {
      this.jobs.set(jobId, existing);
      throw err;
    }
  }
}

export function makeDeterministicRevisionId(seed: string): string {
  const hash = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 20);
  return `drev_${hash}`;
}

export function makeRollbackRevisionId(revisionId: string): string {
  return makeDeterministicRevisionId(`rollback:${revisionId}`);
}

export function makeDeterministicTaskId(revisionId: string, index: number): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${revisionId}:${index}`)
    .digest('hex')
    .slice(0, 20);
  return `dtsk_${hash}`;
}

function isProtectedTask(task: DistributionTaskInput & Record<string, unknown>): boolean {
  return Boolean(
    task.isDone ||
      task.status === 'done' ||
      task.status === 'cancelled' ||
      task.locked ||
      task.status === 'in_progress'
  );
}

const MAX_INLINE_FIRESTORE_JOB_BYTES = 750_000;
const FIRESTORE_JOB_CHUNK_CHARS = 450_000;
const FIRESTORE_JOB_CHUNK_READ_CONCURRENCY = 50;
const FIRESTORE_JOB_MAX_BATCH_OPS = 400;
const FIRESTORE_JOB_MAX_BATCH_BYTES = 4_500_000;
export const DEFAULT_DISTRIBUTION_LOCK_TTL_MS = 120_000;

interface ChunkedJobPayloadEnvelope {
  requestSnapshot: DistributionEngineRequest;
  result?: DistributionEngineResult;
  replacedTaskSnapshots: ReplacedTaskSnapshot[];
}

interface FirestoreJobDocShape extends Omit<DistributionJobRecord, 'requestSnapshot' | 'result'> {
  requestSnapshot?: DistributionEngineRequest;
  result?: DistributionEngineResult;
  applyIdempotencyKey?: string;
  snapshotStorage?: 'inline' | 'chunked';
  chunkCount?: number;
}

export class FirestoreDistributionJobStore implements DistributionJobStore {
  readonly db: Firestore;
  private readonly instanceId = `fdstore_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  private readonly bootTimestampIso = new Date().toISOString();
  private readonly lockTtlMs: number;
  private readonly chunkSizeChars: number;
  private readonly maxBatchOps: number;
  private readonly maxBatchBytes: number;
  private readonly nowFn: () => number;
  private lastWriteAtIso?: string;
  private writeErrorCount = 0;

  constructor(
    options: {
      db?: Firestore;
      lockTtlMs?: number;
      chunkSizeChars?: number;
      maxBatchOps?: number;
      maxBatchBytes?: number;
      nowFn?: () => number;
    } = {}
  ) {
    if (options.db) {
      this.db = options.db;
    } else {
      const cfg = getFirebaseAppletConfig();
      this.db = getFirestore(getFirebaseAdminApp(), cfg.firestoreDatabaseId);
    }
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.lockTtlMs = Math.max(5_000, options.lockTtlMs ?? DEFAULT_DISTRIBUTION_LOCK_TTL_MS);
    this.chunkSizeChars = Math.max(500, Math.floor(options.chunkSizeChars ?? FIRESTORE_JOB_CHUNK_CHARS));
    this.maxBatchOps = Math.min(490, Math.max(2, Math.floor(options.maxBatchOps ?? FIRESTORE_JOB_MAX_BATCH_OPS)));
    this.maxBatchBytes = Math.min(
      9_000_000,
      Math.max(50_000, Math.floor(options.maxBatchBytes ?? FIRESTORE_JOB_MAX_BATCH_BYTES))
    );
  }

  getDiagnostics(): DistributionJobStoreDiagnostics {
    return {
      durableMode: true,
      storageScope: 'firestore_admin',
      isEphemeralStorage: false,
      multiInstanceShared: true,
      concurrencyLockScope: 'distributed_firestore',
      singleInstanceRequired: false,
      staleLockTtlMs: this.lockTtlMs,
      instanceId: this.instanceId,
      bootTimestampIso: this.bootTimestampIso,
      restartedWithPersistedJobs: true,
      metaManifestPresentOnBoot: true,
      persistedJobCountOnBoot: 0,
      corruptFilesSkipped: 0,
      corruptFileNames: [],
      lastWriteAtIso: this.lastWriteAtIso,
      writeErrorCount: this.writeErrorCount,
    };
  }

  private jobDocRef(uid: string, jobId: string) {
    if (!isValidFirestoreDocId(uid) || !isValidFirestoreDocId(jobId)) {
      throw new FirestorePersistenceError({
        message: 'Invalid Firestore ownerId or jobId for distribution job storage.',
        code: 'validation_failed',
        httpStatus: 422,
        retryable: false,
      });
    }
    return this.db.doc(`users/${uid}/distributionJobs/${jobId}`);
  }

  private jobsCollectionRef(uid: string) {
    if (!isValidFirestoreDocId(uid)) {
      throw new FirestorePersistenceError({
        message: 'Invalid Firestore ownerId for distribution job query.',
        code: 'validation_failed',
        httpStatus: 422,
        retryable: false,
      });
    }
    return this.db.collection(`users/${uid}/distributionJobs`);
  }

  private async hydrateJobDoc(
    uid: string,
    raw: Record<string, unknown> | undefined
  ): Promise<DistributionJobRecord | null> {
    if (!raw) return null;
    if (raw.ownerId !== uid || typeof raw.jobId !== 'string') return null;

    const doc = raw as unknown as FirestoreJobDocShape;
    if (doc.snapshotStorage === 'chunked') {
      const rawChunkCount = Number(doc.chunkCount);
      if (!Number.isFinite(rawChunkCount) || rawChunkCount < 1) {
        throw new FirestorePersistenceError({
          message: `Invalid chunkCount (${String(doc.chunkCount)}) for distribution job ${doc.jobId}.`,
          code: 'transient_failure',
          httpStatus: 503,
          path: `users/${uid}/distributionJobs/${doc.jobId}`,
          retryable: true,
        });
      }
      const chunkCount = Math.floor(rawChunkCount);
      const chunksCol = this.jobDocRef(uid, doc.jobId).collection('chunks');
      const parts: string[] = [];
      for (let start = 0; start < chunkCount; start += FIRESTORE_JOB_CHUNK_READ_CONCURRENCY) {
        const end = Math.min(chunkCount, start + FIRESTORE_JOB_CHUNK_READ_CONCURRENCY);
        const chunkSnaps = await Promise.all(
          Array.from({ length: end - start }, (_, offset) =>
            chunksCol.doc(`chunk_${start + offset}`).get()
          )
        );
        for (const cs of chunkSnaps) {
          if (!cs.exists) {
            throw new FirestorePersistenceError({
              message: `Missing distribution job recovery chunk for job ${doc.jobId}.`,
              code: 'transient_failure',
              httpStatus: 503,
              path: `users/${uid}/distributionJobs/${doc.jobId}`,
              retryable: true,
            });
          }
          parts.push(String(cs.data()?.payload || ''));
        }
      }
      let parsed: ChunkedJobPayloadEnvelope;
      try {
        parsed = JSON.parse(parts.join('')) as ChunkedJobPayloadEnvelope;
      } catch {
        throw new FirestorePersistenceError({
          message: `Corrupt chunked payload for distribution job ${doc.jobId}.`,
          code: 'transient_failure',
          httpStatus: 503,
          path: `users/${uid}/distributionJobs/${doc.jobId}`,
          retryable: true,
        });
      }
      return {
        ...(doc as unknown as DistributionJobRecord),
        requestSnapshot: parsed.requestSnapshot,
        ...(parsed.result ? { result: parsed.result } : {}),
        ...(doc.applyProgress
          ? {
              applyProgress: {
                ...doc.applyProgress,
                replacedTaskSnapshots: parsed.replacedTaskSnapshots ?? [],
              },
            }
          : {}),
      };
    }

    return doc as unknown as DistributionJobRecord;
  }

  private async assertLeaseInTransaction(
    tx: Transaction,
    uid: string,
    lease: DistributionLockLease
  ): Promise<void> {
    if (
      lease.scope !== 'distributed_firestore' ||
      lease.ownerId !== uid ||
      !Number.isFinite(lease.fencingToken)
    ) {
      throw new FirestorePersistenceError({
        message: 'A valid distributed lock lease is required for fenced job updates.',
        code: 'conflict',
        httpStatus: 409,
        path: `users/${uid}/distributionLocks/activeMutation`,
        retryable: false,
      });
    }

    const lockRef = this.db.doc(`users/${uid}/distributionLocks/activeMutation`);
    const lockSnap = await tx.get(lockRef);
    const lockData = lockSnap.exists
      ? (lockSnap.data() as Record<string, unknown> | undefined)
      : undefined;
    const expiresAtMs = Number(lockData?.expiresAtMs);
    if (
      !lockData ||
      lockData.released === true ||
      lockData.lockId !== lease.lockId ||
      lockData.ownerId !== lease.ownerId ||
      lockData.instanceId !== lease.instanceId ||
      Number(lockData.fencingToken) !== lease.fencingToken ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= this.nowFn()
    ) {
      throw new FirestorePersistenceError({
        message: 'Distributed job update lock expired or was superseded before commit.',
        code: 'conflict',
        httpStatus: 409,
        path: lockRef.path,
        retryable: true,
      });
    }
  }

  private async writeJobRecord(
    uid: string,
    job: DistributionJobRecord,
    lockLease?: DistributionLockLease
  ): Promise<DistributionJobRecord> {
    const ref = this.jobDocRef(uid, job.jobId);
    const cleaned = stripUndefinedDeep<DistributionJobRecord>({
      ...job,
      ownerId: uid,
    });
    const topApplyKey = cleaned.applyProgress?.applyIdempotencyKey;
    const inlineDoc: FirestoreJobDocShape = stripUndefinedDeep({
      ...cleaned,
      ...(topApplyKey ? { applyIdempotencyKey: topApplyKey } : {}),
      snapshotStorage: 'inline' as const,
      chunkCount: 0,
    });

    const inlineSize = Buffer.byteLength(JSON.stringify(inlineDoc), 'utf8');
    try {
      if (inlineSize <= MAX_INLINE_FIRESTORE_JOB_BYTES) {
        if (lockLease) {
          await this.db.runTransaction(async (tx) => {
            await this.assertLeaseInTransaction(tx, uid, lockLease);
            tx.set(ref, inlineDoc);
          });
        } else {
          await ref.set(inlineDoc);
        }
      } else {
        const envelope: ChunkedJobPayloadEnvelope = {
          requestSnapshot: cleaned.requestSnapshot,
          ...(cleaned.result ? { result: cleaned.result } : {}),
          replacedTaskSnapshots: cleaned.applyProgress?.replacedTaskSnapshots ?? [],
        };
        const serialized = JSON.stringify(envelope);
        const chunks: string[] = [];
        for (let offset = 0; offset < serialized.length; offset += this.chunkSizeChars) {
          chunks.push(serialized.slice(offset, offset + this.chunkSizeChars));
        }

        const lightweightDoc: FirestoreJobDocShape = stripUndefinedDeep({
          ...cleaned,
          requestSnapshot: {
            horizon: cleaned.requestSnapshot.horizon,
            mode: cleaned.requestSnapshot.mode,
            distributionMode: cleaned.requestSnapshot.distributionMode,
            todayDate: cleaned.requestSnapshot.todayDate,
            monthKey: cleaned.requestSnapshot.monthKey,
            datesToPlan: cleaned.requestSnapshot.datesToPlan,
            timeZone: cleaned.requestSnapshot.timeZone,
            targets: [],
            existingTasks: [],
            unlimitedHorizon: cleaned.requestSnapshot.unlimitedHorizon,
            maxHorizonDays: cleaned.requestSnapshot.maxHorizonDays,
          },
          result: undefined,
          ...(cleaned.applyProgress
            ? {
                applyProgress: {
                  ...cleaned.applyProgress,
                  replacedTaskSnapshots: [],
                },
              }
            : {}),
          ...(topApplyKey ? { applyIdempotencyKey: topApplyKey } : {}),
          snapshotStorage: 'chunked' as const,
          chunkCount: chunks.length,
        });

        const parentBytes = Buffer.byteLength(JSON.stringify(lightweightDoc), 'utf8');
        type ChunkWriteItem = { idx: number; docData: Record<string, unknown>; bytes: number };
        const chunkBatches: Array<{ items: ChunkWriteItem[]; includeParent: boolean }> = [];
        let currentItems: ChunkWriteItem[] = [];
        let currentBytes = 0;

        for (let idx = 0; idx < chunks.length; idx++) {
          const docData = {
            ownerId: uid,
            jobId: cleaned.jobId,
            chunkIndex: idx,
            payload: chunks[idx],
            updatedAtIso: cleaned.updatedAtIso,
          };
          const itemBytes = Buffer.byteLength(JSON.stringify(docData), 'utf8');
          if (
            currentItems.length > 0 &&
            (currentItems.length >= this.maxBatchOps ||
              currentBytes + itemBytes > this.maxBatchBytes)
          ) {
            chunkBatches.push({ items: currentItems, includeParent: false });
            currentItems = [];
            currentBytes = 0;
          }
          currentItems.push({ idx, docData, bytes: itemBytes });
          currentBytes += itemBytes;
        }

        if (
          currentItems.length > 0 &&
          currentItems.length + 1 <= this.maxBatchOps &&
          currentBytes + parentBytes <= this.maxBatchBytes
        ) {
          chunkBatches.push({ items: currentItems, includeParent: true });
        } else {
          if (currentItems.length > 0) {
            chunkBatches.push({ items: currentItems, includeParent: false });
          }
          chunkBatches.push({ items: [], includeParent: true });
        }

        const chunksCol = ref.collection('chunks');
        for (const chunkBatch of chunkBatches) {
          if (lockLease) {
            await this.db.runTransaction(async (tx) => {
              await this.assertLeaseInTransaction(tx, uid, lockLease);
              for (const item of chunkBatch.items) {
                tx.set(chunksCol.doc(`chunk_${item.idx}`), item.docData);
              }
              if (chunkBatch.includeParent) {
                tx.set(ref, lightweightDoc);
              }
            });
          } else {
            const batch = this.db.batch();
            for (const item of chunkBatch.items) {
              batch.set(chunksCol.doc(`chunk_${item.idx}`), item.docData);
            }
            if (chunkBatch.includeParent) {
              batch.set(ref, lightweightDoc);
            }
            await batch.commit();
          }
        }
      }
      this.lastWriteAtIso = new Date().toISOString();
      return cleaned;
    } catch (err) {
      this.writeErrorCount++;
      throw classifyAdminFirestoreError(err, `users/${uid}/distributionJobs/${job.jobId}`);
    }
  }

  async createJob(job: DistributionJobRecord): Promise<DistributionJobRecord> {
    return this.writeJobRecord(job.ownerId, job);
  }

  async getJob(uid: string, jobId: string): Promise<DistributionJobRecord | null> {
    if (!isValidFirestoreDocId(uid) || !isValidFirestoreDocId(jobId)) return null;
    try {
      const snap = await this.jobDocRef(uid, jobId).get();
      if (!snap.exists) return null;
      return await this.hydrateJobDoc(uid, snap.data());
    } catch (err) {
      throw classifyAdminFirestoreError(err, `users/${uid}/distributionJobs/${jobId}`);
    }
  }

  async getJobByRevisionId(uid: string, revisionId: string): Promise<DistributionJobRecord | null> {
    if (!isValidFirestoreDocId(uid) || !revisionId.trim()) return null;
    try {
      const snap = await this.jobsCollectionRef(uid)
        .where('revisionId', '==', revisionId.trim())
        .limit(1)
        .get();
      if (snap.empty) return null;
      return await this.hydrateJobDoc(uid, snap.docs[0].data());
    } catch (err) {
      throw classifyAdminFirestoreError(err, `users/${uid}/distributionJobs`);
    }
  }

  async getJobByIdempotencyKey(
    uid: string,
    idempotencyKey: string
  ): Promise<DistributionJobRecord | null> {
    const clean = idempotencyKey.trim();
    if (!clean || !isValidFirestoreDocId(uid)) return null;
    try {
      const snap = await this.jobsCollectionRef(uid)
        .where('idempotencyKey', '==', clean)
        .get();
      if (snap.empty) return null;
      const hydrated = (
        await Promise.all(snap.docs.map((d) => this.hydrateJobDoc(uid, d.data())))
      )
        .filter((j): j is DistributionJobRecord => Boolean(j))
        .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
      return hydrated[0] ?? null;
    } catch (err) {
      throw classifyAdminFirestoreError(err, `users/${uid}/distributionJobs`);
    }
  }

  async getJobByApplyIdempotencyKey(
    uid: string,
    applyIdempotencyKey: string
  ): Promise<DistributionJobRecord | null> {
    const clean = applyIdempotencyKey.trim();
    if (!clean || !isValidFirestoreDocId(uid)) return null;
    try {
      const snap = await this.jobsCollectionRef(uid)
        .where('applyIdempotencyKey', '==', clean)
        .get();
      if (snap.empty) return null;
      const hydrated = (
        await Promise.all(snap.docs.map((d) => this.hydrateJobDoc(uid, d.data())))
      )
        .filter((j): j is DistributionJobRecord => Boolean(j))
        .sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso));
      return hydrated[0] ?? null;
    } catch (err) {
      throw classifyAdminFirestoreError(err, `users/${uid}/distributionJobs`);
    }
  }

  async listJobs(uid: string, limit = 25): Promise<DistributionJobRecord[]> {
    if (!isValidFirestoreDocId(uid)) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.round(limit) || 25));
    try {
      const snap = await this.jobsCollectionRef(uid)
        .where('ownerId', '==', uid)
        .get();
      const hydrated = (
        await Promise.all(snap.docs.map((d) => this.hydrateJobDoc(uid, d.data())))
      )
        .filter((j): j is DistributionJobRecord => Boolean(j))
        .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso))
        .slice(0, safeLimit);
      return hydrated;
    } catch (err) {
      throw classifyAdminFirestoreError(err, `users/${uid}/distributionJobs`);
    }
  }

  async updateJob(
    uid: string,
    jobId: string,
    patch: Partial<DistributionJobRecord>,
    lockLease?: DistributionLockLease
  ): Promise<DistributionJobRecord | null> {
    const existing = await this.getJob(uid, jobId);
    if (!existing || existing.ownerId !== uid) return null;
    const updated: DistributionJobRecord = {
      ...existing,
      ...patch,
      jobId: existing.jobId,
      ownerId: existing.ownerId,
      createdAtIso: existing.createdAtIso,
      updatedAtIso: new Date().toISOString(),
    };
    return this.writeJobRecord(uid, updated, lockLease);
  }
}

export interface DistributionLockLease {
  lockId: string;
  ownerId: string;
  instanceId: string;
  operation: 'apply' | 'rollback';
  jobId: string;
  revisionId: string;
  acquiredAtIso: string;
  expiresAtMs: number;
  leaseDurationMs: number;
  recoveredStaleLock: boolean;
  scope: 'distributed_firestore' | 'single_instance';
  fencingToken?: number;
  lastRenewedAtIso?: string;
  renewalCount?: number;
}

export interface DistributionLockManager {
  readonly scope: 'distributed_firestore' | 'single_instance';
  readonly instanceId: string;
  acquireLock(params: {
    uid: string;
    operation: 'apply' | 'rollback';
    jobId: string;
    revisionId: string;
    leaseDurationMs?: number;
  }): Promise<DistributionLockLease>;
  renewLock?(lease: DistributionLockLease, leaseDurationMs?: number): Promise<DistributionLockLease>;
  assertLockActive?(lease: DistributionLockLease): Promise<void>;
  getNowMs?(): number;
  releaseLock(lease: DistributionLockLease): Promise<void>;
}

export class InProcessDistributionLockManager implements DistributionLockManager {
  readonly scope = 'single_instance' as const;
  readonly instanceId: string;
  private readonly locks = new Map<string, DistributionLockLease>();
  private readonly fencingCounters = new Map<string, number>();
  private readonly nowFn: () => number;

  constructor(options: { instanceId?: string; nowFn?: () => number } = {}) {
    this.instanceId =
      options.instanceId ?? `inst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  getNowMs(): number {
    return this.nowFn();
  }

  async acquireLock(params: {
    uid: string;
    operation: 'apply' | 'rollback';
    jobId: string;
    revisionId: string;
    leaseDurationMs?: number;
  }): Promise<DistributionLockLease> {
    const nowMs = this.nowFn();
    const ttl = Math.max(1_000, params.leaseDurationMs ?? DEFAULT_DISTRIBUTION_LOCK_TTL_MS);
    const existing = this.locks.get(params.uid);
    let recoveredStaleLock = false;
    if (existing) {
      if (existing.expiresAtMs > nowMs) {
        throw new FirestorePersistenceError({
          message: 'Another schedule application or rollback is already in progress for this user.',
          code: 'conflict',
          httpStatus: 409,
          retryable: true,
        });
      }
      recoveredStaleLock = true;
    }

    const nextFence = (this.fencingCounters.get(params.uid) ?? 0) + 1;
    this.fencingCounters.set(params.uid, nextFence);

    const lease: DistributionLockLease = {
      lockId: `dlock_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      ownerId: params.uid,
      instanceId: this.instanceId,
      operation: params.operation,
      jobId: params.jobId,
      revisionId: params.revisionId,
      acquiredAtIso: new Date(nowMs).toISOString(),
      expiresAtMs: nowMs + ttl,
      leaseDurationMs: ttl,
      recoveredStaleLock,
      scope: 'single_instance',
      fencingToken: nextFence,
      renewalCount: 0,
    };
    this.locks.set(params.uid, { ...lease });
    return lease;
  }

  async renewLock(
    lease: DistributionLockLease,
    leaseDurationMs?: number
  ): Promise<DistributionLockLease> {
    const nowMs = this.nowFn();
    const current = this.locks.get(lease.ownerId);
    if (
      !current ||
      current.lockId !== lease.lockId ||
      current.ownerId !== lease.ownerId ||
      current.instanceId !== this.instanceId ||
      (lease.fencingToken !== undefined && current.fencingToken !== lease.fencingToken) ||
      current.expiresAtMs <= nowMs
    ) {
      throw new FirestorePersistenceError({
        message: 'Cannot renew expired or superseded schedule mutation lock.',
        code: 'conflict',
        httpStatus: 409,
        retryable: true,
      });
    }

    const ttl = Math.max(1_000, leaseDurationMs ?? current.leaseDurationMs);
    const nextExpiresAtMs = nowMs + ttl;
    const lastRenewedAtIso = new Date(nowMs).toISOString();
    const renewalCount = (current.renewalCount ?? 0) + 1;

    current.expiresAtMs = nextExpiresAtMs;
    current.leaseDurationMs = ttl;
    current.lastRenewedAtIso = lastRenewedAtIso;
    current.renewalCount = renewalCount;

    lease.expiresAtMs = nextExpiresAtMs;
    lease.leaseDurationMs = ttl;
    lease.lastRenewedAtIso = lastRenewedAtIso;
    lease.renewalCount = renewalCount;

    return lease;
  }

  async assertLockActive(lease: DistributionLockLease): Promise<void> {
    const nowMs = this.nowFn();
    const current = this.locks.get(lease.ownerId);
    if (
      !current ||
      current.lockId !== lease.lockId ||
      current.ownerId !== lease.ownerId ||
      current.instanceId !== this.instanceId ||
      (lease.fencingToken !== undefined && current.fencingToken !== lease.fencingToken) ||
      current.expiresAtMs <= nowMs
    ) {
      throw new FirestorePersistenceError({
        message: 'Schedule mutation lock expired or was superseded.',
        code: 'conflict',
        httpStatus: 409,
        retryable: true,
      });
    }
  }

  async releaseLock(lease: DistributionLockLease): Promise<void> {
    const current = this.locks.get(lease.ownerId);
    if (
      current &&
      current.lockId === lease.lockId &&
      current.instanceId === this.instanceId &&
      (lease.fencingToken === undefined || current.fencingToken === lease.fencingToken)
    ) {
      this.locks.delete(lease.ownerId);
    }
  }
}

export class FirestoreDistributionLockManager implements DistributionLockManager {
  readonly scope = 'distributed_firestore' as const;
  readonly instanceId: string;
  readonly db: Firestore;
  private readonly defaultLeaseDurationMs: number;
  private readonly nowFn: () => number;

  constructor(
    options: {
      db?: Firestore;
      instanceId?: string;
      leaseDurationMs?: number;
      nowFn?: () => number;
    } = {}
  ) {
    if (options.db) {
      this.db = options.db;
    } else {
      const cfg = getFirebaseAppletConfig();
      this.db = getFirestore(getFirebaseAdminApp(), cfg.firestoreDatabaseId);
    }
    this.instanceId =
      options.instanceId ?? `inst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.defaultLeaseDurationMs = Math.max(
      1_000,
      options.leaseDurationMs ?? DEFAULT_DISTRIBUTION_LOCK_TTL_MS
    );
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  getNowMs(): number {
    return this.nowFn();
  }

  private lockDocRef(uid: string) {
    if (!isValidFirestoreDocId(uid)) {
      throw new FirestorePersistenceError({
        message: 'Invalid ownerId for distributed lock acquisition.',
        code: 'validation_failed',
        httpStatus: 422,
        retryable: false,
      });
    }
    return this.db.doc(`users/${uid}/distributionLocks/activeMutation`);
  }

  async acquireLock(params: {
    uid: string;
    operation: 'apply' | 'rollback';
    jobId: string;
    revisionId: string;
    leaseDurationMs?: number;
  }): Promise<DistributionLockLease> {
    const lockRef = this.lockDocRef(params.uid);
    const leaseDurationMs = Math.max(1_000, params.leaseDurationMs ?? this.defaultLeaseDurationMs);
    const lockId = `dlock_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

    try {
      return await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(lockRef);
        const nowMs = this.nowFn();
        const existing = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined;
        let recoveredStaleLock = false;

        if (existing && existing.released !== true) {
          const existingExpiresMs = Number(existing.expiresAtMs);
          if (Number.isFinite(existingExpiresMs) && existingExpiresMs > nowMs) {
            throw new FirestorePersistenceError({
              message:
                'Another schedule application or rollback is already in progress for this user.',
              code: 'conflict',
              httpStatus: 409,
              path: lockRef.path,
              retryable: true,
            });
          }
          recoveredStaleLock = true;
        }

        const prevFence = Number(existing?.fencingToken);
        const fencingToken = Number.isFinite(prevFence) && prevFence >= 0 ? Math.floor(prevFence) + 1 : 1;

        const lease: DistributionLockLease = {
          lockId,
          ownerId: params.uid,
          instanceId: this.instanceId,
          operation: params.operation,
          jobId: params.jobId,
          revisionId: params.revisionId,
          acquiredAtIso: new Date(nowMs).toISOString(),
          expiresAtMs: nowMs + leaseDurationMs,
          leaseDurationMs,
          recoveredStaleLock,
          scope: 'distributed_firestore',
          fencingToken,
          renewalCount: 0,
        };

        tx.set(
          lockRef,
          stripUndefinedDeep({
            ...lease,
            acquiredAtMs: nowMs,
            released: false,
            ...(recoveredStaleLock && existing
              ? {
                  previousLockId: String(existing.lockId || ''),
                  previousInstanceId: String(existing.instanceId || ''),
                  staleRecoveredAtIso: lease.acquiredAtIso,
                }
              : {}),
          })
        );
        return lease;
      });
    } catch (err) {
      throw classifyAdminFirestoreError(err, lockRef.path);
    }
  }

  async renewLock(
    lease: DistributionLockLease,
    leaseDurationMs?: number
  ): Promise<DistributionLockLease> {
    const lockRef = this.lockDocRef(lease.ownerId);
    const ttl = Math.max(1_000, leaseDurationMs ?? lease.leaseDurationMs ?? this.defaultLeaseDurationMs);
    try {
      return await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(lockRef);
        const data = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined;
        const nowMs = this.nowFn();
        const existingExpiresMs = Number(data?.expiresAtMs);
        if (
          !snap.exists ||
          !data ||
          data.released === true ||
          data.lockId !== lease.lockId ||
          data.ownerId !== lease.ownerId ||
          data.instanceId !== this.instanceId ||
          (lease.fencingToken !== undefined &&
            data.fencingToken !== undefined &&
            Number(data.fencingToken) !== lease.fencingToken) ||
          !Number.isFinite(existingExpiresMs) ||
          existingExpiresMs <= nowMs
        ) {
          throw new FirestorePersistenceError({
            message:
              'Cannot renew expired or superseded distributed schedule mutation lock.',
            code: 'conflict',
            httpStatus: 409,
            path: lockRef.path,
            retryable: true,
          });
        }

        const nextExpiresAtMs = nowMs + ttl;
        const lastRenewedAtIso = new Date(nowMs).toISOString();
        const renewalCount = (Number(data.renewalCount) || 0) + 1;

        tx.set(
          lockRef,
          stripUndefinedDeep({
            ...data,
            expiresAtMs: nextExpiresAtMs,
            leaseDurationMs: ttl,
            lastRenewedAtIso,
            renewalCount,
          })
        );

        lease.expiresAtMs = nextExpiresAtMs;
        lease.leaseDurationMs = ttl;
        lease.lastRenewedAtIso = lastRenewedAtIso;
        lease.renewalCount = renewalCount;
        return lease;
      });
    } catch (err) {
      throw classifyAdminFirestoreError(err, lockRef.path);
    }
  }

  async assertLockActive(lease: DistributionLockLease): Promise<void> {
    const lockRef = this.lockDocRef(lease.ownerId);
    try {
      const snap = await lockRef.get();
      const data = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined;
      const nowMs = this.nowFn();
      const existingExpiresMs = Number(data?.expiresAtMs);
      if (
        !snap.exists ||
        !data ||
        data.released === true ||
        data.lockId !== lease.lockId ||
        data.ownerId !== lease.ownerId ||
        data.instanceId !== this.instanceId ||
        (lease.fencingToken !== undefined &&
          data.fencingToken !== undefined &&
          Number(data.fencingToken) !== lease.fencingToken) ||
        !Number.isFinite(existingExpiresMs) ||
        existingExpiresMs <= nowMs
      ) {
        throw new FirestorePersistenceError({
          message:
            'Distributed schedule mutation lock expired or was superseded by another instance.',
          code: 'conflict',
          httpStatus: 409,
          path: lockRef.path,
          retryable: true,
        });
      }
    } catch (err) {
      throw classifyAdminFirestoreError(err, lockRef.path);
    }
  }

  async releaseLock(lease: DistributionLockLease): Promise<void> {
    const lockRef = this.lockDocRef(lease.ownerId);
    try {
      await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(lockRef);
        if (!snap.exists) return;
        const data = snap.data() as Record<string, unknown> | undefined;
        // Fencing check: never delete another instance's lock after lease expiration
        if (
          !data ||
          data.lockId !== lease.lockId ||
          data.ownerId !== lease.ownerId ||
          data.instanceId !== this.instanceId ||
          (lease.fencingToken !== undefined &&
            data.fencingToken !== undefined &&
            Number(data.fencingToken) !== lease.fencingToken)
        ) {
          return;
        }
        // Retain the released record so the next acquisition can advance the
        // fencing token instead of resetting it to 1.
        tx.set(
          lockRef,
          stripUndefinedDeep({
            ...data,
            released: true,
            releasedAtIso: new Date(this.nowFn()).toISOString(),
          })
        );
      });
    } catch {
      // Non-fatal on cleanup; TTL guarantees automatic expiration if network blips
    }
  }
}

export function createDefaultDistributionPersistence(options: { adminDb?: Firestore } = {}): {
  store: DistributionJobStore;
  lockManager: DistributionLockManager;
  client: DistributionFirestoreClient;
} {
  if (options.adminDb || isFirebaseAdminFirestoreEnabled()) {
    const cfg = getFirebaseAppletConfig();
    const db = options.adminDb ?? getFirestore(getFirebaseAdminApp(), cfg.firestoreDatabaseId);
    return {
      store: new FirestoreDistributionJobStore({ db }),
      lockManager: new FirestoreDistributionLockManager({ db }),
      client: new ProductionDistributionFirestoreClient({ adminDb: db }),
    };
  }
  return {
    store: new DurableDistributionJobStore(),
    lockManager: new InProcessDistributionLockManager(),
    client: new ProductionDistributionFirestoreClient(),
  };
}

export function isMultiInstanceDeclaredByEnv(): boolean {
  if (process.env.PACEFLOW_MULTI_INSTANCE?.trim().toLowerCase() === 'true') return true;
  const maxInstances = Number(process.env.PACEFLOW_MAX_INSTANCES || 0);
  return Number.isFinite(maxInstances) && maxInstances > 1;
}

export function assertDistributionTopologySafe(params: {
  store: DistributionJobStore;
  lockManager: DistributionLockManager;
}): void {
  const multiInstanceDeclared = isMultiInstanceDeclaredByEnv();
  const diag = params.store.getDiagnostics?.();
  const isDistributed =
    params.lockManager.scope === 'distributed_firestore' &&
    Boolean(diag?.multiInstanceShared);

  if (multiInstanceDeclared && !isDistributed) {
    throw new FirestorePersistenceError({
      message:
        'Multi-instance deployment is blocked because shared Firestore job persistence and distributed locking are not active. Configure single-instance deployment (max-instances=1) or enable Firebase Admin Firestore persistence.',
      code: 'conflict',
      httpStatus: 503,
      retryable: false,
    });
  }
}

const defaultInProcessLockManager = new InProcessDistributionLockManager();

function createLockHeartbeatController(params: {
  lockManager: DistributionLockManager;
  lease: DistributionLockLease;
}) {
  const { lockManager, lease } = params;
  let stopped = false;
  let lockLostError: FirestorePersistenceError | null = null;
  let inFlightRenewal: Promise<void> | null = null;

  const getNowMs = () => (lockManager.getNowMs ? lockManager.getNowMs() : Date.now());

  const runRenewal = (): Promise<void> => {
    if (stopped || lockLostError || !lockManager.renewLock) return Promise.resolve();
    if (inFlightRenewal) return inFlightRenewal;
    inFlightRenewal = (async () => {
      try {
        await lockManager.renewLock!(lease);
      } catch (err) {
        if (err instanceof FirestorePersistenceError && err.code === 'conflict') {
          lockLostError = err;
        }
      } finally {
        inFlightRenewal = null;
      }
    })();
    return inFlightRenewal;
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  if (typeof lockManager.renewLock === 'function') {
    const intervalMs = Math.max(20, Math.floor(lease.leaseDurationMs / 3));
    timer = setInterval(() => {
      if (stopped || lockLostError) {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        return;
      }
      void runRenewal();
    }, intervalMs);
    timer.unref?.();
  }

  const assertActiveOrThrow = async (): Promise<void> => {
    if (inFlightRenewal) {
      await inFlightRenewal;
    }
    if (lockLostError) {
      throw lockLostError;
    }
    if (lockManager.assertLockActive) {
      try {
        await lockManager.assertLockActive(lease);
      } catch (err) {
        if (err instanceof FirestorePersistenceError && err.code === 'conflict') {
          lockLostError = err;
        }
        throw err;
      }
    }
  };

  const assertAndRenewBeforeMutation = async (): Promise<void> => {
    await assertActiveOrThrow();
    if (typeof lockManager.renewLock === 'function') {
      const remainingMs = lease.expiresAtMs - getNowMs();
      if (remainingMs <= Math.ceil(lease.leaseDurationMs * 0.5)) {
        try {
          await lockManager.renewLock(lease);
        } catch (err) {
          if (err instanceof FirestorePersistenceError && err.code === 'conflict') {
            lockLostError = err;
          }
          throw err;
        }
      }
    }
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (inFlightRenewal) {
      await inFlightRenewal.catch(() => undefined);
    }
  };

  return {
    assertActiveOrThrow,
    assertAndRenewBeforeMutation,
    isLockLost: () => Boolean(lockLostError),
    stop,
  };
}

async function restoreReplacedSnapshots(params: {
  authUser: AuthenticatedFirebaseUser;
  client: DistributionFirestoreClient;
  validTargetIds: ReadonlySet<string>;
  snapshots: ReplacedTaskSnapshot[];
  retiredSet: Set<string>;
  liveById: Map<string, DistributionTaskInput & Record<string, unknown>>;
  beforeBatch?: () => Promise<void>;
  lockLease?: DistributionLockLease;
}): Promise<string[]> {
  const { authUser, client, validTargetIds, snapshots, retiredSet, liveById, beforeBatch, lockLease } = params;
  const toRestore = snapshots.filter(
    (snap) => retiredSet.has(snap.taskId) && !liveById.has(snap.taskId)
  );
  if (toRestore.length === 0) return [];

  const restoreOps: Array<{ taskId: string; op: BatchWriteOperation }> = [];
  for (const snap of toRestore) {
    const restoreData = sanitizeTaskSnapshotForRestore({
      raw: snap.data,
      ownerId: authUser.uid,
      validTargetIds,
    });
    const val = validateTaskDocForFirestoreRules({
      taskId: snap.taskId,
      data: restoreData,
      expectedOwnerId: authUser.uid,
      validTargetIds,
    });
    if (!val.valid) {
      throw new FirestorePersistenceError({
        message: `Cannot restore replaced task snapshot ${snap.taskId}: ${val.errors.join(' ')}`,
        code: 'validation_failed',
        httpStatus: 422,
        path: `users/${authUser.uid}/tasks/${snap.taskId}`,
        retryable: false,
      });
    }
    const targetId = String(restoreData.targetId || 'general');
    restoreOps.push({
      taskId: snap.taskId,
      op: {
        kind: 'create',
        collection: 'tasks',
        docId: snap.taskId,
        relPath: `users/${authUser.uid}/tasks/${snap.taskId}`,
        data: restoreData,
        ruleLookups: computeTaskCreateRuleLookups(targetId),
        withCreatedAt: true,
        withUpdatedAt: true,
      },
    });
  }

  const restoredIds: string[] = [];
  const restoreBatches = chunkBatchOpsByLookupBudget(
    restoreOps.map((r) => r.op),
    FIRESTORE_SAFE_BATCH_LOOKUPS,
    400
  );
  for (const batch of restoreBatches) {
    if (beforeBatch) {
      await beforeBatch();
    }
    await client.commitBatch(authUser, batch, lockLease);
    for (const op of batch) {
      retiredSet.delete(op.docId);
      restoredIds.push(op.docId);
    }
  }
  return restoredIds;
}

async function deleteStagedTaskIds(params: {
  authUser: AuthenticatedFirebaseUser;
  client: DistributionFirestoreClient;
  stagedSet: Set<string>;
  liveById?: Map<string, DistributionTaskInput & Record<string, unknown>>;
  beforeBatch?: () => Promise<void>;
  lockLease?: DistributionLockLease;
}): Promise<string[]> {
  const { authUser, client, stagedSet, liveById, beforeBatch, lockLease } = params;
  const idsToDelete = Array.from(stagedSet).filter((tid) => {
    if (!liveById) return true;
    const live = liveById.get(tid);
    return Boolean(live && !isProtectedTask(live));
  });
  if (idsToDelete.length === 0) return [];

  const deleteOps: BatchWriteOperation[] = idsToDelete.map((tid) => ({
    kind: 'delete',
    collection: 'tasks',
    docId: tid,
    relPath: `users/${authUser.uid}/tasks/${tid}`,
    ruleLookups: 1,
  }));
  const deletedIds: string[] = [];
  const batches = chunkBatchOpsByLookupBudget(deleteOps, FIRESTORE_SAFE_BATCH_LOOKUPS, 400);
  for (const batch of batches) {
    if (beforeBatch) {
      await beforeBatch();
    }
    await client.commitBatch(authUser, batch, lockLease);
    for (const op of batch) {
      stagedSet.delete(op.docId);
      deletedIds.push(op.docId);
    }
  }
  return deletedIds;
}

export interface ApplyRevisionOptions {
  applyIdempotencyKey?: string;
  revisionTag?: string;
  triggerReason?: string;
  rollbackOnFailure?: boolean;
  onAfterActivate?: (event: {
    authUser: AuthenticatedFirebaseUser;
    job: DistributionJobRecord;
    revisionId: string;
    createdTaskIds: string[];
    retiredTaskIds: string[];
  }) => Promise<void> | void;
}

export interface ApplyRevisionOutcome {
  ok: boolean;
  idempotent: boolean;
  alreadyApplied: boolean;
  recoveredFromPartialFailure: boolean;
  revisionId: string;
  scheduleRevisionNumber: number;
  createdTaskIds: string[];
  skippedExistingTaskIds: string[];
  retiredTaskIds: string[];
  preservedProtectedTaskCount: number;
  job: DistributionJobRecord;
  error?: {
    code: FirestorePersistenceError['code'];
    message: string;
    httpStatus: number;
    path?: string;
    retryable: boolean;
    rolledBack: boolean;
    failedStage?: 'preflight' | 'stage_tasks' | 'retire_replaced' | 'activate_revision';
    failedBatchIndex?: number;
  };
}

export async function applyDistributionRevision(params: {
  authUser: AuthenticatedFirebaseUser;
  job: DistributionJobRecord;
  store: DistributionJobStore;
  client: DistributionFirestoreClient;
  lockManager?: DistributionLockManager;
  options?: ApplyRevisionOptions;
}): Promise<ApplyRevisionOutcome> {
  const { authUser, job: initialJob, store, client, options = {} } = params;
  const lockManager = params.lockManager ?? defaultInProcessLockManager;

  if (initialJob.ownerId !== authUser.uid) {
    throw new FirestorePersistenceError({
      message: 'Forbidden: distribution job does not belong to authenticated user.',
      code: 'permission_denied',
      httpStatus: 403,
      retryable: false,
    });
  }

  assertDistributionTopologySafe({ store, lockManager });

  // Enforce verified email unconditionally (even when Admin SDK bypasses firestore.rules)
  if (authUser.emailVerified === false) {
    throw new FirestorePersistenceError({
      message:
        'Verified email is required by Firestore security rules to apply schedules.',
      code: 'permission_denied',
      httpStatus: 403,
      path: `users/${authUser.uid}/tasks`,
      retryable: false,
    });
  }

  const lease = await lockManager.acquireLock({
    uid: authUser.uid,
    operation: 'apply',
    jobId: initialJob.jobId,
    revisionId: initialJob.revisionId,
  });
  const heartbeat = createLockHeartbeatController({ lockManager, lease });
  const mutationLease = lease.scope === 'distributed_firestore' ? lease : undefined;
  const updateJobWithLease = (
    uid: string,
    jobId: string,
    patch: Partial<DistributionJobRecord>
  ) => store.updateJob(uid, jobId, patch, mutationLease);

  try {
    const job = (await store.getJob(authUser.uid, initialJob.jobId)) ?? initialJob;

    if (!job.result) {
      throw new FirestorePersistenceError({
        message: 'Distribution job has no preview result ready to apply.',
        code: 'conflict',
        httpStatus: 409,
        retryable: false,
      });
    }

    if (job.status === 'rolled_back') {
      throw new FirestorePersistenceError({
        message: 'This revision was rolled back. Run a new preview before applying.',
        code: 'conflict',
        httpStatus: 409,
        retryable: false,
      });
    }

    // Idempotency shortcut: already approved & activated
    if (job.status === 'approved' && job.applyProgress?.activatedAtIso) {
      return {
        ok: true,
        idempotent: true,
        alreadyApplied: true,
        recoveredFromPartialFailure: false,
        revisionId: job.revisionId,
        scheduleRevisionNumber: job.applyProgress.scheduleRevisionNumber,
        createdTaskIds: [...job.applyProgress.stagedTaskIds],
        skippedExistingTaskIds: [...job.applyProgress.stagedTaskIds],
        retiredTaskIds: [...job.applyProgress.retiredTaskIds],
        preservedProtectedTaskCount:
          job.result.preservedCompletedCount +
          job.result.preservedLockedCount +
          job.result.preservedInProgressCount,
        job,
      };
    }

    const wasPartialRetry =
      (job.status === 'apply_failed' || job.status === 'applying') && Boolean(job.applyProgress);

    // Check if revision was already rolled back or persisted in Firestore (idempotent recovery)
    const [existingRevision, existingRollbackAudit] = await Promise.all([
      client.getRevision(authUser, job.revisionId),
      client.getRevision(authUser, makeRollbackRevisionId(job.revisionId)),
    ]);

    if (existingRollbackAudit) {
      await updateJobWithLease(authUser.uid, job.jobId, {
        status: 'rolled_back',
        approvedAtIso: undefined,
      });
      throw new FirestorePersistenceError({
        message: 'This revision was rolled back. Run a new preview before applying.',
        code: 'conflict',
        httpStatus: 409,
        retryable: false,
      });
    }

    if (existingRevision) {
      const finalized =
        (await updateJobWithLease(authUser.uid, job.jobId, {
          status: 'approved',
          approvedAtIso: job.approvedAtIso || new Date().toISOString(),
          applyProgress: {
            ...(job.applyProgress ?? {
              revisionId: job.revisionId,
              scheduleRevisionNumber: 2,
              totalCreateBatches: 0,
              completedCreateBatches: 0,
              stagedTaskIds: [],
              totalRetireBatches: 0,
              completedRetireBatches: 0,
              retiredTaskIds: [],
              replacedTaskSnapshots: [],
            }),
            ...(options.applyIdempotencyKey
              ? { applyIdempotencyKey: options.applyIdempotencyKey }
              : {}),
            activatedAtIso:
              job.applyProgress?.activatedAtIso ||
              existingRevision.createdAt ||
              new Date().toISOString(),
            recoverable: false,
          },
        })) ?? job;

      return {
        ok: true,
        idempotent: true,
        alreadyApplied: true,
        recoveredFromPartialFailure: false,
        revisionId: job.revisionId,
        scheduleRevisionNumber: finalized.applyProgress?.scheduleRevisionNumber ?? 2,
        createdTaskIds: finalized.applyProgress?.stagedTaskIds ?? [],
        skippedExistingTaskIds: finalized.applyProgress?.stagedTaskIds ?? [],
        retiredTaskIds: finalized.applyProgress?.retiredTaskIds ?? [],
        preservedProtectedTaskCount:
          job.result.preservedCompletedCount +
          job.result.preservedLockedCount +
          job.result.preservedInProgressCount,
        job: finalized,
      };
    }

    const userDocExists = await client.verifyUserDocumentExists(authUser);
    if (!userDocExists) {
      throw new FirestorePersistenceError({
        message: `User profile document users/${authUser.uid} does not exist; cannot pass Firestore owner rule.`,
        code: 'permission_denied',
        httpStatus: 403,
        path: `users/${authUser.uid}`,
        retryable: false,
      });
    }

    // Load live targets & tasks from Firestore for rules validation and protection guards
    const [liveTargets, liveTasks] = await Promise.all([
      client.listTargets(authUser),
      client.listTasks(authUser),
    ]);

    const liveTargetIds = new Set(liveTargets.map((t) => t.id));
    const liveTaskById = new Map(liveTasks.map((t) => [t.id, t]));

    const maxExistingRev = liveTasks.reduce(
      (max, t) => Math.max(max, Number(t.scheduleRevision) || 1),
      1
    );
    const scheduleRevisionNumber =
      job.applyProgress?.scheduleRevisionNumber ?? Math.min(100000, maxExistingRev + 1);

    // Duplicate recurring occurrence check inside candidate drafts
    const seenOccurrenceSignatures = new Set<string>();
    for (const draft of job.result.tasks) {
      if (draft.isRegularMust) {
        const sig = `${draft.workKey}@${draft.dayDate}@${draft.partIndex ?? 1}`;
        if (seenOccurrenceSignatures.has(sig)) {
          throw new FirestorePersistenceError({
            message: `Duplicate recurring occurrence detected for "${draft.title}" on ${draft.dayDate}.`,
            code: 'validation_failed',
            httpStatus: 422,
            retryable: false,
          });
        }
        seenOccurrenceSignatures.add(sig);
      }
    }

    // Build deterministic task IDs and validate EVERY outgoing payload BEFORE any Firestore write
    const deterministicTaskIds = job.result.tasks.map((_, i) =>
      makeDeterministicTaskId(job.revisionId, i)
    );

    const stepsByDraft = stepsForSessions(
      job.result.tasks,
      liveTaskById as ReadonlyMap<string, Pick<DailyTask, 'dayDate' | 'modules'>>
    );
    const validatedCreateOps: Array<{ taskId: string; op: BatchWriteOperation }> = [];
    const preflightErrors: string[] = [];

    for (let i = 0; i < job.result.tasks.length; i++) {
      const draft = job.result.tasks[i];
      const taskId = deterministicTaskIds[i];

      const existingSource = draft.sourceTaskId ? liveTaskById.get(draft.sourceTaskId) : undefined;
      if (existingSource && isProtectedTask(existingSource)) {
        preflightErrors.push(
          `Cannot overwrite protected task "${existingSource.title}" (${existingSource.id}, status=${existingSource.status}, locked=${existingSource.locked}).`
        );
        continue;
      }

      const resolvedDependsOnTaskIds = Array.isArray(draft.dependencyIndex)
        ? draft.dependencyIndex
            .filter(
              (depIdx): depIdx is number =>
                Number.isInteger(depIdx) &&
                depIdx >= 0 &&
                depIdx < deterministicTaskIds.length &&
                depIdx !== i
            )
            .map((depIdx) => deterministicTaskIds[depIdx])
        : undefined;

      const payload = buildTaskDocPayloadFromDraft({
        ownerId: authUser.uid,
        draft,
        validTargetIds: liveTargetIds,
        resolvedDependsOnTaskIds,
        scheduleRevision: scheduleRevisionNumber,
        existingSourceTask: existingSource as Partial<DailyTask> | undefined,
        steps: stepsByDraft[i],
      });

      const validation = validateTaskDocForFirestoreRules({
        taskId,
        data: payload,
        expectedOwnerId: authUser.uid,
        validTargetIds: liveTargetIds,
      });

      if (!validation.valid) {
        preflightErrors.push(`Task "${draft.title}" (${taskId}): ${validation.errors.join(' ')}`);
        continue;
      }

      validatedCreateOps.push({
        taskId,
        op: {
          kind: 'create',
          collection: 'tasks',
          docId: taskId,
          relPath: `users/${authUser.uid}/tasks/${taskId}`,
          data: payload,
          ruleLookups: computeTaskCreateRuleLookups(String(payload.targetId || 'general')),
          withCreatedAt: true,
          withUpdatedAt: true,
        },
      });
    }

    // Determine safe non-protected pending tasks to retire AFTER staging succeeds
    const candidateReplaceIds = Array.from(new Set(job.result.replacedTaskIds ?? []));
    const retiredSet = new Set<string>(job.applyProgress?.retiredTaskIds ?? []);
    const retireTaskIds: string[] = [];
    const replacedSnapshots: ReplacedTaskSnapshot[] = [
      ...(job.applyProgress?.replacedTaskSnapshots ?? []),
    ];
    const snapshotIdsSeen = new Set(replacedSnapshots.map((s) => s.taskId));

    for (const oldId of candidateReplaceIds) {
      if (!isValidFirestoreDocId(oldId)) continue;
      if (deterministicTaskIds.includes(oldId)) continue;
      if (retiredSet.has(oldId)) continue;
      const liveOld = liveTaskById.get(oldId);
      if (!liveOld) continue; // Already retired on prior retry or doesn't exist in Firestore
      if (isProtectedTask(liveOld)) {
        // Reject stale preview if a task expected to be replaced became done/cancelled/locked/in_progress since preview!
        preflightErrors.push(
          `Schedule changed since preview: task "${liveOld.title}" (${liveOld.id}) is now ${liveOld.locked ? 'locked' : liveOld.status}. Re-run preview before applying.`
        );
        continue;
      }
      retireTaskIds.push(oldId);
      if (!snapshotIdsSeen.has(oldId)) {
        snapshotIdsSeen.add(oldId);
        const { id: _omitId, createdAt: _c, updatedAt: _u, ...restData } = liveOld;
        replacedSnapshots.push({ taskId: oldId, data: restData });
      }
    }

    // Pre-validate ScheduleRevision document
    const triggerReason =
      options.triggerReason ||
      (options.revisionTag
        ? `Distribution Engine applied (${job.distributionMode}): ${options.revisionTag}`
        : `Distribution Engine applied (${job.distributionMode})`);
    const revPayload = buildScheduleRevisionDocPayload({
      ownerId: authUser.uid,
      triggerReason,
      affectedTaskCount: validatedCreateOps.length,
      approved: true,
      summaryNote: `Applied ${job.distributionMode === 'ai' ? 'AI' : 'Manual'} schedule (${validatedCreateOps.length} task(s) scheduled, ${retireTaskIds.length + retiredSet.size} replaced pending).`,
      distributionMode: job.distributionMode,
      generationMethod: job.result.generationMethod,
      modelId: job.result.modelId,
      revisionTag: options.revisionTag || job.revisionId,
    });
    const revValidation = validateScheduleRevisionDocForFirestoreRules({
      revisionId: job.revisionId,
      data: revPayload,
      expectedOwnerId: authUser.uid,
    });
    if (!revValidation.valid) {
      preflightErrors.push(`ScheduleRevision (${job.revisionId}): ${revValidation.errors.join(' ')}`);
    }

    if (preflightErrors.length > 0) {
      await heartbeat.assertActiveOrThrow();
      const preservedStagedIds = Array.from(
        new Set([
          ...(job.applyProgress?.stagedTaskIds ?? []),
          ...deterministicTaskIds.filter((tid) => liveTaskById.has(tid)),
        ])
      );
      await updateJobWithLease(authUser.uid, job.jobId, {
        status: 'apply_failed',
        error: preflightErrors[0],
        errorCode: 'validation_failed',
        applyProgress: {
          revisionId: job.revisionId,
          scheduleRevisionNumber,
          applyIdempotencyKey: options.applyIdempotencyKey ?? job.applyProgress?.applyIdempotencyKey,
          totalCreateBatches: 0,
          completedCreateBatches: 0,
          stagedTaskIds: preservedStagedIds,
          totalRetireBatches: 0,
          completedRetireBatches: 0,
          retiredTaskIds: Array.from(retiredSet),
          replacedTaskSnapshots: replacedSnapshots,
          rolledBack: false,
          failedStage: 'preflight',
          recoverable: false,
          lastError: preflightErrors.join(' | '),
          lastErrorCode: 'validation_failed',
        },
      });
      throw new FirestorePersistenceError({
        message: preflightErrors[0],
        code: 'validation_failed',
        httpStatus: 422,
        path: `users/${authUser.uid}/tasks`,
        retryable: false,
      });
    }

    // Filter out tasks already staged in Firestore (idempotent recovery!)
    const pendingCreateOps = validatedCreateOps.filter((item) => !liveTaskById.has(item.taskId));
    const skippedExistingTaskIds = validatedCreateOps
      .filter((item) => liveTaskById.has(item.taskId))
      .map((item) => item.taskId);

    const createBatches = chunkBatchOpsByLookupBudget(
      pendingCreateOps.map((x) => x.op),
      FIRESTORE_SAFE_BATCH_LOOKUPS,
      400
    );
    const retireOps: BatchWriteOperation[] = retireTaskIds.map((oldId) => ({
      kind: 'delete',
      collection: 'tasks',
      docId: oldId,
      relPath: `users/${authUser.uid}/tasks/${oldId}`,
      ruleLookups: 1,
    }));
    const retireBatches = chunkBatchOpsByLookupBudget(
      retireOps,
      FIRESTORE_SAFE_BATCH_LOOKUPS,
      400
    );

    const stagedSet = new Set<string>([
      ...(job.applyProgress?.stagedTaskIds ?? []),
      ...skippedExistingTaskIds,
    ]);

    const progress: DistributionApplyProgress = {
      revisionId: job.revisionId,
      scheduleRevisionNumber,
      applyIdempotencyKey: options.applyIdempotencyKey ?? job.applyProgress?.applyIdempotencyKey,
      totalCreateBatches: createBatches.length,
      completedCreateBatches: 0,
      stagedTaskIds: Array.from(stagedSet),
      totalRetireBatches: retireBatches.length,
      completedRetireBatches: 0,
      retiredTaskIds: Array.from(retiredSet),
      replacedTaskSnapshots: replacedSnapshots,
      rolledBack: false,
    };

    await heartbeat.assertAndRenewBeforeMutation();
    let currentJob =
      (await updateJobWithLease(authUser.uid, job.jobId, {
        status: 'applying',
        error: undefined,
        errorCode: undefined,
        applyProgress: progress,
      })) ?? job;

    const handleStageFailure = async (paramsFail: {
      stage: 'stage_tasks' | 'retire_replaced' | 'activate_revision';
      batchIndex?: number;
      pErr: FirestorePersistenceError;
    }): Promise<ApplyRevisionOutcome> => {
      const { stage, batchIndex, pErr } = paramsFail;
      let rolledBack = false;
      let rollbackErrMessage: string | undefined;
      const shouldRollback = Boolean(options.rollbackOnFailure) || !pErr.retryable;

      if (shouldRollback && (stagedSet.size > 0 || retiredSet.size > 0)) {
        try {
          await heartbeat.assertAndRenewBeforeMutation();
          const currentLive = await client.listTasks(authUser);
          const currentLiveById = new Map(currentLive.map((t) => [t.id, t]));

          for (const sid of Array.from(stagedSet)) {
            if (!currentLiveById.has(sid)) stagedSet.delete(sid);
          }
          for (const rid of Array.from(retiredSet)) {
            if (currentLiveById.has(rid)) retiredSet.delete(rid);
          }

          if (stagedSet.size > 0) {
            await deleteStagedTaskIds({
              authUser,
              client,
              stagedSet,
              liveById: currentLiveById,
              beforeBatch: () => heartbeat.assertAndRenewBeforeMutation(),
              lockLease: mutationLease,
            });
          }
          if (retiredSet.size > 0) {
            await restoreReplacedSnapshots({
              authUser,
              client,
              validTargetIds: liveTargetIds,
              snapshots: replacedSnapshots,
              retiredSet,
              liveById: currentLiveById,
              beforeBatch: () => heartbeat.assertAndRenewBeforeMutation(),
              lockLease: mutationLease,
            });
          }

          const remainingUnprotectedStaged = Array.from(stagedSet).filter((sid) => {
            const live = currentLiveById.get(sid);
            return Boolean(live && !isProtectedTask(live));
          });
          rolledBack = remainingUnprotectedStaged.length === 0 && retiredSet.size === 0;
        } catch (rbErr) {
          if (heartbeat.isLockLost()) {
            throw rbErr;
          }
          rolledBack = false;
          rollbackErrMessage = sanitizeSecretText(
            rbErr instanceof Error ? rbErr.message : String(rbErr)
          );
        }
      }

      const combinedErrorMessage = rollbackErrMessage
        ? `${pErr.message} (automatic rollback incomplete: ${rollbackErrMessage})`
        : pErr.message;

      progress.stagedTaskIds = Array.from(stagedSet);
      progress.retiredTaskIds = Array.from(retiredSet);
      progress.rolledBack = rolledBack;
      if (rolledBack) progress.rolledBackAtIso = new Date().toISOString();
      else progress.rolledBackAtIso = undefined;
      progress.recoverable = !rolledBack && (pErr.retryable || stagedSet.size > 0 || retiredSet.size > 0);
      progress.failedStage = stage;
      progress.failedBatchIndex = batchIndex;
      progress.lastError = combinedErrorMessage;
      progress.lastErrorCode = pErr.code;

      const failedJob =
        (await updateJobWithLease(authUser.uid, job.jobId, {
          status: 'apply_failed',
          error: combinedErrorMessage,
          errorCode: pErr.code,
          applyProgress: { ...progress },
        })) ?? currentJob;

      return {
        ok: false,
        idempotent: false,
        alreadyApplied: false,
        recoveredFromPartialFailure: false,
        revisionId: job.revisionId,
        scheduleRevisionNumber,
        createdTaskIds: Array.from(stagedSet),
        skippedExistingTaskIds,
        retiredTaskIds: Array.from(retiredSet),
        preservedProtectedTaskCount:
          job.result!.preservedCompletedCount +
          job.result!.preservedLockedCount +
          job.result!.preservedInProgressCount,
        job: failedJob,
        error: {
          code: pErr.code,
          message: combinedErrorMessage,
          httpStatus: pErr.httpStatus,
          path: pErr.path,
          retryable: pErr.retryable,
          rolledBack,
          failedStage: stage,
          ...(batchIndex !== undefined ? { failedBatchIndex: batchIndex } : {}),
        },
      };
    };

    // PHASE B: Stage all new tasks FIRST (before retiring old schedule!)
    for (let bIdx = 0; bIdx < createBatches.length; bIdx++) {
      await heartbeat.assertAndRenewBeforeMutation();
      const batch = createBatches[bIdx];
      try {
        await client.commitBatch(authUser, batch, mutationLease);
        for (const op of batch) stagedSet.add(op.docId);
        progress.completedCreateBatches = bIdx + 1;
        progress.stagedTaskIds = Array.from(stagedSet);
        await heartbeat.assertActiveOrThrow();
        currentJob =
          (await updateJobWithLease(authUser.uid, job.jobId, {
            applyProgress: { ...progress },
          })) ?? currentJob;
      } catch (err) {
        if (heartbeat.isLockLost()) {
          throw err;
        }
        const pErr =
          err instanceof FirestorePersistenceError
            ? err
            : classifyHttpFirestoreError(
                503,
                err instanceof Error ? err.message : String(err),
                batch[0]?.relPath
              );
        return await handleStageFailure({ stage: 'stage_tasks', batchIndex: bIdx, pErr });
      }
    }

    // PHASE C: Retire replaced pending tasks ONLY AFTER all new tasks succeeded
    for (let rIdx = 0; rIdx < retireBatches.length; rIdx++) {
      await heartbeat.assertAndRenewBeforeMutation();
      const batch = retireBatches[rIdx];
      try {
        await client.commitBatch(authUser, batch, mutationLease);
        for (const op of batch) retiredSet.add(op.docId);
        progress.completedRetireBatches = rIdx + 1;
        progress.retiredTaskIds = Array.from(retiredSet);
        await heartbeat.assertActiveOrThrow();
        currentJob =
          (await updateJobWithLease(authUser.uid, job.jobId, {
            applyProgress: { ...progress },
          })) ?? currentJob;
      } catch (err) {
        if (heartbeat.isLockLost()) {
          throw err;
        }
        const pErr =
          err instanceof FirestorePersistenceError
            ? err
            : classifyHttpFirestoreError(
                503,
                err instanceof Error ? err.message : String(err),
                batch[0]?.relPath
              );
        return await handleStageFailure({ stage: 'retire_replaced', batchIndex: rIdx, pErr });
      }
    }

    // PHASE D: Activate revision by writing scheduleRevisions/{revisionId}
    await heartbeat.assertAndRenewBeforeMutation();
    try {
      await client.commitBatch(authUser, [
        {
          kind: 'create',
          collection: 'scheduleRevisions',
          docId: job.revisionId,
          relPath: `users/${authUser.uid}/scheduleRevisions/${job.revisionId}`,
          data: revPayload,
          ruleLookups: 1,
          withCreatedAt: true,
          withUpdatedAt: false,
        },
      ], mutationLease);
    } catch (err) {
      if (heartbeat.isLockLost()) {
        throw err;
      }
      const pErr =
        err instanceof FirestorePersistenceError
          ? err
          : classifyHttpFirestoreError(
              503,
              err instanceof Error ? err.message : String(err),
              `users/${authUser.uid}/scheduleRevisions/${job.revisionId}`
            );
      return await handleStageFailure({ stage: 'activate_revision', pErr });
    }

    // Only NOW (after all tasks, retirements, and revision activation succeeded) mark job approved!
    await heartbeat.assertActiveOrThrow();
    const nowIso = new Date().toISOString();
    progress.activatedAtIso = nowIso;
    progress.recoverable = false;
    progress.failedStage = undefined;
    progress.failedBatchIndex = undefined;
    progress.lastError = undefined;
    progress.lastErrorCode = undefined;

    const approvedJob =
      (await updateJobWithLease(authUser.uid, job.jobId, {
        status: 'approved',
        approvedAtIso: nowIso,
        error: undefined,
        errorCode: undefined,
        applyProgress: { ...progress },
      })) ?? currentJob;

    // Non-blocking post-apply hook (e.g. Notion outbox): never awaited, errors swallowed safely
    if (options.onAfterActivate) {
      void Promise.resolve()
        .then(() =>
          options.onAfterActivate!({
            authUser,
            job: approvedJob,
            revisionId: job.revisionId,
            createdTaskIds: Array.from(stagedSet),
            retiredTaskIds: Array.from(retiredSet),
          })
        )
        .catch(() => {
          // Notion or external sync failures must NEVER block or fail schedule application
        });
    }

    return {
      ok: true,
      idempotent: false,
      alreadyApplied: false,
      recoveredFromPartialFailure: wasPartialRetry,
      revisionId: job.revisionId,
      scheduleRevisionNumber,
      createdTaskIds: Array.from(stagedSet),
      skippedExistingTaskIds,
      retiredTaskIds: Array.from(retiredSet),
      preservedProtectedTaskCount:
        job.result.preservedCompletedCount +
        job.result.preservedLockedCount +
        job.result.preservedInProgressCount,
      job: approvedJob,
    };
  } finally {
    await heartbeat.stop();
    await lockManager.releaseLock(lease);
  }
}

export async function rollbackDistributionRevision(params: {
  authUser: AuthenticatedFirebaseUser;
  job: DistributionJobRecord;
  store: DistributionJobStore;
  client: DistributionFirestoreClient;
  lockManager?: DistributionLockManager;
}): Promise<{
  rolledBack: boolean;
  alreadyRolledBack?: boolean;
  deletedStagedTaskIds: string[];
  restoredTaskIds: string[];
  rollbackAuditRevisionId?: string;
  job: DistributionJobRecord;
}> {
  const { authUser, job: initialJob, store, client } = params;
  const lockManager = params.lockManager ?? defaultInProcessLockManager;
  if (initialJob.ownerId !== authUser.uid) {
    throw new FirestorePersistenceError({
      message: 'Forbidden: revision does not belong to authenticated user.',
      code: 'permission_denied',
      httpStatus: 403,
      retryable: false,
    });
  }

  assertDistributionTopologySafe({ store, lockManager });

  if (authUser.emailVerified === false) {
    throw new FirestorePersistenceError({
      message: 'Verified email is required by Firestore security rules to roll back schedules.',
      code: 'permission_denied',
      httpStatus: 403,
      path: `users/${authUser.uid}/tasks`,
      retryable: false,
    });
  }

  const lease = await lockManager.acquireLock({
    uid: authUser.uid,
    operation: 'rollback',
    jobId: initialJob.jobId,
    revisionId: initialJob.revisionId,
  });
  const heartbeat = createLockHeartbeatController({ lockManager, lease });
  const mutationLease = lease.scope === 'distributed_firestore' ? lease : undefined;
  const updateJobWithLease = (
    uid: string,
    jobId: string,
    patch: Partial<DistributionJobRecord>
  ) => store.updateJob(uid, jobId, patch, mutationLease);

  try {
    await heartbeat.assertActiveOrThrow();

    // The route may have loaded this job before another Apply finished. Always
    // reload authoritative progress after acquiring the per-user mutation lock.
    const job = (await store.getJob(authUser.uid, initialJob.jobId)) ?? initialJob;
    if (job.ownerId !== authUser.uid) {
      throw new FirestorePersistenceError({
        message: 'Forbidden: revision does not belong to authenticated user.',
        code: 'permission_denied',
        httpStatus: 403,
        retryable: false,
      });
    }

    if (job.status === 'rolled_back') {
      return {
        rolledBack: true,
        alreadyRolledBack: true,
        deletedStagedTaskIds: [],
        restoredTaskIds: [],
        job,
      };
    }

    const hasProgressToRollback = Boolean(
      job.applyProgress &&
        (job.applyProgress.stagedTaskIds.length > 0 ||
          job.applyProgress.retiredTaskIds.length > 0 ||
          job.applyProgress.activatedAtIso)
    );
    if (job.status === 'preview_ready' && !hasProgressToRollback) {
      throw new FirestorePersistenceError({
        message: 'This revision has not been applied yet; nothing to roll back.',
        code: 'conflict',
        httpStatus: 409,
        retryable: false,
      });
    }

    const [liveTasks, liveTargets] = await Promise.all([
      client.listTasks(authUser),
      client.listTargets(authUser),
    ]);
    const liveById = new Map(liveTasks.map((t) => [t.id, t]));
    const validTargetIds = new Set(liveTargets.map((t) => t.id));

    const stagedSet = new Set<string>(job.applyProgress?.stagedTaskIds ?? []);
    if (
      (job.status === 'applying' || job.status === 'apply_failed') &&
      job.result &&
      !job.applyProgress?.rolledBack
    ) {
      for (let i = 0; i < job.result.tasks.length; i++) {
        const candidateId = makeDeterministicTaskId(job.revisionId, i);
        if (liveById.has(candidateId)) {
          stagedSet.add(candidateId);
        }
      }
    }
    const retiredSet = new Set<string>(job.applyProgress?.retiredTaskIds ?? []);
    const snapshots = [...(job.applyProgress?.replacedTaskSnapshots ?? [])];

    // Reconcile already-absent staged IDs & already-restored retired IDs before executing batches
    // so mid-batch failure persistence accurately captures remaining pending rollback work.
    for (const sid of Array.from(stagedSet)) {
      if (!liveById.has(sid)) stagedSet.delete(sid);
    }
    for (const rid of Array.from(retiredSet)) {
      if (liveById.has(rid)) retiredSet.delete(rid);
    }

    let deletedStagedTaskIds: string[] = [];
    let restoredTaskIds: string[] = [];

    try {
      deletedStagedTaskIds = await deleteStagedTaskIds({
        authUser,
        client,
        stagedSet,
        liveById,
        beforeBatch: () => heartbeat.assertAndRenewBeforeMutation(),
        lockLease: mutationLease,
      });

      restoredTaskIds = await restoreReplacedSnapshots({
        authUser,
        client,
        validTargetIds,
        snapshots,
        retiredSet,
        liveById,
        beforeBatch: () => heartbeat.assertAndRenewBeforeMutation(),
        lockLease: mutationLease,
      });
    } catch (err) {
      if (heartbeat.isLockLost()) {
        throw err;
      }
      const pErr =
        err instanceof FirestorePersistenceError
          ? err
          : classifyHttpFirestoreError(
              503,
              err instanceof Error ? err.message : String(err),
              `users/${authUser.uid}/tasks`
            );
      await heartbeat.assertActiveOrThrow();
      await updateJobWithLease(authUser.uid, job.jobId, {
        status: 'apply_failed',
        error: pErr.message,
        errorCode: pErr.code,
        applyProgress: {
          ...(job.applyProgress ?? {
            revisionId: job.revisionId,
            scheduleRevisionNumber: 1,
            totalCreateBatches: 0,
            completedCreateBatches: 0,
            stagedTaskIds: [],
            totalRetireBatches: 0,
            completedRetireBatches: 0,
            retiredTaskIds: [],
            replacedTaskSnapshots: snapshots,
          }),
          stagedTaskIds: Array.from(stagedSet),
          retiredTaskIds: Array.from(retiredSet),
          replacedTaskSnapshots: snapshots,
          rolledBack: false,
          rolledBackAtIso: undefined,
          recoverable: true,
          lastError: pErr.message,
          lastErrorCode: pErr.code,
        },
      });
      throw pErr;
    }

    // Record rollback audit entry in Firestore scheduleRevisions when original revision existed or changes were reverted
    let rollbackAuditRevisionId: string | undefined;
    const rbRevId = makeRollbackRevisionId(job.revisionId);
    const existingRbRev = await client.getRevision(authUser, rbRevId).catch(() => null);
    if (!existingRbRev && (deletedStagedTaskIds.length > 0 || restoredTaskIds.length > 0 || job.applyProgress?.activatedAtIso)) {
      const rbPayload = buildScheduleRevisionDocPayload({
        ownerId: authUser.uid,
        triggerReason: `Distribution Engine rollback (${job.revisionId})`,
        affectedTaskCount: deletedStagedTaskIds.length + restoredTaskIds.length,
        approved: false,
        summaryNote: `Rolled back revision ${job.revisionId}: removed ${deletedStagedTaskIds.length} staged task(s), restored ${restoredTaskIds.length} prior pending task(s).`,
        distributionMode: job.distributionMode,
        generationMethod: job.result?.generationMethod,
        modelId: job.result?.modelId,
        revisionTag: `rollback:${job.revisionId}`.slice(0, 128),
      });
      const rbVal = validateScheduleRevisionDocForFirestoreRules({
        revisionId: rbRevId,
        data: rbPayload,
        expectedOwnerId: authUser.uid,
      });
      if (rbVal.valid) {
        await heartbeat.assertAndRenewBeforeMutation();
        try {
          await client.commitBatch(authUser, [
            {
              kind: 'create',
              collection: 'scheduleRevisions',
              docId: rbRevId,
              relPath: `users/${authUser.uid}/scheduleRevisions/${rbRevId}`,
              data: rbPayload,
              ruleLookups: 1,
              withCreatedAt: true,
              withUpdatedAt: false,
            },
          ], mutationLease);
          rollbackAuditRevisionId = rbRevId;
        } catch (rbAuditErr) {
          if (heartbeat.isLockLost()) {
            throw rbAuditErr;
          }
          // Non-fatal if audit record creation hits transient conflict after schedule tasks already rolled back cleanly
        }
      }
    }

    await heartbeat.assertActiveOrThrow();
    const nowIso = new Date().toISOString();
    const updated =
      (await updateJobWithLease(authUser.uid, job.jobId, {
        status: 'rolled_back',
        approvedAtIso: undefined,
        error: undefined,
        errorCode: undefined,
        applyProgress: {
          ...(job.applyProgress ?? {
            revisionId: job.revisionId,
            scheduleRevisionNumber: 1,
            totalCreateBatches: 0,
            completedCreateBatches: 0,
            stagedTaskIds: [],
            totalRetireBatches: 0,
            completedRetireBatches: 0,
            retiredTaskIds: [],
            replacedTaskSnapshots: snapshots,
          }),
          stagedTaskIds: Array.from(stagedSet),
          retiredTaskIds: Array.from(retiredSet),
          rolledBack: true,
          rolledBackAtIso: nowIso,
          recoverable: false,
        },
      })) ?? job;

    return {
      rolledBack: true,
      deletedStagedTaskIds,
      restoredTaskIds,
      ...(rollbackAuditRevisionId ? { rollbackAuditRevisionId } : {}),
      job: updated,
    };
  } finally {
    await heartbeat.stop();
    await lockManager.releaseLock(lease);
  }
}
