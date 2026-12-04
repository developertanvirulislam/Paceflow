import {
  DEFAULT_USER_TIMEZONE,
  getCurrentHHMMInTimeZone,
  getTodayDateInTimeZone,
  hhmmToMinutes,
} from '../../shared/classRoutine.ts';
import type { DailyTask, TimeBlock } from '../types.ts';
import { formatLocalDate } from './dateUtils.ts';

const BLOCK_DEFAULT_TIMES: Record<TimeBlock, string> = {
  morning: '08:30',
  afternoon: '14:30',
  evening: '20:00',
  anytime: '11:30',
};

export function getTaskScheduledTime(task: Pick<DailyTask, 'scheduledTime' | 'timeBlock'>): string {
  if (task.scheduledTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(task.scheduledTime)) {
    return task.scheduledTime;
  }
  return BLOCK_DEFAULT_TIMES[task.timeBlock] || '09:00';
}

export type TaskTimingStatus = 'done' | 'overdue' | 'upcoming';
export type TaskLiveTimingStatus = 'done' | 'running' | 'upcoming' | 'overdue';

export interface TaskLiveTimingState {
  status: TaskLiveTimingStatus;
  startMin: number;
  endMin: number;
  startTimeHHMM: string;
  endTimeHHMM: string;
  elapsedMinutes: number;
  remainingMinutes: number;
  progressPercent: number;
}

export type TaskWithOverdueStatus<T> = T & {
  status: TaskTimingStatus;
  isOverdue: boolean;
  executionStatus?: T extends { status?: infer S } ? S : never;
};

type TimingCheckTask = Pick<DailyTask, 'isDone' | 'dayDate' | 'scheduledTime' | 'timeBlock'> & {
  estimatedMinutes?: number;
};

function resolveClockDateAndMinutes(now: Date, timeZone?: string): {
  todayStr: string;
  currentMinutes: number;
} {
  if (timeZone) {
    return {
      todayStr: getTodayDateInTimeZone(timeZone, now),
      currentMinutes: hhmmToMinutes(getCurrentHHMMInTimeZone(timeZone, now)),
    };
  }
  return {
    todayStr: formatLocalDate(now),
    currentMinutes: now.getHours() * 60 + now.getMinutes(),
  };
}

export function getTaskLiveTimingStatus(
  task: TimingCheckTask,
  now: Date = new Date(),
  timeZone: string = DEFAULT_USER_TIMEZONE
): TaskLiveTimingState {
  const startTimeHHMM = getTaskScheduledTime(task);
  const startMin = hhmmToMinutes(startTimeHHMM);
  const dur = Math.max(5, Math.round(task.estimatedMinutes || 30));
  const endMin = Math.min(24 * 60, startMin + dur);
  const endTimeHHMM = addMinutesToHHMM(startTimeHHMM, dur);

  if (task.isDone) {
    return {
      status: 'done',
      startMin,
      endMin,
      startTimeHHMM,
      endTimeHHMM,
      elapsedMinutes: dur,
      remainingMinutes: 0,
      progressPercent: 100,
    };
  }

  const { todayStr, currentMinutes } = resolveClockDateAndMinutes(now, timeZone);

  if (task.dayDate) {
    if (task.dayDate < todayStr) {
      return {
        status: 'overdue',
        startMin,
        endMin,
        startTimeHHMM,
        endTimeHHMM,
        elapsedMinutes: dur,
        remainingMinutes: 0,
        progressPercent: 100,
      };
    }
    if (task.dayDate > todayStr) {
      return {
        status: 'upcoming',
        startMin,
        endMin,
        startTimeHHMM,
        endTimeHHMM,
        elapsedMinutes: 0,
        remainingMinutes: dur,
        progressPercent: 0,
      };
    }
  }

  if (endMin <= currentMinutes) {
    return {
      status: 'overdue',
      startMin,
      endMin,
      startTimeHHMM,
      endTimeHHMM,
      elapsedMinutes: dur,
      remainingMinutes: 0,
      progressPercent: 100,
    };
  }

  if (startMin <= currentMinutes && currentMinutes < endMin) {
    const elapsedMinutes = Math.max(0, currentMinutes - startMin);
    const remainingMinutes = Math.max(1, endMin - currentMinutes);
    return {
      status: 'running',
      startMin,
      endMin,
      startTimeHHMM,
      endTimeHHMM,
      elapsedMinutes,
      remainingMinutes,
      progressPercent: Math.min(99, Math.max(0, Math.round((elapsedMinutes / dur) * 100))),
    };
  }

  return {
    status: 'upcoming',
    startMin,
    endMin,
    startTimeHHMM,
    endTimeHHMM,
    elapsedMinutes: 0,
    remainingMinutes: dur,
    progressPercent: 0,
  };
}

export function isTaskOverdue(
  task: TimingCheckTask,
  now: Date = new Date(),
  timeZone?: string
): boolean {
  if (task.isDone) return false;
  const { todayStr, currentMinutes } = resolveClockDateAndMinutes(now, timeZone);
  if (task.dayDate) {
    if (task.dayDate < todayStr) return true;
    if (task.dayDate > todayStr) return false;
  }
  const scheduledHHMM = getTaskScheduledTime(task);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(scheduledHHMM)) return false;
  const startMin = hhmmToMinutes(scheduledHHMM);
  const dur = Math.max(5, Math.round(task.estimatedMinutes || 30));
  const endMin = Math.min(24 * 60, startMin + dur);
  return endMin <= currentMinutes;
}

export function getTaskTimingStatus(
  task: TimingCheckTask,
  now: Date = new Date(),
  timeZone?: string
): TaskTimingStatus {
  if (task.isDone) return 'done';
  return isTaskOverdue(task, now, timeZone) ? 'overdue' : 'upcoming';
}

export function markOverdueTasks<T extends TimingCheckTask>(
  tasks: readonly T[],
  now: Date = new Date(),
  timeZone?: string
): Array<TaskWithOverdueStatus<T>> {
  return tasks.map((task) => {
    const overdue = isTaskOverdue(task, now, timeZone);
    return {
      ...task,
      executionStatus: (task as { status?: unknown }).status as T extends { status?: infer S }
        ? S
        : never,
      isOverdue: overdue,
      status: task.isDone ? 'done' : overdue ? 'overdue' : 'upcoming',
    };
  });
}

export function formatTime12h(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

export function addMinutesToHHMM(hhmm: string, deltaMinutes: number): string {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  const total = Math.min(23 * 60 + 59, Math.max(0, h * 60 + m + deltaMinutes));
  const nh = String(Math.floor(total / 60)).padStart(2, '0');
  const nm = String(total % 60).padStart(2, '0');
  return `${nh}:${nm}`;
}

export function playAlarmChime(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    const notes = [523.25, 659.25, 783.99, 1046.5]; // C5, E5, G5, C6
    const now = ctx.currentTime;

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.16);
      gain.gain.setValueAtTime(0.001, now + idx * 0.16);
      gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.16 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.16 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.16);
      osc.stop(now + idx * 0.16 + 0.38);
    });
  } catch {
    // Ignore autoplay restriction errors silently
  }
}

export function sendBrowserNotification(title: string, body: string): void {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission === 'granted') {
    try {
      new Notification(title, {
        body,
        tag: `paceflow-${title.slice(0, 20)}`,
      });
    } catch {
      // Some mobile browsers require service worker notifications; ignore if unsupported
    }
  }
}

function toICSDateTime(dayDate: string, hhmm: string): string {
  const datePart = dayDate.replace(/-/g, '');
  const [hh, mm] = hhmm.split(':');
  return `${datePart}T${hh || '09'}${mm || '00'}00`;
}

export function buildTasksICS(tasks: DailyTask[]): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//PaceFlow//Daily Alarm Schedule//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];

  for (const task of tasks) {
    const startHHMM = getTaskScheduledTime(task);
    const endHHMM = addMinutesToHHMM(startHHMM, task.estimatedMinutes);
    const dtStart = toICSDateTime(task.dayDate, startHHMM);
    const dtEnd = toICSDateTime(task.dayDate, endHHMM);
    const safeTitle = task.title.replace(/[\r\n,;]/g, ' ');
    const safeDesc = (task.aiRationale || `Target volume: ${task.plannedUnits} ${task.unitLabel}`).replace(
      /[\r\n,;]/g,
      ' '
    );

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:paceflow-${task.id}@paceflow.app`);
    lines.push(`DTSTAMP:${dtStart}`);
    lines.push(`DTSTART:${dtStart}`);
    lines.push(`DTEND:${dtEnd}`);
    lines.push(`SUMMARY:${safeTitle}`);
    lines.push(`DESCRIPTION:${safeDesc}`);
    lines.push('BEGIN:VALARM');
    lines.push('ACTION:DISPLAY');
    lines.push(`DESCRIPTION:${safeTitle}`);
    lines.push('TRIGGER:PT0S');
    lines.push('END:VALARM');
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

export function downloadTasksICS(tasks: DailyTask[], filename = 'paceflow-alarms.ics'): void {
  const content = buildTasksICS(tasks);
  const blob = new Blob([content], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
