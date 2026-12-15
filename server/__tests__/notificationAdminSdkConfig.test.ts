import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldUseFirebaseAdminFirestore } from '../integrations/notion/notionAuth.ts';

test('uses Firestore Admin SDK when a service account is configured', () => {
  assert.equal(shouldUseFirebaseAdminFirestore({}, true), true);
});

test('uses Firestore Admin SDK when Application Default Credentials are explicitly enabled', () => {
  assert.equal(
    shouldUseFirebaseAdminFirestore({ PACEFLOW_FIRESTORE_ADMIN_ADC: 'true' }, false),
    true
  );
  assert.equal(
    shouldUseFirebaseAdminFirestore({ PACEFLOW_FIRESTORE_ADMIN_ADC: ' TRUE ' }, false),
    true
  );
});

test('keeps Firestore REST persistence when Admin credentials are not configured', () => {
  assert.equal(shouldUseFirebaseAdminFirestore({}, false), false);
  assert.equal(
    shouldUseFirebaseAdminFirestore({ PACEFLOW_FIRESTORE_ADMIN_ADC: 'false' }, false),
    false
  );
});
