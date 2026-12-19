import { BookOpen, Calendar, Coffee, History, Moon, Sun } from 'lucide-react';
import type { ReactNode } from 'react';
import { type TranslationKey, useI18n } from '../i18n';
import type { DayEntry, DayEntryKind, DayTimelineData } from '../utils/dayTimeline';
import { formatClockRange, formatDurationCompact } from '../utils/distributionViewHelpers';

/** A gap shorter than this is a break between two things, not time for something else. */
const SHORT_BREAK_MINUTES = 15;

const ICONS: Record<Exclude<DayEntryKind, 'work'>, typeof Moon> = {
  sleep: Moon,
  wind_down: Moon,
  wake_prep: Sun,
  class: BookOpen,
  calendar: Calendar,
  free: Coffee,
  passed: History,
};

type Translate = ReturnType<typeof useI18n>['t'];

/** What an entry is, in the words of the user. */
export function describeDayEntry(entry: DayEntry, t: Translate): string {
  const isShort = entry.endMin - entry.startMin < SHORT_BREAK_MINUTES;
  const names: Partial<Record<DayEntryKind, TranslationKey>> = {
    sleep: entry.isAssumed ? 'day.sleepAssumed' : 'day.sleep',
    wind_down: 'day.windDown',
    wake_prep: 'day.wakePrep',
    free: isShort ? 'day.break' : 'day.free',
    passed: isShort ? 'day.break' : 'day.passed',
  };
  const name = names[entry.kind];
  if (name) return t(name);
  const title = entry.title ?? '';
  if (entry.kind === 'class') return t('day.class', { title });
  if (entry.kind === 'calendar') return t('day.calendar', { title });
  return title;
}

interface DayTotalsProps {
  minutes: DayTimelineData['minutes'];
  /** Without the work, where that is shown next to it. */
  isWithoutWork?: boolean;
  className?: string;
}

/** Where the 24 hours of a day go. */
export function DayTotals({
  minutes,
  isWithoutWork,
  className = 'text-xs text-slate-600 dark:text-slate-300',
}: DayTotalsProps) {
  const { language, t } = useI18n();
  const length = (value: number) => formatDurationCompact(value, language);
  return (
    <p className={`${className} tabular-nums leading-relaxed`}>
      {t(isWithoutWork ? 'day.totalsRest' : 'day.totals', {
        sleep: length(minutes.sleep),
        class: length(minutes.class),
        work: length(minutes.work),
        free: length(minutes.free),
      })}
      {minutes.calendar > 0 && t('day.totalsCalendar', { calendar: length(minutes.calendar) })}
      {minutes.passed > 0 && t('day.totalsPassed', { passed: length(minutes.passed) })}
    </p>
  );
}

interface DayWorkRowProps {
  startTime: string;
  endTime: string;
  title: string;
  minutes: number;
  icon: typeof Moon;
  note?: ReactNode;
  isDone?: boolean;
}

/** A piece of work on the list of a day, in one line. It may stand inside a button. */
export function DayWorkRow({ startTime, endTime, title, minutes, icon: Icon, note, isDone }: DayWorkRowProps) {
  const { language } = useI18n();
  return (
    <span className="w-full px-4 py-2.5 flex items-start justify-between gap-3 text-left text-xs">
      <span className="flex items-start gap-2.5 min-w-0">
        <Icon className="w-3.5 h-3.5 mt-0.5 text-slate-400 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex flex-col sm:flex-row sm:flex-wrap sm:items-baseline gap-x-2.5 gap-y-0.5">
          <span className="font-mono font-semibold tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-200">
            {formatClockRange(startTime, endTime, language)}
          </span>
          <span
            className={`text-sm font-medium ${
              isDone ? 'line-through text-slate-500 dark:text-slate-400' : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            {title}
          </span>
          {note && <span className="text-slate-500 dark:text-slate-400">{note}</span>}
        </span>
      </span>
      <span className="font-mono tabular-nums shrink-0 text-slate-700 dark:text-slate-200">
        {formatDurationCompact(minutes, language)}
      </span>
    </span>
  );
}

interface DayTimelineProps<W> {
  timeline: DayTimelineData<W>;
  renderWork: (entry: DayEntry<W> & { work: W }) => ReactNode;
  /** Minutes since midnight, when the day is today: marks what is going on. */
  nowMin?: number;
}

/** A whole day from midnight to midnight: sleep, classes, calendar, work and free time. */
export function DayTimeline<W>({ timeline, renderWork, nowMin }: DayTimelineProps<W>) {
  const { language, t } = useI18n();
  return (
    <ol className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
      {timeline.entries.map((entry) => {
        const isNow = nowMin !== undefined && entry.startMin <= nowMin && nowMin < entry.endMin;
        const mark = isNow ? 'border-l-2 border-l-blue-600 dark:border-l-blue-400' : '';
        if (entry.kind === 'work') {
          return (
            <li key={entry.key} aria-current={isNow ? 'time' : undefined} className={`bg-white dark:bg-slate-900 ${mark}`}>
              {entry.work !== undefined && renderWork({ ...entry, work: entry.work })}
            </li>
          );
        }
        const Icon = ICONS[entry.kind];
        const isFree = entry.kind === 'free' || entry.kind === 'passed';
        return (
          <li
            key={entry.key}
            aria-current={isNow ? 'time' : undefined}
            className={`px-4 py-2 flex items-start justify-between gap-3 text-xs ${mark} ${
              isFree
                ? 'bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400'
                : 'bg-slate-50 dark:bg-slate-950/60 text-slate-700 dark:text-slate-300'
            }`}
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <Icon className="w-3.5 h-3.5 mt-0.5 text-slate-400 shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex flex-col sm:flex-row sm:flex-wrap sm:items-baseline gap-x-2.5 gap-y-0.5">
                <span className="font-mono tabular-nums whitespace-nowrap">
                  {formatClockRange(entry.startTime, entry.endTime, language)}
                </span>
                <span className={isFree ? '' : 'font-medium'}>{describeDayEntry(entry, t)}</span>
                {entry.classTime && (
                  <span className="text-slate-500 dark:text-slate-400">
                    {t('day.classTime', {
                      range: formatClockRange(entry.classTime.startTime, entry.classTime.endTime, language),
                    })}
                  </span>
                )}
              </div>
            </div>
            <span className="font-mono tabular-nums shrink-0">
              {formatDurationCompact(entry.endMin - entry.startMin, language)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
