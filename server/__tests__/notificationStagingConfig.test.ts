import assert from 'node:assert/strict';
import test from 'node:test';
import { readNotificationStagingConfig } from '../notifications/staging/notificationStagingConfig.ts';

const baseEnv = {
  PACEFLOW_NOTIFICATION_STAGING_ACK: 'I_CONFIRM_DISPOSABLE_STAGING_ONLY',
  PACEFLOW_NOTIFICATION_STAGING_PROJECT_ID: 'paceflow-disposable-staging',
  PACEFLOW_NOTIFICATION_STAGING_DATABASE_ID: '(default)',
  PACEFLOW_NOTIFICATION_STAGING_UID: 'fresh_test_uid',
  PACEFLOW_NOTIFICATION_STAGING_RUN_ID: 'run_20261215',
};

const appProjectId = 'paceflow-production-project';

test('accepts valid prepare configuration without requiring a worker ID', () => {
  assert.deepEqual(
    readNotificationStagingConfig(baseEnv, 'prepare', appProjectId),
    {
      projectId: 'paceflow-disposable-staging',
      databaseId: '(default)',
      uid: 'fresh_test_uid',
      runId: 'run_20261215',
    }
  );
});

test('accepts only the two explicitly supported worker IDs', () => {
  for (const workerId of ['worker-a', 'worker-b']) {
    assert.equal(
      readNotificationStagingConfig(
        { ...baseEnv, PACEFLOW_NOTIFICATION_STAGING_WORKER_ID: workerId },
        'worker',
        appProjectId
      ).workerId,
      workerId
    );
  }
  assert.throws(
    () => readNotificationStagingConfig(
      { ...baseEnv, PACEFLOW_NOTIFICATION_STAGING_WORKER_ID: 'worker-c' },
      'worker',
      appProjectId
    ),
    /Worker ID must be exactly/
  );
});

test('requires the explicit disposable-staging acknowledgement', () => {
  assert.throws(
    () => readNotificationStagingConfig(
      { ...baseEnv, PACEFLOW_NOTIFICATION_STAGING_ACK: undefined },
      'prepare',
      appProjectId
    ),
    /Refusing to run/
  );
  assert.throws(
    () => readNotificationStagingConfig(
      { ...baseEnv, PACEFLOW_NOTIFICATION_STAGING_ACK: 'yes' },
      'prepare',
      appProjectId
    ),
    /Refusing to run/
  );
});

test('refuses production mode', () => {
  assert.throws(
    () => readNotificationStagingConfig({ ...baseEnv, NODE_ENV: 'production' }, 'prepare', appProjectId),
    /outside NODE_ENV=production/
  );
});

test('refuses the configured application project', () => {
  assert.throws(
    () => readNotificationStagingConfig(
      { ...baseEnv, PACEFLOW_NOTIFICATION_STAGING_PROJECT_ID: appProjectId },
      'prepare',
      appProjectId
    ),
    /must differ/
  );
});

test('validates UID and run ID formats', () => {
  assert.throws(
    () => readNotificationStagingConfig({ ...baseEnv, PACEFLOW_NOTIFICATION_STAGING_UID: 'bad uid' }, 'prepare', appProjectId),
    /Staging UID/
  );
  assert.throws(
    () => readNotificationStagingConfig({ ...baseEnv, PACEFLOW_NOTIFICATION_STAGING_RUN_ID: 'short' }, 'prepare', appProjectId),
    /Staging run ID/
  );
});

test('requires all database and identity fields', () => {
  for (const key of [
    'PACEFLOW_NOTIFICATION_STAGING_PROJECT_ID',
    'PACEFLOW_NOTIFICATION_STAGING_DATABASE_ID',
    'PACEFLOW_NOTIFICATION_STAGING_UID',
    'PACEFLOW_NOTIFICATION_STAGING_RUN_ID',
  ]) {
    const env = { ...baseEnv, [key]: '   ' };
    assert.throws(
      () => readNotificationStagingConfig(env, 'prepare', appProjectId),
      /Missing required environment variable/
    );
  }
});
