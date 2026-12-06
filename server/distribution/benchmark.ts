// Deterministic PaceFlow distribution benchmark. Run with: npx tsx server/distribution/benchmark.ts
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import { runDeterministicDistribution } from './orchestrator.ts';
import type { DistributionEngineRequest, DistributionTargetInput } from './types.ts';

const taskCounts = [100, 500, 1000];
const horizons = [7, 14, 30];
const unlimitedScenarios = [
  { taskCount: 500, maxHorizonDays: 30 },
  { taskCount: 500, maxHorizonDays: 90 },
  { taskCount: 1000, maxHorizonDays: 30 },
  { taskCount: 1000, maxHorizonDays: 90 },
];
const chunkSizeScenarios = [
  { taskCount: 500, maxHorizonDays: 90, chunkDays: 7 },
  { taskCount: 500, maxHorizonDays: 90, chunkDays: 14 },
  { taskCount: 500, maxHorizonDays: 90, chunkDays: 30 },
  { taskCount: 1000, maxHorizonDays: 90, chunkDays: 7 },
  { taskCount: 1000, maxHorizonDays: 90, chunkDays: 14 },
  { taskCount: 1000, maxHorizonDays: 90, chunkDays: 30 },
];
const repetitions = 5;
const priorities = ['critical', 'high', 'medium', 'low'] as const;

function dateAt(offset: number): string {
  const date = new Date('2026-12-07T12:00:00.000Z');
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function makeRequest(
  count: number,
  days: number,
  options: { unlimitedHorizon?: boolean; maxHorizonDays?: number; horizonChunkDays?: number } = {}
): DistributionEngineRequest {
  const targets: DistributionTargetInput[] = Array.from({ length: count }, (_, i) => ({
    id: `benchmark-${i + 1}`,
    title: `Benchmark task ${i + 1}`,
    category: 'business',
    unitLabel: 'task',
    totalUnits: 1,
    completedUnits: 0,
    priority: priorities[i % priorities.length],
    estimatedMinutesPerUnit: 15,
    defaultSessionMinutes: 15,
    splittable: true,
  }));
  return {
    horizon: days <= 7 ? 'week' : 'custom',
    mode: 'plan',
    distributionMode: 'manual',
    todayDate: dateAt(0),
    datesToPlan: Array.from({ length: days }, (_, i) => dateAt(i)),
    timeZone: 'Asia/Dhaka',
    availabilityMode: 'focus_budget',
    availableMinutes: 240,
    weekendMinutes: 180,
    weekendDays: [5, 6],
    recoveryBufferMinutes: 0,
    sleepSchedules: createDefaultSleepSchedule('benchmark-user'),
    targets,
    existingTasks: [],
    ...options,
  };
}

function minutes(value?: string): number | null {
  if (!value || !/^\\d{2}:\\d{2}$/.test(value)) return null;
  const [h, m] = value.split(':').map(Number);
  return h <= 23 && m <= 59 ? h * 60 + m : null;
}

function countOverlaps(tasks: ReturnType<typeof runDeterministicDistribution>['tasks']): number {
  const byDate = new Map<string, Array<[number, number]>>();
  for (const task of tasks) {
    const start = minutes(task.scheduledTime);
    const end = minutes(task.endTime);
    if (start === null || end === null || end <= start) continue;
    const list = byDate.get(task.dayDate) ?? [];
    list.push([start, end]);
    byDate.set(task.dayDate, list);
  }

  let count = 0;
  for (const sessions of byDate.values()) {
    sessions.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const activeEnds: number[] = [];
    for (const [start, end] of sessions) {
      // Count every overlapping pair, including nested intervals.
      for (let i = activeEnds.length - 1; i >= 0; i -= 1) {
        if (activeEnds[i] <= start) activeEnds.splice(i, 1);
      }
      count += activeEnds.length;
      activeEnds.push(end);
    }
  }
  return count;
}

type Sample = {
  elapsedMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  heapDeltaMB: number;
  rssDeltaMB: number;
  effectiveHorizonDays: number;
  extendedDatesCount: number;
  safetyLimitReached: boolean;
  scheduledSessions: number;
  pendingItems: number;
  capacityViolations: number;
  overlapPairs: number;
  dependencyReferenceViolations: number;
  accountingIntegrityPassed: boolean;
  validationViolationCount: number;
  scheduleFingerprint: string;
};

function runSample(
  taskCount: number,
  initialHorizonDays: number,
  options: { unlimitedHorizon?: boolean; maxHorizonDays?: number; horizonChunkDays?: number }
): Sample {
  const maybeGc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
  maybeGc?.();
  const request = makeRequest(taskCount, initialHorizonDays, options);
  const memoryBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  const start = performance.now();
  const result = runDeterministicDistribution(request);
  const elapsedMs = performance.now() - start;
  const cpu = process.cpuUsage(cpuBefore);
  const memoryAfter = process.memoryUsage();
  const capacityViolations = result.dailyBreakdown.filter(
    (day) => day.scheduledMinutes > day.availableCapacityMinutes
  ).length;
  const dependencyReferenceViolations = result.tasks.reduce((total, task) => {
    return total + (task.dependencyIndex ?? []).filter(
      (dep) => !Number.isInteger(dep) || dep < 0 || dep >= result.tasks.length
    ).length;
  }, 0);

  return {
    elapsedMs: Number(elapsedMs.toFixed(2)),
    cpuUserMs: Number((cpu.user / 1000).toFixed(2)),
    cpuSystemMs: Number((cpu.system / 1000).toFixed(2)),
    heapDeltaMB: Number(((memoryAfter.heapUsed - memoryBefore.heapUsed) / 1048576).toFixed(2)),
    rssDeltaMB: Number(((memoryAfter.rss - memoryBefore.rss) / 1048576).toFixed(2)),
    effectiveHorizonDays: result.effectiveHorizonDays,
    extendedDatesCount: result.extendedDatesCount,
    safetyLimitReached: result.safetyLimitReached,
    scheduledSessions: result.tasks.length,
    pendingItems: result.pendingItems.length,
    capacityViolations,
    overlapPairs: countOverlaps(result.tasks),
    dependencyReferenceViolations,
    accountingIntegrityPassed: result.accounting.integrityPassed,
    validationViolationCount: result.validationViolations.length,
    scheduleFingerprint: createHash('sha256').update(JSON.stringify(
      result.tasks.map((task) => ({
        sourceTaskId: task.sourceTaskId,
        targetId: task.targetId,
        title: task.title,
        dayDate: task.dayDate,
        scheduledTime: task.scheduledTime,
        endTime: task.endTime,
        plannedUnits: task.plannedUnits,
        estimatedMinutes: task.estimatedMinutes,
        splitGroupId: task.splitGroupId,
        partIndex: task.partIndex,
        partTotal: task.partTotal,
        dependencyIndex: task.dependencyIndex,
      })).sort((a, b) => `${a.dayDate}|${a.scheduledTime}|${a.sourceTaskId ?? a.targetId}|${a.title}`.localeCompare(`${b.dayDate}|${b.scheduledTime}|${b.sourceTaskId ?? b.targetId}|${b.title}`))
    )).digest('hex'),
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Number((sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2).toFixed(2));
}

function maximum(values: number[]): number {
  return Number(Math.max(...values).toFixed(2));
}

function runScenario(
  scenario: string,
  taskCount: number,
  initialHorizonDays: number,
  options: { unlimitedHorizon?: boolean; maxHorizonDays?: number; horizonChunkDays?: number } = {}
): Record<string, unknown> {
  const samples = Array.from({ length: repetitions }, () =>
    runSample(taskCount, initialHorizonDays, options)
  );
  const numeric = (key: keyof Sample) => samples.map((sample) => sample[key] as number);
  const first = samples[0];

  return {
    scenario,
    taskCount,
    initialHorizonDays,
    unlimitedHorizon: options.unlimitedHorizon ?? false,
    maxHorizonDays: options.maxHorizonDays ?? initialHorizonDays,
    horizonChunkDays: options.horizonChunkDays ?? 0,
    sampleCount: repetitions,
    effectiveHorizonDays: median(numeric('effectiveHorizonDays')),
    extendedDatesCount: median(numeric('extendedDatesCount')),
    safetyLimitReached: samples.some((sample) => sample.safetyLimitReached),
    elapsedMs: median(numeric('elapsedMs')),
    maxElapsedMs: maximum(numeric('elapsedMs')),
    cpuUserMs: median(numeric('cpuUserMs')),
    maxCpuUserMs: maximum(numeric('cpuUserMs')),
    cpuSystemMs: median(numeric('cpuSystemMs')),
    maxCpuSystemMs: maximum(numeric('cpuSystemMs')),
    heapDeltaMB: median(numeric('heapDeltaMB')),
    maxHeapDeltaMB: maximum(numeric('heapDeltaMB')),
    rssDeltaMB: median(numeric('rssDeltaMB')),
    maxRssDeltaMB: maximum(numeric('rssDeltaMB')),
    scheduledSessions: first.scheduledSessions,
    pendingItems: first.pendingItems,
    capacityViolations: Math.max(...numeric('capacityViolations')),
    overlapPairs: Math.max(...numeric('overlapPairs')),
    dependencyReferenceViolations: Math.max(...numeric('dependencyReferenceViolations')),
    accountingIntegrityPassed: samples.every((sample) => sample.accountingIntegrityPassed),
    validationViolationCount: Math.max(...numeric('validationViolationCount')),
    scheduleFingerprint: first.scheduleFingerprint,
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
}

const rows: Array<Record<string, unknown>> = [];
for (const taskCount of taskCounts) {
  for (const horizonDays of horizons) {
    const row = runScenario(`fixed-${taskCount}-tasks-${horizonDays}-days`, taskCount, horizonDays);
    rows.push(row);
    console.log(JSON.stringify(row));
  }
}

for (const scenario of unlimitedScenarios) {
  const row = runScenario(
    `unlimited-${scenario.taskCount}-tasks-max-${scenario.maxHorizonDays}-days`,
    scenario.taskCount,
    7,
    {
      unlimitedHorizon: true,
      maxHorizonDays: scenario.maxHorizonDays,
      horizonChunkDays: 7,
    }
  );
  rows.push(row);
  console.log(JSON.stringify(row));
}

for (const scenario of chunkSizeScenarios) {
  const row = runScenario(
    `unlimited-${scenario.taskCount}-tasks-max-${scenario.maxHorizonDays}-days-chunk-${scenario.chunkDays}`,
    scenario.taskCount,
    7,
    {
      unlimitedHorizon: true,
      maxHorizonDays: scenario.maxHorizonDays,
      horizonChunkDays: scenario.chunkDays,
    }
  );
  rows.push(row);
  console.log(JSON.stringify(row));
}

const chunkParityGroups = new Map<number, Array<Record<string, unknown>>>();
for (const row of rows) {
  if (row.unlimitedHorizon !== true || row.maxHorizonDays !== 90 || Number(row.horizonChunkDays) <= 0) continue;
  const taskCount = Number(row.taskCount);
  const group = chunkParityGroups.get(taskCount) ?? [];
  group.push(row);
  chunkParityGroups.set(taskCount, group);
}
for (const group of chunkParityGroups.values()) {
  const fingerprints = new Set(group.map((row) => String(row.scheduleFingerprint)));
  const passed = fingerprints.size === 1 && group.every((row) => row.repeatScheduleParity === true);
  for (const row of group) row.scheduleParityPassed = passed;
}

console.log(`\\nBenchmark summary (${repetitions} samples per scenario, median shown):`);
console.table(rows.map(({ samples, ...summary }) => summary));
const failed = rows.some((row) => row.correctnessPassed !== true || row.scheduleParityPassed === false);

mkdirSync('artifacts', { recursive: true });
writeFileSync(
  'artifacts/distribution-benchmark.json',
  JSON.stringify({ generatedAt: new Date().toISOString(), repetitions, rows }, null, 2),
  'utf8'
);
if (process.env.GITHUB_STEP_SUMMARY) {
  const columns = [
    'scenario', 'sampleCount', 'elapsedMs', 'maxElapsedMs', 'cpuUserMs',
    'maxCpuUserMs', 'heapDeltaMB', 'maxHeapDeltaMB', 'effectiveHorizonDays',
    'extendedDatesCount', 'pendingItems', 'correctnessPassed', 'scheduleParityPassed',
  ] as const;
  const summary = [
    '## Distribution benchmark results',
    '',
    `Samples per scenario: **${repetitions}**. Timing and memory deltas show the median; max columns show the largest observed sample.`,
    '',
    `Correctness gate: **${failed ? 'FAILED' : 'PASSED'}**`,
    '',
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${columns.map((column) => String(row[column] ?? '')).join(' | ')} |`),
    '',
    'Memory values are before/after deltas, not sampled peak memory. Full raw samples are attached as the workflow artifact.',
    '',
  ].join('\\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary, 'utf8');
}

if (failed) {
  console.error('Correctness gate failed.');
  process.exitCode = 1;
} else {
  console.log('Correctness gate passed.');
}
