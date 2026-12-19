import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Loader2,
  Lock,
  Siren,
  X,
} from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_USER_TIMEZONE,
  getCurrentHHMMInTimeZone,
  isValidDateStr,
  isValidHHMM,
} from '../../shared/classRoutine';
import { addDaysToIsoDate, hhmmToMinutes, minutesToHHMM } from '../../shared/sleepSchedule';
import { useWallClock } from '../hooks/useWallClock';
import { type TranslationKey, useI18n } from '../i18n';
import type { AppliedPlan } from '../hooks/useCalendarFollowsPlan';
import { applyDistribution, previewDistribution } from '../services/distributionApi';
import type {
  DistributionPreviewResponse,
  DistributionPreviewResult,
} from '../services/distributionApiCore';
import { type DailyTask, FIELD_LIMITS } from '../types';
import {
  buildDayTimeline,
  type DayRoutineInputs,
  type PreviewDayWork,
  previewAsDayWork,
} from '../utils/dayTimeline';
import {
  canApplyDistributionJob,
  describePreviewError,
  formatClockRange,
  formatDurationCompact,
  isPlanGone,
} from '../utils/distributionViewHelpers';
import {
  describePlanChanges,
  type EmergencyWork,
  findEmergencyOverlaps,
  findEmergencySlot,
  losesTime,
  type PlanChange,
  type SessionPlace,
  toEmergencyTask,
} from '../utils/emergencyTask';
import { DayTimeline, DayTotals, DayWorkRow, describeDayEntry } from './DayTimeline';

/** The plan is made for seven days from today, so the work has to be on one of them. */
const LAST_DAY_OFFSET = 6;
const QUICK_MINUTES = [30, 60, 90, 120, 180];
const MIN_MINUTES = 5;
const MAX_MINUTES = 720;

const FIELD_CLASS =
  'rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600';
const LABEL_CLASS = 'block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5';
const PRIMARY_BUTTON =
  'min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-slate-900';
const SECONDARY_BUTTON =
  'min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600';

function Choice({ isOn, onClick, children }: { isOn: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={isOn}
      onClick={onClick}
      className={`min-h-[40px] px-3.5 py-1.5 rounded-lg border text-sm cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
        isOn
          ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-800 dark:text-blue-200 font-medium'
          : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
      }`}
    >
      {children}
    </button>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-3 text-xs leading-relaxed text-amber-900 dark:text-amber-200">
      <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-1">{children}</div>
    </div>
  );
}

interface EmergencyFormProps {
  todayDate: string;
  nowMin: number;
  tasks: DailyTask[];
  routine: DayRoutineInputs;
  isSaving: boolean;
  error: string | null;
  onSave: (work: EmergencyWork) => void;
}

/** What has to be done, for how long and when. */
export function EmergencyForm({
  todayDate,
  nowMin,
  tasks,
  routine,
  isSaving,
  error,
  onSave,
}: EmergencyFormProps) {
  const { t, language, formatNumber } = useI18n();
  const [title, setTitle] = useState('');
  const [minutesText, setMinutesText] = useState('60');
  const [day, setDay] = useState<'today' | 'tomorrow' | 'other'>('today');
  const [otherDate, setOtherDate] = useState(() => addDaysToIsoDate(todayDate, 2));
  const [isTimed, setIsTimed] = useState(false);
  const [timeText, setTimeText] = useState(() =>
    minutesToHHMM(Math.min(Math.ceil(nowMin / 15) * 15, 1425))
  );

  const lastDate = addDaysToIsoDate(todayDate, LAST_DAY_OFFSET);
  const dayDate =
    day === 'today' ? todayDate : day === 'tomorrow' ? addDaysToIsoDate(todayDate, 1) : otherDate;
  const minutes = Math.round(Number(minutesText));
  const isComplete =
    minutes >= MIN_MINUTES &&
    minutes <= MAX_MINUTES &&
    isValidDateStr(dayDate) &&
    dayDate >= todayDate &&
    dayDate <= lastDate &&
    (!isTimed || isValidHHMM(timeText));
  const fromMin = dayDate === todayDate ? nowMin : 0;

  const slot = useMemo(
    () =>
      isComplete && !isTimed
        ? findEmergencySlot({ dayDate, routine, tasks, minutes, fromMin })
        : null,
    [isComplete, isTimed, dayDate, routine, tasks, minutes, fromMin]
  );
  const overlaps = useMemo(
    () =>
      isComplete && isTimed
        ? findEmergencyOverlaps({ dayDate, routine, tasks, minutes, startTime: timeText })
        : [],
    [isComplete, isTimed, dayDate, routine, tasks, minutes, timeText]
  );

  const endMin = hhmmToMinutes(timeText) + minutes;
  const problem: TranslationKey | null =
    !isComplete || !isTimed
      ? null
      : endMin > 1440
      ? 'emergency.pastMidnight'
      : endMin <= fromMin
      ? 'emergency.timeOver'
      : null;
  const startTime = isTimed ? (isComplete && !problem ? timeText : null) : slot?.startTime ?? null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !startTime || isSaving) return;
    onSave({ title: title.trim(), dayDate, startTime, minutes });
  };

  const rangeFrom = (start: string) =>
    formatClockRange(start, minutesToHHMM(hhmmToMinutes(start) + minutes), language);

  return (
    <form onSubmit={handleSubmit} className="flex flex-col min-h-0">
      <div className="p-5 space-y-5 overflow-y-auto">
        <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-300">{t('emergency.intro')}</p>

        <label className="block">
          <span className={LABEL_CLASS}>{t('emergency.whatLabel')}</span>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={FIELD_LIMITS.TASK_TITLE_MAX}
            placeholder={t('emergency.whatPlaceholder')}
            required
            autoFocus
            className={`${FIELD_CLASS} w-full`}
          />
        </label>

        <fieldset>
          <legend className={LABEL_CLASS}>{t('emergency.minutesLabel')}</legend>
          <div className="flex flex-wrap items-center gap-2">
            {QUICK_MINUTES.map((value) => (
              <Choice key={value} isOn={minutes === value} onClick={() => setMinutesText(String(value))}>
                {formatNumber(value)}
              </Choice>
            ))}
            <input
              type="number"
              inputMode="numeric"
              min={MIN_MINUTES}
              max={MAX_MINUTES}
              value={minutesText}
              onChange={(e) => setMinutesText(e.target.value)}
              required
              aria-label={t('emergency.minutesLabel')}
              className={`${FIELD_CLASS} w-24 tabular-nums invalid:border-red-500`}
            />
          </div>
        </fieldset>

        <fieldset>
          <legend className={LABEL_CLASS}>{t('emergency.dayLabel')}</legend>
          <div className="flex flex-wrap items-center gap-2">
            <Choice isOn={day === 'today'} onClick={() => setDay('today')}>
              {t('emergency.today')}
            </Choice>
            <Choice isOn={day === 'tomorrow'} onClick={() => setDay('tomorrow')}>
              {t('emergency.tomorrow')}
            </Choice>
            <Choice isOn={day === 'other'} onClick={() => setDay('other')}>
              {t('emergency.otherDay')}
            </Choice>
            {day === 'other' && (
              <input
                type="date"
                value={otherDate}
                min={todayDate}
                max={lastDate}
                onChange={(e) => setOtherDate(e.target.value)}
                required
                aria-label={t('emergency.dayLabel')}
                className={`${FIELD_CLASS} tabular-nums invalid:border-red-500`}
              />
            )}
          </div>
        </fieldset>

        <fieldset>
          <legend className={LABEL_CLASS}>{t('emergency.whenLabel')}</legend>
          <div className="flex flex-wrap items-center gap-2">
            <Choice isOn={!isTimed} onClick={() => setIsTimed(false)}>
              {t('emergency.asap')}
            </Choice>
            <Choice isOn={isTimed} onClick={() => setIsTimed(true)}>
              {t('emergency.setTime')}
            </Choice>
            {isTimed && (
              <input
                type="time"
                value={timeText}
                onChange={(e) => setTimeText(e.target.value)}
                required
                aria-label={t('emergency.startLabel')}
                className={`${FIELD_CLASS} tabular-nums`}
              />
            )}
          </div>

        </fieldset>

        {error && (
          <p role="alert" className="text-sm text-red-700 dark:text-red-300">
            {error}
          </p>
        )}
      </div>

      <div className="px-5 py-4 space-y-3 border-t border-slate-200 dark:border-slate-800">
        <div className="space-y-2" aria-live="polite">
          {startTime && (
            <p className="text-sm text-slate-700 dark:text-slate-200">
              {t('emergency.goesAt', { range: rangeFrom(startTime) })}
            </p>
          )}
          {slot && !slot.startTime && (
            <Notice>
              <p>
                {t('emergency.noSlot', {
                  needed: formatDurationCompact(minutes, language),
                  longest: formatDurationCompact(slot.longestFreeMinutes, language),
                })}
              </p>
            </Notice>
          )}
          {problem && (
            <Notice>
              <p>{t(problem)}</p>
            </Notice>
          )}
          {startTime && overlaps.length > 0 && (
            <Notice>
              <p className="font-medium">{t('emergency.overlapTitle')}</p>
              <ul className="space-y-0.5">
                {overlaps.map((entry) => (
                  <li key={entry.key}>
                    {describeDayEntry(entry, t)}{' '}
                    <span className="tabular-nums whitespace-nowrap">
                      ({formatClockRange(entry.startTime, entry.endTime, language)})
                    </span>
                  </li>
                ))}
              </ul>
              <p>{t('emergency.overlapHint')}</p>
            </Notice>
          )}
        </div>
        <button type="submit" disabled={isSaving || !title.trim() || !startTime} className={`${PRIMARY_BUTTON} w-full`}>
          {isSaving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
          <span>{t(isSaving ? 'emergency.saving' : 'emergency.submit')}</span>
        </button>
      </div>
    </form>
  );
}

interface EmergencyReviewProps {
  work: EmergencyWork;
  changes: ReturnType<typeof describePlanChanges>;
  result: DistributionPreviewResult;
  /** The saved tasks, without the emergency work. */
  otherTasks: DailyTask[];
  routine: DayRoutineInputs;
  nowMin?: number;
  onGoToSleep?: () => void;
  onGoToClasses?: () => void;
}

/** What the new plan changes, and the whole day as it will be. */
export function EmergencyReview({
  work,
  changes: { onDay, otherDays },
  result,
  otherTasks,
  routine,
  nowMin,
  onGoToSleep,
  onGoToClasses,
}: EmergencyReviewProps) {
  const { t, language, formatDate, formatNumber } = useI18n();
  const { dayDate } = work;
  const timeline = useMemo(
    () =>
      buildDayTimeline<PreviewDayWork | 'emergency'>({
        dayDate,
        routine,
        work: [
          { title: work.title, startTime: work.startTime, minutes: work.minutes, item: 'emergency' },
          ...previewAsDayWork({ dayDate, result, tasks: otherTasks }),
        ],
        passedMin: nowMin,
      }),
    [dayDate, routine, work, result, otherTasks, nowMin]
  );

  const describePlace = (place: SessionPlace, isDated: boolean) => {
    const end = minutesToHHMM(hhmmToMinutes(place.startTime) + place.minutes);
    const range = formatClockRange(place.startTime, end, language);
    return isDated
      ? `${formatDate(place.dayDate, { weekday: 'short', day: 'numeric', month: 'short' })}, ${range}`
      : range;
  };
  const renderChange = ({ key, title, kind, before, after }: PlanChange) => {
    const isDated = [before, ...after].some((place) => place && place.dayDate !== dayDate);
    const note: TranslationKey | null =
      kind === 'no_room'
        ? before
          ? 'emergency.changeNoRoom'
          : 'emergency.changeNoRoomNew'
        : kind === 'merged'
        ? 'emergency.changeMerged'
        : kind === 'new'
        ? 'emergency.changeNew'
        : null;
    return (
      <li key={key} className="px-4 py-2.5 space-y-0.5 text-xs">
        <p className="text-sm font-medium text-slate-900 dark:text-slate-100">{title}</p>
        <p className="flex flex-wrap items-center gap-x-1.5 tabular-nums text-slate-700 dark:text-slate-200">
          {before && (
            <span className={after.length > 0 ? 'line-through text-slate-500 dark:text-slate-400' : ''}>
              {describePlace(before, isDated)}
            </span>
          )}
          {before && after.length > 0 && <ArrowRight className="w-3 h-3 text-slate-400" aria-hidden="true" />}
          {after.length > 0 && (
            <span className="font-medium">{after.map((place) => describePlace(place, isDated)).join(' + ')}</span>
          )}
        </p>
        {note && <p className="text-slate-600 dark:text-slate-300">{t(note)}</p>}
      </li>
    );
  };
  const listClass =
    'divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg';

  return (
    <div className="space-y-5">
      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{t('emergency.changesTitle')}</h3>
        {onDay.length > 0 ? (
          <ul className={listClass}>{onDay.map(renderChange)}</ul>
        ) : (
          <p className="text-sm text-slate-600 dark:text-slate-300">{t('emergency.nothingOnDay')}</p>
        )}
        {otherDays.length > 0 && (
          <details className="text-sm text-slate-700 dark:text-slate-200">
            <summary className="py-2 cursor-pointer">
              {t('emergency.otherDays', { count: formatNumber(otherDays.length) })}
            </summary>
            <ul className={listClass}>{otherDays.map(renderChange)}</ul>
          </details>
        )}
        {onDay.some(losesTime) && (
          <Notice>
            <p>{t('emergency.moreTimeHint')}</p>
            <p className="flex flex-wrap gap-x-4 gap-y-1">
              {onGoToSleep && (
                <button type="button" onClick={onGoToSleep} className="py-1 font-medium underline cursor-pointer">
                  {t('nav.sleep.label')}
                </button>
              )}
              {onGoToClasses && (
                <button type="button" onClick={onGoToClasses} className="py-1 font-medium underline cursor-pointer">
                  {t('nav.classes.label')}
                </button>
              )}
            </p>
          </Notice>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
          {t('emergency.newDayTitle', {
            date: formatDate(dayDate, { weekday: 'long', day: 'numeric', month: 'long' }),
          })}
        </h3>
        <DayTotals minutes={timeline.minutes} />
        <DayTimeline
          timeline={timeline}
          nowMin={nowMin}
          renderWork={({ startTime, endTime, title, work: item }) => {
            const row = { startTime, endTime, title: title ?? '' };
            if (item === 'emergency') {
              return <DayWorkRow {...row} minutes={work.minutes} icon={Siren} note={t('emergency.button')} />;
            }
            if (item.session) {
              const { estimatedMinutes, shortenedFromMinutes } = item.session;
              return (
                <DayWorkRow
                  {...row}
                  minutes={estimatedMinutes}
                  icon={Clock}
                  note={
                    shortenedFromMinutes
                      ? t('day.shortened', {
                          from: formatDurationCompact(shortenedFromMinutes, language),
                          to: formatDurationCompact(estimatedMinutes, language),
                        })
                      : undefined
                  }
                />
              );
            }
            return (
              <DayWorkRow
                {...row}
                minutes={item.kept.estimatedMinutes}
                icon={item.kept.isDone ? CheckCircle2 : Lock}
                isDone={item.kept.isDone}
              />
            );
          }}
        />
      </section>
    </div>
  );
}

type Stage =
  | { name: 'form' }
  | { name: 'planning' }
  | { name: 'review'; preview: DistributionPreviewResponse; isRemade: boolean }
  | { name: 'applying' }
  /** The emergency work is saved, but the rest of the day could not be arranged. */
  | { name: 'failed'; reason: string }
  | { name: 'done' };

interface EmergencyTaskModalProps {
  todayDate: string;
  timeZone?: string;
  tasks: DailyTask[];
  routine: DayRoutineInputs;
  onCreateTask: (task: ReturnType<typeof toEmergencyTask>) => Promise<string | null>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onPlanApplied: (plan: AppliedPlan) => void;
  onGoToSleep: () => void;
  onGoToClasses: () => void;
  onClose: () => void;
}

/** Puts sudden work into the day: save it, see what has to move, then use that plan or not. */
export function EmergencyTaskModal({
  todayDate,
  timeZone = DEFAULT_USER_TIMEZONE,
  tasks,
  routine,
  onCreateTask,
  onDeleteTask,
  onPlanApplied,
  onGoToSleep,
  onGoToClasses,
  onClose,
}: EmergencyTaskModalProps) {
  const { t, language, formatDate } = useI18n();
  const now = useWallClock(15000);
  const nowMin = hhmmToMinutes(getCurrentHHMMInTimeZone(timeZone, now));
  const [stage, setStage] = useState<Stage>({ name: 'form' });
  const [saved, setSaved] = useState<{ taskId: string; work: EmergencyWork } | null>(null);
  const [isWriting, setIsWriting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isClosed = useRef(false);
  useEffect(() => {
    isClosed.current = false;
    return () => {
      isClosed.current = true;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const planAround = async (isRemade = false) => {
    setError(null);
    setStage({ name: 'planning' });
    try {
      const preview = await previewDistribution({
        horizon: 'week',
        mode: 'plan',
        distributionMode: 'manual',
        todayDate,
        monthKey: todayDate.slice(0, 7),
        timeZone,
        loadFromFirestore: true,
        includeBacklog: false,
        unlimitedHorizon: false,
        forceRefresh: true,
      });
      setStage({ name: 'review', preview, isRemade });
    } catch (err) {
      setStage({ name: 'failed', reason: describePreviewError(err, t) });
    }
  };

  const save = async (work: EmergencyWork) => {
    if (!navigator.onLine) {
      setError(t('emergency.offline'));
      return;
    }
    setIsWriting(true);
    setError(null);
    let taskId: string | null = null;
    try {
      taskId = await onCreateTask(toEmergencyTask(work));
    } catch {
      // Told below, together with a save that returned nothing.
    }
    setIsWriting(false);
    if (!taskId) {
      setError(t('emergency.saveFailed'));
      return;
    }
    setSaved({ taskId, work });
    if (!isClosed.current) await planAround();
  };

  const applyPlan = async (preview: DistributionPreviewResponse, work: EmergencyWork) => {
    setError(null);
    setStage({ name: 'applying' });
    try {
      const applied = await applyDistribution({
        jobId: preview.jobId,
        revisionId: preview.revisionId,
        triggerReason: `Emergency work: ${work.title}`.slice(0, 240),
        rollbackOnFailure: true,
      });
      setStage({ name: 'done' });
      onPlanApplied({
        createdTaskIds: applied.createdTaskIds,
        replacedTaskIds: preview.result.replacedTaskIds,
      });
    } catch (err) {
      if (isPlanGone(err)) {
        await planAround(true);
        return;
      }
      setStage({ name: 'failed', reason: describePreviewError(err, t) });
    }
  };

  const takeOut = async (taskId: string) => {
    setIsWriting(true);
    setError(null);
    try {
      await onDeleteTask(taskId);
      onClose();
    } catch {
      setError(t('emergency.removeFailed'));
      setIsWriting(false);
    }
  };

  const eligibility = stage.name === 'review' ? canApplyDistributionJob(stage.preview.job) : null;
  const otherTasks = useMemo(() => tasks.filter((task) => task.id !== saved?.taskId), [tasks, saved]);
  const changes = useMemo(
    () =>
      stage.name === 'review' && saved
        ? describePlanChanges({
            dayDate: saved.work.dayDate,
            tasks: otherTasks,
            result: stage.preview.result,
          })
        : { onDay: [], otherDays: [] },
    [stage, saved, otherTasks]
  );
  const hasChanges = changes.onDay.length + changes.otherDays.length > 0;
  const canTakeOut = stage.name === 'failed' || stage.name === 'review';

  const wait = (message: TranslationKey) => (
    <p role="status" className="flex items-start gap-2.5 text-sm text-slate-700 dark:text-slate-200">
      <Loader2 className="w-4 h-4 mt-0.5 animate-spin shrink-0" aria-hidden="true" />
      <span>{t(message)}</span>
    </p>
  );
  const goodNews = (message: TranslationKey) => (
    <p role="status" className="flex items-start gap-2.5 text-sm text-slate-700 dark:text-slate-200">
      <CheckCircle2 className="w-4 h-4 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
      <span>{t(message)}</span>
    </p>
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="emergency-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
    >
      <div className="w-full max-w-lg max-h-[90dvh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <h2
            id="emergency-title"
            className="flex items-center gap-2.5 font-display text-base font-semibold text-slate-900 dark:text-slate-100"
          >
            <Siren className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" aria-hidden="true" />
            <span>{t('emergency.title')}</span>
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('app.close')}
            className="min-w-[40px] min-h-[40px] -mr-2 inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {stage.name === 'form' || !saved ? (
          <EmergencyForm
            todayDate={todayDate}
            nowMin={nowMin}
            tasks={tasks}
            routine={routine}
            isSaving={isWriting}
            error={error}
            onSave={(work) => void save(work)}
          />
        ) : (
          <>
            <div className="p-5 space-y-5 overflow-y-auto">
              <p className="text-sm text-slate-900 dark:text-slate-100">
                <span className="font-medium">{saved.work.title}</span>
                <span className="block mt-0.5 text-xs tabular-nums text-slate-600 dark:text-slate-300">
                  {formatDate(saved.work.dayDate, { weekday: 'long', day: 'numeric', month: 'long' })},{' '}
                  {formatClockRange(
                    saved.work.startTime,
                    minutesToHHMM(hhmmToMinutes(saved.work.startTime) + saved.work.minutes),
                    language
                  )}
                </span>
              </p>

              {stage.name === 'planning' && wait('emergency.planning')}
              {stage.name === 'applying' && wait('emergency.applying')}
              {stage.name === 'done' && goodNews('emergency.done')}
              {stage.name === 'failed' && (
                <Notice>
                  <p>{t('emergency.planFailed')}</p>
                  <p>{stage.reason}</p>
                </Notice>
              )}
              {stage.name === 'review' && !hasChanges && goodNews('emergency.nothingElse')}
              {stage.name === 'review' && hasChanges && (
                <>
                  <p className="text-sm text-slate-600 dark:text-slate-300">
                    {t(stage.isRemade ? 'emergency.planRemade' : 'emergency.savedOnly')}
                  </p>
                  {eligibility && !eligibility.allowed && eligibility.reasonKey && (
                    <Notice>
                      <p>{t('emergency.cannotUse')}</p>
                      <p>{t(eligibility.reasonKey)}</p>
                    </Notice>
                  )}
                  <EmergencyReview
                    work={saved.work}
                    changes={changes}
                    result={stage.preview.result}
                    otherTasks={otherTasks}
                    routine={routine}
                    nowMin={saved.work.dayDate === todayDate ? nowMin : undefined}
                    onGoToSleep={onGoToSleep}
                    onGoToClasses={onGoToClasses}
                  />
                </>
              )}
              {error && (
                <p role="alert" className="text-sm text-red-700 dark:text-red-300">
                  {error}
                </p>
              )}
            </div>

            <div className="px-5 py-4 border-t border-slate-200 dark:border-slate-800 grid grid-cols-2 gap-2.5">
              {stage.name === 'review' && hasChanges && (
                <button
                  type="button"
                  disabled={isWriting || !eligibility?.allowed}
                  onClick={() => void applyPlan(stage.preview, saved.work)}
                  className={`${PRIMARY_BUTTON} col-span-2`}
                >
                  {t('emergency.usePlan')}
                </button>
              )}
              {stage.name === 'failed' && (
                <button
                  type="button"
                  disabled={isWriting}
                  onClick={() => void planAround()}
                  className={`${PRIMARY_BUTTON} col-span-2`}
                >
                  {t('app.retry')}
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className={`${SECONDARY_BUTTON} ${canTakeOut ? '' : 'col-span-2'}`}
              >
                {t(
                  stage.name === 'failed' || (stage.name === 'review' && hasChanges)
                    ? 'emergency.keepOnly'
                    : 'app.close'
                )}
              </button>
              {canTakeOut && (
                <button
                  type="button"
                  disabled={isWriting}
                  onClick={() => void takeOut(saved.taskId)}
                  className={SECONDARY_BUTTON}
                >
                  {t('emergency.remove')}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
