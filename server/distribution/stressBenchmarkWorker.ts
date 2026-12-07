import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import { runDeterministicDistribution } from './orchestrator.ts';
import type { DistributionEngineRequest, DistributionTargetInput } from './types.ts';

if (!parentPort) throw new Error('Stress benchmark worker requires a parent thread.');

const priorities = ['critical', 'high', 'medium', 'low'] as const;

function dateAt(offset: number): string {
  const date = new Date('2026-12-07T12:00:00.000Z');
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function makeRequest(count: number, days: number): DistributionEngineRequest {
  const targets: DistributionTargetInput[] = Array.from({ length: count }, (_, i) => ({
    id: `stress-${i + 1}`,
    title: `Stress benchmark task ${i + 1}`,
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
    sleepSchedules: createDefaultSleepSchedule('stress-benchmark-user'),
    targets,
    existingTasks: [],
  };
}

function minutes(value?: string): number | null {
  if (!value || !/^\d{2}:\d{2}$/.test(value)) return null;
  const [hours, mins] = value.split(':').map(Number);
  return hours <= 23 && mins <= 59 ? hours * 60 + mins : null;
}

function countOverlaps(tasks: ReturnType<typeof runDeterministicDistribution>['tasks']): number {
  const byDate = new Map<string, Array<[number, number]>>();
  for (const task of tasks) {
    const start = minutes(task.scheduledTime);
    const end = minutes(task.endTime);
    if (start === null || end === null || end <= start) continue;
    const sessions = byDate.get(task.dayDate) ?? [];
    sessions.push([start, end]);
    byDate.set(task.dayDate, sessions);
  }
  let overlaps = 0;
  for (const sessions of byDate.values()) {
    sessions.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const activeEnds: number[] = [];
    for (const [start, end] of sessions) {
      for (let i = activeEnds.length - 1; i >= 0; i -= 1) {
        if (activeEnds[i] <= start) activeEnds.splice(i, 1);
      }
      overlaps += activeEnds.length;
      activeEnds.push(end);
    }
  }
  return overlaps;
}

parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (message: { type: string }) => {
  if (message.type !== 'start') return;
  try {
    const heapBeforeMB = process.memoryUsage().heapUsed / 1048576;
    const cpuBefore = process.cpuUsage();
    const startedAt = performance.now();
    const result = runDeterministicDistribution(makeRequest(workerData.taskCount, workerData.horizonDays));
    const elapsedMs = performance.now() - startedAt;
    const cpu = process.cpuUsage(cpuBefore);
    const heapAfterMB = process.memoryUsage().heapUsed / 1048576;
    const fingerprint = createHash('sha256').update(JSON.stringify(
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
    )).digest('hex');
    parentPort?.postMessage({
      type: 'result',
      metrics: {
        elapsedMs: Number(elapsedMs.toFixed(2)),
        cpuUserMs: Number((cpu.user / 1000).toFixed(2)),
        cpuSystemMs: Number((cpu.system / 1000).toFixed(2)),
        heapDeltaMB: Number((heapAfterMB - heapBeforeMB).toFixed(2)),
        scheduledSessions: result.tasks.length,
        pendingItems: result.pendingItems.length,
        capacityViolations: result.dailyBreakdown.filter((day) => day.scheduledMinutes > day.availableCapacityMinutes).length,
        overlapPairs: countOverlaps(result.tasks),
        dependencyReferenceViolations: result.tasks.reduce((total, task) => total + (task.dependencyIndex ?? []).filter((dep) => !Number.isInteger(dep) || dep < 0 || dep >= result.tasks.length).length, 0),
        accountingIntegrityPassed: result.accounting.integrityPassed,
        validationViolationCount: result.validationViolations.length,
        scheduleFingerprint: fingerprint,
      },
    });
  } catch (error) {
    parentPort?.postMessage({ type: 'error', error: error instanceof Error ? error.stack || error.message : String(error) });
  }
});
