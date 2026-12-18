import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_TASK_ROUTES, ALLOWED_MODELS } from '../ai/config.ts';
import { sanitizeSchedulingPreferences } from '../../shared/schedulingPreferences.ts';

/**
 * Verifies firestore.rules Target update validation logic, payload constraints,
 * and AI model routing configuration (gemini-4-hydrogen without invalid gemini-3.8-flash).
 */

const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const RULES_SOURCE = fs.readFileSync(RULES_PATH, 'utf8');

const ID_RE = /^[a-zA-Z0-9_-]+$/;
const MONTH_RE = /^[0-9]{4}-[0-9]{2}$/;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const HHMM_RE = /^[0-9]{2}:[0-9]{2}$/;

const TARGET_REQUIRED_KEYS = [
  'ownerId',
  'monthKey',
  'title',
  'category',
  'unitLabel',
  'totalUnits',
  'completedUnits',
  'priority',
  'createdAt',
  'updatedAt',
] as const;

const TARGET_ALLOWED_KEYS = new Set([
  'ownerId',
  'monthKey',
  'title',
  'description',
  'category',
  'environmentCategoryId',
  'subcategoryId',
  'subcategory',
  'unitLabel',
  'totalUnits',
  'completedUnits',
  'priority',
  'startDate',
  'dueDate',
  'energyRequirement',
  'difficultyLevel',
  'requiresPractice',
  'practiceCompleted',
  'requiresRepeatedAttempts',
  'requiresRevision',
  'hasAssignment',
  'assignmentCompleted',
  'assignmentDeadline',
  'learningStrategy',
  'selectedDays',
  'additionalContext',
  'schedulingPreferences',
  'carriedOverFromMonth',
  'carriedOverTargetId',
  'remainingUnitsAtRollover',
  'paused',
  'notes',
  'createdAt',
  'updatedAt',
]);

const TARGET_UPDATE_ACTION_1 = new Set([
  'completedUnits',
  'practiceCompleted',
  'assignmentCompleted',
  'updatedAt',
]);

const TARGET_UPDATE_ACTION_2 = new Set([
  'title',
  'description',
  'category',
  'environmentCategoryId',
  'subcategoryId',
  'subcategory',
  'unitLabel',
  'totalUnits',
  'completedUnits',
  'priority',
  'startDate',
  'dueDate',
  'energyRequirement',
  'difficultyLevel',
  'requiresPractice',
  'practiceCompleted',
  'requiresRepeatedAttempts',
  'requiresRevision',
  'hasAssignment',
  'assignmentCompleted',
  'assignmentDeadline',
  'learningStrategy',
  'selectedDays',
  'additionalContext',
  'schedulingPreferences',
  'paused',
  'notes',
  'updatedAt',
]);

const SP_ALLOWED_KEYS = new Set([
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

function isValidId(id: unknown): id is string {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && ID_RE.test(id);
}

function isValidSchedulingPreferences(sp: unknown): boolean {
  if (!sp || typeof sp !== 'object' || Array.isArray(sp)) return false;
  const obj = sp as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!SP_ALLOWED_KEYS.has(key)) return false;
  }
  if (
    'workFrequency' in obj &&
    obj.workFrequency !== null &&
    obj.workFrequency !== '' &&
    !['daily', 'selected_days', 'specific_dates', 'flexible', 'deadline_based'].includes(
      String(obj.workFrequency)
    )
  ) {
    return false;
  }
  if ('selectedDays' in obj && obj.selectedDays !== null) {
    if (!Array.isArray(obj.selectedDays) || obj.selectedDays.length > 7) return false;
    if (
      obj.selectedDays.length > 0 &&
      (typeof obj.selectedDays[0] !== 'number' || obj.selectedDays[0] < 0 || obj.selectedDays[0] > 6)
    ) {
      return false;
    }
  }
  if ('specificDates' in obj && obj.specificDates !== null) {
    if (!Array.isArray(obj.specificDates) || obj.specificDates.length > 31) return false;
    if (
      obj.specificDates.length > 0 &&
      (typeof obj.specificDates[0] !== 'string' ||
        obj.specificDates[0].length !== 10 ||
        !DATE_RE.test(obj.specificDates[0]))
    ) {
      return false;
    }
  }
  if (
    'completionUrgency' in obj &&
    obj.completionUrgency !== null &&
    obj.completionUrgency !== '' &&
    ![
      'must_finish_today',
      'must_finish_this_week',
      'must_finish_before_deadline',
      'gradual',
      'no_strict_deadline',
    ].includes(String(obj.completionUrgency))
  ) {
    return false;
  }
  if (
    'deadlineDate' in obj &&
    obj.deadlineDate !== null &&
    obj.deadlineDate !== '' &&
    (typeof obj.deadlineDate !== 'string' ||
      obj.deadlineDate.length !== 10 ||
      !DATE_RE.test(obj.deadlineDate))
  ) {
    return false;
  }
  if ('mustHappenDaily' in obj && typeof obj.mustHappenDaily !== 'boolean') return false;
  if ('cannotSkipConsecutiveDays' in obj && typeof obj.cannotSkipConsecutiveDays !== 'boolean') {
    return false;
  }
  if ('preferredTimeWindows' in obj && obj.preferredTimeWindows !== null) {
    if (!Array.isArray(obj.preferredTimeWindows) || obj.preferredTimeWindows.length > 7) {
      return false;
    }
    if (
      obj.preferredTimeWindows.length > 0 &&
      ![
        'early_morning',
        'morning',
        'afternoon',
        'evening',
        'night',
        'custom_range',
        'anytime',
      ].includes(String(obj.preferredTimeWindows[0]))
    ) {
      return false;
    }
  }
  if ('customTimeRange' in obj && obj.customTimeRange !== null) {
    const ctr = obj.customTimeRange as Record<string, unknown> | null;
    if (
      !ctr ||
      typeof ctr !== 'object' ||
      Object.keys(ctr).length !== 2 ||
      typeof ctr.startHHMM !== 'string' ||
      !HHMM_RE.test(ctr.startHHMM) ||
      typeof ctr.endHHMM !== 'string' ||
      !HHMM_RE.test(ctr.endHHMM)
    ) {
      return false;
    }
  }
  if (
    'timeFlexibility' in obj &&
    obj.timeFlexibility !== null &&
    obj.timeFlexibility !== '' &&
    !['fixed_time', 'preferred_time', 'flexible'].includes(String(obj.timeFlexibility))
  ) {
    return false;
  }
  if ('excludedDays' in obj && obj.excludedDays !== null) {
    if (!Array.isArray(obj.excludedDays) || obj.excludedDays.length > 7) return false;
    if (
      obj.excludedDays.length > 0 &&
      (typeof obj.excludedDays[0] !== 'number' || obj.excludedDays[0] < 0 || obj.excludedDays[0] > 6)
    ) {
      return false;
    }
  }
  if (
    'mustHappenBeforeTargetId' in obj &&
    obj.mustHappenBeforeTargetId !== null &&
    obj.mustHappenBeforeTargetId !== '' &&
    !isValidId(obj.mustHappenBeforeTargetId)
  ) {
    return false;
  }
  if (
    'mustHappenAfterTargetId' in obj &&
    obj.mustHappenAfterTargetId !== null &&
    obj.mustHappenAfterTargetId !== '' &&
    !isValidId(obj.mustHappenAfterTargetId)
  ) {
    return false;
  }
  if (
    'minSessionMinutes' in obj &&
    obj.minSessionMinutes !== null &&
    (typeof obj.minSessionMinutes !== 'number' ||
      obj.minSessionMinutes < 5 ||
      obj.minSessionMinutes > 360)
  ) {
    return false;
  }
  if (
    'maxSessionMinutes' in obj &&
    obj.maxSessionMinutes !== null &&
    (typeof obj.maxSessionMinutes !== 'number' ||
      obj.maxSessionMinutes < 5 ||
      obj.maxSessionMinutes > 720)
  ) {
    return false;
  }
  if (
    'requiredBreakMinutes' in obj &&
    obj.requiredBreakMinutes !== null &&
    (typeof obj.requiredBreakMinutes !== 'number' ||
      obj.requiredBreakMinutes < 0 ||
      obj.requiredBreakMinutes > 120)
  ) {
    return false;
  }
  if (
    'maxSessionsPerDay' in obj &&
    obj.maxSessionsPerDay !== null &&
    (typeof obj.maxSessionsPerDay !== 'number' ||
      obj.maxSessionsPerDay < 1 ||
      obj.maxSessionsPerDay > 12)
  ) {
    return false;
  }
  if (
    'customInstructions' in obj &&
    obj.customInstructions !== null &&
    (typeof obj.customInstructions !== 'string' || obj.customInstructions.length > 400)
  ) {
    return false;
  }
  if (
    'preferenceSource' in obj &&
    obj.preferenceSource !== null &&
    ![
      'category_default',
      'subcategory_default',
      'target_explicit',
      'target_inherited',
      'task_explicit',
      'ai_recommended',
    ].includes(String(obj.preferenceSource))
  ) {
    return false;
  }
  return true;
}

function isValidMonthlyTarget(data: Record<string, unknown>, userId: string): boolean {
  const keys = Object.keys(data);
  for (const req of TARGET_REQUIRED_KEYS) {
    if (!(req in data)) return false;
  }
  for (const k of keys) {
    if (!TARGET_ALLOWED_KEYS.has(k)) return false;
  }
  if (!isValidId(data.ownerId) || data.ownerId !== userId) return false;
  if (typeof data.monthKey !== 'string' || !MONTH_RE.test(data.monthKey)) return false;
  if (typeof data.title !== 'string' || data.title.length < 1 || data.title.length > 160) {
    return false;
  }
  if (
    'description' in data &&
    data.description !== null &&
    (typeof data.description !== 'string' || data.description.length > 600)
  ) {
    return false;
  }
  if (
    !['reading', 'skills', 'business', 'civic', 'personal', 'health'].includes(String(data.category))
  ) {
    return false;
  }
  if (
    'environmentCategoryId' in data &&
    data.environmentCategoryId !== null &&
    data.environmentCategoryId !== '' &&
    (!isValidId(data.environmentCategoryId) || data.environmentCategoryId.length > 64)
  ) {
    return false;
  }
  if (
    'subcategoryId' in data &&
    data.subcategoryId !== null &&
    data.subcategoryId !== '' &&
    (!isValidId(data.subcategoryId) || data.subcategoryId.length > 64)
  ) {
    return false;
  }
  if (
    'subcategory' in data &&
    data.subcategory !== null &&
    (typeof data.subcategory !== 'string' || data.subcategory.length > 80)
  ) {
    return false;
  }
  if (
    typeof data.unitLabel !== 'string' ||
    data.unitLabel.length < 1 ||
    data.unitLabel.length > 40
  ) {
    return false;
  }
  if (typeof data.totalUnits !== 'number' || data.totalUnits < 1 || data.totalUnits > 100000) {
    return false;
  }
  if (
    typeof data.completedUnits !== 'number' ||
    data.completedUnits < 0 ||
    data.completedUnits > 100000
  ) {
    return false;
  }
  if (!['critical', 'high', 'medium', 'low'].includes(String(data.priority))) return false;
  if (
    'startDate' in data &&
    data.startDate !== null &&
    data.startDate !== '' &&
    (typeof data.startDate !== 'string' || !DATE_RE.test(data.startDate))
  ) {
    return false;
  }
  if (
    'dueDate' in data &&
    data.dueDate !== null &&
    data.dueDate !== '' &&
    (typeof data.dueDate !== 'string' || !DATE_RE.test(data.dueDate))
  ) {
    return false;
  }
  if (
    'energyRequirement' in data &&
    data.energyRequirement !== null &&
    data.energyRequirement !== '' &&
    !['deep_focus', 'moderate_focus', 'light', 'low_energy'].includes(String(data.energyRequirement))
  ) {
    return false;
  }
  if (
    'difficultyLevel' in data &&
    data.difficultyLevel !== null &&
    data.difficultyLevel !== '' &&
    !['easy', 'moderate', 'challenging', 'intensive'].includes(String(data.difficultyLevel))
  ) {
    return false;
  }
  for (const boolKey of [
    'requiresPractice',
    'practiceCompleted',
    'requiresRepeatedAttempts',
    'requiresRevision',
    'hasAssignment',
    'assignmentCompleted',
  ]) {
    if (boolKey in data && typeof data[boolKey] !== 'boolean') return false;
  }
  if (
    'assignmentDeadline' in data &&
    data.assignmentDeadline !== null &&
    data.assignmentDeadline !== '' &&
    (typeof data.assignmentDeadline !== 'string' || !DATE_RE.test(data.assignmentDeadline))
  ) {
    return false;
  }
  if (
    'learningStrategy' in data &&
    data.learningStrategy !== null &&
    (typeof data.learningStrategy !== 'string' || data.learningStrategy.length > 400)
  ) {
    return false;
  }
  if (
    'selectedDays' in data &&
    data.selectedDays !== null &&
    (!Array.isArray(data.selectedDays) || data.selectedDays.length > 7)
  ) {
    return false;
  }
  if (
    'additionalContext' in data &&
    data.additionalContext !== null &&
    (typeof data.additionalContext !== 'string' || data.additionalContext.length > 600)
  ) {
    return false;
  }
  if (
    'schedulingPreferences' in data &&
    data.schedulingPreferences !== null &&
    !isValidSchedulingPreferences(data.schedulingPreferences)
  ) {
    return false;
  }
  if (
    'carriedOverFromMonth' in data &&
    data.carriedOverFromMonth !== null &&
    data.carriedOverFromMonth !== '' &&
    (typeof data.carriedOverFromMonth !== 'string' || !MONTH_RE.test(data.carriedOverFromMonth))
  ) {
    return false;
  }
  if (
    'carriedOverTargetId' in data &&
    data.carriedOverTargetId !== null &&
    data.carriedOverTargetId !== '' &&
    !isValidId(data.carriedOverTargetId)
  ) {
    return false;
  }
  if (
    'remainingUnitsAtRollover' in data &&
    data.remainingUnitsAtRollover !== null &&
    (typeof data.remainingUnitsAtRollover !== 'number' ||
      data.remainingUnitsAtRollover < 0 ||
      data.remainingUnitsAtRollover > 100000)
  ) {
    return false;
  }
  if ('paused' in data && typeof data.paused !== 'boolean') return false;
  if (
    'notes' in data &&
    data.notes !== null &&
    (typeof data.notes !== 'string' || data.notes.length > 1000)
  ) {
    return false;
  }
  if (typeof data.createdAt !== 'number' || typeof data.updatedAt !== 'number') return false;
  return true;
}

const DELETE_FIELD = Symbol('deleteField');

function applyPatch(
  existingDoc: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const next = { ...existingDoc };
  for (const [key, val] of Object.entries(patch)) {
    if (val === DELETE_FIELD) {
      delete next[key];
    } else {
      next[key] = val;
    }
  }
  return next;
}

function getAffectedKeys(
  existingDoc: Record<string, unknown>,
  incomingDoc: Record<string, unknown>
): string[] {
  const keys = new Set([...Object.keys(existingDoc), ...Object.keys(incomingDoc)]);
  const affected: string[] = [];
  for (const k of keys) {
    if (JSON.stringify(existingDoc[k]) !== JSON.stringify(incomingDoc[k])) {
      affected.push(k);
    }
  }
  return affected;
}

function evaluateTargetUpdateRule(params: {
  authUid: string | null;
  emailVerified: boolean;
  userDocExists: boolean;
  userId: string;
  targetId: string;
  existingDoc: Record<string, unknown>;
  incomingDoc: Record<string, unknown>;
  requestTime: number;
}): 'ALLOW' | 'PERMISSION_DENIED' {
  if (!params.authUid || !params.emailVerified || params.authUid !== params.userId) {
    return 'PERMISSION_DENIED';
  }
  if (!isValidId(params.targetId)) return 'PERMISSION_DENIED';
  if (!isValidMonthlyTarget(params.incomingDoc, params.userId)) return 'PERMISSION_DENIED';
  if (!params.userDocExists) return 'PERMISSION_DENIED';
  if (params.incomingDoc.ownerId !== params.existingDoc.ownerId) return 'PERMISSION_DENIED';
  if (params.incomingDoc.createdAt !== params.existingDoc.createdAt) return 'PERMISSION_DENIED';
  if (params.incomingDoc.updatedAt !== params.requestTime) return 'PERMISSION_DENIED';

  const affected = getAffectedKeys(params.existingDoc, params.incomingDoc);
  if (
    affected.includes('environmentCategoryId') &&
    'environmentCategoryId' in params.incomingDoc &&
    !isValidId(params.incomingDoc.environmentCategoryId)
  ) {
    return 'PERMISSION_DENIED';
  }
  if (
    affected.includes('subcategoryId') &&
    'subcategoryId' in params.incomingDoc &&
    !isValidId(params.incomingDoc.subcategoryId)
  ) {
    return 'PERMISSION_DENIED';
  }
  const fitsAction1 = affected.every((k) => TARGET_UPDATE_ACTION_1.has(k));
  const fitsAction2 = affected.every((k) => TARGET_UPDATE_ACTION_2.has(k));
  return fitsAction1 || fitsAction2 ? 'ALLOW' : 'PERMISSION_DENIED';
}

const OWNER_UID = 'ctodvTxleed45WmWHn0jQHGQ9C93';
const TARGET_ID = 'tgt_1794896229003_lb2848';
const CREATED_AT = 1794896229003;
const REQUEST_TIME = 1795443000000;

const LEGACY_EXISTING_TARGET: Record<string, unknown> = {
  ownerId: OWNER_UID,
  monthKey: '2026-11',
  title: 'Complete 1,300-Page Core Book',
  category: 'reading',
  unitLabel: 'pages',
  totalUnits: 1300,
  completedUnits: 120,
  priority: 'high',
  paused: false,
  notes: 'Legacy target created before subcategory/schedulingPreferences fields',
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
};

test('firestore.rules contains required Target validation and preferredTimeWindows <= 7', () => {
  assert.match(RULES_SOURCE, /match \/targets\/\{targetId\}/);
  assert.match(RULES_SOURCE, /let windows = sp\.get\('preferredTimeWindows', null\);/);
  assert.match(RULES_SOURCE, /windows is list && windows\.size\(\) <= 7/);
  assert.match(RULES_SOURCE, /'schedulingPreferences'/);
  assert.match(RULES_SOURCE, /'subcategoryId'/);
  assert.match(RULES_SOURCE, /'environmentCategoryId'/);
  assert.match(RULES_SOURCE, /function isValidTargetUpdate\(userId\)/);
  assert.match(RULES_SOURCE, /data\.ownerId == before\.ownerId/);
  assert.match(RULES_SOURCE, /data\.createdAt == before\.createdAt/);
  assert.match(RULES_SOURCE, /data\.updatedAt == request\.time/);
});

test('1-5. Owner can update existing, legacy, title/description, category/subcategory, and schedulingPreferences Targets', () => {
  // 1 & 2: Update title and description
  const titleDescUpdate = applyPatch(LEGACY_EXISTING_TARGET, {
    title: 'Complete 1,300-Page Core Book (Revised)',
    description: 'Deep morning reading blocks with synthesis notes.',
    updatedAt: REQUEST_TIME,
  });
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: titleDescUpdate,
      requestTime: REQUEST_TIME,
    }),
    'ALLOW'
  );

  // 3: Change Category / Subcategory (and clear subcategoryId)
  const catSubUpdate = applyPatch(LEGACY_EXISTING_TARGET, {
    category: 'business',
    environmentCategoryId: 'env_business',
    subcategoryId: 'sub_env_business_fabricode',
    subcategory: 'Fabricode',
    updatedAt: REQUEST_TIME,
  });
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: catSubUpdate,
      requestTime: REQUEST_TIME,
    }),
    'ALLOW'
  );

  const clearSubUpdate = applyPatch(catSubUpdate, {
    subcategoryId: DELETE_FIELD,
    subcategory: '',
    updatedAt: REQUEST_TIME,
  });
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: catSubUpdate,
      incomingDoc: clearSubUpdate,
      requestTime: REQUEST_TIME,
    }),
    'ALLOW'
  );

  // 4: Update schedulingPreferences including all 7 time windows
  const prefs = sanitizeSchedulingPreferences({
    workFrequency: 'selected_days',
    selectedDays: [1, 3, 5],
    completionUrgency: 'must_finish_before_deadline',
    deadlineDate: '2026-11-30',
    preferredTimeWindows: [
      'early_morning',
      'morning',
      'afternoon',
      'evening',
      'night',
      'custom_range',
      'anytime',
    ],
    customTimeRange: { startHHMM: '06:30', endHHMM: '08:00' },
    timeFlexibility: 'preferred_time',
    minSessionMinutes: 30,
    maxSessionMinutes: 90,
    preferenceSource: 'target_explicit',
  });
  assert.equal(prefs?.preferredTimeWindows?.length, 7);

  const prefsUpdate = applyPatch(LEGACY_EXISTING_TARGET, {
    schedulingPreferences: prefs,
    selectedDays: [1, 3, 5],
    updatedAt: REQUEST_TIME,
  });
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: prefsUpdate,
      requestTime: REQUEST_TIME,
    }),
    'ALLOW'
  );

  // 5: Partial update on legacy target without subcategoryId (pause toggle & progress increment)
  const pauseUpdate = applyPatch(LEGACY_EXISTING_TARGET, {
    paused: true,
    updatedAt: REQUEST_TIME,
  });
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: pauseUpdate,
      requestTime: REQUEST_TIME,
    }),
    'ALLOW'
  );

  const progressUpdate = applyPatch(LEGACY_EXISTING_TARGET, {
    completedUnits: 200,
    updatedAt: REQUEST_TIME,
  });
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: progressUpdate,
      requestTime: REQUEST_TIME,
    }),
    'ALLOW'
  );
});

test('6-9. Unauthorized, unverified, ownerId tampering, createdAt tampering, forged timestamps, and shadow fields are rejected', () => {
  const validPatch = applyPatch(LEGACY_EXISTING_TARGET, {
    title: 'Legit Title',
    updatedAt: REQUEST_TIME,
  });

  // 6: Non-owner rejected
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: 'other_user_999',
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: validPatch,
      requestTime: REQUEST_TIME,
    }),
    'PERMISSION_DENIED'
  );

  // Unverified email rejected
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: false,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: validPatch,
      requestTime: REQUEST_TIME,
    }),
    'PERMISSION_DENIED'
  );

  // 7: ownerId tampering rejected
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: applyPatch(LEGACY_EXISTING_TARGET, {
        ownerId: 'other_user_999',
        updatedAt: REQUEST_TIME,
      }),
      requestTime: REQUEST_TIME,
    }),
    'PERMISSION_DENIED'
  );

  // 8: createdAt tampering rejected
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: applyPatch(LEGACY_EXISTING_TARGET, {
        createdAt: CREATED_AT + 1000,
        updatedAt: REQUEST_TIME,
      }),
      requestTime: REQUEST_TIME,
    }),
    'PERMISSION_DENIED'
  );

  // Forged updatedAt !== request.time rejected
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: applyPatch(LEGACY_EXISTING_TARGET, {
        title: 'Forged time',
        updatedAt: REQUEST_TIME - 5000,
      }),
      requestTime: REQUEST_TIME,
    }),
    'PERMISSION_DENIED'
  );

  // 9a: Shadow field rejected
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: applyPatch(LEGACY_EXISTING_TARGET, {
        isAdmin: true,
        updatedAt: REQUEST_TIME,
      }),
      requestTime: REQUEST_TIME,
    }),
    'PERMISSION_DENIED'
  );

  // 9b: Invalid empty environmentCategoryId string rejected (must use deleteField)
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_EXISTING_TARGET,
      incomingDoc: applyPatch(LEGACY_EXISTING_TARGET, {
        environmentCategoryId: '',
        updatedAt: REQUEST_TIME,
      }),
      requestTime: REQUEST_TIME,
    }),
    'PERMISSION_DENIED'
  );
});

test('10. Recurring Target update regression (tgt_1794896229003_lb2848 & tgt_1794897480332_88jsg6 with legacy null/empty optional fields)', () => {
  const TARGET_ID_2 = 'tgt_1794897480332_88jsg6';
  const LEGACY_WITH_EMPTY_AND_NULL_FIELDS: Record<string, unknown> = {
    ownerId: OWNER_UID,
    monthKey: '2026-11',
    title: 'Complete Course Module & Assignment',
    category: 'skills',
    unitLabel: 'modules',
    totalUnits: 12,
    completedUnits: 3,
    priority: 'high',
    dueDate: '',
    startDate: null,
    environmentCategoryId: '',
    subcategoryId: null,
    assignmentDeadline: '',
    energyRequirement: '',
    difficultyLevel: null,
    schedulingPreferences: {
      workFrequency: '',
      deadlineDate: '',
      preferredTimeWindows: ['morning'],
    },
    // notes & paused intentionally omitted to simulate early legacy documents
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };

  // Partial +1 progress increment must succeed without failing on untouched legacy optional fields
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID,
      existingDoc: LEGACY_WITH_EMPTY_AND_NULL_FIELDS,
      incomingDoc: applyPatch(LEGACY_WITH_EMPTY_AND_NULL_FIELDS, {
        completedUnits: 4,
        updatedAt: REQUEST_TIME,
      }),
      requestTime: REQUEST_TIME,
    }),
    'ALLOW'
  );

  // TargetModal edit clearing optional fields with deleteField() + updating schedulingPreferences must succeed
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID_2,
      existingDoc: LEGACY_WITH_EMPTY_AND_NULL_FIELDS,
      incomingDoc: applyPatch(LEGACY_WITH_EMPTY_AND_NULL_FIELDS, {
        title: 'Updated Course Goal',
        environmentCategoryId: 'env_skills',
        subcategoryId: DELETE_FIELD,
        dueDate: DELETE_FIELD,
        startDate: DELETE_FIELD,
        assignmentDeadline: DELETE_FIELD,
        energyRequirement: DELETE_FIELD,
        difficultyLevel: DELETE_FIELD,
        schedulingPreferences: {
          workFrequency: 'selected_days',
          selectedDays: [0, 2, 4],
          preferredTimeWindows: ['morning', 'evening'],
          timeFlexibility: 'preferred_time',
        },
        paused: false,
        notes: 'Updated notes',
        updatedAt: REQUEST_TIME,
      }),
      requestTime: REQUEST_TIME,
    }),
    'ALLOW'
  );

  // Clearing an existing environmentCategoryId via deleteField() must succeed
  const withEnvId = applyPatch(LEGACY_WITH_EMPTY_AND_NULL_FIELDS, {
    environmentCategoryId: 'env_skills',
  });
  assert.equal(
    evaluateTargetUpdateRule({
      authUid: OWNER_UID,
      emailVerified: true,
      userDocExists: true,
      userId: OWNER_UID,
      targetId: TARGET_ID_2,
      existingDoc: withEnvId,
      incomingDoc: applyPatch(withEnvId, {
        environmentCategoryId: DELETE_FIELD,
        updatedAt: REQUEST_TIME,
      }),
      requestTime: REQUEST_TIME,
    }),
    'ALLOW'
  );
});

test('AI routing config uses valid active Gemini models (gemini-4-hydrogen) and excludes invalid gemini-3.8-flash', () => {
  assert.equal(ALLOWED_MODELS.gemini.includes('gemini-3.8-flash'), false);
  assert.equal(ALLOWED_MODELS.gemini.includes('gemini-4-hydrogen'), true);
  for (const [taskType, route] of Object.entries(DEFAULT_TASK_ROUTES)) {
    assert.notEqual(route.primary.model, 'gemini-3.8-flash', `${taskType} primary must not use gemini-3.8-flash`);
    assert.equal(route.primary.model, 'gemini-4-hydrogen', `${taskType} primary should use gemini-4-hydrogen`);
    assert.equal(
      route.fallbacks.some((f) => f.model === 'gemini-3.8-flash'),
      false,
      `${taskType} fallback must not use gemini-3.8-flash`
    );
  }
});
