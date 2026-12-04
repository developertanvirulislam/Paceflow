import { DailyTask, GoogleCalendarEvent, GoogleCalendarSummary } from '../types';
import { getTaskScheduledTime } from '../utils/alarmUtils';
import { minutesToTime, timeToMinutes } from '../utils/calendarConflicts';

const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
export const DEFAULT_TIMEZONE = 'Asia/Dhaka';

export class CalendarAuthError extends Error {
  constructor(message = 'Google Calendar authorization expired. Please reconnect.') {
    super(message);
    this.name = 'CalendarAuthError';
  }
}

interface RawCalendarListEntry {
  id: string;
  summary?: string;
  primary?: boolean;
  timeZone?: string;
  accessRole?: string;
  backgroundColor?: string;
}

interface RawCalendarEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  transparency?: 'opaque' | 'transparent';
  start?: {
    dateTime?: string;
    date?: string;
    timeZone?: string;
  };
  end?: {
    dateTime?: string;
    date?: string;
    timeZone?: string;
  };
  extendedProperties?: {
    private?: Record<string, string>;
  };
}

async function calendarFetch<T>(
  url: string,
  token: string,
  init: RequestInit = {}
): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });

  if (res.status === 401) {
    throw new CalendarAuthError();
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: { message: text } };
    }
  }

  if (!res.ok) {
    const errObj = parsed as { error?: { message?: string } };
    throw new Error(errObj?.error?.message || `Google Calendar API error (${res.status}).`);
  }

  return parsed as T;
}

function formatDateInTimeZone(date: Date, timeZone: string): { dayDate: string; hhmm: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);

    const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
    const hourRaw = get('hour');
    const safeHour = hourRaw === '24' ? '00' : hourRaw;
    return {
      dayDate: `${get('year')}-${get('month')}-${get('day')}`,
      hhmm: `${safeHour}:${get('minute')}`,
    };
  } catch {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return {
      dayDate: `${y}-${m}-${d}`,
      hhmm: `${hh}:${mm}`,
    };
  }
}

function getTimeZoneOffsetString(timeZone: string): string {
  if (timeZone === 'Asia/Dhaka') return '+06:00';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    }).formatToParts(new Date());
    const tzName = parts.find((p) => p.type === 'timeZoneName')?.value || '';
    const match = tzName.match(/GMT([+-]\d{2}:\d{2})/);
    if (match) return match[1];
  } catch {
    // Fallback below
  }
  const offsetMin = -new Date().getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

export function buildWindowBounds(
  startDayDate: string,
  endDayDate: string,
  timeZone: string = DEFAULT_TIMEZONE
): { timeMin: string; timeMax: string } {
  const offset = getTimeZoneOffsetString(timeZone);
  return {
    timeMin: `${startDayDate}T00:00:00${offset}`,
    timeMax: `${endDayDate}T23:59:59${offset}`,
  };
}

function normalizeEvent(
  raw: RawCalendarEvent,
  calendarId: string,
  timeZone: string
): GoogleCalendarEvent | null {
  if (!raw.id || raw.status === 'cancelled') return null;

  const paceflowTaskId = raw.extendedProperties?.private?.paceflowTaskId;

  if (raw.start?.date && !raw.start?.dateTime) {
    return {
      id: raw.id,
      calendarId,
      summary: raw.summary?.trim() || '(Untitled Event)',
      description: raw.description,
      location: raw.location,
      htmlLink: raw.htmlLink,
      startIso: raw.start.date,
      endIso: raw.end?.date || raw.start.date,
      dayDate: raw.start.date,
      startTime: '00:00',
      endTime: '23:59',
      durationMinutes: 0,
      isAllDay: true,
      isBusy: raw.transparency !== 'transparent',
      paceflowTaskId,
      status: raw.status,
    };
  }

  if (!raw.start?.dateTime || !raw.end?.dateTime) return null;

  const startDt = new Date(raw.start.dateTime);
  const endDt = new Date(raw.end.dateTime);
  const startFmt = formatDateInTimeZone(startDt, timeZone);
  const endFmt = formatDateInTimeZone(endDt, timeZone);
  const durationMinutes = Math.max(
    1,
    Math.round((endDt.getTime() - startDt.getTime()) / 60000)
  );

  return {
    id: raw.id,
    calendarId,
    summary: raw.summary?.trim() || '(Untitled Event)',
    description: raw.description,
    location: raw.location,
    htmlLink: raw.htmlLink,
    startIso: raw.start.dateTime,
    endIso: raw.end.dateTime,
    dayDate: startFmt.dayDate,
    startTime: startFmt.hhmm,
    endTime: endFmt.dayDate === startFmt.dayDate ? endFmt.hhmm : '23:59',
    durationMinutes,
    isAllDay: false,
    isBusy: raw.transparency !== 'transparent',
    paceflowTaskId,
    status: raw.status,
  };
}

export async function fetchCalendarList(token: string): Promise<GoogleCalendarSummary[]> {
  const data = await calendarFetch<{ items?: RawCalendarListEntry[] }>(
    `${CALENDAR_API_BASE}/users/me/calendarList?minAccessRole=reader`,
    token
  );

  return (data.items || [])
    .map((item) => ({
      id: item.id,
      summary: item.summary || (item.primary ? 'Primary Calendar' : item.id),
      primary: Boolean(item.primary),
      timeZone: item.timeZone || DEFAULT_TIMEZONE,
      accessRole: item.accessRole || 'reader',
      backgroundColor: item.backgroundColor,
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary));
}

export async function fetchCalendarTimezoneSetting(token: string): Promise<string> {
  try {
    const data = await calendarFetch<{ value?: string }>(
      `${CALENDAR_API_BASE}/users/me/settings/timezone`,
      token
    );
    return data.value || DEFAULT_TIMEZONE;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

export async function fetchCalendarEvents(
  token: string,
  calendarId: string,
  timeMin: string,
  timeMax: string,
  timeZone: string = DEFAULT_TIMEZONE
): Promise<GoogleCalendarEvent[]> {
  const params = new URLSearchParams({
    singleEvents: 'true',
    orderBy: 'startTime',
    timeMin,
    timeMax,
    timeZone,
    maxResults: '250',
  });

  const data = await calendarFetch<{ items?: RawCalendarEvent[] }>(
    `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
    token
  );

  return (data.items || [])
    .map((raw) => normalizeEvent(raw, calendarId, timeZone))
    .filter((ev): ev is GoogleCalendarEvent => ev !== null);
}

function buildTaskEventPayload(task: DailyTask, timeZone: string) {
  const offset = getTimeZoneOffsetString(timeZone);
  const startTime = getTaskScheduledTime(task);
  const startMin = timeToMinutes(startTime);
  const duration = Math.max(5, task.estimatedMinutes || 30);
  const endMin = startMin + duration;

  let endDayDate = task.dayDate;
  let endTimeStr = minutesToTime(endMin);
  if (endMin >= 24 * 60) {
    const [y, m, d] = task.dayDate.split('-').map(Number);
    const next = new Date(y, (m || 1) - 1, d || 1);
    next.setDate(next.getDate() + 1);
    endDayDate = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(
      next.getDate()
    ).padStart(2, '0')}`;
    endTimeStr = minutesToTime(endMin % (24 * 60));
  }

  const unitInfo =
    task.plannedUnits > 0 ? `Planned target: ${task.plannedUnits} ${task.unitLabel}` : '';
  const descriptionLines = [
    unitInfo,
    task.aiRationale ? `Why now: ${task.aiRationale}` : '',
    'Synced from PaceFlow Growth OS.',
  ].filter(Boolean);

  return {
    summary: `[PaceFlow] ${task.title}`,
    description: descriptionLines.join('\n'),
    start: {
      dateTime: `${task.dayDate}T${startTime}:00${offset}`,
      timeZone,
    },
    end: {
      dateTime: `${endDayDate}T${endTimeStr}:00${offset}`,
      timeZone,
    },
    extendedProperties: {
      private: {
        paceflowTaskId: task.id,
        paceflowCategory: task.category,
      },
    },
  };
}

export async function createCalendarEventFromTask(
  token: string,
  calendarId: string,
  task: DailyTask,
  timeZone: string = DEFAULT_TIMEZONE
): Promise<GoogleCalendarEvent | null> {
  const raw = await calendarFetch<RawCalendarEvent>(
    `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`,
    token,
    {
      method: 'POST',
      body: JSON.stringify(buildTaskEventPayload(task, timeZone)),
    }
  );
  return normalizeEvent(raw, calendarId, timeZone);
}

export async function updateCalendarEventFromTask(
  token: string,
  calendarId: string,
  eventId: string,
  task: DailyTask,
  timeZone: string = DEFAULT_TIMEZONE
): Promise<GoogleCalendarEvent | null> {
  const raw = await calendarFetch<RawCalendarEvent>(
    `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(
      eventId
    )}`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify(buildTaskEventPayload(task, timeZone)),
    }
  );
  return normalizeEvent(raw, calendarId, timeZone);
}

export async function deleteCalendarEvent(
  token: string,
  calendarId: string,
  eventId: string
): Promise<void> {
  await calendarFetch<void>(
    `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(
      eventId
    )}`,
    token,
    { method: 'DELETE' }
  );
}
