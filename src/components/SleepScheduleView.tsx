import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarOff,
  Check,
  Copy,
  Moon,
  RotateCcw,
  Save,
  Trash2,
} from 'lucide-react';
import {
  addDaysToIsoDate,
  createDefaultSleepSchedule,
  DEFAULT_SLEEP_TIMEZONE,
  expandSleepWindowsForDates,
  isTimeInSleepProtectedWindow,
  validateSleepScheduleEntry,
  WEEKDAY_NAMES_SHORT,
} from '../../shared/sleepSchedule';
import type { AvailabilityMode } from '../../shared/capacityEngine';
import type { WeekdayNumber } from '../../shared/classRoutine';
import { proposeScheduleRevision } from '../services/apiClient';
import type {
  CalendarBusyBlockInput,
  ClassRoutine,
  ClassScheduleException,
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
} from '../utils/dateUtils';

interface SleepScheduleViewProps {
  todayDate: string;
  monthKey?: string;
  sleepSchedules: SleepScheduleDay[];
  sleepOverrides: SleepOverride[];
  targets?: MonthlyTarget[];
  tasks?: DailyTask[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  externalBusyBlocks?: CalendarBusyBlockInput[];
  dailyCapacityMinutes?: number;
  weekendCapacityMinutes?: number;
  availabilityMode?: AvailabilityMode;
  onSaveSleepDay: (input: Omit<SleepScheduleDay, 'ownerId' | 'id'> & { id?: string }) => Promise<void>;
  onResetDefaults: () => Promise<void>;
  onUpsertOverride: (input: Omit<SleepOverride, 'ownerId' | 'id'> & { id?: string }) => Promise<void>;
  onDeleteOverride: (overrideId: string) => Promise<void>;
  onTriggerRevisionProposal?: (proposal: ScheduleRevisionProposal) => void;
}

const ORDERED_WEEKDAYS: WeekdayNumber[] = [1, 2, 3, 4, 5, 6, 0];

const FULL_WEEKDAY_NAMES: Record<WeekdayNumber, string> = {
  0: 'Sunday',
  1: 'Monday',
  2: 'Tuesday',
  3: 'Wednesday',
  4: 'Thursday',
  5: 'Friday',
  6: 'Saturday',
};

export const SleepScheduleView: React.FC<SleepScheduleViewProps> = ({
  todayDate,
  monthKey = todayDate.slice(0, 7),
  sleepSchedules,
  sleepOverrides,
  targets = [],
  tasks = [],
  classRoutines = [],
  classExceptions = [],
  externalBusyBlocks = [],
  dailyCapacityMinutes = 240,
  weekendCapacityMinutes = 300,
  availabilityMode = 'focus_budget',
  onSaveSleepDay,
  onResetDefaults,
  onUpsertOverride,
  onDeleteOverride,
  onTriggerRevisionProposal,
}) => {
  const effectiveSchedules = useMemo(() => {
    const defaults = createDefaultSleepSchedule('');
    const byDow = new Map<WeekdayNumber, SleepScheduleDay>();
    for (const d of defaults) byDow.set(d.dayOfWeek, d);
    for (const s of sleepSchedules) byDow.set(s.dayOfWeek, s);
    return ORDERED_WEEKDAYS.map((dow) => byDow.get(dow)!);
  }, [sleepSchedules]);

  const [drafts, setDrafts] = useState<Record<number, SleepScheduleDay>>({});
  const [savingDow, setSavingDow] = useState<number | null>(null);
  const [savedDow, setSavedDow] = useState<number | null>(null);
  const [resetting, setResetting] = useState(false);
  const [dayError, setDayError] = useState<Record<number, string>>({});
  const [proposingRevision, setProposingRevision] = useState(false);
  const [impactNotice, setImpactNotice] = useState<string | null>(null);

  // Override form state
  const [ovDate, setOvDate] = useState(todayDate);
  const [ovSleepStart, setOvSleepStart] = useState('00:00');
  const [ovWakeUp, setOvWakeUp] = useState('08:00');
  const [ovWindDown, setOvWindDown] = useState(30);
  const [ovWakePrep, setOvWakePrep] = useState(20);
  const [ovIsRestDay, setOvIsRestDay] = useState(false);
  const [ovNote, setOvNote] = useState('');
  const [ovSaving, setOvSaving] = useState(false);
  const [ovError, setOvError] = useState<string | null>(null);

  const getRow = (dow: WeekdayNumber): SleepScheduleDay => {
    return drafts[dow] ?? effectiveSchedules.find((s) => s.dayOfWeek === dow)!;
  };

  const mergedSchedulesForPreview = useMemo(() => {
    return ORDERED_WEEKDAYS.map((dow) => getRow(dow));
  }, [drafts, effectiveSchedules]);

  const rollingDates = useMemo(() => {
    const list: string[] = [];
    for (let i = 0; i < 7; i++) {
      list.push(addDaysToIsoDate(todayDate, i));
    }
    return list;
  }, [todayDate]);

  const weekSleepSummaries = useMemo(
    () =>
      expandSleepWindowsForDates({
        dates: rollingDates,
        schedules: mergedSchedulesForPreview,
        overrides: sleepOverrides,
      }),
    [rollingDates, mergedSchedulesForPreview, sleepOverrides]
  );

  const weeklyTotals = useMemo(() => {
    let totalSleepMin = 0;
    let totalAwakeMin = 0;
    let totalBufferMin = 0;
    for (const date of rollingDates) {
      const sum = weekSleepSummaries.get(date);
      if (!sum) continue;
      totalSleepMin += sum.sleepMinutes;
      totalAwakeMin += sum.totalAwakeWindowMinutes;
      totalBufferMin += sum.windDownMinutes + sum.wakePrepMinutes;
    }
    return { totalSleepMin, totalAwakeMin, totalBufferMin };
  }, [rollingDates, weekSleepSummaries]);

  const activeRollingSleepOverlaps = useMemo(() => {
    const dateSet = new Set(rollingDates);
    const overlaps: Array<{
      taskId: string;
      taskTitle: string;
      dayDate: string;
      windowLabel: string;
    }> = [];
    for (const t of tasks) {
      if (t.isDone || t.status === 'unscheduled' || t.status === 'cancelled') continue;
      if (!dateSet.has(t.dayDate)) continue;
      const startTime = getTaskScheduledTime(t);
      const hit = isTimeInSleepProtectedWindow({
        dayDate: t.dayDate,
        startTime,
        durationMinutes: t.estimatedMinutes || 30,
        sleepSummaries: weekSleepSummaries,
      });
      if (hit.blocked && hit.matchingInterval) {
        overlaps.push({
          taskId: t.id,
          taskTitle: t.title,
          dayDate: t.dayDate,
          windowLabel: `${hit.matchingInterval.label} (${hit.matchingInterval.startTime}–${hit.matchingInterval.endTime})`,
        });
      }
    }
    return overlaps;
  }, [tasks, rollingDates, weekSleepSummaries]);

  const requestSleepRevisionProposal = async (
    triggerReason: string,
    nextSchedules: SleepScheduleDay[],
    nextOverrides: SleepOverride[]
  ) => {
    if (!onTriggerRevisionProposal || tasks.length === 0) return;
    setProposingRevision(true);
    setImpactNotice(null);
    try {
      const monthTargets = targets.filter((t) => t.monthKey === monthKey);
      const proposal = await proposeScheduleRevision({
        todayDate,
        monthKey,
        daysLeftInMonth: getDaysRemainingInMonth(todayDate, monthKey),
        weekDates: rollingDates,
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
        classRoutines,
        classExceptions,
        sleepSchedules: nextSchedules,
        sleepOverrides: nextOverrides,
      });
      const hasMoves =
        proposal.diffItems.some((d) => d.changeType === 'rescheduled' || d.changeType === 'unscheduled') ||
        proposal.affectedTaskCount > 0;
      if (hasMoves) {
        onTriggerRevisionProposal(proposal);
      } else {
        setImpactNotice(
          'Sleep schedule updated. No pending Growth Tasks overlapped your protected sleep or recovery windows.'
        );
      }
    } catch (err: unknown) {
      setImpactNotice(
        err instanceof Error
          ? `Sleep window saved, but revision check failed: ${err.message}`
          : 'Sleep window saved.'
      );
    } finally {
      setProposingRevision(false);
    }
  };

  const handleFieldChange = (
    dow: WeekdayNumber,
    patch: Partial<SleepScheduleDay>
  ) => {
    const current = getRow(dow);
    const updated = { ...current, ...patch };
    setDrafts((prev) => ({ ...prev, [dow]: updated }));
    setDayError((prev) => {
      const next = { ...prev };
      delete next[dow];
      return next;
    });
    setSavedDow((prev) => (prev === dow ? null : prev));
  };

  const handleCopyPreviousDay = (idx: number) => {
    const targetDow = ORDERED_WEEKDAYS[idx];
    const prevDow = ORDERED_WEEKDAYS[(idx - 1 + ORDERED_WEEKDAYS.length) % ORDERED_WEEKDAYS.length];
    const source = getRow(prevDow);
    handleFieldChange(targetDow, {
      sleepStartHHMM: source.sleepStartHHMM,
      wakeUpHHMM: source.wakeUpHHMM,
      windDownMinutes: source.windDownMinutes,
      wakePrepMinutes: source.wakePrepMinutes,
      enabled: source.enabled,
    });
  };

  const handleSaveRow = async (dow: WeekdayNumber) => {
    const row = getRow(dow);
    const validation = validateSleepScheduleEntry(row);
    if (!validation.valid) {
      setDayError((prev) => ({ ...prev, [dow]: validation.error || 'Invalid sleep window.' }));
      return;
    }
    setSavingDow(dow);
    try {
      const updatedRow: SleepScheduleDay = {
        ...row,
        targetSleepMinutes: validation.sleepDurationMinutes,
      };
      await onSaveSleepDay({
        id: row.id,
        dayOfWeek: dow,
        sleepStartHHMM: row.sleepStartHHMM,
        wakeUpHHMM: row.wakeUpHHMM,
        targetSleepMinutes: validation.sleepDurationMinutes,
        windDownMinutes: row.windDownMinutes,
        wakePrepMinutes: row.wakePrepMinutes,
        enabled: row.enabled,
      });
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[dow];
        return next;
      });
      setSavedDow(dow);
      const nextSchedules = effectiveSchedules.map((s) =>
        s.dayOfWeek === dow ? updatedRow : s
      );
      await requestSleepRevisionProposal(
        `Updated sleep window for ${FULL_WEEKDAY_NAMES[dow]}`,
        nextSchedules,
        sleepOverrides
      );
    } finally {
      setSavingDow(null);
    }
  };

  const handleResetDefaults = async () => {
    setResetting(true);
    try {
      await onResetDefaults();
      setDrafts({});
      setDayError({});
      const defaults = createDefaultSleepSchedule('');
      await requestSleepRevisionProposal(
        'Reset 7-day sleep schedule to defaults',
        defaults,
        sleepOverrides
      );
    } finally {
      setResetting(false);
    }
  };

  const handleSaveOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    setOvError(null);
    if (!ovDate) {
      setOvError('Choose a date for this temporary sleep override.');
      return;
    }
    const validation = validateSleepScheduleEntry({
      sleepStartHHMM: ovSleepStart,
      wakeUpHHMM: ovWakeUp,
      windDownMinutes: ovWindDown,
      wakePrepMinutes: ovWakePrep,
    });
    if (!validation.valid) {
      setOvError(validation.error || 'Invalid sleep window.');
      return;
    }
    setOvSaving(true);
    try {
      const overridePayload = {
        date: ovDate,
        sleepStartHHMM: ovSleepStart,
        wakeUpHHMM: ovWakeUp,
        windDownMinutes: ovWindDown,
        wakePrepMinutes: ovWakePrep,
        isRestDay: ovIsRestDay,
        note: ovNote.trim() || undefined,
      };
      await onUpsertOverride(overridePayload);
      setOvNote('');
      const nextOverrides: SleepOverride[] = [
        ...sleepOverrides.filter((o) => o.date !== ovDate),
        { id: `ov_${ovDate}`, ownerId: 'local', ...overridePayload },
      ];
      await requestSleepRevisionProposal(
        `Updated sleep override for ${ovDate}`,
        effectiveSchedules,
        nextOverrides
      );
    } finally {
      setOvSaving(false);
    }
  };

  const sortedOverrides = useMemo(
    () => [...sleepOverrides].sort((a, b) => a.date.localeCompare(b.date)),
    [sleepOverrides]
  );

  return (
    <div className="space-y-6">
      {/* Header & Summary Strip */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Moon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
                Daily Sleep & Recovery Protection
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-2xl">
              Configure distinct bedtimes and wake-up windows for every weekday in{' '}
              <span className="font-mono">{DEFAULT_SLEEP_TIMEZONE}</span>. Overnight sleep crossing
              midnight automatically protects morning hours on the next calendar day. Tasks and
              work reminders are never scheduled inside sleep, wind-down, or wake-prep windows.
            </p>
          </div>
          <button
            type="button"
            onClick={handleResetDefaults}
            disabled={resetting}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-50 shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            {resetting ? 'Resetting…' : 'Reset 7-Day Defaults'}
          </button>
        </div>

        <div className="mt-5 grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4 border-t border-slate-100 dark:border-slate-800">
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400 dark:text-slate-500">
              7-Day Protected Sleep
            </p>
            <p className="mt-1 font-mono tabular-nums text-lg font-semibold text-slate-900 dark:text-slate-100">
              {formatMinutes(weeklyTotals.totalSleepMin)}
            </p>
          </div>
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400 dark:text-slate-500">
              Wind-Down + Wake Prep Buffers
            </p>
            <p className="mt-1 font-mono tabular-nums text-lg font-semibold text-slate-900 dark:text-slate-100">
              {formatMinutes(weeklyTotals.totalBufferMin)}
            </p>
          </div>
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400 dark:text-slate-500">
              Net Awake Window (7 Days)
            </p>
            <p className="mt-1 font-mono tabular-nums text-lg font-semibold text-emerald-700 dark:text-emerald-400">
              {formatMinutes(weeklyTotals.totalAwakeMin)}
            </p>
          </div>
        </div>
      </div>

      {activeRollingSleepOverlaps.length > 0 && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-800 dark:text-amber-300">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                {activeRollingSleepOverlaps.length} Growth Task
                {activeRollingSleepOverlaps.length === 1 ? '' : 's'} Overlap Sleep / Recovery Windows
              </span>
            </div>
            <p className="text-xs text-amber-800/90 dark:text-amber-200">
              {activeRollingSleepOverlaps
                .slice(0, 2)
                .map((o) => `"${o.taskTitle}" overlaps ${o.windowLabel} on ${o.dayDate}`)
                .join(' · ')}
            </p>
          </div>
          {onTriggerRevisionProposal && (
            <button
              type="button"
              disabled={proposingRevision}
              onClick={() =>
                void requestSleepRevisionProposal(
                  `${activeRollingSleepOverlaps.length} task(s) overlap protected sleep/recovery windows`,
                  mergedSchedulesForPreview,
                  sleepOverrides
                )
              }
              className="px-3.5 py-2 text-xs font-medium rounded-lg bg-amber-700 text-white hover:bg-amber-800 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {proposingRevision ? 'Checking…' : 'Propose Schedule Revision'}
            </button>
          )}
        </div>
      )}

      {impactNotice && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3 text-xs text-slate-600 dark:text-slate-300">
          {impactNotice}
        </div>
      )}

      {/* Main Split: 7-Day Recurring Editor + Date-Specific Overrides */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Mon-Sun Per-Weekday Sleep Editor */}
        <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Weekly Sleep Routine (Mon–Sun)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Bedtime starts on that weekday night and projects into the next morning when crossing midnight.
              </p>
            </div>
          </div>

          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {ORDERED_WEEKDAYS.map((dow, idx) => {
              const row = getRow(dow);
              const validation = validateSleepScheduleEntry(row);
              const isDirty = Boolean(drafts[dow]);
              const errMsg = dayError[dow];
              const isSaving = savingDow === dow;
              const isSaved = savedDow === dow && !isDirty;

              return (
                <div
                  key={dow}
                  className={`p-4 sm:px-5 space-y-3 ${
                    !row.enabled ? 'opacity-65 bg-slate-50/70 dark:bg-slate-950/40' : ''
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={row.enabled}
                          onChange={(e) => handleFieldChange(dow, { enabled: e.target.checked })}
                          className="h-4 w-4 rounded border-slate-300 dark:border-slate-700 text-indigo-600 focus:ring-indigo-500"
                        />
                        <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 w-24">
                          {FULL_WEEKDAY_NAMES[dow]}
                        </span>
                      </label>
                      <span className="font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400">
                        {validation.valid
                          ? `${formatMinutes(validation.sleepDurationMinutes)} sleep`
                          : 'Invalid window'}
                      </span>
                      {row.sleepStartHHMM >= row.wakeUpHHMM && row.sleepStartHHMM !== '00:00' && (
                        <span className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
                          · Crosses midnight
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleCopyPreviousDay(idx)}
                        title="Copy previous weekday settings"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                      >
                        <Copy className="w-3 h-3" />
                        Copy prev
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSaveRow(dow)}
                        disabled={isSaving || !validation.valid}
                        className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                          isDirty
                            ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-slate-100'
                            : 'border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                        } disabled:opacity-50`}
                      >
                        {isSaved ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                            Saved
                          </>
                        ) : (
                          <>
                            <Save className="w-3 h-3" />
                            {isSaving ? 'Saving…' : 'Save'}
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Bedtime
                      </label>
                      <input
                        type="time"
                        value={row.sleepStartHHMM}
                        onChange={(e) =>
                          handleFieldChange(dow, { sleepStartHHMM: e.target.value })
                        }
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Wake-Up
                      </label>
                      <input
                        type="time"
                        value={row.wakeUpHHMM}
                        onChange={(e) =>
                          handleFieldChange(dow, { wakeUpHHMM: e.target.value })
                        }
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Wind-Down (min)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={180}
                        step={5}
                        value={row.windDownMinutes}
                        onChange={(e) =>
                          handleFieldChange(dow, {
                            windDownMinutes: Math.max(0, Math.min(180, Number(e.target.value) || 0)),
                          })
                        }
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Wake Prep (min)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={180}
                        step={5}
                        value={row.wakePrepMinutes}
                        onChange={(e) =>
                          handleFieldChange(dow, {
                            wakePrepMinutes: Math.max(0, Math.min(180, Number(e.target.value) || 0)),
                          })
                        }
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  {(errMsg || !validation.valid) && (
                    <p className="flex items-center gap-1.5 text-xs text-rose-600 dark:text-rose-400">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      {errMsg || validation.error}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Right: Date-Specific Temporary Overrides & Rolling 7-Day Timeline */}
        <div className="lg:col-span-5 space-y-6">
          {/* Date-Specific Override Form */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
              <CalendarOff className="w-4 h-4 text-amber-600 dark:text-amber-400" />
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Temporary Date-Specific Sleep Change
              </h3>
            </div>

            <form onSubmit={handleSaveOverride} className="p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                    Night Starting Date
                  </label>
                  <input
                    type="date"
                    value={ovDate}
                    onChange={(e) => setOvDate(e.target.value)}
                    required
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                    Bedtime
                  </label>
                  <input
                    type="time"
                    value={ovSleepStart}
                    onChange={(e) => setOvSleepStart(e.target.value)}
                    required
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                    Wake-Up
                  </label>
                  <input
                    type="time"
                    value={ovWakeUp}
                    onChange={(e) => setOvWakeUp(e.target.value)}
                    required
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                    Wind-Down (min)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={180}
                    step={5}
                    value={ovWindDown}
                    onChange={(e) =>
                      setOvWindDown(Math.max(0, Math.min(180, Number(e.target.value) || 0)))
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                    Wake Prep (min)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={180}
                    step={5}
                    value={ovWakePrep}
                    onChange={(e) =>
                      setOvWakePrep(Math.max(0, Math.min(180, Number(e.target.value) || 0)))
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <input
                  type="text"
                  value={ovNote}
                  onChange={(e) => setOvNote(e.target.value)}
                  maxLength={200}
                  placeholder="Optional reason (e.g., Late exam study, early flight, recovery day)"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400"
                />
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={ovIsRestDay}
                    onChange={(e) => setOvIsRestDay(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 dark:border-slate-700 text-indigo-600 focus:ring-indigo-500"
                  />
                  Mark as low-load / recovery day
                </label>
              </div>

              {ovError && (
                <p className="text-xs text-rose-600 dark:text-rose-400">{ovError}</p>
              )}

              <button
                type="submit"
                disabled={ovSaving}
                className="w-full py-2 px-4 rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-medium hover:bg-slate-800 dark:hover:bg-slate-100 transition-colors disabled:opacity-50"
              >
                {ovSaving ? 'Saving Override…' : 'Save Date Override'}
              </button>
            </form>

            {sortedOverrides.length > 0 && (
              <div className="border-t border-slate-200 dark:border-slate-800 divide-y divide-slate-200 dark:divide-slate-800">
                {sortedOverrides.map((ov) => (
                  <div
                    key={ov.id}
                    className="px-5 py-3 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                        {ov.date} · {formatTime12h(ov.sleepStartHHMM)} – {formatTime12h(ov.wakeUpHHMM)}
                        {ov.isRestDay ? ' · Rest day' : ''}
                      </p>
                      {ov.note && (
                        <p className="text-slate-500 dark:text-slate-400 truncate">{ov.note}</p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => onDeleteOverride(ov.id)}
                      className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 transition-colors shrink-0"
                      title="Remove override"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 7-Day Sleep vs Awake Timeline */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Rolling 7-Day Awake & Sleep Projection
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Includes midnight-crossing carryover from the prior night.
              </p>
            </div>

            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {rollingDates.map((date) => {
                const summary = weekSleepSummaries.get(date);
                if (!summary) return null;
                const dayMeta = formatDayShort(date);
                const sleepPct = Math.round((summary.sleepMinutes / 1440) * 100);
                const bufferPct = Math.round(
                  ((summary.windDownMinutes + summary.wakePrepMinutes) / 1440) * 100
                );

                return (
                  <div key={date} className="px-5 py-3.5 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {dayMeta.label}
                        </span>
                        <span className="font-mono text-[11px] text-slate-400">
                          {WEEKDAY_NAMES_SHORT[summary.dayOfWeek]}
                        </span>
                        {summary.hasOverride && (
                          <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                            · Override
                          </span>
                        )}
                      </div>
                      <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                        {formatMinutes(summary.totalAwakeWindowMinutes)} awake
                      </span>
                    </div>

                    {/* 24h segmented timeline bar */}
                    <div className="h-2.5 w-full rounded-full bg-emerald-100 dark:bg-emerald-950/50 overflow-hidden relative flex">
                      <div
                        className="h-full bg-indigo-500/80 dark:bg-indigo-400/70"
                        style={{ width: `${Math.min(100, sleepPct)}%` }}
                        title={`Protected sleep: ${formatMinutes(summary.sleepMinutes)}`}
                      />
                      <div
                        className="h-full bg-amber-400/80 dark:bg-amber-500/60"
                        style={{ width: `${Math.min(100 - sleepPct, bufferPct)}%` }}
                        title={`Wind-down & wake-prep: ${formatMinutes(
                          summary.windDownMinutes + summary.wakePrepMinutes
                        )}`}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                      {summary.protectedIntervals.length === 0 ? (
                        <span>No sleep protection enabled on this date</span>
                      ) : (
                        summary.protectedIntervals.map((iv, i) => (
                          <span key={`${iv.sourceDate}-${iv.kind}-${i}`}>
                            {i > 0 ? '· ' : ''}
                            {iv.kind === 'sleep'
                              ? 'Sleep'
                              : iv.kind === 'wind_down'
                              ? 'Wind-down'
                              : 'Wake prep'}{' '}
                            {iv.startTime}–{iv.endTime}
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
