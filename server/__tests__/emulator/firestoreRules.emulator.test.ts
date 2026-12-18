import fs from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestContext,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
} from 'firebase/firestore';
import { EMULATOR_PROJECT_ID, firestoreEmulatorAddress, isFirestoreEmulatorConfigured } from '../support/firestoreEmulator.ts';
import { applyDailyHabitGoal } from '../../../shared/dailyHabitGoal.ts';

// Executes firestore.rules in the Firestore emulator: the "Dirty Dozen"
// payloads from security_spec.md (all denied), positive controls that prove
// the app's real writes are still allowed (so a denial means the rule, not a
// broken payload), and the server-only notification records that browsers
// must never read or write. Runs only in the emulator CI job.

const skip = !isFirestoreEmulatorConfigured() && 'needs the Firestore emulator (FIRESTORE_EMULATOR_HOST)';
const rulesPath = new URL('../../../firestore.rules', import.meta.url);

let env: RulesTestEnvironment;

const owner = () => env.authenticatedContext('u1', { email_verified: true });
const unverifiedOwner = () => env.authenticatedContext('u1', { email_verified: false });
const otherUser = () => env.authenticatedContext('u2', { email_verified: true });
const anonymous = () => env.unauthenticatedContext();
const db = (context: RulesTestContext) => context.firestore();

/** The profile the app creates on first sign-in (useWorkspaceData ensureUserProfile). */
function newProfile(uid: string) {
  return {
    uid,
    displayName: 'Test user',
    dailyCapacityMinutes: 240,
    weekendCapacityMinutes: 300,
    availabilityMode: 'focus_budget',
    activeMonth: '2026-12',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

/** A minimal monthly target the rules accept. */
function newTarget(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: 'u1',
    monthKey: '2026-12',
    title: 'Read two books',
    category: 'reading',
    unitLabel: 'pages',
    totalUnits: 400,
    completedUnits: 0,
    priority: 'high',
    paused: false,
    notes: '',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

const seededAt = Timestamp.fromDate(new Date('2026-12-01T00:00:00.000Z'));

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
  await env.withSecurityRulesDisabled(async (context) => {
    const admin = db(context);
    const profile = { ...newProfile('u1'), createdAt: seededAt, updatedAt: seededAt };
    await setDoc(doc(admin, 'users/u1'), profile);
    await setDoc(doc(admin, 'users/u2'), { ...profile, uid: 'u2' });
    await setDoc(doc(admin, 'users/u1/targets/t1'), { ...newTarget(), createdAt: seededAt, updatedAt: seededAt });
    await setDoc(doc(admin, 'users/u1/notionMappings/m1'), { ownerId: 'u1', createdAt: seededAt, updatedAt: seededAt });
    await setDoc(doc(admin, 'users/u1/placeAlarms/pa1'), { userId: 'u1', createdAt: seededAt, updatedAt: seededAt });
    await setDoc(doc(admin, 'users/u1/scheduleRevisions/rev1'), { ownerId: 'u1', createdAt: seededAt });
    await setDoc(doc(admin, 'users/u1/notificationQueue/ntf_job'), {
      ownerId: 'u1',
      taskId: 'k1',
      type: 'task_starting',
      idempotencyKey: 'u1::k1::rev1::task_starting::2026-12-17::09:00',
      scheduleRevision: 1,
      triggerAtIso: '2026-12-17T09:00:00.000Z',
      status: 'scheduled',
      attempts: 0,
      createdAt: seededAt,
      updatedAt: seededAt,
    });
    await setDoc(
      doc(admin, 'users/u1/notificationQueue/ntf_job/deliveryCycles/cycle-1/attempts/sub_a'),
      { state: 'delivered', attemptNumber: 1 }
    );
    await setDoc(doc(admin, 'users/u1/notificationDispatchContext/current'), { ownerId: 'u1' });
  });
});

// Positive controls: the app's own writes must keep working.

test('owner can create their profile on first sign-in', { skip }, async () => {
  await assertSucceeds(setDoc(doc(db(env.authenticatedContext('u3', { email_verified: true })), 'users/u3'), newProfile('u3')));
});

test('owner can create, read and log progress on a target', { skip }, async () => {
  const store = db(owner());
  await assertSucceeds(setDoc(doc(store, 'users/u1/targets/t2'), newTarget()));
  await assertSucceeds(getDoc(doc(store, 'users/u1/targets/t1')));
  await assertSucceeds(updateDoc(doc(store, 'users/u1/targets/t1'), { completedUnits: 25, updatedAt: serverTimestamp() }));
});

test('owner can change their language to Bangla', { skip }, async () => {
  await assertSucceeds(updateDoc(doc(db(owner()), 'users/u1'), { preferredLanguage: 'bn', updatedAt: serverTimestamp() }));
});

test('owner can read and delete their notification queue documents (schedule reset)', { skip }, async () => {
  const store = db(owner());
  await assertSucceeds(getDoc(doc(store, 'users/u1/notificationQueue/ntf_job')));
  await assertSucceeds(deleteDoc(doc(store, 'users/u1/notificationQueue/ntf_job')));
});

test('owner can save a daily habit target and later change its goal', { skip }, async () => {
  const ref = doc(db(owner()), 'users/u1/targets/habit_video');
  const habit = (goalDays: number, dailyTime?: string) =>
    applyDailyHabitGoal(undefined, { startDate: '2026-12-21', goalDays, sessionMinutes: 60, ...(dailyTime ? { dailyTime } : {}) });
  await assertSucceeds(
    setDoc(ref, newTarget({ title: 'Edit video daily', category: 'skills', unitLabel: 'days', totalUnits: 120, startDate: '2026-12-21', schedulingPreferences: habit(120, '21:00') }))
  );
  await assertSucceeds(
    updateDoc(ref, { totalUnits: 150, schedulingPreferences: habit(150), updatedAt: serverTimestamp() })
  );
  await assertFails(
    updateDoc(ref, { schedulingPreferences: { ...habit(150), goalDays: 150 }, updatedAt: serverTimestamp() })
  );
});

const everyPreference = {
  workFrequency: 'daily',
  selectedDays: [],
  specificDates: [],
  completionUrgency: 'must_finish_before_deadline',
  deadlineDate: '2027-04-19',
  mustHappenDaily: true,
  cannotSkipConsecutiveDays: true,
  preferredTimeWindows: ['custom_range', 'evening'],
  customTimeRange: { startHHMM: '21:00', endHHMM: '22:00' },
  timeFlexibility: 'fixed_time',
  excludedDays: [],
  mustHappenBeforeTargetId: 't1',
  mustHappenAfterTargetId: '',
  minSessionMinutes: 60,
  maxSessionMinutes: 60,
  requiredBreakMinutes: 10,
  maxSessionsPerDay: 1,
  customInstructions: 'Edit in the evening, after classes.',
  preferenceSource: 'target_explicit',
};

test('a target using every scheduling preference and every optional field can be created and edited', { skip }, async () => {
  const ref = doc(db(owner()), 'users/u1/targets/full_prefs');
  await assertSucceeds(
    setDoc(
      ref,
      newTarget({
        description: 'Long description',
        environmentCategoryId: 'env_skills',
        subcategoryId: 'sub_video',
        subcategory: 'Video',
        startDate: '2026-12-21',
        dueDate: '2027-04-19',
        energyRequirement: 'deep_focus',
        difficultyLevel: 'challenging',
        requiresPractice: true,
        practiceCompleted: false,
        requiresRepeatedAttempts: true,
        requiresRevision: false,
        hasAssignment: true,
        assignmentCompleted: false,
        assignmentDeadline: '2027-01-15',
        learningStrategy: 'Edit one short daily',
        selectedDays: [],
        additionalContext: 'Evenings are free',
        schedulingPreferences: everyPreference,
        carriedOverFromMonth: '2026-11',
        carriedOverTargetId: 't1',
        remainingUnitsAtRollover: 80,
      })
    )
  );
  await assertSucceeds(
    updateDoc(ref, {
      schedulingPreferences: { ...everyPreference, customTimeRange: { startHHMM: '06:30', endHHMM: '07:30' } },
      updatedAt: serverTimestamp(),
    })
  );
});

test('a daily habit target saved from the full form (every target field) can be created and edited', { skip }, async () => {
  const ref = doc(db(owner()), 'users/u1/targets/habit_full_form');
  const habit = (goalDays: number) =>
    applyDailyHabitGoal({ preferenceSource: 'target_explicit', completionUrgency: 'gradual' }, { startDate: '2026-12-21', goalDays, sessionMinutes: 60, dailyTime: '21:00' });
  await assertSucceeds(
    setDoc(
      ref,
      newTarget({
        title: 'Edit video daily', category: 'skills', unitLabel: 'days', totalUnits: 120,
        description: '', environmentCategoryId: 'env_skills', subcategoryId: 'sub_video', subcategory: 'Video',
        startDate: '2026-12-21', dueDate: '', energyRequirement: 'moderate_focus', difficultyLevel: 'moderate',
        requiresPractice: false, practiceCompleted: false, requiresRepeatedAttempts: false, requiresRevision: false,
        hasAssignment: false, assignmentCompleted: false, assignmentDeadline: '', learningStrategy: '',
        selectedDays: [], additionalContext: '', schedulingPreferences: habit(120),
      })
    )
  );
  await assertSucceeds(updateDoc(ref, { totalUnits: 90, schedulingPreferences: habit(90), updatedAt: serverTimestamp() }));
});

test('target preferences still refuse unknown keys, bad choices and out-of-range values', { skip }, async () => {
  const create = (schedulingPreferences: Record<string, unknown>, id: string) =>
    setDoc(doc(db(owner()), `users/u1/targets/${id}`), newTarget({ schedulingPreferences }));
  await assertFails(create({ ...everyPreference, isAdmin: true }, 'bad_key'));
  await assertFails(create({ workFrequency: 'hourly' }, 'bad_frequency'));
  await assertFails(create({ timeFlexibility: 'whenever' }, 'bad_flex'));
  await assertFails(create({ deadlineDate: '19-04-2027' }, 'bad_deadline'));
  await assertFails(create({ customTimeRange: { startHHMM: '21:00' } }, 'bad_range'));
  await assertFails(create({ customTimeRange: { startHHMM: '21:00', endHHMM: '22:00', tz: 'x' } }, 'bad_range_key'));
  await assertFails(create({ minSessionMinutes: 2 }, 'bad_min'));
  await assertFails(create({ maxSessionsPerDay: 13 }, 'bad_per_day'));
  await assertFails(create({ mustHappenDaily: 'yes' }, 'bad_bool'));
  await assertFails(create({ preferredTimeWindows: ['midnight'] }, 'bad_window'));
  await assertFails(create({ selectedDays: [9] }, 'bad_day'));
  await assertFails(create({ customInstructions: 'x'.repeat(401) }, 'bad_note'));
  await assertFails(setDoc(doc(db(owner()), 'users/u1/targets/bad_month'), newTarget({ monthKey: '2026-1' })));
  await assertFails(setDoc(doc(db(owner()), 'users/u1/targets/bad_start'), newTarget({ startDate: '2026/12/21' })));
  await assertFails(setDoc(doc(db(owner()), 'users/u1/targets/bad_paused'), newTarget({ paused: 'no' })));
  await assertSucceeds(create({ workFrequency: 'daily', mustHappenDaily: true }, 'ok_control'));
});

// The "Dirty Dozen" (security_spec.md section 2) and later additions.

test('1. unauthenticated read is denied', { skip }, async () => {
  await assertFails(getDoc(doc(db(anonymous()), 'users/u1/targets/t1')));
});

test('2. cross-user target read is denied', { skip }, async () => {
  await assertFails(getDoc(doc(db(otherUser()), 'users/u1/targets/t1')));
});

test('3. cross-user list is denied', { skip }, async () => {
  await assertFails(getDocs(collection(db(otherUser()), 'users/u1/notionOutbox')));
  await assertFails(getDocs(collection(db(otherUser()), 'users/u1/tasks')));
});

test('4. creating a target owned by someone else is denied', { skip }, async () => {
  await assertFails(setDoc(doc(db(owner()), 'users/u1/targets/t2'), newTarget({ ownerId: 'u2' })));
});

test('5. shadow field injection is denied', { skip }, async () => {
  await assertFails(setDoc(doc(db(owner()), 'users/u1/targets/t2'), newTarget({ isAdmin: true })));
  await assertFails(setDoc(doc(db(owner()), 'users/u1/integrations/notion'), { ownerId: 'u1', rawAccessToken: 'ntn_leak' }));
});

test('6. poisoned document ids are denied', { skip }, async () => {
  await assertFails(setDoc(doc(db(owner()), 'users/u1/targets/bad$id!'), newTarget()));
  await assertFails(setDoc(doc(db(owner()), `users/u1/targets/${'x'.repeat(129)}`), newTarget()));
});

test('7. writes without a verified email are denied', { skip }, async () => {
  await assertFails(setDoc(doc(db(unverifiedOwner()), 'users/u1/targets/t2'), newTarget()));
  await assertFails(setDoc(doc(db(unverifiedOwner()), 'users/u1/notionSecrets/default'), { ownerId: 'u1' }));
});

test('8. forged timestamps are denied', { skip }, async () => {
  await assertFails(setDoc(doc(db(owner()), 'users/u1/targets/t2'), newTarget({ createdAt: seededAt })));
});

test('9. a task for a missing target is denied', { skip }, async () => {
  await assertFails(
    setDoc(doc(db(owner()), 'users/u1/tasks/k1'), { ownerId: 'u1', targetId: 'missingTarget', createdAt: serverTimestamp(), updatedAt: serverTimestamp() })
  );
});

test('10. changing an owner on update is denied', { skip }, async () => {
  await assertFails(updateDoc(doc(db(owner()), 'users/u1/targets/t1'), { ownerId: 'u2', updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(doc(db(owner()), 'users/u1/notionMappings/m1'), { ownerId: 'u2', updatedAt: serverTimestamp() }));
});

test('11. out-of-range values on update are denied', { skip }, async () => {
  await assertFails(updateDoc(doc(db(owner()), 'users/u1/targets/t1'), { totalUnits: -10, updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(doc(db(owner()), 'users/u1'), { preferredLanguage: 'fr', updatedAt: serverTimestamp() }));
});

test('12. collections outside the rules are denied', { skip }, async () => {
  await assertFails(getDoc(doc(db(owner()), 'unknownCollection/doc1')));
  await assertFails(setDoc(doc(db(owner()), 'unknownCollection/doc1'), { a: 1 }));
});

test('13. cross-user place alarm read is denied', { skip }, async () => {
  await assertFails(getDoc(doc(db(otherUser()), 'users/u1/placeAlarms/pa1')));
});

test('18. cross-user schedule revision delete is denied', { skip }, async () => {
  await assertFails(deleteDoc(doc(db(otherUser()), 'users/u1/scheduleRevisions/rev1')));
});

test('profiles can never be deleted or listed by clients', { skip }, async () => {
  await assertFails(deleteDoc(doc(db(owner()), 'users/u1')));
  await assertFails(getDocs(collection(db(owner()), 'users')));
});

// Server-only notification records.

test('browsers cannot read or write the per-device delivery ledger', { skip }, async () => {
  const path = 'users/u1/notificationQueue/ntf_job/deliveryCycles/cycle-1/attempts/sub_a';
  await assertFails(getDoc(doc(db(owner()), path)));
  await assertFails(setDoc(doc(db(owner()), path), { state: 'pending', attemptNumber: 0 }));
  await assertFails(deleteDoc(doc(db(owner()), path)));
  await assertFails(getDocs(collection(db(owner()), 'users/u1/notificationQueue/ntf_job/deliveryCycles')));
});

test('browsers cannot set dispatch lease or delivery-cycle fields on a queue document', { skip }, async () => {
  const ref = doc(db(owner()), 'users/u1/notificationQueue/ntf_job');
  for (const field of ['dispatchLeaseToken', 'dispatchCycleId', 'dispatchGeneration', 'ledgerDispatchCycleId']) {
    await assertFails(updateDoc(ref, { [field]: 'forged', updatedAt: serverTimestamp() }));
  }
});

test('browsers cannot read the server dispatch context', { skip }, async () => {
  await assertFails(getDoc(doc(db(owner()), 'users/u1/notificationDispatchContext/current')));
});



test('diagnose: preference rule styles against the expression limit', { skip }, async () => {
  const { host, port } = firestoreEmulatorAddress();
  const base = fs.readFileSync(rulesPath, 'utf8').replace(/\r\n/g, '\n');
  const sub = (rules: string, from: string, to: string, all = false) => {
    if (!rules.includes(from)) throw new Error(`variant anchor missing: ${from.slice(0, 50)}`);
    return all ? rules.split(from).join(to) : rules.replace(from, () => to);
  };
  const numberFields: Array<[string, number, number]> = [
    ['minSessionMinutes', 5, 360], ['maxSessionMinutes', 5, 720], ['requiredBreakMinutes', 0, 120], ['maxSessionsPerDay', 1, 12],
  ];
  const helperFn = (withLet: boolean) =>
    withLet
      ? '    function inRange(v, lo, hi) {\n      let x = v;\n      return x == null || (x is number && x >= lo && x <= hi);\n    }\n'
      : '    function inRange(v, lo, hi) {\n      return v == null || (v is number && v >= lo && v <= hi);\n    }\n';
  const useHelper = (withLet: boolean) => (rules: string) => {
    let out = rules;
    for (const [k, lo, hi] of numberFields) {
      out = sub(out, `(sp.get('${k}', null) == null || (sp.${k} is number && sp.${k} >= ${lo} && sp.${k} <= ${hi}))`, `inRange(sp.get('${k}', null), ${lo}, ${hi})`);
    }
    return sub(out, '    function isValidSchedulingPreferences(sp) {\n', helperFn(withLet) + '    function isValidSchedulingPreferences(sp) {\n');
  };
  const letInside = (rules: string) =>
    sub(rules, '    function isValidSchedulingPreferences(sp) {\n      return sp is map &&', '    function isValidSchedulingPreferences(spIn) {\n      let sp = spIn;\n      return sp is map &&');
  const wrapper = (rules: string) => {
    const out = sub(
      rules,
      "(request.resource.data.get('schedulingPreferences', null) == null || isValidSchedulingPreferences(request.resource.data.schedulingPreferences))",
      "prefsOk(request.resource.data.get('schedulingPreferences', null))",
      true
    );
    return sub(out, '    function isValidSchedulingPreferences(', '    function prefsOk(p) {\n      let sp = p;\n      return sp == null || isValidSchedulingPreferences(sp);\n    }\n\n    function isValidSchedulingPreferences(');
  };
  const pad = (n: number) => (rules: string) =>
    sub(rules, '          incoming().createdAt == request.time &&\n', '          ' + Array.from({ length: n }, () => 'true').join(' && ') + ' &&\n          incoming().createdAt == request.time &&\n');
  const chain = (...fns: Array<(r: string) => string>) => (r: string) => fns.reduce((acc, fn) => fn(acc), r);
  const variants: Array<[string, (rules: string) => string]> = [
    ['current', (r) => r],
    ['helper', useHelper(false)],
    ['helper+let', useHelper(true)],
    ['let inside', letInside],
    ['wrapper', wrapper],
    ['let inside+helper+let', chain(letInside, useHelper(true))],
    ['wrapper+let inside+helper+let', chain(wrapper, letInside, useHelper(true))],
    ['current pad25', pad(25)],
    ['current pad50', pad(50)],
    ['current pad100', pad(100)],
    ['current pad200', pad(200)],
  ];
  const full = {
    description: '', environmentCategoryId: 'env_skills', subcategoryId: 'sub_video', subcategory: 'Video',
    startDate: '2026-12-21', dueDate: '', energyRequirement: 'moderate_focus', difficultyLevel: 'moderate',
    requiresPractice: false, practiceCompleted: false, requiresRepeatedAttempts: false, requiresRevision: false,
    hasAssignment: false, assignmentCompleted: false, assignmentDeadline: '', learningStrategy: '',
    selectedDays: [], additionalContext: '',
  };
  const habit = applyDailyHabitGoal({ preferenceSource: 'target_explicit', completionUrgency: 'gradual' }, { startDate: '2026-12-21', goalDays: 120, sessionMinutes: 60, dailyTime: '21:00' });
  const docs: Array<[string, Record<string, unknown>]> = [
    ['minimal', newTarget()],
    ['form+habit', newTarget({ ...full, schedulingPreferences: habit })],
    ['form+every', newTarget({ ...full, schedulingPreferences: everyPreference })],
    ['bad-minutes', newTarget({ schedulingPreferences: { minSessionMinutes: 2 } })],
  ];
  let v = 0;
  for (const [name, make] of variants) {
    let rules: string;
    try {
      rules = make(base);
    } catch (e) {
      console.log(`DIAG ${name.padEnd(34)} build failed: ${(e as Error).message}`);
      continue;
    }
    const projectId = `demo-sty-${process.pid}-${v++}`;
    let varEnv;
    try {
      varEnv = await initializeTestEnvironment({ projectId, firestore: { host, port, rules } });
    } catch (e) {
      console.log(`DIAG ${name.padEnd(34)} rules rejected: ${String((e as Error).message).slice(0, 160)}`);
      continue;
    }
    await varEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users/u1'), { uid: 'u1', createdAt: seededAt, updatedAt: seededAt });
    });
    const store = varEnv.authenticatedContext('u1', { email_verified: true }).firestore();
    const results: string[] = [];
    let i = 0;
    for (const [label, data] of docs) {
      let outcome = 'ok';
      await setDoc(doc(store, `users/u1/targets/sty_${i++}`), data).catch((e) => {
        outcome = /maximum of 1000/.test(String(e?.message)) ? 'LIMIT' : 'denied';
      });
      results.push(`${label}=${outcome}`);
    }
    console.log(`DIAG ${name.padEnd(34)} ${results.join('  ')}`);
    await varEnv.cleanup();
  }
});
