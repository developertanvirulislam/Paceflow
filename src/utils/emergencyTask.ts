import { hhmmToMinutes, minutesToHHMM } from '../../shared/sleepSchedule.ts';
import type {
  DistributionDraftTask,
  DistributionPendingItem,
  DistributionPreviewResult,
} from '../services/distributionApiCore.ts';
import type { DailyTask } from '../types.ts';
import { getTaskScheduledTime } from './alarmUtils.ts';
import {
  buildDayTimeline,
  type DayEntry,
  type DayRoutineInputs,
  tasksAsDayWork,
} from './dayTimeline.ts';

const START_STEP = 5;

export interface EmergencyWork {
  title: string;
  dayDate: string;
  startTime: string;
  minutes: number;
}

/** A day on which emergency work comes in. */
export interface EmergencyDay {
  dayDate: string;
  routine: DayRoutineInputs;
  tasks: DailyTask[];
}

/** The task that is saved for it: locked, so that the planner arranges all other work around it. */
export function toEmergencyTask(work: EmergencyWork) {
  return {
    title: work.title,
    dayDate: work.dayDate,
    scheduledTime: work.startTime,
    estimatedMinutes: work.minutes,
    category: 'personal' as const,
    plannedUnits: 1,
    unitLabel: 'step',
    priority: 'critical' as const,
    locked: true,
  };
}

/** The planner moves every other open task out of the way of an emergency. */
function holdsItsTime(task: DailyTask): boolean {
  if (task.isDone || task.status === 'done') return false;
  return Boolean(task.locked) || task.status === 'in_progress' || task.flexibility === 'fixed';
}

function fixedPartsOf({ dayDate, routine, tasks }: EmergencyDay): DayEntry<DailyTask>[] {
  const work = tasksAsDayWork(tasks.filter(holdsItsTime), dayDate);
  return buildDayTimeline({ dayDate, routine, work }).entries;
}

/** The first time at which the work fits without taking sleep, a class or other fixed time. */
export function findEmergencySlot(params: EmergencyDay & { minutes: number; fromMin: number }): {
  startTime: string | null;
  longestFreeMinutes: number;
} {
  const free = fixedPartsOf(params)
    .filter((entry) => entry.kind === 'free')
    .map((entry) => {
      const start = Math.ceil(Math.max(entry.startMin, params.fromMin) / START_STEP) * START_STEP;
      return { start, minutes: entry.endMin - start };
    });
  const slot = free.find((gap) => gap.minutes >= params.minutes);
  return {
    startTime: slot ? minutesToHHMM(slot.start) : null,
    longestFreeMinutes: Math.max(0, ...free.map((gap) => gap.minutes)),
  };
}

/** What a chosen time takes away: sleep, classes, calendar events and other fixed work. */
export function findEmergencyOverlaps(
  params: EmergencyDay & { startTime: string; minutes: number }
): DayEntry<DailyTask>[] {
  const start = hhmmToMinutes(params.startTime);
  const end = start + params.minutes;
  return fixedPartsOf(params).filter(
    (entry) => entry.kind !== 'free' && entry.startMin < end && start < entry.endMin
  );
}

export interface SessionPlace {
  dayDate: string;
  startTime: string;
  minutes: number;
}

export interface PlanChange {
  key: string;
  title: string;
  /** `merged`: the work is now part of other sessions. `no_room`: no free time was found for it. */
  kind: 'moved' | 'new' | 'merged' | 'no_room';
  dayDate: string;
  before?: SessionPlace;
  /** More than one when the work was split. */
  after: SessionPlace[];
}

/** Work that gets less time than before, or none on its day. */
export function losesTime({ kind, before, after }: PlanChange): boolean {
  if (kind === 'no_room') return true;
  const minutes = after.reduce((sum, place) => sum + place.minutes, 0);
  return kind === 'moved' && before !== undefined && minutes < before.minutes;
}

const placeOfTask = (task: DailyTask): SessionPlace => ({
  dayDate: task.dayDate,
  startTime: getTaskScheduledTime(task),
  minutes: task.estimatedMinutes,
});
const placeOfSession = (session: DistributionDraftTask): SessionPlace => ({
  dayDate: session.dayDate,
  startTime: getTaskScheduledTime(session),
  minutes: session.estimatedMinutes,
});
const byTime = (a: SessionPlace, b: SessionPlace) =>
  `${a.dayDate} ${a.startTime}`.localeCompare(`${b.dayDate} ${b.startTime}`);
const isSamePlace = (a: SessionPlace, b: SessionPlace) =>
  a.dayDate === b.dayDate && a.startTime === b.startTime && a.minutes === b.minutes;

/**
 * Which new places belong to which old task. The sessions of one target are all alike: places that
 * stay taken are no change, and only the others are matched, on the same day first. Otherwise one
 * session that moves to the end of the week would look as if every session had moved by a day.
 */
function matchPlaces(tasks: DailyTask[], places: SessionPlace[]) {
  const open = [...places].sort(byTime);
  const after = new Map<string, SessionPlace[]>();
  const match = (isFit: (before: SessionPlace, place: SessionPlace) => boolean) => {
    for (const task of tasks) {
      if (after.has(task.id)) continue;
      const idx = open.findIndex((place) => isFit(placeOfTask(task), place));
      if (idx !== -1) after.set(task.id, open.splice(idx, 1));
    }
  };
  match(isSamePlace);
  match((before, place) => before.dayDate === place.dayDate);
  match(() => true);
  // What is left of a single task's sessions are its other parts.
  if (tasks.length === 1) {
    after.set(tasks[0].id, [...(after.get(tasks[0].id) ?? []), ...open.splice(0)].sort(byTime));
  }
  return { after, unmatched: open };
}

/** What a new plan changes in the saved schedule: on one day, and on the other days. */
export function describePlanChanges(params: {
  dayDate: string;
  tasks: DailyTask[];
  result: Pick<DistributionPreviewResult, 'tasks' | 'replacedTaskIds' | 'pendingItems'>;
}): { onDay: PlanChange[]; otherDays: PlanChange[] } {
  const { dayDate, tasks, result } = params;
  const replaced = new Set(result.replacedTaskIds);
  const changes: PlanChange[] = [];

  const groupOf = ({ id, targetId, title }: { id?: string; targetId: string; title: string }) =>
    targetId === 'general' && id ? id : `${targetId} ${title}`;
  const groups = new Map<string, { title: string; tasks: DailyTask[]; places: SessionPlace[] }>();
  const groupAt = (key: string, title: string) => {
    const group = groups.get(key) ?? { title, tasks: [], places: [] };
    groups.set(key, group);
    return group;
  };
  const replacedTasks = new Map(tasks.filter((t) => replaced.has(t.id)).map((t) => [t.id, t]));
  for (const task of [...replacedTasks.values()].sort((a, b) => byTime(placeOfTask(a), placeOfTask(b)))) {
    groupAt(groupOf(task), task.title).tasks.push(task);
  }
  for (const session of result.tasks) {
    const source = session.sourceTaskId ? replacedTasks.get(session.sourceTaskId) : undefined;
    const key = groupOf(source ?? { targetId: session.targetId, title: session.title });
    groupAt(key, session.title).places.push(placeOfSession(session));
  }

  const sessionsByTask = new Map<string, SessionPlace[]>();
  for (const [key, group] of groups) {
    const { after, unmatched } = matchPlaces(group.tasks, group.places);
    for (const [taskId, places] of after) sessionsByTask.set(taskId, places);
    unmatched.forEach((place, idx) =>
      changes.push({
        key: `new_${key}_${idx}`,
        title: group.title,
        kind: 'new',
        dayDate: place.dayDate,
        after: [place],
      })
    );
  }

  const waiting = [...result.pendingItems];
  const takeWaiting = (match: (item: DistributionPendingItem) => boolean) => {
    const idx = waiting.findIndex(match);
    return idx === -1 ? undefined : waiting.splice(idx, 1)[0];
  };
  for (const task of tasks) {
    const before = placeOfTask(task);
    const after = sessionsByTask.get(task.id) ?? [];
    if (after.length === 1 && isSamePlace(before, after[0])) continue;
    const foundNoRoom =
      after.length === 0 &&
      (takeWaiting((item) => item.sourceTaskId === task.id) ??
        (replaced.has(task.id)
          ? takeWaiting(
              (item) =>
                !item.sourceTaskId &&
                item.targetId === task.targetId &&
                item.dayDate === task.dayDate
            )
          : undefined));
    if (!replaced.has(task.id) && !foundNoRoom) continue;
    changes.push({
      key: task.id,
      title: task.title,
      kind: after.length > 0 ? 'moved' : foundNoRoom ? 'no_room' : 'merged',
      dayDate: task.dayDate,
      before,
      after,
    });
  }
  for (const item of waiting) {
    if (!item.dayDate) continue;
    const { title } = item;
    changes.push({ key: `waiting_${item.workKey}_${item.dayDate}`, title, kind: 'no_room', dayDate: item.dayDate, after: [] });
  }

  const orderOf = (change: PlanChange) => {
    const place = change.before ?? change.after[0];
    return `${place?.dayDate ?? change.dayDate} ${place?.startTime ?? '24:00'}`;
  };
  changes.sort((a, b) => orderOf(a).localeCompare(orderOf(b)));
  const isOnDay = (change: PlanChange) =>
    change.dayDate === dayDate || change.after.some((place) => place.dayDate === dayDate);
  return {
    onDay: changes.filter(isOnDay),
    otherDays: changes.filter((change) => !isOnDay(change)),
  };
}
