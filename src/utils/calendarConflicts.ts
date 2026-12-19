import {
  CalendarBusyBlockInput,
  CalendarConflict,
  CalendarSyncActionItem,
  DailyTask,
  GoogleCalendarEvent,
} from '../types';
import { addDaysToDateStr } from '../../shared/classRoutine.ts';
import { getTaskScheduledTime } from './alarmUtils';

/** How many days of the schedule are put in the calendar, and how far ahead old entries are looked for. */
export const CALENDAR_FOLLOW_DAYS = 31;
export const CALENDAR_LOOKUP_DAYS = 92;

export interface CalendarFollowResult {
  created: number;
  updated: number;
  removed: number;
}

export function timeToMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 60 + m;
}

export function minutesToTime(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function getTaskEndTime(task: Pick<DailyTask, 'timeBlock' | 'scheduledTime' | 'estimatedMinutes'>): string {
  const startMin = timeToMinutes(getTaskScheduledTime(task));
  return minutesToTime(startMin + Math.max(5, task.estimatedMinutes || 30));
}

export function getBusyMinutesByDay(events: GoogleCalendarEvent[]): Map<string, number> {
  const intervalsByDay = new Map<string, Array<[number, number]>>();

  for (const ev of events) {
    if (!ev.isBusy || ev.isAllDay || ev.paceflowTaskId) continue;
    const start = timeToMinutes(ev.startTime);
    const end = Math.max(start, timeToMinutes(ev.endTime));
    if (end <= start) continue;
    const list = intervalsByDay.get(ev.dayDate) ?? [];
    list.push([start, end]);
    intervalsByDay.set(ev.dayDate, list);
  }

  const result = new Map<string, number>();
  for (const [dayDate, intervals] of intervalsByDay.entries()) {
    intervals.sort((a, b) => a[0] - b[0]);
    let mergedStart = intervals[0][0];
    let mergedEnd = intervals[0][1];
    let total = 0;

    for (let i = 1; i < intervals.length; i++) {
      const [s, e] = intervals[i];
      if (s <= mergedEnd) {
        mergedEnd = Math.max(mergedEnd, e);
      } else {
        total += mergedEnd - mergedStart;
        mergedStart = s;
        mergedEnd = e;
      }
    }
    total += mergedEnd - mergedStart;
    result.set(dayDate, total);
  }

  return result;
}

export function toBusyBlockInputs(events: GoogleCalendarEvent[]): CalendarBusyBlockInput[] {
  return events
    .filter((ev) => ev.isBusy && !ev.isAllDay && !ev.paceflowTaskId && ev.durationMinutes > 0)
    .map((ev) => ({
      dayDate: ev.dayDate,
      startTime: ev.startTime,
      endTime: ev.endTime,
      title: ev.summary,
      durationMinutes: ev.durationMinutes,
    }));
}

export function detectCalendarConflicts(
  tasks: DailyTask[],
  events: GoogleCalendarEvent[]
): CalendarConflict[] {
  const conflicts: CalendarConflict[] = [];
  const busyExternalEvents = events.filter(
    (ev) => ev.isBusy && !ev.isAllDay && !ev.paceflowTaskId && ev.durationMinutes > 0
  );

  for (const task of tasks) {
    if (task.isDone) continue;
    const taskStartStr = getTaskScheduledTime(task);
    const taskStart = timeToMinutes(taskStartStr);
    const taskEnd = taskStart + Math.max(5, task.estimatedMinutes || 30);
    const taskEndStr = minutesToTime(taskEnd);

    for (const ev of busyExternalEvents) {
      if (ev.dayDate !== task.dayDate) continue;
      const evStart = timeToMinutes(ev.startTime);
      const evEnd = Math.max(evStart, timeToMinutes(ev.endTime));
      const overlapStart = Math.max(taskStart, evStart);
      const overlapEnd = Math.min(taskEnd, evEnd);
      if (overlapEnd > overlapStart) {
        conflicts.push({
          taskId: task.id,
          taskTitle: task.title,
          dayDate: task.dayDate,
          taskStart: taskStartStr,
          taskEnd: taskEndStr,
          eventId: ev.id,
          eventTitle: ev.summary,
          eventStart: ev.startTime,
          eventEnd: ev.endTime,
          overlapMinutes: overlapEnd - overlapStart,
        });
      }
    }
  }

  return conflicts;
}

/** What has to change so that the calendar shows the saved schedule and nothing PaceFlow left behind. */
export function buildCalendarFollowPlan(params: {
  tasks: DailyTask[];
  events: GoogleCalendarEvent[];
  todayDate: string;
  ownerId: string;
}): CalendarSyncActionItem[] {
  const { tasks, events, todayDate, ownerId } = params;
  const onCalendar = new Map(
    tasks.filter((t) => t.status !== 'cancelled' && t.status !== 'unscheduled').map((t) => [t.id, t])
  );
  const kept = new Map<string, GoogleCalendarEvent>();
  const removals: CalendarSyncActionItem[] = [];
  for (const ev of events) {
    if (!ev.paceflowTaskId || ev.dayDate < todayDate) continue;
    if (ev.paceflowOwnerId && ev.paceflowOwnerId !== ownerId) continue;
    if (onCalendar.has(ev.paceflowTaskId) && !kept.has(ev.paceflowTaskId)) {
      kept.set(ev.paceflowTaskId, ev);
      continue;
    }
    removals.push({
      action: 'delete',
      eventId: ev.id,
      title: ev.summary,
      dayDate: ev.dayDate,
      startTime: ev.startTime,
      endTime: ev.endTime,
      durationMinutes: ev.durationMinutes,
    });
  }

  const lastDay = addDaysToDateStr(todayDate, CALENDAR_FOLLOW_DAYS - 1);
  const selected = [...onCalendar.values()].filter(
    (t) => !t.isDone && t.dayDate >= todayDate && (t.dayDate <= lastDay || kept.has(t.id))
  );
  return [...removals, ...buildCalendarSyncPlan(selected, [...kept.values()]).actions];
}

export function buildCalendarSyncPlan(
  selectedTasks: DailyTask[],
  existingEvents: GoogleCalendarEvent[]
): { actions: CalendarSyncActionItem[]; alreadySyncedCount: number } {
  const byTaskId = new Map<string, GoogleCalendarEvent>();
  for (const ev of existingEvents) {
    if (ev.paceflowTaskId) {
      byTaskId.set(ev.paceflowTaskId, ev);
    }
  }

  const actions: CalendarSyncActionItem[] = [];
  let alreadySyncedCount = 0;

  for (const task of selectedTasks) {
    const startTime = getTaskScheduledTime(task);
    const durationMinutes = Math.max(5, task.estimatedMinutes || 30);
    const endTime = minutesToTime(timeToMinutes(startTime) + durationMinutes);
    const expectedTitle = `[PaceFlow] ${task.title}`;
    const existing = byTaskId.get(task.id);

    if (!existing) {
      actions.push({
        action: 'create',
        taskId: task.id,
        title: expectedTitle,
        dayDate: task.dayDate,
        startTime,
        endTime,
        durationMinutes,
        description: task.aiRationale || undefined,
      });
      continue;
    }

    const needsUpdate =
      existing.summary !== expectedTitle ||
      existing.dayDate !== task.dayDate ||
      existing.startTime !== startTime ||
      Math.abs(existing.durationMinutes - durationMinutes) >= 1;

    if (needsUpdate) {
      actions.push({
        action: 'update',
        taskId: task.id,
        eventId: existing.id,
        title: expectedTitle,
        dayDate: task.dayDate,
        startTime,
        endTime,
        durationMinutes,
        description: task.aiRationale || undefined,
      });
    } else {
      alreadySyncedCount++;
    }
  }

  return { actions, alreadySyncedCount };
}
