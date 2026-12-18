import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { applyDailyHabitGoal } from '../../../shared/dailyHabitGoal.ts';
import { createDefaultSleepSchedule } from '../../../shared/sleepSchedule.ts';
import { runDeterministicDistribution } from '../../distribution/orchestrator.ts';
import {
  buildTaskDocPayloadFromDraft,
  computeTaskCreateRuleLookups,
  validateTaskDocForFirestoreRules,
} from '../../distribution/firestoreRulesValidator.ts';
import {
  makeDeterministicTaskId,
  ProductionDistributionFirestoreClient,
} from '../../distribution/schedulePersistence.ts';
import type { DistributionDraftOutput, DistributionEngineRequest } from '../../distribution/types.ts';
import { chunkBatchOpsByLookupBudget, FIRESTORE_SAFE_BATCH_LOOKUPS } from '../../../src/utils/firestoreSanitizers.ts';
import { getFirebaseAppletConfig } from '../../integrations/notion/notionAuth.ts';
import { EMULATOR_PROJECT_ID, firestoreEmulatorAddress, isFirestoreEmulatorConfigured } from '../support/firestoreEmulator.ts';

// Sends the schedule-apply writes exactly as production does (REST commit with
// the user's ID token, so firestore.rules decide) to the Firestore emulator.
// Production reported PERMISSION_DENIED on applying a 19-session manual
// schedule; payloads pass the server's own rules mirror, so this checks them
// against the real rules, one batch at a time and one document at a time.

const skip = !isFirestoreEmulatorConfigured() && 'needs the Firestore emulator (FIRESTORE_EMULATOR_HOST)';
const rulesPath = new URL('../../../firestore.rules', import.meta.url);
const UID = 'u1';
const TARGET_IDS = ['tgt_read', 'tgt_skill', 'tgt_biz'];
// Own database: other emulator test files clear (default) while running in parallel.
const DATABASE_ID = `apply-rules-${process.pid}`;

let env: RulesTestEnvironment;
let lastDeniedBody = '';

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** An unsigned Firebase ID token; the emulator accepts these. */
function emulatorIdToken(uid: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({
    iss: `https://securetoken.google.com/${EMULATOR_PROJECT_ID}`,
    aud: EMULATOR_PROJECT_ID,
    iat: now,
    exp: now + 3600,
    auth_time: now,
    sub: uid,
    user_id: uid,
    email: `${uid}@example.com`,
    email_verified: true,
    firebase: { sign_in_provider: 'google.com', identities: {} },
  })}.`;
}

/** Routes the production REST client to this file's own emulator database. */
function emulatorClient(): ProductionDistributionFirestoreClient {
  const cfg = getFirebaseAppletConfig();
  const { host, port } = firestoreEmulatorAddress();
  const prodDocs = `projects/${cfg.projectId}/databases/${cfg.firestoreDatabaseId}`;
  const emuDocs = `projects/${EMULATOR_PROJECT_ID}/databases/${DATABASE_ID}`;
  const rewrite = (s: string) => s.split(prodDocs).join(emuDocs);
  const fetchImpl: typeof fetch = (input, init) => {
    const url = rewrite(String(input)).replace('https://firestore.googleapis.com', `http://${host}:${port}`);
    const body = typeof init?.body === 'string' ? rewrite(init.body) : init?.body;
    return globalThis.fetch(url, { ...init, body }).then(async (res) => {
      if (!res.ok) lastDeniedBody = (await res.clone().text()).replace(/\s+/g, ' ').slice(0, 1500);
      return res;
    });
  };
  return new ProductionDistributionFirestoreClient({ fetchImpl, adminDb: null });
}

function encode(value: unknown): Record<string, unknown> {
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  return { stringValue: String(value) };
}

/** One REST write to this file's database: owner token bypasses rules; a user token is judged by them. */
async function restWrite(
  relPath: string,
  fields: Record<string, unknown>,
  options: { token: string; mask?: boolean; transformUpdatedAt?: boolean }
): Promise<Response> {
  const { host, port } = firestoreEmulatorAddress();
  const docs = `projects/${EMULATOR_PROJECT_ID}/databases/${DATABASE_ID}/documents`;
  const write: Record<string, unknown> = {
    update: { name: `${docs}/${relPath}`, fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, encode(v)])) },
  };
  if (options.mask) {
    write.updateMask = { fieldPaths: Object.keys(fields) };
    write.currentDocument = { exists: true };
  }
  if (options.transformUpdatedAt) write.updateTransforms = [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }];
  if (options.transformUpdatedAt && options.mask) (write.updateMask as { fieldPaths: string[] }).fieldPaths.push('updatedAt');
  return fetch(`http://${host}:${port}/v1/${docs}:commit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes: [write] }),
  });
}

const DATES = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27'];

function manualRequest(): DistributionEngineRequest {
  return {
    horizon: 'week',
    mode: 'plan',
    distributionMode: 'manual',
    todayDate: DATES[0],
    datesToPlan: DATES,
    timeZone: 'Asia/Dhaka',
    availabilityMode: 'focus_budget',
    availableMinutes: 240,
    weekendMinutes: 180,
    weekendDays: [5, 6],
    recoveryBufferMinutes: 0,
    sleepSchedules: createDefaultSleepSchedule(UID),
    targets: [
      { id: 'tgt_read', title: 'Read two books', category: 'reading', unitLabel: 'pages', totalUnits: 300, completedUnits: 20, priority: 'high' },
      { id: 'tgt_skill', title: 'Finish the TypeScript course', category: 'skills', unitLabel: 'hours', totalUnits: 12, completedUnits: 0, priority: 'medium' },
      { id: 'tgt_biz', title: 'Launch the landing page', category: 'business', unitLabel: 'hours', totalUnits: 8, completedUnits: 1, priority: 'critical' },
    ],
    existingTasks: [],
  } as DistributionEngineRequest;
}

/** Every optional field the payload builder can emit, filled in. */
function richDraft(i: number): DistributionDraftOutput {
  return {
    workKey: `rich_${i}`,
    targetId: 'tgt_read',
    dayDate: DATES[i % DATES.length],
    title: `Deep reading block ${i}`,
    category: 'reading',
    plannedUnits: 20,
    completedUnits: 0,
    unitLabel: 'pages',
    estimatedMinutes: 50,
    timeBlock: 'morning',
    scheduledTime: '07:30',
    aiRationale: 'Morning focus window, protected from classes.',
    priority: 'high',
    dueDate: DATES[6],
    energyRequirement: 'deep_focus',
    preferredTimeOfDay: 'morning',
    flexibility: 'flexible',
    environmentCategoryId: 'env_study',
    subcategory: 'Novels',
    splitGroupId: 'split_1',
    partIndex: 1,
    partTotal: 2,
    recurrence: { frequency: 'weekly', interval: 1, daysOfWeek: [1, 3] },
    schedulingPreferences: {
      workFrequency: 'selected_days',
      selectedDays: [1, 3],
      completionUrgency: 'gradual',
      preferredTimeWindows: ['morning'],
      minSessionMinutes: 25,
      maxSessionMinutes: 90,
      maxSessionsPerDay: 2,
      preferenceSource: 'target_explicit',
    },
    scheduleExplanation: {
      preferenceMatch: 'exact_preferred',
      summary: 'Placed in the preferred morning window.',
      appliedConstraints: ['sleep protected', 'class blocks avoided'],
      preferenceSource: 'target_explicit',
    },
  } as unknown as DistributionDraftOutput;
}

function createOps(drafts: DistributionDraftOutput[], revisionId: string) {
  const ids = drafts.map((_, i) => makeDeterministicTaskId(revisionId, i));
  const validTargets = new Set(TARGET_IDS);
  return drafts.map((draft, i) => {
    const deps = Array.isArray(draft.dependencyIndex)
      ? draft.dependencyIndex.filter((d) => Number.isInteger(d) && d >= 0 && d < ids.length && d !== i).map((d) => ids[d])
      : undefined;
    const data = buildTaskDocPayloadFromDraft({
      ownerId: UID,
      draft,
      validTargetIds: validTargets,
      resolvedDependsOnTaskIds: deps,
      scheduleRevision: 2,
    });
    const check = validateTaskDocForFirestoreRules({ taskId: ids[i], data, expectedOwnerId: UID, validTargetIds: validTargets });
    assert.equal(check.valid, true, `server rules mirror rejected draft ${i}: ${check.errors.join(' ')}`);
    return {
      kind: 'create' as const,
      collection: 'tasks',
      docId: ids[i],
      relPath: `users/${UID}/tasks/${ids[i]}`,
      data,
      ruleLookups: computeTaskCreateRuleLookups(String(data.targetId || 'general')),
      withCreatedAt: true,
      withUpdatedAt: true,
    };
  });
}

/** Commits like apply does; on a denied batch, retries each write alone to name the culprit. */
async function commitLikeApply(ops: ReturnType<typeof createOps>) {
  const client = emulatorClient();
  const user = { uid: UID, emailVerified: true, idToken: emulatorIdToken(UID) };
  const failures: string[] = [];
  for (const batch of chunkBatchOpsByLookupBudget(ops, FIRESTORE_SAFE_BATCH_LOOKUPS, 400)) {
    try {
      await client.commitBatch(user as never, batch as never);
    } catch (batchErr) {
      const single: string[] = [];
      for (const op of batch) {
        try {
          await client.commitBatch(user as never, [op] as never);
        } catch (err) {
          single.push(`${op.docId} keys=[${Object.keys(op.data).sort().join(',')}] rules said: ${lastDeniedBody}`);
          void err;
          break;
        }
      }
      failures.push(
        `batch of ${batch.length} (${batch.reduce((s, o) => s + o.ruleLookups, 0)} lookups) denied: ${(batchErr as Error).message.slice(0, 160)}; ` +
          (single.length ? `alone, these fail: ${single.join(' | ')}` : 'every write succeeds alone')
      );
    }
  }
  return failures;
}

before(async () => {
  if (skip) return;
  const { host, port } = firestoreEmulatorAddress();
  env = await initializeTestEnvironment({
    projectId: EMULATOR_PROJECT_ID,
    firestore: { host, port, rules: fs.readFileSync(rulesPath, 'utf8') },
  });
});

after(async () => {
  if (env) await env.cleanup();
});

beforeEach(async () => {
  if (skip) return;
  const seededAt = new Date('2026-12-01T00:00:00.000Z');
  const seed = async (relPath: string, fields: Record<string, unknown>) => {
    const res = await restWrite(relPath, fields, { token: 'owner' });
    assert.equal(res.ok, true, `seeding ${relPath}: ${await res.text()}`);
  };
  await seed(`users/${UID}`, { uid: UID, displayName: 'Test user', createdAt: seededAt, updatedAt: seededAt });
  for (const id of TARGET_IDS) await seed(`users/${UID}/targets/${id}`, { ownerId: UID, title: id, createdAt: seededAt });
});

test('apply writes of an engine-generated manual week pass firestore.rules', { skip }, async () => {
  const result = runDeterministicDistribution(manualRequest());
  assert.ok(result.tasks.length >= 8, `expected a multi-batch plan, got ${result.tasks.length} sessions`);
  const failures = await commitLikeApply(createOps(result.tasks, 'drev_engine'));
  assert.deepEqual(failures, []);
});

test('apply writes of daily habit sessions at a fixed time pass firestore.rules', { skip }, async () => {
  const request = manualRequest();
  request.targets = [
    {
      id: 'tgt_skill',
      title: 'Edit video daily',
      category: 'skills',
      unitLabel: 'days',
      totalUnits: 120,
      completedUnits: 0,
      priority: 'high',
      startDate: DATES[0],
      schedulingPreferences: applyDailyHabitGoal(undefined, { startDate: DATES[0], goalDays: 120, sessionMinutes: 60, dailyTime: '21:00' }),
    },
  ];
  const result = runDeterministicDistribution(request);
  assert.equal(result.tasks.length, DATES.length, 'one habit session per day');
  assert.ok(result.tasks.every((task) => task.scheduledTime === '21:00'));
  assert.deepEqual(await commitLikeApply(createOps(result.tasks, 'drev_habit')), []);
});

test('control: a minimal task through the same REST path passes firestore.rules', { skip }, async () => {
  const draft = { workKey: 'min', targetId: 'tgt_read', dayDate: DATES[0], title: 'Read', category: 'reading', plannedUnits: 1, unitLabel: 'pages', estimatedMinutes: 30, timeBlock: 'morning', aiRationale: '' } as unknown as DistributionDraftOutput;
  const failures = await commitLikeApply(createOps([draft], 'drev_min'));
  assert.deepEqual(failures, []);
});

test('apply writes with every optional task field pass firestore.rules', { skip }, async () => {
  const drafts = Array.from({ length: 12 }, (_, i) => richDraft(i));
  const failures = await commitLikeApply(createOps(drafts, 'drev_rich'));
  assert.deepEqual(failures, []);
});


test('the owner can complete and reschedule a fully detailed scheduled task', { skip }, async () => {
  const ops = createOps([richDraft(0)], 'drev_update');
  assert.deepEqual(await commitLikeApply(ops), []);
  const token = emulatorIdToken(UID);
  const done = await restWrite(ops[0].relPath, { isDone: true, completedUnits: 20, status: 'done' }, { token, mask: true, transformUpdatedAt: true });
  assert.equal(done.ok, true, `complete: ${await done.text()}`);
  const moved = await restWrite(ops[0].relPath, { dayDate: DATES[3], monthKey: '2026-12', scheduledTime: '18:00', timeBlock: 'evening' }, { token, mask: true, transformUpdatedAt: true });
  assert.equal(moved.ok, true, `reschedule: ${await moved.text()}`);
  const forged = await restWrite(ops[0].relPath, { ownerId: 'u2' }, { token, mask: true, transformUpdatedAt: true });
  assert.equal(forged.ok, false, 'changing the owner must be refused');
});

test('the leaner task rules still refuse shadow fields, foreign owners and bad nested keys', { skip }, async () => {
  const [op] = createOps([richDraft(1)], 'drev_guard');
  const client = emulatorClient();
  const user = { uid: UID, emailVerified: true, idToken: emulatorIdToken(UID) };
  const attempt = (data: Record<string, unknown>, id: string) =>
    client.commitBatch(user as never, [{ ...op, docId: id, relPath: `users/${UID}/tasks/${id}`, data }] as never).then(() => 'ok', () => 'denied');
  assert.equal(await attempt({ ...op.data, isAdmin: true }, 'guard_shadow'), 'denied');
  assert.equal(await attempt({ ...op.data, ownerId: 'u2' }, 'guard_owner'), 'denied');
  assert.equal(await attempt({ ...op.data, schedulingPreferences: { evil: 'x' } }, 'guard_prefs'), 'denied');
  assert.equal(await attempt({ ...op.data, scheduleExplanation: { summary: 'x'.repeat(401) } }, 'guard_expl'), 'denied');
  assert.equal(await attempt({ ...op.data, priority: 'urgent' }, 'guard_enum'), 'denied');
  assert.equal(await attempt({ ...op.data, estimatedMinutes: 721 }, 'guard_range'), 'denied');
  assert.equal(await attempt({ ...op.data, targetId: 'tgt_missing' }, 'guard_target'), 'denied');
  assert.equal(await attempt(op.data, 'guard_ok'), 'ok');
});

