import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { ScheduleResetPreview, ScheduleResetResult } from '../types';

interface ScheduleResetModalProps {
  isOpen: boolean;
  onClose: () => void;
  getPreview: () => Promise<ScheduleResetPreview>;
  onConfirmReset: (options: { includeCompletedTasks: boolean }) => Promise<ScheduleResetResult>;
  onResetComplete?: (result: ScheduleResetResult) => void;
  initialPreview?: ScheduleResetPreview | null;
}

export const ScheduleResetModal: React.FC<ScheduleResetModalProps> = ({
  isOpen,
  onClose,
  getPreview,
  onConfirmReset,
  onResetComplete,
  initialPreview = null,
}) => {
  const { t, formatNumber } = useI18n();
  const [preview, setPreview] = useState<ScheduleResetPreview | null>(initialPreview);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [includeCompletedTasks, setIncludeCompletedTasks] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setConfirmed(false);
      setIncludeCompletedTasks(false);
      setError(null);
      return;
    }
    if (initialPreview) {
      setPreview(initialPreview);
      return;
    }
    let cancelled = false;
    setLoadingPreview(true);
    setError(null);
    getPreview()
      .then((res) => {
        if (!cancelled) {
          setPreview(res);
          setLoadingPreview(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : t('app.errorGeneric'));
          setLoadingPreview(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, initialPreview, getPreview, t]);

  if (!isOpen) return null;

  const handleConfirm = async () => {
    if (!confirmed || resetting) return;
    setResetting(true);
    setError(null);
    try {
      const result = await onConfirmReset({ includeCompletedTasks });
      if (onResetComplete) {
        onResetComplete(result);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.errorGeneric'));
    } finally {
      setResetting(false);
    }
  };

  const totalToDelete = preview
    ? preview.pendingScheduledTasksCount +
      preview.backlogTasksCount +
      (includeCompletedTasks ? preview.completedTasksCount : 0) +
      preview.aiPlanLogsCount +
      preview.scheduleRevisionsCount +
      preview.pendingNotificationsCount +
      preview.planningJobsCount
    : 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="schedule-reset-modal-title"
    >
      <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900/60 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
              <RotateCcw className="w-5 h-5" />
            </div>
            <div>
              <h2
                id="schedule-reset-modal-title"
                className="text-lg font-semibold text-slate-900 dark:text-white"
              >
                {t('reset.modalTitle')}
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                {t('reset.modalSubtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={resetting}
            aria-label={t('app.close')}
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto space-y-5">
          {error && (
            <div className="rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 p-3.5 flex items-start gap-2.5 text-sm text-rose-800 dark:text-rose-200">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {loadingPreview && !preview ? (
            <div className="py-10 flex items-center justify-center gap-2.5 text-sm text-slate-500 dark:text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{t('reset.loadingPreview')}</span>
            </div>
          ) : preview ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Will Remove */}
              <div className="rounded-xl border border-rose-200/80 dark:border-rose-900/50 bg-rose-50/40 dark:bg-rose-950/20 p-4 space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-rose-800 dark:text-rose-300">
                  <Trash2 className="w-4 h-4 shrink-0" />
                  <span>{t('reset.willDeleteTitle')}</span>
                </div>
                <ul className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
                  <li className="flex items-center justify-between gap-2">
                    <span>{t('reset.itemPendingTasks')}</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {formatNumber(preview.pendingScheduledTasksCount)}
                    </span>
                  </li>
                  <li className="flex items-center justify-between gap-2">
                    <span>{t('reset.itemBacklogTasks')}</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {formatNumber(preview.backlogTasksCount)}
                    </span>
                  </li>
                  <li className="flex items-center justify-between gap-2">
                    <span>{t('reset.itemAiPlans')}</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {formatNumber(preview.aiPlanLogsCount)}
                    </span>
                  </li>
                  <li className="flex items-center justify-between gap-2">
                    <span>{t('reset.itemRevisions')}</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {formatNumber(preview.scheduleRevisionsCount)}
                    </span>
                  </li>
                  <li className="flex items-center justify-between gap-2">
                    <span>{t('reset.itemNotifications')}</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {formatNumber(preview.pendingNotificationsCount)}
                    </span>
                  </li>
                  <li className="flex items-center justify-between gap-2">
                    <span>{t('reset.itemPlanningJobs')}</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {formatNumber(preview.planningJobsCount)}
                    </span>
                  </li>
                  <li className="flex items-center justify-between gap-2">
                    <span>{t('reset.itemPlaceAlarms')}</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {formatNumber(preview.linkedActiveAlarmsCount)}
                    </span>
                  </li>
                </ul>

                {totalToDelete === 0 && (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 pt-1">
                    {t('reset.nothingToClear')}
                  </p>
                )}
              </div>

              {/* Strictly Preserved */}
              <div className="rounded-xl border border-emerald-200/80 dark:border-emerald-900/50 bg-emerald-50/40 dark:bg-emerald-950/20 p-4 space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-emerald-800 dark:text-emerald-300">
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  <span>{t('reset.willPreserveTitle')}</span>
                </div>
                <ul className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                    <span>
                      {t('reset.preserveTargets', {
                        count: formatNumber(preview.preservedTargetsCount),
                      })}
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                    <span>
                      {t('reset.preserveCategories', {
                        cats: formatNumber(preview.preservedCategoriesCount),
                        subs: formatNumber(preview.preservedSubcategoriesCount),
                      })}
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                    <span>
                      {t('reset.preserveHistory', {
                        logs: formatNumber(preview.preservedExecutionLogsCount),
                        reviews: formatNumber(preview.preservedDailyReviewsCount),
                      })}
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                    <span>
                      {t('reset.preserveJournals', {
                        count: formatNumber(preview.preservedJournalLogsCount),
                      })}
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                    <span>
                      {t('reset.preserveCommitments', {
                        classes: formatNumber(preview.preservedClassRoutinesCount),
                        sleep: formatNumber(preview.preservedSleepSchedulesCount),
                      })}
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                    <span>{t('reset.preserveIntegrations')}</span>
                  </li>
                </ul>
              </div>
            </div>
          ) : null}

          {preview && preview.completedTasksCount > 0 && (
            <label className="flex items-start gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 cursor-pointer">
              <input
                type="checkbox"
                checked={includeCompletedTasks}
                onChange={(e) => setIncludeCompletedTasks(e.target.checked)}
                className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-indigo-600 focus:ring-indigo-500"
              />
              <div className="text-xs">
                <div className="font-medium text-slate-800 dark:text-slate-200">
                  {t('reset.includeCompletedLabel', {
                    count: formatNumber(preview.completedTasksCount),
                  })}
                </div>
                <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                  {t('reset.includeCompletedHint')}
                </div>
              </div>
            </label>
          )}

          <label className="flex items-start gap-3 p-3.5 rounded-xl border border-amber-200 dark:border-amber-900/50 bg-amber-50/50 dark:bg-amber-950/20 cursor-pointer">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              className="mt-0.5 w-4 h-4 rounded border-amber-400 text-rose-600 focus:ring-rose-500"
            />
            <span className="text-xs font-medium text-amber-900 dark:text-amber-200">
              {t('reset.confirmCheck')}
            </span>
          </label>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={resetting}
            className="px-4 py-2 rounded-xl text-sm font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
          >
            {t('reset.cancelBtn')}
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={!confirmed || resetting || loadingPreview}
            className="px-4 py-2 rounded-xl text-sm font-medium text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-2 cursor-pointer"
          >
            {resetting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{t('reset.resettingBtn')}</span>
              </>
            ) : (
              <>
                <RotateCcw className="w-4 h-4" />
                <span>{t('reset.confirmBtn')}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
