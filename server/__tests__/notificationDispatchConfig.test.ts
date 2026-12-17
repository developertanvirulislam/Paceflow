import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PRODUCTION_DISPATCH_STAGING_EVIDENCE,
  shouldRunBackgroundNotificationDispatcher,
} from '../notifications/notificationDispatchConfig.ts';

const singleInstanceWithPersistentCache = {
  PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE: 'true',
  PACEFLOW_NOTIFICATION_RUNTIME_CACHE_PATH: '/mnt/paceflow/notification-runtime.json',
};

/** Stands in for the recorded two-worker staging run, so the other checks are tested alone. */
const STAGING_EVIDENCE = 'fixture: two-worker staging verification';

test('allows background notification dispatch in development', () => {
  assert.equal(shouldRunBackgroundNotificationDispatcher({}, false), true);
});

test('production dispatch stays blocked in code until two-worker staging evidence is recorded', () => {
  assert.equal(PRODUCTION_DISPATCH_STAGING_EVIDENCE, null);
  // Even a fully acknowledged single-instance deployment is refused.
  assert.equal(shouldRunBackgroundNotificationDispatcher(singleInstanceWithPersistentCache, true), false);
  for (const evidence of [null, '', '   ']) {
    assert.equal(
      shouldRunBackgroundNotificationDispatcher(singleInstanceWithPersistentCache, true, evidence),
      false
    );
  }
  // Development and tests are unaffected.
  assert.equal(shouldRunBackgroundNotificationDispatcher(singleInstanceWithPersistentCache, false), true);
});

test('fails closed in production without explicit single-instance and persistent-cache settings', () => {
  assert.equal(shouldRunBackgroundNotificationDispatcher({}, true, STAGING_EVIDENCE), false);
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      { PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE: 'true' },
      true,
      STAGING_EVIDENCE
    ),
    false
  );
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      { PACEFLOW_NOTIFICATION_RUNTIME_CACHE_PATH: '/mnt/paceflow/cache.json' },
      true,
      STAGING_EVIDENCE
    ),
    false
  );
});

test('allows production dispatch after staging evidence and explicit single-instance and persistent-cache acknowledgement', () => {
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(singleInstanceWithPersistentCache, true, STAGING_EVIDENCE),
    true
  );
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      {
        ...singleInstanceWithPersistentCache,
        PACEFLOW_MAX_INSTANCES: '1',
        PACEFLOW_MULTI_INSTANCE: 'false',
      },
      true,
      STAGING_EVIDENCE
    ),
    true
  );
});

test('blocks production dispatch when multi-instance mode is enabled', () => {
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      { ...singleInstanceWithPersistentCache, PACEFLOW_MULTI_INSTANCE: 'true' },
      true,
      STAGING_EVIDENCE
    ),
    false
  );
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      { ...singleInstanceWithPersistentCache, PACEFLOW_MAX_INSTANCES: '2' },
      true,
      STAGING_EVIDENCE
    ),
    false
  );
});

test('fails closed for invalid configured instance limits', () => {
  for (const maxInstances of ['0', '-1', 'many']) {
    assert.equal(
      shouldRunBackgroundNotificationDispatcher(
        { ...singleInstanceWithPersistentCache, PACEFLOW_MAX_INSTANCES: maxInstances },
        true,
        STAGING_EVIDENCE
      ),
      false
    );
  }
});
