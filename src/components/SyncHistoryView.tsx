import { useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Filter,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Target,
  CheckSquare,
  XCircle,
} from 'lucide-react';
import {
  NotionSyncEventDisplayStatus,
  NotionSyncHistoryEntityFilter,
  NotionSyncHistoryEventItem,
  NotionSyncHistoryItem,
  NotionSyncHistoryPagination,
  NotionSyncHistoryStatusFilter,
  NotionSyncHistorySummary,
} from '../types';
import { translateKey, useI18n, type I18nContextValue } from '../i18n';

export interface SyncHistoryViewProps {
  connected: boolean;
  events: NotionSyncHistoryEventItem[];
  summary: NotionSyncHistorySummary | null;
  pagination: NotionSyncHistoryPagination | null;
  historyRuns: NotionSyncHistoryItem[];
  loading: boolean;
  error: string | null;
  retryingEventId: string | null;
  globalSyncing: boolean;
  statusFilter: NotionSyncHistoryStatusFilter;
  entityFilter: NotionSyncHistoryEntityFilter;
  pageSize: number;
  onChangeStatusFilter: (status: NotionSyncHistoryStatusFilter) => void;
  onChangeEntityFilter: (entity: NotionSyncHistoryEntityFilter) => void;
  onChangePage: (page: number) => void;
  onChangePageSize: (limit: number) => void;
  onRefresh: () => Promise<void> | void;
  onRetryEvent: (eventId: string) => Promise<void> | void;
}

export function formatLocalSyncTimestamp(iso?: string): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(ms));
}

export function getSyncStatusDisplay(
  status: NotionSyncEventDisplayStatus,
  t: I18nContextValue['t'] = (k) => translateKey('en', k)
): {
  label: string;
  badgeClass: string;
  dotClass: string;
} {
  switch (status) {
    case 'success':
      return {
        label: t('syncHistory.status.success'),
        badgeClass:
          'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300',
        dotClass: 'bg-emerald-500',
      };
    case 'processing':
      return {
        label: t('syncHistory.status.processing'),
        badgeClass:
          'border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300',
        dotClass: 'bg-blue-500',
      };
    case 'retrying':
      return {
        label: t('syncHistory.status.retrying'),
        badgeClass:
          'border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300',
        dotClass: 'bg-amber-500',
      };
    case 'failed':
      return {
        label: t('syncHistory.status.failed'),
        badgeClass:
          'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300',
        dotClass: 'bg-red-500',
      };
    case 'skipped':
      return {
        label: t('syncHistory.status.skipped'),
        badgeClass:
          'border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300',
        dotClass: 'bg-slate-400',
      };
    case 'pending':
    default:
      return {
        label: t('syncHistory.status.pending'),
        badgeClass:
          'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300',
        dotClass: 'bg-slate-400',
      };
  }
}

export function getEntityTypeBadge(
  entityType: NotionSyncHistoryEventItem['entityType'],
  t: I18nContextValue['t'] = (k) => translateKey('en', k)
): {
  label: string;
  className: string;
} {
  if (entityType === 'goal') {
    return {
      label: t('syncHistory.entity.goal'),
      className:
        'border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300',
    };
  }
  if (entityType === 'task') {
    return {
      label: t('syncHistory.entity.task'),
      className:
        'border-indigo-200 dark:border-indigo-900/60 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300',
    };
  }
  return {
    label: t('syncHistory.entity.situationLog'),
    className:
      'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300',
  };
}

export function SyncHistoryView({
  connected,
  events,
  summary,
  pagination,
  historyRuns,
  loading,
  error,
  retryingEventId,
  globalSyncing,
  statusFilter,
  entityFilter,
  pageSize,
  onChangeStatusFilter,
  onChangeEntityFilter,
  onChangePage,
  onChangePageSize,
  onRefresh,
  onRetryEvent,
}: SyncHistoryViewProps) {
  const { t } = useI18n();
  const [showRuns, setShowRuns] = useState(false);

  const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local time';
  const hasActiveFilters = statusFilter !== 'all' || entityFilter !== 'all';

  const currentPage = pagination?.page ?? 1;
  const totalPages = pagination?.totalPages ?? 1;
  const totalItems = pagination?.totalItems ?? events.length;
  const startIndex = totalItems === 0 ? 0 : (currentPage - 1) * (pagination?.limit ?? pageSize) + 1;
  const endIndex = Math.min(totalItems, startIndex + events.length - 1);

  return (
    <section
      aria-label={t('syncHistory.ariaLabel')}
      className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-5"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              {t('syncHistory.title')}
            </h2>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t('syncHistory.subtitlePrefix')}
            <span className="font-mono text-slate-700 dark:text-slate-300">{localTimeZone}</span>
            {t('syncHistory.subtitleSuffix')}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void onRefresh()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50 self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>{loading ? t('syncHistory.refreshing') : t('syncHistory.refreshBtn')}</span>
        </button>
      </div>

      {/* Attempts vs Confirmed Records Summary Strip */}
      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.syncedRecords')}
            </p>
            <p className="text-lg font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
              {summary.confirmedRecordsCount}
            </p>
            <p className="text-[10px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.confirmedInNotion')}
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.confirmedEvents')}
            </p>
            <p className="text-lg font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
              {summary.confirmedSuccessCount}
            </p>
            <p className="text-[10px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.outOfEvents', { count: summary.totalEvents })}
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.syncAttempts')}
            </p>
            <p className="text-lg font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
              {summary.totalAttempts}
            </p>
            <p className="text-[10px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.executionsAndRetries')}
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.pendingActive')}
            </p>
            <p className="text-lg font-mono font-semibold tabular-nums text-blue-600 dark:text-blue-400">
              {summary.pendingCount + summary.processingCount}
            </p>
            <p className="text-[10px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.processingCount', { count: summary.processingCount })}
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.failedRetrying')}
            </p>
            <p
              className={`text-lg font-mono font-semibold tabular-nums ${
                summary.failedCount + summary.retryingCount > 0
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {summary.failedCount + summary.retryingCount}
            </p>
            <p className="text-[10px] text-slate-500 dark:text-slate-400">
              {t('syncHistory.failedRetryingDetail', {
                failed: summary.failedCount,
                retrying: summary.retryingCount,
              })}
            </p>
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 mr-1">
            <Filter className="w-3.5 h-3.5" />
            <span>{t('syncHistory.filters')}</span>
          </span>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
            <span className="sr-only">{t('syncHistory.filterByStatus')}</span>
            <select
              aria-label={t('syncHistory.filterByStatus')}
              value={statusFilter}
              onChange={(e) =>
                onChangeStatusFilter(e.target.value as NotionSyncHistoryStatusFilter)
              }
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">{t('syncHistory.allStatuses')}</option>
              <option value="pending">{t('syncHistory.status.pending')}</option>
              <option value="processing">{t('syncHistory.status.processing')}</option>
              <option value="success">{t('syncHistory.status.success')}</option>
              <option value="retrying">{t('syncHistory.status.retrying')}</option>
              <option value="failed">{t('syncHistory.status.failed')}</option>
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
            <span className="sr-only">{t('syncHistory.filterByEntity')}</span>
            <select
              aria-label={t('syncHistory.filterByEntity')}
              value={entityFilter}
              onChange={(e) =>
                onChangeEntityFilter(e.target.value as NotionSyncHistoryEntityFilter)
              }
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">{t('syncHistory.allEntityTypes')}</option>
              <option value="goal">{t('syncHistory.entity.goal')}</option>
              <option value="task">{t('syncHistory.entity.task')}</option>
              <option value="situationLog">{t('syncHistory.entity.situationLog')}</option>
            </select>
          </label>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => {
                onChangeStatusFilter('all');
                onChangeEntityFilter('all');
              }}
              className="px-2.5 py-1.5 text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
            >
              {t('syncHistory.clearFilters')}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
          <span>{t('syncHistory.show')}</span>
          <select
            aria-label="Events per page"
            value={pageSize}
            onChange={(e) => onChangePageSize(Number(e.target.value))}
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value={10}>10</option>
            <option value={15}>15</option>
            <option value={25}>25</option>
            <option value={50}>50</option>
          </select>
          <span>{t('syncHistory.perPage')}</span>
        </div>
      </div>

      {/* Error State */}
      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 text-xs text-red-700 dark:text-red-300">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-semibold">{t('syncHistory.unableToLoad')}</p>
              <p>{error}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-red-300 dark:border-red-800 bg-white dark:bg-slate-900 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-950 cursor-pointer shrink-0 self-start sm:self-auto"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{t('syncHistory.retryLoad')}</span>
          </button>
        </div>
      )}

      {/* Loading State (Initial) */}
      {loading && events.length === 0 && !error && (
        <div className="space-y-2.5 py-2" aria-busy="true" aria-label="Loading sync events">
          {[1, 2, 3].map((row) => (
            <div
              key={row}
              className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 animate-pulse flex items-center justify-between gap-4"
            >
              <div className="space-y-2 flex-1">
                <div className="h-3.5 w-48 rounded bg-slate-200 dark:bg-slate-800" />
                <div className="h-3 w-32 rounded bg-slate-200 dark:bg-slate-800" />
              </div>
              <div className="h-6 w-20 rounded bg-slate-200 dark:bg-slate-800" />
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {!loading && !error && events.length === 0 && (
        <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-4 py-8 text-center space-y-2">
          <History className="w-6 h-6 text-slate-400 mx-auto" />
          <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
            {hasActiveFilters ? t('syncHistory.noMatch') : t('syncHistory.noneYet')}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            {hasActiveFilters ? t('syncHistory.noMatchHint') : t('syncHistory.noneYetHint')}
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => {
                onChangeStatusFilter('all');
                onChangeEntityFilter('all');
              }}
              className="mt-1 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              {t('syncHistory.clearFilters')}
            </button>
          )}
        </div>
      )}

      {/* Events Table */}
      {events.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                <th className="py-2.5 pr-4 font-medium">{t('syncHistory.colEntity')}</th>
                <th className="py-2.5 pr-4 font-medium">{t('syncHistory.colStatus')}</th>
                <th className="py-2.5 pr-4 font-medium">{t('syncHistory.colAttempts')}</th>
                <th className="py-2.5 pr-4 font-medium">{t('syncHistory.colTimestamp')}</th>
                <th className="py-2.5 font-medium text-right">{t('syncHistory.colAction')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {events.map((evt) => {
                const statusMeta = getSyncStatusDisplay(evt.status, t);
                const entityMeta = getEntityTypeBadge(evt.entityType, t);
                const isEligibleForRetry =
                  evt.status === 'failed' || evt.status === 'retrying';
                const isRetryingThis = retryingEventId === evt.id;

                return (
                  <tr
                    key={evt.id}
                    className="align-top text-slate-700 dark:text-slate-300 hover:bg-slate-50/70 dark:hover:bg-slate-950/50"
                  >
                    {/* Entity Type, Name & PaceFlow ID */}
                    <td className="py-3 pr-4 min-w-[210px]">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium ${entityMeta.className}`}
                          >
                            {evt.entityType === 'goal' && <Target className="w-3 h-3" />}
                            {evt.entityType === 'task' && <CheckSquare className="w-3 h-3" />}
                            {evt.entityType === 'situationLog' && (
                              <BookOpen className="w-3 h-3" />
                            )}
                            <span>{entityMeta.label}</span>
                          </span>
                          {evt.action === 'archive' && (
                            <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                              source_deleted
                            </span>
                          )}
                        </div>
                        <p className="font-medium text-slate-900 dark:text-white break-words">
                          {evt.entityName}
                        </p>
                        <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                          ID: {evt.entityId}
                        </p>
                      </div>
                    </td>

                    {/* Status & Notion Confirmation */}
                    <td className="py-3 pr-4 whitespace-nowrap">
                      <div className="space-y-1">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-medium ${statusMeta.badgeClass}`}
                        >
                          {evt.status === 'processing' ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : evt.status === 'success' ? (
                            <CheckCircle2 className="w-3 h-3" />
                          ) : evt.status === 'failed' ? (
                            <XCircle className="w-3 h-3" />
                          ) : (
                            <span className={`w-1.5 h-1.5 rounded-full ${statusMeta.dotClass}`} />
                          )}
                          <span>{statusMeta.label}</span>
                        </span>

                        {evt.notionConfirmed && evt.notionPageId && (
                          <div className="text-[11px]">
                            {evt.notionUrl ? (
                              <a
                                href={evt.notionUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline"
                              >
                                <span>Notion page</span>
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            ) : (
                              <span className="font-mono text-slate-500 dark:text-slate-400">
                                Page {evt.notionPageId.slice(0, 8)}…
                              </span>
                            )}
                          </div>
                        )}

                        {evt.status === 'skipped' && (
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            Not written to Notion
                          </p>
                        )}
                      </div>
                    </td>

                    {/* Attempts & Error Details */}
                    <td className="py-3 pr-4 min-w-[200px] max-w-sm">
                      <div className="space-y-1">
                        <p className="font-mono text-[11px] text-slate-600 dark:text-slate-300">
                          {evt.attempts} {evt.attempts === 1 ? 'attempt' : 'attempts'} &middot; v
                          {evt.payloadVersion}
                        </p>

                        {evt.errorMessage && (
                          <p
                            className={`rounded-md px-2 py-1 text-[11px] leading-snug break-words border ${
                              evt.status === 'failed'
                                ? 'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300'
                                : 'border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300'
                            }`}
                          >
                            {evt.errorMessage}
                          </p>
                        )}

                        {evt.status === 'retrying' && evt.nextRetryAt && (
                          <p className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300">
                            <Clock className="w-3 h-3 shrink-0" />
                            <span>
                              {t('syncHistory.nextRetryPrefix', {
                                time: formatLocalSyncTimestamp(evt.nextRetryAt),
                              })}
                            </span>
                          </p>
                        )}
                      </div>
                    </td>

                    {/* Local Timezone Timestamp */}
                    <td className="py-3 pr-4 whitespace-nowrap">
                      <div className="space-y-0.5">
                        <p className="font-mono text-[11px] text-slate-800 dark:text-slate-200">
                          {formatLocalSyncTimestamp(evt.timestamp)}
                        </p>
                        <p className="text-[10px] text-slate-500 dark:text-slate-400">
                          {evt.notionConfirmed && evt.syncedAt
                            ? t('syncHistory.confirmedByNotion')
                            : evt.attempts > 0
                            ? t('syncHistory.lastAttempt')
                            : t('syncHistory.queuedInOutbox')}
                        </p>
                      </div>
                    </td>

                    {/* Per-Event Retry Action */}
                    <td className="py-3 text-right whitespace-nowrap">
                      {isEligibleForRetry ? (
                        <button
                          type="button"
                          onClick={() => void onRetryEvent(evt.id)}
                          disabled={
                            !connected ||
                            isRetryingThis ||
                            globalSyncing ||
                            Boolean(retryingEventId)
                          }
                          title={
                            connected
                              ? t('syncHistory.retryTooltip')
                              : t('syncHistory.retryDisabledTooltip')
                          }
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <RotateCcw
                            className={`w-3 h-3 ${isRetryingThis ? 'animate-spin' : ''}`}
                          />
                          <span>
                            {isRetryingThis ? t('syncHistory.retryingBtn') : t('app.retry')}
                          </span>
                        </button>
                      ) : (
                        <span className="text-[11px] text-slate-400 dark:text-slate-500">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Pagination Footer */}
      {totalItems > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400">
          <p className="font-mono text-[11px]">
            {t('syncHistory.showingRange', {
              start: startIndex,
              end: endIndex,
              total: totalItems,
            })}
          </p>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onChangePage(Math.max(1, currentPage - 1))}
              disabled={!pagination?.hasPrevPage || loading}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              <span>{t('syncHistory.previous')}</span>
            </button>
            <span className="font-mono text-[11px] px-2">
              {t('syncHistory.pageOf', { page: currentPage, total: totalPages })}
            </span>
            <button
              type="button"
              onClick={() => onChangePage(Math.min(totalPages, currentPage + 1))}
              disabled={!pagination?.hasNextPage || loading}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span>{t('syncHistory.next')}</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Collapsible Recent Batch Sync Runs (reuses notionSyncHistory records) */}
      {historyRuns.length > 0 && (
        <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setShowRuns((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
          >
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform ${showRuns ? 'rotate-180' : ''}`}
            />
            <span>{t('syncHistory.recentRuns', { count: historyRuns.length })}</span>
          </button>

          {showRuns && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                    <th className="py-2 pr-4 font-medium">Finished (Local)</th>
                    <th className="py-2 pr-4 font-medium">Trigger</th>
                    <th className="py-2 pr-4 font-medium">Run Outcome</th>
                    <th className="py-2 pr-4 font-medium font-mono">Synced</th>
                    <th className="py-2 pr-4 font-medium font-mono">Failed</th>
                    <th className="py-2 font-medium font-mono">Skipped</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {historyRuns.map((run) => (
                    <tr key={run.id} className="text-slate-700 dark:text-slate-300">
                      <td className="py-2 pr-4 font-mono text-[11px]">
                        {formatLocalSyncTimestamp(run.finishedAt)}
                      </td>
                      <td className="py-2 pr-4 capitalize">{run.trigger}</td>
                      <td className="py-2 pr-4 capitalize">{run.status}</td>
                      <td className="py-2 pr-4 font-mono tabular-nums">{run.syncedCount}</td>
                      <td className="py-2 pr-4 font-mono tabular-nums">{run.failedCount}</td>
                      <td className="py-2 font-mono tabular-nums">{run.skippedCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
