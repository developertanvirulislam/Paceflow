import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { CapacityBusyBlockInput } from '../../../shared/capacityEngine.ts';
import type { ClassRoutine, ClassScheduleException } from '../../../shared/classRoutine.ts';
import type { EnvironmentCategory } from '../../../shared/environments.ts';
import {
  createDefaultSleepSchedule,
  type SleepOverride,
  type SleepScheduleDay,
} from '../../../shared/sleepSchedule.ts';
import type { SubcategoryEntity } from '../../../shared/recurrenceEngine.ts';
import { createServerApp } from '../../app.ts';
import type { AuthenticatedFirebaseUser } from '../../integrations/notion/notionTypes.ts';
import {
  createDistributionApiClient,
  type DistributionPreviewRequest,
} from '../../../src/services/distributionApiCore.ts';
import { isPlanGone, requestForSameDays } from '../../../src/utils/distributionViewHelpers.ts';
import type { DistributionRouterDeps } from '../../routes/distributionRoutes.ts';
import type { ProposalAIService } from '../aiProposalAdapter.ts';
import {
  validateScheduleRevisionDocForFirestoreRules,
  validateTaskDocForFirestoreRules,
} from '../firestoreRulesValidator.ts';
import type { Firestore } from 'firebase-admin/firestore';
import {
  applyDistributionRevision,
  type BatchWriteOperation,
  type DistributionFirestoreClient,
  type DistributionJobStore,
  type DistributionJobRecord,
  type DistributionLockManager,
  DurableDistributionJobStore,
  FirestoreDistributionJobStore,
  FirestoreDistributionLockManager,
  FirestorePersistenceError,
  type LoadedUserProfile,
  type LoadedWorkspaceContext,
  makeRollbackRevisionId,
  ProductionDistributionFirestoreClient,
  rollbackDistributionRevision,
  type StoredRevisionRecord,
} from '../schedulePersistence.ts';
import type { DistributionTargetInput, DistributionTaskInput } from '../types.ts';

interface SimulatedUserDb {
  userExists: boolean;
  userProfile?: LoadedUserProfile | null;
  targets: Map<string, DistributionTargetInput & Record<string, unknown>>;
  tasks: Map<string, DistributionTaskInput & Record<string, unknown>>;
  scheduleRevisions: Map<string, StoredRevisionRecord & Record<string, unknown>>;
  taskExecutionLogs: Map<string, Record<string, unknown>>;
  dailyReviews: Map<string, Record<string, unknown>>;
  performanceProfiles: Map<string, Record<string, unknown>>;
  performanceSnapshots: Map<string, Record<string, unknown>>;
  environmentCategories: EnvironmentCategory[];
  subcategories: SubcategoryEntity[];
  classRoutines: ClassRoutine[];
  classExceptions: ClassScheduleException[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides: SleepOverride[];
  externalBusyBlocks: CapacityBusyBlockInput[];
}

class MockDistributionFirestoreClient implements DistributionFirestoreClient {
  readonly dbs = new Map<string, SimulatedUserDb>();
  readonly committedBatches: Array<{ uid: string; ops: BatchWriteOperation[] }> = [];
  enforceEmailVerified = true;
  batchFaultHook?: (info: {
    callIndex: number;
    uid: string;
    ops: BatchWriteOperation[];
  }) => void;
  private commitCounter = 0;

  ensureUser(uid: string): SimulatedUserDb {
    let db = this.dbs.get(uid);
    if (!db) {
      db = {
        userExists: true,
        targets: new Map(),
        tasks: new Map(),
        scheduleRevisions: new Map(),
        taskExecutionLogs: new Map(),
        dailyReviews: new Map(),
        performanceProfiles: new Map(),
        performanceSnapshots: new Map(),
        environmentCategories: [],
        subcategories: [],
        classRoutines: [],
        classExceptions: [],
        sleepOverrides: [],
        externalBusyBlocks: [],
      };
      this.dbs.set(uid, db);
    }
    return db;
  }

  usesUserTokenRules(): boolean {
    return this.enforceEmailVerified;
  }

  async verifyUserDocumentExists(authUser: AuthenticatedFirebaseUser): Promise<boolean> {
    return Boolean(this.dbs.get(authUser.uid)?.userExists);
  }

  async listTargets(authUser: AuthenticatedFirebaseUser): Promise<DistributionTargetInput[]> {
    const db = this.ensureUser(authUser.uid);
    return Array.from(db.targets.values());
  }

  async listTasks(
    authUser: AuthenticatedFirebaseUser
  ): Promise<Array<DistributionTaskInput & Record<string, unknown>>> {
    const db = this.ensureUser(authUser.uid);
    return Array.from(db.tasks.values());
  }

  async listRevisions(
    authUser: AuthenticatedFirebaseUser,
    limit = 30
  ): Promise<StoredRevisionRecord[]> {
    const db = this.ensureUser(authUser.uid);
    return Array.from(db.scheduleRevisions.values())
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, limit);
  }

  async getRevision(
    authUser: AuthenticatedFirebaseUser,
    revisionId: string
  ): Promise<StoredRevisionRecord | null> {
    const db = this.ensureUser(authUser.uid);
    return db.scheduleRevisions.get(revisionId) ?? null;
  }

  async loadWorkspaceContext(authUser: AuthenticatedFirebaseUser): Promise<LoadedWorkspaceContext> {
    const db = this.ensureUser(authUser.uid);
    return {
      ...(db.userProfile !== undefined ? { userProfile: db.userProfile } : {}),
      targets: Array.from(db.targets.values()),
      existingTasks: Array.from(db.tasks.values()),
      environmentCategories: db.environmentCategories,
      subcategories: db.subcategories,
      classRoutines: db.classRoutines,
      classExceptions: db.classExceptions,
      sleepSchedules: db.sleepSchedules ?? createDefaultSleepSchedule(authUser.uid),
      sleepOverrides: db.sleepOverrides,
      performanceProfile: null,
      externalBusyBlocks: db.externalBusyBlocks,
    };
  }

  async commitBatch(authUser: AuthenticatedFirebaseUser, ops: BatchWriteOperation[]): Promise<void> {
    this.commitCounter++;
    // Simulate Firestore's strict 20-lookup batch ceiling & 500-write cap
    const totalLookups = ops.reduce((sum, op) => sum + op.ruleLookups, 0);
    assert.ok(
      ops.length <= 500,
      `Batch write limit exceeded: ${ops.length} ops > 500`
    );
    assert.ok(
      totalLookups <= 20,
      `Firestore rule lookup limit exceeded: ${totalLookups} > 20`
    );

    if (this.enforceEmailVerified && authUser.emailVerified === false) {
      throw new FirestorePersistenceError({
        message: 'Missing or insufficient permissions.',
        code: 'permission_denied',
        httpStatus: 403,
        path: ops[0]?.relPath || `users/${authUser.uid}/tasks`,
        retryable: false,
      });
    }

    if (this.batchFaultHook) {
      this.batchFaultHook({
        callIndex: this.commitCounter,
        uid: authUser.uid,
        ops,
      });
    }

    const db = this.ensureUser(authUser.uid);
    if (!db.userExists) {
      throw new FirestorePersistenceError({
        message: 'Missing or insufficient permissions.',
        code: 'permission_denied',
        httpStatus: 403,
        path: ops[0]?.relPath,
        retryable: false,
      });
    }

    const validTargetIds = new Set(db.targets.keys());
    const nowIso = new Date().toISOString();

    for (const op of ops) {
      if (op.collection === 'tasks') {
        if (op.kind === 'create') {
          assert.ok(op.withCreatedAt && op.withUpdatedAt, 'Task create must set server timestamps');
          const validation = validateTaskDocForFirestoreRules({
            taskId: op.docId,
            data: op.data || {},
            expectedOwnerId: authUser.uid,
            validTargetIds,
          });
          if (!validation.valid) {
            throw new FirestorePersistenceError({
              message: `Missing or insufficient permissions. (${validation.errors.join('; ')})`,
              code: 'permission_denied',
              httpStatus: 403,
              path: op.relPath,
              retryable: false,
            });
          }
          db.tasks.set(op.docId, {
            ...(op.data as DistributionTaskInput & Record<string, unknown>),
            id: op.docId,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        } else if (op.kind === 'delete') {
          db.tasks.delete(op.docId);
        }
      } else if (op.collection === 'scheduleRevisions') {
        if (op.kind === 'create') {
          assert.ok(!db.scheduleRevisions.has(op.docId), 'scheduleRevisions update is disallowed');
          const revVal = validateScheduleRevisionDocForFirestoreRules({
            revisionId: op.docId,
            data: op.data || {},
            expectedOwnerId: authUser.uid,
          });
          if (!revVal.valid) {
            throw new FirestorePersistenceError({
              message: `Missing or insufficient permissions. (${revVal.errors.join('; ')})`,
              code: 'permission_denied',
              httpStatus: 403,
              path: op.relPath,
              retryable: false,
            });
          }
          db.scheduleRevisions.set(op.docId, {
            ...(op.data as unknown as StoredRevisionRecord),
            id: op.docId,
            createdAt: nowIso,
          });
        }
      }
    }

    this.committedBatches.push({ uid: authUser.uid, ops: [...ops] });
  }
}

const USER_1: AuthenticatedFirebaseUser = {
  uid: 'uid_owner_1',
  email: 'owner1@example.com',
  emailVerified: true,
  idToken: 'tok_owner_1',
};

const USER_2: AuthenticatedFirebaseUser = {
  uid: 'uid_other_2',
  email: 'other2@example.com',
  emailVerified: true,
  idToken: 'tok_other_2',
};

const USER_UNVERIFIED: AuthenticatedFirebaseUser = {
  uid: 'uid_unverified',
  email: 'unverified@example.com',
  emailVerified: false,
  idToken: 'tok_unverified',
};

async function withDistributionServer(params: {
  client?: MockDistributionFirestoreClient;
  store?: DistributionJobStore;
  lockManager?: DistributionLockManager;
  aiService?: ProposalAIService;
  onAfterActivate?: () => void | Promise<void>;
  loadExternalBusyBlocks?: DistributionRouterDeps['loadExternalBusyBlocks'];
}) {
  const client = params.client ?? new MockDistributionFirestoreClient();
  const store = params.store ?? new DurableDistributionJobStore({ inMemoryOnly: true });
  const app = createServerApp({
    tokenVerifier: async (token) => {
      if (token === 'tok_owner_1') return USER_1;
      if (token === 'tok_other_2') return USER_2;
      if (token === 'tok_unverified') return USER_UNVERIFIED;
      throw new Error('Invalid test Firebase token');
    },
    distributionDeps: {
      store,
      client,
      lockManager: params.lockManager,
      aiService: params.aiService,
      onAfterActivate: params.onAfterActivate,
      loadExternalBusyBlocks: params.loadExternalBusyBlocks,
    },
  });

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    client,
    store,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}

async function apiJson(
  baseUrl: string,
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {}
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test('Phase 3 API: enforces Firebase auth and strict owner isolation on preview, apply, jobs, revisions', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db1 = ctx.client.ensureUser(USER_1.uid);
    db1.targets.set('tgt_1', {
      id: 'tgt_1',
      ownerId: USER_1.uid,
      title: 'Fabricode Autumn Launch',
      category: 'business',
      subcategory: 'Fabricode',
      unitLabel: 'tasks',
      totalUnits: 2,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
    });

    const unauth = await apiJson(ctx.baseUrl, '/api/distribution/jobs');
    assert.equal(unauth.status, 401);

    const preview = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        distributionMode: 'manual',
        availableMinutes: 240,
        loadFromFirestore: true,
      },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.preview, true);
    const jobId = String(preview.json.jobId);
    const revisionId = String(preview.json.revisionId);

    // Other user cannot inspect or apply USER_1's job/revision
    const otherJob = await apiJson(ctx.baseUrl, `/api/distribution/jobs/${jobId}`, {
      token: USER_2.idToken,
    });
    assert.equal(otherJob.status, 404);

    const otherApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_2.idToken,
      body: { jobId },
    });
    assert.equal(otherApply.status, 404);

    const otherRollback = await apiJson(
      ctx.baseUrl,
      `/api/distribution/revisions/${revisionId}/rollback`,
      { method: 'POST', token: USER_2.idToken }
    );
    assert.equal(otherRollback.status, 404);
  } finally {
    await ctx.close();
  }
});

function assertNoUndefinedNested(value: unknown, trail = 'root'): void {
  if (value === undefined) {
    throw new Error(`Firestore invalid-argument: Cannot use "undefined" as a Firestore value at ${trail}`);
  }
  if (value === null || typeof value !== 'object' || value instanceof Date) return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoUndefinedNested(item, `${trail}[${idx}]`));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNoUndefinedNested(v, `${trail}.${k}`);
  }
}

function createInMemoryAdminFirestore(): {
  db: Firestore;
  docs: Map<string, Record<string, unknown>>;
  batchOpCounts: number[];
} {
  const docs = new Map<string, Record<string, unknown>>();
  const batchOpCounts: number[] = [];
  let txChain: Promise<unknown> = Promise.resolve();

  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

  const makeSnap = (docPath: string) => {
    const raw = docs.get(docPath);
    const id = docPath.split('/').pop() || '';
    return {
      exists: raw !== undefined,
      id,
      ref: { path: docPath, id },
      data: () => (raw !== undefined ? clone(raw) : undefined),
    };
  };

  const makeDocRef = (docPath: string): Record<string, unknown> => ({
    path: docPath,
    id: docPath.split('/').pop() || '',
    collection: (sub: string) => makeCollectionRef(`${docPath}/${sub}`),
    get: async () => makeSnap(docPath),
    set: async (data: Record<string, unknown>) => {
      assertNoUndefinedNested(data, docPath);
      const serialized = clone(data);
      const bytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8');
      if (bytes > 1_048_576) {
        const err = new Error(`Document ${docPath} exceeds 1MiB limit (${bytes} bytes)`) as Error & {
          code: number;
        };
        err.code = 3;
        throw err;
      }
      docs.set(docPath, serialized);
    },
    delete: async () => {
      docs.delete(docPath);
    },
  });

  const makeQuery = (
    colPath: string,
    filters: Array<{ field: string; op: string; value: unknown }>,
    limitN?: number
  ): Record<string, unknown> => ({
    where: (field: string, op: string, value: unknown) =>
      makeQuery(colPath, [...filters, { field, op, value }], limitN),
    orderBy: () => makeQuery(colPath, filters, limitN),
    startAfter: () => makeQuery(colPath, filters, limitN),
    limit: (n: number) => makeQuery(colPath, filters, n),
    get: async () => {
      const prefix = `${colPath}/`;
      const matches: Array<ReturnType<typeof makeSnap>> = [];
      for (const [docPath] of docs.entries()) {
        if (!docPath.startsWith(prefix)) continue;
        const remainder = docPath.slice(prefix.length);
        if (!remainder || remainder.includes('/')) continue;
        const snap = makeSnap(docPath);
        const data = snap.data() as Record<string, unknown>;
        const passes = filters.every((f) => f.op === '==' && data?.[f.field] === f.value);
        if (passes) matches.push(snap);
      }
      matches.sort((a, b) => a.id.localeCompare(b.id));
      const sliced = typeof limitN === 'number' ? matches.slice(0, limitN) : matches;
      return {
        empty: sliced.length === 0,
        size: sliced.length,
        docs: sliced,
      };
    },
  });

  const makeCollectionRef = (colPath: string): Record<string, unknown> => ({
    path: colPath,
    doc: (id: string) => makeDocRef(`${colPath}/${id}`),
    where: (field: string, op: string, value: unknown) =>
      makeQuery(colPath, [{ field, op, value }]),
    orderBy: () => makeQuery(colPath, []),
    limit: (n: number) => makeQuery(colPath, [], n),
    get: async () =>
      (makeQuery(colPath, []) as { get: () => Promise<unknown> }).get(),
  });

  const db = {
    doc: (docPath: string) => makeDocRef(docPath),
    collection: (colPath: string) => makeCollectionRef(colPath),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: { path: string }, data: Record<string, unknown>) => {
          assertNoUndefinedNested(data, ref.path);
          const serialized = clone(data);
          const bytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8');
          if (bytes > 1_048_576) {
            const err = new Error(`Document ${ref.path} exceeds 1MiB limit`) as Error & { code: number };
            err.code = 3;
            throw err;
          }
          ops.push(() => docs.set(ref.path, serialized));
        },
        create: (ref: { path: string }, data: Record<string, unknown>) => {
          assertNoUndefinedNested(data, ref.path);
          const serialized = clone(data);
          ops.push(() => {
            if (docs.has(ref.path)) {
              const err = new Error(`Document ${ref.path} already exists`) as Error & { code: number };
              err.code = 6;
              throw err;
            }
            docs.set(ref.path, serialized);
          });
        },
        delete: (ref: { path: string }) => {
          ops.push(() => docs.delete(ref.path));
        },
        commit: async () => {
          if (ops.length > 500) {
            const err = new Error(`WriteBatch exceeded Firestore 500-op limit (${ops.length} ops)`) as Error & {
              code: number;
            };
            err.code = 3;
            throw err;
          }
          batchOpCounts.push(ops.length);
          for (const op of ops) op();
        },
      };
    },
    runTransaction: async <T>(fn: (tx: Record<string, unknown>) => Promise<T>): Promise<T> => {
      const run = async () => {
        const stagedWrites: Array<() => void> = [];
        const tx = {
          get: async (ref: { path: string }) => makeSnap(ref.path),
          set: (ref: { path: string }, data: Record<string, unknown>) => {
            assertNoUndefinedNested(data, ref.path);
            const serialized = clone(data);
            stagedWrites.push(() => docs.set(ref.path, serialized));
          },
          create: (ref: { path: string }, data: Record<string, unknown>) => {
            assertNoUndefinedNested(data, ref.path);
            const serialized = clone(data);
            stagedWrites.push(() => {
              if (docs.has(ref.path)) {
                const err = new Error(`Document ${ref.path} already exists`) as Error & { code: number };
                err.code = 6;
                throw err;
              }
              docs.set(ref.path, serialized);
            });
          },
          delete: (ref: { path: string }) => {
            stagedWrites.push(() => docs.delete(ref.path));
          },
        };
        const result = await fn(tx);
        for (const w of stagedWrites) w();
        return result;
      };
      const next = txChain.then(run, run);
      txChain = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  } as unknown as Firestore;

  return { db, docs, batchOpCounts };
}

test('FirestoreDistributionJobStore: rejects stale fencing leases before writing job progress', async () => {
  const { db, docs } = createInMemoryAdminFirestore();
  const store = new FirestoreDistributionJobStore({ db });
  const lockA = new FirestoreDistributionLockManager({ db, instanceId: 'job_fence_A' });
  const lockB = new FirestoreDistributionLockManager({ db, instanceId: 'job_fence_B' });
  const jobId = 'fenced_progress_job';
  const job = {
    jobId,
    ownerId: USER_1.uid,
    revisionId: 'fenced_progress_revision',
    status: 'preview_ready',
    distributionMode: 'manual',
    horizon: 'week',
    unlimitedHorizon: false,
    maxHorizonDays: 30,
    createdAtIso: '2026-12-01T00:00:00.000Z',
    updatedAtIso: '2026-12-01T00:00:00.000Z',
    requestSnapshot: {
      horizon: 'week',
      mode: 'rebalance',
      distributionMode: 'manual',
      todayDate: '2026-12-01',
      monthKey: '2026-12',
      datesToPlan: ['2026-12-01'],
      timeZone: 'UTC',
      targets: [],
      existingTasks: [],
    },
  } as unknown as DistributionJobRecord;
  await store.createJob(job);

  const lockParams = {
    uid: USER_1.uid,
    operation: 'apply' as const,
    jobId,
    revisionId: job.revisionId,
  };
  const staleLease = await lockA.acquireLock(lockParams);
  await lockA.releaseLock(staleLease);
  const currentLease = await lockB.acquireLock(lockParams);

  const jobPath = `users/${USER_1.uid}/distributionJobs/${jobId}`;
  await assert.rejects(
    () => store.updateJob(USER_1.uid, jobId, { status: 'approved' }, staleLease),
    (err: unknown) =>
      err instanceof FirestorePersistenceError &&
      err.code === 'conflict' &&
      err.httpStatus === 409
  );
  assert.equal(docs.get(jobPath)?.status, 'preview_ready');

  await store.updateJob(USER_1.uid, jobId, { status: 'applying' }, currentLease);
  assert.equal(docs.get(jobPath)?.status, 'applying');
  await lockB.releaseLock(currentLease);
});

test('ProductionDistributionFirestoreClient: atomically rejects stale distributed fencing tokens before mutation commits', async () => {
  const { db, docs } = createInMemoryAdminFirestore();
  const lockMgrA = new FirestoreDistributionLockManager({ db, instanceId: 'fence_inst_A' });
  const lockMgrB = new FirestoreDistributionLockManager({ db, instanceId: 'fence_inst_B' });
  const client = new ProductionDistributionFirestoreClient({ adminDb: db });
  const params = {
    uid: USER_1.uid,
    operation: 'apply' as const,
    jobId: 'fence_job_A',
    revisionId: 'fence_revision_A',
  };

  const staleLease = await lockMgrA.acquireLock(params);
  await lockMgrA.releaseLock(staleLease);
  const currentLease = await lockMgrB.acquireLock({
    ...params,
    jobId: 'fence_job_B',
    revisionId: 'fence_revision_B',
  });

  const stalePath = `users/${USER_1.uid}/tasks/stale_fenced_task`;
  const staleOp: BatchWriteOperation = {
    kind: 'create',
    collection: 'tasks',
    docId: 'stale_fenced_task',
    relPath: stalePath,
    data: { ownerId: USER_1.uid, title: 'Stale writer must not commit' },
    ruleLookups: 1,
  };

  await assert.rejects(
    () => client.commitBatch(USER_1, [staleOp], staleLease),
    (err: unknown) =>
      err instanceof FirestorePersistenceError &&
      err.code === 'conflict' &&
      err.httpStatus === 409
  );
  assert.equal(docs.has(stalePath), false);

  const currentPath = `users/${USER_1.uid}/tasks/current_fenced_task`;
  const currentOp: BatchWriteOperation = {
    ...staleOp,
    docId: 'current_fenced_task',
    relPath: currentPath,
    data: { ownerId: USER_1.uid, title: 'Current writer may commit' },
  };
  await client.commitBatch(USER_1, [currentOp], currentLease);
  assert.equal(docs.get(currentPath)?.title, 'Current writer may commit');

  await lockMgrB.releaseLock(currentLease);
});

test('Phase 5.7 FirestoreDistributionJobStore: persists jobs & >750KB chunked payloads across restarts, isolates owners, and supports rollback', async () => {
  const { db, docs } = createInMemoryAdminFirestore();
  const client = new MockDistributionFirestoreClient();
  const userDb1 = client.ensureUser(USER_1.uid);
  userDb1.targets.set('tgt_persist', {
    id: 'tgt_persist',
    ownerId: USER_1.uid,
    title: 'Tara Seasonal Collection',
    category: 'business',
    subcategory: 'Tara',
    unitLabel: 'tasks',
    totalUnits: 3,
    completedUnits: 0,
    priority: 'high',
    paused: false,
    notes: '',
  });
  userDb1.tasks.set('old_pending_1', {
    id: 'old_pending_1',
    ownerId: USER_1.uid,
    title: 'Prior pending campaign task',
    dayDate: '2026-11-30',
    startTime: '10:00',
    endTime: '11:00',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'task',
    estimatedMinutes: 60,
    durationMinutes: 60,
    timeBlock: 'morning',
    priority: 'medium',
    status: 'pending',
    isDone: false,
    locked: false,
    targetId: 'tgt_persist',
    category: 'business',
  });

  const storeInstanceA = new FirestoreDistributionJobStore({ db });
  const lockInstanceA = new FirestoreDistributionLockManager({ db, instanceId: 'inst_a' });
  const serverA = await withDistributionServer({
    client,
    store: storeInstanceA,
    lockManager: lockInstanceA,
  });

  let createdJobId = '';
  let createdRevisionId = '';
  try {
    // 1. Diagnostics report shared Firestore persistence and zero single-instance restriction
    const jobsInit = await apiJson(serverA.baseUrl, '/api/distribution/jobs', {
      token: USER_1.idToken,
    });
    assert.equal(jobsInit.status, 200);
    const sp = jobsInit.json.storePersistence as Record<string, unknown>;
    assert.equal(sp.storageScope, 'firestore_admin');
    assert.equal(sp.durableMode, true);
    assert.equal(sp.isEphemeralStorage, false);
    assert.equal(sp.multiInstanceShared, true);
    assert.equal(sp.concurrencyLockScope, 'distributed_firestore');
    assert.equal(sp.singleInstanceRequired, false);

    // 2. Preview + Apply on Server Instance A
    const prev = await apiJson(serverA.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        distributionMode: 'manual',
        availableMinutes: 180,
        idempotencyKey: 'p57-preview-key-1',
        loadFromFirestore: true,
      },
    });
    assert.equal(prev.status, 200);
    createdJobId = String(prev.json.jobId);
    createdRevisionId = String(prev.json.revisionId);
    assert.ok(docs.has(`users/${USER_1.uid}/distributionJobs/${createdJobId}`));

    const applyRes = await apiJson(serverA.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        jobId: createdJobId,
        idempotencyKey: 'p57-apply-key-1',
      },
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.ok, true);
    assert.ok(!userDb1.tasks.has('old_pending_1'), 'Old replaceable pending task should be retired');
  } finally {
    await serverA.close();
  }

  // 3. Simulate full server restart / second instance B backed by the SAME Firestore instance
  const storeInstanceB = new FirestoreDistributionJobStore({ db });
  const lockInstanceB = new FirestoreDistributionLockManager({ db, instanceId: 'inst_b' });
  const serverB = await withDistributionServer({
    client,
    store: storeInstanceB,
    lockManager: lockInstanceB,
  });

  try {
    // Owner 2 cannot read Owner 1's job (404, zero storageLossDetected false positive)
    const crossUserRes = await apiJson(serverB.baseUrl, `/api/distribution/jobs/${createdJobId}`, {
      token: USER_2.idToken,
    });
    assert.equal(crossUserRes.status, 404);
    assert.notEqual(crossUserRes.json.storageLossDetected, true);

    // Owner 1 sees the applied job intact after restart on Instance B
    const fetchedOnB = await apiJson(serverB.baseUrl, `/api/distribution/jobs/${createdJobId}`, {
      token: USER_1.idToken,
    });
    assert.equal(fetchedOnB.status, 200);
    assert.equal((fetchedOnB.json.job as Record<string, unknown>).status, 'approved');

    // Duplicate Apply by applyIdempotencyKey on Instance B is idempotent
    const dupApply = await apiJson(serverB.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { idempotencyKey: 'p57-apply-key-1' },
    });
    assert.equal(dupApply.status, 200);
    assert.equal(dupApply.json.alreadyApplied, true);

    // Rollback on Instance B works using persisted snapshots from Firestore
    const rbRes = await apiJson(
      serverB.baseUrl,
      `/api/distribution/revisions/${createdRevisionId}/rollback`,
      {
        method: 'POST',
        token: USER_1.idToken,
      }
    );
    assert.equal(rbRes.status, 200);
    assert.equal(rbRes.json.rolledBack, true);
    assert.ok(userDb1.tasks.has('old_pending_1'), 'Replaced pending task must be restored from Firestore job snapshot');

    // 4. Verify >750KB job payload chunking & lossless hydration across instances
    const seededJob = (await storeInstanceB.getJob(USER_1.uid, createdJobId))!;
    const largeNotes = 'X'.repeat(850_000);
    const largeJob = {
      ...seededJob,
      jobId: 'djob_large_chunk_test',
      revisionId: 'drev_large_chunk_test',
      idempotencyKey: 'p57-large-chunk-key',
      requestSnapshot: {
        ...seededJob.requestSnapshot,
        situationNote: largeNotes,
      },
    };
    await storeInstanceA.createJob(largeJob);

    const parentDoc = docs.get(`users/${USER_1.uid}/distributionJobs/djob_large_chunk_test`);
    assert.equal(parentDoc?.snapshotStorage, 'chunked');
    assert.ok(Number(parentDoc?.chunkCount) >= 2);
    assert.ok(docs.has(`users/${USER_1.uid}/distributionJobs/djob_large_chunk_test/chunks/chunk_0`));

    const hydrated = await storeInstanceB.getJob(USER_1.uid, 'djob_large_chunk_test');
    assert.ok(hydrated);
    assert.equal(hydrated.requestSnapshot.situationNote, largeNotes);
  } finally {
    await serverB.close();
  }
});

test('Phase 5.7 FirestoreDistributionLockManager: blocks concurrent instances, recovers stale locks, and fences delayed releases', async () => {
  const { db, docs } = createInMemoryAdminFirestore();
  let fakeNowMs = Date.parse('2026-12-01T10:00:00Z');
  const nowFn = () => fakeNowMs;

  const lockMgrA = new FirestoreDistributionLockManager({
    db,
    instanceId: 'cloudrun_rev_A',
    leaseDurationMs: 30_000,
    nowFn,
  });
  const lockMgrB = new FirestoreDistributionLockManager({
    db,
    instanceId: 'cloudrun_rev_B',
    leaseDurationMs: 30_000,
    nowFn,
  });

  // 1. Instance A acquires per-user distributed lock
  const leaseA = await lockMgrA.acquireLock({
    uid: USER_1.uid,
    operation: 'apply',
    jobId: 'djob_a',
    revisionId: 'drev_a',
  });
  assert.equal(leaseA.recoveredStaleLock, false);
  assert.equal(leaseA.scope, 'distributed_firestore');

  // 2. Different user uid_other_2 is NOT blocked
  const leaseOtherUser = await lockMgrB.acquireLock({
    uid: USER_2.uid,
    operation: 'apply',
    jobId: 'djob_u2',
    revisionId: 'drev_u2',
  });
  await lockMgrB.releaseLock(leaseOtherUser);

  // 3. Same user on Instance B MUST be rejected while leaseA is active
  await assert.rejects(
    () =>
      lockMgrB.acquireLock({
        uid: USER_1.uid,
        operation: 'rollback',
        jobId: 'djob_b',
        revisionId: 'drev_b',
      }),
    (err: unknown) => {
      assert.ok(err instanceof FirestorePersistenceError);
      assert.equal(err.code, 'conflict');
      assert.equal(err.httpStatus, 409);
      assert.equal(err.retryable, true);
      return true;
    }
  );

  // 4. Advance clock past TTL -> Instance B safely takes over stale lock and records recovery metadata
  fakeNowMs += 31_000;
  const leaseB = await lockMgrB.acquireLock({
    uid: USER_1.uid,
    operation: 'apply',
    jobId: 'djob_b',
    revisionId: 'drev_b',
  });
  assert.equal(leaseB.recoveredStaleLock, true);
  const storedLockDoc = docs.get(`users/${USER_1.uid}/distributionLocks/activeMutation`);
  assert.equal(storedLockDoc?.previousLockId, leaseA.lockId);
  assert.equal(storedLockDoc?.previousInstanceId, 'cloudrun_rev_A');

  // 5. Superseded Instance A fails assertLockActive AND delayed releaseLock(leaseA) MUST NOT delete Instance B's lock!
  await assert.rejects(
    () => lockMgrA.assertLockActive(leaseA),
    (err: unknown) => err instanceof FirestorePersistenceError && err.httpStatus === 409
  );
  await lockMgrA.releaseLock(leaseA);
  const stillHeldByB = docs.get(`users/${USER_1.uid}/distributionLocks/activeMutation`);
  assert.equal(stillHeldByB?.lockId, leaseB.lockId, 'Fenced release must preserve Instance B active lock');

  // 6. Instance B releasing its own lease clears the lock cleanly
  await lockMgrB.releaseLock(leaseB);
  assert.equal(docs.get(`users/${USER_1.uid}/distributionLocks/activeMutation`)?.released, true);
});

test('Phase 5.7 Topology Guard & Admin SDK Security: blocks multi-instance fallback with 503 and enforces verified email unconditionally', async () => {
  const prevMulti = process.env.PACEFLOW_MULTI_INSTANCE;
  const prevMax = process.env.PACEFLOW_MAX_INSTANCES;

  try {
    // 1. Multi-instance env + local ephemeral store MUST fail closed with 503
    process.env.PACEFLOW_MULTI_INSTANCE = 'true';
    delete process.env.PACEFLOW_MAX_INSTANCES;

    const localClient = new MockDistributionFirestoreClient();
    localClient.ensureUser(USER_1.uid).targets.set('tgt_topo', {
      id: 'tgt_topo',
      ownerId: USER_1.uid,
      title: 'Topology Guard Target',
      category: 'business',
      unitLabel: 'hrs',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'medium',
      paused: false,
      notes: '',
    });

    const unsafeCtx = await withDistributionServer({
      client: localClient,
      store: new DurableDistributionJobStore({ inMemoryOnly: true }),
    });
    try {
      const jobsDiag = await apiJson(unsafeCtx.baseUrl, '/api/distribution/jobs', {
        token: USER_1.idToken,
      });
      assert.equal(jobsDiag.status, 200);
      assert.equal(
        (jobsDiag.json.storePersistence as Record<string, unknown>).multiInstanceBlockedByConfig,
        true
      );
      assert.equal(
        (jobsDiag.json.storePersistence as Record<string, unknown>).singleInstanceRequired,
        true
      );

      const blockedPreview = await apiJson(unsafeCtx.baseUrl, '/api/distribution/preview', {
        method: 'POST',
        token: USER_1.idToken,
        body: {
          horizon: 'today',
          todayDate: '2026-11-30',
          datesToPlan: ['2026-11-30'],
          loadFromFirestore: true,
        },
      });
      assert.equal(blockedPreview.status, 503);
      assert.equal(blockedPreview.json.code, 'conflict');
    } finally {
      await unsafeCtx.close();
    }

    // 2. Multi-instance env + Firestore store + Firestore lock manager succeeds AND still enforces verified email even when Admin SDK client skips user rules
    const { db } = createInMemoryAdminFirestore();
    const adminStyleClient = new MockDistributionFirestoreClient();
    adminStyleClient.enforceEmailVerified = false; // Simulate Admin SDK bypass of firestore.rules
    adminStyleClient.ensureUser(USER_1.uid).targets.set('tgt_adm', {
      id: 'tgt_adm',
      ownerId: USER_1.uid,
      title: 'Admin Mode Verified Check',
      category: 'business',
      unitLabel: 'hrs',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'medium',
      paused: false,
      notes: '',
    });
    adminStyleClient.ensureUser(USER_UNVERIFIED.uid).targets.set('tgt_unv', {
      id: 'tgt_unv',
      ownerId: USER_UNVERIFIED.uid,
      title: 'Unverified Target',
      category: 'business',
      unitLabel: 'hrs',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'medium',
      paused: false,
      notes: '',
    });

    const safeCtx = await withDistributionServer({
      client: adminStyleClient,
      store: new FirestoreDistributionJobStore({ db }),
      lockManager: new FirestoreDistributionLockManager({ db }),
    });

    try {
      const okPreview = await apiJson(safeCtx.baseUrl, '/api/distribution/preview', {
        method: 'POST',
        token: USER_1.idToken,
        body: {
          horizon: 'today',
          todayDate: '2026-11-30',
          datesToPlan: ['2026-11-30'],
          loadFromFirestore: true,
        },
      });
      assert.equal(okPreview.status, 200);

      // Unverified user previews -> attempt apply MUST reject 403 permission_denied unconditionally
      const unvPrev = await apiJson(safeCtx.baseUrl, '/api/distribution/preview', {
        method: 'POST',
        token: USER_UNVERIFIED.idToken,
        body: {
          horizon: 'today',
          todayDate: '2026-11-30',
          datesToPlan: ['2026-11-30'],
          loadFromFirestore: true,
        },
      });
      assert.equal(unvPrev.status, 200);

      const unvApply = await apiJson(safeCtx.baseUrl, '/api/distribution/apply', {
        method: 'POST',
        token: USER_UNVERIFIED.idToken,
        body: { jobId: unvPrev.json.jobId },
      });
      assert.equal(unvApply.status, 403);
      assert.equal(unvApply.json.code, 'permission_denied');

      // Direct rollbackDistributionRevision also rejects unverified user
      const unvJob = (await safeCtx.store.getJob(USER_UNVERIFIED.uid, String(unvPrev.json.jobId)))!;
      await assert.rejects(
        () =>
          rollbackDistributionRevision({
            authUser: USER_UNVERIFIED,
            job: { ...unvJob, status: 'approved' },
            store: safeCtx.store,
            client: adminStyleClient,
            lockManager: new FirestoreDistributionLockManager({ db }),
          }),
        (err: unknown) => err instanceof FirestorePersistenceError && err.httpStatus === 403
      );
    } finally {
      await safeCtx.close();
    }
  } finally {
    if (prevMulti === undefined) delete process.env.PACEFLOW_MULTI_INSTANCE;
    else process.env.PACEFLOW_MULTI_INSTANCE = prevMulti;
    if (prevMax === undefined) delete process.env.PACEFLOW_MAX_INSTANCES;
    else process.env.PACEFLOW_MAX_INSTANCES = prevMax;
  }
});


test('Phase 3 API: both manual and AI modes route through /server/distribution/ and persist valid Firestore tasks & revisions', async () => {
  const mockAiService: ProposalAIService = {
    getCapabilities() {
      return {
        anyConfigured: true,
        providers: {
          gemini: { configured: true, models: ['gemini-2.5-flash'], source: 'env' },
          anthropic: { configured: false, models: [], source: 'none' },
          openai: { configured: false, models: [], source: 'none' },
        },
        recommendedProvider: 'gemini',
        recommendedModel: 'gemini-2.5-flash',
      } as unknown as ReturnType<ProposalAIService['getCapabilities']>;
    },
    async generateStructured() {
      return {
        data: {
          strategySummary: 'AI structured plan for Fabricode & Tara',
          weeklyPacingNote: 'Balanced daily capacity',
          proposals: [
            {
              targetId: 'tgt_fab',
              title: 'Approve Fabricode Linen Tech Pack',
              plannedUnits: 1,
              unitLabel: 'pack',
              estimatedMinutes: 45,
              rationale: 'Launch blocker',
              splittable: false,
            },
            {
              targetId: 'tgt_tara',
              title: 'Finalize Tara Embroidery Samples',
              plannedUnits: 1,
              unitLabel: 'batch',
              estimatedMinutes: 60,
              rationale: 'Vendor review',
              splittable: false,
            },
          ],
        },
        meta: {
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          latencyMs: 42,
        },
      } as never;
    },
  };

  const ctx = await withDistributionServer({ aiService: mockAiService });
  try {
    const db = ctx.client.ensureUser(USER_1.uid);
    db.targets.set('tgt_fab', {
      id: 'tgt_fab',
      ownerId: USER_1.uid,
      title: 'Fabricode Production',
      category: 'business',
      subcategoryId: 'sub_fab',
      subcategory: 'Fabricode',
      unitLabel: 'packs',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'critical',
      paused: false,
      notes: '',
    });
    db.targets.set('tgt_tara', {
      id: 'tgt_tara',
      ownerId: USER_1.uid,
      title: 'Tara Collection',
      category: 'business',
      subcategoryId: 'sub_tara',
      subcategory: 'Tara',
      unitLabel: 'batches',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
    });

    const previewRes = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30', '2026-12-01'],
        distributionMode: 'ai',
        availableMinutes: 240,
        loadFromFirestore: true,
        idempotencyKey: 'preview-ai-1',
      },
    });
    assert.equal(previewRes.status, 200, JSON.stringify(previewRes.json));
    const result = previewRes.json.result as Record<string, unknown>;
    assert.equal(result.generationMethod, 'ai');
    assert.equal((result.tasks as unknown[]).length, 2);

    // Preview idempotency key deduplicates repeated calls
    const previewDedup = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30', '2026-12-01'],
        distributionMode: 'ai',
        availableMinutes: 240,
        loadFromFirestore: true,
        idempotencyKey: 'preview-ai-1',
      },
    });
    assert.equal(previewDedup.status, 200);
    assert.equal(previewDedup.json.deduplicated, true);
    assert.equal(previewDedup.json.jobId, previewRes.json.jobId);

    // Preview does NOT write to Firestore before Apply
    assert.equal(db.tasks.size, 0);
    assert.equal(db.scheduleRevisions.size, 0);

    // Apply schedule
    const applyRes = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        jobId: previewRes.json.jobId,
        revisionTag: 'ai-test-rev',
      },
    });
    assert.equal(applyRes.status, 200, JSON.stringify(applyRes.json));
    assert.equal(applyRes.json.ok, true);
    assert.equal(applyRes.json.idempotent, false);
    assert.equal(db.tasks.size, 2);
    assert.equal(db.scheduleRevisions.size, 1);

    // Fabricode & Tara stay strictly separated in analytics and persisted tasks
    const analytics = result.brandAnalytics as Record<string, Record<string, unknown>>;
    const analyticsValues = Object.values(analytics);
    const fabBucket = analyticsValues.find((b) => b.subcategoryName === 'Fabricode');
    const taraBucket = analyticsValues.find((b) => b.subcategoryName === 'Tara');
    assert.ok(fabBucket && taraBucket, 'Fabricode and Tara must have separate analytics buckets');
    assert.equal(fabBucket.scheduledMinutes, 45);
    assert.equal(taraBucket.scheduledMinutes, 60);

    const persistedTasks = Array.from(db.tasks.values());
    assert.equal(persistedTasks.filter((t) => t.subcategory === 'Fabricode').length, 1);
    assert.equal(persistedTasks.filter((t) => t.subcategory === 'Tara').length, 1);

    // Duplicate Apply returns idempotent=true without creating extra tasks/revisions
    const dupApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: previewRes.json.jobId },
    });
    assert.equal(dupApply.status, 200);
    assert.equal(dupApply.json.ok, true);
    assert.equal(dupApply.json.idempotent, true);
    assert.equal(dupApply.json.alreadyApplied, true);
    assert.equal(db.tasks.size, 2);
    assert.equal(db.scheduleRevisions.size, 1);

    // Revision history endpoint lists the applied revision
    const revList = await apiJson(ctx.baseUrl, '/api/distribution/revisions', {
      token: USER_1.idToken,
    });
    assert.equal(revList.status, 200);
    assert.equal((revList.json.revisions as unknown[]).length, 1);
  } finally {
    await ctx.close();
  }
});

test('Phase 3 Firestore Persistence: respects 20-lookup batch ceiling (chunks 20 tasks into <=16 lookup batches) & recovers cleanly from multi-batch partial failure', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db = ctx.client.ensureUser(USER_1.uid);
    // Seed 20 distinct targets (so each new task takes 2 rule lookups -> max 8 per commit batch!)
    const targets: DistributionTargetInput[] = [];
    for (let i = 1; i <= 20; i++) {
      const tgt: DistributionTargetInput & Record<string, unknown> = {
        id: `tgt_${i}`,
        ownerId: USER_1.uid,
        title: `Deliverable ${i}`,
        category: 'skills',
        unitLabel: 'task',
        totalUnits: 1,
        completedUnits: 0,
        priority: 'medium',
        paused: false,
        notes: '',
        defaultSessionMinutes: 30,
        splittable: false,
      };
      db.targets.set(tgt.id, tgt);
      targets.push(tgt);
    }

    // Seed an existing active pending task that should be replaced ONLY after all 20 new tasks stage
    db.tasks.set('old_pending_1', {
      id: 'old_pending_1',
      ownerId: USER_1.uid,
      targetId: 'tgt_1',
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Old pending item',
      category: 'skills',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'task',
      estimatedMinutes: 30,
      timeBlock: 'morning',
      isDone: false,
      status: 'pending',
      aiRationale: 'Old schedule',
    });

    const previewRes = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30', '2026-12-01', '2026-12-02'],
        distributionMode: 'manual',
        availableMinutes: 300,
        unlimitedHorizon: true,
        loadFromFirestore: true,
      },
    });
    assert.equal(previewRes.status, 200);
    const previewResult = previewRes.json.result as Record<string, unknown>;
    assert.equal((previewResult.tasks as unknown[]).length, 20);

    // Inject transient 503 failure on the 2nd create batch (batch index 1)!
    let failOnSecondBatch = true;
    ctx.client.batchFaultHook = ({ callIndex }) => {
      if (failOnSecondBatch && callIndex === 2) {
        failOnSecondBatch = false;
        throw new FirestorePersistenceError({
          message: 'Firestore 503 unavailable mid-batch',
          code: 'transient_failure',
          httpStatus: 503,
          path: `users/${USER_1.uid}/tasks`,
          retryable: true,
        });
      }
    };

    const failedApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: previewRes.json.jobId },
    });
    assert.equal(failedApply.status, 503);
    assert.equal(failedApply.json.ok, false);

    // Batch 0 (8 tasks) staged, old_pending_1 STILL PRESENT (not deleted prematurely!), no revision created
    assert.equal(db.tasks.size, 9, '8 newly staged tasks + 1 preserved old_pending_1');
    assert.ok(db.tasks.has('old_pending_1'), 'Old schedule must remain intact when staging fails');
    assert.equal(db.scheduleRevisions.size, 0, 'Revision must NOT activate on partial failure');

    const midJobRes = await apiJson(
      ctx.baseUrl,
      `/api/distribution/jobs/${previewRes.json.jobId}`,
      { token: USER_1.idToken }
    );
    assert.equal((midJobRes.json.job as Record<string, unknown>).status, 'apply_failed');

    // Retry Apply after transient issue resolves -> idempotent partial-failure recovery!
    const retryApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: previewRes.json.jobId },
    });
    assert.equal(retryApply.status, 200);
    assert.equal(retryApply.json.ok, true);
    assert.equal(retryApply.json.recoveredFromPartialFailure, true);
    assert.equal((retryApply.json.skippedExistingTaskIds as string[]).length, 8);

    // Old pending task retired, all 20 new tasks present with ZERO duplicates, revision activated!
    assert.equal(db.tasks.has('old_pending_1'), false);
    assert.equal(db.tasks.size, 20);
    assert.equal(db.scheduleRevisions.size, 1);

    // Verify no batch exceeded 16 lookups
    for (const commit of ctx.client.committedBatches) {
      const lookups = commit.ops.reduce((s, o) => s + o.ruleLookups, 0);
      assert.ok(lookups <= 16, `Batch lookup count ${lookups} exceeded safe cap 16`);
    }

    // Explicit rollback deletes the 20 staged tasks and restores old_pending_1!
    const rollbackRes = await apiJson(
      ctx.baseUrl,
      `/api/distribution/revisions/${previewRes.json.revisionId}/rollback`,
      { method: 'POST', token: USER_1.idToken }
    );
    assert.equal(rollbackRes.status, 200);
    assert.equal(rollbackRes.json.rolledBack, true);
    assert.equal((rollbackRes.json.deletedStagedTaskIds as string[]).length, 20);
    assert.deepEqual(rollbackRes.json.restoredTaskIds, ['old_pending_1']);
    assert.equal(db.tasks.size, 1);
    assert.ok(db.tasks.has('old_pending_1'));
  } finally {
    await ctx.close();
  }
});

test('Phase 3 Firestore Rules: rejects unverified owner & rolls back on PERMISSION_DENIED while preserving prior schedule', async () => {
  const ctx = await withDistributionServer({});
  try {
    // 1) Unverified email blocked cleanly with 403
    const dbUnverified = ctx.client.ensureUser(USER_UNVERIFIED.uid);
    dbUnverified.targets.set('tgt_u', {
      id: 'tgt_u',
      ownerId: USER_UNVERIFIED.uid,
      title: 'Read Book',
      category: 'reading',
      unitLabel: 'chapters',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
    });

    const prevUnv = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_UNVERIFIED.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        availableMinutes: 120,
        loadFromFirestore: true,
      },
    });
    assert.equal(prevUnv.status, 200);

    const applyUnv = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_UNVERIFIED.idToken,
      body: { jobId: prevUnv.json.jobId },
    });
    assert.equal(applyUnv.status, 403);
    assert.equal(applyUnv.json.code, 'permission_denied');
    assert.equal(dbUnverified.tasks.size, 0);

    // 2) Simulated Firestore PERMISSION_DENIED on batch write triggers staged cleanup & preserves old schedule
    const db1 = ctx.client.ensureUser(USER_1.uid);
    db1.targets.set('tgt_1', {
      id: 'tgt_1',
      ownerId: USER_1.uid,
      title: 'Protected Schedule Test',
      category: 'business',
      unitLabel: 'hours',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
    });
    db1.tasks.set('existing_active_1', {
      id: 'existing_active_1',
      ownerId: USER_1.uid,
      targetId: 'tgt_1',
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Existing Active Task',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'hours',
      estimatedMinutes: 60,
      timeBlock: 'morning',
      isDone: false,
      status: 'pending',
      aiRationale: 'Existing',
    });

    const prev1 = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        availableMinutes: 180,
        loadFromFirestore: true,
      },
    });
    assert.equal(prev1.status, 200);

    ctx.client.batchFaultHook = () => {
      throw new FirestorePersistenceError({
        message: 'Missing or insufficient permissions.',
        code: 'permission_denied',
        httpStatus: 403,
        path: `users/${USER_1.uid}/tasks`,
        retryable: false,
      });
    };

    const failPerm = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: prev1.json.jobId },
    });
    assert.equal(failPerm.status, 403);
    assert.equal(failPerm.json.ok, false);
    assert.equal(db1.tasks.size, 1);
    assert.ok(db1.tasks.has('existing_active_1'));
    assert.equal(db1.scheduleRevisions.size, 0);
  } finally {
    await ctx.close();
  }
});

test('Phase 3 Unlimited-Horizon, Safety Limit & Hard-Constraint Pending classification', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db = ctx.client.ensureUser(USER_1.uid);
    // 1) Normal unlimited-horizon extension: 2-day initial horizon (240m/day), 720m workload -> extends smoothly to 3 days!
    db.targets.set('tgt_long', {
      id: 'tgt_long',
      ownerId: USER_1.uid,
      title: 'Deep Course Completion',
      category: 'skills',
      unitLabel: 'modules',
      totalUnits: 12,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
      estimatedMinutesPerUnit: 60,
      defaultSessionMinutes: 60,
      splittable: true,
    });
    // Hard-constraint impossible target (deadline in the past -> Pending, NOT error conflict)
    db.targets.set('tgt_past', {
      id: 'tgt_past',
      ownerId: USER_1.uid,
      title: 'Expired Promo Submission',
      category: 'business',
      unitLabel: 'task',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'medium',
      dueDate: '2026-11-20',
      paused: false,
      notes: '',
    });

    const extendedPreview = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'custom',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30', '2026-12-01'],
        availableMinutes: 240,
        unlimitedHorizon: true,
        horizonChunkDays: 2,
        maxHorizonDays: 30,
        loadFromFirestore: true,
      },
    });
    assert.equal(extendedPreview.status, 200);
    const res1 = extendedPreview.json.result as Record<string, unknown>;
    assert.equal(res1.horizonStatus, 'complete_with_pending');
    assert.equal(res1.safetyLimitReached, false);
    assert.ok((res1.extendedDatesCount as number) >= 1, 'Should extend future dates cleanly');

    const pending1 = res1.pendingItems as Array<Record<string, unknown>>;
    assert.equal(pending1.length, 1);
    assert.equal(pending1[0].targetId, 'tgt_past');
    assert.equal(pending1[0].hardConstraint, true);

    const errorConflicts = (res1.conflicts as Array<Record<string, unknown>>).filter(
      (c) => c.severity === 'error'
    );
    assert.equal(
      errorConflicts.length,
      0,
      'Horizon extension and hard-constraint pending items must not emit error capacity conflicts'
    );

    // 2) Safety limit test: huge workload with maxHorizonDays: 3 stops cleanly with incomplete status
    db.targets.set('tgt_huge', {
      id: 'tgt_huge',
      ownerId: USER_1.uid,
      title: 'Massive Archive Digitization',
      category: 'business',
      unitLabel: 'hours',
      totalUnits: 40,
      completedUnits: 0,
      priority: 'low',
      paused: false,
      notes: '',
      estimatedMinutesPerUnit: 60,
      defaultSessionMinutes: 60,
      splittable: true,
    });

    const limitPreview = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'custom',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30', '2026-12-01'],
        availableMinutes: 240,
        unlimitedHorizon: true,
        horizonChunkDays: 1,
        maxHorizonDays: 3,
        loadFromFirestore: true,
      },
    });
    assert.equal(limitPreview.status, 200);
    const res2 = limitPreview.json.result as Record<string, unknown>;
    assert.equal(res2.safetyLimitReached, true);
    assert.equal(res2.horizonStatus, 'incomplete');
    assert.equal(
      (res2.accounting as Record<string, unknown>).schedulingCompleteness,
      'incomplete'
    );
    assert.ok((res2.pendingItems as unknown[]).length >= 2, 'Remaining work stays visible, not dropped');
  } finally {
    await ctx.close();
  }
});

test('Phase 3 Data Integrity: preserves done/cancelled/locked/in_progress, partial progress, execution history, dependencies, and non-blocking Notion hook', async () => {
  let notionHookStarted = false;
  const ctx = await withDistributionServer({
    onAfterActivate: async () => {
      notionHookStarted = true;
      // Hang/fail simulation: must never block Apply HTTP 200!
      await new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Notion API timeout')), 20)
      );
    },
  });
  try {
    const db = ctx.client.ensureUser(USER_1.uid);
    db.targets.set('tgt_main', {
      id: 'tgt_main',
      ownerId: USER_1.uid,
      title: 'Launch Campaign',
      category: 'business',
      subcategoryId: 'sub_fab',
      subcategory: 'Fabricode',
      unitLabel: 'hours',
      totalUnits: 4,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
      estimatedMinutesPerUnit: 60,
      defaultSessionMinutes: 60,
      splittable: true,
    });

    db.targets.set('tgt_dep', {
      id: 'tgt_dep',
      ownerId: USER_1.uid,
      title: 'Multi-Step Catalog Build',
      category: 'business',
      subcategoryId: 'sub_fab',
      subcategory: 'Fabricode',
      unitLabel: 'sections',
      totalUnits: 3,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
      estimatedMinutesPerUnit: 60,
      defaultSessionMinutes: 60,
      splittable: true,
    });
    db.targets.set('tgt_must', {
      id: 'tgt_must',
      ownerId: USER_1.uid,
      title: 'Daily Tara Sync',
      category: 'business',
      subcategoryId: 'sub_tara_daily',
      subcategory: 'Tara',
      unitLabel: 'check',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'critical',
      paused: false,
      notes: '',
      defaultSessionMinutes: 30,
      splittable: false,
    });

    // Protected tasks + partial task + Personal Execution History
    db.tasks.set('task_done', {
      id: 'task_done',
      ownerId: USER_1.uid,
      targetId: 'tgt_main',
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Completed Task',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 1,
      unitLabel: 'hours',
      estimatedMinutes: 45,
      timeBlock: 'morning',
      scheduledTime: '08:00',
      isDone: true,
      status: 'done',
      aiRationale: 'Done',
    });
    db.tasks.set('task_cancelled', {
      id: 'task_cancelled',
      ownerId: USER_1.uid,
      targetId: 'tgt_main',
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Cancelled Task',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'hours',
      estimatedMinutes: 30,
      timeBlock: 'morning',
      isDone: false,
      status: 'cancelled',
      aiRationale: 'Cancelled',
    });
    db.tasks.set('task_locked', {
      id: 'task_locked',
      ownerId: USER_1.uid,
      targetId: 'tgt_main',
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Locked Meeting',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'hours',
      estimatedMinutes: 60,
      timeBlock: 'morning',
      scheduledTime: '09:00',
      isDone: false,
      locked: true,
      status: 'pending',
      aiRationale: 'Locked',
    });
    db.tasks.set('task_in_prog', {
      id: 'task_in_prog',
      ownerId: USER_1.uid,
      targetId: 'tgt_main',
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Active Timer Task',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'hours',
      estimatedMinutes: 45,
      timeBlock: 'afternoon',
      scheduledTime: '14:00',
      isDone: false,
      status: 'in_progress',
      aiRationale: 'Running now',
    });
    db.tasks.set('task_partial', {
      id: 'task_partial',
      ownerId: USER_1.uid,
      targetId: 'tgt_main',
      monthKey: '2026-11',
      dayDate: '2026-11-29',
      title: 'Partially Done Draft',
      category: 'business',
      plannedUnits: 4,
      completedUnits: 1,
      unitLabel: 'pages',
      estimatedMinutes: 120,
      timeBlock: 'morning',
      isDone: false,
      status: 'partially_complete',
      aiRationale: 'Resume remaining work',
    });

    // Personal Execution History records
    db.taskExecutionLogs.set('log_1', { id: 'log_1', taskId: 'task_done', durationMinutes: 42 });
    db.dailyReviews.set('rev_1', { id: 'rev_1', dayDate: '2026-11-29', energy: 'good' });
    db.performanceProfiles.set('default', { id: 'default', focusRatio: 0.92 });
    db.performanceSnapshots.set('snap_1', { id: 'snap_1', weekKey: '2026-W48' });

    const subcats: SubcategoryEntity[] = [
      {
        id: 'sub_fab',
        ownerId: USER_1.uid,
        categoryId: 'business',
        name: 'Fabricode',
        slug: 'fabricode',
        color: 'indigo',
        sortOrder: 1,
        status: 'active',
        recurrenceType: 'flexible',
        recurrenceConfig: {},
      },
      {
        id: 'sub_tara_daily',
        ownerId: USER_1.uid,
        categoryId: 'business',
        name: 'Tara',
        slug: 'tara',
        color: 'rose',
        sortOrder: 2,
        status: 'active',
        recurrenceType: 'daily',
        recurrenceConfig: {},
        schedulingPreferences: {
          workFrequency: 'daily',
          mustHappenDaily: true,
          completionUrgency: 'must_finish_today',
          preferredTimeWindows: ['morning'],
          timeFlexibility: 'preferred_time',
          minSessionMinutes: 25,
          maxSessionMinutes: 40,
        },
      },
    ];

    db.subcategories = subcats;

    const applyRes = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        previewRequest: {
          horizon: 'week',
          mode: 'rebalance',
          todayDate: '2026-11-30',
          datesToPlan: ['2026-11-30', '2026-12-01', '2026-12-02'],
          availableMinutes: 300,
          loadFromFirestore: true,
          targets: [
            db.targets.get('tgt_dep')!,
            db.targets.get('tgt_must')!,
          ],
          existingTasks: Array.from(db.tasks.values()),
        },
      },
    });

    assert.equal(applyRes.status, 200, JSON.stringify(applyRes.json));
    assert.equal(applyRes.json.ok, true);
    assert.equal(notionHookStarted, true, 'Non-blocking Notion hook should fire asynchronously');

    // Protected tasks untouched
    assert.equal(db.tasks.get('task_done')?.status, 'done');
    assert.equal(db.tasks.get('task_cancelled')?.status, 'cancelled');
    assert.equal(db.tasks.get('task_locked')?.locked, true);
    assert.equal(db.tasks.get('task_in_prog')?.status, 'in_progress');

    // Replaced partial task updated via staged continuation preserving completedUnits=1 & remaining 90m total
    assert.equal(db.tasks.has('task_partial'), false);
    const resumedParts = Array.from(db.tasks.values()).filter((t) =>
      String(t.title).includes('Partially Done Draft')
    );
    assert.ok(resumedParts.length >= 1, 'Partial task continuation must be persisted');
    assert.ok(
      resumedParts.some((t) => t.completedUnits === 1),
      'Preserved completedUnits=1 must carry onto continuation task'
    );
    const totalResumedMinutes = resumedParts.reduce(
      (sum, t) => sum + Number(t.estimatedMinutes || 0),
      0
    );
    assert.equal(totalResumedMinutes, 90);

    // Multi-step split tasks preserve valid persisted dependsOnTaskIds in chronological order
    const splitParts = Array.from(db.tasks.values())
      .filter((t) => String(t.title).includes('Multi-Step Catalog Build'))
      .sort(
        (a, b) =>
          String(a.dayDate).localeCompare(String(b.dayDate)) ||
          String(a.scheduledTime || '').localeCompare(String(b.scheduledTime || '')) ||
          Number(a.partIndex || 0) - Number(b.partIndex || 0)
      );
    assert.ok(splitParts.length >= 2);
    for (let i = 1; i < splitParts.length; i++) {
      const deps = splitParts[i].dependsOnTaskIds as string[] | undefined;
      assert.ok(Array.isArray(deps) && deps.includes(splitParts[i - 1].id));
    }

    // Regular Must recurring task appears once per planned date without duplicate occurrences
    const dailyTaraTasks = Array.from(db.tasks.values()).filter((t) => t.targetId === 'tgt_must');
    const seenDates = new Set(dailyTaraTasks.map((t) => t.dayDate));
    assert.equal(dailyTaraTasks.length, seenDates.size);
    assert.equal(dailyTaraTasks.length, 3);

    // Personal Execution History completely intact
    assert.equal(db.taskExecutionLogs.size, 1);
    assert.equal(db.dailyReviews.size, 1);
    assert.equal(db.performanceProfiles.size, 1);
    assert.equal(db.performanceSnapshots.size, 1);
  } finally {
    await ctx.close();
  }
});

test('Apply keeps what the user wrote on a task: description, notes and steps', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db = ctx.client.ensureUser(USER_1.uid);
    const modules = [
      { id: 'mod_1', title: 'Find the papers', estimatedMinutes: 20, status: 'done' },
      { id: 'mod_2', title: 'Fill in the form', estimatedMinutes: 40, status: 'pending', notes: 'Page 2 too' },
    ];
    db.tasks.set('task_own', {
      id: 'task_own',
      ownerId: USER_1.uid,
      targetId: 'general',
      monthKey: '2026-12',
      dayDate: '2026-12-01',
      title: 'Passport renewal',
      category: 'personal',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'step',
      estimatedMinutes: 60,
      timeBlock: 'afternoon',
      scheduledTime: '16:00',
      isDone: false,
      status: 'pending',
      description: 'At the regional office',
      notes: 'Bring two photos',
      measurementUnit: 'units',
      isCustom: true,
      modules,
      aiRationale: 'Added manually by user.',
    } as unknown as DistributionTaskInput & Record<string, unknown>);

    const res = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        previewRequest: { horizon: 'week', mode: 'plan', todayDate: '2026-11-30', loadFromFirestore: true },
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(db.tasks.has('task_own'), false, 'the old document is replaced');
    const planned = Array.from(db.tasks.values()).filter((t) => t.title === 'Passport renewal');
    assert.equal(planned.length, 1);
    const [task] = planned;
    assert.deepEqual([task.dayDate, task.scheduledTime], ['2026-12-01', '16:00']);
    assert.equal(task.description, 'At the regional office');
    assert.equal(task.notes, 'Bring two photos');
    assert.equal(task.measurementUnit, 'units');
    assert.equal(task.isCustom, true);
    assert.deepEqual(task.modules, modules);
  } finally {
    await ctx.close();
  }
});

test('Phase 3.5 Rules Audit: validates nested task maps/lists, target existence, user profile existence, and revision optional fields', () => {
  const validTask = {
    ownerId: USER_1.uid,
    targetId: 'tgt_valid',
    monthKey: '2026-11',
    dayDate: '2026-11-30',
    title: 'Deep Audit Session',
    category: 'business',
    environmentCategoryId: 'env_biz',
    subcategoryId: 'sub_fab',
    subcategory: 'Fabricode',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'session',
    estimatedMinutes: 45,
    timeBlock: 'morning',
    scheduledTime: '09:00',
    isDone: false,
    status: 'pending',
    scheduleRevision: 2,
    aiRationale: 'Fits morning focus window.',
    schedulingPreferences: {
      workFrequency: 'selected_days',
      selectedDays: [1, 3],
      customTimeRange: { startHHMM: '09:00', endHHMM: '11:00' },
      minSessionMinutes: 30,
      maxSessionMinutes: 60,
    },
    scheduleExplanation: {
      preferenceMatch: 'exact_preferred',
      summary: 'Scheduled inside morning focus block.',
      appliedConstraints: ['Morning window'],
      preferenceSource: 'target_explicit',
    },
    recurrence: {
      frequency: 'weekly',
      interval: 1,
      daysOfWeek: [1, 3],
      endDate: '2026-12-31',
    },
    modules: [
      { id: 'm1', title: 'Draft spec', estimatedMinutes: 45, status: 'pending' },
    ],
  };

  assert.equal(
    validateTaskDocForFirestoreRules({
      taskId: 'dtsk_valid_1',
      data: validTask,
      expectedOwnerId: USER_1.uid,
      validTargetIds: new Set(['tgt_valid']),
    }).valid,
    true
  );

  // Missing targetId in Firestore
  assert.equal(
    validateTaskDocForFirestoreRules({
      taskId: 'dtsk_bad_tgt',
      data: validTask,
      expectedOwnerId: USER_1.uid,
      validTargetIds: new Set(),
    }).valid,
    false
  );

  // Invalid nested scheduleExplanation (missing appliedConstraints)
  assert.equal(
    validateTaskDocForFirestoreRules({
      taskId: 'dtsk_bad_expl',
      data: {
        ...validTask,
        scheduleExplanation: { preferenceMatch: 'exact_preferred', summary: 'ok' },
      },
      expectedOwnerId: USER_1.uid,
      validTargetIds: new Set(['tgt_valid']),
    }).valid,
    false
  );

  // Invalid nested customTimeRange & selectedDays
  assert.equal(
    validateTaskDocForFirestoreRules({
      taskId: 'dtsk_bad_prefs',
      data: {
        ...validTask,
        schedulingPreferences: {
          selectedDays: [9],
          customTimeRange: { startHHMM: 'invalid', endHHMM: '10:00' },
        },
      },
      expectedOwnerId: USER_1.uid,
      validTargetIds: new Set(['tgt_valid']),
    }).valid,
    false
  );

  // Invalid ScheduleRevision distributionMode & modelId length
  assert.equal(
    validateScheduleRevisionDocForFirestoreRules({
      revisionId: 'drev_bad_1',
      data: {
        ownerId: USER_1.uid,
        triggerReason: 'Applied schedule',
        affectedTaskCount: 1,
        approved: true,
        summaryNote: 'Done',
        distributionMode: 'legacy_auto',
      },
      expectedOwnerId: USER_1.uid,
    }).valid,
    false
  );
});

test('Phase 3.5 Concurrency & Stale Schedule Guard: per-user lock blocks parallel Apply races and detects stale protected tasks', async () => {
  class SlowCommitMockClient extends MockDistributionFirestoreClient {
    releaseCommit?: () => void;
    override async commitBatch(
      authUser: AuthenticatedFirebaseUser,
      ops: BatchWriteOperation[]
    ): Promise<void> {
      if (this.releaseCommit) {
        await new Promise<void>((resolve) => {
          const done = resolve;
          const prev = this.releaseCommit!;
          this.releaseCommit = () => {
            prev();
            done();
          };
        });
      }
      return super.commitBatch(authUser, ops);
    }
  }

  const slowClient = new SlowCommitMockClient();
  const ctx = await withDistributionServer({ client: slowClient });
  try {
    const db = slowClient.ensureUser(USER_1.uid);
    db.targets.set('tgt_1', {
      id: 'tgt_1',
      ownerId: USER_1.uid,
      title: 'Concurrent Target',
      category: 'business',
      unitLabel: 'hours',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
    });

    const p1 = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        availableMinutes: 180,
        loadFromFirestore: true,
      },
    });
    const p2 = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        availableMinutes: 180,
        loadFromFirestore: true,
      },
    });
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);

    // Hold commitBatch open for job 1 while firing job 2 concurrently for the same uid
    let gateResolve!: () => void;
    const gate = new Promise<void>((resolve) => {
      gateResolve = resolve;
    });
    slowClient.releaseCommit = () => {};
    const originalCommit = slowClient.commitBatch.bind(slowClient);
    let enteredFirst = false;
    slowClient.commitBatch = async (authUser, ops) => {
      if (!enteredFirst) {
        enteredFirst = true;
        await gate;
      }
      slowClient.commitBatch = originalCommit;
      return MockDistributionFirestoreClient.prototype.commitBatch.call(slowClient, authUser, ops);
    };
    slowClient.releaseCommit = undefined;

    const req1 = apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: p1.json.jobId },
    });

    // Wait a tick so req1 acquires per-user lock and pauses inside commitBatch
    await new Promise((r) => setTimeout(r, 25));

    const req2 = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: p2.json.jobId },
    });
    assert.equal(req2.status, 409, 'Concurrent apply for another job of same uid must be rejected with 409');
    assert.equal(req2.json.code, 'conflict');

    gateResolve();
    const res1 = await req1;
    assert.equal(res1.status, 200);
    assert.equal(res1.json.ok, true);

    // Stale schedule guard: if an existing pending task becomes done after preview, Apply rejects cleanly
    db.tasks.set('pending_before_done', {
      id: 'pending_before_done',
      ownerId: USER_1.uid,
      targetId: 'tgt_1',
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Will Be Completed Before Apply',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'session',
      estimatedMinutes: 30,
      timeBlock: 'afternoon',
      isDone: false,
      status: 'pending',
      aiRationale: 'Initial',
    });

    const pStale = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        availableMinutes: 180,
        loadFromFirestore: true,
      },
    });
    assert.equal(pStale.status, 200);

    // Mutate task in Firestore after preview to done!
    const liveTask = db.tasks.get('pending_before_done')!;
    db.tasks.set('pending_before_done', { ...liveTask, isDone: true, status: 'done' });

    const staleApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: pStale.json.jobId },
    });
    assert.equal(staleApply.status, 422);
    assert.equal(staleApply.json.code, 'validation_failed');
  } finally {
    await ctx.close();
  }
});

test('Phase 3.5 Phase C/D Partial Failure Rollback & Legacy Pending Task Snapshot Restoration', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db = ctx.client.ensureUser(USER_1.uid);
    db.targets.set('tgt_1', {
      id: 'tgt_1',
      ownerId: USER_1.uid,
      title: 'Legacy Restore Test',
      category: 'business',
      unitLabel: 'task',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
    });

    // Legacy pending task with nullable/empty/extra fields that raw rules would reject without sanitization
    db.tasks.set('legacy_pending_1', {
      id: 'legacy_pending_1',
      ownerId: USER_1.uid,
      targetId: 'tgt_1',
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Legacy Pending Task',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'task',
      estimatedMinutes: 30,
      timeBlock: 'morning',
      scheduledTime: '' as unknown as string, // legacy empty string!
      notes: null as unknown as string, // legacy null!
      extraLegacyUiFlag: true, // disallowed extra key!
      isDone: false,
      status: 'pending',
      aiRationale: 'Legacy task',
    });

    const prev = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        availableMinutes: 180,
        loadFromFirestore: true,
      },
    });
    assert.equal(prev.status, 200);

    // Inject failure during Phase D (scheduleRevisions create) with rollbackOnFailure: true!
    ctx.client.batchFaultHook = ({ ops }) => {
      if (ops.some((op) => op.collection === 'scheduleRevisions')) {
        throw new FirestorePersistenceError({
          message: 'Revision activation failed',
          code: 'transient_failure',
          httpStatus: 503,
          path: `users/${USER_1.uid}/scheduleRevisions/${prev.json.revisionId}`,
          retryable: true,
        });
      }
    };

    const failAct = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: prev.json.jobId, rollbackOnFailure: true },
    });
    assert.equal(failAct.status, 503);
    assert.equal((failAct.json.error as Record<string, unknown>).failedStage, 'activate_revision');
    assert.equal((failAct.json.error as Record<string, unknown>).rolledBack, true);

    // Legacy pending task MUST be restored cleanly (and new staged tasks cleaned up)!
    assert.equal(db.tasks.size, 1);
    assert.ok(db.tasks.has('legacy_pending_1'), 'Sanitized legacy task must restore cleanly');
    assert.equal(db.scheduleRevisions.size, 0);

    // Re-run preview and apply cleanly, then test double rollback idempotency + blocked re-apply
    ctx.client.batchFaultHook = undefined;
    const prev2 = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        availableMinutes: 180,
        loadFromFirestore: true,
      },
    });
    const okApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: prev2.json.jobId },
    });
    assert.equal(okApply.status, 200);

    const rb1 = await apiJson(
      ctx.baseUrl,
      `/api/distribution/revisions/${prev2.json.revisionId}/rollback`,
      { method: 'POST', token: USER_1.idToken }
    );
    assert.equal(rb1.status, 200);
    assert.equal(rb1.json.rolledBack, true);
    assert.deepEqual(rb1.json.restoredTaskIds, ['legacy_pending_1']);

    // Repeated rollback is idempotent
    const rb2 = await apiJson(
      ctx.baseUrl,
      `/api/distribution/revisions/${prev2.json.revisionId}/rollback`,
      { method: 'POST', token: USER_1.idToken }
    );
    assert.equal(rb2.status, 200);
    assert.equal(rb2.json.alreadyRolledBack, true);

    // Re-applying a rolled-back revision returns 409 conflict
    const reApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: prev2.json.jobId },
    });
    assert.equal(reApply.status, 409);
  } finally {
    await ctx.close();
  }
});

test('Phase 3.5 DurableDistributionJobStore: survives server restarts, skips corrupt files, and detects container storage loss explicitly', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paceflow-dist-restart-'));
  const sharedClient = new MockDistributionFirestoreClient();
  const db = sharedClient.ensureUser(USER_1.uid);
  db.targets.set('tgt_1', {
    id: 'tgt_1',
    ownerId: USER_1.uid,
    title: 'Durable Launch Plan',
    category: 'business',
    unitLabel: 'task',
    totalUnits: 1,
    completedUnits: 0,
    priority: 'high',
    paused: false,
    notes: '',
  });

  let jobId = '';
  let revisionId = '';

  // Boot #1: create preview + partial apply_failed state
  const store1 = new DurableDistributionJobStore({ dir: tempDir });
  const ctx1 = await withDistributionServer({ client: sharedClient, store: store1 });
  try {
    const prev = await apiJson(ctx1.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        availableMinutes: 180,
        loadFromFirestore: true,
      },
    });
    assert.equal(prev.status, 200);
    jobId = String(prev.json.jobId);
    revisionId = String(prev.json.revisionId);

    // Drop a corrupt JSON file into tempDir to test corrupt cache resilience
    fs.writeFileSync(path.join(tempDir, 'corrupt_entry.json'), '{not valid json', 'utf8');
  } finally {
    await ctx1.close();
  }

  // Boot #2 (Supported Server Restart on same disk dir): reloads job and applies cleanly!
  const store2 = new DurableDistributionJobStore({ dir: tempDir });
  const diag2 = store2.getDiagnostics();
  assert.equal(diag2.restartedWithPersistedJobs, true);
  assert.equal(diag2.persistedJobCountOnBoot, 1);
  assert.equal(diag2.corruptFilesSkipped, 1);

  const ctx2 = await withDistributionServer({ client: sharedClient, store: store2 });
  try {
    const jobsList = await apiJson(ctx2.baseUrl, '/api/distribution/jobs', { token: USER_1.idToken });
    assert.equal(jobsList.status, 200);
    assert.equal((jobsList.json.jobs as unknown[]).length, 1);

    const applyAfterRestart = await apiJson(ctx2.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId, idempotencyKey: 'apply-key-restart-1' },
    });
    assert.equal(applyAfterRestart.status, 200);
    assert.equal(applyAfterRestart.json.ok, true);
  } finally {
    await ctx2.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  // Boot #3 (Container Recreation / Ephemeral Storage Wiped): fresh empty store while Firestore revision exists!
  const wipedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paceflow-dist-wiped-'));
  const store3 = new DurableDistributionJobStore({ dir: wipedDir });
  const ctx3 = await withDistributionServer({ client: sharedClient, store: store3 });
  try {
    // Querying lost jobId reports explicit 410 storageLossDetected instead of silent disappearance
    const lostJob = await apiJson(ctx3.baseUrl, `/api/distribution/jobs/${jobId}`, {
      token: USER_1.idToken,
    });
    assert.equal(lostJob.status, 410);
    assert.equal(lostJob.json.code, 'job_state_unavailable');
    assert.equal(lostJob.json.storageLossDetected, true);

    // Re-applying by revisionId detects existing Firestore revision cleanly and returns idempotent recovery
    const recoverApply = await apiJson(ctx3.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { revisionId },
    });
    assert.equal(recoverApply.status, 200);
    assert.equal(recoverApply.json.alreadyApplied, true);
    assert.equal(recoverApply.json.recoveredFromFirestore, true);
    assert.equal(recoverApply.json.storageLossDetected, true);

    // Attempting rollback when local snapshots were lost returns explicit 409 rollback_snapshots_unavailable
    const lostRollback = await apiJson(
      ctx3.baseUrl,
      `/api/distribution/revisions/${revisionId}/rollback`,
      { method: 'POST', token: USER_1.idToken }
    );
    assert.equal(lostRollback.status, 409);
    assert.equal(lostRollback.json.code, 'rollback_snapshots_unavailable');
    assert.equal(lostRollback.json.storageLossDetected, true);
  } finally {
    await ctx3.close();
    fs.rmSync(wipedDir, { recursive: true, force: true });
  }
});

test('Phase 3.5 Unlimited Horizon Safety-Limit Exhaustion & Zero-Capacity produces incomplete/pending status, NEVER error conflicts', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db = ctx.client.ensureUser(USER_1.uid);
    db.targets.set('tgt_work', {
      id: 'tgt_work',
      ownerId: USER_1.uid,
      title: 'Zero-Capacity Deferred Project',
      category: 'business',
      unitLabel: 'hours',
      totalUnits: 5,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
      estimatedMinutesPerUnit: 60,
      defaultSessionMinutes: 60,
      splittable: true,
    });

    // Zero availableMinutes across entire horizon -> exhausts maxHorizonDays: 5 safely
    const zeroCapPreview = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'custom',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30', '2026-12-01'],
        availableMinutes: 0,
        weekendMinutes: 0,
        unlimitedHorizon: true,
        horizonChunkDays: 2,
        maxHorizonDays: 5,
        loadFromFirestore: true,
      },
    });
    assert.equal(zeroCapPreview.status, 200);
    const res = zeroCapPreview.json.result as Record<string, unknown>;
    assert.equal(res.safetyLimitReached, true);
    assert.equal(res.horizonStatus, 'incomplete');
    const accounting = res.accounting as Record<string, unknown>;
    assert.equal(accounting.schedulingCompleteness, 'incomplete');
    assert.equal(accounting.unresolvedConflictsCount, 0, 'Safety-limit exhaustion must NOT emit unresolved error conflicts');

    const errorConflicts = (res.conflicts as Array<Record<string, unknown>>).filter(
      (c) => c.severity === 'error'
    );
    assert.equal(errorConflicts.length, 0);

    const pending = res.pendingItems as Array<Record<string, unknown>>;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, 'incomplete');
    assert.ok(String(pending[0].reason).includes('safety limit'));
  } finally {
    await ctx.close();
  }
});

test('Phase 5.6 Pagination: ProductionDistributionFirestoreClient cursor-paginates targets (>300), tasks (>800), and revisions (>30)', async () => {
  const mkDoc = (collectionId: string, id: string, extraFields: Record<string, unknown>) => ({
    name: `projects/hip-reach-1kpm1/databases/ai-studio-174844fe-1b03-4a31-a0a4-68375d635dde/documents/users/${USER_1.uid}/${collectionId}/${id}`,
    fields: {
      ownerId: { stringValue: USER_1.uid },
      ...extraFields,
    },
  });

  const targetDocs = Array.from({ length: 350 }, (_, i) => {
    const id = `tgt_${String(i).padStart(4, '0')}`;
    return mkDoc('targets', id, {
      title: { stringValue: `Target ${i}` },
      category: { stringValue: 'business' },
    });
  });

  const taskDocs = Array.from({ length: 850 }, (_, i) => {
    const id = `tsk_${String(i).padStart(4, '0')}`;
    return mkDoc('tasks', id, {
      title: { stringValue: `Task ${i}` },
      dayDate: { stringValue: '2026-11-30' },
      status: { stringValue: 'pending' },
    });
  });

  // Ensure item #40 (lexicographically later doc ID rev_0040) has the NEWEST createdAt so truncation at 30 would have missed it
  const revisionDocs = Array.from({ length: 45 }, (_, i) => {
    const id = `rev_${String(i).padStart(4, '0')}`;
    const createdAt = new Date(Date.UTC(2026, 10, 1, 0, i, 0)).toISOString();
    return mkDoc('scheduleRevisions', id, {
      triggerReason: { stringValue: 'manual' },
      affectedTaskCount: { integerValue: String(i) },
      approved: { booleanValue: true },
      summaryNote: { stringValue: `Revision ${i}` },
      createdAt: { stringValue: createdAt },
    });
  });

  const seenQueries: Array<{
    collectionId: string;
    cursor?: string;
    hasOrderByName: boolean;
  }> = [];

  const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}')) as {
      structuredQuery?: {
        from?: Array<{ collectionId?: string }>;
        orderBy?: Array<{ field?: { fieldPath?: string }; direction?: string }>;
        startAt?: { values?: Array<{ referenceValue?: string }>; before?: boolean };
        limit?: number;
      };
    };
    const sq = body.structuredQuery ?? {};
    const collectionId = sq.from?.[0]?.collectionId ?? '';
    const limit = sq.limit ?? 300;
    const cursor = sq.startAt?.values?.[0]?.referenceValue;
    const hasOrderByName =
      sq.orderBy?.[0]?.field?.fieldPath === '__name__' &&
      sq.orderBy?.[0]?.direction === 'ASCENDING';

    seenQueries.push({ collectionId, cursor, hasOrderByName });

    const dataset =
      collectionId === 'targets'
        ? targetDocs
        : collectionId === 'tasks'
          ? taskDocs
          : collectionId === 'scheduleRevisions'
            ? revisionDocs
            : [];

    let startIdx = 0;
    if (cursor) {
      const idx = dataset.findIndex((d) => d.name === cursor);
      startIdx = idx >= 0 ? idx + (sq.startAt?.before === false ? 1 : 0) : dataset.length;
    }

    const slice = dataset.slice(startIdx, startIdx + limit);
    return new Response(JSON.stringify(slice.map((document) => ({ document }))), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const prodClient = new ProductionDistributionFirestoreClient({ fetchImpl: mockFetch });
  const targets = await prodClient.listTargets(USER_1);
  assert.equal(targets.length, 350);
  assert.equal(targets[0].id, 'tgt_0000');
  assert.equal(targets[349].id, 'tgt_0349');

  const tasks = await prodClient.listTasks(USER_1);
  assert.equal(tasks.length, 850);
  assert.equal(tasks[0].id, 'tsk_0000');
  assert.equal(tasks[849].id, 'tsk_0849');

  const revisions = await prodClient.listRevisions(USER_1, 30);
  assert.equal(revisions.length, 30);
  // Most recent createdAt across all 45 docs must be rev_0044 (not dropped at page 30!)
  assert.equal(revisions[0].id, 'rev_0044');
  assert.equal(revisions[29].id, 'rev_0015');

  const targetQueries = seenQueries.filter((q) => q.collectionId === 'targets');
  assert.equal(targetQueries.length, 2);
  assert.equal(targetQueries[0].hasOrderByName, true);
  assert.equal(targetQueries[0].cursor, undefined);
  assert.ok(targetQueries[1].cursor?.endsWith('/targets/tgt_0299'));

  const taskQueries = seenQueries.filter((q) => q.collectionId === 'tasks');
  assert.equal(taskQueries.length, 3);
  assert.ok(taskQueries[1].cursor?.endsWith('/tasks/tsk_0299'));
  assert.ok(taskQueries[2].cursor?.endsWith('/tasks/tsk_0599'));
});

test('Phase 5.6 Persistence Diagnostics & Single-Instance Apply Mutex prevent overlapping applies and avoid leaking paths', async () => {
  const client = new MockDistributionFirestoreClient();
  const db = client.ensureUser(USER_1.uid);
  db.targets.set('tgt_lock', {
    id: 'tgt_lock',
    ownerId: USER_1.uid,
    title: 'Concurrent Apply Guard Target',
    category: 'business',
    unitLabel: 'step',
    totalUnits: 1,
    completedUnits: 0,
    priority: 'high',
    paused: false,
    notes: '',
  });

  const store = new DurableDistributionJobStore({ inMemoryOnly: true });
  const ctx = await withDistributionServer({ client, store });

  try {
    // 1. Diagnostics payload exposes sanitized persistence & single-instance lock metadata with zero paths
    const jobsRes = await apiJson(ctx.baseUrl, '/api/distribution/jobs', {
      token: USER_1.idToken,
    });
    assert.equal(jobsRes.status, 200);
    const sp = jobsRes.json.storePersistence as Record<string, unknown>;
    assert.equal(sp.storageScope, 'in_memory');
    assert.equal(sp.isEphemeralStorage, true);
    assert.equal(sp.multiInstanceShared, false);
    assert.equal(sp.concurrencyLockScope, 'single_instance');
    assert.equal(JSON.stringify(sp).includes('/tmp'), false);
    assert.equal(JSON.stringify(sp).includes('directoryPath'), false);

    // 2. Preview a job to apply
    const prev = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        distributionMode: 'manual',
        availableMinutes: 120,
        loadFromFirestore: true,
      },
    });
    assert.equal(prev.status, 200);
    const jobId = String(prev.json.jobId);
    const job = (await store.getJob(USER_1.uid, jobId))!;

    // 3. Inject an in-flight pause on the first Firestore commitBatch so a second concurrent apply catches the mutex
    let signalFirstCommitEntered!: () => void;
    const firstCommitEntered = new Promise<void>((resolve) => {
      signalFirstCommitEntered = resolve;
    });
    let releaseFirstCommit!: () => void;
    const firstCommitGate = new Promise<void>((resolve) => {
      releaseFirstCommit = resolve;
    });

    const slowClient: DistributionFirestoreClient = {
      usesUserTokenRules: () => client.usesUserTokenRules(),
      verifyUserDocumentExists: (u) => client.verifyUserDocumentExists(u),
      listTargets: (u) => client.listTargets(u),
      listTasks: (u) => client.listTasks(u),
      listRevisions: (u, l) => client.listRevisions(u, l),
      getRevision: (u, id) => client.getRevision(u, id),
      loadWorkspaceContext: (u) => client.loadWorkspaceContext(u),
      async commitBatch(u, ops) {
        signalFirstCommitEntered();
        await firstCommitGate;
        return client.commitBatch(u, ops);
      },
    };

    const firstApplyPromise = applyDistributionRevision({
      authUser: USER_1,
      job,
      store,
      client: slowClient,
      options: { applyIdempotencyKey: 'mutex-1' },
    });

    await firstCommitEntered;

    // Concurrent second apply for the same user MUST reject cleanly with 409 retryable conflict before mutating anything
    await assert.rejects(
      () =>
        applyDistributionRevision({
          authUser: USER_1,
          job,
          store,
          client,
          options: { applyIdempotencyKey: 'mutex-2' },
        }),
      (err: unknown) => {
        assert.ok(err instanceof FirestorePersistenceError);
        assert.equal(err.code, 'conflict');
        assert.equal(err.httpStatus, 409);
        assert.equal(err.retryable, true);
        return true;
      }
    );

    releaseFirstCommit();
    const firstOutcome = await firstApplyPromise;
    assert.equal(firstOutcome.ok, true);
    assert.equal(firstOutcome.alreadyApplied, false);

    // Sequential retry after lock releases returns clean idempotent result
    const secondOutcome = await applyDistributionRevision({
      authUser: USER_1,
      job: (await store.getJob(USER_1.uid, jobId))!,
      store,
      client,
      options: { applyIdempotencyKey: 'mutex-2' },
    });
    assert.equal(secondOutcome.ok, true);
    assert.equal(secondOutcome.alreadyApplied, true);
  } finally {
    await ctx.close();
  }
});

test('Targeted Regression: Recurring multi-date + Partial Completion -> Apply -> Reload -> History -> Revision Details -> Rollback preserving protected tasks', async () => {
  const { db } = createInMemoryAdminFirestore();
  const client = new MockDistributionFirestoreClient();
  const userDb = client.ensureUser(USER_1.uid);

  const dailySub: SubcategoryEntity = {
    id: 'sub_daily_reg',
    ownerId: USER_1.uid,
    categoryId: 'health',
    name: 'Daily Drill',
    slug: 'daily-drill',
    color: 'emerald',
    sortOrder: 1,
    status: 'active',
    recurrenceType: 'daily',
    recurrenceConfig: {},
    schedulingPreferences: {
      workFrequency: 'daily',
      mustHappenDaily: true,
    },
  };

  userDb.targets.set('tgt_rec', {
    id: 'tgt_rec',
    ownerId: USER_1.uid,
    title: 'Daily Mobility',
    category: 'health',
    subcategoryId: 'sub_daily_reg',
    subcategory: 'Daily Drill',
    unitLabel: 'session',
    totalUnits: 2,
    completedUnits: 0,
    priority: 'critical',
    paused: false,
    notes: '',
    defaultSessionMinutes: 30,
    splittable: false,
  });
  userDb.targets.set('tgt_partial', {
    id: 'tgt_partial',
    ownerId: USER_1.uid,
    title: 'Audit Inventory',
    category: 'business',
    unitLabel: 'boxes',
    totalUnits: 4,
    completedUnits: 1,
    priority: 'high',
    paused: false,
    notes: '',
    estimatedMinutesPerUnit: 20,
    splittable: true,
  });

  // Protected tasks (MUST remain completely untouched through Apply + Rollback)
  userDb.tasks.set('prot_done', {
    id: 'prot_done',
    ownerId: USER_1.uid,
    targetId: 'tgt_partial',
    monthKey: '2026-11',
    dayDate: '2026-11-30',
    title: 'Protected Done',
    category: 'business',
    plannedUnits: 1,
    completedUnits: 1,
    unitLabel: 'boxes',
    estimatedMinutes: 20,
    timeBlock: 'morning',
    scheduledTime: '08:00',
    isDone: true,
    status: 'done',
    aiRationale: 'Done',
  });
  userDb.tasks.set('prot_locked', {
    id: 'prot_locked',
    ownerId: USER_1.uid,
    targetId: 'tgt_partial',
    monthKey: '2026-11',
    dayDate: '2026-11-30',
    title: 'Protected Locked',
    category: 'business',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'boxes',
    estimatedMinutes: 30,
    timeBlock: 'morning',
    scheduledTime: '09:00',
    isDone: false,
    locked: true,
    status: 'pending',
    aiRationale: 'Locked',
  });
  userDb.tasks.set('prot_in_prog', {
    id: 'prot_in_prog',
    ownerId: USER_1.uid,
    targetId: 'tgt_partial',
    monthKey: '2026-11',
    dayDate: '2026-11-30',
    title: 'Protected In Progress',
    category: 'business',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'boxes',
    estimatedMinutes: 30,
    timeBlock: 'afternoon',
    scheduledTime: '14:00',
    isDone: false,
    status: 'in_progress',
    aiRationale: 'Running',
  });
  userDb.tasks.set('prot_cancelled', {
    id: 'prot_cancelled',
    ownerId: USER_1.uid,
    targetId: 'tgt_partial',
    monthKey: '2026-11',
    dayDate: '2026-11-30',
    title: 'Protected Cancelled',
    category: 'business',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'boxes',
    estimatedMinutes: 20,
    timeBlock: 'evening',
    isDone: false,
    status: 'cancelled',
    aiRationale: 'Cancelled',
  });

  // Replaceable pending + partially complete tasks (must restore cleanly on Rollback)
  userDb.tasks.set('old_pending_repl', {
    id: 'old_pending_repl',
    ownerId: USER_1.uid,
    targetId: 'tgt_partial',
    monthKey: '2026-11',
    dayDate: '2026-11-30',
    title: 'Prior Replaceable Task',
    category: 'business',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'boxes',
    estimatedMinutes: 30,
    timeBlock: 'morning',
    isDone: false,
    status: 'pending',
    aiRationale: 'Old plan',
  });
  userDb.tasks.set('partial_repl', {
    id: 'partial_repl',
    ownerId: USER_1.uid,
    targetId: 'tgt_partial',
    monthKey: '2026-11',
    dayDate: '2026-11-30',
    title: 'Partially Audited Shelf',
    category: 'business',
    plannedUnits: 4,
    completedUnits: 1,
    unitLabel: 'boxes',
    estimatedMinutes: 80, // 3/4 remaining => 60m
    timeBlock: 'morning',
    isDone: false,
    status: 'partially_complete',
    aiRationale: 'Continue remaining work',
  });

  let jobId = '';
  let revisionId = '';
  let createdTaskIds: string[] = [];

  userDb.subcategories = [dailySub];

  // Boot 1: Preview -> Apply
  const ctx1 = await withDistributionServer({
    client,
    store: new FirestoreDistributionJobStore({ db }),
    lockManager: new FirestoreDistributionLockManager({ db, instanceId: 'boot_1' }),
  });
  try {
    const prev = await apiJson(ctx1.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'custom',
        mode: 'rebalance',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30', '2026-12-01'],
        availableMinutes: 240,
        dailyAvailabilityOverrides: { '2026-12-01': 0 },
        loadFromFirestore: true,
        idempotencyKey: 'reg-preview-1',
      },
    });
    assert.equal(prev.status, 200);
    jobId = String(prev.json.jobId);
    revisionId = String(prev.json.revisionId);

    const prevRes = prev.json.result as Record<string, unknown>;
    const scheduled = prevRes.tasks as Array<Record<string, unknown>>;
    assert.ok(scheduled.some((t) => t.targetId === 'tgt_rec' && t.dayDate === '2026-11-30'));
    const partialDrafts = scheduled.filter((t) => t.sourceTaskId === 'partial_repl');
    assert.equal(partialDrafts.length, 2);
    for (const part of partialDrafts) {
      assert.equal(part.completedUnits, 1);
    }
    assert.equal(
      partialDrafts.reduce((sum, p) => sum + Number(p.estimatedMinutes || 0), 0),
      60
    );

    const pending = prevRes.pendingItems as Array<Record<string, unknown>>;
    assert.ok(pending.some((p) => p.targetId === 'tgt_rec' && p.dayDate === '2026-12-01'));

    const applyRes = await apiJson(ctx1.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        jobId,
        idempotencyKey: 'reg-apply-1',
        revisionTag: 'regression-cycle-v1',
      },
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.ok, true);
    createdTaskIds = applyRes.json.createdTaskIds as string[];
    assert.ok(createdTaskIds.length >= 2);
    assert.equal(userDb.tasks.has('old_pending_repl'), false);
    assert.equal(userDb.tasks.has('partial_repl'), false);
  } finally {
    await ctx1.close();
  }

  // Boot 2: Simulated Reload -> History -> Revision Details -> Rollback
  const ctx2 = await withDistributionServer({
    client,
    store: new FirestoreDistributionJobStore({ db }),
    lockManager: new FirestoreDistributionLockManager({ db, instanceId: 'boot_2' }),
  });
  try {
    const jobsRes = await apiJson(ctx2.baseUrl, '/api/distribution/jobs', {
      token: USER_1.idToken,
    });
    assert.equal(jobsRes.status, 200);
    const jobsList = jobsRes.json.jobs as Array<Record<string, unknown>>;
    assert.equal(jobsList.length, 1);
    assert.equal(jobsList[0].jobId, jobId);
    assert.equal(jobsList[0].status, 'approved');

    const historyRes = await apiJson(ctx2.baseUrl, '/api/distribution/revisions', {
      token: USER_1.idToken,
    });
    assert.equal(historyRes.status, 200);
    const revs = historyRes.json.revisions as Array<Record<string, unknown>>;
    assert.equal(revs.length, 1);
    assert.equal(revs[0].id, revisionId);
    assert.equal(revs[0].status, 'approved');
    assert.equal(revs[0].jobStateAvailable, true);

    const detailRes = await apiJson(
      ctx2.baseUrl,
      `/api/distribution/revisions/${revisionId}`,
      { token: USER_1.idToken }
    );
    assert.equal(detailRes.status, 200);
    assert.equal((detailRes.json.revision as Record<string, unknown>).id, revisionId);
    assert.equal(detailRes.json.jobStateAvailable, true);
    assert.equal(detailRes.json.storageLossDetected, false);
    assert.equal(detailRes.json.rolledBackInFirestore, false);

    // Rollback
    const rbRes = await apiJson(
      ctx2.baseUrl,
      `/api/distribution/revisions/${revisionId}/rollback`,
      { method: 'POST', token: USER_1.idToken }
    );
    assert.equal(rbRes.status, 200);
    assert.equal(rbRes.json.rolledBack, true);

    // Verify staged tasks removed & previous schedule (including partial task progress!) restored
    for (const id of createdTaskIds) {
      assert.equal(userDb.tasks.has(id), false, `Staged task ${id} should be deleted on rollback`);
    }
    assert.equal(userDb.tasks.has('old_pending_repl'), true);
    assert.equal(userDb.tasks.get('partial_repl')?.completedUnits, 1);
    assert.equal(userDb.tasks.get('partial_repl')?.status, 'partially_complete');

    // Verify all 4 protected tasks remain untouched
    assert.equal(userDb.tasks.get('prot_done')?.status, 'done');
    assert.equal(userDb.tasks.get('prot_done')?.isDone, true);
    assert.equal(userDb.tasks.get('prot_locked')?.locked, true);
    assert.equal(userDb.tasks.get('prot_in_prog')?.status, 'in_progress');
    assert.equal(userDb.tasks.get('prot_cancelled')?.status, 'cancelled');

    // Verify History & Revision Detail reflect rollback
    const detailAfter = await apiJson(
      ctx2.baseUrl,
      `/api/distribution/revisions/${revisionId}`,
      { token: USER_1.idToken }
    );
    assert.equal(detailAfter.status, 200);
    assert.equal((detailAfter.json.job as Record<string, unknown>).status, 'rolled_back');
    assert.equal(detailAfter.json.rolledBackInFirestore, true);
  } finally {
    await ctx2.close();
  }
});

test('FirestoreDistributionJobStore: persists and hydrates >50 chunks with default chunking without truncation', async () => {
  const { db, docs, batchOpCounts } = createInMemoryAdminFirestore();
  const writerStore = new FirestoreDistributionJobStore({ db });
  const readerStore = new FirestoreDistributionJobStore({ db });

  // ~24.8MB note forces >=55 default 450,000-char chunks (> the previous 50-chunk read cap)
  const hugeNote = 'A'.repeat(24_800_000);
  const tailMarker = 'TAIL_MARKER_CHUNK_55_PLUS';
  const nowIso = '2026-12-02T08:00:00.000Z';

  await writerStore.createJob({
    jobId: 'djob_gt50_chunks',
    ownerId: USER_1.uid,
    revisionId: 'drev_gt50_chunks',
    status: 'approved',
    distributionMode: 'manual',
    horizon: 'week',
    unlimitedHorizon: true,
    maxHorizonDays: 60,
    requestSnapshot: {
      horizon: 'week',
      mode: 'rebalance',
      distributionMode: 'manual',
      todayDate: '2026-12-02',
      monthKey: '2026-12',
      datesToPlan: ['2026-12-02'],
      timeZone: 'UTC',
      situationNote: `${hugeNote}${tailMarker}`,
      targets: [],
      existingTasks: [],
    },
    applyProgress: {
      revisionId: 'drev_gt50_chunks',
      scheduleRevisionNumber: 2,
      totalCreateBatches: 1,
      completedCreateBatches: 1,
      stagedTaskIds: ['dtsk_1'],
      totalRetireBatches: 1,
      completedRetireBatches: 1,
      retiredTaskIds: ['old_1'],
      replacedTaskSnapshots: [
        {
          taskId: 'old_1',
          data: {
            ownerId: USER_1.uid,
            targetId: 'general',
            monthKey: '2026-12',
            dayDate: '2026-12-02',
            title: 'Preserved Snapshot After Chunk 55',
            category: 'business',
            plannedUnits: 1,
            completedUnits: 0,
            unitLabel: 'task',
            estimatedMinutes: 30,
            timeBlock: 'morning',
            isDone: false,
            aiRationale: 'Preserved snapshot',
          },
        },
      ],
    },
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  });

  const parentDoc = docs.get(`users/${USER_1.uid}/distributionJobs/djob_gt50_chunks`);
  assert.equal(parentDoc?.snapshotStorage, 'chunked');
  assert.ok(Number(parentDoc?.chunkCount) > 50, `Expected >50 chunks, got ${String(parentDoc?.chunkCount)}`);
  assert.ok(
    batchOpCounts.length >= 2,
    'Payload >24MB must split across multiple batches to stay below batch byte limits'
  );

  const hydrated = await readerStore.getJob(USER_1.uid, 'djob_gt50_chunks');
  assert.ok(hydrated);
  assert.equal(hydrated.requestSnapshot.situationNote?.length, hugeNote.length + tailMarker.length);
  assert.ok(hydrated.requestSnapshot.situationNote?.endsWith(tailMarker));
  assert.equal(hydrated.applyProgress?.replacedTaskSnapshots.length, 1);
  assert.equal(hydrated.applyProgress?.replacedTaskSnapshots[0].taskId, 'old_1');
});

test('FirestoreDistributionJobStore: safely chunks >499 chunks across multiple WriteBatches and restores full payload', async () => {
  const { db, docs, batchOpCounts } = createInMemoryAdminFirestore();
  // Use 1,600-char chunks with a ~900KB payload -> >560 chunks (>499 single-WriteBatch ceiling)
  const writerStore = new FirestoreDistributionJobStore({ db, chunkSizeChars: 1_600 });
  const readerStore = new FirestoreDistributionJobStore({ db, chunkSizeChars: 1_600 });

  const largeNote = Array.from({ length: 180_000 }, (_, i) => `seg${i % 10}:`).join('');
  const nowIso = '2026-12-02T08:05:00.000Z';

  await writerStore.createJob({
    jobId: 'djob_gt499_chunks',
    ownerId: USER_1.uid,
    revisionId: 'drev_gt499_chunks',
    status: 'approved',
    distributionMode: 'manual',
    horizon: 'month',
    unlimitedHorizon: true,
    maxHorizonDays: 60,
    requestSnapshot: {
      horizon: 'month',
      mode: 'rebalance',
      distributionMode: 'manual',
      todayDate: '2026-12-02',
      monthKey: '2026-12',
      datesToPlan: ['2026-12-02'],
      timeZone: 'UTC',
      situationNote: largeNote,
      targets: [],
      existingTasks: [],
    },
    applyProgress: {
      revisionId: 'drev_gt499_chunks',
      scheduleRevisionNumber: 3,
      totalCreateBatches: 1,
      completedCreateBatches: 1,
      stagedTaskIds: ['dtsk_a'],
      totalRetireBatches: 1,
      completedRetireBatches: 1,
      retiredTaskIds: ['old_a'],
      replacedTaskSnapshots: [
        {
          taskId: 'old_a',
          data: {
            ownerId: USER_1.uid,
            targetId: 'general',
            monthKey: '2026-12',
            dayDate: '2026-12-02',
            title: 'Final Snapshot Inside >499 Chunk Job',
            category: 'business',
            plannedUnits: 1,
            completedUnits: 0,
            unitLabel: 'task',
            estimatedMinutes: 45,
            timeBlock: 'morning',
            isDone: false,
            aiRationale: 'Snapshot test',
          },
        },
      ],
    },
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  });

  const parentDoc = docs.get(`users/${USER_1.uid}/distributionJobs/djob_gt499_chunks`);
  const totalChunks = Number(parentDoc?.chunkCount);
  assert.ok(totalChunks > 499, `Expected >499 chunks, got ${totalChunks}`);
  assert.ok(batchOpCounts.length >= 2, 'Expected multiple WriteBatch commits');
  for (const opCount of batchOpCounts) {
    assert.ok(opCount <= 400, `Each batch must remain <=400 ops, got ${opCount}`);
  }
  assert.ok(
    docs.has(`users/${USER_1.uid}/distributionJobs/djob_gt499_chunks/chunks/chunk_${totalChunks - 1}`)
  );

  const hydratedById = await readerStore.getJob(USER_1.uid, 'djob_gt499_chunks');
  assert.ok(hydratedById);
  assert.equal(hydratedById.requestSnapshot.situationNote, largeNote);
  assert.equal(hydratedById.applyProgress?.replacedTaskSnapshots[0].taskId, 'old_a');

  const hydratedByRev = await readerStore.getJobByRevisionId(USER_1.uid, 'drev_gt499_chunks');
  assert.ok(hydratedByRev);
  assert.equal(hydratedByRev.requestSnapshot.situationNote, largeNote);
});

test('Rollback reloads current Apply progress after acquiring the lock instead of using a stale preview snapshot', async () => {
  const { db } = createInMemoryAdminFirestore();
  const store = new FirestoreDistributionJobStore({ db });
  const client = new MockDistributionFirestoreClient();
  const userDb = client.ensureUser(USER_1.uid);
  userDb.targets.set('tgt_stale_rollback', {
    id: 'tgt_stale_rollback',
    ownerId: USER_1.uid,
    title: 'Stale Rollback Target',
    category: 'skills',
    unitLabel: 'task',
    totalUnits: 1,
    completedUnits: 0,
    priority: 'high',
    paused: false,
    notes: '',
    defaultSessionMinutes: 20,
    splittable: false,
  });
  userDb.tasks.set('old_stale_rollback', {
    id: 'old_stale_rollback',
    ownerId: USER_1.uid,
    targetId: 'tgt_stale_rollback',
    monthKey: '2026-12',
    dayDate: '2026-12-02',
    title: 'Prior Pending Task',
    category: 'skills',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'task',
    estimatedMinutes: 20,
    timeBlock: 'morning',
    isDone: false,
    status: 'pending',
    aiRationale: 'Prior schedule',
  });

  const lockManager = new FirestoreDistributionLockManager({ db, instanceId: 'stale_rb_inst' });
  const server = await withDistributionServer({ client, store, lockManager });
  let stalePreviewJob: DistributionJobRecord | null = null;
  try {
    const preview = await apiJson(server.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        todayDate: '2026-12-02',
        datesToPlan: ['2026-12-02', '2026-12-03'],
        availableMinutes: 300,
        loadFromFirestore: true,
      },
    });
    assert.equal(preview.status, 200);
    stalePreviewJob = await store.getJob(USER_1.uid, String(preview.json.jobId));
    assert.ok(stalePreviewJob);
    assert.equal(stalePreviewJob!.status, 'preview_ready');
    assert.equal(stalePreviewJob!.applyProgress, undefined);
  } finally {
    await server.close();
  }

  const applied = await applyDistributionRevision({
    authUser: USER_1,
    job: stalePreviewJob!,
    store,
    client,
    lockManager,
  });
  assert.equal(applied.ok, true);
  assert.equal((await store.getJob(USER_1.uid, stalePreviewJob!.jobId))?.status, 'approved');
  assert.equal(userDb.tasks.has('old_stale_rollback'), false);

  // Deliberately pass the pre-Apply preview object. Rollback must reload the
  // approved job's complete snapshots and progress after it acquires the lock.
  const rolledBack = await rollbackDistributionRevision({
    authUser: USER_1,
    job: stalePreviewJob!,
    store,
    client,
    lockManager,
  });
  assert.equal(rolledBack.rolledBack, true);
  assert.equal(rolledBack.job.status, 'rolled_back');
  assert.equal(userDb.tasks.has('old_stale_rollback'), true);
  assert.equal(userDb.tasks.size, 1);
});

test('FirestoreDistributionLockManager: renews long-running Apply lease via heartbeat, aborts on Apply lock expiry, and recovers cleanly', async () => {
  let fakeNowMs = Date.parse('2026-12-02T09:00:00Z');
  const { db, docs } = createInMemoryAdminFirestore();
  const store = new FirestoreDistributionJobStore({ db, nowFn: () => fakeNowMs });
  const client = new MockDistributionFirestoreClient();
  const userDb = client.ensureUser(USER_1.uid);

  // 18 distinct targets -> 3 create batches (8 + 8 + 2) under 16-lookup batch cap
  for (let i = 1; i <= 18; i++) {
    userDb.targets.set(`tgt_app_${i}`, {
      id: `tgt_app_${i}`,
      ownerId: USER_1.uid,
      title: `Apply Target ${i}`,
      category: 'skills',
      unitLabel: 'task',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'medium',
      paused: false,
      notes: '',
      defaultSessionMinutes: 20,
      splittable: false,
    });
  }
  userDb.tasks.set('old_apply_pending', {
    id: 'old_apply_pending',
    ownerId: USER_1.uid,
    targetId: 'tgt_app_1',
    monthKey: '2026-12',
    dayDate: '2026-12-02',
    title: 'Prior Pending Task',
    category: 'skills',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'task',
    estimatedMinutes: 20,
    timeBlock: 'morning',
    isDone: false,
    status: 'pending',
    aiRationale: 'Old schedule',
  });

  // 1. Long-running healthy Apply (> short 120ms TTL) succeeds via lease renewal heartbeat
  const server = await withDistributionServer({
    client,
    store,
    lockManager: new FirestoreDistributionLockManager({ db, instanceId: 'hb_inst', leaseDurationMs: 1_000 }),
  });
  let jobId = '';
  try {
    const prev = await apiJson(server.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        todayDate: '2026-12-02',
        datesToPlan: ['2026-12-02', '2026-12-03', '2026-12-04'],
        availableMinutes: 300,
        unlimitedHorizon: true,
        loadFromFirestore: true,
      },
    });
    assert.equal(prev.status, 200);
    jobId = String(prev.json.jobId);
  } finally {
    await server.close();
  }

  const jobForHeartbeat = (await store.getJob(USER_1.uid, jobId))!;
  let seenRenewalCount = 0;
  const shortTtlLockMgr = new FirestoreDistributionLockManager({
    db,
    instanceId: 'hb_live_inst',
    leaseDurationMs: 1_000,
  });
  const origRenew = shortTtlLockMgr.renewLock.bind(shortTtlLockMgr);
  shortTtlLockMgr.renewLock = async (lease, ms) => {
    const res = await origRenew(lease, ms);
    seenRenewalCount = Math.max(seenRenewalCount, res.renewalCount ?? 0);
    return res;
  };
  let hbBatchDelayCount = 0;
  client.batchFaultHook = () => {
    hbBatchDelayCount++;
  };
  const baseCommit = client.commitBatch.bind(client);
  const delayedClient: DistributionFirestoreClient = {
    usesUserTokenRules: () => client.usesUserTokenRules(),
    verifyUserDocumentExists: (u) => client.verifyUserDocumentExists(u),
    listTargets: (u) => client.listTargets(u),
    listTasks: (u) => client.listTasks(u),
    listRevisions: (u, l) => client.listRevisions(u, l),
    getRevision: (u, id) => client.getRevision(u, id),
    loadWorkspaceContext: (u) => client.loadWorkspaceContext(u),
    async commitBatch(u, ops) {
      await new Promise((r) => setTimeout(r, 420));
      return baseCommit(u, ops);
    },
  };

  // Run 5 batches * 420ms = ~2.1s (> 1,000ms TTL): heartbeat renews lock automatically and Apply succeeds!
  const hbOutcome = await applyDistributionRevision({
    authUser: USER_1,
    job: jobForHeartbeat,
    store,
    client: delayedClient,
    lockManager: shortTtlLockMgr,
  });
  assert.equal(hbOutcome.ok, true);
  assert.ok(seenRenewalCount >= 1, `Expected heartbeat renewal >=1, got ${seenRenewalCount}`);
  assert.ok(hbBatchDelayCount >= 4);
  assert.equal(userDb.scheduleRevisions.size, 1);

  // Clean up tasks/revisions for expiry test
  userDb.tasks.clear();
  userDb.scheduleRevisions.clear();
  userDb.tasks.set('old_exp_pending', {
    id: 'old_exp_pending',
    ownerId: USER_1.uid,
    targetId: 'tgt_app_1',
    monthKey: '2026-12',
    dayDate: '2026-12-02',
    title: 'Prior Pending For Expiry Test',
    category: 'skills',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'task',
    estimatedMinutes: 20,
    timeBlock: 'morning',
    isDone: false,
    status: 'pending',
    aiRationale: 'Old schedule',
  });

  // 2. Lock expiry during Apply batch loop stops ALL further mutations before batch 1
  const serverExp = await withDistributionServer({
    client,
    store,
    lockManager: new FirestoreDistributionLockManager({ db, instanceId: 'exp_preview' }),
  });
  let expJobId = '';
  try {
    const prev2 = await apiJson(serverExp.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        todayDate: '2026-12-02',
        datesToPlan: ['2026-12-02', '2026-12-03', '2026-12-04'],
        availableMinutes: 300,
        unlimitedHorizon: true,
        loadFromFirestore: true,
      },
    });
    assert.equal(prev2.status, 200);
    expJobId = String(prev2.json.jobId);
  } finally {
    await serverExp.close();
  }

  fakeNowMs = Date.parse('2026-12-02T09:00:00Z');
  const expLockMgr = new FirestoreDistributionLockManager({
    db,
    instanceId: 'exp_inst_A',
    leaseDurationMs: 30_000,
    nowFn: () => fakeNowMs,
  });

  let commitCallsDuringExpiredApply = 0;
  client.batchFaultHook = () => {
    commitCallsDuringExpiredApply++;
    if (commitCallsDuringExpiredApply === 1) {
      // Simulate clock expiring past 30s TTL after batch 0 commits
      fakeNowMs += 31_000;
    }
  };

  await assert.rejects(
    async () =>
      applyDistributionRevision({
        authUser: USER_1,
        job: { ...(await store.getJob(USER_1.uid, expJobId))! },
        store,
        client,
        lockManager: expLockMgr,
        options: { rollbackOnFailure: true },
      }),
    (err: unknown) => {
      assert.ok(err instanceof FirestorePersistenceError);
      assert.equal(err.code, 'conflict');
      assert.equal(err.httpStatus, 409);
      return true;
    }
  );

  // Batch 0 committed (8 tasks), batch 1..N + retire + activate NEVER executed, old_exp_pending intact!
  assert.equal(commitCallsDuringExpiredApply, 1);
  assert.equal(userDb.tasks.has('old_exp_pending'), true);
  assert.equal(userDb.scheduleRevisions.size, 0);
  assert.equal(docs.get(`users/${USER_1.uid}/distributionLocks/activeMutation`)?.released, true);

  // Retry Apply cleanly with valid lock -> recovers partial staging and completes
  client.batchFaultHook = undefined;
  const recovered = await applyDistributionRevision({
    authUser: USER_1,
    job: (await store.getJob(USER_1.uid, expJobId))!,
    store,
    client,
    lockManager: expLockMgr,
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recoveredFromPartialFailure, true);
  assert.equal(recovered.skippedExistingTaskIds.length, 8);
  assert.equal(userDb.tasks.has('old_exp_pending'), false);
  assert.equal(userDb.scheduleRevisions.size, 1);
});

test('FirestoreDistributionLockManager: halts Rollback immediately on lock expiry during delete and restore batch loops', async () => {
  let fakeNowMs = Date.parse('2026-12-02T10:00:00Z');
  const { db } = createInMemoryAdminFirestore();
  const store = new FirestoreDistributionJobStore({ db, nowFn: () => fakeNowMs });
  const client = new MockDistributionFirestoreClient();
  const userDb = client.ensureUser(USER_1.uid);

  // 18 targets + 18 replaceable pending tasks -> multi-batch delete AND multi-batch restore on rollback!
  for (let i = 1; i <= 18; i++) {
    userDb.targets.set(`tgt_rb_${i}`, {
      id: `tgt_rb_${i}`,
      ownerId: USER_1.uid,
      title: `Rollback Target ${i}`,
      category: 'skills',
      unitLabel: 'task',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'medium',
      paused: false,
      notes: '',
      defaultSessionMinutes: 15,
      splittable: false,
    });
    userDb.tasks.set(`old_rb_${i}`, {
      id: `old_rb_${i}`,
      ownerId: USER_1.uid,
      targetId: `tgt_rb_${i}`,
      monthKey: '2026-12',
      dayDate: '2026-12-02',
      title: `Prior Pending ${i}`,
      category: 'skills',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'task',
      estimatedMinutes: 15,
      timeBlock: 'morning',
      isDone: false,
      status: 'pending',
      aiRationale: 'Prior schedule',
    });
  }

  fakeNowMs = Date.parse('2026-12-02T10:00:00Z');
  const lockMgr = new FirestoreDistributionLockManager({
    db,
    instanceId: 'rb_exp_inst',
    leaseDurationMs: 30_000,
    nowFn: () => fakeNowMs,
  });

  const server = await withDistributionServer({ client, store, lockManager: lockMgr });
  let jobId = '';
  let revisionId = '';
  try {
    const prev = await apiJson(server.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        todayDate: '2026-12-02',
        datesToPlan: ['2026-12-02', '2026-12-03', '2026-12-04'],
        availableMinutes: 300,
        unlimitedHorizon: true,
        loadFromFirestore: true,
      },
    });
    assert.equal(prev.status, 200);
    jobId = String(prev.json.jobId);
    revisionId = String(prev.json.revisionId);

    const appRes = await apiJson(server.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId },
    });
    assert.equal(appRes.status, 200);
    assert.equal(userDb.tasks.size, 18);
  } finally {
    await server.close();
  }

  // Case 1: Lock expires after 1st delete batch of staged tasks -> halts BEFORE delete batch 2 or restore!
  let rbDeleteBatchCalls = 0;
  client.batchFaultHook = () => {
    rbDeleteBatchCalls++;
    if (rbDeleteBatchCalls === 1) {
      fakeNowMs += 31_000;
    }
  };

  await assert.rejects(
    async () =>
      rollbackDistributionRevision({
        authUser: USER_1,
        job: (await store.getJob(USER_1.uid, jobId))!,
        store,
        client,
        lockManager: lockMgr,
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.httpStatus === 409
  );
  assert.equal(rbDeleteBatchCalls, 1, 'Must halt after first delete batch once lock expires');
  assert.equal((await store.getJob(USER_1.uid, jobId))?.status, 'approved');

  // Case 2: Lock expires during restoreReplacedSnapshots batch loop -> halts BEFORE restore batch 2 or audit write!
  let rbRestoreHookCalls = 0;
  client.batchFaultHook = ({ ops }) => {
    rbRestoreHookCalls++;
    if (ops.some((o) => o.kind === 'create' && o.collection === 'tasks')) {
      // Expire right after the first snapshot restore batch commits
      fakeNowMs += 31_000;
    }
  };

  await assert.rejects(
    async () =>
      rollbackDistributionRevision({
        authUser: USER_1,
        job: (await store.getJob(USER_1.uid, jobId))!,
        store,
        client,
        lockManager: lockMgr,
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.httpStatus === 409
  );
  // Only delete batch (1 call for remaining 10 staged tasks -> single <=16 lookup batch) + 1st restore batch (8 tasks) ran
  assert.equal(rbRestoreHookCalls, 2);
  assert.equal(
    userDb.scheduleRevisions.has(makeRollbackRevisionId(revisionId)) ||
      userDb.scheduleRevisions.size > 1,
    false
  );
  assert.equal((await store.getJob(USER_1.uid, jobId))?.status, 'approved');

  // Case 3: Retry Rollback cleanly -> finishes restoring remaining prior pending tasks and marks rolled_back
  client.batchFaultHook = undefined;
  const finalRb = await rollbackDistributionRevision({
    authUser: USER_1,
    job: (await store.getJob(USER_1.uid, jobId))!,
    store,
    client,
    lockManager: lockMgr,
  });
  assert.equal(finalRb.rolledBack, true);
  assert.equal(finalRb.job.status, 'rolled_back');
  assert.equal(userDb.tasks.size, 18);
  for (let i = 1; i <= 18; i++) {
    assert.ok(userDb.tasks.has(`old_rb_${i}`), `Missing restored task old_rb_${i}`);
  }
});

test('FirestoreDistributionLockManager: prevents concurrent Apply/Rollback mutations across instances and safely recovers superseded stale locks', async () => {
  let fakeNowMs = Date.parse('2026-12-02T11:00:00Z');
  const { db, docs } = createInMemoryAdminFirestore();
  const store = new FirestoreDistributionJobStore({ db, nowFn: () => fakeNowMs });
  const client = new MockDistributionFirestoreClient();
  const userDb1 = client.ensureUser(USER_1.uid);
  const userDb2 = client.ensureUser(USER_2.uid);

  for (let i = 1; i <= 10; i++) {
    userDb1.targets.set(`tgt_conc_${i}`, {
      id: `tgt_conc_${i}`,
      ownerId: USER_1.uid,
      title: `Concurrent Target ${i}`,
      category: 'business',
      unitLabel: 'task',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
      defaultSessionMinutes: 15,
      splittable: false,
    });
  }
  userDb2.targets.set('tgt_u2_1', {
    id: 'tgt_u2_1',
    ownerId: USER_2.uid,
    title: 'User 2 Target',
    category: 'business',
    unitLabel: 'task',
    totalUnits: 1,
    completedUnits: 0,
    priority: 'high',
    paused: false,
    notes: '',
  });

  fakeNowMs = Date.parse('2026-12-02T11:00:00Z');
  const lockMgrA = new FirestoreDistributionLockManager({
    db,
    instanceId: 'conc_inst_A',
    leaseDurationMs: 30_000,
    nowFn: () => fakeNowMs,
  });
  const lockMgrB = new FirestoreDistributionLockManager({
    db,
    instanceId: 'conc_inst_B',
    leaseDurationMs: 30_000,
    nowFn: () => fakeNowMs,
  });

  // Directly verify renewLock rejects expired locks
  const directLease = await lockMgrA.acquireLock({
    uid: USER_1.uid,
    operation: 'apply',
    jobId: 'djob_direct',
    revisionId: 'drev_direct',
  });
  fakeNowMs += 31_000;
  await assert.rejects(
    () => lockMgrA.renewLock(directLease),
    (err: unknown) => err instanceof FirestorePersistenceError && err.httpStatus === 409
  );
  await lockMgrA.releaseLock(directLease);

  // Prepare two previews for USER_1 and one for USER_2
  const srv = await withDistributionServer({ client, store, lockManager: lockMgrA });
  let job1Id = '';
  let job2Id = '';
  let user2JobId = '';
  try {
    const p1 = await apiJson(srv.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        todayDate: '2026-12-02',
        datesToPlan: ['2026-12-02', '2026-12-03'],
        availableMinutes: 300,
        unlimitedHorizon: true,
        loadFromFirestore: true,
      },
    });
    const p2 = await apiJson(srv.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        todayDate: '2026-12-02',
        datesToPlan: ['2026-12-02', '2026-12-03'],
        availableMinutes: 300,
        unlimitedHorizon: true,
        loadFromFirestore: true,
      },
    });
    const pu2 = await apiJson(srv.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_2.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-12-02',
        datesToPlan: ['2026-12-02'],
        availableMinutes: 120,
        loadFromFirestore: true,
      },
    });
    job1Id = String(p1.json.jobId);
    job2Id = String(p2.json.jobId);
    user2JobId = String(pu2.json.jobId);
  } finally {
    await srv.close();
  }

  // Pause Instance A inside batch 0 of job1
  let enteredBatch0!: () => void;
  const batch0Entered = new Promise<void>((r) => {
    enteredBatch0 = r;
  });
  let resumeBatch0!: () => void;
  const batch0Gate = new Promise<void>((r) => {
    resumeBatch0 = r;
  });

  let instanceACommits = 0;
  const pausingClientForA: DistributionFirestoreClient = {
    usesUserTokenRules: () => client.usesUserTokenRules(),
    verifyUserDocumentExists: (u) => client.verifyUserDocumentExists(u),
    listTargets: (u) => client.listTargets(u),
    listTasks: (u) => client.listTasks(u),
    listRevisions: (u, l) => client.listRevisions(u, l),
    getRevision: (u, id) => client.getRevision(u, id),
    loadWorkspaceContext: (u) => client.loadWorkspaceContext(u),
    async commitBatch(u, ops) {
      instanceACommits++;
      if (instanceACommits === 1) {
        enteredBatch0();
        await batch0Gate;
      }
      return client.commitBatch(u, ops);
    },
  };

  const applyJob1OnA = applyDistributionRevision({
    authUser: USER_1,
    job: (await store.getJob(USER_1.uid, job1Id))!,
    store,
    client: pausingClientForA,
    lockManager: lockMgrA,
  });

  await batch0Entered;

  // Concurrent Apply & Rollback on Instance B for USER_1 MUST be blocked with 409 while A's lock is active
  await assert.rejects(
    async () =>
      applyDistributionRevision({
        authUser: USER_1,
        job: (await store.getJob(USER_1.uid, job2Id))!,
        store,
        client,
        lockManager: lockMgrB,
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.httpStatus === 409
  );
  await assert.rejects(
    async () =>
      rollbackDistributionRevision({
        authUser: USER_1,
        job: { ...(await store.getJob(USER_1.uid, job2Id))!, status: 'approved' },
        store,
        client,
        lockManager: lockMgrB,
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.httpStatus === 409
  );

  // USER_2 on Instance B is completely isolated and succeeds concurrently
  const u2Outcome = await applyDistributionRevision({
    authUser: USER_2,
    job: (await store.getJob(USER_2.uid, user2JobId))!,
    store,
    client,
    lockManager: lockMgrB,
  });
  assert.equal(u2Outcome.ok, true);

  // Advance clock past TTL -> Instance B safely recovers stale lock and completes job2
  fakeNowMs += 31_000;
  const applyJob2OnB = await applyDistributionRevision({
    authUser: USER_1,
    job: (await store.getJob(USER_1.uid, job2Id))!,
    store,
    client,
    lockManager: lockMgrB,
  });
  assert.equal(applyJob2OnB.ok, true);
  assert.equal(docs.get(`users/${USER_1.uid}/distributionLocks/activeMutation`)?.released, true);

  // Resume stalled Instance A -> immediately rejects with 409 BEFORE batch 1 (never commits batch 1 or overwrites job1)
  resumeBatch0();
  await assert.rejects(
    () => applyJob1OnA,
    (err: unknown) => err instanceof FirestorePersistenceError && err.httpStatus === 409
  );
  assert.equal(instanceACommits, 1, 'Superseded Instance A must never commit batch 1');
});

test('Security & Validation: rejects malformed payloads and unexpected fields with 400 invalid_input', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db1 = ctx.client.ensureUser(USER_1.uid);
    db1.userProfile = {
      uid: USER_1.uid,
      dailyCapacityMinutes: 240,
      weekendCapacityMinutes: 300,
      availabilityMode: 'focus_budget',
    };
    const validTarget: DistributionTargetInput & Record<string, unknown> = {
      id: 'tgt_val_1',
      ownerId: USER_1.uid,
      monthKey: '2026-11',
      title: 'Algorithm Study',
      category: 'skills',
      unitLabel: 'modules',
      totalUnits: 2,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
    };
    db1.targets.set(validTarget.id, validTarget);

    const validTask: DistributionTaskInput & Record<string, unknown> = {
      id: 'task_val_1',
      ownerId: USER_1.uid,
      targetId: 'tgt_val_1',
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Graph Module 1',
      category: 'skills',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'modules',
      estimatedMinutes: 45,
      timeBlock: 'morning',
      scheduledTime: '09:00',
      isDone: false,
      status: 'pending',
    };
    db1.tasks.set(validTask.id, validTask);

    // 1. Malformed scalar / enum / calendar-date / numeric payloads -> 400
    const malformedBodies: Array<{ label: string; body: Record<string, unknown> }> = [
      { label: 'invalid horizon', body: { horizon: 'decade', todayDate: '2026-11-30' } },
      { label: 'invalid mode', body: { mode: 'overwrite', todayDate: '2026-11-30' } },
      { label: 'invalid distributionMode', body: { distributionMode: 'auto', todayDate: '2026-11-30' } },
      { label: 'invalid calendar date Feb 31', body: { horizon: 'today', todayDate: '2026-02-31' } },
      { label: 'invalid monthKey', body: { horizon: 'today', todayDate: '2026-11-30', monthKey: '2026-13' } },
      { label: 'empty datesToPlan array', body: { horizon: 'custom', todayDate: '2026-11-30', datesToPlan: [] } },
      { label: 'invalid calendar date inside datesToPlan', body: { horizon: 'custom', todayDate: '2026-11-30', datesToPlan: ['2026-04-31'] } },
      { label: 'inverted custom range', body: { horizon: 'custom', todayDate: '2026-11-30', customStartDate: '2026-12-05', customEndDate: '2026-12-01' } },
      { label: 'invalid IANA timeZone', body: { horizon: 'today', todayDate: '2026-11-30', timeZone: 'Mars/Olympus' } },
      { label: 'out-of-range availableMinutes', body: { horizon: 'today', todayDate: '2026-11-30', availableMinutes: 5000 } },
      { label: 'negative availableMinutes', body: { horizon: 'today', todayDate: '2026-11-30', availableMinutes: -30 } },
      { label: 'invalid maxHorizonDays', body: { horizon: 'week', todayDate: '2026-11-30', maxHorizonDays: 999 } },
      { label: 'malformed inline target (totalUnits=0)', body: { horizon: 'today', todayDate: '2026-11-30', targets: [{ ...validTarget, totalUnits: 0 }] } },
      { label: 'malformed inline task (bad scheduledTime)', body: { horizon: 'today', todayDate: '2026-11-30', existingTasks: [{ ...validTask, scheduledTime: '25:99' }] } },
      { label: 'malformed aiProposalsOverride (estimatedMinutes=0)', body: { horizon: 'today', todayDate: '2026-11-30', distributionMode: 'ai', aiProposalsOverride: [{ targetId: 'tgt_val_1', title: 'X', plannedUnits: 1, unitLabel: 'u', estimatedMinutes: 0, rationale: 'r' }] } },
      { label: 'malformed dailyAvailabilityOverrides bad date', body: { horizon: 'today', todayDate: '2026-11-30', dailyAvailabilityOverrides: { '2026-02-30': 60 } } },
      { label: 'malformed externalBusyBlocks bad time', body: { horizon: 'today', todayDate: '2026-11-30', externalBusyBlocks: [{ dayDate: '2026-11-30', startTime: '99:00', endTime: '10:00' }] } },
    ];

    for (const tc of malformedBodies) {
      const res = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
        method: 'POST',
        token: USER_1.idToken,
        body: tc.body,
      });
      assert.equal(res.status, 400, `${tc.label}: expected 400, got ${res.status}: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.code, 'invalid_input', `${tc.label}: expected invalid_input`);
    }

    // 2. Unexpected fields rejected cleanly via .strict() schemas -> 400
    const unexpectedBodies: Array<{ label: string; body: Record<string, unknown> }> = [
      { label: 'unexpected top-level field', body: { horizon: 'today', todayDate: '2026-11-30', adminBypass: true } },
      { label: 'unexpected field on inline target', body: { horizon: 'today', todayDate: '2026-11-30', targets: [{ ...validTarget, forgedWeight: 999 }] } },
      { label: 'unexpected field on inline task', body: { horizon: 'today', todayDate: '2026-11-30', existingTasks: [{ ...validTask, hiddenFlag: 'x' }] } },
      { label: 'unexpected field on aiProposalsOverride', body: { horizon: 'today', todayDate: '2026-11-30', aiProposalsOverride: [{ targetId: 'tgt_val_1', title: 'Step', plannedUnits: 1, unitLabel: 'modules', estimatedMinutes: 30, rationale: 'ok', forceLock: true }] } },
      { label: 'unexpected field on schedulingPreferences', body: { horizon: 'today', todayDate: '2026-11-30', targets: [{ ...validTarget, schedulingPreferences: { workFrequency: 'daily', unknownRule: true } }] } },
      { label: 'unexpected key in recurringWeeklyAvailability', body: { horizon: 'today', todayDate: '2026-11-30', recurringWeeklyAvailability: { '9': { enabled: true, minutes: 120 } } } },
    ];

    for (const tc of unexpectedBodies) {
      const res = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
        method: 'POST',
        token: USER_1.idToken,
        body: tc.body,
      });
      assert.equal(res.status, 400, `${tc.label}: expected 400, got ${res.status}: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.code, 'invalid_input');
      assert.match(String(res.json.error || ''), /Unexpected field/i);
    }

    // /api/distribution/apply with inline previewRequest enforces identical 400 rules
    const applyMalformed = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        previewRequest: {
          horizon: 'today',
          todayDate: '2026-11-30',
          unexpectedKey: 123,
        },
      },
    });
    assert.equal(applyMalformed.status, 400);
    assert.equal(applyMalformed.json.code, 'invalid_input');
  } finally {
    await ctx.close();
  }
});

test('Security & Ownership: rejects unauthorized target/task/AI IDs and forged scheduling constraints with 403 and enforces server sources', async () => {
  const ctx = await withDistributionServer({
    loadExternalBusyBlocks: async ({ authUser }) => {
      if (authUser.uid !== USER_1.uid) return [];
      // Server-side Google Calendar blocks 14:00-15:00
      return [
        {
          dayDate: '2026-11-30',
          startTime: '14:00',
          endTime: '15:00',
          title: 'Server GCal Board Sync',
          durationMinutes: 60,
        },
      ];
    },
  });
  try {
    const db1 = ctx.client.ensureUser(USER_1.uid);
    const db2 = ctx.client.ensureUser(USER_2.uid);

    db1.userProfile = {
      uid: USER_1.uid,
      dailyCapacityMinutes: 120,
      weekendCapacityMinutes: 120,
      availabilityMode: 'focus_budget',
    };

    const user1Sub: SubcategoryEntity = {
      id: 'sub_u1_skills',
      ownerId: USER_1.uid,
      categoryId: 'env_skills',
      name: 'Systems',
      slug: 'systems',
      sortOrder: 1,
      status: 'active',
      recurrenceType: 'flexible',
      recurrenceConfig: {},
      schedulingPreferences: {
        preferredTimeWindows: ['afternoon'],
        timeFlexibility: 'preferred_time',
      },
    };
    db1.environmentCategories = [
      {
        id: 'env_skills',
        ownerId: USER_1.uid,
        name: 'Skills',
        slug: 'skills',
        description: 'Tech skills',
        subcategories: ['Systems'],
        color: 'indigo',
        icon: 'cpu',
        defaultSessionMinutes: 60,
        defaultEnergyTier: 'deep_focus',
        sortOrder: 1,
      },
    ];
    db1.subcategories = [user1Sub];

    // Server class routine blocks 09:00-11:00 on Monday (2026-11-30 is Monday, dayOfWeek = 1)
    db1.classRoutines = [
      {
        id: 'cls_mon',
        ownerId: USER_1.uid,
        courseName: 'Distributed Systems',
        courseCode: 'CS401',
        dayOfWeek: 1,
        startTime: '09:00',
        endTime: '11:00',
        location: 'Room 101',
        semesterStartDate: '2026-09-01',
        semesterEndDate: '2026-12-31',
        prepBufferMinutes: 0,
        travelBufferMinutes: 0,
        enabled: true,
      },
    ];

    const u1Target: DistributionTargetInput & Record<string, unknown> = {
      id: 'tgt_u1_owned',
      ownerId: USER_1.uid,
      monthKey: '2026-11',
      title: 'Distributed Lab',
      category: 'skills',
      environmentCategoryId: 'env_skills',
      subcategoryId: 'sub_u1_skills',
      subcategory: 'Systems',
      unitLabel: 'labs',
      totalUnits: 2,
      completedUnits: 0,
      estimatedMinutesPerUnit: 60,
      priority: 'high',
      paused: false,
      notes: '',
    };
    db1.targets.set(u1Target.id, u1Target);

    const u1Task: DistributionTaskInput & Record<string, unknown> = {
      id: 'task_u1_owned',
      ownerId: USER_1.uid,
      targetId: u1Target.id,
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'Existing Lab Part',
      category: 'skills',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'labs',
      estimatedMinutes: 60,
      timeBlock: 'afternoon',
      isDone: false,
      status: 'pending',
    };
    db1.tasks.set(u1Task.id, u1Task);

    const u2Target: DistributionTargetInput & Record<string, unknown> = {
      id: 'tgt_u2_secret',
      ownerId: USER_2.uid,
      monthKey: '2026-11',
      title: 'User 2 Confidential Target',
      category: 'business',
      unitLabel: 'units',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'critical',
      paused: false,
      notes: '',
    };
    db2.targets.set(u2Target.id, u2Target);

    const u2Task: DistributionTaskInput & Record<string, unknown> = {
      id: 'task_u2_secret',
      ownerId: USER_2.uid,
      targetId: u2Target.id,
      monthKey: '2026-11',
      dayDate: '2026-11-30',
      title: 'User 2 Confidential Task',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'units',
      estimatedMinutes: 30,
      timeBlock: 'morning',
      isDone: false,
      status: 'pending',
    };
    db2.tasks.set(u2Task.id, u2Task);

    // 1. Unauthorized target / task / AI-proposal IDs -> 403 forbidden
    const unauthorizedCases: Array<{ label: string; body: Record<string, unknown> }> = [
      { label: 'target with another user ownerId', body: { horizon: 'today', todayDate: '2026-11-30', targets: [{ ...u1Target, ownerId: USER_2.uid }] } },
      { label: 'cross-user target ID', body: { horizon: 'today', todayDate: '2026-11-30', targets: [u2Target] } },
      { label: 'non-existent target ID', body: { horizon: 'today', todayDate: '2026-11-30', targets: [{ ...u1Target, id: 'tgt_forged_999' }] } },
      { label: 'unauthorized subcategoryId on owned target', body: { horizon: 'today', todayDate: '2026-11-30', targets: [{ ...u1Target, subcategoryId: 'sub_other_user' }] } },
      { label: 'task with another user ownerId', body: { horizon: 'today', todayDate: '2026-11-30', existingTasks: [{ ...u1Task, ownerId: USER_2.uid }] } },
      { label: 'cross-user task ID', body: { horizon: 'today', todayDate: '2026-11-30', existingTasks: [u2Task] } },
      { label: 'task pointing to unauthorized targetId', body: { horizon: 'today', todayDate: '2026-11-30', existingTasks: [{ ...u1Task, targetId: u2Target.id }] } },
      { label: 'aiProposalsOverride referencing unauthorized targetId', body: { horizon: 'today', todayDate: '2026-11-30', distributionMode: 'ai', aiProposalsOverride: [{ targetId: u2Target.id, title: 'Injected', plannedUnits: 1, unitLabel: 'u', estimatedMinutes: 30, rationale: 'forged' }] } },
    ];

    for (const tc of unauthorizedCases) {
      const res = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
        method: 'POST',
        token: USER_1.idToken,
        body: tc.body,
      });
      assert.equal(res.status, 403, `${tc.label}: expected 403, got ${res.status}: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.code, 'forbidden', `${tc.label}: expected forbidden`);
    }

    // 2. Forged client constraints & capacity overrides -> 403 forbidden
    const forgedConstraintCases: Array<{ label: string; body: Record<string, unknown> }> = [
      { label: 'loadFromFirestore=false bypass', body: { horizon: 'today', todayDate: '2026-11-30', loadFromFirestore: false } },
      { label: 'forged externalBusyBlocks', body: { horizon: 'today', todayDate: '2026-11-30', externalBusyBlocks: [] } },
      { label: 'forged blockedWindows', body: { horizon: 'today', todayDate: '2026-11-30', blockedWindows: [{ dayDate: '2026-11-30', startTime: '08:00', endTime: '09:00', title: 'Fake' }] } },
      { label: 'forged classRoutines', body: { horizon: 'today', todayDate: '2026-11-30', classRoutines: [] } },
      { label: 'forged classExceptions', body: { horizon: 'today', todayDate: '2026-11-30', classExceptions: [] } },
      { label: 'forged classSessions', body: { horizon: 'today', todayDate: '2026-11-30', classSessions: [] } },
      { label: 'forged sleepSchedules', body: { horizon: 'today', todayDate: '2026-11-30', sleepSchedules: [] } },
      { label: 'forged sleepOverrides', body: { horizon: 'today', todayDate: '2026-11-30', sleepOverrides: [] } },
      { label: 'forged environmentCategories', body: { horizon: 'today', todayDate: '2026-11-30', environmentCategories: [] } },
      { label: 'forged subcategories', body: { horizon: 'today', todayDate: '2026-11-30', subcategories: [] } },
      { label: 'forged performanceProfile', body: { horizon: 'today', todayDate: '2026-11-30', performanceProfile: null } },
      { label: 'inflated availableMinutes on week horizon', body: { horizon: 'week', todayDate: '2026-11-30', datesToPlan: ['2026-11-30'], availableMinutes: 480 } },
      { label: 'inflated availableMinutes on today horizon', body: { horizon: 'today', todayDate: '2026-11-30', availableMinutes: 480 } },
      { label: 'altered weekendMinutes', body: { horizon: 'week', todayDate: '2026-11-30', weekendMinutes: 600 } },
      { label: 'altered availabilityMode', body: { horizon: 'week', todayDate: '2026-11-30', availabilityMode: 'raw_window' } },
      { label: 'forged weekendDays', body: { horizon: 'week', todayDate: '2026-11-30', weekendDays: [0, 6] } },
      { label: 'forged recoveryBufferMinutes', body: { horizon: 'week', todayDate: '2026-11-30', recoveryBufferMinutes: 45 } },
      { label: 'forged recurringWeeklyAvailability', body: { horizon: 'week', todayDate: '2026-11-30', recurringWeeklyAvailability: { '1': { enabled: true, minutes: 720 } } } },
      { label: 'inflated dailyAvailabilityOverrides', body: { horizon: 'week', todayDate: '2026-11-30', datesToPlan: ['2026-11-30'], dailyAvailabilityOverrides: { '2026-11-30': 600 } } },
    ];

    for (const tc of forgedConstraintCases) {
      const res = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
        method: 'POST',
        token: USER_1.idToken,
        body: tc.body,
      });
      assert.equal(res.status, 403, `${tc.label}: expected 403, got ${res.status}: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.code, 'forbidden', `${tc.label}: expected forbidden`);
    }

    // 3. Authoritative server-loaded preview (no forged fields): awake 06:50-23:00 (970m) minus class 09:00-11:00,
    // server GCal 14:00-15:00 and the 45m reserve. The 120m budget of the profile does not limit the day.
    const authPreview = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        datesToPlan: ['2026-11-30'],
        distributionMode: 'manual',
        unlimitedHorizon: false,
        loadFromFirestore: true,
      },
    });
    assert.equal(authPreview.status, 200, JSON.stringify(authPreview.json));
    const authResult = authPreview.json.result as {
      tasks: Array<{ dayDate: string; scheduledTime?: string; estimatedMinutes: number }>;
      dailyBreakdown: Array<{
        dayDate: string;
        availableCapacityMinutes: number;
        configuredBudgetMinutes?: number;
      }>;
    };
    assert.equal(authResult.dailyBreakdown[0]?.availableCapacityMinutes, 970 - 120 - 60 - 45);
    // Both labs fit into the day, and never collide with the server class or the server GCal block
    assert.equal(authResult.tasks.reduce((sum, t) => sum + t.estimatedMinutes, 0), 120);
    for (const t of authResult.tasks) {
      const [h, m] = t.scheduledTime!.split(':').map(Number);
      const start = h * 60 + m;
      for (const [busyStart, busyEnd] of [[9 * 60, 11 * 60], [14 * 60, 15 * 60]]) {
        assert.ok(start >= busyEnd || start + t.estimatedMinutes <= busyStart, t.scheduledTime);
      }
    }

    // Bounded downward check-in on horizon='today' succeeds cleanly (60m budget -> 54m net after 6m recovery)
    const reducedToday = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-11-30',
        availableMinutes: 60,
        unlimitedHorizon: false,
        loadFromFirestore: true,
      },
    });
    assert.equal(reducedToday.status, 200, JSON.stringify(reducedToday.json));
    const reducedResult = reducedToday.json.result as {
      dailyBreakdown: Array<{ availableCapacityMinutes: number }>;
    };
    assert.equal(reducedResult.dailyBreakdown[0]?.availableCapacityMinutes, 54);
  } finally {
    await ctx.close();
  }
});

function seedMultiBatchWorkspace(client: MockDistributionFirestoreClient, uid: string) {
  const db = client.ensureUser(uid);
  db.userProfile = {
    dailyCapacityMinutes: 300,
    weekendCapacityMinutes: 300,
    availabilityMode: 'focus_budget',
  };
  db.targets.set('tgt_multi', {
    id: 'tgt_multi',
    ownerId: uid,
    monthKey: '2026-12',
    title: 'Multi-Batch Milestone Deliverable',
    category: 'business',
    unitLabel: 'modules',
    totalUnits: 16,
    completedUnits: 0,
    priority: 'high',
    paused: false,
    notes: '',
    estimatedMinutesPerUnit: 60,
    defaultSessionMinutes: 60,
    splittable: true,
  });

  // 22 pending tasks -> spans 2 retire batches (max 20 rule lookups per batch) and 3 restore batches (10 tasks/batch * 2 lookups)
  for (let i = 0; i < 22; i++) {
    const id = `old_pend_${String(i).padStart(2, '0')}`;
    db.tasks.set(id, {
      id,
      ownerId: uid,
      targetId: 'tgt_multi',
      monthKey: '2026-12',
      dayDate: '2026-12-01',
      title: `Legacy Pending Step ${i}`,
      category: 'business',
      plannedUnits: 0,
      completedUnits: 0,
      unitLabel: 'modules',
      estimatedMinutes: 30,
      timeBlock: 'morning',
      isDone: false,
      status: 'pending',
      aiRationale: 'Seeded pending task',
    });
  }

  // Protected tasks across all 4 protected states
  db.tasks.set('prot_done', {
    id: 'prot_done',
    ownerId: uid,
    targetId: 'tgt_multi',
    monthKey: '2026-12',
    dayDate: '2026-12-01',
    title: 'Protected Done Task',
    category: 'business',
    plannedUnits: 0,
    completedUnits: 1,
    unitLabel: 'modules',
    estimatedMinutes: 30,
    timeBlock: 'morning',
    scheduledTime: '08:00',
    isDone: true,
    status: 'done',
    aiRationale: 'Done',
  });
  db.tasks.set('prot_cancelled', {
    id: 'prot_cancelled',
    ownerId: uid,
    targetId: 'tgt_multi',
    monthKey: '2026-12',
    dayDate: '2026-12-01',
    title: 'Protected Cancelled Task',
    category: 'business',
    plannedUnits: 0,
    completedUnits: 0,
    unitLabel: 'modules',
    estimatedMinutes: 30,
    timeBlock: 'morning',
    isDone: false,
    status: 'cancelled',
    aiRationale: 'Cancelled',
  });
  db.tasks.set('prot_locked', {
    id: 'prot_locked',
    ownerId: uid,
    targetId: 'tgt_multi',
    monthKey: '2026-12',
    dayDate: '2026-12-01',
    title: 'Protected Locked Task',
    category: 'business',
    plannedUnits: 0,
    completedUnits: 0,
    unitLabel: 'modules',
    estimatedMinutes: 30,
    timeBlock: 'morning',
    scheduledTime: '08:30',
    isDone: false,
    locked: true,
    status: 'pending',
    aiRationale: 'Locked',
  });
  db.tasks.set('prot_in_progress', {
    id: 'prot_in_progress',
    ownerId: uid,
    targetId: 'tgt_multi',
    monthKey: '2026-12',
    dayDate: '2026-12-01',
    title: 'Protected Active Task',
    category: 'business',
    plannedUnits: 0,
    completedUnits: 0,
    unitLabel: 'modules',
    estimatedMinutes: 30,
    timeBlock: 'afternoon',
    scheduledTime: '14:00',
    isDone: false,
    status: 'in_progress',
    aiRationale: 'In progress',
  });
  return db;
}

test('Recovery Regression: mid-batch Phase B failure preserves checkpoints, protects concurrently completed staged tasks, and completes cleanly on retry', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db = seedMultiBatchWorkspace(ctx.client, USER_1.uid);

    const prevRes = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        mode: 'rebalance',
        todayDate: '2026-12-01',
        datesToPlan: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'],
        unlimitedHorizon: false,
        loadFromFirestore: true,
      },
    });
    assert.equal(prevRes.status, 200, JSON.stringify(prevRes.json));
    const jobId = String(prevRes.json.jobId);
    const resultObj = prevRes.json.result as { tasks: unknown[]; replacedTaskIds: string[] };
    assert.ok(resultObj.tasks.length >= 12, `Expected >= 12 staged tasks for multi-batch, got ${resultObj.tasks.length}`);
    assert.equal(resultObj.replacedTaskIds.length, 22);

    // Inject transient 503 on Phase B Batch 2 (the 2nd task create batch)
    let createBatchCount = 0;
    ctx.client.batchFaultHook = ({ ops }) => {
      if (ops.every((o) => o.kind === 'create' && o.collection === 'tasks')) {
        createBatchCount += 1;
        if (createBatchCount === 2) {
          throw new FirestorePersistenceError({
            message: 'Simulated mid-batch Phase B outage',
            code: 'transient_failure',
            httpStatus: 503,
            path: ops[0]?.relPath,
            retryable: true,
          });
        }
      }
    };

    const failApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId, rollbackOnFailure: false, idempotencyKey: 'key_phase_b_fail' },
    });
    assert.equal(failApply.status, 503);
    assert.equal(failApply.json.ok, false);
    const errObj = failApply.json.error as {
      rolledBack: boolean;
      failedStage: string;
      failedBatchIndex: number;
      retryable: boolean;
    };
    assert.equal(errObj.rolledBack, false);
    assert.equal(errObj.failedStage, 'stage_tasks');
    assert.equal(errObj.failedBatchIndex, 1);
    assert.equal(errObj.retryable, true);

    const partialJob = failApply.json.job as {
      status: string;
      applyProgress: { stagedTaskCount: number; stagedTaskIds: string[]; recoverable: boolean };
    };
    assert.equal(partialJob.status, 'apply_failed');
    assert.equal(partialJob.applyProgress.recoverable, true);
    assert.equal(partialJob.applyProgress.stagedTaskCount, 8);

    // All 22 pending tasks untouched (Phase C never started) & all 4 protected tasks untouched
    for (let i = 0; i < 22; i++) {
      assert.ok(db.tasks.has(`old_pend_${String(i).padStart(2, '0')}`));
    }
    assert.equal(db.tasks.get('prot_done')?.status, 'done');
    assert.equal(db.tasks.get('prot_cancelled')?.status, 'cancelled');
    assert.equal(db.tasks.get('prot_locked')?.locked, true);
    assert.equal(db.tasks.get('prot_in_progress')?.status, 'in_progress');

    // User marks one already-staged task as done & locked before retrying Apply
    const firstStagedId = partialJob.applyProgress.stagedTaskIds[0];
    const stagedTask = db.tasks.get(firstStagedId);
    assert.ok(stagedTask);
    stagedTask.status = 'done';
    stagedTask.isDone = true;
    stagedTask.locked = true;
    stagedTask.title = 'User Completed Mid-Retry';

    ctx.client.batchFaultHook = undefined;
    const retryApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId, rollbackOnFailure: false, idempotencyKey: 'key_phase_b_fail' },
    });
    assert.equal(retryApply.status, 200, JSON.stringify(retryApply.json));
    assert.equal(retryApply.json.ok, true);
    assert.equal(retryApply.json.recoveredFromPartialFailure, true);
    assert.equal((retryApply.json.job as { status: string }).status, 'approved');

    // Protected staged task was skipped without overwriting or duplicating
    assert.equal(db.tasks.get(firstStagedId)?.title, 'User Completed Mid-Retry');
    assert.equal(db.tasks.get(firstStagedId)?.status, 'done');
    assert.equal(db.tasks.get(firstStagedId)?.locked, true);
    const matchingRevisionTasks = Array.from(db.tasks.values()).filter((t) =>
      String(t.id).startsWith('dtsk_')
    );
    assert.equal(matchingRevisionTasks.length, resultObj.tasks.length);

    // All 22 pending tasks retired & 4 protected tasks preserved
    for (let i = 0; i < 22; i++) {
      assert.equal(db.tasks.has(`old_pend_${String(i).padStart(2, '0')}`), false);
    }
    assert.equal(db.tasks.get('prot_done')?.status, 'done');
    assert.equal(db.tasks.get('prot_cancelled')?.status, 'cancelled');
    assert.equal(db.tasks.get('prot_locked')?.locked, true);
    assert.equal(db.tasks.get('prot_in_progress')?.status, 'in_progress');
  } finally {
    await ctx.close();
  }
});

test('Recovery Regression: Phase C failure with rollbackOnFailure=true that fails mid-rollback preserves protected tasks and completes via rollback retry', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db = seedMultiBatchWorkspace(ctx.client, USER_1.uid);
    const prevRes = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        mode: 'rebalance',
        todayDate: '2026-12-01',
        datesToPlan: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'],
        unlimitedHorizon: false,
        loadFromFirestore: true,
      },
    });
    assert.equal(prevRes.status, 200);
    const jobId = String(prevRes.json.jobId);
    const revisionId = String(prevRes.json.revisionId);

    // Fail retire Batch 2 (leaving 16 retired tasks), and also lock staged #0 right as retire fails,
    // then fail the 2nd restore batch during automatic rollback!
    let retireBatchCount = 0;
    let restoreBatchCount = 0;
    let hitRetireFailure = false;
    ctx.client.batchFaultHook = ({ ops }) => {
      if (ops.every((o) => o.kind === 'delete' && o.docId.startsWith('old_pend_'))) {
        retireBatchCount += 1;
        if (retireBatchCount === 2) {
          hitRetireFailure = true;
          const staged0 = Array.from(db.tasks.values()).find((t) => t.id.startsWith('dtsk_'));
          if (staged0) {
            staged0.locked = true;
          }
          throw new FirestorePersistenceError({
            message: 'Simulated Phase C retire batch 2 outage',
            code: 'transient_failure',
            httpStatus: 503,
            path: ops[0]?.relPath,
            retryable: true,
          });
        }
      }
      if (hitRetireFailure && ops.every((o) => o.kind === 'create' && o.docId.startsWith('old_pend_'))) {
        restoreBatchCount += 1;
        if (restoreBatchCount === 2) {
          throw new FirestorePersistenceError({
            message: 'Simulated auto-rollback restore outage',
            code: 'transient_failure',
            httpStatus: 503,
            path: ops[0]?.relPath,
            retryable: true,
          });
        }
      }
    };

    const failApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId, rollbackOnFailure: true, idempotencyKey: 'key_auto_rb_partial' },
    });
    assert.equal(failApply.status, 503);
    const errObj = failApply.json.error as { rolledBack: boolean; message: string };
    assert.equal(errObj.rolledBack, false);
    assert.ok(errObj.message.includes('automatic rollback incomplete'));

    const jobAfterPartial = failApply.json.job as {
      status: string;
      applyProgress: {
        stagedTaskIds: string[];
        retiredTaskIds: string[];
        rolledBack: boolean;
        recoverable: boolean;
      };
    };
    assert.equal(jobAfterPartial.status, 'apply_failed');
    assert.equal(jobAfterPartial.applyProgress.rolledBack, false);
    assert.equal(jobAfterPartial.applyProgress.recoverable, true);
    // Locked staged #0 survived rollback cleanup; 8 of 16 retired tasks restored in batch 1 -> 8 remaining
    assert.equal(jobAfterPartial.applyProgress.stagedTaskIds.length, 1);
    assert.equal(jobAfterPartial.applyProgress.retiredTaskIds.length, 8);
    const preservedStagedId = jobAfterPartial.applyProgress.stagedTaskIds[0];
    assert.equal(db.tasks.get(preservedStagedId)?.locked, true);

    // Clear fault and complete manual rollback via endpoint
    ctx.client.batchFaultHook = undefined;
    const rbRes = await apiJson(
      ctx.baseUrl,
      `/api/distribution/revisions/${encodeURIComponent(revisionId)}/rollback`,
      { method: 'POST', token: USER_1.idToken }
    );
    assert.equal(rbRes.status, 200, JSON.stringify(rbRes.json));
    assert.equal(rbRes.json.rolledBack, true);
    assert.equal((rbRes.json.deletedStagedTaskIds as string[]).length, 0);
    assert.equal((rbRes.json.restoredTaskIds as string[]).length, 8);
    assert.equal((rbRes.json.job as { status: string }).status, 'rolled_back');

    // All 22 prior pending tasks restored, locked staged task & all 4 protected tasks untouched
    for (let i = 0; i < 22; i++) {
      assert.ok(db.tasks.has(`old_pend_${String(i).padStart(2, '0')}`), `Missing restored task ${i}`);
    }
    assert.equal(db.tasks.get(preservedStagedId)?.locked, true);
    assert.equal(db.tasks.get('prot_done')?.status, 'done');
  } finally {
    await ctx.close();
  }
});

test('Recovery Regression: mid-batch Rollback failure on approved revision preserves protected tasks and finishes cleanly on retry', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db = seedMultiBatchWorkspace(ctx.client, USER_1.uid);
    const prevRes = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'week',
        mode: 'rebalance',
        todayDate: '2026-12-01',
        datesToPlan: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'],
        unlimitedHorizon: false,
        loadFromFirestore: true,
      },
    });
    assert.equal(prevRes.status, 200);
    const jobId = String(prevRes.json.jobId);
    const revisionId = String(prevRes.json.revisionId);

    const applyRes = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId, rollbackOnFailure: true },
    });
    assert.equal(applyRes.status, 200, JSON.stringify(applyRes.json));
    const createdIds = applyRes.json.createdTaskIds as string[];
    assert.ok(createdIds.length >= 12);

    // Protect two staged tasks after Apply
    const stagedDone = db.tasks.get(createdIds[0])!;
    stagedDone.status = 'done';
    stagedDone.isDone = true;
    const stagedInProg = db.tasks.get(createdIds[1])!;
    stagedInProg.status = 'in_progress';

    // Fail on the 2nd batch of restoreReplacedSnapshots during Rollback
    let restoreBatchCount = 0;
    ctx.client.batchFaultHook = ({ ops }) => {
      if (ops.every((o) => o.kind === 'create' && o.docId.startsWith('old_pend_'))) {
        restoreBatchCount += 1;
        if (restoreBatchCount === 2) {
          throw new FirestorePersistenceError({
            message: 'Simulated mid-rollback restore 503',
            code: 'transient_failure',
            httpStatus: 503,
            path: ops[0]?.relPath,
            retryable: true,
          });
        }
      }
    };

    const failRb = await apiJson(
      ctx.baseUrl,
      `/api/distribution/revisions/${encodeURIComponent(revisionId)}/rollback`,
      { method: 'POST', token: USER_1.idToken }
    );
    assert.equal(failRb.status, 503);
    assert.equal(failRb.json.code, 'transient_failure');

    const failedJobRes = await apiJson(ctx.baseUrl, `/api/distribution/jobs/${encodeURIComponent(jobId)}`, {
      token: USER_1.idToken,
    });
    assert.equal(failedJobRes.status, 200);
    const failedJob = failedJobRes.json.job as {
      status: string;
      applyProgress: {
        rolledBack: boolean;
        recoverable: boolean;
        stagedTaskIds: string[];
        retiredTaskIds: string[];
      };
    };
    assert.equal(failedJob.status, 'apply_failed');
    assert.equal(failedJob.applyProgress.rolledBack, false);
    assert.equal(failedJob.applyProgress.recoverable, true);
    // Only the 2 protected staged tasks remain in stagedTaskIds; 8 restored in batch 1 removed from retiredTaskIds -> 14 left
    assert.equal(failedJob.applyProgress.stagedTaskIds.length, 2);
    assert.equal(failedJob.applyProgress.retiredTaskIds.length, 14);

    // Clear fault and retry Rollback
    ctx.client.batchFaultHook = undefined;
    const retryRb = await apiJson(
      ctx.baseUrl,
      `/api/distribution/revisions/${encodeURIComponent(revisionId)}/rollback`,
      { method: 'POST', token: USER_1.idToken }
    );
    assert.equal(retryRb.status, 200, JSON.stringify(retryRb.json));
    assert.equal(retryRb.json.rolledBack, true);
    assert.equal((retryRb.json.deletedStagedTaskIds as string[]).length, 0);
    assert.equal((retryRb.json.restoredTaskIds as string[]).length, 14);
    assert.equal((retryRb.json.job as { status: string }).status, 'rolled_back');

    // All 22 prior pending tasks restored, both protected staged tasks & all 4 initial protected tasks intact
    for (let i = 0; i < 22; i++) {
      assert.ok(db.tasks.has(`old_pend_${String(i).padStart(2, '0')}`));
    }
    assert.equal(db.tasks.get(createdIds[0])?.status, 'done');
    assert.equal(db.tasks.get(createdIds[1])?.status, 'in_progress');
    assert.equal(db.tasks.get('prot_done')?.status, 'done');
    assert.equal(db.tasks.get('prot_locked')?.locked, true);
  } finally {
    await ctx.close();
  }
});

test('Recovery Regression: createServerApp wires onAfterActivate to Notion outbox and never fails Apply when Notion sync errors', async () => {
  const { encryptNotionToken } = await import('../../integrations/notion/notionAuth.ts');
  const { InMemoryNotionStore } = await import('../../integrations/notion/notionStore.ts');
  const { NotionIntegrationError } = await import('../../integrations/notion/notionTypes.ts');

  const prevKey = process.env.NOTION_TOKEN_ENCRYPTION_KEY;
  process.env.NOTION_TOKEN_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  const distClient = new MockDistributionFirestoreClient();
  const distStore = new DurableDistributionJobStore({ inMemoryOnly: true });
  const notionStore = new InMemoryNotionStore();

  const db = distClient.ensureUser(USER_1.uid);
  db.userProfile = {
    dailyCapacityMinutes: 240,
    weekendCapacityMinutes: 240,
    availabilityMode: 'focus_budget',
  };
  db.targets.set('tgt_notion_hook', {
    id: 'tgt_notion_hook',
    ownerId: USER_1.uid,
    monthKey: '2026-12',
    title: 'Ship Autumn Collection',
    category: 'business',
    unitLabel: 'step',
    totalUnits: 1,
    completedUnits: 0,
    priority: 'high',
    paused: false,
    notes: '',
    estimatedMinutesPerUnit: 45,
    defaultSessionMinutes: 45,
  });
  db.tasks.set('old_pend_replace', {
    id: 'old_pend_replace',
    ownerId: USER_1.uid,
    targetId: 'tgt_notion_hook',
    monthKey: '2026-12',
    dayDate: '2026-12-01',
    title: 'Old Pending Draft',
    category: 'business',
    plannedUnits: 0,
    completedUnits: 0,
    unitLabel: 'step',
    estimatedMinutes: 30,
    timeBlock: 'morning',
    isDone: false,
    status: 'pending',
  });

  await notionStore.saveConfig(USER_1, {
    connected: true,
    workspaceName: 'Test Workspace',
    botId: 'bot_test_1',
    parentPageId: 'page_root',
    parentPageTitle: 'Growth OS',
    databases: {},
    businessPages: {},
    syncGoals: true,
    syncTasks: true,
    syncPlanningHistory: true,
    lastSyncStatus: 'idle',
    lastSyncError: '',
  });
  await notionStore.saveSecret(USER_1, encryptNotionToken('ntn_test_token_123'));

  let notionClientCalled = false;
  const app = createServerApp({
    tokenVerifier: async (token) => {
      if (token === USER_1.idToken) return USER_1;
      throw new Error('Unauthorized');
    },
    distributionDeps: {
      store: distStore,
      client: distClient,
    },
    notionDeps: {
      store: notionStore,
      clientFactory: () => {
        notionClientCalled = true;
        throw new NotionIntegrationError({
          message: 'Notion API 503 Service Unavailable',
          code: 'notion_unavailable',
          statusCode: 503,
        });
      },
    },
  });

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const prevRes = await apiJson(baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        mode: 'rebalance',
        todayDate: '2026-12-01',
        unlimitedHorizon: false,
        loadFromFirestore: true,
      },
    });
    assert.equal(prevRes.status, 200, JSON.stringify(prevRes.json));
    assert.ok(
      ((prevRes.json.result as { tasks: unknown[] }).tasks ?? []).length >= 1,
      `Expected >= 1 scheduled task, got: ${JSON.stringify(prevRes.json.result)}`
    );

    const applyRes = await apiJson(baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        jobId: prevRes.json.jobId,
        rollbackOnFailure: true,
      },
    });
    assert.equal(applyRes.status, 200, JSON.stringify(applyRes.json));
    assert.equal(applyRes.json.ok, true);
    assert.equal((applyRes.json.job as { status: string }).status, 'approved');
    assert.ok(db.scheduleRevisions.has(String(prevRes.json.revisionId)));

    // Wait briefly for the non-blocking post-apply Notion outbox hook to execute
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.equal(notionClientCalled, true, 'createServerApp must trigger Notion outbox sync on Apply');
    const outbox = await notionStore.listOutboxEvents(USER_1);
    assert.ok(
      outbox.some((e) => e.entityType === 'goal' && e.entityId === 'tgt_notion_hook' && e.action === 'upsert'),
      `Goal upsert event should be queued in Notion outbox; got: ${JSON.stringify(outbox)}`
    );
    assert.ok(
      outbox.some((e) => e.entityType === 'task' && e.action === 'upsert'),
      `Created task upsert event should be queued in Notion outbox; got: ${JSON.stringify(outbox)}`
    );
    assert.ok(
      outbox.some((e) => e.entityType === 'task' && e.entityId === 'old_pend_replace' && e.action === 'archive'),
      `Retired task archive event should be queued in Notion outbox; got: ${JSON.stringify(outbox)}`
    );

    const cfgAfter = await notionStore.getConfig(USER_1);
    assert.equal(cfgAfter?.lastSyncStatus, 'failed');
  } finally {
    if (prevKey === undefined) delete process.env.NOTION_TOKEN_ENCRYPTION_KEY;
    else process.env.NOTION_TOKEN_ENCRYPTION_KEY = prevKey;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});

test('Apply & Revision Validation Regression: enforces strict Zod schema on POST /apply and isValidFirestoreDocId on revision/job routes', async () => {
  const ctx = await withDistributionServer({});
  try {
    const db = ctx.client.ensureUser(USER_1.uid);
    db.userProfile = {
      uid: USER_1.uid,
      dailyCapacityMinutes: 240,
      weekendCapacityMinutes: 240,
      availabilityMode: 'focus_budget',
    };
    db.targets.set('tgt_apply_val', {
      id: 'tgt_apply_val',
      ownerId: USER_1.uid,
      monthKey: '2026-12',
      title: 'Apply Schema Verification Task',
      category: 'skills',
      unitLabel: 'session',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'high',
      paused: false,
      notes: '',
      defaultSessionMinutes: 45,
    });

    const prevRes = await apiJson(ctx.baseUrl, '/api/distribution/preview', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        horizon: 'today',
        todayDate: '2026-12-01',
        unlimitedHorizon: false,
        loadFromFirestore: true,
      },
    });
    assert.equal(prevRes.status, 200);
    const validJobId = String(prevRes.json.jobId);
    const validRevisionId = String(prevRes.json.revisionId);

    // 1. Malformed POST /apply payloads -> 400 invalid_input with specific error
    const malformedApplyCases: Array<{ label: string; body: unknown }> = [
      { label: 'array body', body: ['bad'] },
      { label: 'empty object missing identifier', body: {} },
      { label: 'unexpected top-level field', body: { jobId: validJobId, adminBypass: true } },
      { label: 'non-boolean rollbackOnFailure string', body: { jobId: validJobId, rollbackOnFailure: 'true' } },
      { label: 'non-boolean rollbackOnFailure number', body: { jobId: validJobId, rollbackOnFailure: 1 } },
      { label: 'empty idempotencyKey', body: { jobId: validJobId, idempotencyKey: '   ' } },
      { label: 'oversized idempotencyKey', body: { jobId: validJobId, idempotencyKey: 'k'.repeat(121) } },
      { label: 'empty triggerReason', body: { jobId: validJobId, triggerReason: '' } },
      { label: 'non-string triggerReason', body: { jobId: validJobId, triggerReason: 42 } },
      { label: 'oversized triggerReason', body: { jobId: validJobId, triggerReason: 't'.repeat(241) } },
      { label: 'empty revisionTag', body: { jobId: validJobId, revisionTag: ' ' } },
      { label: 'oversized revisionTag', body: { jobId: validJobId, revisionTag: 'r'.repeat(129) } },
      { label: 'invalid jobId format', body: { jobId: 'bad.job.id' } },
      { label: 'invalid revisionId format', body: { revisionId: 'bad revision!' } },
      { label: 'non-object inline previewRequest', body: { previewRequest: 'invalid' } },
    ];

    for (const tc of malformedApplyCases) {
      const res = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
        method: 'POST',
        token: USER_1.idToken,
        body: tc.body,
      });
      assert.equal(res.status, 400, `${tc.label}: expected 400, got ${res.status} (${JSON.stringify(res.json)})`);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.code, 'invalid_input', `${tc.label}: expected invalid_input`);
      assert.equal(typeof res.json.error, 'string');
      assert.ok(String(res.json.error).length > 5);
    }

    // Mismatched jobId + revisionId -> 400 invalid_input
    const mismatchRes = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { jobId: validJobId, revisionId: 'drev_other_mismatch' },
    });
    assert.equal(mismatchRes.status, 400);
    assert.equal(mismatchRes.json.code, 'invalid_input');
    assert.match(String(mismatchRes.json.error), /does not match/i);

    // Inline previewRequest with client capacity override -> 403 forbidden (not generic 400/500)
    const inlineForbidden = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        rollbackOnFailure: true,
        previewRequest: {
          horizon: 'today',
          todayDate: '2026-12-01',
          availableMinutes: 420,
          loadFromFirestore: true,
        },
      },
    });
    assert.equal(inlineForbidden.status, 403);
    assert.equal(inlineForbidden.json.ok, false);
    assert.equal(inlineForbidden.json.code, 'forbidden');
    assert.match(String(inlineForbidden.json.error), /availableMinutes/i);

    // 2. Invalid revisionId & jobId in path params -> 400 invalid_input
    const invalidIds = ['rev.with.dot', 'bad$id', '%20', 'x'.repeat(129)];
    for (const badId of invalidIds) {
      const rbBad = await apiJson(ctx.baseUrl, `/api/distribution/revisions/${badId}/rollback`, {
        method: 'POST',
        token: USER_1.idToken,
      });
      assert.equal(rbBad.status, 400, `rollback ${badId}: expected 400, got ${rbBad.status}`);
      assert.equal(rbBad.json.ok, false);
      assert.equal(rbBad.json.code, 'invalid_input');

      const detailBad = await apiJson(ctx.baseUrl, `/api/distribution/revisions/${badId}`, {
        token: USER_1.idToken,
      });
      assert.equal(detailBad.status, 400, `detail ${badId}: expected 400, got ${detailBad.status}`);
      assert.equal(detailBad.json.code, 'invalid_input');

      const jobBad = await apiJson(ctx.baseUrl, `/api/distribution/jobs/${badId}`, {
        token: USER_1.idToken,
      });
      assert.equal(jobBad.status, 400, `job ${badId}: expected 400, got ${jobBad.status}`);
      assert.equal(jobBad.json.code, 'invalid_input');
    }

    // Valid strictly-typed Apply payload succeeds cleanly
    const validApply = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: {
        jobId: validJobId,
        revisionId: validRevisionId,
        idempotencyKey: 'apply_strict_ok_1',
        triggerReason: 'Verified strict apply',
        revisionTag: 'strict-tag-1',
        rollbackOnFailure: true,
      },
    });
    assert.equal(validApply.status, 200, JSON.stringify(validApply.json));
    assert.equal(validApply.json.ok, true);
  } finally {
    await ctx.close();
  }
});

test('Structured Error Regression: Firebase and persistence failures never silently degrade into generic 404 or 500 errors', async () => {
  const baseClient = new MockDistributionFirestoreClient();
  const baseStore = new DurableDistributionJobStore({ inMemoryOnly: true });

  let getRevisionError: FirestorePersistenceError | null = null;
  let storeListError: FirestorePersistenceError | null = null;
  let storeGetJobError: FirestorePersistenceError | null = null;
  let storeGetByRevError: FirestorePersistenceError | null = null;

  const clientProxy: DistributionFirestoreClient = {
    usesUserTokenRules: () => baseClient.usesUserTokenRules(),
    verifyUserDocumentExists: (u) => baseClient.verifyUserDocumentExists(u),
    listTargets: (u) => baseClient.listTargets(u),
    listTasks: (u) => baseClient.listTasks(u),
    listRevisions: (u, l) => baseClient.listRevisions(u, l),
    getRevision: async (u, r) => {
      if (getRevisionError) throw getRevisionError;
      return baseClient.getRevision(u, r);
    },
    loadWorkspaceContext: (u) => baseClient.loadWorkspaceContext(u),
    commitBatch: (u, ops) => baseClient.commitBatch(u, ops),
  };

  const storeProxy: typeof baseStore = Object.assign(
    Object.create(Object.getPrototypeOf(baseStore)),
    baseStore,
    {
      createJob: baseStore.createJob.bind(baseStore),
      getJob: async (uid: string, jobId: string) => {
        if (storeGetJobError) throw storeGetJobError;
        return baseStore.getJob(uid, jobId);
      },
      getJobByRevisionId: async (uid: string, revId: string) => {
        if (storeGetByRevError) throw storeGetByRevError;
        return baseStore.getJobByRevisionId(uid, revId);
      },
      getJobByIdempotencyKey: baseStore.getJobByIdempotencyKey.bind(baseStore),
      getJobByApplyIdempotencyKey: baseStore.getJobByApplyIdempotencyKey.bind(baseStore),
      listJobs: async (uid: string, limit?: number) => {
        if (storeListError) throw storeListError;
        return baseStore.listJobs(uid, limit);
      },
      updateJob: baseStore.updateJob.bind(baseStore),
      getDiagnostics: baseStore.getDiagnostics.bind(baseStore),
    }
  );

  const ctx = await withDistributionServer({
    client: clientProxy as unknown as MockDistributionFirestoreClient,
    store: storeProxy,
  });

  try {
    baseClient.ensureUser(USER_1.uid);

    // 1. Firebase permission_denied on getRevision must return 403 permission_denied (NOT 404 not_found)
    getRevisionError = new FirestorePersistenceError({
      message: 'Firestore rules rejected revision read (Missing permissions).',
      code: 'permission_denied',
      httpStatus: 403,
      path: `users/${USER_1.uid}/scheduleRevisions/drev_perm_test`,
      retryable: false,
    });

    const applyByRevErr = await apiJson(ctx.baseUrl, '/api/distribution/apply', {
      method: 'POST',
      token: USER_1.idToken,
      body: { revisionId: 'drev_perm_test' },
    });
    assert.equal(applyByRevErr.status, 403);
    assert.equal(applyByRevErr.json.ok, false);
    assert.equal(applyByRevErr.json.code, 'permission_denied');
    assert.match(String(applyByRevErr.json.error), /Missing permissions/i);

    const rollbackRevErr = await apiJson(
      ctx.baseUrl,
      '/api/distribution/revisions/drev_perm_test/rollback',
      { method: 'POST', token: USER_1.idToken }
    );
    assert.equal(rollbackRevErr.status, 403);
    assert.equal(rollbackRevErr.json.ok, false);
    assert.equal(rollbackRevErr.json.code, 'permission_denied');
    assert.match(String(rollbackRevErr.json.error), /Missing permissions/i);

    const detailRevErr = await apiJson(
      ctx.baseUrl,
      '/api/distribution/revisions/drev_perm_test',
      { token: USER_1.idToken }
    );
    assert.equal(detailRevErr.status, 403);
    assert.equal(detailRevErr.json.code, 'permission_denied');
    assert.match(String(detailRevErr.json.error), /Missing permissions/i);

    // 2. Transient Firestore 503 on getRevision must return 503 transient_failure (NOT 404)
    getRevisionError = new FirestorePersistenceError({
      message: 'Firestore backend temporarily unavailable.',
      code: 'transient_failure',
      httpStatus: 503,
      path: `users/${USER_1.uid}/scheduleRevisions/drev_503_test`,
      retryable: true,
    });

    const detail503 = await apiJson(
      ctx.baseUrl,
      '/api/distribution/revisions/drev_503_test',
      { token: USER_1.idToken }
    );
    assert.equal(detail503.status, 503);
    assert.equal(detail503.json.code, 'transient_failure');
    assert.equal(detail503.json.retryable, true);
    assert.match(String(detail503.json.error), /temporarily unavailable/i);
    getRevisionError = null;

    // 3. Persistence errors on GET /jobs, GET /jobs/:jobId, GET /revisions/:revisionId must preserve status & code (NOT 500 server_error)
    storeListError = new FirestorePersistenceError({
      message: 'Distribution job store read throttled (429).',
      code: 'transient_failure',
      httpStatus: 503,
      path: `users/${USER_1.uid}/distributionJobs`,
      retryable: true,
    });
    const jobsErrRes = await apiJson(ctx.baseUrl, '/api/distribution/jobs', {
      token: USER_1.idToken,
    });
    assert.equal(jobsErrRes.status, 503);
    assert.equal(jobsErrRes.json.code, 'transient_failure');
    assert.equal(jobsErrRes.json.retryable, true);
    assert.match(String(jobsErrRes.json.error), /throttled/i);
    storeListError = null;

    storeGetJobError = new FirestorePersistenceError({
      message: 'Job payload exceeds read integrity guard.',
      code: 'validation_failed',
      httpStatus: 422,
      path: `users/${USER_1.uid}/distributionJobs/djob_bad_chunk`,
      retryable: false,
    });
    const jobDetailErrRes = await apiJson(
      ctx.baseUrl,
      '/api/distribution/jobs/djob_bad_chunk',
      { token: USER_1.idToken }
    );
    assert.equal(jobDetailErrRes.status, 422);
    assert.equal(jobDetailErrRes.json.code, 'validation_failed');
    assert.equal(jobDetailErrRes.json.retryable, false);
    assert.match(String(jobDetailErrRes.json.error), /integrity guard/i);
    storeGetJobError = null;

    storeGetByRevError = new FirestorePersistenceError({
      message: 'Revision job store permission denied.',
      code: 'permission_denied',
      httpStatus: 403,
      path: `users/${USER_1.uid}/distributionJobs`,
      retryable: false,
    });
    const revDetailStoreErr = await apiJson(
      ctx.baseUrl,
      '/api/distribution/revisions/drev_store_err',
      { token: USER_1.idToken }
    );
    assert.equal(revDetailStoreErr.status, 403);
    assert.equal(revDetailStoreErr.json.code, 'permission_denied');
    assert.match(String(revDetailStoreErr.json.error), /permission denied/i);
    storeGetByRevError = null;
  } finally {
    await ctx.close();
  }
});

test('Default persistence factory: explicit Admin Firestore selects shared job storage and distributed locking', async () => {
  const { createDefaultDistributionPersistence } = await import('../schedulePersistence.ts');
  const { db } = createInMemoryAdminFirestore();
  const runtime = createDefaultDistributionPersistence({ adminDb: db });

  assert.ok(runtime.store instanceof FirestoreDistributionJobStore);
  assert.ok(runtime.lockManager instanceof FirestoreDistributionLockManager);
  assert.equal(runtime.lockManager.scope, 'distributed_firestore');

  const diagnostics = runtime.store.getDiagnostics();
  assert.equal(diagnostics.storageScope, 'firestore_admin');
  assert.equal(diagnostics.multiInstanceShared, true);
  assert.equal(diagnostics.isEphemeralStorage, false);
});

test('After a restart the server has lost a plan that was not applied; a new one can be applied', async () => {
  const client = new MockDistributionFirestoreClient();
  client.ensureUser(USER_1.uid).tasks.set('task_own', {
    id: 'task_own',
    ownerId: USER_1.uid,
    targetId: 'general',
    monthKey: '2026-12',
    dayDate: '2026-12-01',
    title: 'Passport renewal',
    category: 'personal',
    plannedUnits: 1,
    completedUnits: 0,
    unitLabel: 'step',
    estimatedMinutes: 60,
    timeBlock: 'afternoon',
    isDone: false,
    status: 'pending',
  } as unknown as DistributionTaskInput & Record<string, unknown>);
  const start = async () => {
    const server = await withDistributionServer({ client });
    const api = createDistributionApiClient({
      baseUrl: server.baseUrl,
      getAuthToken: async () => USER_1.idToken,
    });
    const preview = (todayDate: string, days: Partial<DistributionPreviewRequest>) =>
      api.previewDistribution({
        horizon: 'week',
        mode: 'plan',
        distributionMode: 'manual',
        todayDate,
        monthKey: '2026-12',
        loadFromFirestore: true,
        forceRefresh: true,
        ...days,
      });
    return { ...api, preview, close: server.close };
  };

  // Once before anything was ever applied, and once after it.
  for (const status of [404, 410]) {
    const before = await start();
    const lost = await before.preview('2026-12-01', {
      horizon: 'custom',
      customStartDate: '2026-12-01',
      customEndDate: '2026-12-13',
    });
    await before.close();

    const after = await start();
    try {
      await assert.rejects(after.applyDistribution({ jobId: lost.jobId }), (err: unknown) => {
        assert.equal((err as { status: number }).status, status);
        return isPlanGone(err);
      });
      // The next day: the same days again, without the one that is over.
      const remade = await after.preview('2026-12-02', requestForSameDays(lost.job, '2026-12-02'));
      const days = remade.result.dailyBreakdown.map((day) => day.dayDate);
      assert.deepEqual([days.length, days[0], days.at(-1)], [12, '2026-12-02', '2026-12-13']);
      assert.equal((await after.applyDistribution({ jobId: remade.jobId })).ok, true);
    } finally {
      await after.close();
    }
  }
  assert.equal(isPlanGone(new Error('Distribution job not found.')), false);
});
