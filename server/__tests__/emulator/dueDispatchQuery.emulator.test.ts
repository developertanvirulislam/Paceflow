import assert from 'node:assert/strict';
import test from 'node:test';
import { createFirestoreStoreForTests } from '../support/fakeFirestoreAdmin.ts';
import { emulatorFirestore, isFirestoreEmulatorConfigured } from '../support/firestoreEmulator.ts';

// The dispatcher's cross-user "what is due now" query, run on the Firestore
// emulator: it must return only reminders still waiting to be sent, so a
// dispatch tick never reads a user's whole reminder history. (The emulator
// does not enforce indexes; firestore.indexes.json declares the one this
// query needs, and the staging run checks it against real Firestore.)

const skip = !isFirestoreEmulatorConfigured() && 'needs the Firestore emulator (FIRESTORE_EMULATOR_HOST)';

test('the due snapshot returns only waiting reminders that are due, across users', { skip }, async () => {
  const db = emulatorFirestore();
  const job = (owner: string, id: string, status: string, triggerAtIso: string) =>
    db.doc(`users/${owner}/notificationQueue/${id}`).set({
      ownerId: owner,
      taskId: `task-${id}`,
      type: 'task_starting',
      idempotencyKey: `${owner}::${id}`,
      scheduleRevision: 1,
      triggerAtIso,
      status,
      attempts: 0,
    });
  await Promise.all([
    job('alice', 'due_scheduled', 'scheduled', '2026-12-18T09:00:00.000Z'),
    job('bob', 'due_snoozed', 'snoozed', '2026-12-18T09:05:00.000Z'),
    job('alice', 'future', 'scheduled', '2026-12-18T11:00:00.000Z'),
    job('alice', 'old_sent', 'sent', '2026-12-17T09:00:00.000Z'),
    job('bob', 'old_cancelled', 'cancelled', '2026-12-17T09:00:00.000Z'),
    job('bob', 'old_failed', 'failed', '2026-12-17T09:00:00.000Z'),
  ]);

  const { store } = createFirestoreStoreForTests(db);
  const snapshot = await store.listDueDispatchSnapshot(new Date('2026-12-18T10:00:00.000Z'));
  assert.deepEqual(snapshot.jobs.map((item) => item.id).sort(), ['due_scheduled', 'due_snoozed']);
});
