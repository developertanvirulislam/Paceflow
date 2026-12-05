// Deterministic PaceFlow distribution benchmark. Run with: npx tsx server/distribution/benchmark.ts
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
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
    sessions.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < sessions.length; i += 1) {
      if (sessions[i][0] < sessions[i - 1][1]) count += 1;
    }
  }
  return count;
}

function runScenario(
  scenario: string,
  taskCount: number,
  initialHorizonDays: number,
  options: { unlimitedHorizon?: boolean; maxHorizonDays?: number; horizonChunkDays?: number } = {}
): Record<string, string | number | boolean> {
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
    scenario,
    taskCount,
    initialHorizonDays,
    unlimitedHorizon: options.unlimitedHorizon ?? false,
    maxHorizonDays: options.maxHorizonDays ?? initialHorizonDays,
    horizonChunkDays: options.horizonChunkDays ?? 0,
    effectiveHorizonDays: result.effectiveHorizonDays,
    extendedDatesCount: result.extendedDatesCount,
    safetyLimitReached: result.safetyLimitReached,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    cpuUserMs: Number((cpu.user / 1000).toFixed(2)),
    cpuSystemMs: Number((cpu.system / 1000).toFixed(2)),
    heapDeltaMB: Number(((memoryAfter.heapUsed - memoryBefore.heapUsed) / 1048576).toFixed(2)),
    rssDeltaMB: Number(((memoryAfter.rss - memoryBefore.rss) / 1048576).toFixed(2)),
    scheduledSessions: result.tasks.length,
    pendingItems: result.pendingItems.length,
    capacityViolations,
    overlapPairs: countOverlaps(result.tasks),
    dependencyReferenceViolations,
    accountingIntegrityPassed: result.accounting.integrityPassed,
    validationViolationCount: result.validationViolations.length,
  };
}

const rows: Array<Record<string, string | number | boolean>> = [];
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

console.log('\\nBenchmark summary (one JSON object per scenario above):');
console.table(rows);
const failed = rows.some((row) =>
  row.accountingIntegrityPassed !== true ||
  row.capacityViolations !== 0 ||
  row.overlapPairs !== 0 ||
  row.dependencyReferenceViolations !== 0 ||
  row.validationViolationCount !== 0
);

mkdirSync('artifacts', { recursive: true });
writeFileSync(
  'artifacts/distribution-benchmark.json',
  JSON.stringify({ generatedAt: new Date().toISOString(), rows }, null, 2),
  'utf8'
);
if (process.env.GITHUB_STEP_SUMMARY) {
  const columns = [
    'scenario', 'elapsedMs', 'cpuUserMs', 'cpuSystemMs', 'heapDeltaMB',
    'effectiveHorizonDays', 'extendedDatesCount', 'pendingItems',
  ] as const;
  const summary = [
    '## Distribution benchmark results',
    '',
    `Correctness gate: **${failed ? 'FAILED' : 'PASSED'}**`,
    '',
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${columns.map((column) => String(row[column] ?? '')).join(' | ')} |`),
    '',
    'Full JSON results are attached as the `distribution-benchmark-results` workflow artifact.',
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
