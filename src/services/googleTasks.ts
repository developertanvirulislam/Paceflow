import { DailyTask, GoogleTaskItem, GoogleTaskList, GoogleTasksSyncActionItem } from '../types';
import { formatTime12h, getTaskScheduledTime } from '../utils/alarmUtils';
import { CalendarAuthError } from './googleCalendar';

const TASKS_API_BASE = 'https://tasks.googleapis.com/tasks/v1';
const PACEFLOW_TAG_REGEX = /\[paceflow:([a-zA-Z0-9_-]+)\]/;

interface RawTaskList {
  id: string;
  title?: string;
  updated?: string;
}

interface RawGoogleTask {
  id: string;
  title?: string;
  notes?: string;
  status?: 'needsAction' | 'completed';
  due?: string;
  completed?: string;
  updated?: string;
  webViewLink?: string;
  deleted?: boolean;
}

async function tasksFetch<T>(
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
    throw new CalendarAuthError('Google Tasks authorization expired. Please reconnect.');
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
    throw new Error(errObj?.error?.message || `Google Tasks API error (${res.status}).`);
  }

  return parsed as T;
}

export function extractPaceflowTaskId(notes?: string): string | undefined {
  if (!notes) return undefined;
  const match = notes.match(PACEFLOW_TAG_REGEX);
  return match?.[1];
}

export function stripPaceflowMarker(notes?: string): string {
  if (!notes) return '';
  return notes.replace(/\n?\[paceflow:[a-zA-Z0-9_-]+\]/g, '').trim();
}

function formatGoogleTaskNotes(task: DailyTask): string {
  const timeLabel = formatTime12h(getTaskScheduledTime(task));
  const units =
    task.plannedUnits > 0 ? `${task.plannedUnits} ${task.unitLabel} · ` : '';
  const header = `Scheduled: ${timeLabel} (${units}${task.estimatedMinutes}m)`;
  const parts = [
    header,
    task.aiRationale ? task.aiRationale : '',
    `[paceflow:${task.id}]`,
  ].filter(Boolean);
  return parts.join('\n');
}

function normalizeTask(raw: RawGoogleTask, taskListId: string): GoogleTaskItem | null {
  if (!raw.id || raw.deleted) return null;
  const dueDate = raw.due ? raw.due.slice(0, 10) : undefined;
  return {
    id: raw.id,
    taskListId,
    title: raw.title?.trim() || '(Untitled Task)',
    notes: raw.notes,
    status: raw.status === 'completed' ? 'completed' : 'needsAction',
    due: raw.due,
    dueDate,
    completed: raw.completed,
    updated: raw.updated,
    paceflowTaskId: extractPaceflowTaskId(raw.notes),
    webViewLink: raw.webViewLink,
  };
}

export async function fetchGoogleTaskLists(token: string): Promise<GoogleTaskList[]> {
  const data = await tasksFetch<{ items?: RawTaskList[] }>(
    `${TASKS_API_BASE}/users/@me/lists?maxResults=50`,
    token
  );
  return (data.items || []).map((list) => ({
    id: list.id,
    title: list.title || 'My Tasks',
    updated: list.updated,
  }));
}

export async function fetchGoogleTasksInList(
  token: string,
  taskListId: string
): Promise<GoogleTaskItem[]> {
  const params = new URLSearchParams({
    showCompleted: 'true',
    showHidden: 'false',
    maxResults: '100',
  });

  const data = await tasksFetch<{ items?: RawGoogleTask[] }>(
    `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks?${params.toString()}`,
    token
  );

  return (data.items || [])
    .map((item) => normalizeTask(item, taskListId))
    .filter((item): item is GoogleTaskItem => item !== null);
}

export async function createGoogleTaskFromPaceflow(
  token: string,
  taskListId: string,
  task: DailyTask
): Promise<GoogleTaskItem | null> {
  const body: Record<string, unknown> = {
    title: task.title,
    notes: formatGoogleTaskNotes(task),
    due: `${task.dayDate}T00:00:00.000Z`,
    status: task.isDone ? 'completed' : 'needsAction',
  };
  if (task.isDone) {
    body.completed = new Date().toISOString();
  }

  const raw = await tasksFetch<RawGoogleTask>(
    `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks`,
    token,
    {
      method: 'POST',
      body: JSON.stringify(body),
    }
  );
  return normalizeTask(raw, taskListId);
}

export async function updateGoogleTaskFromPaceflow(
  token: string,
  taskListId: string,
  googleTaskId: string,
  task: DailyTask
): Promise<GoogleTaskItem | null> {
  const body: Record<string, unknown> = {
    title: task.title,
    notes: formatGoogleTaskNotes(task),
    due: `${task.dayDate}T00:00:00.000Z`,
    status: task.isDone ? 'completed' : 'needsAction',
    completed: task.isDone ? new Date().toISOString() : null,
  };

  const raw = await tasksFetch<RawGoogleTask>(
    `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(
      googleTaskId
    )}`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    }
  );
  return normalizeTask(raw, taskListId);
}

export async function setGoogleTaskCompletion(
  token: string,
  taskListId: string,
  googleTaskId: string,
  completed: boolean
): Promise<GoogleTaskItem | null> {
  const body: Record<string, unknown> = {
    status: completed ? 'completed' : 'needsAction',
    completed: completed ? new Date().toISOString() : null,
  };

  const raw = await tasksFetch<RawGoogleTask>(
    `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(
      googleTaskId
    )}`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    }
  );
  return normalizeTask(raw, taskListId);
}

export async function deleteGoogleTask(
  token: string,
  taskListId: string,
  googleTaskId: string
): Promise<void> {
  await tasksFetch<void>(
    `${TASKS_API_BASE}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(
      googleTaskId
    )}`,
    token,
    { method: 'DELETE' }
  );
}

export function buildGoogleTasksSyncPlan(
  selectedTasks: DailyTask[],
  existingGoogleTasks: GoogleTaskItem[]
): { actions: GoogleTasksSyncActionItem[]; alreadySyncedCount: number } {
  const byPaceflowId = new Map<string, GoogleTaskItem>();
  for (const gt of existingGoogleTasks) {
    if (gt.paceflowTaskId) {
      byPaceflowId.set(gt.paceflowTaskId, gt);
    }
  }

  const actions: GoogleTasksSyncActionItem[] = [];
  let alreadySyncedCount = 0;

  for (const task of selectedTasks) {
    const existing = byPaceflowId.get(task.id);
    const targetStatus: 'needsAction' | 'completed' = task.isDone ? 'completed' : 'needsAction';

    if (!existing) {
      actions.push({
        action: 'create',
        taskId: task.id,
        title: task.title,
        dayDate: task.dayDate,
        notes: formatGoogleTaskNotes(task),
        status: targetStatus,
      });
      continue;
    }

    const needsUpdate =
      existing.title !== task.title ||
      existing.dueDate !== task.dayDate ||
      existing.status !== targetStatus;

    if (needsUpdate) {
      actions.push({
        action: 'update',
        taskId: task.id,
        googleTaskId: existing.id,
        title: task.title,
        dayDate: task.dayDate,
        notes: formatGoogleTaskNotes(task),
        status: targetStatus,
      });
    } else {
      alreadySyncedCount++;
    }
  }

  return { actions, alreadySyncedCount };
}
