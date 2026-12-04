import React, { useState } from 'react';
import {
  AlarmClock,
  CheckCircle2,
  ExternalLink,
  MapPin,
  Navigation,
  Play,
  X,
} from 'lucide-react';
import type { GroupedPlaceAlarmTrigger, PlaceAlarm } from '../../shared/placeAlarm';
import type { DailyTask, TargetPriority } from '../types';
import { useI18n } from '../i18n';

interface PlaceAlarmTriggerModalProps {
  trigger: GroupedPlaceAlarmTrigger | null;
  tasks: DailyTask[];
  onStartTask: (task: DailyTask, alarm: PlaceAlarm) => Promise<void>;
  onCompleteTask: (task: DailyTask, alarm: PlaceAlarm) => Promise<void>;
  onSnoozeAlarm: (alarmId: string, minutes: number) => Promise<void>;
  onOpenTask: (task: DailyTask) => void;
  onDismiss: () => void;
}

const PRIORITY_TONES: Record<string, string> = {
  critical: 'bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-800',
  high: 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800',
  medium: 'bg-indigo-100 text-indigo-800 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-200 dark:border-indigo-800',
  low: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
};

export function PlaceAlarmTriggerModal({
  trigger,
  tasks,
  onStartTask,
  onCompleteTask,
  onSnoozeAlarm,
  onOpenTask,
  onDismiss,
}: PlaceAlarmTriggerModalProps) {
  const { language, t } = useI18n();
  const [confirmCompleteAlarmId, setConfirmCompleteAlarmId] = useState<string | null>(null);
  const [busyAlarmId, setBusyAlarmId] = useState<string | null>(null);
  const [statusFeedback, setStatusFeedback] = useState<string | null>(null);

  if (!trigger) return null;

  const isEntry = trigger.transition === 'ENTER';

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-sm flex items-end sm:items-center justify-center p-3 sm:p-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl w-full max-w-xl max-h-[88vh] flex flex-col">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-indigo-50/70 dark:bg-indigo-950/30 rounded-t-xl">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-lg bg-indigo-600 text-white flex items-center justify-center shrink-0">
              {isEntry ? <MapPin className="w-5 h-5" /> : <Navigation className="w-5 h-5" />}
            </div>
            <div>
              <div className="text-[11px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                {isEntry ? t('placeTrigger.enteredZone') : t('placeTrigger.exitedZone')}
              </div>
              <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {trigger.locationName}
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                {trigger.items.length === 1
                  ? t('placeTrigger.oneTriggered')
                  : t('placeTrigger.manyTriggered', { count: trigger.items.length })}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onDismiss}
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800"
            aria-label={t('placeTrigger.dismissAria')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="overflow-y-auto px-5 py-4 space-y-3">
          {statusFeedback && (
            <div className="rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-xs font-medium text-emerald-800 dark:text-emerald-200">
              {statusFeedback}
            </div>
          )}

          {trigger.items.map((item) => {
            const liveTask = item.alarm.linkedTaskId
              ? tasks.find((t) => t.id === item.alarm.linkedTaskId)
              : undefined;
            const isBusy = busyAlarmId === item.alarm.id;
            const confirmingComplete = confirmCompleteAlarmId === item.alarm.id;
            const priority = liveTask?.priority || item.priority;

            return (
              <div
                key={item.alarm.id}
                className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3.5 space-y-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                        {liveTask?.title || item.displayTitle}
                      </span>
                      {priority && (
                        <span
                          className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold uppercase ${
                            PRIORITY_TONES[priority] || PRIORITY_TONES.medium
                          }`}
                        >
                          {(['critical', 'high', 'medium', 'low'] as const).includes(priority as TargetPriority)
                            ? t(`priority.${priority as TargetPriority}`)
                            : priority}
                        </span>
                      )}
                    </div>
                    {(item.displayDescription || liveTask?.description) && (
                      <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
                        {item.displayDescription || liveTask?.description}
                      </p>
                    )}
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                      {t('placeTrigger.distanceStats', { dist: item.distanceMeters, acc: item.accuracyMeters })}
                      {item.shouldDisableAfterTrigger ? t('placeTrigger.oneTimeAutoPaused') : ''}
                    </div>
                  </div>

                  {liveTask && (
                    <button
                      type="button"
                      onClick={() => {
                        onOpenTask(liveTask);
                        onDismiss();
                      }}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-300 dark:border-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800 shrink-0"
                    >
                      <ExternalLink className="w-3 h-3" />
                      {t('placeTrigger.taskBtn')}
                    </button>
                  )}
                </div>

                {/* Action Row */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {liveTask && !liveTask.isDone && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={async () => {
                        setBusyAlarmId(item.alarm.id);
                        try {
                          await onStartTask(liveTask, item.alarm);
                          setStatusFeedback(t('placeTrigger.startedFeedback', { title: liveTask.title }));
                        } finally {
                          setBusyAlarmId(null);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-60"
                    >
                      <Play className="w-3.5 h-3.5" />
                      {t('notifModal.startTaskBtn')}
                    </button>
                  )}

                  {liveTask && !liveTask.isDone && !confirmingComplete && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmCompleteAlarmId(item.alarm.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 text-emerald-800 dark:text-emerald-200 text-xs font-semibold disabled:opacity-60"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {t('taskModal.markCompleteBtn')}
                    </button>
                  )}

                  {liveTask && confirmingComplete && (
                    <div className="flex items-center gap-1.5 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-1">
                      <span className="text-[11px] font-semibold text-emerald-900 dark:text-emerald-200">
                        {t('placeTrigger.confirmCompletion')}
                      </span>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={async () => {
                          setBusyAlarmId(item.alarm.id);
                          try {
                            await onCompleteTask(liveTask, item.alarm);
                            setConfirmCompleteAlarmId(null);
                            setStatusFeedback(t('placeTrigger.completedFeedback', { title: liveTask.title }));
                          } finally {
                            setBusyAlarmId(null);
                          }
                        }}
                        className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[11px] font-semibold hover:bg-emerald-700"
                      >
                        {t('placeTrigger.yesDoneBtn')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmCompleteAlarmId(null)}
                        className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-[11px] font-semibold"
                      >
                        {t('target.cancelBtn')}
                      </button>
                    </div>
                  )}

                  <div className="flex items-center gap-1 ml-auto">
                    <AlarmClock className="w-3.5 h-3.5 text-slate-400 mr-0.5" />
                    {[10, 30, 60].map((mins) => (
                      <button
                        key={mins}
                        type="button"
                        disabled={isBusy}
                        onClick={async () => {
                          setBusyAlarmId(item.alarm.id);
                          try {
                            await onSnoozeAlarm(item.alarm.id, mins);
                            const dur =
                              mins === 60
                                ? language === 'bn'
                                  ? '১ ঘণ্টা'
                                  : '1 hour'
                                : language === 'bn'
                                ? `${mins} মিনিট`
                                : `${mins} mins`;
                            setStatusFeedback(
                              t('placeTrigger.snoozedFeedback', {
                                title: item.alarm.title,
                                dur,
                              })
                            );
                          } finally {
                            setBusyAlarmId(null);
                          }
                        }}
                        className="px-2 py-1 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-200"
                      >
                        {mins === 60
                          ? language === 'bn'
                            ? '১ ঘ'
                            : '1h'
                          : language === 'bn'
                          ? `${mins} মি`
                          : `${mins}m`}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            {t('placeTrigger.siblingNote')}
          </span>
          <button
            type="button"
            onClick={onDismiss}
            className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            {t('app.dismiss')}
          </button>
        </div>
      </div>
    </div>
  );
}
