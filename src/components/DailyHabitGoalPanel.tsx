import React, { useState } from 'react';
import { Repeat } from 'lucide-react';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/locales/en';
import type { SchedulingPreferences } from '../types';
import {
  applyDailyHabitGoal,
  checkDailyHabitGoal,
  goalEndDate,
  readDailyHabitGoal,
  HABIT_DEFAULT_SESSION_MINUTES,
  HABIT_MAX_DAYS,
  HABIT_MAX_SESSION_MINUTES,
  HABIT_MIN_SESSION_MINUTES,
  HABIT_UNIT_LABEL,
  type DailyHabitGoal,
  type DailyHabitGoalProblem,
} from '../../shared/dailyHabitGoal';

export interface DailyHabitGoalChange {
  prefs: SchedulingPreferences;
  startDate: string;
  totalUnits: number;
  unitLabel: string;
}

interface DailyHabitGoalPanelProps {
  prefs: SchedulingPreferences | undefined;
  startDate: string;
  todayIso: string;
  onApply: (change: DailyHabitGoalChange) => void;
}

const PROBLEM_KEYS: Record<DailyHabitGoalProblem, TranslationKey> = {
  invalid_start: 'habit.errStart',
  invalid_days: 'habit.errDays',
  invalid_minutes: 'habit.errMinutes',
  invalid_time: 'habit.errTime',
  crosses_midnight: 'habit.errMidnight',
};

const inputClass =
  'w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600';
const labelClass = 'block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1';

/**
 * "Do this every day for N days": one session daily from a start date, optionally at a fixed time.
 * Shown for targets whose work frequency is daily; writes through to the target form's fields.
 */
export function DailyHabitGoalPanel({ prefs, startDate, todayIso, onApply }: DailyHabitGoalPanelProps) {
  const { t } = useI18n();
  const saved = readDailyHabitGoal(prefs, startDate);
  const [days, setDays] = useState(saved ? String(saved.goalDays) : '');
  const [start, setStart] = useState(saved?.startDate ?? (startDate || todayIso));
  const [time, setTime] = useState(saved?.dailyTime ?? '');
  const [minutes, setMinutes] = useState(String(saved?.sessionMinutes ?? HABIT_DEFAULT_SESSION_MINUTES));
  const [problem, setProblem] = useState<DailyHabitGoalProblem | null>(null);
  const [applied, setApplied] = useState<DailyHabitGoal | null>(saved);

  const update = (next: { days?: string; start?: string; time?: string; minutes?: string }) => {
    const d = next.days ?? days;
    const s = next.start ?? start;
    const tm = next.time ?? time;
    const m = next.minutes ?? minutes;
    if (next.days !== undefined) setDays(d);
    if (next.start !== undefined) setStart(s);
    if (next.time !== undefined) setTime(tm);
    if (next.minutes !== undefined) setMinutes(m);

    if (!d.trim()) {
      setProblem(null);
      return;
    }
    const goal: DailyHabitGoal = {
      startDate: s,
      goalDays: Number(d),
      sessionMinutes: Number(m),
      ...(tm ? { dailyTime: tm } : {}),
    };
    const issue = checkDailyHabitGoal(goal);
    setProblem(issue);
    if (issue) return;
    setApplied(goal);
    onApply({
      prefs: applyDailyHabitGoal(prefs, goal),
      startDate: goal.startDate,
      totalUnits: goal.goalDays,
      unitLabel: HABIT_UNIT_LABEL,
    });
  };

  return (
    <div className="rounded-xl border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-3 space-y-3">
      <div className="flex items-start gap-2">
        <Repeat className="h-4 w-4 mt-0.5 text-blue-600 dark:text-blue-400" aria-hidden="true" />
        <div>
          <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">{t('habit.title')}</p>
          <p className="text-[11px] text-slate-600 dark:text-slate-400">{t('habit.hint')}</p>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div>
          <label className={labelClass} htmlFor="habit-days">
            {t('habit.goalDays')}
          </label>
          <input
            id="habit-days"
            type="number"
            inputMode="numeric"
            min={1}
            max={HABIT_MAX_DAYS}
            value={days}
            placeholder="120"
            onChange={(e) => update({ days: e.target.value })}
            className={`${inputClass} font-mono tabular-nums`}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="habit-start">
            {t('habit.startDate')}
          </label>
          <input
            id="habit-start"
            type="date"
            value={start}
            onChange={(e) => update({ start: e.target.value })}
            className={`${inputClass} font-mono tabular-nums`}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="habit-time">
            {t('habit.dailyTime')}
          </label>
          <input
            id="habit-time"
            type="time"
            value={time}
            onChange={(e) => update({ time: e.target.value })}
            className={`${inputClass} font-mono tabular-nums`}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="habit-minutes">
            {t('habit.sessionMinutes')}
          </label>
          <input
            id="habit-minutes"
            type="number"
            inputMode="numeric"
            min={HABIT_MIN_SESSION_MINUTES}
            max={HABIT_MAX_SESSION_MINUTES}
            step={5}
            value={minutes}
            onChange={(e) => update({ minutes: e.target.value })}
            className={`${inputClass} font-mono tabular-nums`}
          />
        </div>
      </div>

      {problem ? (
        <p role="alert" className="text-[11px] font-medium text-rose-600 dark:text-rose-400">
          {t(PROBLEM_KEYS[problem])}
        </p>
      ) : applied && days.trim() ? (
        <p className="text-[11px] text-slate-700 dark:text-slate-300">
          {t('habit.summary', {
            days: String(applied.goalDays),
            end: goalEndDate(applied.startDate, applied.goalDays),
            time: applied.dailyTime ?? t('habit.anyTime'),
            minutes: String(applied.sessionMinutes),
          })}
        </p>
      ) : (
        <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('habit.emptyHint')}</p>
      )}
    </div>
  );
}
