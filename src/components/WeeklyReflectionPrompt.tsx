import React, { useEffect, useState } from 'react';
import { BookOpenCheck, X } from 'lucide-react';
import { EnergyLevel, FIELD_LIMITS, SituationLog } from '../types';
import { sendBrowserNotification } from '../utils/alarmUtils';
import { formatDayShort } from '../utils/dateUtils';
import { useI18n } from '../i18n';

export const WEEKLY_REFLECTION_TAG = '#weekly-reflection';

export function isSaturdayEvening(now: Date = new Date()): boolean {
  return now.getDay() === 6 && now.getHours() >= 17;
}

export function hasWeeklyReflectionForDate(logs: SituationLog[], dayDate: string): boolean {
  return logs.some(
    (log) =>
      log.dayDate === dayDate &&
      ((log.tags ?? []).includes(WEEKLY_REFLECTION_TAG) ||
        (log.journalNote ?? '').includes(WEEKLY_REFLECTION_TAG))
  );
}

interface WeeklyReflectionPromptProps {
  todayDate: string;
  logs: SituationLog[];
  defaultAvailableMinutes: number;
  manualOpen: boolean;
  onCloseManual: () => void;
  onSaveJournal: (params: {
    dayDate: string;
    journalNote: string;
    energyLevel: EnergyLevel;
    availableMinutes?: number;
    tags?: string[];
  }) => Promise<void>;
}

export function WeeklyReflectionPrompt({
  todayDate,
  logs,
  defaultAvailableMinutes,
  manualOpen,
  onCloseManual,
  onSaveJournal,
}: WeeklyReflectionPromptProps) {
  const { language, t, formatDate } = useI18n();
  const [saturdayEveningActive, setSaturdayEveningActive] = useState<boolean>(() =>
    isSaturdayEvening(new Date())
  );
  const [dismissedToday, setDismissedToday] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem(`paceflow_weekly_reflection_dismissed_${todayDate}`) === '1';
  });

  const [learningText, setLearningText] = useState('');
  const [energyLevel, setEnergyLevel] = useState<EnergyLevel>('balanced');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const alreadyLoggedToday = hasWeeklyReflectionForDate(logs, todayDate);

  useEffect(() => {
    const check = () => {
      setSaturdayEveningActive(isSaturdayEvening(new Date()));
    };
    check();
    const timer = window.setInterval(check, 30000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    setDismissedToday(
      localStorage.getItem(`paceflow_weekly_reflection_dismissed_${todayDate}`) === '1'
    );
  }, [todayDate]);

  useEffect(() => {
    if (!saturdayEveningActive || alreadyLoggedToday || dismissedToday) return;
    if (typeof window === 'undefined') return;

    const notifKey = `paceflow_weekly_reflection_notified_${todayDate}`;
    if (localStorage.getItem(notifKey) === '1') return;

    localStorage.setItem(notifKey, '1');
    sendBrowserNotification(
      t('reflect.notifTitle'),
      t('reflect.notifBody')
    );
  }, [saturdayEveningActive, alreadyLoggedToday, dismissedToday, todayDate, t]);

  const shouldRenderAuto = saturdayEveningActive && !alreadyLoggedToday && !dismissedToday;
  const visible = shouldRenderAuto || manualOpen;

  if (!visible) return null;

  const handleDismiss = () => {
    if (shouldRenderAuto && typeof window !== 'undefined') {
      localStorage.setItem(`paceflow_weekly_reflection_dismissed_${todayDate}`, '1');
      setDismissedToday(true);
    }
    onCloseManual();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = learningText.trim();
    if (!trimmed || saving) return;

    setSaving(true);
    setError(null);
    try {
      await onSaveJournal({
        dayDate: todayDate,
        journalNote: trimmed,
        energyLevel,
        availableMinutes: defaultAvailableMinutes,
        tags: [WEEKLY_REFLECTION_TAG],
      });
      setLearningText('');
      onCloseManual();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('reflect.errSave'));
    } finally {
      setSaving(false);
    }
  };

  const formattedDate =
    language === 'bn'
      ? formatDate(todayDate, { weekday: 'short', month: 'short', day: 'numeric' })
      : formatDayShort(todayDate).label;

  return (
    <div
      role="region"
      aria-label={t('reflect.regionAria')}
      className="rounded-xl border border-blue-200 dark:border-blue-800 bg-white dark:bg-slate-900 p-5 space-y-4"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-2 text-xs font-medium text-blue-700 dark:text-blue-400">
            <BookOpenCheck className="w-4 h-4 shrink-0" />
            <span>
              {saturdayEveningActive
                ? t('reflect.satCheckIn', { date: formattedDate })
                : t('reflect.weeklyLabel', { date: formattedDate })}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono">{WEEKLY_REFLECTION_TAG}</span>
          </div>
          <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            {t('reflect.question')}
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t('reflect.hintBefore')}{' '}
            <span className="font-mono text-slate-700 dark:text-slate-300">
              {WEEKLY_REFLECTION_TAG}
            </span>
            .
          </p>
        </div>

        <button
          type="button"
          onClick={handleDismiss}
          aria-label={t('reflect.dismissAria')}
          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3">
        <textarea
          rows={2}
          maxLength={FIELD_LIMITS.JOURNAL_NOTE_MAX}
          value={learningText}
          onChange={(e) => setLearningText(e.target.value)}
          placeholder={t('reflect.placeholder')}
          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600"
        />

        {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-500 dark:text-slate-400">{t('reflect.energyLabel')}</span>
            <div className="flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
              {(['low', 'balanced', 'high'] as EnergyLevel[]).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  onClick={() => setEnergyLevel(lvl)}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                    energyLevel === lvl
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  {t(`energy.${lvl}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleDismiss}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
            >
              {t('reflect.laterBtn')}
            </button>
            <button
              type="submit"
              disabled={saving || !learningText.trim()}
              className="px-4 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              {saving ? t('target.savingBtn') : t('reflect.saveBtn')}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
