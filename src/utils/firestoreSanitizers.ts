import type {
  AIDistributedTaskDraft,
  DailyTask,
  DistributionMode,
  EnergyLevel,
  EnergyRequirement,
  GenerationMethod,
  ScheduleRevisionProposal,
  TargetCategory,
  TargetPriority,
  TimeBlock,
} from '../types.ts';
import { FIELD_LIMITS } from '../types.ts';
import type {
  PreferenceSource,
  SchedulingPreferences,
  TaskScheduleExplanation,
  TimeWindowKeyExtended,
} from '../../shared/schedulingPreferences.ts';
import { getTaskScheduledTime } from './alarmUtils.ts';

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const VALID_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_MONTH_RE = /^\d{4}-\d{2}$/;
const VALID_HHMM_RE = /^\d{2}:[0-5]\d$/;

const VALID_CATEGORIES = new Set<TargetCategory>([
  'reading',
  'skills',
  'business',
  'civic',
  'personal',
  'health',
]);
const VALID_TIME_BLOCKS = new Set<TimeBlock>(['morning', 'afternoon', 'evening', 'anytime']);
const VALID_PRIORITIES = new Set<TargetPriority>(['critical', 'high', 'medium', 'low']);
const VALID_ENERGY = new Set<EnergyRequirement>([
  'deep_focus',
  'moderate_focus',
  'light',
  'low_energy',
]);
const VALID_PREF_TIME = new Set<NonNullable<DailyTask['preferredTimeOfDay']>>([
  'morning',
  'afternoon',
  'evening',
  'any',
]);
const VALID_FLEX = new Set<NonNullable<DailyTask['flexibility']>>(['fixed', 'flexible']);

const VALID_WORK_FREQUENCIES = new Set([
  'daily',
  'selected_days',
  'specific_dates',
  'flexible',
  'deadline_based',
]);
const VALID_COMPLETION_URGENCIES = new Set([
  'must_finish_today',
  'must_finish_this_week',
  'must_finish_before_deadline',
  'gradual',
  'no_strict_deadline',
]);
const VALID_TIME_WINDOWS = new Set<TimeWindowKeyExtended>([
  'early_morning',
  'morning',
  'afternoon',
  'evening',
  'night',
  'custom_range',
  'anytime',
]);
const VALID_TIME_FLEXIBILITIES = new Set(['fixed_time', 'preferred_time', 'flexible']);
const VALID_PREFERENCE_SOURCES = new Set<PreferenceSource>([
  'category_default',
  'subcategory_default',
  'target_explicit',
  'target_inherited',
  'task_explicit',
  'ai_recommended',
]);
const VALID_PREFERENCE_MATCHES = new Set<TaskScheduleExplanation['preferenceMatch']>([
  'exact_preferred',
  'fallback_window',
  'fixed_locked',
  'flexible_fit',
  'conflict_unscheduled',
]);

export function isValidFirestoreId(id: unknown, maxLen = 128): id is string {
  return typeof id === 'string' && id.length >= 1 && id.length <= maxLen && VALID_ID_RE.test(id);
}

/**
 * Strips fields disallowed by firestore.rules `isValidSchedulingPreferences(sp)`
 * (specifically omitting `stepProgressionMode`, which is an engine-only directive
 * not listed in the Firestore allowlist) and enforces strict type/enum/length bounds.
 */
export function sanitizeSchedulingPreferencesForFirestore(
  raw: unknown
): Omit<SchedulingPreferences, 'stepProgressionMode'> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof src.workFrequency === 'string' && VALID_WORK_FREQUENCIES.has(src.workFrequency)) {
    out.workFrequency = src.workFrequency;
  }

  if (Array.isArray(src.selectedDays)) {
    const days = Array.from(
      new Set(
        src.selectedDays
          .map((d) => Number(d))
          .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      )
    ).slice(0, 7);
    if (days.length > 0) out.selectedDays = days;
  }

  if (Array.isArray(src.specificDates)) {
    const dates = Array.from(
      new Set(
        src.specificDates
          .filter((d): d is string => typeof d === 'string' && VALID_DATE_RE.test(d.trim()))
          .map((d) => d.trim())
      )
    )
      .sort()
      .slice(0, 31);
    if (dates.length > 0) out.specificDates = dates;
  }

  if (
    typeof src.completionUrgency === 'string' &&
    VALID_COMPLETION_URGENCIES.has(src.completionUrgency)
  ) {
    out.completionUrgency = src.completionUrgency;
  }

  if (typeof src.deadlineDate === 'string' && VALID_DATE_RE.test(src.deadlineDate.trim())) {
    out.deadlineDate = src.deadlineDate.trim();
  }

  if (typeof src.mustHappenDaily === 'boolean') {
    out.mustHappenDaily = src.mustHappenDaily;
  }

  if (typeof src.cannotSkipConsecutiveDays === 'boolean') {
    out.cannotSkipConsecutiveDays = src.cannotSkipConsecutiveDays;
  }

  if (Array.isArray(src.preferredTimeWindows)) {
    const wins = Array.from(
      new Set(
        src.preferredTimeWindows.filter(
          (w): w is TimeWindowKeyExtended =>
            typeof w === 'string' && VALID_TIME_WINDOWS.has(w as TimeWindowKeyExtended)
        )
      )
    ).slice(0, 7);
    if (wins.length > 0) out.preferredTimeWindows = wins;
  }

  if (src.customTimeRange && typeof src.customTimeRange === 'object') {
    const tr = src.customTimeRange as Record<string, unknown>;
    if (
      typeof tr.startHHMM === 'string' &&
      VALID_HHMM_RE.test(tr.startHHMM.trim()) &&
      typeof tr.endHHMM === 'string' &&
      VALID_HHMM_RE.test(tr.endHHMM.trim())
    ) {
      out.customTimeRange = {
        startHHMM: tr.startHHMM.trim(),
        endHHMM: tr.endHHMM.trim(),
      };
    }
  }

  if (
    typeof src.timeFlexibility === 'string' &&
    VALID_TIME_FLEXIBILITIES.has(src.timeFlexibility)
  ) {
    out.timeFlexibility = src.timeFlexibility;
  }

  if (Array.isArray(src.excludedDays)) {
    const excluded = Array.from(
      new Set(
        src.excludedDays
          .map((d) => Number(d))
          .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      )
    ).slice(0, 7);
    if (excluded.length > 0) out.excludedDays = excluded;
  }

  if (
    typeof src.mustHappenBeforeTargetId === 'string' &&
    isValidFirestoreId(src.mustHappenBeforeTargetId.trim())
  ) {
    out.mustHappenBeforeTargetId = src.mustHappenBeforeTargetId.trim();
  }

  if (
    typeof src.mustHappenAfterTargetId === 'string' &&
    isValidFirestoreId(src.mustHappenAfterTargetId.trim())
  ) {
    out.mustHappenAfterTargetId = src.mustHappenAfterTargetId.trim();
  }

  if (typeof src.minSessionMinutes === 'number' && Number.isFinite(src.minSessionMinutes)) {
    out.minSessionMinutes = Math.min(360, Math.max(5, Math.round(src.minSessionMinutes)));
  }

  if (typeof src.maxSessionMinutes === 'number' && Number.isFinite(src.maxSessionMinutes)) {
    out.maxSessionMinutes = Math.min(720, Math.max(5, Math.round(src.maxSessionMinutes)));
  }

  if (typeof src.requiredBreakMinutes === 'number' && Number.isFinite(src.requiredBreakMinutes)) {
    out.requiredBreakMinutes = Math.min(120, Math.max(0, Math.round(src.requiredBreakMinutes)));
  }

  if (typeof src.maxSessionsPerDay === 'number' && Number.isFinite(src.maxSessionsPerDay)) {
    out.maxSessionsPerDay = Math.min(12, Math.max(1, Math.round(src.maxSessionsPerDay)));
  }

  if (typeof src.customInstructions === 'string' && src.customInstructions.trim()) {
    out.customInstructions = src.customInstructions.trim().slice(0, 400);
  }

  if (
    typeof src.preferenceSource === 'string' &&
    VALID_PREFERENCE_SOURCES.has(src.preferenceSource as PreferenceSource)
  ) {
    out.preferenceSource = src.preferenceSource;
  }

  return Object.keys(out).length > 0
    ? (out as Omit<SchedulingPreferences, 'stepProgressionMode'>)
    : undefined;
}

/**
 * Enforces firestore.rules `isValidScheduleExplanation(se)` constraints.
 */
export function sanitizeScheduleExplanationForFirestore(
  raw: unknown
): TaskScheduleExplanation | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const preferenceMatch: TaskScheduleExplanation['preferenceMatch'] =
    typeof src.preferenceMatch === 'string' &&
    VALID_PREFERENCE_MATCHES.has(src.preferenceMatch as TaskScheduleExplanation['preferenceMatch'])
      ? (src.preferenceMatch as TaskScheduleExplanation['preferenceMatch'])
      : 'flexible_fit';

  const summary =
    typeof src.summary === 'string' ? src.summary.trim().slice(0, 400) : '';
  const appliedConstraints = Array.isArray(src.appliedConstraints)
    ? src.appliedConstraints
        .filter((c): c is string => typeof c === 'string')
        .map((c) => c.trim().slice(0, 160))
        .filter((c) => c.length > 0)
        .slice(0, 12)
    : [];

  const out: TaskScheduleExplanation = {
    preferenceMatch,
    summary,
    appliedConstraints,
  };

  if (
    typeof src.preferenceSource === 'string' &&
    VALID_PREFERENCE_SOURCES.has(src.preferenceSource as PreferenceSource)
  ) {
    out.preferenceSource = src.preferenceSource as PreferenceSource;
  }

  return out;
}

/**
 * Ensures `targetId` passes firestore.rules create constraint:
 *   incoming().targetId == 'general' || exists(/users/{uid}/targets/{targetId})
 */
export function sanitizeTaskTargetIdForFirestore(
  rawTargetId: unknown,
  existingTargetIds?: ReadonlySet<string>
): string {
  const candidate = typeof rawTargetId === 'string' ? rawTargetId.trim() : '';
  if (!candidate || candidate === 'general') return 'general';
  if (!isValidFirestoreId(candidate, 128)) return 'general';
  if (existingTargetIds && !existingTargetIds.has(candidate)) {
    return 'general';
  }
  return candidate;
}

export function buildDistributedTaskPayloadForFirestore(params: {
  ownerId: string;
  draft: AIDistributedTaskDraft;
  fallbackMonthKey: string;
  fallbackDayDate: string;
  existingTargetIds?: ReadonlySet<string>;
  resolvedEnvId?: string;
  resolvedSubcatId?: string;
  resolvedSubcatName?: string;
  resolvedDependsOnTaskIds?: string[];
  scheduleRevision?: number;
  alarmEnabled?: boolean;
  overrides?: {
    schedulingPreferences?: SchedulingPreferences;
    energyRequirement?: EnergyRequirement;
    preferredTimeOfDay?: DailyTask['preferredTimeOfDay'];
    flexibility?: DailyTask['flexibility'];
  };
}): Record<string, unknown> {
  const { draft } = params;
  const safeDayDate =
    typeof draft.dayDate === 'string' && VALID_DATE_RE.test(draft.dayDate.trim())
      ? draft.dayDate.trim()
      : VALID_DATE_RE.test(params.fallbackDayDate)
      ? params.fallbackDayDate
      : '2026-01-01';
  const derivedMonth = safeDayDate.slice(0, 7);
  const safeMonthKey = VALID_MONTH_RE.test(derivedMonth)
    ? derivedMonth
    : VALID_MONTH_RE.test(params.fallbackMonthKey)
    ? params.fallbackMonthKey
    : '2026-01';

  const safeTimeBlock: TimeBlock = VALID_TIME_BLOCKS.has(draft.timeBlock)
    ? draft.timeBlock
    : 'anytime';
  const rawResolvedTime = getTaskScheduledTime({
    timeBlock: safeTimeBlock,
    scheduledTime: draft.scheduledTime,
  });
  const safeScheduledTime = VALID_HHMM_RE.test(rawResolvedTime) ? rawResolvedTime : '09:00';

  const safeCategory: TargetCategory = VALID_CATEGORIES.has(draft.category)
    ? draft.category
    : 'personal';
  const safeTitle =
    (typeof draft.title === 'string' ? draft.title.trim() : '').slice(
      0,
      FIELD_LIMITS.TASK_TITLE_MAX
    ) || 'Focus Session';
  const safeUnitLabel =
    (typeof draft.unitLabel === 'string' ? draft.unitLabel.trim() : '').slice(
      0,
      FIELD_LIMITS.UNIT_LABEL_MAX
    ) || 'step';

  const safeEnvId = isValidFirestoreId(params.resolvedEnvId, 64)
    ? params.resolvedEnvId
    : isValidFirestoreId(draft.environmentCategoryId, 64)
    ? draft.environmentCategoryId
    : undefined;
  const safeSubId = isValidFirestoreId(params.resolvedSubcatId, 64)
    ? params.resolvedSubcatId
    : isValidFirestoreId(draft.subcategoryId, 64)
    ? draft.subcategoryId
    : undefined;
  const safeSubName = (params.resolvedSubcatName ?? draft.subcategory)?.trim().slice(0, 80);

  const safePrefs = sanitizeSchedulingPreferencesForFirestore(
    params.overrides?.schedulingPreferences ?? draft.schedulingPreferences
  );
  const safeExplanation = sanitizeScheduleExplanationForFirestore(draft.scheduleExplanation);

  const safeEnergy = params.overrides?.energyRequirement ?? draft.energyRequirement;
  const safePrefTime = params.overrides?.preferredTimeOfDay ?? draft.preferredTimeOfDay;
  const safeFlex = params.overrides?.flexibility ?? draft.flexibility;

  const safeDeps = Array.isArray(params.resolvedDependsOnTaskIds)
    ? Array.from(
        new Set(
          params.resolvedDependsOnTaskIds
            .map((d) => (typeof d === 'string' ? d.trim() : ''))
            .filter((d) => isValidFirestoreId(d, 128))
        )
      ).slice(0, 10)
    : undefined;

  const rawRevision = params.scheduleRevision ?? 1;
  const safeRevision = Math.min(100000, Math.max(1, Math.round(Number(rawRevision) || 1)));

  const safePartIndex =
    typeof draft.partIndex === 'number' && Number.isFinite(draft.partIndex) && draft.partIndex >= 1
      ? Math.min(50, Math.round(draft.partIndex))
      : undefined;
  const safePartTotal =
    typeof draft.partTotal === 'number' && Number.isFinite(draft.partTotal) && draft.partTotal >= 1
      ? Math.min(50, Math.round(draft.partTotal))
      : undefined;

  return {
    ownerId: params.ownerId,
    targetId: sanitizeTaskTargetIdForFirestore(draft.targetId, params.existingTargetIds),
    monthKey: safeMonthKey,
    dayDate: safeDayDate,
    title: safeTitle,
    category: safeCategory,
    ...(safeEnvId ? { environmentCategoryId: safeEnvId } : {}),
    ...(safeSubId ? { subcategoryId: safeSubId } : {}),
    ...(safeSubName ? { subcategory: safeSubName } : {}),
    plannedUnits: Math.min(
      10000,
      Math.max(0, Math.round(Number.isFinite(draft.plannedUnits) ? draft.plannedUnits : 1))
    ),
    completedUnits: 0,
    unitLabel: safeUnitLabel,
    estimatedMinutes: Math.min(
      720,
      Math.max(5, Math.round(Number.isFinite(draft.estimatedMinutes) ? draft.estimatedMinutes : 30))
    ),
    timeBlock: safeTimeBlock,
    scheduledTime: safeScheduledTime,
    alarmEnabled: params.alarmEnabled !== false,
    isDone: false,
    status: 'pending',
    scheduleRevision: safeRevision,
    ...(draft.priority && VALID_PRIORITIES.has(draft.priority) ? { priority: draft.priority } : {}),
    ...(draft.dueDate && VALID_DATE_RE.test(draft.dueDate.trim())
      ? { dueDate: draft.dueDate.trim() }
      : {}),
    ...(safeEnergy && VALID_ENERGY.has(safeEnergy) ? { energyRequirement: safeEnergy } : {}),
    ...(safePrefTime && VALID_PREF_TIME.has(safePrefTime)
      ? { preferredTimeOfDay: safePrefTime }
      : {}),
    ...(safeFlex && VALID_FLEX.has(safeFlex) ? { flexibility: safeFlex } : {}),
    ...(safePrefs ? { schedulingPreferences: safePrefs } : {}),
    ...(safeExplanation ? { scheduleExplanation: safeExplanation } : {}),
    ...(safeDeps && safeDeps.length > 0 ? { dependsOnTaskIds: safeDeps } : {}),
    ...(isValidFirestoreId(draft.splitGroupId, 128)
      ? { splitGroupId: draft.splitGroupId }
      : {}),
    ...(safePartIndex !== undefined ? { partIndex: safePartIndex } : {}),
    ...(safePartTotal !== undefined ? { partTotal: safePartTotal } : {}),
    ...(isValidFirestoreId(draft.parentTaskId, 128)
      ? { parentTaskId: draft.parentTaskId }
      : {}),
    aiRationale: (typeof draft.aiRationale === 'string' ? draft.aiRationale : '').slice(
      0,
      FIELD_LIMITS.AI_RATIONALE_MAX
    ),
  };
}

export function buildSituationLogPayloadForFirestore(params: {
  ownerId: string;
  dayDate: string;
  energyLevel: EnergyLevel;
  availableMinutes: number;
  situationNote: string;
  strategySummary: string;
  weeklyPacingNote: string;
  distributionMode: DistributionMode;
  generationMethod: GenerationMethod;
  modelId?: string;
}): Record<string, unknown> {
  const safeDayDate = VALID_DATE_RE.test(params.dayDate.trim())
    ? params.dayDate.trim()
    : '2026-01-01';
  const safeEnergy: EnergyLevel =
    params.energyLevel === 'low' || params.energyLevel === 'high'
      ? params.energyLevel
      : 'balanced';
  const safeStrategy =
    (params.strategySummary || '').trim().slice(0, FIELD_LIMITS.STRATEGY_SUMMARY_MAX) ||
    'Schedule applied cleanly.';
  const cleanModelId = params.modelId?.trim().slice(0, 80);

  return {
    ownerId: params.ownerId,
    dayDate: safeDayDate,
    energyLevel: safeEnergy,
    availableMinutes: Math.min(
      960,
      Math.max(15, Math.round(Number(params.availableMinutes) || 240))
    ),
    situationNote: (params.situationNote || '').slice(0, FIELD_LIMITS.SITUATION_NOTE_MAX),
    strategySummary: safeStrategy,
    weeklyPacingNote: (params.weeklyPacingNote || '').slice(0, FIELD_LIMITS.WEEKLY_PACING_MAX),
    entryType: 'ai_plan',
    distributionMode: params.distributionMode === 'ai' ? 'ai' : 'manual',
    generationMethod:
      params.generationMethod === 'ai' || params.distributionMode === 'ai'
        ? 'ai'
        : 'deterministic',
    ...(cleanModelId ? { modelId: cleanModelId } : {}),
  };
}

export function buildScheduleRevisionPayloadForFirestore(params: {
  ownerId: string;
  triggerReason: string;
  affectedTaskCount: number;
  approved: boolean;
  summaryNote: string;
  distributionMode?: DistributionMode;
  generationMethod?: GenerationMethod;
  modelId?: string;
  revisionTag?: string;
}): Record<string, unknown> {
  const safeTrigger =
    (params.triggerReason || '').trim().slice(0, 240) || 'Work distribution applied';
  const safeSummary =
    (params.summaryNote || '').trim().slice(0, 600) || 'Applied updated schedule.';
  const cleanModelId = params.modelId?.trim().slice(0, 80);
  const cleanTag = params.revisionTag?.trim().slice(0, 128);

  return {
    ownerId: params.ownerId,
    triggerReason: safeTrigger,
    affectedTaskCount: Math.min(1000, Math.max(0, Math.round(params.affectedTaskCount || 0))),
    approved: Boolean(params.approved),
    summaryNote: safeSummary,
    ...(params.distributionMode
      ? { distributionMode: params.distributionMode === 'ai' ? 'ai' : 'manual' }
      : {}),
    ...(params.generationMethod
      ? {
          generationMethod:
            params.generationMethod === 'ai' ? 'ai' : 'deterministic',
        }
      : {}),
    ...(cleanModelId ? { modelId: cleanModelId } : {}),
    ...(cleanTag ? { revisionTag: cleanTag } : {}),
  };
}

export const FIRESTORE_SAFE_BATCH_LOOKUPS = 16;

export interface LookupBudgetOp {
  ruleLookups?: number;
}

export function chunkArray<T>(items: readonly T[], chunkSize = 400): T[][] {
  const safeSize = Math.max(1, Math.min(450, Math.round(chunkSize)));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    out.push(items.slice(i, i + safeSize));
  }
  return out;
}

/**
 * Chunks Firestore WriteBatch operations so that BOTH:
 * 1) total security-rule `get()` / `exists()` evaluations per batch stay <= `maxLookupsPerBatch`
 *    (default 16, strictly below Firestore's 20-lookup hard cap per multi-doc WriteBatch), and
 * 2) total operations per batch stay <= `maxOpsPerBatch` (default 400, strictly below 500).
 */
export function chunkBatchOpsByLookupBudget<T extends LookupBudgetOp>(
  ops: readonly T[],
  maxLookupsPerBatch = FIRESTORE_SAFE_BATCH_LOOKUPS,
  maxOpsPerBatch = 400
): T[][] {
  const safeMaxLookups = Math.max(2, Math.min(18, Math.round(maxLookupsPerBatch)));
  const safeMaxOps = Math.max(1, Math.min(450, Math.round(maxOpsPerBatch)));
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentLookups = 0;

  for (const op of ops) {
    const cost = Math.max(
      1,
      Math.min(safeMaxLookups, Math.round(Number(op.ruleLookups) || 1))
    );
    if (
      current.length > 0 &&
      (currentLookups + cost > safeMaxLookups || current.length >= safeMaxOps)
    ) {
      chunks.push(current);
      current = [];
      currentLookups = 0;
    }
    current.push(op);
    currentLookups += cost;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export type RevisionProposalSanitizable = Pick<
  ScheduleRevisionProposal,
  'triggerReason' | 'affectedTaskCount' | 'proposedTasks' | 'replacedTaskIds' | 'diffItems' | 'unscheduledTasks'
>;
