import { useState } from 'react';
import { Bell, CalendarClock, Clock, Play, X } from 'lucide-react';
import type { DailyTask } from '../types';
import { formatTime12h, getTaskScheduledTime } from '../utils/alarmUtils';
import { formatDayShort, formatMinutes } from '../utils/dateUtils';
import { useI18n } from '../i18n';

export interface NotificationActionRequest {
  action: string;
  taskId: string;
  notificationId?: string;
}

interface NotificationActionModalProps {
  actionRequest: NotificationActionRequest | null;
  task: DailyTask | undefined;
  onStartTask: (task: DailyTask, notificationId?: string) => Promise<void>;
  onSnooze10m: (task: DailyTask, notificationId?: string) => Promise<void>;
  onOpenReschedule: (task: DailyTask, notificationId?: string) => void;
  onClose: () => void;
}

export function NotificationActionModal({
  actionRequest,
  task,
  onStartTask,
  onSnooze10m,
  onOpenReschedule,
  onClose,
}: NotificationActionModalProps) {
  const { t } = useI18n();
  const [busyAction, setBusyAction] = useState<'start' | 'snooze' | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!actionRequest) return null;

  const handleStart = async () => {
    if (!task) return;
    setBusyAction('start');
    setError(null);
    try {
      await onStartTask(task, actionRequest.notificationId);
      setFeedback(t('notifModal.feedbackStarted'));
      window.setTimeout(onClose, 500);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('notifModal.errStart'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSnooze = async () => {
    if (!task) return;
    setBusyAction('snooze');
    setError(null);
    try {
      await onSnooze10m(task, actionRequest.notificationId);
      setFeedback(t('notifModal.feedbackSnoozed'));
      window.setTimeout(onClose, 600);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('notifModal.errSnooze'));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="notification-action-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-medium text-blue-600 dark:text-blue-400">
            <Bell className="w-4 h-4 shrink-0" />
            <span>{t('notifModal.badge')}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('notifModal.closeAria')}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {!task ? (
            <div className="space-y-3">
              <h2
                id="notification-action-title"
                className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
              >
                {t('notifModal.notFoundTitle')}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('notifModal.notFoundBody')}
              </p>
              <button
                type="button"
                onClick={onClose}
                className="w-full py-2.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white cursor-pointer"
              >
                {t('app.dismiss')}
              </button>
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <h2
                  id="notification-action-title"
                  className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
                >
                  {task.title}
                </h2>
                <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {formatDayShort(task.dayDate).label} ·{' '}
                  {formatTime12h(getTaskScheduledTime(task))} ·{' '}
                  {formatMinutes(task.estimatedMinutes)}
                </p>
                {task.aiRationale && (
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    {task.aiRationale}
                  </p>
                )}
              </div>

              {feedback && (
                <p className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 rounded-lg px-3 py-2">
                  {feedback}
                </p>
              )}

              {error && (
                <p className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-lg px-3 py-2">
                  {error}
                </p>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={busyAction !== null || task.isDone}
                  onClick={() => void handleStart()}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{busyAction === 'start' ? t('notifModal.startingBtn') : t('notifModal.startTaskBtn')}</span>
                </button>

                <button
                  type="button"
                  disabled={busyAction !== null || task.isDone}
                  onClick={() => void handleSnooze()}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>{busyAction === 'snooze' ? t('notifModal.snoozingBtn') : t('notifModal.snooze10mBtn')}</span>
                </button>

                <button
                  type="button"
                  disabled={busyAction !== null || task.isDone}
                  onClick={() => onOpenReschedule(task, actionRequest.notificationId)}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <CalendarClock className="w-3.5 h-3.5" />
                  <span>{t('notifModal.rescheduleBtn')}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
