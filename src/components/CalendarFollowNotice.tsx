import { AlertTriangle, CalendarCheck, Loader2, X } from 'lucide-react';
import type { CalendarFollowState } from '../hooks/useCalendarFollowsPlan';
import { useI18n } from '../i18n';

interface CalendarFollowNoticeProps {
  state: CalendarFollowState;
  isConnecting: boolean;
  onConnect: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}

/** Says whether Google Calendar took over the schedule that was just applied. */
export function CalendarFollowNotice({
  state,
  isConnecting,
  onConnect,
  onRetry,
  onDismiss,
}: CalendarFollowNoticeProps) {
  const { t, formatNumber } = useI18n();
  if (state.name === 'idle') return null;

  const isProblem = state.name === 'needs_connection' || state.name === 'failed';
  const Icon = state.name === 'working' ? Loader2 : isProblem ? AlertTriangle : CalendarCheck;
  let text: string;
  if (state.name === 'done') {
    const { created, updated, removed } = state.result;
    text =
      created + updated + removed === 0
        ? t('calFollow.same')
        : t('calFollow.done', {
            created: formatNumber(created),
            updated: formatNumber(updated),
            removed: formatNumber(removed),
          });
  } else {
    text = t(
      state.name === 'working'
        ? 'calFollow.working'
        : state.name === 'failed'
        ? 'calFollow.failed'
        : 'calFollow.needsConnection'
    );
  }

  return (
    <div
      role="status"
      className={`rounded-xl border px-4 py-3 text-sm flex flex-wrap items-center gap-x-3 gap-y-2 ${
        isProblem
          ? 'border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200'
          : 'border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/30 text-blue-900 dark:text-blue-200'
      }`}
    >
      <Icon
        className={`w-4 h-4 shrink-0 ${state.name === 'working' ? 'animate-spin' : ''}`}
        aria-hidden="true"
      />
      <span className="flex-1 min-w-48">{text}</span>
      {isProblem && (
        <button
          type="button"
          disabled={isConnecting}
          onClick={state.name === 'failed' ? onRetry : onConnect}
          className="min-h-[40px] px-3.5 py-2 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
        >
          {t(state.name === 'failed' ? 'calFollow.retry' : 'calFollow.connect')}
        </button>
      )}
      {state.name !== 'working' && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t('app.close')}
          className="min-w-[40px] min-h-[40px] -my-1 inline-flex items-center justify-center rounded-lg hover:bg-slate-900/5 dark:hover:bg-white/10 cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}
