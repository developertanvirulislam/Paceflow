import { performance } from 'node:perf_hooks';
import { runDeterministicDistribution } from '../orchestrator.ts';
import type { DistributionEngineRequest } from '../types.ts';
import { createDefaultSleepSchedule } from '../../../shared/sleepSchedule.ts';
import type { WeekdayNumber } from '../../../shared/classRoutine.ts';
import type { TargetCategory, TargetPriority } from '../../../src/types.ts';

const TASK_COUNTS = [100, 500, 1000];
const HORIZONS = [7, 14, 30];
const BASE_DATE = '2026-12-07';
const MINUTES_PER_TASK = 30;
const WEEKEND_DAYS: WeekdayNumber[] = [5, 6];

function addDays(date: string, offset: number): string {
  const value = new Date(`${date}T12:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

function toMinutes(time: string | undefined): number | null {
  if (!time || !/^\\d{2}:\\d{2}$/.test(time)) return null;
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

function buildRequest(taskCount: number, horizonDays: number): DistributionEngineRequest {
  const datesToPlan = Array.from({ length: horizonDays }, (_, i) => addDays(BASE_DATE, i));
  const targets = Array.from({ length: taskCount }, (_, i) => ({
    id: `bench_target_${i + 1}`,
    title: `Benchmark task ${i + 1}`,
    category: 'business' as TargetCategory,
    unitLabel: 'task',
    totalUnits: 1,
    completedUnits: 0,
    priority: (i % 4 === 0 ? 'high' : i % 4 === 1 ? 'medium' : i % 4 === 2 ? 'low' : 'critical') as TargetPriority,
    estimatedMinutesPerUnit: MINUTES_PER_TASK,
    defaultSessionMinutes: MINUTES_PER_TASK,
    splittable: true,
  }));

  return {
    horizon: horizonDays <= 7 ? 'week' : 'custom',
    mode: 'plan' as const,
    distributionMode: 'manual' as const,
    todayDate: BASE_DATE,
    datesToPlan,
    timeZone: 'Asia/Dhaka',
    availabilityMode: 'focus_budget' as const,
    availableMinutes: 240,
    weekendMinutes: 180,
    weekendDays: WEEKEND_DAYS,
    recoveryBufferMinutes: 0,
    sleepSchedules: createDefaultSleepSchedule('benchmark-user'),
    targets,
    existingTasks: [],
  };
}

function countOverlaps(tasks: Array<{ dayDate: string; scheduledTime?: string; estimatedMinutes: number }>) {
  const byDay = new Map<string, Array<{ start: number; end: number }>>();
  for (const task of tasks) {
    const start = toMinutes(task.scheduledTime);
    if (start === null) continue;
    const day = byDay.get(task.dayDate) ?? [];
    day.push({ start, end: start + task.estimatedMinutes });
    byDay.set(task.dayDate, day);
  }
  let overlaps = 0;
  for (const intervals of byDay.values()) {
    intervals.sort((a, b) => a.start - b.start);
    for (let i = 1; i < intervals.length; i++) {
      if (intervals[i].start < intervals[i - 1].end) overlaps++;
    }
  }
  return overlaps;
}

function runCase(taskCount: number, horizonDays: number) {
  const request = buildRequest(taskCount, horizonDays);
  const memoryBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  const started = performance.now();
  const result = runDeterministicDistribution(request);
  const elapsedMs = performance.now() - started;
  const cpu = process.cpuUsage(cpuBefore);
  const memoryAfter = process.memoryUsage();

  const capacityViolations = result.dailyBreakdown.filter(
    (day) => day.scheduledMinutes > day.availableCapacityMinutes
  ).length;
  const overlaps = countOverlaps(result.tasks);
  const integrityPassed = result.accounting.integrityPassed === true;
  const safe = capacityViolations === 0 && overlaps === 0 && integrityPassed;

  return {
    tasksRequested: taskCount,
    horizonDays,
    tasksScheduled: result.tasks.length,
    tasksPending: result.pendingItems.length + result.unscheduledItems.length,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    cpuMs: Number(((cpu.user + cpu.system) / 1000).toFixed(2)),
    heapDeltaMB: Number(((memoryAfter.heapUsed - memoryBefore.heapUsed) / 1024 / 1024).toFixed(2)),
    rssDeltaMB: Number(((memoryAfter.rss - memoryBefore.rss) / 1024 / 1024).toFixed(2)),
    capacityViolations,
    overlaps,
    accountingIntegrityPassed: integrityPassed,
    safetyPassed: safe,
  };
}

function main() {
  const results = [];
  // One small warm-up run reduces first-call/JIT noise in the measured matrix.
  runDeterministicDistribution(buildRequest(10, 7));
  for (const taskCount of TASK_COUNTS) {
    for (const horizonDays of HORIZONS) {
      const row = runCase(taskCount, horizonDays);
      results.push(row);
      console.log(JSON.stringify(row));
    }
  }

  const failed = results.filter((row) => !row.safetyPassed);
  console.log(JSON.stringify({
    benchmark: 'paceflow-distribution-v1',
    baseDate: BASE_DATE,
    iterations: 1,
    cases: results.length,
    safetyFailures: failed.length,
    results,
  }, null, 2));
  if (failed.length > 0) process.exitCode = 1;
}

main();
