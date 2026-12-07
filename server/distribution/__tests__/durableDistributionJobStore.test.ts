import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DurableDistributionJobStore,
  type DistributionJobRecord,
} from '../schedulePersistence.ts';

function makeJob(overrides: Partial<DistributionJobRecord> = {}): DistributionJobRecord {
  const now = '2026-12-07T00:00:00.000Z';
  return {
    jobId: 'job_restart_test',
    ownerId: 'owner_restart_test',
    revisionId: 'revision_restart_test',
    status: 'preview_ready',
    distributionMode: 'manual',
    horizon: 'week',
    unlimitedHorizon: false,
    requestSnapshot: {} as unknown as DistributionJobRecord['requestSnapshot'],
    createdAtIso: now,
    updatedAtIso: now,
    ...overrides,
  };
}

function withTempDirectory(run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paceflow-distribution-store-test-'));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('Durable distribution job store restores jobs and reports restart diagnostics', async () => {
  await withTempDirectory(async (dir) => {
    const firstStore = new DurableDistributionJobStore({ dir });
    await firstStore.createJob(makeJob());

    const restartedStore = new DurableDistributionJobStore({ dir });
    const restored = await restartedStore.getJob('owner_restart_test', 'job_restart_test');
    const diagnostics = restartedStore.getDiagnostics();

    assert.equal(restored?.revisionId, 'revision_restart_test');
    assert.equal(restored?.status, 'preview_ready');
    assert.equal(diagnostics.storageScope, 'configured_directory');
    assert.equal(diagnostics.isEphemeralStorage, false);
    assert.equal(diagnostics.restartedWithPersistedJobs, true);
    assert.equal(diagnostics.metaManifestPresentOnBoot, true);
    assert.equal(diagnostics.persistedJobCountOnBoot, 1);
    assert.equal(diagnostics.corruptFilesSkipped, 0);
    assert.equal(diagnostics.writeErrorCount, 0);
  });
});

test('Durable distribution job store persists status updates across restarts', async () => {
  await withTempDirectory(async (dir) => {
    const firstStore = new DurableDistributionJobStore({ dir });
    await firstStore.createJob(makeJob());
    const updated = await firstStore.updateJob('owner_restart_test', 'job_restart_test', {
      status: 'apply_failed',
      error: 'Transient persistence test failure',
    });

    assert.equal(updated?.status, 'apply_failed');

    const restartedStore = new DurableDistributionJobStore({ dir });
    const restored = await restartedStore.getJob('owner_restart_test', 'job_restart_test');
    assert.equal(restored?.status, 'apply_failed');
    assert.equal(restored?.error, 'Transient persistence test failure');
  });
});

test('Durable distribution job store skips corrupt records without losing valid records', async () => {
  await withTempDirectory(async (dir) => {
    const firstStore = new DurableDistributionJobStore({ dir });
    await firstStore.createJob(makeJob());
    fs.writeFileSync(path.join(dir, 'corrupt_record.json'), '{not-json', 'utf8');

    const restartedStore = new DurableDistributionJobStore({ dir });
    const restored = await restartedStore.getJob('owner_restart_test', 'job_restart_test');
    const diagnostics = restartedStore.getDiagnostics();

    assert.equal(restored?.jobId, 'job_restart_test');
    assert.equal(diagnostics.persistedJobCountOnBoot, 1);
    assert.equal(diagnostics.corruptFilesSkipped, 1);
    assert.deepEqual(diagnostics.corruptFileNames, ['corrupt_record.json']);
  });
});

test('Durable distribution job store rejects failed creates without exposing unsaved jobs', async () => {
  const blockedDir = path.join(os.tmpdir(), `paceflow-blocked-store-${process.pid}-${Date.now()}`);
  fs.writeFileSync(blockedDir, 'not a directory', 'utf8');
  try {
    const store = new DurableDistributionJobStore({ dir: blockedDir });
    await assert.rejects(store.createJob(makeJob()));
    assert.equal(await store.getJob('owner_restart_test', 'job_restart_test'), null);
    assert.equal(store.getDiagnostics().writeErrorCount, 2);
  } finally {
    fs.rmSync(blockedDir, { force: true });
  }
});

test('Durable distribution job store restores prior in-memory state when updates cannot be persisted', async () => {
  await withTempDirectory(async (dir) => {
    const store = new DurableDistributionJobStore({ dir });
    await store.createJob(makeJob());

    const movedDir = `${dir}.moved`;
    fs.renameSync(dir, movedDir);
    fs.writeFileSync(dir, 'not a directory', 'utf8');
    try {
      await assert.rejects(
        store.updateJob('owner_restart_test', 'job_restart_test', { status: 'apply_failed' })
      );
      const stillStored = await store.getJob('owner_restart_test', 'job_restart_test');
      assert.equal(stillStored?.status, 'preview_ready');
      assert.equal(store.getDiagnostics().writeErrorCount, 1);
    } finally {
      fs.rmSync(dir, { force: true });
      fs.renameSync(movedDir, dir);
    }
  });
});

