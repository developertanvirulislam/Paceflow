import React, { useState } from 'react';
import { CalendarCheck, Repeat, SlidersHorizontal } from 'lucide-react';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/locales/en';
import type { SchedulingPreferences } from '../types';
import {
  HABIT_DEFAULT_SESSION_MINUTES,
  HABIT_MAX_SESSION_MINUTES,
  HABIT_MIN_SESSION_MINUTES,
  daysInclusive,
} from '../../shared/dailyHabitGoal';
import {
  applyDeadlineGoal,
  checkDeadlineGoal,
  isHourUnit,
  planDeadlinePace,
  type DeadlineGoal,
  type DeadlineGoalProblem,
} from '../../shared/deadlinePace';
import { DailyHabitGoalPanel, type DailyHabitGoalChange } from './DailyHabitGoalPanel';

type PlanKind = 'daily' | 'deadline' | 'other';

interface TargetPlanPanelProps {
  prefs: SchedulingPreferences | undefined;
  startDate: string;
  dueDate: string;
  todayIso: string;
  remainingUnits: number;
  unitLabel: string;
  onPrefsChange: (prefs: SchedulingPreferences) => void;
  onHabitApply: (change: DailyHabitGoalChange) => void;
  onTargetDateChange: (targetDate: string) => void;
}

const PLAN_OPTIONS: Array<{ kind: PlanKind; icon: typeof Repeat; title: TranslationKey; hint: TranslationKey }> = [
  { kind: 'daily', icon: Repeat, title: 'plan.daily', hint: 'plan.dailyHint' },
  { kind: 'deadline', icon: CalendarCheck, title: 'plan.deadline', hint: 'plan.deadlineHint' },
  { kind: 'other', icon: SlidersHorizontal, title: 'plan.other', hint: 'plan.otherHint' },
];

const PROBLEM_KEYS: Record<DeadlineGoalProblem, TranslationKey> = {
  invalid_date: 'plan.errDate',
  date_passed: 'plan.errDatePassed',
  invalid_minutes: 'habit.errMinutes',
  invalid_time: 'habit.errTime',
  crosses_midnight: 'habit.errMidnight',
};

const inputClass =
  'w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600 font-mono tabular-nums';
const labelClass = 'block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1';

export function planKindOf(prefs: SchedulingPreferences | undefined): PlanKind {
  if (prefs?.workFrequency === 'daily') return 'daily';
  if (prefs?.workFrequency === 'deadline_based') return 'deadline';
  return 'other';
}

/** Preferences after picking a plan; the fields of the plan that was left are removed. */
export function switchPlan(
  prefs: SchedulingPreferences | undefined,
  kind: PlanKind,
  dueDate: string
): SchedulingPreferences {
  const next: SchedulingPreferences = { ...(prefs ?? {}) };
  const previous = planKindOf(prefs);
  if (previous === kind) return next;
  if (previous !== 'other') {
    delete next.deadlineDate;
    delete next.mustHappenDaily;
    delete next.maxSessionsPerDay;
    delete next.completionUrgency;
  }
  if (kind === 'other') return { ...next, workFrequency: 'flexible' };
  delete next.selectedDays;
  delete next.specificDates;
  if (kind === 'daily') {
    delete next.excludedDays;
    return { ...next, workFrequency: 'daily', mustHappenDaily: true };
  }
  delete next.mustHappenDaily;
  const minutes = next.minSessionMinutes ?? HABIT_DEFAULT_SESSION_MINUTES;
  return {
    ...next,
    workFrequency: 'deadline_based',
    completionUrgency: 'must_finish_before_deadline',
    minSessionMinutes: minutes,
    maxSessionMinutes: minutes,
    ...(dueDate ? { deadlineDate: dueDate } : {}),
  };
}

/** "How should this be done?": every day for N days, finished by a target date, or free settings. */
export function TargetPlanPanel(props: TargetPlanPanelProps) {
  const { t } = useI18n();
  const kind = planKindOf(props.prefs);

  return (
    <div className="space-y-3 border-t border-slate-200 dark:border-slate-800 pt-4">
      <fieldset>
        <legend className="text-xs font-semibold text-slate-900 dark:text-slate-100 mb-2">{t('plan.heading')}</legend>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {PLAN_OPTIONS.map(({ kind: option, icon: Icon, title, hint }) => (
            <label
              key={option}
              className={`flex items-start gap-2 rounded-xl border p-2.5 cursor-pointer focus-within:ring-2 focus-within:ring-blue-600 ${
                kind === option
                  ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/30'
                  : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <input
                type="radio"
                name="target-plan"
                value={option}
                checked={kind === option}
                onChange={() => {
                  props.onPrefsChange(switchPlan(props.prefs, option, props.dueDate));
                }}
                className="sr-only"
              />
              <Icon className="h-4 w-4 mt-0.5 shrink-0 text-blue-600 dark:text-blue-400" aria-hidden="true" />
              <span>
                <span className="block text-xs font-semibold text-slate-900 dark:text-slate-100">{t(title)}</span>
                <span className="block text-[11px] text-slate-600 dark:text-slate-400">{t(hint)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {kind === 'daily' && (
        <DailyHabitGoalPanel
          prefs={props.prefs}
          startDate={props.startDate}
          todayIso={props.todayIso}
          onApply={props.onHabitApply}
        />
      )}
      {kind === 'deadline' && <DeadlineGoalFields {...props} />}
    </div>
  );
}

function DeadlineGoalFields({
  prefs,
  startDate,
  dueDate,
  todayIso,
  remainingUnits,
  unitLabel,
  onPrefsChange,
  onTargetDateChange,
}: TargetPlanPanelProps) {
  const { t } = useI18n();
  const targetDate = prefs?.deadlineDate ?? dueDate;
  const [time, setTime] = useState(
    prefs?.timeFlexibility === 'fixed_time' ? prefs.customTimeRange?.startHHMM ?? '' : ''
  );
  const [minutes, setMinutes] = useState(String(prefs?.minSessionMinutes ?? HABIT_DEFAULT_SESSION_MINUTES));
  const firstDay = startDate > todayIso ? startDate : todayIso;

  const goal: DeadlineGoal = {
    targetDate,
    sessionMinutes: Number(minutes),
    ...(time ? { dailyTime: time } : {}),
  };
  const problem = targetDate ? checkDeadlineGoal(goal, firstDay) : null;

  const update = (next: { date?: string; time?: string; minutes?: string }) => {
    if (next.time !== undefined) setTime(next.time);
    if (next.minutes !== undefined) setMinutes(next.minutes);
    const date = next.date ?? targetDate;
    const dailyTime = next.time ?? time;
    const changed: DeadlineGoal = {
      targetDate: date,
      sessionMinutes: Number(next.minutes ?? minutes),
      ...(dailyTime ? { dailyTime } : {}),
    };
    if (next.date !== undefined) onTargetDateChange(date);
    const issue = checkDeadlineGoal(changed, firstDay);
    if (!issue || issue === 'date_passed') onPrefsChange(applyDeadlineGoal(prefs, changed));
  };

  const days = targetDate && !problem ? daysInclusive(firstDay, targetDate) : 0;
  const sessions = planDeadlinePace({
    remainingUnits,
    availableDays: days,
    sessionMinutes: goal.sessionMinutes,
    ...(isHourUnit(unitLabel) ? { minutesPerUnit: 60 } : {}),
  });
  const perSession = sessions.length ? Number((remainingUnits / sessions.length).toFixed(1)) : 0;

  return (
    <div className="rounded-xl border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-3 space-y-3">
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <div className="col-span-2 sm:col-span-1">
          <label className={labelClass} htmlFor="plan-date">
            {t('plan.targetDate')}
          </label>
          <input
            id="plan-date"
            type="date"
            min={todayIso}
            value={targetDate}
            onChange={(e) => update({ date: e.target.value })}
            className={inputClass}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="plan-time">
            {t('habit.dailyTime')}
          </label>
          <input
            id="plan-time"
            type="time"
            value={time}
            onChange={(e) => update({ time: e.target.value })}
            className={inputClass}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="plan-minutes">
            {t('habit.sessionMinutes')}
          </label>
          <input
            id="plan-minutes"
            type="number"
            inputMode="numeric"
            min={HABIT_MIN_SESSION_MINUTES}
            max={HABIT_MAX_SESSION_MINUTES}
            step={5}
            value={minutes}
            onChange={(e) => update({ minutes: e.target.value })}
            className={inputClass}
          />
        </div>
      </div>
      {problem ? (
        <p role="alert" className="text-[11px] font-medium text-rose-600 dark:text-rose-400">
          {t(PROBLEM_KEYS[problem])}
        </p>
      ) : sessions.length ? (
        <p className="text-[11px] text-slate-700 dark:text-slate-300">
          {t('plan.summary', {
            remaining: String(remainingUnits),
            unit: unitLabel || '',
            days: String(days),
            sessions: String(sessions.length),
            perSession: String(perSession),
            minutes: String(sessions[0].minutes),
          })}
        </p>
      ) : (
        <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('plan.emptyHint')}</p>
      )}
    </div>
  );
}
