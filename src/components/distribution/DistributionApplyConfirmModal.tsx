import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RotateCcw, ShieldCheck, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { DistributionJobSummary } from '../../services/distributionApiCore';
import { CALENDAR_FOLLOW_DAYS } from '../../utils/calendarConflicts';
import {
  canApplyDistributionJob,
  classifyPreviewIssues,
  formatDurationCompact,
  summarizeOverallCapacity,
} from '../../utils/distributionViewHelpers';

export interface DistributionApplyConfirmModalProps {
  isOpen: boolean;
  job: DistributionJobSummary | null;
  submitting: boolean;
  error: string | null;
  rolledBack?: boolean;
  rollingBack?: boolean;
  defaultRollbackOnFailure?: boolean;
  /** Left out for people who do not use Google Calendar. */
  calendarFollow?: { isOn: boolean; onChange: (isOn: boolean) => void };
  onConfirm: (params: {
    revisionTag?: string;
    rollbackOnFailure?: boolean;
  }) => Promise<void> | void;
  onRollbackPartial?: () => Promise<void> | void;
  onClose: () => void;
}

export const DistributionApplyConfirmModal: React.FC<DistributionApplyConfirmModalProps> = ({
  isOpen,
  job,
  submitting,
  error,
  rolledBack = false,
  rollingBack = false,
  defaultRollbackOnFailure = true,
  calendarFollow,
  onConfirm,
  onRollbackPartial,
  onClose,
}) => {
  const { t, language, formatNumber } = useI18n();
  const [revisionTag, setRevisionTag] = useState('');
  const [rollbackOnFailure, setRollbackOnFailure] = useState<boolean>(defaultRollbackOnFailure);

  useEffect(() => {
    if (isOpen) {
      setRevisionTag('');
      setRollbackOnFailure(defaultRollbackOnFailure);
    }
  }, [isOpen, job?.jobId, defaultRollbackOnFailure]);

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting && !rollingBack) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, submitting, rollingBack, onClose]);

  if (!isOpen || !job || !job.result) return null;

  const capacity = summarizeOverallCapacity(job.result);
  const issues = classifyPreviewIssues(job.result);
  const protectedCount =
    capacity.preservedCompletedCount +
    capacity.preservedLockedCount +
    capacity.preservedInProgressCount;
  const applyEligibility = canApplyDistributionJob(job, { isSubmittingApply: submitting });
  const stagedCount =
    job.applyProgress?.stagedTaskCount ?? job.applyProgress?.stagedTaskIds?.length ?? 0;
  const retiredCount = job.applyProgress?.retiredTaskIds?.length ?? 0;
  const hasPartialState =
    job.status === 'apply_failed' &&
    !job.applyProgress?.rolledBack &&
    (stagedCount > 0 || retiredCount > 0);
  const isResumingPartial = job.status === 'apply_failed' && Boolean(job.applyProgress?.recoverable);
  const busy = submitting || rollingBack;

  const sessionUnit = t(
    capacity.scheduledSessionsCount === 1 ? 'dist.sessionSingular' : 'dist.sessionPlural'
  );
  const pendingUnit = t(
    issues.pendingItems.length === 1 ? 'dist.itemSingular' : 'dist.itemPlural'
  );
  const incompleteUnit = t(
    issues.incompleteItems.length === 1 ? 'dist.itemSingular' : 'dist.itemPlural'
  );

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dist-apply-confirm-title"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <ShieldCheck className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" aria-hidden="true" />
            <h2
              id="dist-apply-confirm-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate"
            >
              {t('dist.modalTitle')}
            </h2>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label={t('dist.modalCloseAria')}
            className="min-w-[40px] min-h-[40px] -mr-2 inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-sm">
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            {t(job.distributionMode === 'ai' ? 'dist.modalIntroAi' : 'dist.modalIntroManual', {
              sessions: formatNumber(capacity.scheduledSessionsCount),
              unit: sessionUnit,
              duration: formatDurationCompact(capacity.assignedWorkloadMinutes, language),
            })}
          </p>

          <dl className="grid grid-cols-2 gap-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 text-xs">
            <div>
              <dt className="text-slate-500 dark:text-slate-400">{t('dist.modalNewSessions')}</dt>
              <dd className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                {formatNumber(capacity.scheduledSessionsCount)}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500 dark:text-slate-400">{t('dist.modalReplacedPending')}</dt>
              <dd className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                {formatNumber(capacity.replacedTaskCount)}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500 dark:text-slate-400">{t('dist.modalProtectedPreserved')}</dt>
              <dd className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                {formatNumber(protectedCount)}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500 dark:text-slate-400">{t('dist.modalHorizonDays')}</dt>
              <dd className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                {t('dist.modalHorizonValue', { days: formatNumber(capacity.effectiveHorizonDays) })}
              </dd>
            </div>
          </dl>

          {(issues.pendingItems.length > 0 || issues.incompleteItems.length > 0) && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/80 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-0.5">
                <p className="font-medium">
                  {issues.pendingItems.length > 0
                    ? t('dist.modalPendingNotice', {
                        count: formatNumber(issues.pendingItems.length),
                        unit: pendingUnit,
                      })
                    : t('dist.modalIncompleteNotice', {
                        count: formatNumber(issues.incompleteItems.length),
                        unit: incompleteUnit,
                      })}
                </p>
                <p className="text-amber-800/90 dark:text-amber-300/90">
                  {t('dist.modalProtectedNote')}
                </p>
              </div>
            </div>
          )}

          {hasPartialState && (
            <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-950 dark:text-amber-200 space-y-1">
              <p className="font-semibold">
                {t('dist.partialStateLeftNotice', {
                  staged: formatNumber(stagedCount),
                  retired: formatNumber(retiredCount),
                })}
              </p>
              <p>{t('dist.partialChangesRemainNote')}</p>
            </div>
          )}

          <div>
            <label
              htmlFor="dist-revision-tag"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              {t('dist.modalRevisionLabel')}
            </label>
            <input
              id="dist-revision-tag"
              type="text"
              maxLength={80}
              disabled={busy}
              value={revisionTag}
              onChange={(e) => setRevisionTag(e.target.value)}
              placeholder={t('dist.modalRevisionPlaceholder')}
              className="w-full min-h-[40px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <label
            htmlFor="dist-rollback-on-failure"
            className="flex items-start gap-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-3.5 py-2.5 text-xs cursor-pointer"
          >
            <input
              id="dist-rollback-on-failure"
              type="checkbox"
              disabled={busy}
              checked={rollbackOnFailure}
              onChange={(e) => setRollbackOnFailure(e.target.checked)}
              className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
            />
            <span className="space-y-0.5">
              <span className="block font-medium text-slate-800 dark:text-slate-200">
                {t('dist.modalRollbackOnFailureLabel')}
              </span>
              <span className="block text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                {t('dist.modalRollbackOnFailureHint')}
              </span>
            </span>
          </label>

          {calendarFollow && (
            <label
              htmlFor="dist-calendar-follow"
              className="flex items-start gap-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-3.5 py-2.5 text-xs cursor-pointer"
            >
              <input
                id="dist-calendar-follow"
                type="checkbox"
                disabled={busy}
                checked={calendarFollow.isOn}
                onChange={(e) => calendarFollow.onChange(e.target.checked)}
                className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <span className="space-y-0.5">
                <span className="block font-medium text-slate-800 dark:text-slate-200">
                  {t('calFollow.option')}
                </span>
                <span className="block text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  {t('calFollow.optionHint', { days: formatNumber(CALENDAR_FOLLOW_DAYS) })}
                </span>
              </span>
            </label>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300 space-y-1"
            >
              <p>{error}</p>
              {(rolledBack || job.applyProgress?.rolledBack) && (
                <p className="font-medium">{t('dist.autoRolledBackNote')}</p>
              )}
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex flex-wrap items-center justify-end gap-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="min-h-[40px] px-4 py-2 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            {t('dist.cancel')}
          </button>
          {hasPartialState && onRollbackPartial && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onRollbackPartial()}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-medium hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {rollingBack ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  <span>{t('dist.rollingBackPartialBtn')}</span>
                </>
              ) : (
                <>
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{t('dist.rollbackPartialBtn')}</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            disabled={busy || !applyEligibility.allowed}
            onClick={() =>
              void onConfirm({
                revisionTag: revisionTag.trim() || undefined,
                rollbackOnFailure,
              })
            }
            className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {submitting ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                <span>{t('dist.modalApplyingBtn')}</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isResumingPartial ? t('dist.modalResumeBtn') : t('dist.modalConfirmBtn')}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
