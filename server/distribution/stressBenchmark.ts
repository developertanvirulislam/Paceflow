import { mkdirSync, writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';

const taskCounts = [1000, 2500, 5000];
const horizons = [7, 30, 90];
const repetitions = 2;
const sampleTimeoutMs = 180_000;

type WorkerMetrics = {
  elapsedMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  heapDeltaMB: number;
  scheduledSessions: number;
  pendingItems: number;
  capacityViolations: number;
  overlapPairs: number;
  dependencyReferenceViolations: number;
  accountingIntegrityPassed: boolean;
  validationViolationCount: number;
  scheduleFingerprint: string;
};

type Sample = WorkerMetrics & {
  sampledPeakRssMB: number;
  sampledPeakRssDeltaMB: number;
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Number((sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2).toFixed(2));
}

function maximum(values: number[]): number {
  return Number(Math.max(...values).toFixed(2));
}

async function runSample(taskCount: number, horizonDays: number): Promise<Sample> {
  const worker = new Worker(new URL('./stressBenchmarkWorker.ts', import.meta.url), {
    workerData: { taskCount, horizonDays },
    execArgv: process.execArgv,
  });

  let sampler: ReturnType<typeof setInterval> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Stress benchmark worker did not become ready.')), 30_000);
      worker.once('message', (message: { type: string; error?: string }) => {
        clearTimeout(timeout);
        if (message.type === 'ready') resolve();
        else reject(new Error(message.error || 'Unexpected worker startup message.'));
      });
      worker.once('error', reject);
    });

    const baselineRssMB = process.memoryUsage.rss() / 1048576;
    let sampledPeakRssMB = baselineRssMB;
    sampler = setInterval(() => {
      sampledPeakRssMB = Math.max(sampledPeakRssMB, process.memoryUsage.rss() / 1048576);
    }, 10);

    const metrics = await new Promise<WorkerMetrics>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Stress benchmark timed out for ${taskCount} tasks / ${horizonDays} days.`)), sampleTimeoutMs);
      worker.on('message', (message: { type: string; metrics?: WorkerMetrics; error?: string }) => {
        if (message.type === 'result' && message.metrics) {
          clearTimeout(timeout);
          resolve(message.metrics);
        } else if (message.type === 'error') {
          clearTimeout(timeout);
          reject(new Error(message.error || 'Stress benchmark worker failed.'));
        }
      });
      worker.postMessage({ type: 'start' });
    });

    sampledPeakRssMB = Math.max(sampledPeakRssMB, process.memoryUsage.rss() / 1048576);
    if (sampler) clearInterval(sampler);
    sampler = undefined;
    return {
      ...metrics,
      sampledPeakRssMB: Number(sampledPeakRssMB.toFixed(2)),
      sampledPeakRssDeltaMB: Number((sampledPeakRssMB - baselineRssMB).toFixed(2)),
    };
  } finally {
    if (sampler) clearInterval(sampler);
    await worker.terminate();
  }
}

async function main() {
  const rows: Array<Record<string, unknown>> = [];
  for (const taskCount of taskCounts) {
    for (const horizonDays of horizons) {
      const samples: Sample[] = [];
      for (let repetition = 0; repetition < repetitions; repetition += 1) {
        samples.push(await runSample(taskCount, horizonDays));
      }
      const numeric = (key: keyof Sample) => samples.map((sample) => sample[key] as number);
      const first = samples[0];
      const row = {
        scenario: `stress-${taskCount}-tasks-${horizonDays}-days`,
        taskCount,
        horizonDays,
        sampleCount: repetitions,
        elapsedMsMedian: median(numeric('elapsedMs')),
        elapsedMsMax: maximum(numeric('elapsedMs')),
        cpuUserMsMedian: median(numeric('cpuUserMs')),
        cpuSystemMsMedian: median(numeric('cpuSystemMs')),
        heapDeltaMBMedian: median(numeric('heapDeltaMB')),
        sampledPeakRssMBMedian: median(numeric('sampledPeakRssMB')),
        sampledPeakRssMBMax: maximum(numeric('sampledPeakRssMB')),
        sampledPeakRssDeltaMBMax: maximum(numeric('sampledPeakRssDeltaMB')),
        scheduledSessions: first.scheduledSessions,
        pendingItems: first.pendingItems,
        capacityViolations: Math.max(...numeric('capacityViolations')),
        overlapPairs: Math.max(...numeric('overlapPairs')),
        dependencyReferenceViolations: Math.max(...numeric('dependencyReferenceViolations')),
        accountingIntegrityPassed: samples.every((sample) => sample.accountingIntegrityPassed),
        validationViolationCount: Math.max(...numeric('validationViolationCount')),
        repeatScheduleParity: samples.every((sample) => sample.scheduleFingerprint === first.scheduleFingerprint),
        correctnessPassed: samples.every((sample) =>
          sample.accountingIntegrityPassed &&
          sample.capacityViolations === 0 &&
          sample.overlapPairs === 0 &&
          sample.dependencyReferenceViolations === 0 &&
          sample.validationViolationCount === 0
        ),
        samples,
      };
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  }

  const failed = rows.some((row) => row.correctnessPassed !== true || row.repeatScheduleParity !== true);
  mkdirSync('artifacts', { recursive: true });
  writeFileSync('artifacts/distribution-stress-benchmark.json', JSON.stringify({
    generatedAt: new Date().toISOString(),
    repetitions,
    note: 'Synthetic deterministic scheduler workload on GitHub-hosted runner. Sampled peak RSS is polled every 10ms from the parent thread while the scheduler runs in a worker thread; it is not production memory usage or a guaranteed instantaneous peak.',
    rows,
  }, null, 2), 'utf8');

  if (process.env.GITHUB_STEP_SUMMARY) {
    const columns = ['scenario', 'sampleCount', 'elapsedMsMedian', 'elapsedMsMax', 'sampledPeakRssMBMax', 'sampledPeakRssDeltaMBMax', 'scheduledSessions', 'pendingItems', 'correctnessPassed', 'repeatScheduleParity'];
    const summary = [
      '## Distribution stress benchmark',
      '',
      'Synthetic workload only. Peak RSS is sampled every 10ms; this is not a production runtime or memory measurement.',
      '',
      `Correctness gate: **${failed ? 'FAILED' : 'PASSED'}**`,
      '',
      `| ${columns.join(' | ')} |`,
      `| ${columns.map(() => '---').join(' | ')} |`,
      ...rows.map((row) => `| ${columns.map((column) => String(row[column] ?? '')).join(' | ')} |`),
      '',
    ].join('\\n');
    const { appendFileSync } = await import('node:fs');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary, 'utf8');
  }

  if (failed) {
    console.error('Distribution stress benchmark correctness gate failed.');
    process.exitCode = 1;
  } else {
    console.log('Distribution stress benchmark correctness gate passed.');
  }
}

void main().catch((error) => {
  console.error('Distribution stress benchmark failed:', error);
  process.exitCode = 1;
});
