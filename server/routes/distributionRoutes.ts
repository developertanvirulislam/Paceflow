import crypto from 'crypto';
import express, { type Router } from 'express';
import type { CapacityBusyBlockInput } from '../../shared/capacityEngine.ts';
import {
  DEFAULT_USER_TIMEZONE,
  getCurrentHHMMInTimeZone,
  getTodayDateInTimeZone,
  hhmmToMinutes,
} from '../../shared/classRoutine.ts';
import { aiService as defaultAIService } from '../ai/aiService.ts';
import { AIServiceError } from '../ai/types.ts';
import { sanitizeSecretText } from '../ai/validation.ts';
import {
  getAIProviderAvailability,
  type ProposalAIService,
} from '../distribution/aiProposalAdapter.ts';
import { isValidFirestoreDocId } from '../distribution/firestoreRulesValidator.ts';
import { runDistributionEngine } from '../distribution/orchestrator.ts';
import {
  applyRequestSchema,
  formatApplyValidationError,
  formatPreviewValidationError,
  previewRequestSchema,
} from '../distribution/previewValidation.ts';
import type { Firestore } from 'firebase-admin/firestore';
import {
  applyDistributionRevision,
  type ApplyRevisionOptions,
  assertDistributionTopologySafe,
  createDefaultDistributionPersistence,
  type DistributionFirestoreClient,
  type DistributionJobRecord,
  type DistributionJobStore,
  type DistributionLockManager,
  FirestoreDistributionJobStore,
  FirestoreDistributionLockManager,
  FirestorePersistenceError,
  InProcessDistributionLockManager,
  isMultiInstanceDeclaredByEnv,
  makeDeterministicRevisionId,
  makeRollbackRevisionId,
  rollbackDistributionRevision,
} from '../distribution/schedulePersistence.ts';
import type {
  DistributionEngineRequest,
  DistributionTargetInput,
  DistributionTaskInput,
} from '../distribution/types.ts';
import {
  type AuthenticatedRequest,
  createFirebaseAuthMiddleware,
  type TokenVerifier,
  verifyFirebaseUserToken,
} from '../integrations/notion/notionAuth.ts';

export interface DistributionRouterDeps {
  store?: DistributionJobStore;
  client?: DistributionFirestoreClient;
  lockManager?: DistributionLockManager;
  adminDb?: Firestore;
  aiService?: ProposalAIService;
  tokenVerifier?: TokenVerifier;
  onAfterActivate?: ApplyRevisionOptions['onAfterActivate'];
  loadExternalBusyBlocks?: (params: {
    authUser: NonNullable<AuthenticatedRequest['authUser']>;
    datesToPlan: string[];
    timeZone: string;
  }) => Promise<CapacityBusyBlockInput[]>;
  /** The current time; tests set their own. */
  now?: () => Date;
}

class DistributionInputError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = 'invalid_input', status = 400) {
    super(message);
    this.name = 'DistributionInputError';
    this.code = code;
    this.status = status;
  }
}

const YYYY_MM_DD_RE = /^\d{4}-\d{2}-\d{2}$/;

function addDaysYYYYMMDD(dayDate: string, days: number): string {
  const ms = Date.parse(`${dayDate}T12:00:00Z`);
  if (!Number.isFinite(ms)) return dayDate;
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

function buildDatesForHorizon(params: {
  horizon: 'today' | 'week' | 'month' | 'custom';
  todayDate: string;
  customStartDate?: string;
  customEndDate?: string;
}): string[] {
  const { horizon, todayDate, customStartDate, customEndDate } = params;
  if (horizon === 'today') {
    return [todayDate];
  }
  if (horizon === 'week') {
    return Array.from({ length: 7 }, (_, i) => addDaysYYYYMMDD(todayDate, i));
  }
  if (horizon === 'month') {
    const [yStr, mStr, dStr] = todayDate.split('-');
    const year = Number(yStr);
    const month = Number(mStr);
    const day = Number(dStr);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const out: string[] = [];
    for (let d = day; d <= daysInMonth; d++) {
      out.push(`${yStr}-${mStr}-${String(d).padStart(2, '0')}`);
    }
    return out.length > 0 ? out : [todayDate];
  }

  // custom horizon
  const start =
    customStartDate && YYYY_MM_DD_RE.test(customStartDate) ? customStartDate : todayDate;
  const end =
    customEndDate && YYYY_MM_DD_RE.test(customEndDate)
      ? customEndDate
      : addDaysYYYYMMDD(start, 6);
  const startMs = Date.parse(`${start}T12:00:00Z`);
  const endMs = Date.parse(`${end}T12:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return [start];
  }
  const dayCount = Math.min(90, Math.floor((endMs - startMs) / 86_400_000) + 1);
  return Array.from({ length: dayCount }, (_, i) => addDaysYYYYMMDD(start, i));
}

function toPublicJobSummary(job: DistributionJobRecord) {
  return {
    jobId: job.jobId,
    ownerId: job.ownerId,
    revisionId: job.revisionId,
    status: job.status,
    distributionMode: job.distributionMode,
    horizon: job.horizon,
    unlimitedHorizon: job.unlimitedHorizon,
    maxHorizonDays: job.maxHorizonDays,
    horizonStatus: job.horizonStatus,
    safetyLimitReached: job.safetyLimitReached,
    idempotencyKey: job.idempotencyKey,
    error: job.error,
    errorCode: job.errorCode,
    applyProgress: job.applyProgress
      ? {
          revisionId: job.applyProgress.revisionId,
          scheduleRevisionNumber: job.applyProgress.scheduleRevisionNumber,
          totalCreateBatches: job.applyProgress.totalCreateBatches,
          completedCreateBatches: job.applyProgress.completedCreateBatches,
          stagedTaskCount: job.applyProgress.stagedTaskIds.length,
          stagedTaskIds: job.applyProgress.stagedTaskIds,
          totalRetireBatches: job.applyProgress.totalRetireBatches,
          completedRetireBatches: job.applyProgress.completedRetireBatches,
          retiredTaskIds: job.applyProgress.retiredTaskIds,
          activatedAtIso: job.applyProgress.activatedAtIso,
          rolledBack: job.applyProgress.rolledBack,
          rolledBackAtIso: job.applyProgress.rolledBackAtIso,
          recoverable: job.applyProgress.recoverable,
          failedStage: job.applyProgress.failedStage,
          failedBatchIndex: job.applyProgress.failedBatchIndex,
          lastError: job.applyProgress.lastError,
          lastErrorCode: job.applyProgress.lastErrorCode,
        }
      : undefined,
    createdAtIso: job.createdAtIso,
    updatedAtIso: job.updatedAtIso,
    approvedAtIso: job.approvedAtIso,
    resultSummary: job.result
      ? {
          generationMethod: job.result.generationMethod,
          modelId: job.result.modelId,
          scheduledTaskCount: job.result.tasks.length,
          replacedTaskCount: job.result.replacedTaskIds.length,
          preservedCompletedCount: job.result.preservedCompletedCount,
          preservedLockedCount: job.result.preservedLockedCount,
          preservedInProgressCount: job.result.preservedInProgressCount,
          horizonStatus: job.result.horizonStatus,
          safetyLimitReached: job.result.safetyLimitReached,
          initialHorizonDays: job.result.initialHorizonDays,
          effectiveHorizonDays: job.result.effectiveHorizonDays,
          extendedDatesCount: job.result.extendedDatesCount,
          pendingItemCount: job.result.pendingItems.length,
          conflictCount: job.result.conflicts.length,
          brandAnalytics: job.result.brandAnalytics,
          accounting: job.result.accounting,
        }
      : undefined,
    result: job.result,
  };
}

async function detectUserStorageLoss(
  authUser: NonNullable<AuthenticatedRequest['authUser']>,
  store: DistributionJobStore,
  client: DistributionFirestoreClient
): Promise<boolean> {
  const diag = store.getDiagnostics?.();
  if (diag && (diag.storageScope === 'firestore_admin' || diag.restartedWithPersistedJobs)) {
    return false;
  }
  const localJobs = await store.listJobs(authUser.uid, 1);
  if (localJobs.length > 0) return false;
  try {
    const revisions = await client.listRevisions(authUser, 10);
    return revisions.some((r) => r.id.startsWith('drev_') || r.revisionTag?.startsWith('drev_'));
  } catch (err) {
    if (err instanceof FirestorePersistenceError && !err.retryable) {
      throw err;
    }
    return false;
  }
}

function sendDistributionRouteError(
  res: express.Response,
  err: unknown,
  fallbackMessage: string,
  includeOkFalse = false
): void {
  const prefix = includeOkFalse ? { ok: false as const } : {};
  if (err instanceof DistributionInputError) {
    res.status(err.status).json({
      ...prefix,
      error: err.message,
      code: err.code,
      retryable: false,
    });
    return;
  }
  if (err instanceof AIServiceError) {
    const status = err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 400;
    res.status(status).json({
      ...prefix,
      error: err.message,
      code: err.code === 'provider_unavailable' ? 'ai_provider_unavailable' : err.code,
      provider: err.provider,
      retryable: err.retryable,
    });
    return;
  }
  if (err instanceof FirestorePersistenceError) {
    res.status(err.httpStatus).json({
      ...prefix,
      error: err.message,
      code: err.code,
      ...(err.path ? { path: err.path } : {}),
      retryable: err.retryable,
    });
    return;
  }
  res.status(500).json({
    ...prefix,
    error: sanitizeSecretText(err instanceof Error ? err.message : fallbackMessage),
    code: 'server_error',
  });
}

type RawPreviewPayload = Record<string, unknown>;

function arrayNumberSetsEqual(a?: number[], b?: number[]): boolean {
  if (a === undefined && b === undefined) return true;
  if (!a || !b) return false;
  const setA = Array.from(new Set(a)).sort((x, y) => x - y);
  const setB = Array.from(new Set(b)).sort((x, y) => x - y);
  return setA.length === setB.length && setA.every((v, i) => v === setB[i]);
}

async function resolveAndValidatePreviewRequest(params: {
  raw: RawPreviewPayload;
  authUser: NonNullable<AuthenticatedRequest['authUser']>;
  client: DistributionFirestoreClient;
  loadExternalBusyBlocks?: DistributionRouterDeps['loadExternalBusyBlocks'];
  now?: DistributionRouterDeps['now'];
}): Promise<{
  engineRequest: DistributionEngineRequest;
  idempotencyKey?: string;
  forceRefresh: boolean;
}> {
  const { raw, authUser, client, loadExternalBusyBlocks } = params;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DistributionInputError('Request body must be a JSON object.');
  }

  const parsed = previewRequestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DistributionInputError(
      formatPreviewValidationError(parsed.error),
      'invalid_input',
      400
    );
  }
  const v = parsed.data;

  if (v.loadFromFirestore === false) {
    throw new DistributionInputError(
      'Client-only schedule previews bypassing server workspace loading are not permitted.',
      'forbidden',
      403
    );
  }

  const clientOverrideFields: string[] = [];
  if (v.externalBusyBlocks !== undefined) clientOverrideFields.push('externalBusyBlocks');
  if (v.blockedWindows !== undefined) clientOverrideFields.push('blockedWindows');
  if (v.classSessions !== undefined) clientOverrideFields.push('classSessions');
  if (v.classRoutines !== undefined) clientOverrideFields.push('classRoutines');
  if (v.classExceptions !== undefined) clientOverrideFields.push('classExceptions');
  if (v.sleepSchedules !== undefined) clientOverrideFields.push('sleepSchedules');
  if (v.sleepOverrides !== undefined) clientOverrideFields.push('sleepOverrides');
  if (v.environmentCategories !== undefined) clientOverrideFields.push('environmentCategories');
  if (v.subcategories !== undefined) clientOverrideFields.push('subcategories');
  if (v.performanceProfile !== undefined) clientOverrideFields.push('performanceProfile');

  if (clientOverrideFields.length > 0) {
    throw new DistributionInputError(
      `Unauthorized client constraint override (${clientOverrideFields.join(', ')}). Scheduling constraints must come from server workspace data.`,
      'forbidden',
      403
    );
  }

  const horizon: DistributionEngineRequest['horizon'] = v.horizon ?? 'week';
  const mode: DistributionEngineRequest['mode'] = v.mode ?? 'plan';
  const distributionMode: DistributionEngineRequest['distributionMode'] =
    v.distributionMode ?? 'manual';
  const timeZone = v.timeZone ?? DEFAULT_USER_TIMEZONE;
  const now = params.now?.() ?? new Date();
  const todayDate = v.todayDate ?? getTodayDateInTimeZone(timeZone, now);

  const datesToPlan =
    v.datesToPlan && v.datesToPlan.length > 0
      ? v.datesToPlan
      : buildDatesForHorizon({
          horizon,
          todayDate,
          customStartDate: v.customStartDate,
          customEndDate: v.customEndDate,
        });

  const maxHorizonDays =
    v.maxHorizonDays !== undefined && v.maxHorizonDays !== null ? v.maxHorizonDays : undefined;
  const horizonChunkDays =
    v.horizonChunkDays !== undefined && v.horizonChunkDays !== null
      ? v.horizonChunkDays
      : undefined;
  const unlimitedHorizon = v.unlimitedHorizon !== false;

  // Always load authoritative workspace context from Firestore
  const loadedContext = await client.loadWorkspaceContext(authUser);

  const serverTargetsById = new Map<string, DistributionTargetInput & { ownerId?: string }>();
  for (const target of loadedContext.targets) {
    const withOwner = target as DistributionTargetInput & { ownerId?: string };
    if (withOwner.ownerId && withOwner.ownerId !== authUser.uid) {
      throw new DistributionInputError(
        'Workspace contains a target not owned by the authenticated user.',
        'forbidden',
        403
      );
    }
    serverTargetsById.set(target.id, withOwner);
  }

  const serverTasksById = new Map<string, DistributionTaskInput & { ownerId?: string }>();
  for (const task of loadedContext.existingTasks) {
    const withOwner = task as DistributionTaskInput & { ownerId?: string };
    if (withOwner.ownerId && withOwner.ownerId !== authUser.uid) {
      throw new DistributionInputError(
        'Workspace contains a task not owned by the authenticated user.',
        'forbidden',
        403
      );
    }
    serverTasksById.set(task.id, withOwner);
  }

  const serverCategoryIds = new Set(loadedContext.environmentCategories.map((c) => c.id));
  const serverSubcategoryIds = new Set(loadedContext.subcategories.map((s) => s.id));

  let resolvedTargets: DistributionTargetInput[];
  if (v.targets !== undefined) {
    resolvedTargets = v.targets.map((inlineTarget) => {
      if (inlineTarget.ownerId !== undefined && inlineTarget.ownerId !== authUser.uid) {
        throw new DistributionInputError(
          `Target "${inlineTarget.id}" ownerId does not match authenticated user.`,
          'forbidden',
          403
        );
      }
      const serverTarget = serverTargetsById.get(inlineTarget.id);
      if (!serverTarget) {
        throw new DistributionInputError(
          `Unauthorized target ID "${inlineTarget.id}": target does not exist in your workspace.`,
          'forbidden',
          403
        );
      }
      if (
        inlineTarget.environmentCategoryId &&
        serverCategoryIds.size > 0 &&
        !serverCategoryIds.has(inlineTarget.environmentCategoryId)
      ) {
        throw new DistributionInputError(
          `Unauthorized environmentCategoryId "${inlineTarget.environmentCategoryId}" on target "${inlineTarget.id}".`,
          'forbidden',
          403
        );
      }
      if (
        inlineTarget.subcategoryId &&
        serverSubcategoryIds.size > 0 &&
        !serverSubcategoryIds.has(inlineTarget.subcategoryId)
      ) {
        throw new DistributionInputError(
          `Unauthorized subcategoryId "${inlineTarget.subcategoryId}" on target "${inlineTarget.id}".`,
          'forbidden',
          403
        );
      }
      return serverTarget;
    });
  } else {
    resolvedTargets = loadedContext.targets;
  }

  let resolvedExistingTasks: DistributionTaskInput[];
  if (v.existingTasks !== undefined) {
    resolvedExistingTasks = v.existingTasks.map((inlineTask) => {
      if (inlineTask.ownerId !== undefined && inlineTask.ownerId !== authUser.uid) {
        throw new DistributionInputError(
          `Task "${inlineTask.id}" ownerId does not match authenticated user.`,
          'forbidden',
          403
        );
      }
      const serverTask = serverTasksById.get(inlineTask.id);
      if (!serverTask) {
        throw new DistributionInputError(
          `Unauthorized task ID "${inlineTask.id}": task does not exist in your workspace.`,
          'forbidden',
          403
        );
      }
      if (
        inlineTask.targetId !== 'general' &&
        (!serverTargetsById.has(inlineTask.targetId) ||
          inlineTask.targetId !== serverTask.targetId)
      ) {
        throw new DistributionInputError(
          `Unauthorized targetId "${inlineTask.targetId}" on task "${inlineTask.id}".`,
          'forbidden',
          403
        );
      }
      return serverTask;
    });
  } else {
    resolvedExistingTasks = loadedContext.existingTasks;
  }

  if (v.aiProposalsOverride !== undefined) {
    const resolvedTargetIds = new Set(resolvedTargets.map((t) => t.id));
    for (const proposal of v.aiProposalsOverride) {
      if (!resolvedTargetIds.has(proposal.targetId) || !serverTargetsById.has(proposal.targetId)) {
        throw new DistributionInputError(
          `Unauthorized targetId "${proposal.targetId}" in aiProposalsOverride.`,
          'forbidden',
          403
        );
      }
    }
  }

  if (resolvedTargets.length === 0 && resolvedExistingTasks.length === 0) {
    throw new DistributionInputError(
      'At least one target or existing task is required to generate a schedule preview.'
    );
  }

  // Enforce authoritative server capacity profile when loaded from server userProfile
  let availableMinutes = v.availableMinutes;
  let weekendMinutes = v.weekendMinutes;
  let weekendDays = v.weekendDays;
  let recoveryBufferMinutes = v.recoveryBufferMinutes;
  let dailyAvailabilityOverrides = v.dailyAvailabilityOverrides;
  let recurringWeeklyAvailability = v.recurringWeeklyAvailability;

  if ('userProfile' in loadedContext && loadedContext.userProfile !== undefined) {
    const serverProfile = loadedContext.userProfile;
    const serverDaily = serverProfile ? serverProfile.dailyCapacityMinutes : 240;
    const serverWeekend = serverProfile ? serverProfile.weekendCapacityMinutes : 300;
    const serverMode = serverProfile?.availabilityMode ?? 'focus_budget';
    const serverWeekendDays = serverProfile?.weekendDays;
    const serverRecovery = serverProfile?.recoveryBufferMinutes;
    const maxAllowedDaily = Math.max(serverDaily, serverWeekend);

    if (v.availabilityMode !== undefined && v.availabilityMode !== serverMode) {
      throw new DistributionInputError(
        'Unauthorized availabilityMode override: profile availability mode is managed by your workspace.',
        'forbidden',
        403
      );
    }
    if (v.weekendMinutes !== undefined && v.weekendMinutes !== serverWeekend) {
      throw new DistributionInputError(
        'Unauthorized weekendMinutes override: weekend capacity is managed by your workspace profile.',
        'forbidden',
        403
      );
    }
    if (
      v.weekendDays !== undefined &&
      !arrayNumberSetsEqual(v.weekendDays, serverWeekendDays)
    ) {
      throw new DistributionInputError(
        'Unauthorized weekendDays override: weekend days are managed by your workspace profile.',
        'forbidden',
        403
      );
    }
    if (v.recoveryBufferMinutes !== undefined && v.recoveryBufferMinutes !== serverRecovery) {
      throw new DistributionInputError(
        'Unauthorized recoveryBufferMinutes override.',
        'forbidden',
        403
      );
    }
    if (v.recurringWeeklyAvailability !== undefined) {
      throw new DistributionInputError(
        'Unauthorized recurringWeeklyAvailability override.',
        'forbidden',
        403
      );
    }

    if (v.availableMinutes !== undefined) {
      if (v.availableMinutes === null) {
        throw new DistributionInputError(
          'Unauthorized availableMinutes override.',
          'forbidden',
          403
        );
      }
      if (horizon === 'today') {
        if (v.availableMinutes > serverDaily) {
          throw new DistributionInputError(
            `Unauthorized availableMinutes override (${v.availableMinutes}m exceeds workspace daily capacity ${serverDaily}m).`,
            'forbidden',
            403
          );
        }
      } else if (v.availableMinutes !== serverDaily) {
        throw new DistributionInputError(
          'Unauthorized availableMinutes override: daily capacity is managed by your workspace profile.',
          'forbidden',
          403
        );
      }
    }

    if (v.dailyAvailabilityOverrides !== undefined) {
      for (const [overrideDate, overrideMinutes] of Object.entries(
        v.dailyAvailabilityOverrides
      )) {
        if (overrideMinutes > maxAllowedDaily) {
          throw new DistributionInputError(
            `Unauthorized dailyAvailabilityOverrides for ${overrideDate} (${overrideMinutes}m exceeds workspace capacity ${maxAllowedDaily}m).`,
            'forbidden',
            403
          );
        }
      }
    }

    availableMinutes = serverDaily;
    if (horizon === 'today' && typeof v.availableMinutes === 'number') {
      dailyAvailabilityOverrides = {
        ...dailyAvailabilityOverrides,
        [todayDate]: v.availableMinutes,
      };
    }
    weekendMinutes = serverWeekend;
    weekendDays = serverWeekendDays;
    recoveryBufferMinutes = serverRecovery;
    recurringWeeklyAvailability = undefined;
  }

  const serverExternalBusyBlocks =
    (loadExternalBusyBlocks
      ? await loadExternalBusyBlocks({ authUser, datesToPlan, timeZone })
      : undefined) ??
    loadedContext.externalBusyBlocks ??
    [];

  const engineRequest: DistributionEngineRequest = {
    horizon,
    mode,
    distributionMode,
    todayDate,
    monthKey: v.monthKey ?? todayDate.slice(0, 7),
    datesToPlan,
    timeZone,
    energyLevel: v.energyLevel,
    situationNote: v.situationNote,
    // A plan uses all awake time outside classes, calendar events and locked tasks. The daily
    // budget in the profile does not limit it; minutes sent for one date do.
    availabilityMode: 'full_day',
    ...(todayDate === getTodayDateInTimeZone(timeZone, now)
      ? {
          elapsedTodayMinutes:
            Math.ceil(hhmmToMinutes(getCurrentHHMMInTimeZone(timeZone, now)) / 5) * 5,
        }
      : {}),
    availableMinutes,
    weekendMinutes,
    weekendDays,
    dailyAvailabilityOverrides,
    recurringWeeklyAvailability,
    recoveryBufferMinutes,
    targets: resolvedTargets,
    existingTasks: resolvedExistingTasks,
    ...(v.includeBacklog === false ? { includeBacklog: false } : {}),
    environmentCategories: loadedContext.environmentCategories ?? [],
    subcategories: loadedContext.subcategories ?? [],
    classRoutines: loadedContext.classRoutines ?? [],
    classExceptions: loadedContext.classExceptions ?? [],
    externalBusyBlocks: serverExternalBusyBlocks,
    sleepSchedules: loadedContext.sleepSchedules ?? [],
    sleepOverrides: loadedContext.sleepOverrides ?? [],
    performanceProfile: loadedContext.performanceProfile ?? null,
    preferredProvider: v.preferredProvider,
    preferredModel: v.preferredModel,
    aiProposalsOverride: v.aiProposalsOverride,
    unlimitedHorizon,
    ...(maxHorizonDays !== undefined ? { maxHorizonDays } : {}),
    ...(horizonChunkDays !== undefined ? { horizonChunkDays } : {}),
  };

  return {
    engineRequest,
    idempotencyKey: v.idempotencyKey,
    forceRefresh: v.forceRefresh === true,
  };
}

export function createDistributionRouter(deps: DistributionRouterDeps = {}): {
  router: Router;
  store: DistributionJobStore;
  client: DistributionFirestoreClient;
  lockManager: DistributionLockManager;
} {
  const defaultRuntime =
    !deps.store || !deps.client || !deps.lockManager
      ? createDefaultDistributionPersistence({ adminDb: deps.adminDb })
      : null;

  const store = deps.store ?? defaultRuntime!.store;
  const client = deps.client ?? defaultRuntime!.client;
  const lockManager =
    deps.lockManager ??
    (deps.store instanceof FirestoreDistributionJobStore
      ? new FirestoreDistributionLockManager({ db: deps.store.db })
      : deps.store
      ? new InProcessDistributionLockManager()
      : defaultRuntime!.lockManager);
  const aiService = deps.aiService ?? defaultAIService;

  try {
    assertDistributionTopologySafe({ store, lockManager });
  } catch (err) {
    console.error(
      '[DistributionTopology] Unsafe multi-instance configuration detected:',
      err instanceof Error ? err.message : String(err)
    );
  }

  const router = express.Router();
  router.use(createFirebaseAuthMiddleware(deps.tokenVerifier ?? verifyFirebaseUserToken));

  // 1. Preview schedule via the deterministic /server/distribution/ orchestrator (manual or ai)
  router.post('/preview', async (req: AuthenticatedRequest, res) => {
    try {
      assertDistributionTopologySafe({ store, lockManager });
      const authUser = req.authUser!;
      const raw = (req.body || {}) as RawPreviewPayload;

      const { engineRequest, idempotencyKey, forceRefresh } =
        await resolveAndValidatePreviewRequest({
          raw,
          authUser,
          client,
          loadExternalBusyBlocks: deps.loadExternalBusyBlocks,
          now: deps.now,
        });

      if (engineRequest.distributionMode === 'ai' && engineRequest.preferredProvider) {
        const caps = aiService.getCapabilities();
        const availability = getAIProviderAvailability(caps, engineRequest.preferredProvider);
        if (!availability.available) {
          res.status(400).json({
            error:
              availability.reason ||
              `Selected AI provider "${engineRequest.preferredProvider}" is unavailable on the server.`,
            code: 'ai_provider_unavailable',
            provider: engineRequest.preferredProvider,
            retryable: false,
          });
          return;
        }
      }

      if (idempotencyKey && !forceRefresh) {
        const existing = await store.getJobByIdempotencyKey(authUser.uid, idempotencyKey);
        if (existing && existing.result && existing.status !== 'rolled_back') {
          res.status(200).json({
            preview: true,
            deduplicated: true,
            jobId: existing.jobId,
            revisionId: existing.revisionId,
            job: toPublicJobSummary(existing),
            result: existing.result,
          });
          return;
        }
      }

      const jobId = `djob_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const revisionId = makeDeterministicRevisionId(`${authUser.uid}:${jobId}`);
      const nowIso = new Date().toISOString();

      const result = await runDistributionEngine(engineRequest, {
        aiService,
      });

      const jobRecord: DistributionJobRecord = {
        jobId,
        ownerId: authUser.uid,
        revisionId,
        status: 'preview_ready',
        distributionMode: engineRequest.distributionMode,
        horizon: engineRequest.horizon,
        unlimitedHorizon: engineRequest.unlimitedHorizon !== false,
        maxHorizonDays: result.maxHorizonDays,
        horizonStatus: result.horizonStatus,
        safetyLimitReached: result.safetyLimitReached,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        requestSnapshot: engineRequest,
        result,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      };

      await store.createJob(jobRecord);

      res.status(200).json({
        preview: true,
        deduplicated: false,
        jobId: jobRecord.jobId,
        revisionId: jobRecord.revisionId,
        job: toPublicJobSummary(jobRecord),
        result,
      });
    } catch (err) {
      if (err instanceof DistributionInputError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof AIServiceError) {
        const status = err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 400;
        res.status(status).json({
          error: err.message,
          code: err.code === 'provider_unavailable' ? 'ai_provider_unavailable' : err.code,
          provider: err.provider,
          retryable: err.retryable,
        });
        return;
      }
      if (err instanceof FirestorePersistenceError) {
        res.status(err.httpStatus).json({
          error: err.message,
          code: err.code,
          path: err.path,
          retryable: err.retryable,
        });
        return;
      }
      res.status(500).json({
        error: sanitizeSecretText(
          err instanceof Error ? err.message : 'Failed to generate schedule preview.'
        ),
        code: 'server_error',
      });
    }
  });

  // 2. Apply schedule atomically/safely with revision activation and recovery
  router.post('/apply', async (req: AuthenticatedRequest, res) => {
    try {
      assertDistributionTopologySafe({ store, lockManager });
      const authUser = req.authUser!;
      const rawBody = req.body;
      if (
        rawBody !== undefined &&
        (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody))
      ) {
        throw new DistributionInputError('Request body must be a JSON object.', 'invalid_input', 400);
      }

      const parsedApply = applyRequestSchema.safeParse(rawBody ?? {});
      if (!parsedApply.success) {
        throw new DistributionInputError(
          formatApplyValidationError(parsedApply.error),
          'invalid_input',
          400
        );
      }
      const v = parsedApply.data;

      let job: DistributionJobRecord | null = null;

      if (v.jobId) {
        job = await store.getJob(authUser.uid, v.jobId);
        if (!job) {
          const storageLost = await detectUserStorageLoss(authUser, store, client);
          if (storageLost) {
            res.status(410).json({
              ok: false,
              storageLossDetected: true,
              error:
                'Distribution job state is unavailable because ephemeral local job storage was reset after container recreation. Existing Firestore revisions remain intact; please run a new schedule preview.',
              code: 'job_state_unavailable',
              retryable: false,
            });
            return;
          }
          res.status(404).json({
            ok: false,
            error: 'Distribution job not found.',
            code: 'not_found',
            retryable: false,
          });
          return;
        }
        if (v.revisionId && job.revisionId !== v.revisionId) {
          throw new DistributionInputError(
            `jobId "${v.jobId}" does not match revisionId "${v.revisionId}".`,
            'invalid_input',
            400
          );
        }
      } else if (v.revisionId) {
        const revId = v.revisionId;
        job = await store.getJobByRevisionId(authUser.uid, revId);
        if (!job) {
          const [firestoreRev, rollbackAuditRev] = await Promise.all([
            client.getRevision(authUser, revId),
            client.getRevision(authUser, makeRollbackRevisionId(revId)),
          ]);
          if (rollbackAuditRev) {
            res.status(409).json({
              ok: false,
              storageLossDetected: true,
              error: 'This revision was previously rolled back. Run a new preview before applying.',
              code: 'revision_rolled_back',
              retryable: false,
            });
            return;
          }
          if (firestoreRev) {
            res.status(200).json({
              ok: true,
              idempotent: true,
              alreadyApplied: true,
              recoveredFromFirestore: true,
              recoveredFromPartialFailure: false,
              storageLossDetected: true,
              revisionId: revId,
              scheduleRevisionNumber: 2,
              createdTaskIds: [],
              skippedExistingTaskIds: [],
              retiredTaskIds: [],
              preservedProtectedTaskCount: 0,
              revision: firestoreRev,
              job: null,
            });
            return;
          }
          const storageLost = await detectUserStorageLoss(authUser, store, client);
          if (storageLost) {
            res.status(410).json({
              ok: false,
              storageLossDetected: true,
              error:
                'Distribution revision job state is unavailable because ephemeral local job storage was reset. Please run a new schedule preview.',
              code: 'job_state_unavailable',
              retryable: false,
            });
            return;
          }
          res.status(404).json({
            ok: false,
            error: 'Distribution revision not found.',
            code: 'not_found',
            retryable: false,
          });
          return;
        }
      } else if (v.idempotencyKey) {
        const cleanKey = v.idempotencyKey;
        job =
          (await store.getJobByApplyIdempotencyKey?.(authUser.uid, cleanKey)) ??
          (await store.getJobByIdempotencyKey(authUser.uid, cleanKey));
      }

      if (!job && v.previewRequest) {
        const rawPreview = (rawBody as Record<string, unknown>).previewRequest as RawPreviewPayload;
        const mergedPreviewRaw: RawPreviewPayload = {
          ...rawPreview,
          ...(rawPreview.idempotencyKey === undefined && v.idempotencyKey
            ? { idempotencyKey: v.idempotencyKey }
            : {}),
        };
        const { engineRequest, idempotencyKey } = await resolveAndValidatePreviewRequest({
          raw: mergedPreviewRaw,
          authUser,
          client,
          loadExternalBusyBlocks: deps.loadExternalBusyBlocks,
          now: deps.now,
        });

        if (engineRequest.distributionMode === 'ai' && engineRequest.preferredProvider) {
          const caps = aiService.getCapabilities();
          const availability = getAIProviderAvailability(caps, engineRequest.preferredProvider);
          if (!availability.available) {
            res.status(400).json({
              ok: false,
              error:
                availability.reason ||
                `Selected AI provider "${engineRequest.preferredProvider}" is unavailable on the server.`,
              code: 'ai_provider_unavailable',
              provider: engineRequest.preferredProvider,
              retryable: false,
            });
            return;
          }
        }

        const existingByKey = idempotencyKey
          ? await store.getJobByIdempotencyKey(authUser.uid, idempotencyKey)
          : null;

        if (existingByKey && existingByKey.result && existingByKey.status !== 'rolled_back') {
          job = existingByKey;
        } else {
          const jobId = `djob_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
          const revisionId = makeDeterministicRevisionId(`${authUser.uid}:${jobId}`);
          const nowIso = new Date().toISOString();
          const result = await runDistributionEngine(engineRequest, { aiService });
          job = await store.createJob({
            jobId,
            ownerId: authUser.uid,
            revisionId,
            status: 'preview_ready',
            distributionMode: engineRequest.distributionMode,
            horizon: engineRequest.horizon,
            unlimitedHorizon: engineRequest.unlimitedHorizon !== false,
            maxHorizonDays: result.maxHorizonDays,
            horizonStatus: result.horizonStatus,
            safetyLimitReached: result.safetyLimitReached,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            requestSnapshot: engineRequest,
            result,
            createdAtIso: nowIso,
            updatedAtIso: nowIso,
          });
        }
      }

      if (!job) {
        res.status(400).json({
          ok: false,
          error: 'jobId, revisionId, or previewRequest is required to apply a schedule.',
          code: 'invalid_input',
          retryable: false,
        });
        return;
      }

      const outcome = await applyDistributionRevision({
        authUser,
        job,
        store,
        client,
        lockManager,
        options: {
          applyIdempotencyKey: v.idempotencyKey,
          revisionTag: v.revisionTag,
          triggerReason: v.triggerReason,
          rollbackOnFailure: v.rollbackOnFailure === true,
          onAfterActivate: deps.onAfterActivate,
        },
      });

      const status = outcome.ok ? 200 : outcome.error?.httpStatus || 503;
      res.status(status).json({
        ...outcome,
        ...(!outcome.ok && outcome.error
          ? {
              code: outcome.error.code,
              retryable: outcome.error.retryable,
            }
          : {}),
        job: toPublicJobSummary(outcome.job),
      });
    } catch (err) {
      sendDistributionRouteError(res, err, 'Failed to apply distribution schedule.', true);
    }
  });

  // 3. Explicit Revision Rollback (restores prior replaced pending tasks & removes revision tasks)
  router.post('/revisions/:revisionId/rollback', async (req: AuthenticatedRequest, res) => {
    try {
      assertDistributionTopologySafe({ store, lockManager });
      const authUser = req.authUser!;
      const revisionId = req.params.revisionId;
      if (!isValidFirestoreDocId(revisionId)) {
        throw new DistributionInputError(
          'Invalid revisionId: must be 1–128 alphanumeric, underscore, or hyphen characters.',
          'invalid_input',
          400
        );
      }

      const job = await store.getJobByRevisionId(authUser.uid, revisionId);
      if (!job) {
        const [firestoreRev, rollbackAuditRev] = await Promise.all([
          client.getRevision(authUser, revisionId),
          client.getRevision(authUser, makeRollbackRevisionId(revisionId)),
        ]);
        if (rollbackAuditRev) {
          res.status(200).json({
            ok: true,
            rolledBack: true,
            alreadyRolledBack: true,
            recoveredFromFirestore: true,
            storageLossDetected: true,
            deletedStagedTaskIds: [],
            restoredTaskIds: [],
            rollbackAuditRevisionId: rollbackAuditRev.id,
            job: null,
          });
          return;
        }
        if (firestoreRev) {
          res.status(409).json({
            ok: false,
            storageLossDetected: true,
            error:
              'Schedule revision exists in Firestore, but local job rollback snapshots were lost after a server restart or container storage reset. Replaced pending task snapshots cannot be reconstructed automatically; please run a new schedule preview instead.',
            code: 'rollback_snapshots_unavailable',
            retryable: false,
          });
          return;
        }
        res.status(404).json({
          ok: false,
          error: 'Distribution revision not found.',
          code: 'not_found',
          retryable: false,
        });
        return;
      }

      const rollback = await rollbackDistributionRevision({
        authUser,
        job,
        store,
        client,
        lockManager,
      });

      res.status(200).json({
        ok: true,
        ...rollback,
        job: toPublicJobSummary(rollback.job),
      });
    } catch (err) {
      sendDistributionRouteError(res, err, 'Failed to roll back schedule revision.', true);
    }
  });

  // 4. Job Status & History
  router.get('/jobs', async (req: AuthenticatedRequest, res) => {
    try {
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 25) || 25));
      const jobs = await store.listJobs(req.authUser!.uid, limit);
      const diag = store.getDiagnostics?.();
      const effectiveLockScope = lockManager.scope;
      const effectiveMultiInstanceShared =
        Boolean(diag?.multiInstanceShared) && effectiveLockScope === 'distributed_firestore';
      const multiInstanceBlockedByConfig =
        isMultiInstanceDeclaredByEnv() && !effectiveMultiInstanceShared;
      res.json({
        jobs: jobs.map(toPublicJobSummary),
        ...(diag
          ? {
              storePersistence: {
                durableMode: diag.durableMode,
                storageScope: diag.storageScope,
                isEphemeralStorage: diag.isEphemeralStorage,
                multiInstanceShared: effectiveMultiInstanceShared,
                concurrencyLockScope: effectiveLockScope,
                singleInstanceRequired: !effectiveMultiInstanceShared,
                multiInstanceBlockedByConfig,
                ...(diag.staleLockTtlMs !== undefined ? { staleLockTtlMs: diag.staleLockTtlMs } : {}),
                restartedWithPersistedJobs: diag.restartedWithPersistedJobs,
                persistedJobCountOnBoot: diag.persistedJobCountOnBoot,
                corruptFilesSkipped: diag.corruptFilesSkipped,
                writeErrorCount: diag.writeErrorCount,
                lastWriteAtIso: diag.lastWriteAtIso,
              },
            }
          : {}),
      });
    } catch (err) {
      sendDistributionRouteError(res, err, 'Failed to list distribution jobs.');
    }
  });

  router.get('/jobs/:jobId', async (req: AuthenticatedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const jobId = req.params.jobId;
      if (!isValidFirestoreDocId(jobId)) {
        throw new DistributionInputError(
          'Invalid jobId: must be 1–128 alphanumeric, underscore, or hyphen characters.',
          'invalid_input',
          400
        );
      }
      const job = await store.getJob(authUser.uid, jobId);
      if (!job) {
        const storageLost = await detectUserStorageLoss(authUser, store, client);
        if (storageLost) {
          res.status(410).json({
            storageLossDetected: true,
            error:
              'Distribution job state is unavailable because ephemeral local job storage was reset after container recreation. Existing Firestore revisions remain intact; please run a new preview.',
            code: 'job_state_unavailable',
            retryable: false,
          });
          return;
        }
        res.status(404).json({
          error: 'Distribution job not found.',
          code: 'not_found',
          retryable: false,
        });
        return;
      }
      res.json({ job: toPublicJobSummary(job) });
    } catch (err) {
      sendDistributionRouteError(res, err, 'Failed to fetch distribution job.');
    }
  });

  // 5. Revision History
  router.get('/revisions', async (req: AuthenticatedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 30) || 30));

      let firestoreRevisions: Awaited<ReturnType<DistributionFirestoreClient['listRevisions']>> = [];
      try {
        firestoreRevisions = await client.listRevisions(authUser, limit);
      } catch (err) {
        if (err instanceof FirestorePersistenceError && !err.retryable) {
          throw err;
        }
        // Tolerate offline/transient Firestore unavailability by still returning local store history
      }

      const jobs = await store.listJobs(authUser.uid, limit);
      const jobByRevisionId = new Map(jobs.map((j) => [j.revisionId, j]));
      const rolledBackRevTags = new Set(
        firestoreRevisions
          .filter((r) => !r.approved && typeof r.revisionTag === 'string' && r.revisionTag.startsWith('rollback:'))
          .map((r) => r.revisionTag!.slice('rollback:'.length))
      );

      const merged = firestoreRevisions.map((rev) => {
        const linkedJob = jobByRevisionId.get(rev.id);
        const isRolledBack = linkedJob?.status === 'rolled_back' || rolledBackRevTags.has(rev.id);
        return {
          ...rev,
          jobId: linkedJob?.jobId,
          status: isRolledBack ? 'rolled_back' : linkedJob?.status ?? (rev.approved ? 'approved' : 'preview_ready'),
          horizonStatus: linkedJob?.horizonStatus,
          safetyLimitReached: linkedJob?.safetyLimitReached,
          jobStateAvailable: Boolean(linkedJob),
          applyProgress: linkedJob?.applyProgress
            ? {
                stagedTaskCount: linkedJob.applyProgress.stagedTaskIds.length,
                retiredTaskCount: linkedJob.applyProgress.retiredTaskIds.length,
                rolledBack: linkedJob.applyProgress.rolledBack,
              }
            : undefined,
        };
      });

      const seenIds = new Set(merged.map((m) => m.id));
      for (const job of jobs) {
        if (seenIds.has(job.revisionId)) continue;
        merged.push({
          id: job.revisionId,
          ownerId: job.ownerId,
          triggerReason: `Distribution Engine (${job.distributionMode})`,
          affectedTaskCount: job.result?.tasks.length ?? 0,
          approved: job.status === 'approved',
          summaryNote: job.error || `Status: ${job.status}`,
          distributionMode: job.distributionMode,
          generationMethod: job.result?.generationMethod,
          modelId: job.result?.modelId,
          revisionTag: job.revisionId,
          createdAt: job.createdAtIso,
          jobId: job.jobId,
          status: job.status,
          horizonStatus: job.horizonStatus,
          safetyLimitReached: job.safetyLimitReached,
          jobStateAvailable: true,
          applyProgress: job.applyProgress
            ? {
                stagedTaskCount: job.applyProgress.stagedTaskIds.length,
                retiredTaskCount: job.applyProgress.retiredTaskIds.length,
                rolledBack: job.applyProgress.rolledBack,
              }
            : undefined,
        });
      }

      res.json({ revisions: merged.slice(0, limit) });
    } catch (err) {
      sendDistributionRouteError(res, err, 'Failed to list schedule revisions.');
    }
  });

  router.get('/revisions/:revisionId', async (req: AuthenticatedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const revisionId = req.params.revisionId;
      if (!isValidFirestoreDocId(revisionId)) {
        throw new DistributionInputError(
          'Invalid revisionId: must be 1–128 alphanumeric, underscore, or hyphen characters.',
          'invalid_input',
          400
        );
      }

      const [firestoreRevision, rollbackAuditRev, job] = await Promise.all([
        client.getRevision(authUser, revisionId),
        client.getRevision(authUser, makeRollbackRevisionId(revisionId)),
        store.getJobByRevisionId(authUser.uid, revisionId),
      ]);

      if (!firestoreRevision && !job) {
        res.status(404).json({
          error: 'Schedule revision not found.',
          code: 'not_found',
          retryable: false,
        });
        return;
      }

      res.json({
        revision: firestoreRevision ?? {
          id: job!.revisionId,
          ownerId: job!.ownerId,
          triggerReason: `Distribution Engine (${job!.distributionMode})`,
          affectedTaskCount: job!.result?.tasks.length ?? 0,
          approved: job!.status === 'approved',
          summaryNote: job!.error || `Status: ${job!.status}`,
          distributionMode: job!.distributionMode,
          generationMethod: job!.result?.generationMethod,
          modelId: job!.result?.modelId,
          revisionTag: job!.revisionId,
          createdAt: job!.createdAtIso,
        },
        job: job ? toPublicJobSummary(job) : null,
        jobStateAvailable: Boolean(job),
        storageLossDetected: Boolean(firestoreRevision && !job),
        rolledBackInFirestore: Boolean(rollbackAuditRev),
      });
    } catch (err) {
      sendDistributionRouteError(res, err, 'Failed to fetch schedule revision.');
    }
  });

  return { router, store, client, lockManager };
}
