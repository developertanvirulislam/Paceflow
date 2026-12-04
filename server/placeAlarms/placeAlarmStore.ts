import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FieldValue, type Firestore, getFirestore } from 'firebase-admin/firestore';
import {
  clampCooldownSeconds,
  clampRadiusMeters,
  PLACE_ALARM_LIMITS,
  type PlaceAlarm,
  type PlaceAlarmCompletionBehavior,
  type PlaceAlarmEvent,
  type PlaceAlarmRepeatMode,
  type PlaceAlarmTaskSnapshot,
  type PlaceAlarmTriggerType,
} from '../../shared/placeAlarm.ts';
import {
  getFirebaseAdminApp,
  getFirebaseAppletConfig,
  hasFirebaseServiceAccount,
} from '../integrations/notion/notionAuth.ts';
import type { AuthenticatedFirebaseUser } from '../integrations/notion/notionTypes.ts';
import { sanitizeFirestoreId } from '../integrations/notion/notionValidation.ts';
import type {
  SchedulableNotificationTask,
  TaskSessionRecord,
} from '../notifications/notificationScheduler.ts';
import type { NotificationStore } from '../notifications/notificationStore.ts';

export class PlaceAlarmStoreError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = 'PlaceAlarmStoreError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface CreatePlaceAlarmInput {
  id?: string;
  linkedTaskId?: string;
  title: string;
  description?: string;
  locationName: string;
  formattedAddress?: string;
  placeId?: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  triggerType: PlaceAlarmTriggerType;
  repeatMode: PlaceAlarmRepeatMode;
  selectedDays: number[];
  active?: boolean;
  taskCompletionBehavior: PlaceAlarmCompletionBehavior;
  notificationCooldown?: number;
  timezone?: string;
}

export interface CreateLinkedTaskInput {
  title: string;
  description?: string;
  category?: 'reading' | 'skills' | 'business' | 'civic' | 'personal' | 'health';
  priority?: 'critical' | 'high' | 'medium' | 'low';
  estimatedMinutes?: number;
  dayDate: string;
  targetId?: string;
  unitLabel?: string;
  plannedUnits?: number;
}

export interface CreatedLinkedTaskRecord extends PlaceAlarmTaskSnapshot {
  ownerId: string;
  targetId: string;
  monthKey: string;
  dayDate: string;
  category: string;
  plannedUnits: number;
  completedUnits: number;
  unitLabel: string;
  estimatedMinutes: number;
  timeBlock: 'morning' | 'afternoon' | 'evening' | 'anytime';
  isDone: boolean;
  status: 'pending' | 'in_progress' | 'done' | 'cancelled';
  aiRationale: string;
}

export interface PlaceAlarmStore {
  listAlarms(authUser: AuthenticatedFirebaseUser): Promise<PlaceAlarm[]>;
  getAlarm(authUser: AuthenticatedFirebaseUser, alarmId: string): Promise<PlaceAlarm | null>;
  createAlarm(
    authUser: AuthenticatedFirebaseUser,
    input: CreatePlaceAlarmInput
  ): Promise<PlaceAlarm>;
  updateAlarm(
    authUser: AuthenticatedFirebaseUser,
    alarmId: string,
    patch: Partial<
      Omit<PlaceAlarm, 'id' | 'alarmId' | 'userId' | 'createdAtIso' | 'updatedAtIso'>
    >
  ): Promise<PlaceAlarm>;
  deleteAlarm(
    authUser: AuthenticatedFirebaseUser,
    alarmId: string
  ): Promise<{ deleted: boolean; deletedEventsCount: number }>;

  listEvents(authUser: AuthenticatedFirebaseUser, limit?: number): Promise<PlaceAlarmEvent[]>;
  recordEvent(
    authUser: AuthenticatedFirebaseUser,
    event: Omit<PlaceAlarmEvent, 'createdAtIso'>
  ): Promise<{ event: PlaceAlarmEvent; deduplicated: boolean }>;
  updateEventAction(
    authUser: AuthenticatedFirebaseUser,
    eventId: string,
    actionTaken: PlaceAlarmEvent['actionTaken']
  ): Promise<void>;

  getTaskSnapshotMap(
    authUser: AuthenticatedFirebaseUser
  ): Promise<Record<string, PlaceAlarmTaskSnapshot>>;
  verifyTaskExistsForUser(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<PlaceAlarmTaskSnapshot | null>;
  createTaskForAlarm(
    authUser: AuthenticatedFirebaseUser,
    input: CreateLinkedTaskInput
  ): Promise<CreatedLinkedTaskRecord>;
  markTaskCompleted(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<PlaceAlarmTaskSnapshot | null>;
  startTaskForAlarm(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<{
    task: PlaceAlarmTaskSnapshot;
    session: TaskSessionRecord;
    deduplicated: boolean;
  }>;
}

function makePlaceAlarmId(): string {
  const rand = crypto.randomBytes(4).toString('hex');
  return sanitizeFirestoreId(`pal_${Date.now()}_${rand}`);
}

function makePlaceTaskId(): string {
  const rand = crypto.randomBytes(4).toString('hex');
  return sanitizeFirestoreId(`tsk_${Date.now()}_${rand}`);
}

interface InMemoryPlaceAlarmRuntime {
  alarmsByUser: Record<string, PlaceAlarm[]>;
  eventsByUser: Record<string, PlaceAlarmEvent[]>;
  tasksByUser: Record<string, CreatedLinkedTaskRecord[]>;
  sessionsByUser: Record<string, TaskSessionRecord[]>;
}

function emptyRuntime(): InMemoryPlaceAlarmRuntime {
  return {
    alarmsByUser: {},
    eventsByUser: {},
    tasksByUser: {},
    sessionsByUser: {},
  };
}

export class InMemoryPlaceAlarmStore implements PlaceAlarmStore {
  private data: InMemoryPlaceAlarmRuntime = emptyRuntime();
  private readonly persistPath?: string;
  private readonly notificationStore?: NotificationStore;

  constructor(options?: { persistPath?: string; notificationStore?: NotificationStore }) {
    this.persistPath = options?.persistPath;
    this.notificationStore = options?.notificationStore;
    if (this.persistPath) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk() {
    if (!this.persistPath) return;
    try {
      if (fs.existsSync(this.persistPath)) {
        const raw = fs.readFileSync(this.persistPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<InMemoryPlaceAlarmRuntime>;
        this.data = {
          alarmsByUser: parsed.alarmsByUser ?? {},
          eventsByUser: parsed.eventsByUser ?? {},
          tasksByUser: parsed.tasksByUser ?? {},
          sessionsByUser: parsed.sessionsByUser ?? {},
        };
      }
    } catch {
      // Ignore corrupt local mirror
    }
  }

  private saveToDisk() {
    if (!this.persistPath) return;
    try {
      const dir = path.dirname(this.persistPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.persistPath, JSON.stringify(this.data), { mode: 0o600 });
    } catch {
      // Non-fatal in read-only environments
    }
  }

  seedTask(ownerId: string, task: CreatedLinkedTaskRecord) {
    const list = this.data.tasksByUser[ownerId] ?? [];
    const idx = list.findIndex((t) => t.id === task.id);
    if (idx >= 0) list[idx] = task;
    else list.push(task);
    this.data.tasksByUser[ownerId] = list;
    this.saveToDisk();
  }

  private findAlarmRecord(alarmId: string): { ownerUid: string; alarm: PlaceAlarm } | null {
    for (const [ownerUid, list] of Object.entries(this.data.alarmsByUser)) {
      const found = list.find((a) => a.id === alarmId || a.alarmId === alarmId);
      if (found) return { ownerUid, alarm: found };
    }
    return null;
  }

  async listAlarms(authUser: AuthenticatedFirebaseUser): Promise<PlaceAlarm[]> {
    const list = this.data.alarmsByUser[authUser.uid] ?? [];
    return [...list].sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso));
  }

  async getAlarm(authUser: AuthenticatedFirebaseUser, alarmId: string): Promise<PlaceAlarm | null> {
    const safeId = sanitizeFirestoreId(alarmId);
    const located = this.findAlarmRecord(safeId);
    if (!located) return null;
    if (located.ownerUid !== authUser.uid || located.alarm.userId !== authUser.uid) {
      throw new PlaceAlarmStoreError('Forbidden access to another user Place Alarm.', 403, 'forbidden');
    }
    return located.alarm;
  }

  async createAlarm(
    authUser: AuthenticatedFirebaseUser,
    input: CreatePlaceAlarmInput
  ): Promise<PlaceAlarm> {
    const now = new Date().toISOString();
    const id = input.id ? sanitizeFirestoreId(input.id) : makePlaceAlarmId();
    const alarm: PlaceAlarm = {
      id,
      alarmId: id,
      userId: authUser.uid,
      ...(input.linkedTaskId?.trim() ? { linkedTaskId: sanitizeFirestoreId(input.linkedTaskId) } : {}),
      title: input.title.trim().slice(0, PLACE_ALARM_LIMITS.TITLE_MAX),
      ...(input.description?.trim()
        ? { description: input.description.trim().slice(0, PLACE_ALARM_LIMITS.DESCRIPTION_MAX) }
        : {}),
      locationName: input.locationName.trim().slice(0, PLACE_ALARM_LIMITS.LOCATION_NAME_MAX),
      ...(input.formattedAddress?.trim()
        ? {
            formattedAddress: input.formattedAddress
              .trim()
              .slice(0, PLACE_ALARM_LIMITS.FORMATTED_ADDRESS_MAX),
          }
        : {}),
      ...(input.placeId?.trim() ? { placeId: input.placeId.trim().slice(0, 200) } : {}),
      latitude: Number(input.latitude),
      longitude: Number(input.longitude),
      radiusMeters: clampRadiusMeters(input.radiusMeters),
      triggerType: input.triggerType,
      repeatMode: input.repeatMode,
      selectedDays: Array.from(
        new Set((input.selectedDays ?? []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
      ).sort((a, b) => a - b),
      active: input.active ?? true,
      taskCompletionBehavior: input.taskCompletionBehavior,
      createdAtIso: now,
      updatedAtIso: now,
      lastPresenceState: 'unknown',
      notificationCooldown: clampCooldownSeconds(
        input.notificationCooldown ?? PLACE_ALARM_LIMITS.DEFAULT_COOLDOWN_SECONDS
      ),
      timezone: (input.timezone || PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE).trim(),
    };

    const list = this.data.alarmsByUser[authUser.uid] ?? [];
    const idx = list.findIndex((a) => a.id === id);
    if (idx >= 0) list[idx] = alarm;
    else list.push(alarm);
    this.data.alarmsByUser[authUser.uid] = list;
    this.saveToDisk();
    return alarm;
  }

  async updateAlarm(
    authUser: AuthenticatedFirebaseUser,
    alarmId: string,
    patch: Partial<
      Omit<PlaceAlarm, 'id' | 'alarmId' | 'userId' | 'createdAtIso' | 'updatedAtIso'>
    >
  ): Promise<PlaceAlarm> {
    const existing = await this.getAlarm(authUser, alarmId);
    if (!existing) {
      throw new PlaceAlarmStoreError('Place Alarm not found.', 404, 'not_found');
    }

    const updated: PlaceAlarm = {
      ...existing,
      ...patch,
      id: existing.id,
      alarmId: existing.alarmId,
      userId: authUser.uid,
      createdAtIso: existing.createdAtIso,
      updatedAtIso: new Date().toISOString(),
      ...(patch.radiusMeters !== undefined
        ? { radiusMeters: clampRadiusMeters(patch.radiusMeters) }
        : {}),
      ...(patch.notificationCooldown !== undefined
        ? { notificationCooldown: clampCooldownSeconds(patch.notificationCooldown) }
        : {}),
    };
    if (patch.linkedTaskId === '') {
      delete updated.linkedTaskId;
    }

    const list = this.data.alarmsByUser[authUser.uid] ?? [];
    const idx = list.findIndex((a) => a.id === existing.id);
    if (idx >= 0) list[idx] = updated;
    this.data.alarmsByUser[authUser.uid] = list;
    this.saveToDisk();
    return updated;
  }

  async deleteAlarm(
    authUser: AuthenticatedFirebaseUser,
    alarmId: string
  ): Promise<{ deleted: boolean; deletedEventsCount: number }> {
    const existing = await this.getAlarm(authUser, alarmId);
    if (!existing) {
      return { deleted: false, deletedEventsCount: 0 };
    }

    const alarms = this.data.alarmsByUser[authUser.uid] ?? [];
    this.data.alarmsByUser[authUser.uid] = alarms.filter((a) => a.id !== existing.id);

    const events = this.data.eventsByUser[authUser.uid] ?? [];
    const keptEvents = events.filter((e) => e.alarmId !== existing.id);
    const deletedEventsCount = events.length - keptEvents.length;
    this.data.eventsByUser[authUser.uid] = keptEvents;
    this.saveToDisk();

    return { deleted: true, deletedEventsCount };
  }

  async listEvents(authUser: AuthenticatedFirebaseUser, limit = 100): Promise<PlaceAlarmEvent[]> {
    const list = this.data.eventsByUser[authUser.uid] ?? [];
    return [...list]
      .sort((a, b) => b.occurredAtIso.localeCompare(a.occurredAtIso))
      .slice(0, Math.max(1, limit));
  }

  async recordEvent(
    authUser: AuthenticatedFirebaseUser,
    event: Omit<PlaceAlarmEvent, 'createdAtIso'>
  ): Promise<{ event: PlaceAlarmEvent; deduplicated: boolean }> {
    const list = this.data.eventsByUser[authUser.uid] ?? [];
    const existing = list.find((e) => e.id === event.id);
    if (existing) {
      return { event: existing, deduplicated: true };
    }
    const created: PlaceAlarmEvent = {
      ...event,
      userId: authUser.uid,
      createdAtIso: new Date().toISOString(),
    };
    list.unshift(created);
    this.data.eventsByUser[authUser.uid] = list.slice(0, 250);
    this.saveToDisk();
    return { event: created, deduplicated: false };
  }

  async updateEventAction(
    authUser: AuthenticatedFirebaseUser,
    eventId: string,
    actionTaken: PlaceAlarmEvent['actionTaken']
  ): Promise<void> {
    const list = this.data.eventsByUser[authUser.uid] ?? [];
    const idx = list.findIndex((e) => e.id === eventId);
    if (idx >= 0) {
      list[idx] = { ...list[idx], actionTaken };
      this.data.eventsByUser[authUser.uid] = list;
      this.saveToDisk();
    }
  }

  async getTaskSnapshotMap(
    authUser: AuthenticatedFirebaseUser
  ): Promise<Record<string, PlaceAlarmTaskSnapshot>> {
    const map: Record<string, PlaceAlarmTaskSnapshot> = {};
    if (this.notificationStore) {
      const storeTasks = await this.notificationStore.listTasks(authUser);
      for (const t of storeTasks) {
        map[t.id] = {
          id: t.id,
          title: t.title,
          isDone: t.isDone,
          status: t.status,
          dayDate: t.dayDate,
          scheduledTime: t.scheduledTime,
          estimatedMinutes: t.estimatedMinutes,
        };
      }
    }
    for (const t of this.data.tasksByUser[authUser.uid] ?? []) {
      map[t.id] = {
        id: t.id,
        title: t.title,
        description: t.description,
        priority: t.priority,
        isDone: t.isDone,
        status: t.status,
        dayDate: t.dayDate,
        scheduledTime: t.scheduledTime,
        estimatedMinutes: t.estimatedMinutes,
        targetId: t.targetId,
      };
    }
    return map;
  }

  async verifyTaskExistsForUser(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<PlaceAlarmTaskSnapshot | null> {
    const map = await this.getTaskSnapshotMap(authUser);
    return map[taskId] ?? null;
  }

  async createTaskForAlarm(
    authUser: AuthenticatedFirebaseUser,
    input: CreateLinkedTaskInput
  ): Promise<CreatedLinkedTaskRecord> {
    const id = makePlaceTaskId();
    const estimatedMinutes = Math.min(720, Math.max(5, Math.round(input.estimatedMinutes || 30)));
    const plannedUnits = Math.max(1, Math.round(input.plannedUnits || 1));
    const dayDate = input.dayDate || new Date().toISOString().slice(0, 10);
    const created: CreatedLinkedTaskRecord = {
      id,
      ownerId: authUser.uid,
      targetId: input.targetId?.trim() || 'general',
      monthKey: dayDate.slice(0, 7),
      dayDate,
      title: input.title.trim().slice(0, 200),
      description: input.description?.trim().slice(0, 600),
      category: input.category || 'personal',
      priority: input.priority || 'medium',
      plannedUnits,
      completedUnits: 0,
      unitLabel: (input.unitLabel || 'task').trim().slice(0, 40),
      estimatedMinutes,
      timeBlock: 'anytime',
      isDone: false,
      status: 'pending',
      aiRationale: 'Created with a PaceFlow Place Alarm location trigger.',
    };

    const list = this.data.tasksByUser[authUser.uid] ?? [];
    list.push(created);
    this.data.tasksByUser[authUser.uid] = list;
    this.saveToDisk();

    if (this.notificationStore && 'seedTask' in this.notificationStore) {
      (this.notificationStore as unknown as { seedTask: (uid: string, t: SchedulableNotificationTask) => void }).seedTask(
        authUser.uid,
        {
          id: created.id,
          ownerId: authUser.uid,
          title: created.title,
          dayDate: created.dayDate,
          timeBlock: created.timeBlock,
          estimatedMinutes: created.estimatedMinutes,
          isDone: false,
          status: 'pending',
        }
      );
    }

    return created;
  }

  async markTaskCompleted(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<PlaceAlarmTaskSnapshot | null> {
    const list = this.data.tasksByUser[authUser.uid] ?? [];
    const idx = list.findIndex((t) => t.id === taskId);
    let result: PlaceAlarmTaskSnapshot | null = null;

    if (idx >= 0) {
      const next: CreatedLinkedTaskRecord = {
        ...list[idx],
        isDone: true,
        status: 'done',
        completedUnits: list[idx].plannedUnits,
      };
      list[idx] = next;
      this.data.tasksByUser[authUser.uid] = list;
      this.saveToDisk();
      result = next;
    }

    if (this.notificationStore) {
      const storeTask = await this.notificationStore.getTask(authUser, taskId);
      if (storeTask) {
        await this.notificationStore.updateTaskFields(authUser, taskId, { status: 'done' });
        await this.notificationStore.cancelTaskNotifications(
          authUser,
          taskId,
          'Task marked complete from Place Alarm reminder.'
        );
        if (!result) {
          result = {
            id: storeTask.id,
            title: storeTask.title,
            isDone: true,
            status: 'done',
            dayDate: storeTask.dayDate,
            scheduledTime: storeTask.scheduledTime,
            estimatedMinutes: storeTask.estimatedMinutes,
          };
        }
      }
    }

    return result;
  }

  async startTaskForAlarm(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<{
    task: PlaceAlarmTaskSnapshot;
    session: TaskSessionRecord;
    deduplicated: boolean;
  }> {
    const task = await this.verifyTaskExistsForUser(authUser, taskId);
    if (!task) {
      throw new PlaceAlarmStoreError('Linked task not found.', 404, 'not_found');
    }
    if (task.isDone || task.status === 'done' || task.status === 'cancelled') {
      throw new PlaceAlarmStoreError(
        'Completed or cancelled tasks cannot be started.',
        409,
        'invalid_task_state'
      );
    }

    if (this.notificationStore) {
      const existing = await this.notificationStore.getActiveSessionForTask(authUser, taskId);
      const startedAtIso = existing?.startedAtIso || new Date().toISOString();
      if (!existing) {
        await this.notificationStore.updateTaskFields(authUser, taskId, {
          status: 'in_progress',
          actualStartTime: startedAtIso,
        });
      }
      const session =
        existing ??
        (await this.notificationStore.createTaskSession(authUser, {
          ownerId: authUser.uid,
          taskId,
          taskTitle: task.title,
          status: 'active',
          startedAtIso,
          plannedMinutes: Math.max(5, task.estimatedMinutes || 30),
        }));
      const list = this.data.tasksByUser[authUser.uid] ?? [];
      const idx = list.findIndex((t) => t.id === taskId);
      if (idx >= 0) {
        list[idx] = { ...list[idx], status: 'in_progress' };
        this.saveToDisk();
      }
      return {
        task: { ...task, status: 'in_progress' },
        session,
        deduplicated: Boolean(existing),
      };
    }

    const sessions = this.data.sessionsByUser[authUser.uid] ?? [];
    const existing = sessions.find((s) => s.taskId === taskId && s.status === 'active');
    if (existing) {
      return {
        task: { ...task, status: 'in_progress' },
        session: existing,
        deduplicated: true,
      };
    }

    const startedAtIso = new Date().toISOString();
    const createdSession: TaskSessionRecord = {
      id: sanitizeFirestoreId(`ses_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`),
      ownerId: authUser.uid,
      taskId,
      taskTitle: task.title,
      status: 'active',
      startedAtIso,
      plannedMinutes: Math.max(5, task.estimatedMinutes || 30),
    };
    sessions.push(createdSession);
    this.data.sessionsByUser[authUser.uid] = sessions;
    const list = this.data.tasksByUser[authUser.uid] ?? [];
    const idx = list.findIndex((t) => t.id === taskId);
    if (idx >= 0) {
      list[idx] = { ...list[idx], status: 'in_progress' };
    }
    this.saveToDisk();
    return {
      task: { ...task, status: 'in_progress' },
      session: createdSession,
      deduplicated: false,
    };
  }
}

type FirestoreVal =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { timestampValue: string }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreVal[] } }
  | { mapValue: { fields?: Record<string, FirestoreVal> } };

function encodeVal(val: unknown): FirestoreVal {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) return { arrayValue: { values: val.map((v) => encodeVal(v)) } };
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreVal> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = encodeVal(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function encodeFields(obj: Record<string, unknown>): Record<string, FirestoreVal> {
  const fields: Record<string, FirestoreVal> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = encodeVal(v);
  }
  return fields;
}

function decodeVal(val: FirestoreVal | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('stringValue' in val) return val.stringValue;
  if ('arrayValue' in val) return (val.arrayValue.values ?? []).map(decodeVal);
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = decodeVal(v);
    }
    return out;
  }
  return undefined;
}

function decodeDoc(doc: { name: string; fields?: Record<string, FirestoreVal> }) {
  const id = doc.name.split('/').pop() || '';
  const out: Record<string, unknown> & { id: string } = { id };
  for (const [k, v] of Object.entries(doc.fields ?? {})) {
    out[k] = decodeVal(v);
  }
  return out;
}

const DEFAULT_PLACE_ALARM_CACHE_PATH = path.join(os.tmpdir(), 'paceflow-place-alarms-runtime-v1.json');

export class FirestorePlaceAlarmStore implements PlaceAlarmStore {
  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly baseDocPath: string;
  private readonly baseRestUrl: string;
  private readonly adminDb: Firestore | null = null;
  private readonly runtimeMirror: InMemoryPlaceAlarmStore;
  private readonly notificationStore?: NotificationStore;

  constructor(options?: { cachePath?: string; notificationStore?: NotificationStore }) {
    const cfg = getFirebaseAppletConfig();
    this.projectId = cfg.projectId;
    this.databaseId = cfg.firestoreDatabaseId;
    this.baseDocPath = `projects/${this.projectId}/databases/${this.databaseId}/documents`;
    this.baseRestUrl = `https://firestore.googleapis.com/v1/${this.baseDocPath}`;
    if (hasFirebaseServiceAccount()) {
      this.adminDb = getFirestore(getFirebaseAdminApp(), this.databaseId);
    }
    this.notificationStore = options?.notificationStore;
    this.runtimeMirror = new InMemoryPlaceAlarmStore({
      persistPath: options?.cachePath ?? DEFAULT_PLACE_ALARM_CACHE_PATH,
      notificationStore: options?.notificationStore,
    });
  }

  private async restGetDoc(authUser: AuthenticatedFirebaseUser, relPath: string) {
    const res = await fetch(`${this.baseRestUrl}/${relPath}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${authUser.idToken}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Firestore read failed (${res.status})`);
    const json = (await res.json()) as { name: string; fields?: Record<string, FirestoreVal> };
    return decodeDoc(json);
  }

  private async restQuerySubcollection(
    authUser: AuthenticatedFirebaseUser,
    collectionId: string,
    filterField: 'userId' | 'ownerId',
    limit = 200
  ) {
    const res = await fetch(`${this.baseRestUrl}/users/${authUser.uid}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authUser.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId }],
          where: {
            fieldFilter: {
              field: { fieldPath: filterField },
              op: 'EQUAL',
              value: { stringValue: authUser.uid },
            },
          },
          limit,
        },
      }),
    });
    if (!res.ok) throw new Error(`Firestore query failed (${res.status})`);
    const rows = (await res.json()) as Array<{
      document?: { name: string; fields?: Record<string, FirestoreVal> };
    }>;
    return rows.filter((r) => Boolean(r.document)).map((r) => decodeDoc(r.document!));
  }

  private async restUpsertDoc(
    authUser: AuthenticatedFirebaseUser,
    relPath: string,
    fieldsObj: Record<string, unknown>,
    isCreate: boolean,
    withCreatedAt: boolean,
    withUpdatedAt = true
  ) {
    const transforms: Array<Record<string, unknown>> = [];
    if (withCreatedAt && isCreate) {
      transforms.push({ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' });
    }
    if (withUpdatedAt) {
      transforms.push({ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' });
    }
    const write: Record<string, unknown> = {
      update: {
        name: `${this.baseDocPath}/${relPath}`,
        fields: encodeFields(fieldsObj),
      },
      ...(transforms.length > 0 ? { updateTransforms: transforms } : {}),
    };
    if (isCreate) {
      write.currentDocument = { exists: false };
    } else {
      write.currentDocument = { exists: true };
      write.updateMask = {
        fieldPaths: Object.keys(fieldsObj).filter((k) => fieldsObj[k] !== undefined),
      };
    }

    const res = await fetch(`${this.baseRestUrl}:commit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authUser.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ writes: [write] }),
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Firestore write failed (${res.status}): ${txt.slice(0, 180)}`);
    }
  }

  private async restDeleteDoc(authUser: AuthenticatedFirebaseUser, relPath: string) {
    const res = await fetch(`${this.baseRestUrl}/${relPath}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authUser.idToken}` },
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Firestore delete failed (${res.status})`);
    }
  }

  private normalizeAlarmDoc(raw: Record<string, unknown> & { id: string }): PlaceAlarm {
    return {
      id: raw.id,
      alarmId: String(raw.alarmId || raw.id),
      userId: String(raw.userId || ''),
      ...(typeof raw.linkedTaskId === 'string' && raw.linkedTaskId ? { linkedTaskId: raw.linkedTaskId } : {}),
      title: String(raw.title || 'Location Reminder'),
      ...(typeof raw.description === 'string' && raw.description ? { description: raw.description } : {}),
      locationName: String(raw.locationName || 'Saved Place'),
      ...(typeof raw.formattedAddress === 'string' && raw.formattedAddress
        ? { formattedAddress: raw.formattedAddress }
        : {}),
      ...(typeof raw.placeId === 'string' && raw.placeId ? { placeId: raw.placeId } : {}),
      latitude: Number(raw.latitude ?? 0),
      longitude: Number(raw.longitude ?? 0),
      radiusMeters: clampRadiusMeters(Number(raw.radiusMeters ?? 250)),
      triggerType: (raw.triggerType as PlaceAlarm['triggerType']) || 'ENTER',
      repeatMode: (raw.repeatMode as PlaceAlarm['repeatMode']) || 'EVERY_ENTRY',
      selectedDays: Array.isArray(raw.selectedDays)
        ? raw.selectedDays.filter((d): d is number => typeof d === 'number')
        : [],
      active: raw.active !== false,
      taskCompletionBehavior:
        (raw.taskCompletionBehavior as PlaceAlarm['taskCompletionBehavior']) || 'disable_alarm',
      createdAtIso: String(raw.createdAtIso || raw.createdAt || new Date().toISOString()),
      updatedAtIso: String(raw.updatedAtIso || raw.updatedAt || new Date().toISOString()),
      ...(typeof raw.lastTriggeredAtIso === 'string' ? { lastTriggeredAtIso: raw.lastTriggeredAtIso } : {}),
      ...(raw.lastTriggeredLocation && typeof raw.lastTriggeredLocation === 'object'
        ? { lastTriggeredLocation: raw.lastTriggeredLocation as PlaceAlarm['lastTriggeredLocation'] }
        : {}),
      ...(typeof raw.lastPresenceState === 'string'
        ? { lastPresenceState: raw.lastPresenceState as PlaceAlarm['lastPresenceState'] }
        : {}),
      notificationCooldown: clampCooldownSeconds(Number(raw.notificationCooldown ?? 300)),
      timezone: String(raw.timezone || PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE),
      ...(typeof raw.snoozedUntilIso === 'string' ? { snoozedUntilIso: raw.snoozedUntilIso } : {}),
      ...(typeof raw.snoozeKey === 'string' ? { snoozeKey: raw.snoozeKey } : {}),
    };
  }

  async listAlarms(authUser: AuthenticatedFirebaseUser): Promise<PlaceAlarm[]> {
    try {
      const docs = this.adminDb
        ? (
            await this.adminDb
              .collection(`users/${authUser.uid}/placeAlarms`)
              .where('userId', '==', authUser.uid)
              .get()
          ).docs.map((d) => ({ id: d.id, ...d.data() }))
        : await this.restQuerySubcollection(authUser, 'placeAlarms', 'userId', 200);

      if (docs.length > 0) {
        const normalized = docs.map((d) => this.normalizeAlarmDoc(d));
        for (const alarm of normalized) {
          const existsInMirror = await this.runtimeMirror.getAlarm(authUser, alarm.id).catch(() => null);
          if (!existsInMirror) {
            await this.runtimeMirror.createAlarm(authUser, {
              id: alarm.id,
              linkedTaskId: alarm.linkedTaskId,
              title: alarm.title,
              description: alarm.description,
              locationName: alarm.locationName,
              formattedAddress: alarm.formattedAddress,
              placeId: alarm.placeId,
              latitude: alarm.latitude,
              longitude: alarm.longitude,
              radiusMeters: alarm.radiusMeters,
              triggerType: alarm.triggerType,
              repeatMode: alarm.repeatMode,
              selectedDays: alarm.selectedDays,
              active: alarm.active,
              taskCompletionBehavior: alarm.taskCompletionBehavior,
              notificationCooldown: alarm.notificationCooldown,
              timezone: alarm.timezone,
            });
          }
        }
        return normalized.sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso));
      }
    } catch {
      // Fallback cleanly to durable mirror
    }
    return this.runtimeMirror.listAlarms(authUser);
  }

  async getAlarm(authUser: AuthenticatedFirebaseUser, alarmId: string): Promise<PlaceAlarm | null> {
    const safeId = sanitizeFirestoreId(alarmId);
    const mirrorHit = await this.runtimeMirror.getAlarm(authUser, safeId);
    if (mirrorHit) return mirrorHit;

    try {
      const d = this.adminDb
        ? await this.adminDb
            .doc(`users/${authUser.uid}/placeAlarms/${safeId}`)
            .get()
            .then((s) => (s.exists ? { id: s.id, ...s.data() } : null))
        : await this.restGetDoc(authUser, `users/${authUser.uid}/placeAlarms/${safeId}`);

      if (d) {
        const alarm = this.normalizeAlarmDoc(d);
        if (alarm.userId !== authUser.uid) {
          throw new PlaceAlarmStoreError('Forbidden access to another user Place Alarm.', 403, 'forbidden');
        }
        return alarm;
      }
    } catch (err) {
      if (err instanceof PlaceAlarmStoreError) throw err;
    }
    return null;
  }

  async createAlarm(
    authUser: AuthenticatedFirebaseUser,
    input: CreatePlaceAlarmInput
  ): Promise<PlaceAlarm> {
    const created = await this.runtimeMirror.createAlarm(authUser, input);
    const payload: Record<string, unknown> = {
      alarmId: created.alarmId,
      userId: authUser.uid,
      ...(created.linkedTaskId ? { linkedTaskId: created.linkedTaskId } : {}),
      title: created.title,
      ...(created.description ? { description: created.description } : {}),
      locationName: created.locationName,
      ...(created.formattedAddress ? { formattedAddress: created.formattedAddress } : {}),
      ...(created.placeId ? { placeId: created.placeId } : {}),
      latitude: created.latitude,
      longitude: created.longitude,
      radiusMeters: created.radiusMeters,
      triggerType: created.triggerType,
      repeatMode: created.repeatMode,
      selectedDays: created.selectedDays,
      active: created.active,
      taskCompletionBehavior: created.taskCompletionBehavior,
      lastPresenceState: created.lastPresenceState || 'unknown',
      notificationCooldown: created.notificationCooldown,
      timezone: created.timezone,
    };

    try {
      if (this.adminDb) {
        await this.adminDb.doc(`users/${authUser.uid}/placeAlarms/${created.id}`).set({
          ...payload,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        await this.restUpsertDoc(
          authUser,
          `users/${authUser.uid}/placeAlarms/${created.id}`,
          payload,
          true,
          true
        );
      }
    } catch (err) {
      console.warn('[PlaceAlarms] Firestore create sync skipped:', String(err instanceof Error ? err.message : err));
    }
    return created;
  }

  async updateAlarm(
    authUser: AuthenticatedFirebaseUser,
    alarmId: string,
    patch: Partial<
      Omit<PlaceAlarm, 'id' | 'alarmId' | 'userId' | 'createdAtIso' | 'updatedAtIso'>
    >
  ): Promise<PlaceAlarm> {
    const updated = await this.runtimeMirror.updateAlarm(authUser, alarmId, patch);
    const safeId = sanitizeFirestoreId(updated.id);
    const firestorePatch: Record<string, unknown> = {};
    const allowedKeys = [
      'linkedTaskId',
      'title',
      'description',
      'locationName',
      'formattedAddress',
      'placeId',
      'latitude',
      'longitude',
      'radiusMeters',
      'triggerType',
      'repeatMode',
      'selectedDays',
      'active',
      'taskCompletionBehavior',
      'lastTriggeredAtIso',
      'lastTriggeredLocation',
      'lastPresenceState',
      'notificationCooldown',
      'timezone',
      'snoozedUntilIso',
      'snoozeKey',
    ] as const;
    for (const k of allowedKeys) {
      if (patch[k] !== undefined) {
        const val = updated[k];
        if (k === 'linkedTaskId' && !val) {
          continue;
        }
        if (val !== undefined) {
          firestorePatch[k] = val;
        }
      }
    }

    try {
      if (Object.keys(firestorePatch).length > 0) {
        if (this.adminDb) {
          await this.adminDb.doc(`users/${authUser.uid}/placeAlarms/${safeId}`).update({
            ...firestorePatch,
            updatedAt: FieldValue.serverTimestamp(),
          });
        } else {
          await this.restUpsertDoc(
            authUser,
            `users/${authUser.uid}/placeAlarms/${safeId}`,
            firestorePatch,
            false,
            false
          );
        }
      }
    } catch (err) {
      console.warn('[PlaceAlarms] Firestore update sync skipped:', String(err instanceof Error ? err.message : err));
    }
    return updated;
  }

  async deleteAlarm(
    authUser: AuthenticatedFirebaseUser,
    alarmId: string
  ): Promise<{ deleted: boolean; deletedEventsCount: number }> {
    const safeId = sanitizeFirestoreId(alarmId);
    const mirrorRes = await this.runtimeMirror.deleteAlarm(authUser, safeId);
    let firestoreEventsDeleted = 0;

    try {
      if (this.adminDb) {
        const eventsSnap = await this.adminDb
          .collection(`users/${authUser.uid}/placeAlarmEvents`)
          .where('userId', '==', authUser.uid)
          .where('alarmId', '==', safeId)
          .get();
        const batch = this.adminDb.batch();
        batch.delete(this.adminDb.doc(`users/${authUser.uid}/placeAlarms/${safeId}`));
        for (const docSnap of eventsSnap.docs) {
          batch.delete(docSnap.ref);
          firestoreEventsDeleted += 1;
        }
        await batch.commit();
      } else {
        await this.restDeleteDoc(authUser, `users/${authUser.uid}/placeAlarms/${safeId}`);
        const events = await this.restQuerySubcollection(authUser, 'placeAlarmEvents', 'userId', 200);
        for (const ev of events) {
          if (ev.alarmId === safeId) {
            await this.restDeleteDoc(authUser, `users/${authUser.uid}/placeAlarmEvents/${ev.id}`);
            firestoreEventsDeleted += 1;
          }
        }
      }
    } catch {
      // Non-fatal
    }

    return {
      deleted: mirrorRes.deleted || firestoreEventsDeleted > 0,
      deletedEventsCount: Math.max(mirrorRes.deletedEventsCount, firestoreEventsDeleted),
    };
  }

  async listEvents(authUser: AuthenticatedFirebaseUser, limit = 100): Promise<PlaceAlarmEvent[]> {
    try {
      const docs: Array<Record<string, unknown> & { id: string }> = this.adminDb
        ? (
            await this.adminDb
              .collection(`users/${authUser.uid}/placeAlarmEvents`)
              .where('userId', '==', authUser.uid)
              .get()
          ).docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
        : await this.restQuerySubcollection(authUser, 'placeAlarmEvents', 'userId', limit);
      if (docs.length > 0) {
        return docs
          .map((d) => ({
            id: d.id,
            alarmId: String(d.alarmId || ''),
            userId: String(d.userId || authUser.uid),
            ...(typeof d.linkedTaskId === 'string' && d.linkedTaskId
              ? { linkedTaskId: d.linkedTaskId }
              : {}),
            alarmTitle: String(d.alarmTitle || ''),
            locationName: String(d.locationName || ''),
            transition: (d.transition === 'EXIT' ? 'EXIT' : 'ENTER') as 'ENTER' | 'EXIT',
            distanceMeters: Number(d.distanceMeters ?? 0),
            accuracyMeters: Number(d.accuracyMeters ?? 0),
            occurredAtIso: String(d.occurredAtIso || new Date().toISOString()),
            deliveredPush: Boolean(d.deliveredPush),
            ...(typeof d.groupKey === 'string' ? { groupKey: d.groupKey } : {}),
            ...(typeof d.actionTaken === 'string'
              ? { actionTaken: d.actionTaken as PlaceAlarmEvent['actionTaken'] }
              : {}),
            createdAtIso: String(d.createdAtIso || d.createdAt || new Date().toISOString()),
          }))
          .sort((a, b) => b.occurredAtIso.localeCompare(a.occurredAtIso))
          .slice(0, limit);
      }
    } catch {
      // Fallback to mirror
    }
    return this.runtimeMirror.listEvents(authUser, limit);
  }

  async recordEvent(
    authUser: AuthenticatedFirebaseUser,
    event: Omit<PlaceAlarmEvent, 'createdAtIso'>
  ): Promise<{ event: PlaceAlarmEvent; deduplicated: boolean }> {
    const mirrorResult = await this.runtimeMirror.recordEvent(authUser, event);
    if (mirrorResult.deduplicated) return mirrorResult;

    const payload: Record<string, unknown> = {
      alarmId: mirrorResult.event.alarmId,
      userId: authUser.uid,
      ...(mirrorResult.event.linkedTaskId ? { linkedTaskId: mirrorResult.event.linkedTaskId } : {}),
      alarmTitle: mirrorResult.event.alarmTitle,
      locationName: mirrorResult.event.locationName,
      transition: mirrorResult.event.transition,
      distanceMeters: mirrorResult.event.distanceMeters,
      accuracyMeters: mirrorResult.event.accuracyMeters,
      occurredAtIso: mirrorResult.event.occurredAtIso,
      deliveredPush: mirrorResult.event.deliveredPush,
      ...(mirrorResult.event.groupKey ? { groupKey: mirrorResult.event.groupKey } : {}),
    };

    try {
      const safeId = sanitizeFirestoreId(mirrorResult.event.id);
      if (this.adminDb) {
        await this.adminDb.doc(`users/${authUser.uid}/placeAlarmEvents/${safeId}`).set({
          ...payload,
          createdAt: FieldValue.serverTimestamp(),
        });
      } else {
        await this.restUpsertDoc(
          authUser,
          `users/${authUser.uid}/placeAlarmEvents/${safeId}`,
          payload,
          true,
          true,
          false
        );
      }
    } catch {
      // Non-fatal
    }
    return mirrorResult;
  }

  async updateEventAction(
    authUser: AuthenticatedFirebaseUser,
    eventId: string,
    actionTaken: PlaceAlarmEvent['actionTaken']
  ): Promise<void> {
    await this.runtimeMirror.updateEventAction(authUser, eventId, actionTaken);
    if (!actionTaken) return;
    const safeId = sanitizeFirestoreId(eventId);
    try {
      if (this.adminDb) {
        await this.adminDb
          .doc(`users/${authUser.uid}/placeAlarmEvents/${safeId}`)
          .update({ actionTaken });
      } else {
        await this.restUpsertDoc(
          authUser,
          `users/${authUser.uid}/placeAlarmEvents/${safeId}`,
          { actionTaken },
          false,
          false,
          false
        );
      }
    } catch {
      // Non-fatal
    }
  }

  async getTaskSnapshotMap(
    authUser: AuthenticatedFirebaseUser
  ): Promise<Record<string, PlaceAlarmTaskSnapshot>> {
    const map = await this.runtimeMirror.getTaskSnapshotMap(authUser);
    try {
      const docs: Array<Record<string, unknown> & { id: string }> = this.adminDb
        ? (
            await this.adminDb
              .collection(`users/${authUser.uid}/tasks`)
              .where('ownerId', '==', authUser.uid)
              .get()
          ).docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
        : await this.restQuerySubcollection(authUser, 'tasks', 'ownerId', 250);

      for (const d of docs) {
        map[d.id] = {
          id: d.id,
          title: String(d.title || 'Untitled Task'),
          description: typeof d.description === 'string' ? d.description : undefined,
          priority: (d.priority as PlaceAlarmTaskSnapshot['priority']) || undefined,
          isDone: Boolean(d.isDone),
          status: typeof d.status === 'string' ? d.status : undefined,
          dayDate: typeof d.dayDate === 'string' ? d.dayDate : undefined,
          scheduledTime: typeof d.scheduledTime === 'string' ? d.scheduledTime : undefined,
          estimatedMinutes: typeof d.estimatedMinutes === 'number' ? d.estimatedMinutes : undefined,
          targetId: typeof d.targetId === 'string' ? d.targetId : undefined,
        };
      }
    } catch {
      // Fallback to mirror map
    }
    return map;
  }

  async verifyTaskExistsForUser(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<PlaceAlarmTaskSnapshot | null> {
    const safeId = sanitizeFirestoreId(taskId);
    try {
      const d: (Record<string, unknown> & { id: string }) | null = this.adminDb
        ? await this.adminDb
            .doc(`users/${authUser.uid}/tasks/${safeId}`)
            .get()
            .then((s) => (s.exists ? { id: s.id, ...(s.data() as Record<string, unknown>) } : null))
        : await this.restGetDoc(authUser, `users/${authUser.uid}/tasks/${safeId}`);
      if (d) {
        if (d.ownerId && d.ownerId !== authUser.uid) {
          throw new PlaceAlarmStoreError('Forbidden access to another user task.', 403, 'forbidden');
        }
        return {
          id: d.id,
          title: String(d.title || 'Untitled Task'),
          description: typeof d.description === 'string' ? d.description : undefined,
          priority: (d.priority as PlaceAlarmTaskSnapshot['priority']) || undefined,
          isDone: Boolean(d.isDone),
          status: typeof d.status === 'string' ? d.status : undefined,
          dayDate: typeof d.dayDate === 'string' ? d.dayDate : undefined,
          scheduledTime: typeof d.scheduledTime === 'string' ? d.scheduledTime : undefined,
          estimatedMinutes: typeof d.estimatedMinutes === 'number' ? d.estimatedMinutes : undefined,
          targetId: typeof d.targetId === 'string' ? d.targetId : undefined,
        };
      }
    } catch (err) {
      if (err instanceof PlaceAlarmStoreError) throw err;
    }
    return this.runtimeMirror.verifyTaskExistsForUser(authUser, safeId);
  }

  async createTaskForAlarm(
    authUser: AuthenticatedFirebaseUser,
    input: CreateLinkedTaskInput
  ): Promise<CreatedLinkedTaskRecord> {
    const created = await this.runtimeMirror.createTaskForAlarm(authUser, input);
    const payload = {
      ownerId: authUser.uid,
      targetId: created.targetId,
      monthKey: created.monthKey,
      dayDate: created.dayDate,
      title: created.title,
      ...(created.description ? { description: created.description } : {}),
      category: created.category,
      priority: created.priority,
      plannedUnits: created.plannedUnits,
      completedUnits: 0,
      unitLabel: created.unitLabel,
      estimatedMinutes: created.estimatedMinutes,
      timeBlock: created.timeBlock,
      isDone: false,
      status: 'pending',
      isCustom: true,
      aiRationale: created.aiRationale,
    };

    try {
      if (this.adminDb) {
        await this.adminDb.doc(`users/${authUser.uid}/tasks/${created.id}`).set({
          ...payload,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        await this.restUpsertDoc(
          authUser,
          `users/${authUser.uid}/tasks/${created.id}`,
          payload,
          true,
          true
        );
      }
    } catch (err) {
      console.warn('[PlaceAlarms] Firestore task creation skipped:', String(err instanceof Error ? err.message : err));
    }

    return created;
  }

  async markTaskCompleted(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<PlaceAlarmTaskSnapshot | null> {
    const mirrorResult = await this.runtimeMirror.markTaskCompleted(authUser, taskId);
    const safeId = sanitizeFirestoreId(taskId);
    const existing = await this.verifyTaskExistsForUser(authUser, safeId);
    const completedUnits = Math.max(1, Number((existing as { plannedUnits?: number } | null)?.plannedUnits ?? 1));

    try {
      const patch = {
        isDone: true,
        status: 'done',
        completedUnits,
      };
      if (this.adminDb) {
        await this.adminDb.doc(`users/${authUser.uid}/tasks/${safeId}`).update({
          ...patch,
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        await this.restUpsertDoc(
          authUser,
          `users/${authUser.uid}/tasks/${safeId}`,
          patch,
          false,
          false
        );
      }
    } catch {
      // Non-fatal
    }

    if (existing) {
      return { ...existing, isDone: true, status: 'done' };
    }
    return mirrorResult;
  }

  async startTaskForAlarm(
    authUser: AuthenticatedFirebaseUser,
    taskId: string
  ): Promise<{
    task: PlaceAlarmTaskSnapshot;
    session: TaskSessionRecord;
    deduplicated: boolean;
  }> {
    return this.runtimeMirror.startTaskForAlarm(authUser, taskId);
  }
}
