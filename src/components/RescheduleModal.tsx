import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Calendar, CheckCircle2, Clock, Sparkles, X } from 'lucide-react';
import {
  computeEffectiveClassSessions,
  isValidDateStr,
  isValidHHMM,
  validateTaskTimeSlot,
} from '../../shared/classRoutine';
import { expandSleepWindowsForDates } from '../../shared/sleepSchedule';
import { ApiClientError, validateScheduleSlot } from '../services/apiClient';
import type {
  CalendarBusyBlockInput,
  ClassRoutine,
  ClassScheduleException,
  DailyTask,
  SleepOverride,
  SleepScheduleDay,
  SlotConflictDetail,
} from '../types';
import { formatTime12h, getTaskScheduledTime } from '../utils/alarmUtils';
import { formatMinutes } from '../utils/dateUtils';
import { useI18n } from '../i18n';

interface RescheduleModalProps {
  task: DailyTask | null;
  classRoutines: ClassRoutine[];
  classExceptions: ClassScheduleException[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  externalBusyBlocks: CalendarBusyBlockInput[];
  existingTasks: DailyTask[];
  notificationId?: string;
  onConfirmReschedule: (params: {
    task: DailyTask;
    newDayDate: string;
    newScheduledTime: string;
    newEstimatedMinutes: number;
    notificationId?: string;
  }) => Promise<void>;
  onClose: () => void;
}

export function RescheduleModal({
  task,
  classRoutines,
  classExceptions,
  sleepSchedules = [],
  sleepOverrides = [],
  externalBusyBlocks,
  existingTasks,
  notificationId,
  onConfirmReschedule,
  onClose,
}: RescheduleModalProps) {
  const { t } = useI18n();
  const [dayDate, setDayDate] = useState('');
  const [scheduledTime, setScheduledTime] = useState('09:00');
  const [estimatedMinutes, setEstimatedMinutes] = useState(30);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [serverConflicts, setServerConflicts] = useState<SlotConflictDetail[] | null>(null);
  const [serverSuggestions, setServerSuggestions] = useState<Array<{
    startTime: string;
    endTime: string;
  }> | null>(null);
  const [checkingServer, setCheckingServer] = useState(false);

  useEffect(() => {
    if (!task) return;
    setDayDate(task.dayDate);
    setScheduledTime(getTaskScheduledTime(task));
    setEstimatedMinutes(Math.max(5, Math.min(720, task.estimatedMinutes || 30)));
    setSubmitError(null);
    setServerConflicts(null);
    setServerSuggestions(null);
  }, [task]);

  const sleepProtectedIntervals = useMemo(() => {
    if (!isValidDateStr(dayDate)) return [];
    const sleepMap = expandSleepWindowsForDates({
      dates: [dayDate],
      schedules: sleepSchedules,
      overrides: sleepOverrides,
    });
    return sleepMap.get(dayDate)?.protectedIntervals ?? [];
  }, [dayDate, sleepSchedules, sleepOverrides]);

  const clientValidation = useMemo(() => {
    if (!task || !isValidDateStr(dayDate) || !isValidHHMM(scheduledTime)) {
      return { valid: true, conflicts: [] as SlotConflictDetail[], suggestedFreeSlots: [] };
    }
    const daySessions = computeEffectiveClassSessions({
      routines: classRoutines,
      exceptions: classExceptions,
      dates: [dayDate],
    });
    return validateTaskTimeSlot({
      dayDate,
      startTime: scheduledTime,
      durationMinutes: estimatedMinutes,
      ignoreTaskId: task.id,
      classSessions: daySessions,
      sleepProtectedIntervals,
      externalBusyBlocks,
      existingTasks,
    });
  }, [
    task,
    dayDate,
    scheduledTime,
    estimatedMinutes,
    classRoutines,
    classExceptions,
    sleepProtectedIntervals,
    externalBusyBlocks,
    existingTasks,
  ]);

  useEffect(() => {
    if (!task || !isValidDateStr(dayDate) || !isValidHHMM(scheduledTime)) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setCheckingServer(true);
      const daySessions = computeEffectiveClassSessions({
        routines: classRoutines,
        exceptions: classExceptions,
        dates: [dayDate],
      });
      void validateScheduleSlot({
        dayDate,
        startTime: scheduledTime,
        durationMinutes: estimatedMinutes,
        ignoreTaskId: task.id,
        classSessions: daySessions,
        sleepSchedules,
        sleepOverrides,
        externalBusyBlocks: externalBusyBlocks.filter((b) => b.dayDate === dayDate),
        existingTasks: existingTasks
          .filter((t) => t.dayDate === dayDate && t.id !== task.id)
          .map((t) => ({
            id: t.id,
            title: t.title,
            dayDate: t.dayDate,
            scheduledTime: getTaskScheduledTime(t),
            timeBlock: t.timeBlock,
            estimatedMinutes: t.estimatedMinutes,
            isDone: t.isDone,
            status: t.status,
          })),
      })
        .then((res) => {
          if (cancelled) return;
          setServerConflicts(res.conflicts);
          setServerSuggestions(res.suggestedFreeSlots);
        })
        .catch(() => {
          // Offline fallback uses instant clientValidation seamlessly
        })
        .finally(() => {
          if (!cancelled) setCheckingServer(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    task,
    dayDate,
    scheduledTime,
    estimatedMinutes,
    classRoutines,
    classExceptions,
    sleepProtectedIntervals,
    externalBusyBlocks,
    existingTasks,
  ]);

  if (!task) return null;

  const activeConflicts =
    serverConflicts !== null && serverConflicts.length > 0
      ? serverConflicts
      : clientValidation.conflicts;
  const activeSuggestions =
    serverSuggestions && serverSuggestions.length > 0
      ? serverSuggestions
      : clientValidation.suggestedFreeSlots;
  const hasConflict = activeConflicts.length > 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValidDateStr(dayDate) || !isValidHHMM(scheduledTime)) {
      setSubmitError(t('resched.errInvalidDate'));
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onConfirmReschedule({
        task,
        newDayDate: dayDate,
        newScheduledTime: scheduledTime,
        newEstimatedMinutes: estimatedMinutes,
        notificationId,
      });
      onClose();
    } catch (err: unknown) {
      if (err instanceof ApiClientError) {
        if (err.conflicts) setServerConflicts(err.conflicts);
        if (err.suggestedFreeSlots) setServerSuggestions(err.suggestedFreeSlots);
        setSubmitError(err.message);
      } else {
        setSubmitError(err instanceof Error ? err.message : t('resched.errUnable'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="reschedule-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2
              id="reschedule-modal-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
            >
              {t('resched.title')}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
              {task.title}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label={t('resched.closeAria')}
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                <span className="inline-flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5" />
                  <span>{t('resched.dateLabel')}</span>
                </span>
              </label>
              <input
                type="date"
                value={dayDate}
                onChange={(e) => {
                  setDayDate(e.target.value);
                  setServerConflicts(null);
                  setSubmitError(null);
                }}
                required
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                <span className="inline-flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5" />
                  <span>{t('resched.startTimeLabel')}</span>
                </span>
              </label>
              <input
                type="time"
                value={scheduledTime}
                onChange={(e) => {
                  setScheduledTime(e.target.value);
                  setServerConflicts(null);
                  setSubmitError(null);
                }}
                required
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('resched.durationLabel')}
              </label>
              <input
                type="number"
                min={5}
                max={720}
                step={5}
                value={estimatedMinutes}
                onChange={(e) => {
                  setEstimatedMinutes(Math.max(5, Math.min(720, Number(e.target.value) || 30)));
                  setServerConflicts(null);
                }}
                required
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          {hasConflict ? (
            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-3.5 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>{t('resched.conflictTitle')}</span>
              </div>
              <div className="space-y-1">
                {activeConflicts.map((c, idx) => (
                  <p key={idx} className="text-xs text-amber-800 dark:text-amber-200">
                    {t('resched.overlapsLine', {
                      title: c.title,
                      start: formatTime12h(c.startTime),
                      end: formatTime12h(c.endTime),
                      mins: c.overlapMinutes,
                    })}
                  </p>
                ))}
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-emerald-950/25 px-3.5 py-2.5 flex items-center justify-between text-xs text-emerald-800 dark:text-emerald-300">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {t('resched.slotAvailable', {
                    time: formatTime12h(scheduledTime),
                    dur: formatMinutes(estimatedMinutes),
                  })}
                </span>
              </span>
              {checkingServer && <span className="text-[11px] opacity-75">{t('resched.verifying')}</span>}
            </div>
          )}

          {activeSuggestions.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-slate-600 dark:text-slate-400 inline-flex items-center gap-1">
                <Sparkles className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                <span>{t('resched.suggestedSlots', { date: dayDate })}</span>
              </p>
              <div className="flex flex-wrap gap-2">
                {activeSuggestions.map((slot) => (
                  <button
                    key={`${slot.startTime}-${slot.endTime}`}
                    type="button"
                    onClick={() => {
                      setScheduledTime(slot.startTime);
                      setServerConflicts(null);
                      setSubmitError(null);
                    }}
                    className={`px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg border transition-colors cursor-pointer whitespace-nowrap ${
                      scheduledTime === slot.startTime
                        ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium'
                        : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    {formatTime12h(slot.startTime)} – {formatTime12h(slot.endTime)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {submitError && (
            <p className="text-xs text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
              {submitError}
            </p>
          )}

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              {t('target.cancelBtn')}
            </button>
            <button
              type="submit"
              disabled={submitting || hasConflict}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              {submitting ? t('resched.savingSlot') : t('resched.confirmBtn')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
