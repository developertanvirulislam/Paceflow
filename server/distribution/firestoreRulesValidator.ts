import type {
  DailyTask,
  DistributionMode,
  EnergyRequirement,
  GenerationMethod,
  TargetCategory,
  TargetPriority,
  TaskExecutionStatus,
  TaskFlexibility,
  TaskModule,
  TaskRecurrence,
  TimeBlock,
} from '../../src/types.ts';
import type {
  PreferenceSource,
  SchedulingPreferences,
  TaskScheduleExplanation,
  TimeWindowKeyExtended,
} from '../../shared/schedulingPreferences.ts';
import type { DistributionDraftOutput } from './types.ts';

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
const VALID_STATUSES = new Set<TaskExecutionStatus>([
  'pending',
  'in_progress',
  'partially_complete',
  'unscheduled',
  'done',
  'cancelled',
]);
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
const VALID_FLEX = new Set<TaskFlexibility>(['fixed', 'flexible']);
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
const VALID_RECURRENCE_FREQUENCIES = new Set(['none', 'daily', 'weekdays', 'weekly', 'custom']);
const VALID_MEASUREMENT_UNITS = new Set([
  'minutes',
  'hours',
  'modules',
  'units',
  'chapters',
  'pages',
  'sessions',
  'custom',
]);
const VALID_MODULE_STATUSES = new Set(['pending', 'in_progress', 'done']);

const TASK_REQUIRED_KEYS = [
  'ownerId',
  'targetId',
  'monthKey',
  'dayDate',
  'title',
  'category',
  'plannedUnits',
  'completedUnits',
  'unitLabel',
  'estimatedMinutes',
  'timeBlock',
  'isDone',
  'aiRationale',
] as const;

const TASK_ALLOWED_KEYS = new Set([
  'ownerId',
  'targetId',
  'monthKey',
  'dayDate',
  'title',
  'category',
  'environmentCategoryId',
  'subcategoryId',
  'subcategory',
  'plannedUnits',
  'completedUnits',
  'unitLabel',
  'estimatedMinutes',
  'timeBlock',
  'scheduledTime',
  'alarmEnabled',
  'priorityOrder',
  'isDone',
  'status',
  'actualStartTime',
  'scheduleRevision',
  'dependsOnTaskIds',
  'locked',
  'priority',
  'dueDate',
  'energyRequirement',
  'cognitiveIntensity',
  'preferredTimeOfDay',
  'flexibility',
  'schedulingPreferences',
  'scheduleExplanation',
  'splittable',
  'description',
  'notes',
  'measurementUnit',
  'recurrence',
  'modules',
  'isCustom',
  'splitGroupId',
  'partIndex',
  'partTotal',
  'parentTaskId',
  'aiRationale',
  'createdAt',
  'updatedAt',
]);

const SCHEDULING_PREF_ALLOWED_KEYS = new Set([
  'workFrequency',
  'selectedDays',
  'specificDates',
  'completionUrgency',
  'deadlineDate',
  'mustHappenDaily',
  'cannotSkipConsecutiveDays',
  'preferredTimeWindows',
  'customTimeRange',
  'timeFlexibility',
  'excludedDays',
  'mustHappenBeforeTargetId',
  'mustHappenAfterTargetId',
  'minSessionMinutes',
  'maxSessionMinutes',
  'requiredBreakMinutes',
  'maxSessionsPerDay',
  'customInstructions',
  'preferenceSource',
]);

const SCHEDULE_EXPLANATION_REQUIRED_KEYS = [
  'preferenceMatch',
  'summary',
  'appliedConstraints',
] as const;

const SCHEDULE_EXPLANATION_ALLOWED_KEYS = new Set([
  'preferenceMatch',
  'summary',
  'appliedConstraints',
  'preferenceSource',
]);

const RECURRENCE_ALLOWED_KEYS = new Set(['frequency', 'interval', 'daysOfWeek', 'endDate']);

const REVISION_REQUIRED_KEYS = [
  'ownerId',
  'triggerReason',
  'affectedTaskCount',
  'approved',
  'summaryNote',
] as const;

const REVISION_ALLOWED_KEYS = new Set([
  'ownerId',
  'triggerReason',
  'affectedTaskCount',
  'approved',
  'summaryNote',
  'distributionMode',
  'generationMethod',
  'modelId',
  'revisionTag',
  'createdAt',
]);

export function isValidFirestoreDocId(id: unknown, maxLen = 128): id is string {
  return typeof id === 'string' && id.length >= 1 && id.length <= maxLen && VALID_ID_RE.test(id);
}

export function sanitizeSchedulingPreferences(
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

  if (typeof src.mustHappenDaily === 'boolean') out.mustHappenDaily = src.mustHappenDaily;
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
    isValidFirestoreDocId(src.mustHappenBeforeTargetId.trim())
  ) {
    out.mustHappenBeforeTargetId = src.mustHappenBeforeTargetId.trim();
  }

  if (
    typeof src.mustHappenAfterTargetId === 'string' &&
    isValidFirestoreDocId(src.mustHappenAfterTargetId.trim())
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

export function sanitizeScheduleExplanation(raw: unknown): TaskScheduleExplanation | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const preferenceMatch: TaskScheduleExplanation['preferenceMatch'] =
    typeof src.preferenceMatch === 'string' &&
    VALID_PREFERENCE_MATCHES.has(src.preferenceMatch as TaskScheduleExplanation['preferenceMatch'])
      ? (src.preferenceMatch as TaskScheduleExplanation['preferenceMatch'])
      : 'flexible_fit';
  const summary = typeof src.summary === 'string' ? src.summary.trim().slice(0, 400) : '';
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

export function sanitizeTaskRecurrence(raw: unknown): TaskRecurrence | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  if (typeof src.frequency !== 'string' || !VALID_RECURRENCE_FREQUENCIES.has(src.frequency)) {
    return undefined;
  }
  const out: TaskRecurrence = {
    frequency: src.frequency as TaskRecurrence['frequency'],
  };
  if (typeof src.interval === 'number' && Number.isFinite(src.interval)) {
    out.interval = Math.min(365, Math.max(1, Math.round(src.interval)));
  }
  if (Array.isArray(src.daysOfWeek)) {
    out.daysOfWeek = Array.from(
      new Set(
        src.daysOfWeek.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      )
    ).slice(0, 7);
  }
  if (typeof src.endDate === 'string' && VALID_DATE_RE.test(src.endDate.trim())) {
    out.endDate = src.endDate.trim();
  }
  return out;
}

function defaultScheduledTimeForBlock(block: TimeBlock, rawTime?: string): string {
  if (rawTime && VALID_HHMM_RE.test(rawTime.trim())) return rawTime.trim();
  if (block === 'morning') return '09:00';
  if (block === 'afternoon') return '14:30';
  if (block === 'evening') return '20:00';
  return '11:30';
}

export function buildTaskDocPayloadFromDraft(params: {
  ownerId: string;
  draft: DistributionDraftOutput;
  validTargetIds?: ReadonlySet<string>;
  resolvedDependsOnTaskIds?: string[];
  scheduleRevision: number;
  existingSourceTask?: Partial<DailyTask>;
  /** The steps that this session takes over from the task it replaces. */
  steps?: TaskModule[];
}): Record<string, unknown> {
  const { draft, existingSourceTask } = params;
  const safeDayDate =
    typeof draft.dayDate === 'string' && VALID_DATE_RE.test(draft.dayDate.trim())
      ? draft.dayDate.trim()
      : '2026-01-01';
  const safeMonthKey = VALID_MONTH_RE.test(safeDayDate.slice(0, 7))
    ? safeDayDate.slice(0, 7)
    : '2026-01';

  const safeTargetId =
    typeof draft.targetId === 'string' &&
    isValidFirestoreDocId(draft.targetId.trim()) &&
    (draft.targetId.trim() === 'general' ||
      !params.validTargetIds ||
      params.validTargetIds.has(draft.targetId.trim()))
      ? draft.targetId.trim()
      : 'general';

  const safeTimeBlock: TimeBlock = VALID_TIME_BLOCKS.has(draft.timeBlock)
    ? draft.timeBlock
    : 'anytime';
  const safeScheduledTime = defaultScheduledTimeForBlock(safeTimeBlock, draft.scheduledTime);
  const safeCategory: TargetCategory = VALID_CATEGORIES.has(draft.category)
    ? draft.category
    : 'personal';
  const safeTitle = (draft.title || '').trim().slice(0, 200) || 'Scheduled Session';
  const safeUnitLabel = (draft.unitLabel || '').trim().slice(0, 40) || 'session';

  const safeCompletedUnits = Math.min(
    10000,
    Math.max(
      0,
      Number.isFinite(Number(draft.completedUnits))
        ? Number(draft.completedUnits)
        : Number(existingSourceTask?.completedUnits) || 0
    )
  );
  const safePlannedUnits = Math.min(
    10000,
    Math.max(0, Number.isFinite(Number(draft.plannedUnits)) ? Number(draft.plannedUnits) : 1)
  );
  const status: TaskExecutionStatus =
    safeCompletedUnits > 0 && existingSourceTask?.status === 'partially_complete'
      ? 'partially_complete'
      : 'pending';

  const safeEnvId = isValidFirestoreDocId(draft.environmentCategoryId, 64)
    ? draft.environmentCategoryId
    : isValidFirestoreDocId(existingSourceTask?.environmentCategoryId, 64)
    ? existingSourceTask?.environmentCategoryId
    : undefined;
  const safeSubId = isValidFirestoreDocId(draft.subcategoryId, 64)
    ? draft.subcategoryId
    : isValidFirestoreDocId(existingSourceTask?.subcategoryId, 64)
    ? existingSourceTask?.subcategoryId
    : undefined;
  const safeSubName = (draft.subcategory ?? existingSourceTask?.subcategory)?.trim().slice(0, 80);

  const safePrefs = sanitizeSchedulingPreferences(
    draft.schedulingPreferences ?? existingSourceTask?.schedulingPreferences
  );
  const safeExplanation = sanitizeScheduleExplanation(draft.scheduleExplanation);
  const safeRecurrence = sanitizeTaskRecurrence(draft.recurrence ?? existingSourceTask?.recurrence);

  const safeDeps = Array.isArray(params.resolvedDependsOnTaskIds)
    ? Array.from(
        new Set(
          params.resolvedDependsOnTaskIds
            .map((d) => (typeof d === 'string' ? d.trim() : ''))
            .filter((d) => isValidFirestoreDocId(d, 128))
        )
      ).slice(0, 10)
    : undefined;

  const safePartIndex =
    typeof draft.partIndex === 'number' && Number.isFinite(draft.partIndex) && draft.partIndex >= 1
      ? Math.min(50, Math.round(draft.partIndex))
      : undefined;
  const safePartTotal =
    typeof draft.partTotal === 'number' && Number.isFinite(draft.partTotal) && draft.partTotal >= 1
      ? Math.min(50, Math.round(draft.partTotal))
      : undefined;

  const safeEnergy = draft.energyRequirement ?? existingSourceTask?.energyRequirement;
  const safePrefTime = draft.preferredTimeOfDay ?? existingSourceTask?.preferredTimeOfDay;
  const safeFlex = draft.flexibility ?? existingSourceTask?.flexibility;

  return {
    ownerId: params.ownerId,
    targetId: safeTargetId,
    monthKey: safeMonthKey,
    dayDate: safeDayDate,
    title: safeTitle,
    category: safeCategory,
    ...(safeEnvId ? { environmentCategoryId: safeEnvId } : {}),
    ...(safeSubId ? { subcategoryId: safeSubId } : {}),
    ...(safeSubName ? { subcategory: safeSubName } : {}),
    plannedUnits: safePlannedUnits,
    completedUnits: safeCompletedUnits,
    unitLabel: safeUnitLabel,
    estimatedMinutes: Math.min(
      720,
      Math.max(5, Math.round(Number(draft.estimatedMinutes) || 30))
    ),
    timeBlock: safeTimeBlock,
    scheduledTime: safeScheduledTime,
    alarmEnabled: existingSourceTask?.alarmEnabled !== false,
    isDone: false,
    status,
    scheduleRevision: Math.min(100000, Math.max(1, Math.round(params.scheduleRevision || 1))),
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
    ...(safeRecurrence ? { recurrence: safeRecurrence } : {}),
    ...(safeDeps && safeDeps.length > 0 ? { dependsOnTaskIds: safeDeps } : {}),
    ...(isValidFirestoreDocId(draft.splitGroupId, 128)
      ? { splitGroupId: draft.splitGroupId }
      : {}),
    ...(safePartIndex !== undefined ? { partIndex: safePartIndex } : {}),
    ...(safePartTotal !== undefined ? { partTotal: safePartTotal } : {}),
    ...(isValidFirestoreDocId(draft.parentTaskId, 128)
      ? { parentTaskId: draft.parentTaskId }
      : {}),
    ...detailsWrittenByUser(existingSourceTask),
    ...(params.steps?.length ? { modules: params.steps } : {}),
    aiRationale: (typeof draft.aiRationale === 'string' ? draft.aiRationale : '')
      .trim()
      .slice(0, 400),
  };
}

/** What the user wrote on a task. The planner does not know it, so it must outlive a new plan. */
function detailsWrittenByUser(task?: Partial<DailyTask>): Partial<DailyTask> {
  if (!task) return {};
  const description = typeof task.description === 'string' ? task.description.slice(0, 600) : '';
  const notes = typeof task.notes === 'string' ? task.notes.slice(0, 600) : '';
  return {
    ...(description ? { description } : {}),
    ...(notes ? { notes } : {}),
    ...(task.measurementUnit && VALID_MEASUREMENT_UNITS.has(task.measurementUnit)
      ? { measurementUnit: task.measurementUnit }
      : {}),
    ...(typeof task.cognitiveIntensity === 'number' &&
    task.cognitiveIntensity >= 1 &&
    task.cognitiveIntensity <= 5
      ? { cognitiveIntensity: task.cognitiveIntensity }
      : {}),
    ...(typeof task.splittable === 'boolean' ? { splittable: task.splittable } : {}),
    ...(typeof task.isCustom === 'boolean' ? { isCustom: task.isCustom } : {}),
  };
}

/**
 * Sanitizes a captured task snapshot before rollback restoration so legacy nullable fields,
 * extra UI-only keys, or deleted target references never fail Firestore rules checks.
 */
export function sanitizeTaskSnapshotForRestore(params: {
  raw: Record<string, unknown>;
  ownerId: string;
  validTargetIds: ReadonlySet<string>;
}): Record<string, unknown> {
  const { raw, ownerId, validTargetIds } = params;
  const out: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(raw)) {
    if (key === 'id' || key === 'createdAt' || key === 'updatedAt') continue;
    if (!TASK_ALLOWED_KEYS.has(key)) continue;
    if (val === undefined || val === null) continue;
    out[key] = val;
  }

  out.ownerId = ownerId;
  const rawTarget = typeof out.targetId === 'string' ? out.targetId.trim() : '';
  out.targetId =
    isValidFirestoreDocId(rawTarget) && (rawTarget === 'general' || validTargetIds.has(rawTarget))
      ? rawTarget
      : 'general';

  const dayDate =
    typeof out.dayDate === 'string' && VALID_DATE_RE.test(out.dayDate.trim())
      ? out.dayDate.trim()
      : '2026-01-01';
  out.dayDate = dayDate;
  out.monthKey =
    typeof out.monthKey === 'string' && VALID_MONTH_RE.test(out.monthKey.trim())
      ? out.monthKey.trim()
      : dayDate.slice(0, 7);

  out.title =
    typeof out.title === 'string' && out.title.trim()
      ? out.title.trim().slice(0, 200)
      : 'Restored Task';
  out.category =
    typeof out.category === 'string' && VALID_CATEGORIES.has(out.category as TargetCategory)
      ? out.category
      : 'personal';
  out.plannedUnits = Math.min(10000, Math.max(0, Number(out.plannedUnits) || 1));
  out.completedUnits = Math.min(10000, Math.max(0, Number(out.completedUnits) || 0));
  out.unitLabel =
    typeof out.unitLabel === 'string' && out.unitLabel.trim()
      ? out.unitLabel.trim().slice(0, 40)
      : 'session';
  out.estimatedMinutes = Math.min(720, Math.max(5, Math.round(Number(out.estimatedMinutes) || 30)));
  out.timeBlock =
    typeof out.timeBlock === 'string' && VALID_TIME_BLOCKS.has(out.timeBlock as TimeBlock)
      ? out.timeBlock
      : 'anytime';
  out.isDone = Boolean(out.isDone);
  out.aiRationale =
    typeof out.aiRationale === 'string' ? out.aiRationale.trim().slice(0, 400) : '';

  // Remove empty strings on strict format-checked optional fields
  if (typeof out.scheduledTime === 'string' && !VALID_HHMM_RE.test(out.scheduledTime.trim())) {
    delete out.scheduledTime;
  } else if (typeof out.scheduledTime === 'string') {
    out.scheduledTime = out.scheduledTime.trim();
  }
  if (typeof out.dueDate === 'string' && !VALID_DATE_RE.test(out.dueDate.trim())) {
    delete out.dueDate;
  } else if (typeof out.dueDate === 'string') {
    out.dueDate = out.dueDate.trim();
  }
  if (typeof out.environmentCategoryId === 'string' && !isValidFirestoreDocId(out.environmentCategoryId, 64)) {
    delete out.environmentCategoryId;
  }
  if (typeof out.subcategoryId === 'string' && !isValidFirestoreDocId(out.subcategoryId, 64)) {
    delete out.subcategoryId;
  }
  if (typeof out.subcategory === 'string') {
    out.subcategory = out.subcategory.slice(0, 80);
  }
  if (typeof out.description === 'string') {
    out.description = out.description.slice(0, 600);
  }
  if (typeof out.notes === 'string') {
    out.notes = out.notes.slice(0, 600);
  }
  if (typeof out.actualStartTime === 'string') {
    out.actualStartTime = out.actualStartTime.slice(0, 64);
  }
  if (typeof out.measurementUnit === 'string' && !VALID_MEASUREMENT_UNITS.has(out.measurementUnit)) {
    delete out.measurementUnit;
  }
  if (typeof out.splitGroupId === 'string' && !isValidFirestoreDocId(out.splitGroupId, 128)) {
    delete out.splitGroupId;
  }
  if (typeof out.parentTaskId === 'string' && !isValidFirestoreDocId(out.parentTaskId, 128)) {
    delete out.parentTaskId;
  }
  if ('schedulingPreferences' in out) {
    const cleanPrefs = sanitizeSchedulingPreferences(out.schedulingPreferences);
    if (cleanPrefs) out.schedulingPreferences = cleanPrefs;
    else delete out.schedulingPreferences;
  }
  if ('scheduleExplanation' in out) {
    const cleanExpl = sanitizeScheduleExplanation(out.scheduleExplanation);
    if (cleanExpl) out.scheduleExplanation = cleanExpl;
    else delete out.scheduleExplanation;
  }
  if ('recurrence' in out) {
    const cleanRec = sanitizeTaskRecurrence(out.recurrence);
    if (cleanRec) out.recurrence = cleanRec;
    else delete out.recurrence;
  }
  if (Array.isArray(out.dependsOnTaskIds)) {
    out.dependsOnTaskIds = out.dependsOnTaskIds
      .filter((d): d is string => typeof d === 'string' && d.trim().length >= 1 && d.trim().length <= 128)
      .slice(0, 10);
  }

  return out;
}

export function buildScheduleRevisionDocPayload(params: {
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
    (params.triggerReason || '').trim().slice(0, 240) || 'Distribution Engine schedule applied';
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
      ? { generationMethod: params.generationMethod === 'ai' ? 'ai' : 'deterministic' }
      : {}),
    ...(cleanModelId ? { modelId: cleanModelId } : {}),
    ...(cleanTag ? { revisionTag: cleanTag } : {}),
  };
}

export interface RulesValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateTaskDocForFirestoreRules(params: {
  taskId: string;
  data: Record<string, unknown>;
  expectedOwnerId: string;
  validTargetIds?: ReadonlySet<string>;
}): RulesValidationResult {
  const { taskId, data, expectedOwnerId, validTargetIds } = params;
  const errors: string[] = [];

  if (!isValidFirestoreDocId(taskId, 128)) {
    errors.push(`Invalid taskId "${taskId}".`);
  }

  for (const key of TASK_REQUIRED_KEYS) {
    if (!(key in data) || data[key] === undefined) {
      errors.push(`Missing required task field "${key}".`);
    }
  }

  for (const key of Object.keys(data)) {
    if (!TASK_ALLOWED_KEYS.has(key)) {
      errors.push(`Disallowed task field "${key}" rejected by firestore.rules.`);
    }
  }

  if (data.ownerId !== expectedOwnerId || !isValidFirestoreDocId(data.ownerId)) {
    errors.push(`Invalid ownerId "${String(data.ownerId)}" (expected "${expectedOwnerId}").`);
  }

  if (typeof data.targetId !== 'string' || !isValidFirestoreDocId(data.targetId)) {
    errors.push(`Invalid targetId "${String(data.targetId)}".`);
  } else if (
    data.targetId !== 'general' &&
    validTargetIds &&
    !validTargetIds.has(data.targetId)
  ) {
    errors.push(`Referenced targetId "${data.targetId}" does not exist in users/${expectedOwnerId}/targets.`);
  }

  if (typeof data.monthKey !== 'string' || !VALID_MONTH_RE.test(data.monthKey)) {
    errors.push(`Invalid monthKey "${String(data.monthKey)}".`);
  }
  if (typeof data.dayDate !== 'string' || !VALID_DATE_RE.test(data.dayDate)) {
    errors.push(`Invalid dayDate "${String(data.dayDate)}".`);
  }
  if (typeof data.title !== 'string' || data.title.length < 1 || data.title.length > 200) {
    errors.push(`Invalid title length.`);
  }
  if (typeof data.category !== 'string' || !VALID_CATEGORIES.has(data.category as TargetCategory)) {
    errors.push(`Invalid category "${String(data.category)}".`);
  }
  if (
    data.environmentCategoryId !== undefined &&
    !isValidFirestoreDocId(data.environmentCategoryId, 64)
  ) {
    errors.push(`Invalid environmentCategoryId "${String(data.environmentCategoryId)}".`);
  }
  if (data.subcategoryId !== undefined && !isValidFirestoreDocId(data.subcategoryId, 64)) {
    errors.push(`Invalid subcategoryId "${String(data.subcategoryId)}".`);
  }
  if (
    data.subcategory !== undefined &&
    (typeof data.subcategory !== 'string' || data.subcategory.length > 80)
  ) {
    errors.push(`Invalid subcategory.`);
  }
  if (
    typeof data.plannedUnits !== 'number' ||
    !Number.isFinite(data.plannedUnits) ||
    data.plannedUnits < 0 ||
    data.plannedUnits > 10000
  ) {
    errors.push(`Invalid plannedUnits "${String(data.plannedUnits)}".`);
  }
  if (
    typeof data.completedUnits !== 'number' ||
    !Number.isFinite(data.completedUnits) ||
    data.completedUnits < 0 ||
    data.completedUnits > 10000
  ) {
    errors.push(`Invalid completedUnits "${String(data.completedUnits)}".`);
  }
  if (typeof data.unitLabel !== 'string' || data.unitLabel.length < 1 || data.unitLabel.length > 40) {
    errors.push(`Invalid unitLabel "${String(data.unitLabel)}".`);
  }
  if (
    typeof data.estimatedMinutes !== 'number' ||
    !Number.isFinite(data.estimatedMinutes) ||
    data.estimatedMinutes < 5 ||
    data.estimatedMinutes > 720
  ) {
    errors.push(`Invalid estimatedMinutes "${String(data.estimatedMinutes)}".`);
  }
  if (
    typeof data.timeBlock !== 'string' ||
    !VALID_TIME_BLOCKS.has(data.timeBlock as TimeBlock)
  ) {
    errors.push(`Invalid timeBlock "${String(data.timeBlock)}".`);
  }
  if (
    data.scheduledTime !== undefined &&
    (typeof data.scheduledTime !== 'string' || !VALID_HHMM_RE.test(data.scheduledTime))
  ) {
    errors.push(`Invalid scheduledTime "${String(data.scheduledTime)}".`);
  }
  if (data.alarmEnabled !== undefined && typeof data.alarmEnabled !== 'boolean') {
    errors.push(`Invalid alarmEnabled.`);
  }
  if (
    data.priorityOrder !== undefined &&
    (typeof data.priorityOrder !== 'number' ||
      !Number.isFinite(data.priorityOrder) ||
      data.priorityOrder < 0 ||
      data.priorityOrder > 10000)
  ) {
    errors.push(`Invalid priorityOrder.`);
  }
  if (typeof data.isDone !== 'boolean') {
    errors.push(`Invalid isDone flag.`);
  }
  if (
    data.status !== undefined &&
    (typeof data.status !== 'string' || !VALID_STATUSES.has(data.status as TaskExecutionStatus))
  ) {
    errors.push(`Invalid status "${String(data.status)}".`);
  }
  if (
    data.actualStartTime !== undefined &&
    (typeof data.actualStartTime !== 'string' || data.actualStartTime.length > 64)
  ) {
    errors.push(`Invalid actualStartTime.`);
  }
  if (
    data.scheduleRevision !== undefined &&
    (typeof data.scheduleRevision !== 'number' ||
      !Number.isFinite(data.scheduleRevision) ||
      data.scheduleRevision < 1 ||
      data.scheduleRevision > 100000)
  ) {
    errors.push(`Invalid scheduleRevision "${String(data.scheduleRevision)}".`);
  }
  if (data.dependsOnTaskIds !== undefined) {
    if (!Array.isArray(data.dependsOnTaskIds) || data.dependsOnTaskIds.length > 10) {
      errors.push(`Invalid dependsOnTaskIds.`);
    } else if (
      data.dependsOnTaskIds.length > 0 &&
      (typeof data.dependsOnTaskIds[0] !== 'string' ||
        data.dependsOnTaskIds[0].length < 1 ||
        data.dependsOnTaskIds[0].length > 128)
    ) {
      errors.push(`Invalid dependsOnTaskIds[0].`);
    }
  }
  if (data.locked !== undefined && typeof data.locked !== 'boolean') {
    errors.push(`Invalid locked flag.`);
  }
  if (
    data.priority !== undefined &&
    (typeof data.priority !== 'string' || !VALID_PRIORITIES.has(data.priority as TargetPriority))
  ) {
    errors.push(`Invalid priority "${String(data.priority)}".`);
  }
  if (
    data.dueDate !== undefined &&
    (typeof data.dueDate !== 'string' || !VALID_DATE_RE.test(data.dueDate))
  ) {
    errors.push(`Invalid dueDate "${String(data.dueDate)}".`);
  }
  if (
    data.energyRequirement !== undefined &&
    (typeof data.energyRequirement !== 'string' ||
      !VALID_ENERGY.has(data.energyRequirement as EnergyRequirement))
  ) {
    errors.push(`Invalid energyRequirement.`);
  }
  if (
    data.cognitiveIntensity !== undefined &&
    (typeof data.cognitiveIntensity !== 'number' ||
      !Number.isFinite(data.cognitiveIntensity) ||
      data.cognitiveIntensity < 1 ||
      data.cognitiveIntensity > 5)
  ) {
    errors.push(`Invalid cognitiveIntensity.`);
  }
  if (
    data.preferredTimeOfDay !== undefined &&
    (typeof data.preferredTimeOfDay !== 'string' ||
      !VALID_PREF_TIME.has(
        data.preferredTimeOfDay as NonNullable<DailyTask['preferredTimeOfDay']>
      ))
  ) {
    errors.push(`Invalid preferredTimeOfDay.`);
  }
  if (
    data.flexibility !== undefined &&
    (typeof data.flexibility !== 'string' || !VALID_FLEX.has(data.flexibility as TaskFlexibility))
  ) {
    errors.push(`Invalid flexibility.`);
  }

  if (data.schedulingPreferences !== undefined) {
    if (
      typeof data.schedulingPreferences !== 'object' ||
      data.schedulingPreferences === null ||
      Array.isArray(data.schedulingPreferences)
    ) {
      errors.push(`Invalid schedulingPreferences.`);
    } else {
      const sp = data.schedulingPreferences as Record<string, unknown>;
      for (const spKey of Object.keys(sp)) {
        if (!SCHEDULING_PREF_ALLOWED_KEYS.has(spKey)) {
          errors.push(`Disallowed schedulingPreferences key "${spKey}".`);
        }
      }
      if (
        sp.workFrequency !== undefined &&
        sp.workFrequency !== null &&
        sp.workFrequency !== '' &&
        (typeof sp.workFrequency !== 'string' || !VALID_WORK_FREQUENCIES.has(sp.workFrequency))
      ) {
        errors.push(`Invalid schedulingPreferences.workFrequency.`);
      }
      if (sp.selectedDays !== undefined && sp.selectedDays !== null) {
        if (
          !Array.isArray(sp.selectedDays) ||
          sp.selectedDays.length > 7 ||
          (sp.selectedDays.length > 0 &&
            (typeof sp.selectedDays[0] !== 'number' ||
              sp.selectedDays[0] < 0 ||
              sp.selectedDays[0] > 6))
        ) {
          errors.push(`Invalid schedulingPreferences.selectedDays.`);
        }
      }
      if (sp.specificDates !== undefined && sp.specificDates !== null) {
        if (
          !Array.isArray(sp.specificDates) ||
          sp.specificDates.length > 31 ||
          (sp.specificDates.length > 0 &&
            (typeof sp.specificDates[0] !== 'string' || !VALID_DATE_RE.test(sp.specificDates[0])))
        ) {
          errors.push(`Invalid schedulingPreferences.specificDates.`);
        }
      }
      if (
        sp.completionUrgency !== undefined &&
        sp.completionUrgency !== null &&
        sp.completionUrgency !== '' &&
        (typeof sp.completionUrgency !== 'string' ||
          !VALID_COMPLETION_URGENCIES.has(sp.completionUrgency))
      ) {
        errors.push(`Invalid schedulingPreferences.completionUrgency.`);
      }
      if (
        sp.deadlineDate !== undefined &&
        sp.deadlineDate !== null &&
        sp.deadlineDate !== '' &&
        (typeof sp.deadlineDate !== 'string' || !VALID_DATE_RE.test(sp.deadlineDate))
      ) {
        errors.push(`Invalid schedulingPreferences.deadlineDate.`);
      }
      if (sp.mustHappenDaily !== undefined && typeof sp.mustHappenDaily !== 'boolean') {
        errors.push(`Invalid schedulingPreferences.mustHappenDaily.`);
      }
      if (
        sp.cannotSkipConsecutiveDays !== undefined &&
        typeof sp.cannotSkipConsecutiveDays !== 'boolean'
      ) {
        errors.push(`Invalid schedulingPreferences.cannotSkipConsecutiveDays.`);
      }
      if (sp.preferredTimeWindows !== undefined && sp.preferredTimeWindows !== null) {
        if (
          !Array.isArray(sp.preferredTimeWindows) ||
          sp.preferredTimeWindows.length > 7 ||
          (sp.preferredTimeWindows.length > 0 &&
            (typeof sp.preferredTimeWindows[0] !== 'string' ||
              !VALID_TIME_WINDOWS.has(sp.preferredTimeWindows[0] as TimeWindowKeyExtended)))
        ) {
          errors.push(`Invalid schedulingPreferences.preferredTimeWindows.`);
        }
      }
      if (sp.customTimeRange !== undefined && sp.customTimeRange !== null) {
        const ctr = sp.customTimeRange as Record<string, unknown>;
        if (
          typeof ctr !== 'object' ||
          Array.isArray(ctr) ||
          Object.keys(ctr).length !== 2 ||
          typeof ctr.startHHMM !== 'string' ||
          !VALID_HHMM_RE.test(ctr.startHHMM) ||
          typeof ctr.endHHMM !== 'string' ||
          !VALID_HHMM_RE.test(ctr.endHHMM)
        ) {
          errors.push(`Invalid schedulingPreferences.customTimeRange.`);
        }
      }
      if (
        sp.timeFlexibility !== undefined &&
        sp.timeFlexibility !== null &&
        sp.timeFlexibility !== '' &&
        (typeof sp.timeFlexibility !== 'string' || !VALID_TIME_FLEXIBILITIES.has(sp.timeFlexibility))
      ) {
        errors.push(`Invalid schedulingPreferences.timeFlexibility.`);
      }
      if (sp.excludedDays !== undefined && sp.excludedDays !== null) {
        if (
          !Array.isArray(sp.excludedDays) ||
          sp.excludedDays.length > 7 ||
          (sp.excludedDays.length > 0 &&
            (typeof sp.excludedDays[0] !== 'number' ||
              sp.excludedDays[0] < 0 ||
              sp.excludedDays[0] > 6))
        ) {
          errors.push(`Invalid schedulingPreferences.excludedDays.`);
        }
      }
      if (
        sp.mustHappenBeforeTargetId !== undefined &&
        sp.mustHappenBeforeTargetId !== null &&
        sp.mustHappenBeforeTargetId !== '' &&
        !isValidFirestoreDocId(sp.mustHappenBeforeTargetId)
      ) {
        errors.push(`Invalid schedulingPreferences.mustHappenBeforeTargetId.`);
      }
      if (
        sp.mustHappenAfterTargetId !== undefined &&
        sp.mustHappenAfterTargetId !== null &&
        sp.mustHappenAfterTargetId !== '' &&
        !isValidFirestoreDocId(sp.mustHappenAfterTargetId)
      ) {
        errors.push(`Invalid schedulingPreferences.mustHappenAfterTargetId.`);
      }
      if (
        sp.minSessionMinutes !== undefined &&
        sp.minSessionMinutes !== null &&
        (typeof sp.minSessionMinutes !== 'number' ||
          sp.minSessionMinutes < 5 ||
          sp.minSessionMinutes > 360)
      ) {
        errors.push(`Invalid schedulingPreferences.minSessionMinutes.`);
      }
      if (
        sp.maxSessionMinutes !== undefined &&
        sp.maxSessionMinutes !== null &&
        (typeof sp.maxSessionMinutes !== 'number' ||
          sp.maxSessionMinutes < 5 ||
          sp.maxSessionMinutes > 720)
      ) {
        errors.push(`Invalid schedulingPreferences.maxSessionMinutes.`);
      }
      if (
        sp.requiredBreakMinutes !== undefined &&
        sp.requiredBreakMinutes !== null &&
        (typeof sp.requiredBreakMinutes !== 'number' ||
          sp.requiredBreakMinutes < 0 ||
          sp.requiredBreakMinutes > 120)
      ) {
        errors.push(`Invalid schedulingPreferences.requiredBreakMinutes.`);
      }
      if (
        sp.maxSessionsPerDay !== undefined &&
        sp.maxSessionsPerDay !== null &&
        (typeof sp.maxSessionsPerDay !== 'number' ||
          sp.maxSessionsPerDay < 1 ||
          sp.maxSessionsPerDay > 12)
      ) {
        errors.push(`Invalid schedulingPreferences.maxSessionsPerDay.`);
      }
      if (
        sp.customInstructions !== undefined &&
        sp.customInstructions !== null &&
        (typeof sp.customInstructions !== 'string' || sp.customInstructions.length > 400)
      ) {
        errors.push(`Invalid schedulingPreferences.customInstructions.`);
      }
      if (
        sp.preferenceSource !== undefined &&
        sp.preferenceSource !== null &&
        (typeof sp.preferenceSource !== 'string' ||
          !VALID_PREFERENCE_SOURCES.has(sp.preferenceSource as PreferenceSource))
      ) {
        errors.push(`Invalid schedulingPreferences.preferenceSource.`);
      }
    }
  }

  if (data.scheduleExplanation !== undefined) {
    if (
      typeof data.scheduleExplanation !== 'object' ||
      data.scheduleExplanation === null ||
      Array.isArray(data.scheduleExplanation)
    ) {
      errors.push(`Invalid scheduleExplanation.`);
    } else {
      const se = data.scheduleExplanation as Record<string, unknown>;
      for (const reqKey of SCHEDULE_EXPLANATION_REQUIRED_KEYS) {
        if (!(reqKey in se) || se[reqKey] === undefined) {
          errors.push(`Missing scheduleExplanation.${reqKey}.`);
        }
      }
      for (const seKey of Object.keys(se)) {
        if (!SCHEDULE_EXPLANATION_ALLOWED_KEYS.has(seKey)) {
          errors.push(`Disallowed scheduleExplanation key "${seKey}".`);
        }
      }
      if (
        typeof se.preferenceMatch !== 'string' ||
        !VALID_PREFERENCE_MATCHES.has(
          se.preferenceMatch as TaskScheduleExplanation['preferenceMatch']
        )
      ) {
        errors.push(`Invalid scheduleExplanation.preferenceMatch.`);
      }
      if (typeof se.summary !== 'string' || se.summary.length > 400) {
        errors.push(`Invalid scheduleExplanation.summary.`);
      }
      if (
        !Array.isArray(se.appliedConstraints) ||
        se.appliedConstraints.length > 12 ||
        (se.appliedConstraints.length > 0 &&
          (typeof se.appliedConstraints[0] !== 'string' || se.appliedConstraints[0].length > 160))
      ) {
        errors.push(`Invalid scheduleExplanation.appliedConstraints.`);
      }
      if (
        se.preferenceSource !== undefined &&
        (typeof se.preferenceSource !== 'string' ||
          !VALID_PREFERENCE_SOURCES.has(se.preferenceSource as PreferenceSource))
      ) {
        errors.push(`Invalid scheduleExplanation.preferenceSource.`);
      }
    }
  }

  if (data.splittable !== undefined && typeof data.splittable !== 'boolean') {
    errors.push(`Invalid splittable.`);
  }
  if (
    data.description !== undefined &&
    (typeof data.description !== 'string' || data.description.length > 600)
  ) {
    errors.push(`Invalid description.`);
  }
  if (data.notes !== undefined && (typeof data.notes !== 'string' || data.notes.length > 600)) {
    errors.push(`Invalid notes.`);
  }
  if (
    data.measurementUnit !== undefined &&
    (typeof data.measurementUnit !== 'string' || !VALID_MEASUREMENT_UNITS.has(data.measurementUnit))
  ) {
    errors.push(`Invalid measurementUnit.`);
  }

  if (data.recurrence !== undefined) {
    if (
      typeof data.recurrence !== 'object' ||
      data.recurrence === null ||
      Array.isArray(data.recurrence)
    ) {
      errors.push(`Invalid recurrence.`);
    } else {
      const rec = data.recurrence as Record<string, unknown>;
      for (const rk of Object.keys(rec)) {
        if (!RECURRENCE_ALLOWED_KEYS.has(rk)) {
          errors.push(`Disallowed recurrence key "${rk}".`);
        }
      }
      if (
        typeof rec.frequency !== 'string' ||
        !VALID_RECURRENCE_FREQUENCIES.has(rec.frequency)
      ) {
        errors.push(`Invalid recurrence.frequency.`);
      }
      if (
        rec.interval !== undefined &&
        (typeof rec.interval !== 'number' || rec.interval < 1 || rec.interval > 365)
      ) {
        errors.push(`Invalid recurrence.interval.`);
      }
      if (
        rec.daysOfWeek !== undefined &&
        (!Array.isArray(rec.daysOfWeek) || rec.daysOfWeek.length > 7)
      ) {
        errors.push(`Invalid recurrence.daysOfWeek.`);
      }
      if (
        rec.endDate !== undefined &&
        (typeof rec.endDate !== 'string' || !VALID_DATE_RE.test(rec.endDate))
      ) {
        errors.push(`Invalid recurrence.endDate.`);
      }
    }
  }

  if (data.modules !== undefined) {
    if (!Array.isArray(data.modules) || data.modules.length > 25) {
      errors.push(`Invalid modules list.`);
    } else if (data.modules.length > 0) {
      const m0 = data.modules[0] as Record<string, unknown>;
      if (
        !m0 ||
        typeof m0 !== 'object' ||
        typeof m0.id !== 'string' ||
        m0.id.length < 1 ||
        m0.id.length > 128 ||
        typeof m0.title !== 'string' ||
        m0.title.length < 1 ||
        m0.title.length > 160 ||
        typeof m0.estimatedMinutes !== 'number' ||
        m0.estimatedMinutes < 1 ||
        m0.estimatedMinutes > 720 ||
        typeof m0.status !== 'string' ||
        !VALID_MODULE_STATUSES.has(m0.status)
      ) {
        errors.push(`Invalid modules[0].`);
      }
    }
  }

  if (data.isCustom !== undefined && typeof data.isCustom !== 'boolean') {
    errors.push(`Invalid isCustom.`);
  }
  if (data.splitGroupId !== undefined && !isValidFirestoreDocId(data.splitGroupId, 128)) {
    errors.push(`Invalid splitGroupId.`);
  }
  if (
    data.partIndex !== undefined &&
    (typeof data.partIndex !== 'number' || data.partIndex < 1 || data.partIndex > 50)
  ) {
    errors.push(`Invalid partIndex.`);
  }
  if (
    data.partTotal !== undefined &&
    (typeof data.partTotal !== 'number' || data.partTotal < 1 || data.partTotal > 50)
  ) {
    errors.push(`Invalid partTotal.`);
  }
  if (data.parentTaskId !== undefined && !isValidFirestoreDocId(data.parentTaskId, 128)) {
    errors.push(`Invalid parentTaskId.`);
  }

  if (typeof data.aiRationale !== 'string' || data.aiRationale.length > 400) {
    errors.push(`Invalid aiRationale.`);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function validateScheduleRevisionDocForFirestoreRules(params: {
  revisionId: string;
  data: Record<string, unknown>;
  expectedOwnerId: string;
}): RulesValidationResult {
  const { revisionId, data, expectedOwnerId } = params;
  const errors: string[] = [];

  if (!isValidFirestoreDocId(revisionId, 128)) {
    errors.push(`Invalid revisionId "${revisionId}".`);
  }
  for (const key of REVISION_REQUIRED_KEYS) {
    if (!(key in data) || data[key] === undefined) {
      errors.push(`Missing required scheduleRevision field "${key}".`);
    }
  }
  for (const key of Object.keys(data)) {
    if (!REVISION_ALLOWED_KEYS.has(key)) {
      errors.push(`Disallowed scheduleRevision field "${key}".`);
    }
  }
  if (data.ownerId !== expectedOwnerId || !isValidFirestoreDocId(data.ownerId)) {
    errors.push(`Invalid scheduleRevision ownerId.`);
  }
  if (
    typeof data.triggerReason !== 'string' ||
    data.triggerReason.length < 1 ||
    data.triggerReason.length > 240
  ) {
    errors.push(`Invalid triggerReason.`);
  }
  if (
    typeof data.affectedTaskCount !== 'number' ||
    data.affectedTaskCount < 0 ||
    data.affectedTaskCount > 1000
  ) {
    errors.push(`Invalid affectedTaskCount.`);
  }
  if (typeof data.approved !== 'boolean') {
    errors.push(`Invalid approved flag.`);
  }
  if (
    typeof data.summaryNote !== 'string' ||
    data.summaryNote.length < 1 ||
    data.summaryNote.length > 600
  ) {
    errors.push(`Invalid summaryNote.`);
  }
  if (
    data.distributionMode !== undefined &&
    data.distributionMode !== 'manual' &&
    data.distributionMode !== 'ai'
  ) {
    errors.push(`Invalid distributionMode.`);
  }
  if (
    data.generationMethod !== undefined &&
    data.generationMethod !== 'deterministic' &&
    data.generationMethod !== 'ai'
  ) {
    errors.push(`Invalid generationMethod.`);
  }
  if (
    data.modelId !== undefined &&
    (typeof data.modelId !== 'string' || data.modelId.length > 80)
  ) {
    errors.push(`Invalid modelId.`);
  }
  if (
    data.revisionTag !== undefined &&
    (typeof data.revisionTag !== 'string' || data.revisionTag.length > 128)
  ) {
    errors.push(`Invalid revisionTag.`);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function computeTaskCreateRuleLookups(targetId: string): number {
  return targetId === 'general' ? 1 : 2;
}
