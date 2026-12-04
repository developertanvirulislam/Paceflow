import { AlertTriangle, ArrowRight, Check, Layers, X } from 'lucide-react';
import type { ScheduleRevisionProposal } from '../types';
import { formatTime12h } from '../utils/alarmUtils';
import { formatDayShort, formatMinutes } from '../utils/dateUtils';
import { useI18n } from '../i18n';

interface ScheduleRevisionModalProps {
  proposal: ScheduleRevisionProposal | null;
  applying: boolean;
  error?: string | null;
  onApprove: () => Promise<void>;
  onClose: () => void;
}

export function ScheduleRevisionModal({
  proposal,
  applying,
  error,
  onApprove,
  onClose,
}: ScheduleRevisionModalProps) {
  const { t } = useI18n();
  if (!proposal) return null;

  const rescheduledItems = proposal.diffItems.filter((d) => d.changeType === 'rescheduled');
  const unscheduledItems = proposal.diffItems.filter((d) => d.changeType === 'unscheduled');
  const keptCount = proposal.diffItems.filter((d) => d.changeType === 'kept').length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="schedule-revision-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-medium text-blue-600 dark:text-blue-400">
              <Layers className="w-3.5 h-3.5" />
              <span>{t('revision.badge')}</span>
            </div>
            <h2
              id="schedule-revision-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
            >
              {t('revision.title')}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">{proposal.triggerReason}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={applying}
            aria-label={t('revision.closeAria')}
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('revision.tasksShifted')}</p>
              <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                {rescheduledItems.length}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('revision.keptIntact')}</p>
              <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                {keptCount}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('revision.weeklyFit')}</p>
              <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-blue-600 dark:text-blue-400">
                {formatMinutes(proposal.weeklySummary.totalScheduledMinutes)} /{' '}
                {formatMinutes(proposal.weeklySummary.totalAvailableCapacityMinutes)}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('revision.unscheduled')}</p>
              <p
                className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                  unscheduledItems.length > 0
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {unscheduledItems.length}
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-300">
            {t('revision.preservedNotice', {
              completed: proposal.rebalanceSummary.preservedCompletedCount,
              locked: proposal.rebalanceSummary.preservedLockedCount,
            })}
          </div>

          {rescheduledItems.length > 0 ? (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                {t('revision.proposedMoves', { count: rescheduledItems.length })}
              </h3>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 divide-y divide-slate-200 dark:divide-slate-800">
                {rescheduledItems.map((item, idx) => (
                  <div key={`${item.taskId || idx}`} className="px-3.5 py-2.5 space-y-1">
                    <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                      {item.title}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      <span>
                        {item.previousDayDate ? formatDayShort(item.previousDayDate).label : t('revision.unplaced')}{' '}
                        {item.previousTime ? formatTime12h(item.previousTime) : ''}
                      </span>
                      <ArrowRight className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                      <span className="text-blue-700 dark:text-blue-300 font-medium">
                        {item.newDayDate ? formatDayShort(item.newDayDate).label : t('revision.pendingWord')}{' '}
                        {item.newTime ? formatTime12h(item.newTime) : ''}
                      </span>
                    </div>
                    {item.reason && (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">{item.reason}</p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-4 text-xs text-slate-600 dark:text-slate-300">
              {t('revision.noMovesNeeded')}
            </div>
          )}

          {unscheduledItems.length > 0 && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-3.5 space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>{t('revision.couldNotFit', { count: unscheduledItems.length })}</span>
              </div>
              {unscheduledItems.map((item, idx) => (
                <p key={`${item.taskId || idx}`} className="text-xs text-amber-800 dark:text-amber-200">
                  <strong>{item.title}</strong> — {item.reason || t('revision.insufficientCap')}
                </p>
              ))}
            </div>
          )}

          {proposal.conflictDiagnostics && proposal.conflictDiagnostics.length > 0 && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/60 dark:bg-amber-950/20 p-3.5 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>{t('revision.conflictDiagnostics', { count: proposal.conflictDiagnostics.length })}</span>
              </div>
              <div className="divide-y divide-amber-200/60 dark:divide-amber-900/40">
                {proposal.conflictDiagnostics.map((diag) => (
                  <div key={diag.id} className="py-2 first:pt-0 last:pb-0 space-y-1 text-xs">
                    <p className="font-medium text-slate-900 dark:text-slate-100">
                      {diag.title}
                      {diag.dayDate ? ` · ${diag.dayDate}` : ''}
                      {diag.blockingEntityTitle ? t('revision.blockedBySuffix', { title: diag.blockingEntityTitle }) : ''}
                    </p>
                    <p className="text-slate-700 dark:text-slate-300">{diag.explanation}</p>
                    {diag.alternatives.length > 0 && (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {t('revision.optionsPrefix', { opts: diag.alternatives.map((a) => a.label).join(' · ') })}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {error && (
            <p className="text-xs text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
              {error}
            </p>
          )}
        </div>

        <div className="px-5 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex flex-wrap items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={applying}
            className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            {t('revision.keepExistingBtn')}
          </button>
          <button
            type="button"
            onClick={() => void onApprove()}
            disabled={applying}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <Check className="w-3.5 h-3.5" />
            <span>{applying ? t('revision.applyingBtn') : t('revision.approveApplyBtn')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
