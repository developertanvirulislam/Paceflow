import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { hasExtendableUnscheduledWork } from './orchestrator.ts';

const sizes = [500, 1000, 2000, 4000, 8000];
const repetitions = 5;

type SyntheticPass = {
  normalization: { workItems: Array<Record<string, unknown>> };
  allocation: { unallocatedRecords: Array<Record<string, unknown>> };
  optimization: { unplacedSessions: Array<Record<string, unknown>> };
  validation: { rejectedSessions: Array<Record<string, unknown>> };
  recurrence: { ineligibleDiagnostics: Array<Record<string, unknown>> };
};

function makePass(size: number): SyntheticPass {
  const diagnosticCount = Math.floor(size / 2);
  const workItems = Array.from({ length: size }, (_, index) => ({
    workKey: `work-${index}`,
    isRegularMust: false,
    isFixedTime: true,
    environmentArchived: false,
    effectivePrefs: { workFrequency: 'daily', specificDates: [] },
    dependsOnWorkKeys: [],
  }));
  const unplacedSessions = workItems.map((item, index) => ({
    reasonCode: index < diagnosticCount ? 'capacity_unavailable' : 'sleep_protected_overlap',
    session: { workKey: item.workKey, isRegularMust: false },
  }));
  const ineligibleDiagnostics = workItems.slice(0, diagnosticCount).map((item) => ({
    workKey: item.workKey,
    reasonCode: 'INVALID_RECURRENCE_CONFIGURATION',
  }));

  return {
    normalization: { workItems },
    allocation: { unallocatedRecords: [] },
    optimization: { unplacedSessions },
    validation: { rejectedSessions: [] },
    recurrence: { ineligibleDiagnostics },
  };
}

// Reference implementation from the parent of PR #17 (before diagnostic/session indexing).
// Keep this local so the benchmark can compare old and optimized classification on identical data.
function baselineHasExtendableUnscheduledWork(params: {
  pass: SyntheticPass;
  lastHorizonDate: string;
}): boolean {
  const { pass, lastHorizonDate } = params;
  const itemsByWorkKey = new Map(pass.normalization.workItems.map((item) => [String(item.workKey), item]));
  const unplacedOrRejectedWorkKeys = new Set<string>([
    ...pass.allocation.unallocatedRecords
      .filter((record) => {
        const item = itemsByWorkKey.get(String(record.workKey));
        return item && !item.isRegularMust;
      })
      .map((record) => String(record.workKey)),
    ...pass.optimization.unplacedSessions
      .filter((unplaced) => !Boolean((unplaced.session as Record<string, unknown>).isRegularMust))
      .map((unplaced) => String((unplaced.session as Record<string, unknown>).workKey)),
    ...pass.validation.rejectedSessions
      .filter((record) => {
        const item = itemsByWorkKey.get(String(record.workKey));
        return item && !item.isRegularMust;
      })
      .map((record) => String(record.workKey)),
  ]);

  if (unplacedOrRejectedWorkKeys.size === 0) return false;

  const hardBlockedCache = new Map<string, boolean>();
  const isPermanentlyHardBlocked = (workKey: string, visiting = new Set<string>()): boolean => {
    if (hardBlockedCache.has(workKey)) return hardBlockedCache.get(workKey)!;
    if (visiting.has(workKey)) return true;
    visiting.add(workKey);
    const item = itemsByWorkKey.get(workKey);
    if (!item) {
      hardBlockedCache.set(workKey, true);
      return true;
    }
    const ineligible = pass.recurrence.ineligibleDiagnostics.find((diagnostic) => diagnostic.workKey === workKey);
    if (ineligible && [
      'INVALID_RECURRENCE_CONFIGURATION',
      'SUBCATEGORY_INACTIVE',
      'CATEGORY_OR_SUBCATEGORY_ARCHIVED',
      'DEADLINE_WINDOW_EXHAUSTED',
    ].includes(String(ineligible.reasonCode))) {
      hardBlockedCache.set(workKey, true);
      return true;
    }
    if (item.environmentArchived || (item.matchedSubcategory && (item.matchedSubcategory as Record<string, unknown>).status !== 'active')) {
      hardBlockedCache.set(workKey, true);
      return true;
    }
    if (item.dueDate && String(item.dueDate) <= lastHorizonDate) {
      hardBlockedCache.set(workKey, true);
      return true;
    }
    const prefs = item.effectivePrefs as Record<string, unknown>;
    if (prefs.workFrequency === 'specific_dates') {
      const futureDates = (prefs.specificDates as string[] | undefined) ?? [];
      if (!futureDates.some((date) => date > lastHorizonDate)) {
        hardBlockedCache.set(workKey, true);
        return true;
      }
    }
    const recurrence = item.taskRecurrence as Record<string, unknown> | undefined;
    if (recurrence?.endDate && String(recurrence.endDate) <= lastHorizonDate) {
      hardBlockedCache.set(workKey, true);
      return true;
    }
    const fixedSleepCollision = pass.optimization.unplacedSessions.some((unplaced) => {
      const session = unplaced.session as Record<string, unknown>;
      return session.workKey === workKey && item.isFixedTime && unplaced.reasonCode === 'sleep_protected_overlap';
    });
    if (fixedSleepCollision) {
      hardBlockedCache.set(workKey, true);
      return true;
    }
    for (const dependency of (item.dependsOnWorkKeys as string[] | undefined) ?? []) {
      if (isPermanentlyHardBlocked(dependency, visiting)) {
        hardBlockedCache.set(workKey, true);
        return true;
      }
    }
    hardBlockedCache.set(workKey, false);
    return false;
  };

  for (const workKey of unplacedOrRejectedWorkKeys) {
    if (!isPermanentlyHardBlocked(workKey)) return true;
  }
  return false;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Number((sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2).toFixed(3));
}

function measure(run: () => boolean): { elapsedMs: number; result: boolean } {
  const start = performance.now();
  const result = run();
  return { elapsedMs: performance.now() - start, result };
}

function runOnce(pass: SyntheticPass, fn: (params: { pass: never; lastHorizonDate: string }) => boolean) {
  return measure(() => fn({ pass: pass as never, lastHorizonDate: '2026-12-07' }));
}

function main() {
  const rows = sizes.map((size) => {
    const pass = makePass(size);
    // Warm both implementations before recording samples.
    baselineHasExtendableUnscheduledWork({ pass, lastHorizonDate: '2026-12-07' });
    hasExtendableUnscheduledWork({ pass: pass as never, lastHorizonDate: '2026-12-07' });

    const baselineSamples: number[] = [];
    const optimizedSamples: number[] = [];
    let parityPassed = true;
    for (let index = 0; index < repetitions; index += 1) {
      const baseline = runOnce(pass, ({ pass: value, lastHorizonDate }) =>
        baselineHasExtendableUnscheduledWork({ pass: value as unknown as SyntheticPass, lastHorizonDate }));
      const optimized = runOnce(pass, hasExtendableUnscheduledWork);
      baselineSamples.push(baseline.elapsedMs);
      optimizedSamples.push(optimized.elapsedMs);
      parityPassed &&= baseline.result === optimized.result && baseline.result === false;
    }
    const baselineMedianMs = median(baselineSamples);
    const optimizedMedianMs = median(optimizedSamples);
    return {
      taskCount: size,
      sampleCount: repetitions,
      baselineMedianMs,
      optimizedMedianMs,
      speedup: Number((baselineMedianMs / Math.max(optimizedMedianMs, 0.001)).toFixed(2)),
      parityPassed,
      baselineSamples: baselineSamples.map((value) => Number(value.toFixed(3))),
      optimizedSamples: optimizedSamples.map((value) => Number(value.toFixed(3))),
    };
  });

  const failed = rows.some((row) => !row.parityPassed);
  mkdirSync('artifacts', { recursive: true });
  writeFileSync('artifacts/distribution-classification-benchmark.json', JSON.stringify({
    generatedAt: new Date().toISOString(),
    repetitions,
    note: 'Synthetic microbenchmark comparing the pre-PR #17 repeated-array-scan implementation with the current indexed implementation on identical hard-blocked unresolved-work fixtures. This isolates classification cost and is not an end-to-end scheduler benchmark.',
    rows,
  }, null, 2), 'utf8');
  console.table(rows.map(({ baselineSamples: _baseline, optimizedSamples: _optimized, ...row }) => row));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      '## Unlimited Horizon classification microbenchmark',
      '',
      'Synthetic microbenchmark only. Compares the pre-PR #17 repeated scans with indexed classification on identical fixtures.',
      '',
      `Correctness parity: **${failed ? 'FAILED' : 'PASSED'}**`,
      '',
      '| Tasks | Baseline median (ms) | Optimized median (ms) | Speedup | Parity |',
      '| ---: | ---: | ---: | ---: | :---: |',
      ...rows.map((row) => `| ${row.taskCount} | ${row.baselineMedianMs} | ${row.optimizedMedianMs} | ${row.speedup}x | ${row.parityPassed ? 'pass' : 'fail'} |`),
      '',
    ].join('\\n');
    const { appendFileSync } = require('node:fs');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines, 'utf8');
  }
  if (failed) process.exitCode = 1;
}

main();
