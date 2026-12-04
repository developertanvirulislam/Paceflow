export const DEFAULT_USER_TIMEZONE = 'Asia/Dhaka';

export type WeekdayNumber = 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0 = Sun ... 6 = Sat

export type ClassExceptionAction = 'cancel' | 'reschedule' | 'modify' | 'extra';

export interface ClassRoutine {
  id: string;
  ownerId: string;
  courseName: string;
  courseCode: string;
  dayOfWeek: WeekdayNumber;
  startTime: string; // HH:MM 24h
  endTime: string; // HH:MM 24h
  location: string;
  teacherName?: string;
  semesterStartDate: string; // YYYY-MM-DD
  semesterEndDate: string; // YYYY-MM-DD
  prepBufferMinutes: number; // 0..180
  travelBufferMinutes: number; // 0..180
  enabled: boolean;
  notes?: string;
  createdAtIso?: string;
  updatedAtIso?: string;
}

export interface ClassScheduleException {
  id: string;
  ownerId: string;
  routineId?: string; // omitted/empty for action === 'extra'
  date: string; // YYYY-MM-DD original occurrence date (or date of extra class)
  action: ClassExceptionAction;
  rescheduledToDate?: string; // YYYY-MM-DD when moved to a different calendar date
  overrideCourseName?: string;
  overrideCourseCode?: string;
  overrideStartTime?: string; // HH:MM
  overrideEndTime?: string; // HH:MM
  overrideLocation?: string;
  overrideTeacherName?: string;
  overridePrepBufferMinutes?: number;
  overrideTravelBufferMinutes?: number;
  reason?: string;
  createdAtIso?: string;
  updatedAtIso?: string;
}

export interface BlockedTimeWindow {
  id?: string;
  dayDate: string;
  startTime: string;
  endTime: string;
  title: string;
  durationMinutes?: number;
}

export interface EffectiveClassSession {
  sessionKey: string;
  date: string;
  dayOfWeek: WeekdayNumber;
  routineId?: string;
  exceptionId?: string;
  courseName: string;
  courseCode: string;
  classStartTime: string;
  classEndTime: string;
  blockedStartTime: string;
  blockedEndTime: string;
  prepBufferMinutes: number;
  travelBufferMinutes: number;
  classDurationMinutes: number;
  totalBlockedMinutes: number;
  location: string;
  teacherName?: string;
  status: 'scheduled' | 'modified' | 'rescheduled' | 'extra' | 'cancelled';
  isModified: boolean;
  isExtra: boolean;
  isCancelled: boolean;
  originalDate?: string;
  rescheduledToDate?: string;
  reason?: string;
}

export interface SchedulableTaskLike {
  id: string;
  title: string;
  dayDate: string;
  scheduledTime?: string;
  timeBlock?: string;
  estimatedMinutes: number;
  isDone?: boolean;
  status?: 'pending' | 'in_progress' | 'partially_complete' | 'unscheduled' | 'done' | 'cancelled' | (string & {});
  locked?: boolean;
  targetId?: string;
  category?: string;
  plannedUnits?: number;
  unitLabel?: string;
  priority?: 'high' | 'medium' | 'low' | string;
  dueDate?: string;
  scheduleRevision?: number;
}

export interface ClassTaskOverlap {
  taskId: string;
  taskTitle: string;
  dayDate: string;
  taskStartTime: string;
  taskEndTime: string;
  sessionKey: string;
  courseLabel: string;
  blockedStartTime: string;
  blockedEndTime: string;
  overlapMinutes: number;
  sessionStatus: EffectiveClassSession['status'];
}

export const WEEKDAY_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
export const WEEKDAY_NAMES_FULL = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export const CLASS_FIELD_LIMITS = {
  COURSE_NAME_MAX: 120,
  COURSE_CODE_MAX: 32,
  LOCATION_MAX: 120,
  TEACHER_NAME_MAX: 100,
  NOTES_MAX: 400,
  REASON_MAX: 240,
  BUFFER_MAX: 180,
} as const;

export function isValidDateStr(dateStr: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(dateStr);
}

export function isValidHHMM(timeStr: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(timeStr);
}

export function hhmmToMinutes(hhmm: string): number {
  const [hStr, mStr] = String(hhmm || '').split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return Math.max(0, Math.min(24 * 60, h * 60 + m));
}

export function minutesToHHMM(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function getDayOfWeekFromDateStr(dateStr: string): WeekdayNumber {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
  return dt.getUTCDay() as WeekdayNumber;
}

export function addDaysToDateStr(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function enumerateDateRange(startDate: string, endDate: string): string[] {
  if (!isValidDateStr(startDate) || !isValidDateStr(endDate) || startDate > endDate) {
    return [];
  }
  const dates: string[] = [];
  let current = startDate;
  for (let guard = 0; guard < 180 && current <= endDate; guard++) {
    dates.push(current);
    current = addDaysToDateStr(current, 1);
  }
  return dates;
}

export function getTodayDateInTimeZone(
  timeZone: string = DEFAULT_USER_TIMEZONE,
  now: Date = new Date()
): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch {
    // fallback below
  }
  return now.toISOString().slice(0, 10);
}

export function getCurrentHHMMInTimeZone(
  timeZone: string = DEFAULT_USER_TIMEZONE,
  now: Date = new Date()
): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const hour = parts.find((p) => p.type === 'hour')?.value;
    const minute = parts.find((p) => p.type === 'minute')?.value;
    if (hour && minute) {
      const normalizedHour = hour === '24' ? '00' : hour;
      return `${normalizedHour}:${minute}`;
    }
  } catch {
    // fallback below
  }
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

/**
 * Converts a wall-clock YYYY-MM-DD + HH:MM in an IANA timezone (e.g. Asia/Dhaka) into UTC epoch ms.
 * Uses binary convergence with Intl.DateTimeFormat so DST transitions and arbitrary timezones work cleanly.
 */
export function zonedDateTimeToUtcMs(
  dateStr: string,
  hhmm: string,
  timeZone: string = DEFAULT_USER_TIMEZONE
): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const targetAsUtc = Date.UTC(y || 2026, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0, 0);

  const readZonedAsUtc = (epochMs: number): number => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(epochMs));
    const py = Number(parts.find((p) => p.type === 'year')?.value ?? y);
    const pm = Number(parts.find((p) => p.type === 'month')?.value ?? m);
    const pd = Number(parts.find((p) => p.type === 'day')?.value ?? d);
    let ph = Number(parts.find((p) => p.type === 'hour')?.value ?? hh);
    if (ph === 24) ph = 0;
    const pmin = Number(parts.find((p) => p.type === 'minute')?.value ?? mm);
    const psec = Number(parts.find((p) => p.type === 'second')?.value ?? 0);
    return Date.UTC(py, pm - 1, pd, ph, pmin, psec, 0);
  };

  try {
    let guess = targetAsUtc;
    for (let i = 0; i < 3; i++) {
      const observed = readZonedAsUtc(guess);
      const diff = targetAsUtc - observed;
      if (diff === 0) break;
      guess += diff;
    }
    return guess;
  } catch {
    // Fallback to Asia/Dhaka (+06:00) offset if invalid timezone passed
    return targetAsUtc - 6 * 60 * 60 * 1000;
  }
}

export function validateClassRoutineInput(input: {
  courseName: string;
  courseCode: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  location: string;
  semesterStartDate: string;
  semesterEndDate: string;
  prepBufferMinutes: number;
  travelBufferMinutes: number;
}): { valid: true } | { valid: false; error: string } {
  if (!String(input.courseName || '').trim()) {
    return { valid: false, error: 'Course name is required.' };
  }
  if (!Number.isInteger(input.dayOfWeek) || input.dayOfWeek < 0 || input.dayOfWeek > 6) {
    return { valid: false, error: 'Weekday must be between Sunday (0) and Saturday (6).' };
  }
  if (!isValidHHMM(input.startTime) || !isValidHHMM(input.endTime)) {
    return { valid: false, error: 'Start and end time must use 24-hour HH:MM format.' };
  }
  if (hhmmToMinutes(input.endTime) <= hhmmToMinutes(input.startTime)) {
    return { valid: false, error: 'End time must be strictly after start time.' };
  }
  if (!isValidDateStr(input.semesterStartDate) || !isValidDateStr(input.semesterEndDate)) {
    return { valid: false, error: 'Effective start and end dates must use YYYY-MM-DD format.' };
  }
  if (input.semesterEndDate < input.semesterStartDate) {
    return { valid: false, error: 'Effective end date cannot be before start date.' };
  }
  if (!String(input.location || '').trim()) {
    return { valid: false, error: 'Classroom or location is required.' };
  }
  if (
    !Number.isFinite(input.prepBufferMinutes) ||
    input.prepBufferMinutes < 0 ||
    input.prepBufferMinutes > CLASS_FIELD_LIMITS.BUFFER_MAX
  ) {
    return {
      valid: false,
      error: `Preparation buffer must be between 0 and ${CLASS_FIELD_LIMITS.BUFFER_MAX} minutes.`,
    };
  }
  if (
    !Number.isFinite(input.travelBufferMinutes) ||
    input.travelBufferMinutes < 0 ||
    input.travelBufferMinutes > CLASS_FIELD_LIMITS.BUFFER_MAX
  ) {
    return {
      valid: false,
      error: `Travel buffer must be between 0 and ${CLASS_FIELD_LIMITS.BUFFER_MAX} minutes.`,
    };
  }
  return { valid: true };
}

function buildEffectiveSession(params: {
  sessionKey: string;
  date: string;
  routineId?: string;
  exceptionId?: string;
  courseName: string;
  courseCode: string;
  classStartTime: string;
  classEndTime: string;
  prepBufferMinutes: number;
  travelBufferMinutes: number;
  location: string;
  teacherName?: string;
  status: EffectiveClassSession['status'];
  originalDate?: string;
  rescheduledToDate?: string;
  reason?: string;
}): EffectiveClassSession {
  const startMin = hhmmToMinutes(params.classStartTime);
  const endMin = Math.max(startMin + 5, hhmmToMinutes(params.classEndTime));
  const prep = Math.max(0, Math.min(CLASS_FIELD_LIMITS.BUFFER_MAX, Math.round(params.prepBufferMinutes)));
  const travel = Math.max(
    0,
    Math.min(CLASS_FIELD_LIMITS.BUFFER_MAX, Math.round(params.travelBufferMinutes))
  );
  const blockedStartMin = Math.max(0, startMin - prep - travel);
  const classDurationMinutes = endMin - startMin;
  const totalBlockedMinutes = endMin - blockedStartMin;

  return {
    sessionKey: params.sessionKey,
    date: params.date,
    dayOfWeek: getDayOfWeekFromDateStr(params.date),
    routineId: params.routineId,
    exceptionId: params.exceptionId,
    courseName: params.courseName,
    courseCode: params.courseCode,
    classStartTime: minutesToHHMM(startMin),
    classEndTime: minutesToHHMM(endMin),
    blockedStartTime: minutesToHHMM(blockedStartMin),
    blockedEndTime: minutesToHHMM(endMin),
    prepBufferMinutes: prep,
    travelBufferMinutes: travel,
    classDurationMinutes,
    totalBlockedMinutes,
    location: params.location,
    ...(params.teacherName ? { teacherName: params.teacherName } : {}),
    status: params.status,
    isModified: params.status === 'modified' || params.status === 'rescheduled',
    isExtra: params.status === 'extra',
    isCancelled: params.status === 'cancelled',
    ...(params.originalDate ? { originalDate: params.originalDate } : {}),
    ...(params.rescheduledToDate ? { rescheduledToDate: params.rescheduledToDate } : {}),
    ...(params.reason ? { reason: params.reason } : {}),
  };
}

/**
 * Merges recurring ClassRoutine templates with date-level ClassScheduleExceptions
 * over `dates` without creating duplicate occurrences on any day.
 */
export function computeEffectiveClassSessions(params: {
  routines: ClassRoutine[];
  exceptions: ClassScheduleException[];
  dates: string[];
  includeCancelled?: boolean;
}): EffectiveClassSession[] {
  const includeCancelled = Boolean(params.includeCancelled);
  const dateSet = new Set(params.dates.filter(isValidDateStr));
  if (dateSet.size === 0) return [];

  const routineById = new Map<string, ClassRoutine>();
  for (const r of params.routines) {
    if (r?.id) routineById.set(r.id, r);
  }

  // Track exceptions keyed by `${routineId}::${originalDate}`
  // Latest exception in array wins if multiple records target the same occurrence
  const exceptionByRoutineAndDate = new Map<string, ClassScheduleException>();
  const extraExceptions: ClassScheduleException[] = [];
  const rescheduledArrivals: ClassScheduleException[] = [];

  for (const ex of params.exceptions) {
    if (!ex || !isValidDateStr(ex.date)) continue;
    if (ex.action === 'extra' || !ex.routineId) {
      extraExceptions.push(ex);
      continue;
    }
    const key = `${ex.routineId}::${ex.date}`;
    exceptionByRoutineAndDate.set(key, ex);
  }

  for (const ex of exceptionByRoutineAndDate.values()) {
    if (ex.action === 'reschedule') {
      const targetDate = ex.rescheduledToDate && isValidDateStr(ex.rescheduledToDate)
        ? ex.rescheduledToDate
        : ex.date;
      if (targetDate !== ex.date && dateSet.has(targetDate)) {
        rescheduledArrivals.push(ex);
      }
    }
  }

  const sessions: EffectiveClassSession[] = [];
  const emittedKeys = new Set<string>();

  for (const dateStr of Array.from(dateSet).sort()) {
    const dow = getDayOfWeekFromDateStr(dateStr);

    // 1. Recurring routines matching this date & weekday
    for (const r of params.routines) {
      if (!r || !r.enabled) continue;
      if (r.dayOfWeek !== dow) continue;
      if (dateStr < r.semesterStartDate || dateStr > r.semesterEndDate) continue;

      const exKey = `${r.id}::${dateStr}`;
      const ex = exceptionByRoutineAndDate.get(exKey);

      if (ex) {
        if (ex.action === 'cancel') {
          if (includeCancelled) {
            const sKey = `${r.id}_${dateStr}_cancelled`;
            if (!emittedKeys.has(sKey)) {
              emittedKeys.add(sKey);
              sessions.push(
                buildEffectiveSession({
                  sessionKey: sKey,
                  date: dateStr,
                  routineId: r.id,
                  exceptionId: ex.id,
                  courseName: r.courseName,
                  courseCode: r.courseCode,
                  classStartTime: r.startTime,
                  classEndTime: r.endTime,
                  prepBufferMinutes: r.prepBufferMinutes,
                  travelBufferMinutes: r.travelBufferMinutes,
                  location: r.location,
                  teacherName: r.teacherName,
                  status: 'cancelled',
                  reason: ex.reason,
                })
              );
            }
          }
          continue;
        }

        if (ex.action === 'reschedule' && ex.rescheduledToDate && ex.rescheduledToDate !== dateStr) {
          // Moved off this original date onto `ex.rescheduledToDate`
          if (includeCancelled) {
            const sKey = `${r.id}_${dateStr}_moved`;
            if (!emittedKeys.has(sKey)) {
              emittedKeys.add(sKey);
              sessions.push(
                buildEffectiveSession({
                  sessionKey: sKey,
                  date: dateStr,
                  routineId: r.id,
                  exceptionId: ex.id,
                  courseName: r.courseName,
                  courseCode: r.courseCode,
                  classStartTime: r.startTime,
                  classEndTime: r.endTime,
                  prepBufferMinutes: r.prepBufferMinutes,
                  travelBufferMinutes: r.travelBufferMinutes,
                  location: r.location,
                  teacherName: r.teacherName,
                  status: 'cancelled',
                  rescheduledToDate: ex.rescheduledToDate,
                  reason: ex.reason || `Moved to ${ex.rescheduledToDate}`,
                })
              );
            }
          }
          continue;
        }

        // In-place modify or same-date reschedule
        const sKey = `${r.id}_${dateStr}`;
        if (!emittedKeys.has(sKey)) {
          emittedKeys.add(sKey);
          sessions.push(
            buildEffectiveSession({
              sessionKey: sKey,
              date: dateStr,
              routineId: r.id,
              exceptionId: ex.id,
              courseName: ex.overrideCourseName || r.courseName,
              courseCode: ex.overrideCourseCode || r.courseCode,
              classStartTime: ex.overrideStartTime || r.startTime,
              classEndTime: ex.overrideEndTime || r.endTime,
              prepBufferMinutes: ex.overridePrepBufferMinutes ?? r.prepBufferMinutes,
              travelBufferMinutes: ex.overrideTravelBufferMinutes ?? r.travelBufferMinutes,
              location: ex.overrideLocation || r.location,
              teacherName: ex.overrideTeacherName ?? r.teacherName,
              status: ex.action === 'reschedule' ? 'rescheduled' : 'modified',
              originalDate: dateStr,
              reason: ex.reason,
            })
          );
        }
        continue;
      }

      // Unmodified recurring occurrence
      const sKey = `${r.id}_${dateStr}`;
      if (!emittedKeys.has(sKey)) {
        emittedKeys.add(sKey);
        sessions.push(
          buildEffectiveSession({
            sessionKey: sKey,
            date: dateStr,
            routineId: r.id,
            courseName: r.courseName,
            courseCode: r.courseCode,
            classStartTime: r.startTime,
            classEndTime: r.endTime,
            prepBufferMinutes: r.prepBufferMinutes,
            travelBufferMinutes: r.travelBufferMinutes,
            location: r.location,
            teacherName: r.teacherName,
            status: 'scheduled',
          })
        );
      }
    }

    // 2. Rescheduled occurrences arriving onto `dateStr` from another date
    for (const ex of rescheduledArrivals) {
      const targetDate = ex.rescheduledToDate || ex.date;
      if (targetDate !== dateStr) continue;
      const parent = ex.routineId ? routineById.get(ex.routineId) : undefined;
      if (!parent) continue;
      const sKey = `${parent.id}_${targetDate}_from_${ex.date}`;
      if (emittedKeys.has(sKey)) continue;
      emittedKeys.add(sKey);
      sessions.push(
        buildEffectiveSession({
          sessionKey: sKey,
          date: targetDate,
          routineId: parent.id,
          exceptionId: ex.id,
          courseName: ex.overrideCourseName || parent.courseName,
          courseCode: ex.overrideCourseCode || parent.courseCode,
          classStartTime: ex.overrideStartTime || parent.startTime,
          classEndTime: ex.overrideEndTime || parent.endTime,
          prepBufferMinutes: ex.overridePrepBufferMinutes ?? parent.prepBufferMinutes,
          travelBufferMinutes: ex.overrideTravelBufferMinutes ?? parent.travelBufferMinutes,
          location: ex.overrideLocation || parent.location,
          teacherName: ex.overrideTeacherName ?? parent.teacherName,
          status: 'rescheduled',
          originalDate: ex.date,
          rescheduledToDate: targetDate,
          reason: ex.reason,
        })
      );
    }

    // 3. Extra one-off classes added on `dateStr`
    for (const ex of extraExceptions) {
      if (ex.date !== dateStr || ex.action !== 'extra') continue;
      const sKey = `extra_${ex.id}_${dateStr}`;
      if (emittedKeys.has(sKey)) continue;
      emittedKeys.add(sKey);
      sessions.push(
        buildEffectiveSession({
          sessionKey: sKey,
          date: dateStr,
          exceptionId: ex.id,
          courseName: ex.overrideCourseName || 'Extra Class Session',
          courseCode: ex.overrideCourseCode || 'EXTRA',
          classStartTime: ex.overrideStartTime || '10:00',
          classEndTime: ex.overrideEndTime || '11:30',
          prepBufferMinutes: ex.overridePrepBufferMinutes ?? 15,
          travelBufferMinutes: ex.overrideTravelBufferMinutes ?? 20,
          location: ex.overrideLocation || 'Campus',
          teacherName: ex.overrideTeacherName,
          status: 'extra',
          reason: ex.reason,
        })
      );
    }
  }

  return sessions.sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.classStartTime.localeCompare(b.classStartTime);
  });
}

/**
 * Splits a recurring routine at `pivotDate` for "This occurrence and all future occurrences" edits
 * so historical class records prior to `pivotDate` remain untouched.
 */
export function buildRecurringSplitForFutureEdit(params: {
  existingRoutine: ClassRoutine;
  pivotDate: string;
  updates: Partial<
    Pick<
      ClassRoutine,
      | 'courseName'
      | 'courseCode'
      | 'dayOfWeek'
      | 'startTime'
      | 'endTime'
      | 'location'
      | 'teacherName'
      | 'semesterEndDate'
      | 'prepBufferMinutes'
      | 'travelBufferMinutes'
      | 'enabled'
      | 'notes'
    >
  >;
}):
  | { mode: 'in_place'; patch: Partial<ClassRoutine> }
  | {
      mode: 'split';
      previousRoutinePatch: { semesterEndDate: string };
      newRoutineData: Omit<ClassRoutine, 'id' | 'createdAtIso' | 'updatedAtIso'>;
    } {
  const { existingRoutine, pivotDate, updates } = params;

  if (!isValidDateStr(pivotDate) || pivotDate <= existingRoutine.semesterStartDate) {
    return {
      mode: 'in_place',
      patch: { ...updates },
    };
  }

  const dayBeforePivot = addDaysToDateStr(pivotDate, -1);
  const clampedPrevEnd =
    existingRoutine.semesterEndDate < dayBeforePivot
      ? existingRoutine.semesterEndDate
      : dayBeforePivot;

  const nextEnd =
    updates.semesterEndDate && updates.semesterEndDate >= pivotDate
      ? updates.semesterEndDate
      : existingRoutine.semesterEndDate >= pivotDate
      ? existingRoutine.semesterEndDate
      : pivotDate;

  return {
    mode: 'split',
    previousRoutinePatch: {
      semesterEndDate: clampedPrevEnd,
    },
    newRoutineData: {
      ownerId: existingRoutine.ownerId,
      courseName: updates.courseName ?? existingRoutine.courseName,
      courseCode: updates.courseCode ?? existingRoutine.courseCode,
      dayOfWeek: updates.dayOfWeek ?? existingRoutine.dayOfWeek,
      startTime: updates.startTime ?? existingRoutine.startTime,
      endTime: updates.endTime ?? existingRoutine.endTime,
      location: updates.location ?? existingRoutine.location,
      teacherName: updates.teacherName ?? existingRoutine.teacherName,
      semesterStartDate: pivotDate,
      semesterEndDate: nextEnd,
      prepBufferMinutes: updates.prepBufferMinutes ?? existingRoutine.prepBufferMinutes,
      travelBufferMinutes: updates.travelBufferMinutes ?? existingRoutine.travelBufferMinutes,
      enabled: updates.enabled ?? existingRoutine.enabled,
      notes: updates.notes ?? existingRoutine.notes,
    },
  };
}

function defaultTimeForBlock(block?: string): string {
  if (block === 'morning') return '08:30';
  if (block === 'afternoon') return '14:30';
  if (block === 'evening') return '20:00';
  return '11:30';
}

export function detectTasksAffectedByClassSessions(
  tasks: SchedulableTaskLike[],
  effectiveSessions: EffectiveClassSession[]
): ClassTaskOverlap[] {
  const activeSessions = effectiveSessions.filter((s) => !s.isCancelled);
  if (activeSessions.length === 0 || tasks.length === 0) return [];

  const overlaps: ClassTaskOverlap[] = [];

  for (const task of tasks) {
    if (!task || task.isDone || task.status === 'done' || task.status === 'cancelled' || task.status === 'unscheduled') continue;
    const taskStartStr =
      task.scheduledTime && isValidHHMM(task.scheduledTime)
        ? task.scheduledTime
        : defaultTimeForBlock(task.timeBlock);
    const taskStart = hhmmToMinutes(taskStartStr);
    const taskEnd = taskStart + Math.max(5, Number(task.estimatedMinutes) || 30);
    const taskEndStr = minutesToHHMM(taskEnd);

    for (const sess of activeSessions) {
      if (sess.date !== task.dayDate) continue;
      const bStart = hhmmToMinutes(sess.blockedStartTime);
      const bEnd = hhmmToMinutes(sess.blockedEndTime);
      const overlapStart = Math.max(taskStart, bStart);
      const overlapEnd = Math.min(taskEnd, bEnd);
      if (overlapEnd > overlapStart) {
        overlaps.push({
          taskId: task.id,
          taskTitle: task.title,
          dayDate: task.dayDate,
          taskStartTime: taskStartStr,
          taskEndTime: taskEndStr,
          sessionKey: sess.sessionKey,
          courseLabel: `${sess.courseCode} ${sess.courseName}`.trim(),
          blockedStartTime: sess.blockedStartTime,
          blockedEndTime: sess.blockedEndTime,
          overlapMinutes: overlapEnd - overlapStart,
          sessionStatus: sess.status,
        });
      }
    }
  }

  return overlaps;
}

export function computeClassBusyBlocks(
  effectiveSessions: EffectiveClassSession[]
): Array<{
  dayDate: string;
  startTime: string;
  endTime: string;
  title: string;
  durationMinutes: number;
  source: 'class_routine';
}> {
  return effectiveSessions
    .filter((s) => !s.isCancelled && s.totalBlockedMinutes > 0)
    .map((s) => ({
      dayDate: s.date,
      startTime: s.blockedStartTime,
      endTime: s.blockedEndTime,
      title: `Class: ${s.courseCode} ${s.courseName} (${s.location})`.trim(),
      durationMinutes: s.totalBlockedMinutes,
      source: 'class_routine' as const,
    }));
}

export interface SlotConflictDetail {
  source: 'class_routine' | 'google_calendar' | 'blocked_window' | 'existing_task' | 'sleep_schedule';
  title: string;
  startTime: string;
  endTime: string;
  overlapMinutes: number;
}

export interface SlotValidationResult {
  valid: boolean;
  conflicts: SlotConflictDetail[];
  suggestedFreeSlots: Array<{ startTime: string; endTime: string }>;
}

/**
 * Validates whether placing a task at `(dayDate, startTime, durationMinutes)` conflicts
 * with active class sessions (including prep/travel), sleep/wind-down/wake-prep windows,
 * Google Calendar blocks, blocked windows, or other tasks.
 */
export function validateTaskTimeSlot(params: {
  dayDate: string;
  startTime: string;
  durationMinutes: number;
  ignoreTaskId?: string;
  classSessions?: EffectiveClassSession[];
  externalBusyBlocks?: Array<{ dayDate: string; startTime: string; endTime: string; title: string }>;
  blockedWindows?: BlockedTimeWindow[];
  existingTasks?: SchedulableTaskLike[];
  sleepProtectedIntervals?: Array<{
    dayDate: string;
    startMinutes: number;
    endMinutes: number;
    label: string;
  }>;
}): SlotValidationResult {
  const dur = Math.max(5, Math.min(720, Math.round(params.durationMinutes || 30)));
  const startMin = hhmmToMinutes(params.startTime);
  const endMin = startMin + dur;

  const dayBusyIntervals: Array<{
    start: number;
    end: number;
    source: SlotConflictDetail['source'];
    title: string;
  }> = [];

  for (const s of params.classSessions ?? []) {
    if (s.isCancelled || s.date !== params.dayDate) continue;
    dayBusyIntervals.push({
      start: hhmmToMinutes(s.blockedStartTime),
      end: hhmmToMinutes(s.blockedEndTime),
      source: 'class_routine',
      title: `${s.courseCode} ${s.courseName} (incl. prep/travel)`.trim(),
    });
  }

  for (const sp of params.sleepProtectedIntervals ?? []) {
    if (sp.dayDate !== params.dayDate) continue;
    dayBusyIntervals.push({
      start: sp.startMinutes,
      end: sp.endMinutes,
      source: 'sleep_schedule',
      title: sp.label || 'Sleep / Recovery Protected Window',
    });
  }

  for (const b of params.externalBusyBlocks ?? []) {
    if (b.dayDate !== params.dayDate) continue;
    dayBusyIntervals.push({
      start: hhmmToMinutes(b.startTime),
      end: hhmmToMinutes(b.endTime),
      source: 'google_calendar',
      title: b.title || 'Calendar event',
    });
  }

  for (const w of params.blockedWindows ?? []) {
    if (w.dayDate !== params.dayDate) continue;
    dayBusyIntervals.push({
      start: hhmmToMinutes(w.startTime),
      end: hhmmToMinutes(w.endTime),
      source: 'blocked_window',
      title: w.title || 'Blocked time',
    });
  }

  for (const t of params.existingTasks ?? []) {
    if (!t || t.id === params.ignoreTaskId) continue;
    if (t.dayDate !== params.dayDate) continue;
    if (t.isDone || t.status === 'done' || t.status === 'cancelled' || t.status === 'unscheduled') continue;
    const tStartStr =
      t.scheduledTime && isValidHHMM(t.scheduledTime)
        ? t.scheduledTime
        : defaultTimeForBlock(t.timeBlock);
    const tStart = hhmmToMinutes(tStartStr);
    const tEnd = tStart + Math.max(5, Number(t.estimatedMinutes) || 30);
    dayBusyIntervals.push({
      start: tStart,
      end: tEnd,
      source: 'existing_task',
      title: t.title,
    });
  }

  const conflicts: SlotConflictDetail[] = [];
  for (const interval of dayBusyIntervals) {
    const overlapStart = Math.max(startMin, interval.start);
    const overlapEnd = Math.min(endMin, interval.end);
    if (overlapEnd > overlapStart) {
      conflicts.push({
        source: interval.source,
        title: interval.title,
        startTime: minutesToHHMM(interval.start),
        endTime: minutesToHHMM(interval.end),
        overlapMinutes: overlapEnd - overlapStart,
      });
    }
  }

  // Find up to 5 free 15-minute-aligned slots outside sleep/class/busy intervals
  const suggestedFreeSlots: Array<{ startTime: string; endTime: string }> = [];
  for (let cand = 5 * 60; cand + dur <= 23 * 60 + 30 && suggestedFreeSlots.length < 5; cand += 15) {
    const candEnd = cand + dur;
    const collides = dayBusyIntervals.some((iv) => cand < iv.end && iv.start < candEnd);
    if (!collides) {
      suggestedFreeSlots.push({
        startTime: minutesToHHMM(cand),
        endTime: minutesToHHMM(candEnd),
      });
      cand += 30;
    }
  }

  return {
    valid: conflicts.length === 0,
    conflicts,
    suggestedFreeSlots,
  };
}
