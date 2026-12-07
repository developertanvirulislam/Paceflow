import assert from 'node:assert/strict';
import test from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import {
  createDefaultDistributionPersistence,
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
