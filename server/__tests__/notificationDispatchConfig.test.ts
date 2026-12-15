import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldRunBackgroundNotificationDispatcher } from '../notifications/notificationDispatchConfig.ts';

test('allows background notification dispatch in development', () => {
  assert.equal(shouldRunBackgroundNotificationDispatcher({}, false), true);
});

test('fails closed in production without explicit single-instance acknowledgement', () => {
  assert.equal(shouldRunBackgroundNotificationDispatcher({}, true), false);
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      { PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE: 'false' },
      true
    ),
    false
  );
});

test('allows production dispatch after explicit single-instance acknowledgement', () => {
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      { PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE: 'true' },
      true
    ),
    true
  );
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      {
        PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE: 'true',
        PACEFLOW_MAX_INSTANCES: '1',
        PACEFLOW_MULTI_INSTANCE: 'false',
      },
      true
    ),
    true
  );
});

test('blocks production dispatch when multi-instance mode is enabled', () => {
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      {
        PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE: 'true',
        PACEFLOW_MULTI_INSTANCE: 'true',
      },
      true
    ),
    false
  );
  assert.equal(
    shouldRunBackgroundNotificationDispatcher(
      {
        PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE: 'true',
        PACEFLOW_MAX_INSTANCES: '2',
      },
      true
    ),
    false
  );
});

test('fails closed for invalid configured instance limits', () => {
  for (const maxInstances of ['0', '-1', 'many']) {
    assert.equal(
      shouldRunBackgroundNotificationDispatcher(
        {
          PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE: 'true',
          PACEFLOW_MAX_INSTANCES: maxInstances,
        },
        true
      ),
      false
    );
  }
});
