import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FirestoreDistributionLockManager,
  type DistributionLockLease,
} from '../schedulePersistence.ts';
import type { Firestore } from 'firebase-admin/firestore';

test('Firestore distribution lock preserves monotonic fencing tokens after release', async () => {
  let record: Record<string, unknown> | undefined;
  const lockRef = {
    path: 'users/test-owner/distributionLocks/activeMutation',
    get: async () => ({ exists: Boolean(record), data: () => record }),
  };
  const db = {
    doc: () => lockRef,
    runTransaction: async (callback: (tx: {
      get: (ref: unknown) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
      set: (ref: unknown, value: Record<string, unknown>) => void;
      delete: (ref: unknown) => void;
    }) => Promise<unknown>) => callback({
      get: async () => ({ exists: Boolean(record), data: () => record }),
      set: (_ref, value) => { record = value; },
      delete: () => { record = undefined; },
    }),
  } as unknown as Firestore;

  const manager = new FirestoreDistributionLockManager({
    db,
    instanceId: 'lock-test-instance',
    nowFn: () => Date.parse('2026-12-07T00:00:00.000Z'),
  });
  const params = {
    uid: 'test-owner',
    operation: 'apply' as const,
    jobId: 'job-one',
    revisionId: 'revision-one',
  };

  const first: DistributionLockLease = await manager.acquireLock(params);
  assert.equal(first.fencingToken, 1);
  await manager.releaseLock(first);
  assert.equal(record?.released, true);

  const second = await manager.acquireLock({
    ...params,
    jobId: 'job-two',
    revisionId: 'revision-two',
  });
  assert.equal(second.fencingToken, 2);
});
