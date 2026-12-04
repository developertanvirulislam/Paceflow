import React, { useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { useI18n, type TranslationKey } from '../../i18n';
import type {
  DistributionRevisionDetailResponse,
  DistributionRevisionRecord,
} from '../../services/distributionApiCore';
import { canRollbackRevision } from '../../utils/distributionViewHelpers';

export interface DistributionHistoryPanelProps {
  revisions: DistributionRevisionRecord[];
  loading: boolean;
  error: string | null;
  selectedRevisionDetail: DistributionRevisionDetailResponse | null;
  detailLoading: boolean;
  detailError: string | null;
  rollingBackRevisionId: string | null;
  rollbackError: string | null;
  defaultExpanded?: boolean;
  onExpandChange?: (expanded: boolean) => void;
  onRefresh: () => void;
  onSelectRevision: (revisionId: string) => void;
  onRollbackRevision: (revisionId: string) => Promise<void> | void;
}

function getStatusTranslationKey(rev: DistributionRevisionRecord): {
  key: TranslationKey;
  tone: 'applied' | 'failed' | 'neutral';
} {
  if (rev.status === 'rolled_back' || rev.applyProgress?.rolledBack) {
    return { key: 'dist.historyStatusRolledBack', tone: 'neutral' };
  }
  if (rev.status === 'apply_failed') {
    return { key: 'dist.historyStatusApplyFailed', tone: 'failed' };
  }
  if (rev.approved || rev.status === 'approved') {
    return { key: 'dist.historyStatusApplied', tone: 'applied' };
  }
  return { key: 'dist.historyStatusPreviewOnly', tone: 'neutral' };
}

export const DistributionHistoryPanel: React.FC<DistributionHistoryPanelProps> = ({
  revisions,
  loading,
  error,
  selectedRevisionDetail,
  detailLoading,
  detailError,
  rollingBackRevisionId,
  rollbackError,
  defaultExpanded = false,
  onExpandChange,
  onRefresh,
  onSelectRevision,
  onRollbackRevision,
}) => {
  const { t, formatDate, formatNumber } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmingRollbackId, setConfirmingRollbackId] = useState<string | null>(null);

  const formatTimestamp = (iso?: string): string => {
    if (!iso) return t('dist.historyUnknownTime');
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso;
    return formatDate(iso, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  };

  const toggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    onExpandChange?.(next);
  };

  return (
    <section
      aria-label={t('dist.historyTitle')}
      className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden"
    >
      <div className="px-4 sm:px-5 py-3.5 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          aria-controls="distribution-history-body"
          className="flex items-center gap-2.5 text-left min-h-[40px] flex-1 min-w-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-lg px-1"
        >
          <History className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true" />
          <span className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
            {t('dist.historyTitle')}
          </span>
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
            {revisions.length > 0
              ? t('dist.historyRecordedCount', { count: formatNumber(revisions.length) })
              : t('dist.historyCollapsed')}
          </span>
          {expanded ? (
            <ChevronUp className="w-4 h-4 text-slate-400 ml-auto shrink-0" aria-hidden="true" />
          ) : (
            <ChevronDown className="w-4 h-4 text-slate-400 ml-auto shrink-0" aria-hidden="true" />
          )}
        </button>

        {expanded && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            aria-label={t('dist.historyRefreshAria')}
            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{t('dist.historyRefresh')}</span>
          </button>
        )}
      </div>

      {expanded && (
        <div
          id="distribution-history-body"
          className="border-t border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-4"
        >
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3"
            >
              <span>{error}</span>
              <button
                type="button"
                onClick={onRefresh}
                className="font-semibold underline hover:no-underline cursor-pointer shrink-0"
              >
                {t('dist.historyRetry')}
              </button>
            </div>
          )}

          {rollbackError && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300"
            >
              {rollbackError}
            </div>
          )}

          {loading && revisions.length === 0 ? (
            <div className="space-y-2.5" aria-busy="true">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="h-12 rounded-lg bg-slate-100 dark:bg-slate-800/60 animate-pulse"
                />
              ))}
            </div>
          ) : revisions.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-3">
              {t('dist.historyEmpty')}
            </p>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
              {revisions.map((rev) => {
                const isSelected = selectedId === rev.id;
                const rollbackEligibility = canRollbackRevision(rev);
                const rollbackReasonText = rollbackEligibility.reasonKey
                  ? t(rollbackEligibility.reasonKey)
                  : rollbackEligibility.reason;
                const isRollingBack = rollingBackRevisionId === rev.id;
                const isConfirming = confirmingRollbackId === rev.id;
                const statusInfo = getStatusTranslationKey(rev);
                const detail =
                  isSelected && selectedRevisionDetail?.revision.id === rev.id
                    ? selectedRevisionDetail
                    : null;

                return (
                  <div key={rev.id} className="bg-white dark:bg-slate-900">
                    <div className="px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 hover:bg-slate-50/70 dark:hover:bg-slate-800/30">
                      <button
                        type="button"
                        onClick={() => {
                          const nextId = isSelected ? null : rev.id;
                          setSelectedId(nextId);
                          if (nextId) onSelectRevision(nextId);
                        }}
                        className="text-left flex-1 min-w-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
                      >
                        <p className="text-xs font-medium text-slate-900 dark:text-slate-100 truncate">
                          {rev.revisionTag && rev.revisionTag !== rev.id
                            ? rev.revisionTag
                            : rev.triggerReason || rev.id}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                          <span
                            className={
                              statusInfo.tone === 'applied'
                                ? 'font-medium text-emerald-700 dark:text-emerald-400'
                                : statusInfo.tone === 'failed'
                                ? 'font-medium text-red-700 dark:text-red-400'
                                : 'font-medium text-slate-600 dark:text-slate-300'
                            }
                          >
                            {t(statusInfo.key)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {t(
                              rev.distributionMode === 'ai'
                                ? 'dist.historyModeAi'
                                : 'dist.historyModeManual'
                            )}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {t('dist.historyTasksCount', {
                              count: formatNumber(rev.affectedTaskCount),
                            })}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{formatTimestamp(rev.createdAt)}</span>
                        </div>
                      </button>

                      <div className="flex items-center gap-2 shrink-0">
                        {isConfirming ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={Boolean(rollingBackRevisionId)}
                              onClick={async () => {
                                await onRollbackRevision(rev.id);
                                setConfirmingRollbackId(null);
                              }}
                              className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-medium hover:bg-red-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                            >
                              {isRollingBack ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                  <span>{t('dist.historyRollingBack')}</span>
                                </>
                              ) : (
                                <span>{t('dist.historyConfirmRollback')}</span>
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={isRollingBack}
                              onClick={() => setConfirmingRollbackId(null)}
                              className="min-h-[34px] px-2.5 py-1.5 rounded-lg text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                            >
                              {t('dist.cancel')}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={!rollbackEligibility.allowed || Boolean(rollingBackRevisionId)}
                            title={rollbackReasonText}
                            onClick={() => setConfirmingRollbackId(rev.id)}
                            className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                          >
                            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{t('dist.historyRollback')}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {isSelected && (
                      <div className="px-3.5 pb-3.5 pt-2 border-t border-slate-100 dark:border-slate-800/80 bg-slate-50/70 dark:bg-slate-950/60 text-xs space-y-2">
                        {detailLoading && !detail ? (
                          <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                            <span>{t('dist.historyLoadingDetail')}</span>
                          </div>
                        ) : detailError ? (
                          <p className="text-red-600 dark:text-red-400">{detailError}</p>
                        ) : detail ? (
                          <div className="space-y-2">
                            <p className="text-slate-700 dark:text-slate-200">
                              {detail.revision.summaryNote}
                            </p>
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                              <span>
                                {t('dist.historyRevisionPrefix', { id: detail.revision.id })}
                              </span>
                              {detail.revision.modelId && (
                                <span>
                                  {t('dist.historyModelPrefix', { model: detail.revision.modelId })}
                                </span>
                              )}
                              {detail.job?.applyProgress && (
                                <span>
                                  {t('dist.historyStagedRetired', {
                                    staged: formatNumber(detail.job.applyProgress.stagedTaskCount),
                                    retired: formatNumber(detail.job.applyProgress.retiredTaskIds.length),
                                  })}
                                </span>
                              )}
                            </div>
                            {detail.storageLossDetected && (
                              <p className="text-[11px] text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
                                <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                                <span>{t('dist.historySnapshotsUnavailable')}</span>
                              </p>
                            )}
                          </div>
                        ) : (
                          <p className="text-slate-600 dark:text-slate-300">{rev.summaryNote}</p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
