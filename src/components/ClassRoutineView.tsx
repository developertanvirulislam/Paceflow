import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Calendar,
  CalendarClock,
  Clock,
  Edit3,
  MapPin,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  User,
  X,
  XCircle,
} from 'lucide-react';
import type { AvailabilityMode } from '../../shared/capacityEngine';
import {
  addDaysToDateStr,
  computeEffectiveClassSessions,
  DEFAULT_USER_TIMEZONE,
  detectTasksAffectedByClassSessions,
  getDayOfWeekFromDateStr,
  validateClassRoutineInput,
  WEEKDAY_NAMES_FULL,
  WEEKDAY_NAMES_SHORT,
  type ClassRoutine,
  type ClassScheduleException,
  type EffectiveClassSession,
  type WeekdayNumber,
} from '../../shared/classRoutine';
import type { ClassExceptionInput, ClassRoutineInput } from '../hooks/useWorkspaceData';
import { proposeScheduleRevision } from '../services/apiClient';
import type {
  CalendarBusyBlockInput,
  DailyTask,
  MonthlyTarget,
  ScheduleRevisionProposal,
  SleepOverride,
  SleepScheduleDay,
} from '../types';
import { formatTime12h, getTaskScheduledTime } from '../utils/alarmUtils';
import {
  formatDayShort,
  formatMinutes,
  getDaysRemainingInMonth,
  getRollingWeekDates,
} from '../utils/dateUtils';

interface ClassRoutineViewProps {
  todayDate: string;
  monthKey: string;
  classRoutines: ClassRoutine[];
  classExceptions: ClassScheduleException[];
  tasks: DailyTask[];
  targets: MonthlyTarget[];
  externalBusyBlocks: CalendarBusyBlockInput[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  dailyCapacityMinutes: number;
  weekendCapacityMinutes: number;
  availabilityMode?: AvailabilityMode;
  onCreateRoutine: (input: ClassRoutineInput) => Promise<string | null>;
  onEditRoutineWithScope: (params: {
    existingRoutine: ClassRoutine;
    pivotDate: string;
    scope: 'this_only' | 'this_and_future';
    updates: Partial<ClassRoutineInput> & { rescheduledToDate?: string; reason?: string };
  }) => Promise<void>;
  onToggleRoutineEnabled: (routineId: string, enabled: boolean) => Promise<void>;
  onDeleteRoutine: (routineId: string) => Promise<void>;
  onSaveClassException: (input: ClassExceptionInput) => Promise<string | null>;
  onDeleteClassException: (exceptionId: string) => Promise<void>;
  onTriggerRevisionProposal: (proposal: ScheduleRevisionProposal) => void;
}

type ModalState =
  | { kind: 'closed' }
  | { kind: 'add_recurring' }
  | { kind: 'add_extra'; date: string }
  | { kind: 'edit_occurrence'; session: EffectiveClassSession; routine: ClassRoutine; defaultScope: 'this_only' | 'this_and_future' }
  | { kind: 'edit_template'; routine: ClassRoutine }
  | { kind: 'cancel_occurrence'; session: EffectiveClassSession };

export function ClassRoutineView({
  todayDate,
  monthKey,
  classRoutines,
  classExceptions,
  tasks,
  targets,
  externalBusyBlocks,
  sleepSchedules = [],
  sleepOverrides = [],
  dailyCapacityMinutes,
  weekendCapacityMinutes,
  availabilityMode = 'focus_budget',
  onCreateRoutine,
  onEditRoutineWithScope,
  onToggleRoutineEnabled,
  onDeleteRoutine,
  onSaveClassException,
  onDeleteClassException,
  onTriggerRevisionProposal,
}: ClassRoutineViewProps) {
  const rollingWeek = useMemo(() => getRollingWeekDates(todayDate), [todayDate]);
  const [selectedDate, setSelectedDate] = useState<string>(todayDate);
  const [modal, setModal] = useState<ModalState>({ kind: 'closed' });

  // Form fields for add/edit modals
  const [courseName, setCourseName] = useState('');
  const [courseCode, setCourseCode] = useState('');
  const [dayOfWeek, setDayOfWeek] = useState<WeekdayNumber>(() => getDayOfWeekFromDateStr(todayDate));
  const [startTime, setStartTime] = useState('09:00');
  const [endTime, setEndTime] = useState('10:30');
  const [location, setLocation] = useState('');
  const [teacherName, setTeacherName] = useState('');
  const [semesterStartDate, setSemesterStartDate] = useState(todayDate);
  const [semesterEndDate, setSemesterEndDate] = useState(() => addDaysToDateStr(todayDate, 120));
  const [prepBufferMinutes, setPrepBufferMinutes] = useState(15);
  const [travelBufferMinutes, setTravelBufferMinutes] = useState(25);
  const [occurrenceDate, setOccurrenceDate] = useState(todayDate);
  const [editScope, setEditScope] = useState<'this_only' | 'this_and_future'>('this_only');
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [proposingRevision, setProposingRevision] = useState(false);
  const [impactNotice, setImpactNotice] = useState<string | null>(null);

  const routineById = useMemo(
    () => new Map(classRoutines.map((r) => [r.id, r])),
    [classRoutines]
  );

  const datesToCompute = useMemo(() => {
    const set = new Set<string>([...rollingWeek, selectedDate]);
    return Array.from(set).sort();
  }, [rollingWeek, selectedDate]);

  const effectiveWeekSessions = useMemo(
    () =>
      computeEffectiveClassSessions({
        routines: classRoutines,
        exceptions: classExceptions,
        dates: datesToCompute,
        includeCancelled: true,
      }),
    [classRoutines, classExceptions, datesToCompute]
  );

  const selectedDaySessions = useMemo(
    () => effectiveWeekSessions.filter((s) => s.date === selectedDate),
    [effectiveWeekSessions, selectedDate]
  );

  const activeRollingOverlaps = useMemo(
    () =>
      detectTasksAffectedByClassSessions(
        tasks,
        effectiveWeekSessions.filter((s) => rollingWeek.includes(s.date) && !s.isCancelled)
      ),
    [tasks, effectiveWeekSessions, rollingWeek]
  );

  const totalWeekClassBlockedMins = useMemo(
    () =>
      effectiveWeekSessions
        .filter((s) => rollingWeek.includes(s.date) && !s.isCancelled)
        .reduce((sum, s) => sum + s.totalBlockedMinutes, 0),
    [effectiveWeekSessions, rollingWeek]
  );

  const requestScheduleRevisionProposal = async (
    triggerReason: string,
    nextRoutines: ClassRoutine[],
    nextExceptions: ClassScheduleException[]
  ) => {
    setProposingRevision(true);
    setImpactNotice(null);
    try {
      const monthTargets = targets.filter((t) => t.monthKey === monthKey);
      const proposal = await proposeScheduleRevision({
        todayDate,
        monthKey,
        daysLeftInMonth: getDaysRemainingInMonth(todayDate, monthKey),
        weekDates: rollingWeek,
        triggerReason,
        availableMinutes: dailyCapacityMinutes,
        weekendMinutes: weekendCapacityMinutes,
        availabilityMode,
        targets: monthTargets,
        existingTasks: tasks.map((t) => ({
          id: t.id,
          dayDate: t.dayDate,
          title: t.title,
          targetId: t.targetId,
          category: t.category,
          plannedUnits: t.plannedUnits,
          unitLabel: t.unitLabel,
          estimatedMinutes: t.estimatedMinutes,
          timeBlock: t.timeBlock,
          scheduledTime: getTaskScheduledTime(t),
          isDone: t.isDone,
          locked: t.locked,
          priority: t.priority,
          dueDate: t.dueDate,
          dependsOnTaskIds: t.dependsOnTaskIds,
          preferredTimeOfDay: t.preferredTimeOfDay,
          flexibility: t.flexibility,
          schedulingPreferences: t.schedulingPreferences,
          aiRationale: t.aiRationale,
        })),
        externalBusyBlocks,
        classRoutines: nextRoutines,
        classExceptions: nextExceptions,
        sleepSchedules,
        sleepOverrides,
      });

      const hasMoves =
        proposal.diffItems.some((d) => d.changeType === 'rescheduled' || d.changeType === 'unscheduled') ||
        proposal.affectedTaskCount > 0;
      if (hasMoves) {
        onTriggerRevisionProposal(proposal);
      } else {
        setImpactNotice(
          'Class schedule updated. No pending Growth Tasks overlapped the changed class times.'
        );
      }
    } catch (err: unknown) {
      setImpactNotice(
        err instanceof Error
          ? `Schedule saved, but revision preview failed: ${err.message}`
          : 'Schedule saved.'
      );
    } finally {
      setProposingRevision(false);
    }
  };

  const openAddRecurring = () => {
    setFormError(null);
    setCourseName('');
    setCourseCode('');
    setDayOfWeek(getDayOfWeekFromDateStr(selectedDate));
    setStartTime('09:00');
    setEndTime('10:30');
    setLocation('Room 302');
    setTeacherName('');
    setSemesterStartDate(todayDate);
    setSemesterEndDate(addDaysToDateStr(todayDate, 120));
    setPrepBufferMinutes(15);
    setTravelBufferMinutes(25);
    setNotes('');
    setModal({ kind: 'add_recurring' });
  };

  const openAddExtra = () => {
    setFormError(null);
    setCourseName('');
    setCourseCode('');
    setOccurrenceDate(selectedDate);
    setStartTime('11:00');
    setEndTime('12:30');
    setLocation('Campus Lab');
    setTeacherName('');
    setPrepBufferMinutes(15);
    setTravelBufferMinutes(25);
    setReason('Makeup / extra session');
    setModal({ kind: 'add_extra', date: selectedDate });
  };

  const openEditOccurrence = (
    session: EffectiveClassSession,
    defaultScope: 'this_only' | 'this_and_future'
  ) => {
    const routine = session.routineId ? routineById.get(session.routineId) : undefined;
    if (!routine) return;
    setFormError(null);
    setEditScope(defaultScope);
    setCourseName(session.courseName);
    setCourseCode(session.courseCode);
    setDayOfWeek(routine.dayOfWeek);
    setStartTime(session.classStartTime);
    setEndTime(session.classEndTime);
    setLocation(session.location);
    setTeacherName(session.teacherName || '');
    setSemesterStartDate(routine.semesterStartDate);
    setSemesterEndDate(routine.semesterEndDate);
    setPrepBufferMinutes(session.prepBufferMinutes);
    setTravelBufferMinutes(session.travelBufferMinutes);
    setOccurrenceDate(session.date);
    setReason(session.reason || '');
    setNotes(routine.notes || '');
    setModal({ kind: 'edit_occurrence', session, routine, defaultScope });
  };

  const openEditTemplate = (routine: ClassRoutine) => {
    setFormError(null);
    setCourseName(routine.courseName);
    setCourseCode(routine.courseCode);
    setDayOfWeek(routine.dayOfWeek);
    setStartTime(routine.startTime);
    setEndTime(routine.endTime);
    setLocation(routine.location);
    setTeacherName(routine.teacherName || '');
    setSemesterStartDate(routine.semesterStartDate);
    setSemesterEndDate(routine.semesterEndDate);
    setPrepBufferMinutes(routine.prepBufferMinutes);
    setTravelBufferMinutes(routine.travelBufferMinutes);
    setNotes(routine.notes || '');
    setModal({ kind: 'edit_template', routine });
  };

  const handleSaveModal = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (modal.kind === 'add_recurring') {
      const check = validateClassRoutineInput({
        courseName,
        courseCode,
        dayOfWeek,
        startTime,
        endTime,
        location,
        semesterStartDate,
        semesterEndDate,
        prepBufferMinutes,
        travelBufferMinutes,
      });
      if (!check.valid) {
        setFormError(check.error);
        return;
      }
      setSaving(true);
      try {
        const input: ClassRoutineInput = {
          courseName,
          courseCode,
          dayOfWeek,
          startTime,
          endTime,
          location,
          teacherName,
          semesterStartDate,
          semesterEndDate,
          prepBufferMinutes,
          travelBufferMinutes,
          enabled: true,
          notes,
        };
        const createdId = await onCreateRoutine(input);
        const syntheticRoutine: ClassRoutine = {
          id: createdId || `temp_${Date.now()}`,
          ownerId: 'local',
          ...input,
          enabled: true,
        };
        const nextRoutines = [...classRoutines, syntheticRoutine];
        setModal({ kind: 'closed' });
        await requestScheduleRevisionProposal(
          `Added recurring class "${courseCode || courseName}"`,
          nextRoutines,
          classExceptions
        );
      } finally {
        setSaving(false);
      }
      return;
    }

    if (modal.kind === 'add_extra') {
      if (!courseName.trim() || !location.trim() || endTime <= startTime) {
        setFormError('Course name, classroom/location, and valid start/end times are required.');
        return;
      }
      setSaving(true);
      try {
        const excInput: ClassExceptionInput = {
          date: occurrenceDate,
          action: 'extra',
          overrideCourseName: courseName,
          overrideCourseCode: courseCode || 'EXTRA',
          overrideStartTime: startTime,
          overrideEndTime: endTime,
          overrideLocation: location,
          overrideTeacherName: teacherName,
          overridePrepBufferMinutes: prepBufferMinutes,
          overrideTravelBufferMinutes: travelBufferMinutes,
          reason,
        };
        const excId = await onSaveClassException(excInput);
        const nextExceptions: ClassScheduleException[] = [
          ...classExceptions,
          { id: excId || `temp_exc_${Date.now()}`, ownerId: 'local', ...excInput },
        ];
        setModal({ kind: 'closed' });
        await requestScheduleRevisionProposal(
          `Added extra class "${courseName}" on ${occurrenceDate}`,
          classRoutines,
          nextExceptions
        );
      } finally {
        setSaving(false);
      }
      return;
    }

    if (modal.kind === 'edit_occurrence') {
      if (!courseName.trim() || !location.trim() || endTime <= startTime) {
        setFormError('Course name, classroom/location, and valid start/end times are required.');
        return;
      }
      setSaving(true);
      try {
        const pivotDate = modal.session.originalDate || modal.session.date;
        await onEditRoutineWithScope({
          existingRoutine: modal.routine,
          pivotDate,
          scope: editScope,
          updates: {
            courseName,
            courseCode,
            dayOfWeek,
            startTime,
            endTime,
            location,
            teacherName,
            semesterEndDate,
            prepBufferMinutes,
            travelBufferMinutes,
            rescheduledToDate: editScope === 'this_only' ? occurrenceDate : undefined,
            reason,
            notes,
          },
        });
        setModal({ kind: 'closed' });

        // Compute predicted next state so revision proposal uses updated schedule immediately
        let nextRoutines = classRoutines;
        let nextExceptions = classExceptions;
        if (editScope === 'this_only') {
          const isResched =
            occurrenceDate !== pivotDate ||
            startTime !== modal.routine.startTime ||
            endTime !== modal.routine.endTime;
          const syntheticEx: ClassScheduleException = {
            id: modal.session.exceptionId || `temp_exc_${Date.now()}`,
            ownerId: modal.routine.ownerId,
            routineId: modal.routine.id,
            date: pivotDate,
            action: isResched ? 'reschedule' : 'modify',
            ...(occurrenceDate !== pivotDate ? { rescheduledToDate: occurrenceDate } : {}),
            overrideCourseName: courseName,
            overrideCourseCode: courseCode,
            overrideStartTime: startTime,
            overrideEndTime: endTime,
            overrideLocation: location,
            overrideTeacherName: teacherName,
            overridePrepBufferMinutes: prepBufferMinutes,
            overrideTravelBufferMinutes: travelBufferMinutes,
            reason,
          };
          nextExceptions = [
            ...classExceptions.filter(
              (e) => !(e.routineId === modal.routine.id && e.date === pivotDate)
            ),
            syntheticEx,
          ];
        } else {
          nextRoutines = [
            ...classRoutines.filter((r) => r.id !== modal.routine.id),
            {
              ...modal.routine,
              courseName,
              courseCode,
              dayOfWeek,
              startTime,
              endTime,
              location,
              teacherName,
              semesterEndDate,
              prepBufferMinutes,
              travelBufferMinutes,
              notes,
            },
          ];
        }

        await requestScheduleRevisionProposal(
          editScope === 'this_only'
            ? `Updated class occurrence "${courseCode || courseName}" (${pivotDate})`
            : `Updated recurring schedule for "${courseCode || courseName}" from ${pivotDate} onward`,
          nextRoutines,
          nextExceptions
        );
      } finally {
        setSaving(false);
      }
      return;
    }

    if (modal.kind === 'edit_template') {
      const check = validateClassRoutineInput({
        courseName,
        courseCode,
        dayOfWeek,
        startTime,
        endTime,
        location,
        semesterStartDate: modal.routine.semesterStartDate,
        semesterEndDate,
        prepBufferMinutes,
        travelBufferMinutes,
      });
      if (!check.valid) {
        setFormError(check.error);
        return;
      }
      setSaving(true);
      try {
        await onEditRoutineWithScope({
          existingRoutine: modal.routine,
          pivotDate: todayDate,
          scope: 'this_and_future',
          updates: {
            courseName,
            courseCode,
            dayOfWeek,
            startTime,
            endTime,
            location,
            teacherName,
            semesterEndDate,
            prepBufferMinutes,
            travelBufferMinutes,
            notes,
          },
        });
        const nextRoutines = [
          ...classRoutines.filter((r) => r.id !== modal.routine.id),
          {
            ...modal.routine,
            courseName,
            courseCode,
            dayOfWeek,
            startTime,
            endTime,
            location,
            teacherName,
            semesterEndDate,
            prepBufferMinutes,
            travelBufferMinutes,
            notes,
          },
        ];
        setModal({ kind: 'closed' });
        await requestScheduleRevisionProposal(
          `Updated weekly routine for "${courseCode || courseName}"`,
          nextRoutines,
          classExceptions
        );
      } finally {
        setSaving(false);
      }
      return;
    }

    if (modal.kind === 'cancel_occurrence') {
      setSaving(true);
      try {
        const origDate = modal.session.originalDate || modal.session.date;
        const excInput: ClassExceptionInput = {
          routineId: modal.session.routineId,
          date: origDate,
          action: 'cancel',
          reason: reason || 'Cancelled for this date',
        };
        const excId = await onSaveClassException(excInput);
        const nextExceptions: ClassScheduleException[] = [
          ...classExceptions.filter(
            (e) => !(e.routineId === modal.session.routineId && e.date === origDate)
          ),
          { id: excId || `temp_exc_${Date.now()}`, ownerId: 'local', ...excInput },
        ];
        setModal({ kind: 'closed' });
        await requestScheduleRevisionProposal(
          `Cancelled "${modal.session.courseCode || modal.session.courseName}" on ${origDate}`,
          classRoutines,
          nextExceptions
        );
      } finally {
        setSaving(false);
      }
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Top Actions */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
            Editable Class Routine &amp; Academic Schedule
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Timezone: <span className="font-mono">{DEFAULT_USER_TIMEZONE}</span> ·{' '}
            <span className="font-mono tabular-nums">
              {formatMinutes(totalWeekClassBlockedMins)}
            </span>{' '}
            class + prep/travel blocked over the next 7 days
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={proposingRevision}
            onClick={() =>
              void requestScheduleRevisionProposal(
                'Manual rebalance around active class schedule',
                classRoutines,
                classExceptions
              )
            }
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${proposingRevision ? 'animate-spin' : ''}`} />
            <span>{proposingRevision ? 'Checking Impact...' : 'Rebalance Week Around Classes'}</span>
          </button>

          <button
            type="button"
            onClick={openAddExtra}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Extra Class</span>
          </button>

          <button
            type="button"
            onClick={openAddRecurring}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Recurring Class</span>
          </button>
        </div>
      </div>

      {/* Overlap Warning Banner */}
      {activeRollingOverlaps.length > 0 && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-800 dark:text-amber-300">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                {activeRollingOverlaps.length} Growth Task
                {activeRollingOverlaps.length === 1 ? '' : 's'} Overlap Your Class Schedule
              </span>
            </div>
            <p className="text-xs text-amber-800/90 dark:text-amber-200">
              {activeRollingOverlaps
                .slice(0, 2)
                .map((o) => `"${o.taskTitle}" overlaps ${o.courseLabel} on ${o.dayDate}`)
                .join(' · ')}
            </p>
          </div>
          <button
            type="button"
            disabled={proposingRevision}
            onClick={() =>
              void requestScheduleRevisionProposal(
                `${activeRollingOverlaps.length} Growth Task(s) conflict with your updated Class Routine`,
                classRoutines,
                classExceptions
              )
            }
            className="px-3.5 py-2 text-xs font-medium rounded-lg bg-amber-700 text-white hover:bg-amber-800 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            Propose Schedule Revision
          </button>
        </div>
      )}

      {impactNotice && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3 text-xs text-slate-600 dark:text-slate-300 flex items-center justify-between gap-2">
          <span>{impactNotice}</span>
          <button
            type="button"
            onClick={() => setImpactNotice(null)}
            className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 7-Day Selector + Custom Date Picker */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            Select Date to Inspect or Modify Single Occurrences
          </h3>
          <div className="flex items-center gap-2 text-xs">
            <Calendar className="w-3.5 h-3.5 text-slate-400" />
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => {
                if (e.target.value) setSelectedDate(e.target.value);
              }}
              aria-label="Inspect class schedule for date"
              className="font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
          {rollingWeek.map((d) => {
            const info = formatDayShort(d);
            const daySessions = effectiveWeekSessions.filter(
              (s) => s.date === d && !s.isCancelled
            );
            const mins = daySessions.reduce((s, x) => s + x.totalBlockedMinutes, 0);
            const active = selectedDate === d;
            return (
              <button
                key={d}
                type="button"
                onClick={() => setSelectedDate(d)}
                className={`text-left p-3 rounded-xl border transition-colors cursor-pointer ${
                  active
                    ? 'border-slate-900 dark:border-blue-500 bg-slate-900 dark:bg-blue-600 text-white'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <div className="flex items-center justify-between text-xs">
                  <span className={active ? 'text-slate-300 dark:text-blue-100' : 'text-slate-500'}>
                    {info.weekday}
                  </span>
                  {d === todayDate && (
                    <span
                      className={`text-[11px] font-medium ${
                        active ? 'text-blue-300 dark:text-white' : 'text-blue-600 dark:text-blue-400'
                      }`}
                    >
                      Today
                    </span>
                  )}
                </div>
                <p className="mt-1 font-mono tabular-nums text-base font-semibold">{info.dayNum}</p>
                <p
                  className={`mt-1 font-mono tabular-nums text-[11px] ${
                    active ? 'text-slate-200 dark:text-blue-100' : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {daySessions.length === 0
                    ? 'No classes'
                    : `${daySessions.length} class${daySessions.length === 1 ? '' : 'es'} · ${formatMinutes(mins)}`}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Selected Day Effective Sessions */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Effective Classes · {formatDayShort(selectedDate).label}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Edit a single occurrence without affecting the rest of the semester, or update this
              session and all future weeks.
            </p>
          </div>
          <span className="font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400">
            {selectedDaySessions.filter((s) => !s.isCancelled).length} active
          </span>
        </div>

        {selectedDaySessions.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            <p className="text-sm text-slate-600 dark:text-slate-300">
              No classes scheduled on {formatDayShort(selectedDate).label}.
            </p>
            <button
              type="button"
              onClick={openAddExtra}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
            >
              + Add an extra class on this date
            </button>
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {selectedDaySessions.map((session) => {
              const parentRoutine = session.routineId
                ? routineById.get(session.routineId)
                : undefined;

              return (
                <div
                  key={session.sessionKey}
                  className={`px-5 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 ${
                    session.isCancelled ? 'opacity-65 bg-slate-50/70 dark:bg-slate-950/40' : ''
                  }`}
                >
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {session.courseCode && (
                        <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                          {session.courseCode}
                        </span>
                      )}
                      <span
                        className={`px-1.5 py-0.5 text-[11px] rounded border font-medium ${
                          session.status === 'cancelled'
                            ? 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800'
                            : session.status === 'rescheduled'
                            ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                            : session.status === 'extra'
                            ? 'bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800'
                            : session.status === 'modified'
                            ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                        }`}
                      >
                        {session.status}
                      </span>
                      <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300 inline-flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5 text-slate-400" />
                        <span>
                          {formatTime12h(session.classStartTime)} –{' '}
                          {formatTime12h(session.classEndTime)}
                        </span>
                      </span>
                      {!session.isCancelled && (
                        <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                          (Blocked w/ buffers: {formatTime12h(session.blockedStartTime)}–
                          {formatTime12h(session.blockedEndTime)} ·{' '}
                          {formatMinutes(session.totalBlockedMinutes)})
                        </span>
                      )}
                    </div>

                    <p
                      className={`text-sm font-medium ${
                        session.isCancelled
                          ? 'line-through text-slate-400 dark:text-slate-500'
                          : 'text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      {session.courseName}
                    </p>

                    <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
                      <span className="inline-flex items-center gap-1">
                        <MapPin className="w-3.5 h-3.5" />
                        <span>{session.location}</span>
                      </span>
                      {session.teacherName && (
                        <span className="inline-flex items-center gap-1">
                          <User className="w-3.5 h-3.5" />
                          <span>{session.teacherName}</span>
                        </span>
                      )}
                      <span>
                        Prep {session.prepBufferMinutes}m + Travel {session.travelBufferMinutes}m
                      </span>
                      {session.reason && (
                        <span className="italic text-slate-500">Note: {session.reason}</span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {session.exceptionId && (
                      <button
                        type="button"
                        onClick={async () => {
                          await onDeleteClassException(session.exceptionId!);
                          await requestScheduleRevisionProposal(
                            `Reverted schedule exception for "${session.courseName}"`,
                            classRoutines,
                            classExceptions.filter((e) => e.id !== session.exceptionId)
                          );
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>{session.isExtra ? 'Remove Extra' : 'Revert Override'}</span>
                      </button>
                    )}

                    {!session.isCancelled && parentRoutine && (
                      <>
                        <button
                          type="button"
                          onClick={() => openEditOccurrence(session, 'this_only')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                          <span>Edit</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => openEditOccurrence(session, 'this_only')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                        >
                          <CalendarClock className="w-3.5 h-3.5" />
                          <span>Reschedule Only</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setReason('');
                            setModal({ kind: 'cancel_occurrence', session });
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer whitespace-nowrap"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          <span>Cancel Only</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Recurring Weekly Class Templates */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Recurring Weekly Routine ({classRoutines.length})
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Enable, disable, move weekday, change timings, or delete semester courses.
            </p>
          </div>
          <BookOpen className="w-4 h-4 text-slate-400" />
        </div>

        {classRoutines.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            <p className="text-sm text-slate-600 dark:text-slate-300">
              No recurring classes added yet.
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Add your university class schedule so PaceFlow automatically protects class, prep, and
              commute windows during AI planning and notifications.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {classRoutines.map((routine) => (
              <div
                key={routine.id}
                className={`px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                  !routine.enabled ? 'opacity-60' : ''
                }`}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    <span className="font-sans font-semibold text-slate-800 dark:text-slate-200">
                      {WEEKDAY_NAMES_SHORT[routine.dayOfWeek]}
                    </span>
                    <span>
                      {formatTime12h(routine.startTime)} – {formatTime12h(routine.endTime)}
                    </span>
                    {routine.courseCode && <span>· {routine.courseCode}</span>}
                    {!routine.enabled && (
                      <span className="px-1.5 py-0.5 text-[10px] rounded border border-slate-300 dark:border-slate-700 font-sans">
                        Disabled
                      </span>
                    )}
                  </div>
                  <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                    {routine.courseName}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {routine.location}
                    {routine.teacherName ? ` · ${routine.teacherName}` : ''} · Prep{' '}
                    {routine.prepBufferMinutes}m + Travel {routine.travelBufferMinutes}m · Active{' '}
                    <span className="font-mono">
                      {routine.semesterStartDate} → {routine.semesterEndDate}
                    </span>
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={async () => {
                      await onToggleRoutineEnabled(routine.id, !routine.enabled);
                      const nextRoutines = classRoutines.map((r) =>
                        r.id === routine.id ? { ...r, enabled: !routine.enabled } : r
                      );
                      await requestScheduleRevisionProposal(
                        `${!routine.enabled ? 'Enabled' : 'Disabled'} recurring class "${routine.courseName}"`,
                        nextRoutines,
                        classExceptions
                      );
                    }}
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-lg border cursor-pointer whitespace-nowrap ${
                      routine.enabled
                        ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {routine.enabled ? 'Enabled' : 'Disabled'}
                  </button>

                  <button
                    type="button"
                    onClick={() => openEditTemplate(routine)}
                    className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    title="Edit recurring course"
                    aria-label={`Edit ${routine.courseName}`}
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={async () => {
                      await onDeleteRoutine(routine.id);
                      const nextRoutines = classRoutines.filter((r) => r.id !== routine.id);
                      await requestScheduleRevisionProposal(
                        `Deleted recurring class "${routine.courseName}"`,
                        nextRoutines,
                        classExceptions
                      );
                    }}
                    className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    title="Delete recurring class"
                    aria-label={`Delete ${routine.courseName}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Add / Edit / Cancel Modal */}
      {modal.kind !== 'closed' && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
        >
          <div className="w-full max-w-xl max-h-[92vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                {modal.kind === 'add_recurring'
                  ? 'Add Recurring Class'
                  : modal.kind === 'add_extra'
                  ? 'Add Extra Class Session'
                  : modal.kind === 'edit_occurrence'
                  ? `Modify ${modal.session.courseName}`
                  : modal.kind === 'edit_template'
                  ? `Edit Recurring Class · ${modal.routine.courseName}`
                  : `Cancel ${modal.session.courseName}?`}
              </h3>
              <button
                type="button"
                onClick={() => setModal({ kind: 'closed' })}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveModal} className="p-5 overflow-y-auto space-y-4">
              {modal.kind === 'cancel_occurrence' ? (
                <div className="space-y-3">
                  <p className="text-xs text-slate-600 dark:text-slate-300">
                    This cancels only the session on{' '}
                    <strong className="font-mono">{modal.session.date}</strong> (
                    {formatTime12h(modal.session.classStartTime)}–
                    {formatTime12h(modal.session.classEndTime)}). Future weeks remain active.
                  </p>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Reason (optional)
                    </label>
                    <input
                      type="text"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder="e.g., Faculty unavailable / public holiday"
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>
              ) : (
                <>
                  {modal.kind === 'edit_occurrence' && (
                    <div className="rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50/70 dark:bg-blue-950/30 p-3.5 space-y-2">
                      <p className="text-xs font-semibold text-blue-900 dark:text-blue-200">
                        Apply Changes To:
                      </p>
                      <div className="space-y-1.5 text-xs">
                        <label className="flex items-start gap-2 cursor-pointer text-slate-800 dark:text-slate-200">
                          <input
                            type="radio"
                            name="editScope"
                            checked={editScope === 'this_only'}
                            onChange={() => setEditScope('this_only')}
                            className="mt-0.5 text-blue-600"
                          />
                          <span>
                            <strong>A. Only this occurrence</strong> ({modal.session.date} — keeps
                            recurring routine untouched)
                          </span>
                        </label>
                        <label className="flex items-start gap-2 cursor-pointer text-slate-800 dark:text-slate-200">
                          <input
                            type="radio"
                            name="editScope"
                            checked={editScope === 'this_and_future'}
                            onChange={() => setEditScope('this_and_future')}
                            className="mt-0.5 text-blue-600"
                          />
                          <span>
                            <strong>B. This occurrence and all future occurrences</strong> (preserves
                            historical sessions before {modal.session.date})
                          </span>
                        </label>
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Course Name *
                      </label>
                      <input
                        type="text"
                        required
                        value={courseName}
                        onChange={(e) => setCourseName(e.target.value)}
                        placeholder="e.g., Data Structures & Algorithms"
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Course Code
                      </label>
                      <input
                        type="text"
                        value={courseCode}
                        onChange={(e) => setCourseCode(e.target.value)}
                        placeholder="e.g., CSE220"
                        className="w-full font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {modal.kind === 'add_extra' ||
                    (modal.kind === 'edit_occurrence' && editScope === 'this_only') ? (
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                          Date *
                        </label>
                        <input
                          type="date"
                          required
                          value={occurrenceDate}
                          onChange={(e) => setOccurrenceDate(e.target.value)}
                          className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-slate-900 dark:text-slate-100"
                        />
                      </div>
                    ) : (
                      <div>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                          Weekday *
                        </label>
                        <select
                          value={dayOfWeek}
                          onChange={(e) => setDayOfWeek(Number(e.target.value) as WeekdayNumber)}
                          className="w-full text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-slate-900 dark:text-slate-100"
                        >
                          {WEEKDAY_NAMES_FULL.map((name, idx) => (
                            <option key={name} value={idx}>
                              {name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Start Time *
                      </label>
                      <input
                        type="time"
                        required
                        value={startTime}
                        onChange={(e) => setStartTime(e.target.value)}
                        className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-slate-900 dark:text-slate-100"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                        End Time *
                      </label>
                      <input
                        type="time"
                        required
                        value={endTime}
                        onChange={(e) => setEndTime(e.target.value)}
                        className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Classroom / Location *
                      </label>
                      <input
                        type="text"
                        required
                        value={location}
                        onChange={(e) => setLocation(e.target.value)}
                        placeholder="e.g., UB40201 / Room 302"
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Instructor (optional)
                      </label>
                      <input
                        type="text"
                        value={teacherName}
                        onChange={(e) => setTeacherName(e.target.value)}
                        placeholder="e.g., Dr. Rahman"
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Prep Buffer (min)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={180}
                        value={prepBufferMinutes}
                        onChange={(e) => setPrepBufferMinutes(Math.max(0, Number(e.target.value) || 0))}
                        className="w-full font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Travel Buffer (min)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={180}
                        value={travelBufferMinutes}
                        onChange={(e) =>
                          setTravelBufferMinutes(Math.max(0, Number(e.target.value) || 0))
                        }
                        className="w-full font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  {(modal.kind === 'add_recurring' ||
                    modal.kind === 'edit_template' ||
                    (modal.kind === 'edit_occurrence' && editScope === 'this_and_future')) && (
                    <div className="grid grid-cols-2 gap-3">
                      {modal.kind === 'add_recurring' && (
                        <div>
                          <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                            Effective Start Date
                          </label>
                          <input
                            type="date"
                            required
                            value={semesterStartDate}
                            onChange={(e) => setSemesterStartDate(e.target.value)}
                            className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-slate-900 dark:text-slate-100"
                          />
                        </div>
                      )}
                      <div className={modal.kind === 'add_recurring' ? '' : 'col-span-2'}>
                        <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                          Effective End Date
                        </label>
                        <input
                          type="date"
                          required
                          value={semesterEndDate}
                          onChange={(e) => setSemesterEndDate(e.target.value)}
                          className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-slate-900 dark:text-slate-100"
                        />
                      </div>
                    </div>
                  )}

                  {(modal.kind === 'add_extra' ||
                    (modal.kind === 'edit_occurrence' && editScope === 'this_only')) && (
                    <div>
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Change Reason / Note (optional)
                      </label>
                      <input
                        type="text"
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        placeholder="e.g., Room switched to Auditorium / Rescheduled makeup"
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  )}
                </>
              )}

              {formError && (
                <p className="text-xs text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
                  {formError}
                </p>
              )}

              <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setModal({ kind: 'closed' })}
                  disabled={saving}
                  className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className={`px-4 py-2 text-xs font-medium rounded-lg text-white cursor-pointer disabled:opacity-50 whitespace-nowrap ${
                    modal.kind === 'cancel_occurrence'
                      ? 'bg-red-600 hover:bg-red-700'
                      : 'bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-500'
                  }`}
                >
                  {saving
                    ? 'Saving...'
                    : modal.kind === 'cancel_occurrence'
                    ? 'Cancel This Occurrence'
                    : 'Save Class Schedule'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
