import assert from 'node:assert/strict';
import test from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import {
  createDefaultDistributionPersistence,
  DurableDistributionJobStore,
  InProcessDistributionLockManager,
  FirestoreDistributionJobStore,
  FirestoreDistributionLockManager,
  ProductionDistributionFirestoreClient,
} from '../schedulePersistence.ts';

test('Default persistence factory: injected Admin Firestore selects shared job store, distributed lock, and Admin client', () => {
  // The constructors retain this injected reference; no Firestore operations are needed here.
  const adminDb = {} as Firestore;
  const persistence = createDefaultDistributionPersistence({ adminDb });

  assert.ok(persistence.store instanceof FirestoreDistributionJobStore);
  assert.ok(persistence.lockManager instanceof FirestoreDistributionLockManager);
  assert.ok(persistence.client instanceof ProductionDistributionFirestoreClient);

  assert.equal(persistence.store.db, adminDb);
  assert.equal(persistence.lockManager.scope, 'distributed_firestore');
  assert.equal(
    persistence.store.getDiagnostics()?.storageScope,
    'firestore_admin'
  );
  assert.equal(
    persistence.store.getDiagnostics()?.multiInstanceShared,
    true
  );
  assert.equal(
    persistence.store.getDiagnostics()?.singleInstanceRequired,
    false
  );
});

test('Default persistence factory: without Firebase Admin configuration selects local store, in-process lock, and user-token client', () => {
  const envKeys = [
    'FIREBASE_SERVICE_ACCOUNT_JSON',
    'PACEFLOW_FIRESTORE_ADMIN_ADC',
    'PACEFLOW_DISTRIBUTION_JOBS_DIR',
    'NODE_ENV',
  ] as const;
  const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));

  try {
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.PACEFLOW_FIRESTORE_ADMIN_ADC;
    delete process.env.PACEFLOW_DISTRIBUTION_JOBS_DIR;
    process.env.NODE_ENV = 'test';

    const persistence = createDefaultDistributionPersistence();

    assert.ok(persistence.store instanceof DurableDistributionJobStore);
    assert.ok(persistence.lockManager instanceof InProcessDistributionLockManager);
    assert.ok(persistence.client instanceof ProductionDistributionFirestoreClient);

    const diagnostics = persistence.store.getDiagnostics();
    assert.equal(diagnostics?.storageScope, 'ephemeral_tmp');
    assert.equal(diagnostics?.isEphemeralStorage, true);
    assert.equal(diagnostics?.multiInstanceShared, false);
    assert.equal(diagnostics?.singleInstanceRequired, true);
    assert.equal(persistence.lockManager.scope, 'single_instance');
    assert.equal(persistence.client.usesUserTokenRules(), true);
  } finally {
    for (const key of envKeys) {
      const previous = previousEnv.get(key);
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
  }
});
