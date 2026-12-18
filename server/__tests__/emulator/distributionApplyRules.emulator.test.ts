import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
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

/** Routes the production REST client to the emulator's (default) database. */
function emulatorClient(): ProductionDistributionFirestoreClient {
  const cfg = getFirebaseAppletConfig();
  const { host, port } = firestoreEmulatorAddress();
  const prodDocs = `projects/${cfg.projectId}/databases/${cfg.firestoreDatabaseId}`;
  const emuDocs = `projects/${EMULATOR_PROJECT_ID}/databases/(default)`;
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
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, `users/${UID}`), { uid: UID, displayName: 'Test user', createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    for (const id of TARGET_IDS) {
      await setDoc(doc(db, `users/${UID}/targets/${id}`), { ownerId: UID, title: id, createdAt: serverTimestamp() });
    }
  });
});

test('apply writes of an engine-generated manual week pass firestore.rules', { skip }, async () => {
  const result = runDeterministicDistribution(manualRequest());
  assert.ok(result.tasks.length >= 8, `expected a multi-batch plan, got ${result.tasks.length} sessions`);
  const failures = await commitLikeApply(createOps(result.tasks, 'drev_engine'));
  assert.deepEqual(failures, []);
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
  const owner = env.authenticatedContext(UID, { email_verified: true }).firestore();
  const ref = doc(owner, ops[0].relPath);
  await updateDoc(ref, { isDone: true, completedUnits: 20, status: 'done', updatedAt: serverTimestamp() });
  await updateDoc(ref, { dayDate: DATES[3], monthKey: '2026-12', scheduledTime: '18:00', timeBlock: 'evening', updatedAt: serverTimestamp() });
  const saved = (await getDoc(ref)).data();
  assert.equal(saved?.isDone, true);
  assert.equal(saved?.dayDate, DATES[3]);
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

test('diagnose: which rule expressions evaluate false for a detailed task', { skip }, async () => {
  const { host, port } = firestoreEmulatorAddress();
  const covUrl = `http://${host}:${port}/emulator/v1/projects/${EMULATOR_PROJECT_ID}:ruleCoverage`;
  const snapshot = async () => {
    const json = JSON.parse(await (await fetch(covUrl)).text());
    const out = new Map<string, { line: number; col: number; values: Record<string, number> }>();
    let sample = '';
    const walk = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const o = node as Record<string, unknown>;
      const pos = o.sourcePosition as { line?: number; column?: number } | undefined;
      if (pos?.line && Array.isArray(o.values)) {
        if (!sample) sample = JSON.stringify(o).slice(0, 400);
        const key = `${pos.line}:${pos.column}`;
        const values: Record<string, number> = {};
        for (const v of o.values as Array<Record<string, unknown>>) {
          const label = JSON.stringify(v.value ?? v.boolValue ?? v).slice(0, 40);
          values[label] = (values[label] ?? 0) + Number(v.count ?? 0);
        }
        out.set(key, { line: pos.line, col: pos.column ?? 0, values });
      }
      Object.values(o).forEach(walk);
    };
    walk(json);
    return { out, sample, content: (json.rules?.files?.[0]?.content as string) ?? '' };
  };
  const before = await snapshot();
  console.log(`FALSE sample ${before.sample}`);
  const engine = runDeterministicDistribution(manualRequest()).tasks;
  const [op] = createOps([engine[0]], 'drev_false');
  await emulatorClient()
    .commitBatch({ uid: UID, emailVerified: true, idToken: emulatorIdToken(UID) } as never, [op] as never)
    .catch(() => undefined);
  const afterSnap = await snapshot();
  const lines = afterSnap.content.split('\n');
  for (const [key, entry] of afterSnap.out) {
    const prior = before.out.get(key)?.values ?? {};
    const newFalse = Object.entries(entry.values).filter(([label, count]) => /false/i.test(label) && count > (prior[label] ?? 0));
    if (newFalse.length && entry.line >= 230 && entry.line <= 420) {
      console.log(`FALSE L${key} ${lines[entry.line - 1]?.trim().slice(0, 160)} :: ${JSON.stringify(newFalse)}`);
    }
  }
});
