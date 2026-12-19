import {
  computeDailyCapacitySchedule,
  subtractMinuteTuples,
} from '../../shared/capacityEngine.ts';
import { DEFAULT_USER_TIMEZONE } from '../../shared/classRoutine.ts';
import type {
  CapacityCalculationResult,
  DayAvailability,
  DistributionEngineRequest,
  DistributionTaskInput,
  OccupiedInterval,
} from './types.ts';

function parseHHMM(hhmm?: string): number | null {
  if (!hhmm || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm.trim())) return null;
  const [h, m] = hhmm.trim().split(':').map(Number);
  return h * 60 + m;
}

const BLOCK_DEFAULT_START: Record<string, number> = {
  morning: 8 * 60 + 30,
  afternoon: 14 * 60 + 30,
  evening: 20 * 60,
  anytime: 11 * 60 + 30,
};

export function calculateHorizonCapacity(params: {
  request: DistributionEngineRequest;
  preservedLockedTasks: DistributionTaskInput[];
  preservedInProgressTasks: DistributionTaskInput[];
}): CapacityCalculationResult {
  const { request, preservedLockedTasks, preservedInProgressTasks } = params;
  const orderedDates = [...new Set(request.datesToPlan)].sort();

  const fixedTasksForCapacity = [...preservedLockedTasks, ...preservedInProgressTasks].filter((t) =>
    orderedDates.includes(t.dayDate)
  );

  const capacityMap = computeDailyCapacitySchedule({
    dates: orderedDates,
    timeZone: request.timeZone || DEFAULT_USER_TIMEZONE,
    availabilityMode: request.availabilityMode,
    availableMinutes: request.availableMinutes,
    weekendMinutes: request.weekendMinutes,
    weekendDays: request.weekendDays,
    dailyAvailabilityOverrides: request.dailyAvailabilityOverrides,
    recurringWeeklyAvailability: request.recurringWeeklyAvailability,
    recoveryBufferMinutes: request.recoveryBufferMinutes,
    ...(request.elapsedTodayMinutes
      ? { elapsedToday: { dayDate: request.todayDate, minutes: request.elapsedTodayMinutes } }
      : {}),
    classSessions: request.classSessions,
    classRoutines: request.classRoutines,
    classExceptions: request.classExceptions,
    externalBusyBlocks: request.externalBusyBlocks,
    blockedWindows: request.blockedWindows,
    sleepSchedules: request.sleepSchedules,
    sleepOverrides: request.sleepOverrides,
    lockedTasks: fixedTasksForCapacity.map((t) => ({
      dayDate: t.dayDate,
      estimatedMinutes: t.estimatedMinutes,
      scheduledTime: t.scheduledTime,
      timeBlock: t.timeBlock,
      isDone: t.isDone,
      status: t.status,
      locked: true,
    })),
  });

  const daysByDate = new Map<string, DayAvailability>();
  let totalAvailableCapacityMinutes = 0;

  for (const dayDate of orderedDates) {
    const comp = capacityMap.get(dayDate)!;
    const baseFreeIntervals = subtractMinuteTuples(
      comp.freeWindowIntervals,
      comp.lockedIntervals
    );

    const occupiedIntervals: OccupiedInterval[] = [];
    for (const [s, e] of comp.sleepIntervals) {
      occupiedIntervals.push({ startMin: s, endMin: e, kind: 'sleep', title: 'Sleep / Recovery' });
    }
    for (const [s, e] of comp.classIntervals) {
      occupiedIntervals.push({ startMin: s, endMin: e, kind: 'class', title: 'Class & Buffer' });
    }
    for (const [s, e] of comp.gcalIntervals) {
      occupiedIntervals.push({ startMin: s, endMin: e, kind: 'gcal', title: 'Google Calendar Event' });
    }
    for (const [s, e] of comp.blockedIntervals) {
      occupiedIntervals.push({ startMin: s, endMin: e, kind: 'blocked', title: 'Blocked Window' });
    }
    for (const lt of fixedTasksForCapacity.filter((t) => t.dayDate === dayDate)) {
      const st = parseHHMM(lt.scheduledTime) ?? (BLOCK_DEFAULT_START[lt.timeBlock] ?? 9 * 60);
      const dur = Math.min(720, Math.max(5, Math.round(Number(lt.estimatedMinutes) || 30)));
      occupiedIntervals.push({
        startMin: st,
        endMin: Math.min(1440, st + dur),
        kind: 'locked',
        title: lt.title,
      });
    }
    occupiedIntervals.sort((a, b) => a.startMin - b.startMin);

    totalAvailableCapacityMinutes += comp.availableCapacityMinutes;

    daysByDate.set(dayDate, {
      dayDate,
      computation: comp,
      usableCapacityMinutes: comp.availableCapacityMinutes,
      ...(request.elapsedTodayMinutes && dayDate === request.todayDate ? { isPartlyOver: true } : {}),
      allocatedMinutes: 0,
      remainingCapacityMinutes: comp.availableCapacityMinutes,
      baseFreeIntervals: baseFreeIntervals.map(([s, e]) => [s, e]),
      freeIntervals: baseFreeIntervals.map(([s, e]) => [s, e]),
      occupiedIntervals,
    });
  }

  return {
    daysByDate,
    orderedDates,
    totalAvailableCapacityMinutes,
  };
}
