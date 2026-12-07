// Synthetic Firestore I/O benchmark. This uses an instrumented in-memory Admin SDK
// double: it measures application-level document/query/write operations, not billed
// production Firestore usage or network latency.
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { Firestore } from 'firebase-admin/firestore';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';
import {
  ProductionDistributionFirestoreClient,
  type BatchWriteOperation,
} from './schedulePersistence.ts';

const taskCounts = [100, 500, 1000];
const repetitions = 5;
const batchSize = 400;
const user: AuthenticatedFirebaseUser = {
  uid: 'firestore-io-benchmark-user',
  email: 'benchmark@example.invalid',
  emailVerified: true,
  idToken: 'synthetic-benchmark-token',
};

type Metrics = {
  directDocumentGets: number;
  collectionQueries: number;
  queryDocumentsReturned: number;
  writeOperations: number;
  batchCommits: number;
};

function createInstrumentedFirestore(taskCount: number): {
  db: Firestore;
  metrics: Metrics;
} {
  const docs = new Map<string, Record<string, unknown>>();
  const metrics: Metrics = {
    directDocumentGets: 0,
    collectionQueries: 0,
    queryDocumentsReturned: 0,
    writeOperations: 0,
    batchCommits: 0,
  };

  docs.set(`users/${user.uid}`, {
    uid: user.uid,
    dailyCapacityMinutes: 240,
    weekendCapacityMinutes: 180,
    availabilityMode: 'focus_budget',
  });
  docs.set(`users/${user.uid}/performanceProfiles/default`, { level: 'steady' });

  for (let i = 0; i < taskCount; i += 1) {
    const id = `target-${i + 1}`;
    docs.set(`users/${user.uid}/targets/${id}`, {
      id,
      ownerId: user.uid,
      title: `Synthetic target ${i + 1}`,
      totalUnits: 1,
      completedUnits: 0,
      priority: 'medium',
    });
    const taskId = `task-${i + 1}`;
    docs.set(`users/${user.uid}/tasks/${taskId}`, {
      id: taskId,
      ownerId: user.uid,
      title: `Synthetic existing task ${i + 1}`,
      status: 'pending',
    });
  }

  const makeSnapshot = (path: string) => {
    const data = docs.get(path);
    return {
      id: path.split('/').pop() || '',
      exists: data !== undefined,
      ref: { path, id: path.split('/').pop() || '' },
      data: () => (data ? { ...data } : undefined),
    };
  };

  const makeQuery = (
    collectionPath: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    limitCount = 1000,
    afterId?: string
  ): Record<string, unknown> => ({
    where: (field: string, op: string, value: unknown) =>
      makeQuery(collectionPath, [...filters, { field, op, value }], limitCount, afterId),
    orderBy: () => makeQuery(collectionPath, filters, limitCount, afterId),
    limit: (count: number) => makeQuery(collectionPath, filters, count, afterId),
    startAfter: (snapshot: { id: string }) =>
      makeQuery(collectionPath, filters, limitCount, snapshot.id),
    get: async () => {
      metrics.collectionQueries += 1;
      const prefix = `${collectionPath}/`;
      let matches = [...docs.entries()]
        .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
        .map(([path, data]) => ({ id: path.split('/').pop() || '', data }))
        .filter(({ data }) => filters.every((filter) =>
          filter.op === '==' && data[filter.field] === filter.value
        ))
        .sort((a, b) => a.id.localeCompare(b.id));
      if (afterId) matches = matches.filter((item) => item.id > afterId);
      const selected = matches.slice(0, limitCount);
      metrics.queryDocumentsReturned += selected.length;
      const snapshots = selected.map(({ id, data }) => ({
        id,
        exists: true,
        ref: { path: `${collectionPath}/${id}`, id },
        data: () => ({ ...data }),
      }));
      return {
        docs: snapshots,
        size: snapshots.length,
        empty: snapshots.length === 0,
      };
    },
  });

  const db = {
    doc: (path: string) => ({
      get: async () => {
        metrics.directDocumentGets += 1;
        return makeSnapshot(path);
      },
    }),
    collection: (path: string) => ({
      where: (field: string, op: string, value: unknown) =>
        makeQuery(path, [{ field, op, value }]),
      orderBy: () => makeQuery(path),
      limit: (count: number) => makeQuery(path, [], count),
    }),
    batch: () => {
      const writes: Array<() => void> = [];
      return {
        create: (ref: { path: string }, data: Record<string, unknown>) => {
          writes.push(() => docs.set(ref.path, { ...data }));
        },
        delete: (ref: { path: string }) => {
          writes.push(() => docs.delete(ref.path));
        },
        commit: async () => {
          metrics.batchCommits += 1;
          metrics.writeOperations += writes.length;
          for (const apply of writes) apply();
          return [];
        },
      };
    },
  } as unknown as Firestore;

  return { db, metrics };
}

function makeWriteOperations(count: number): BatchWriteOperation[] {
  return Array.from({ length: count }, (_, index) => {
    const docId = `generated-task-${index + 1}`;
    return {
      kind: 'create',
      collection: 'tasks',
      docId,
      relPath: `users/${user.uid}/tasks/${docId}`,
      data: {
        ownerId: user.uid,
        title: `Generated benchmark task ${index + 1}`,
        status: 'pending',
      },
      ruleLookups: 0,
      withCreatedAt: true,
      withUpdatedAt: true,
    };
  });
}

type Sample = Metrics & {
  elapsedMs: number;
  loadedTargets: number;
  loadedExistingTasks: number;
};

async function runSample(taskCount: number): Promise<Sample> {
  const { db, metrics } = createInstrumentedFirestore(taskCount);
  const client = new ProductionDistributionFirestoreClient({ adminDb: db });
  const start = performance.now();
  const workspace = await client.loadWorkspaceContext(user);
  const operations = makeWriteOperations(taskCount);
  for (let offset = 0; offset < operations.length; offset += batchSize) {
    await client.commitBatch(user, operations.slice(offset, offset + batchSize));
  }
  const elapsedMs = performance.now() - start;
  return {
    ...metrics,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    loadedTargets: workspace.targets.length,
    loadedExistingTasks: workspace.existingTasks.length,
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Number((sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2
  ).toFixed(2));
}

function maximum(values: number[]): number {
  return Number(Math.max(...values).toFixed(2));
}

async function main() {
  const rows = [];
  for (const taskCount of taskCounts) {
    const samples = await Promise.all(
      Array.from({ length: repetitions }, () => runSample(taskCount))
    );
    const metric = (key: keyof Sample) => samples.map((sample) => sample[key] as number);
    const row = {
      scenario: `${taskCount}-tasks`,
      taskCount,
      sampleCount: repetitions,
      elapsedMsMedian: median(metric('elapsedMs')),
      elapsedMsMax: maximum(metric('elapsedMs')),
      directDocumentGets: median(metric('directDocumentGets')),
      collectionQueries: median(metric('collectionQueries')),
      queryDocumentsReturned: median(metric('queryDocumentsReturned')),
      logicalDocumentReads: median(metric('directDocumentGets')) +
        median(metric('queryDocumentsReturned')),
      writeOperations: median(metric('writeOperations')),
      batchCommits: median(metric('batchCommits')),
      loadedTargets: samples[0].loadedTargets,
      loadedExistingTasks: samples[0].loadedExistingTasks,
      consistentOperationCounts: samples.every((sample) =>
        sample.directDocumentGets === samples[0].directDocumentGets &&
        sample.collectionQueries === samples[0].collectionQueries &&
        sample.queryDocumentsReturned === samples[0].queryDocumentsReturned &&
        sample.writeOperations === samples[0].writeOperations &&
        sample.batchCommits === samples[0].batchCommits
      ),
      samples,
    };
    rows.push(row);
    console.log(JSON.stringify(row));
  }

  mkdirSync('artifacts', { recursive: true });
  writeFileSync(
    'artifacts/distribution-firestore-io-benchmark.json',
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      repetitions,
      note: 'Synthetic in-memory Admin SDK double. Counts represent application-level logical document/query/write operations, not production billed reads, writes, network latency, or Firestore emulator results.',
      rows,
    }, null, 2),
    'utf8'
  );

  const failed = rows.some((row) =>
    !row.consistentOperationCounts ||
    row.loadedTargets !== row.taskCount ||
    row.loadedExistingTasks !== row.taskCount ||
    row.writeOperations !== row.taskCount
  );
  console.table(rows.map(({ samples: _samples, ...row }) => row));
  if (failed) {
    console.error('Firestore I/O benchmark integrity gate failed.');
    process.exitCode = 1;
  } else {
    console.log('Firestore I/O benchmark integrity gate passed.');
  }
}

void main().catch((error) => {
  console.error('Firestore I/O benchmark failed:', error);
  process.exitCode = 1;
});
