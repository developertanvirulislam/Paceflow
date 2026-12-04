import { FormEvent, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Briefcase,
  Calendar,
  CheckCircle2,
  Database,
  ExternalLink,
  KeyRound,
  Link2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Unplug,
} from 'lucide-react';
import {
  GoogleWorkspaceStatus,
  IntegrationConnectionStatus,
  NotionConnectionStatus,
  NotionPageOption,
  NotionSectionKey,
  NotionSyncHistoryEntityFilter,
  NotionSyncHistoryEventItem,
  NotionSyncHistoryItem,
  NotionSyncHistoryPagination,
  NotionSyncHistoryStatusFilter,
  NotionSyncHistorySummary,
  NotionSyncRunResult,
} from '../types';
import { SyncHistoryView } from './SyncHistoryView';
import { LanguageSwitcher } from './LanguageSwitcher';
import { useI18n } from '../i18n';

interface IntegrationsViewProps {
  onOpenScheduleReset?: () => void;
  status: NotionConnectionStatus | null;
  pages: NotionPageOption[];
  loading: boolean;
  loadingPages: boolean;
  connecting: boolean;
  validating: boolean;
  syncing: boolean;
  error: string | null;
  actionMessage: string | null;
  lastSyncResult?: NotionSyncRunResult | null;
  syncEvents: NotionSyncHistoryEventItem[];
  syncSummary: NotionSyncHistorySummary | null;
  syncPagination: NotionSyncHistoryPagination | null;
  syncHistoryRuns: NotionSyncHistoryItem[];
  historyLoading: boolean;
  historyError: string | null;
  retryingEventId: string | null;
  historyStatusFilter: NotionSyncHistoryStatusFilter;
  historyEntityFilter: NotionSyncHistoryEntityFilter;
  historyPageSize: number;
  onChangeHistoryStatusFilter: (status: NotionSyncHistoryStatusFilter) => void;
  onChangeHistoryEntityFilter: (entity: NotionSyncHistoryEntityFilter) => void;
  onChangeHistoryPage: (page: number) => void;
  onChangeHistoryPageSize: (limit: number) => void;
  onRefreshHistory: () => Promise<void>;
  onRetrySyncEvent: (eventId: string) => Promise<void>;
  onRefreshStatus: () => Promise<void>;
  onPreviewPages: (optionalToken?: string) => Promise<NotionPageOption[]>;
  onConnect: (input: {
    notionToken: string;
    parentPageId?: string;
    autoProvision?: boolean;
    syncGoals?: boolean;
    syncTasks?: boolean;
    syncPlanningHistory?: boolean;
  }) => Promise<boolean>;
  onUpdateConfig: (patch: {
    parentPageId?: string;
    syncGoals?: boolean;
    syncTasks?: boolean;
    syncPlanningHistory?: boolean;
    provisionWorkspace?: boolean;
  }) => Promise<boolean>;
  onValidate: () => Promise<void>;
  onTestNotionConnection?: () => Promise<void>;
  onReconnectNotion?: () => Promise<boolean>;
  onSyncNow: (mode?: 'incremental' | 'full') => Promise<void>;
  onRetryFailed: () => Promise<void>;
  onDisconnect: () => Promise<void>;
  googleStatus?: GoogleWorkspaceStatus | null;
  googleConnectionStatus?: IntegrationConnectionStatus;
  googleConnecting?: boolean;
  googleTesting?: boolean;
  googleSyncing?: boolean;
  googleError?: string | null;
  googleActionMessage?: string | null;
  onGoogleConnect?: () => Promise<void>;
  onGoogleTestConnection?: () => Promise<boolean>;
  onGoogleRefresh?: () => Promise<void>;
  onGoogleDisconnect?: () => Promise<void>;
}

const SECTION_DESCRIPTIONS: Array<{
  key: NotionSectionKey;
  label: string;
  authority: string;
  description: string;
}> = [
  {
    key: 'goals',
    label: 'Goals',
    authority: 'PaceFlow → Notion',
    description: 'MonthlyTarget records with progress %, units, priority, and pause status.',
  },
  {
    key: 'tasks',
    label: 'Tasks',
    authority: 'PaceFlow → Notion',
    description: 'DailyTask execution items linked directly to their corresponding Goal page.',
  },
  {
    key: 'planningHistory',
    label: 'Planning History',
    authority: 'PaceFlow → Notion',
    description: 'SituationLog entries preserving both ai_plan and journal reflection records.',
  },
  {
    key: 'milestones',
    label: 'Milestones',
    authority: 'Schema Ready',
    description: 'Future-compatible Goal Milestones database (not auto-synthesized from Targets).',
  },
  {
    key: 'knowledgeBase',
    label: 'Knowledge Base',
    authority: 'Editable in Notion',
    description: 'Research notes, SOPs, frameworks, and reference documents owned in Notion.',
  },
  {
    key: 'businessProjects',
    label: 'Business Projects',
    authority: 'Editable in Notion',
    description: 'Separate business strategy & SOP workspaces for Fabricode and Tara.',
  },
  {
    key: 'weeklyReviews',
    label: 'Weekly Reviews',
    authority: 'Editable in Notion',
    description: 'Structured weekly retrospectives, wins, and focus adjustments in Notion.',
  },
  {
    key: 'monthlyReviews',
    label: 'Monthly Reviews',
    authority: 'Editable in Notion',
    description: 'End-of-month outcomes, business summaries, and lessons learned.',
  },
];

export function IntegrationsView({
  status,
  pages,
  loading,
  loadingPages,
  connecting,
  validating,
  syncing,
  error,
  actionMessage,
  lastSyncResult = null,
  syncEvents,
  syncSummary,
  syncPagination,
  syncHistoryRuns,
  historyLoading,
  historyError,
  retryingEventId,
  historyStatusFilter,
  historyEntityFilter,
  historyPageSize,
  onChangeHistoryStatusFilter,
  onChangeHistoryEntityFilter,
  onChangeHistoryPage,
  onChangeHistoryPageSize,
  onRefreshHistory,
  onRetrySyncEvent,
  onRefreshStatus,
  onPreviewPages,
  onConnect,
  onUpdateConfig,
  onValidate,
  onTestNotionConnection,
  onReconnectNotion,
  onSyncNow,
  onRetryFailed,
  onDisconnect,
  googleStatus = null,
  googleConnectionStatus = 'Disconnected',
  googleConnecting = false,
  googleTesting = false,
  googleSyncing = false,
  googleError = null,
  googleActionMessage = null,
  onGoogleConnect,
  onGoogleTestConnection,
  onGoogleRefresh,
  onGoogleDisconnect,
  onOpenScheduleReset,
}: IntegrationsViewProps) {
  const { t, formatDate } = useI18n();
  const [tokenInput, setTokenInput] = useState('');
  const [parentPageInput, setParentPageInput] = useState('');
  const [showRotateForm, setShowRotateForm] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [showSyncDiagnostics, setShowSyncDiagnostics] = useState(false);

  useEffect(() => {
    if (status?.parentPageId && !parentPageInput) {
      setParentPageInput(status.parentPageId);
    }
  }, [status?.parentPageId, parentPageInput]);

  const isConnected = Boolean(status?.connected);

  async function handleConnectSubmit(e: FormEvent) {
    e.preventDefault();
    const cleanToken = tokenInput.trim();
    if (!cleanToken) {
      setValidationError('Notion Integration Token is required (starts with ntn_ or secret_).');
      return;
    }
    setValidationError(null);
    const ok = await onConnect({
      notionToken: cleanToken,
      parentPageId: parentPageInput.trim() || undefined,
      autoProvision: true,
    });
    if (ok) {
      setTokenInput('');
      setShowRotateForm(false);
    }
  }

  function formatTimestamp(iso?: string): string {
    if (!iso) return '—';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '—';
    return formatDate(new Date(ms), {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  const googleConnected = Boolean(googleStatus?.connected);
  const notionStatusLabel =
    status?.connectionStatus ?? (isConnected ? t('settings.connected') : t('settings.disconnected'));

  return (
    <div className="space-y-6">
      {/* Workspace Preferences (Language & Clean Schedule Reset) */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-5">
        <div className="space-y-1">
          <h1 className="font-display text-lg font-bold text-slate-900 dark:text-white">
            {t('settings.title')}
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-300">
            {t('settings.subtitle')}
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-4 flex flex-col justify-between gap-3">
            <div className="space-y-1">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                {t('language.title')}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                {t('language.description')}
              </p>
            </div>
            <div>
              <LanguageSwitcher />
            </div>
          </div>

          {onOpenScheduleReset && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-4 flex flex-col justify-between gap-3">
              <div className="space-y-1">
                <p className="text-sm font-semibold text-slate-900 dark:text-white">
                  {t('settings.resetCardTitle')}
                </p>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  {t('settings.resetCardDesc')}
                </p>
              </div>
              <div>
                <button
                  type="button"
                  onClick={onOpenScheduleReset}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900/60 bg-white dark:bg-slate-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>{t('reset.triggerBtn')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Google Calendar & Google Tasks Reliability Card */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5 text-xs font-medium">
              <span className="inline-flex items-center gap-1.5 text-blue-700 dark:text-blue-400">
                <Calendar className="w-4 h-4" />
                <span>{t('settings.googleBadge')}</span>
              </span>
              <span className="text-slate-300 dark:text-slate-700">·</span>
              <span
                className={`font-mono text-[11px] font-semibold ${
                  googleConnectionStatus === 'Connected'
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : googleConnectionStatus === 'Reauthorization Required' ||
                      googleConnectionStatus === 'Error'
                    ? 'text-amber-700 dark:text-amber-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {googleConnectionStatus === 'Connected'
                  ? t('settings.connected')
                  : googleConnectionStatus === 'Disconnected'
                  ? t('settings.disconnected')
                  : googleConnectionStatus}
              </span>
            </div>
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              {t('settings.googleSubtitleHeading')}
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-300">
              {googleStatus?.email
                ? t('settings.googleSignedIn', {
                    email: googleStatus.email,
                    mode:
                      googleStatus.tokenMode === 'offline_refresh'
                        ? t('settings.googleModeOffline')
                        : t('settings.googleModeSession'),
                  })
                : t('settings.googleNotSignedIn')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {onGoogleConnect && (
              <button
                type="button"
                onClick={() => void onGoogleConnect()}
                disabled={googleConnecting}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50"
              >
                <Link2 className="w-3.5 h-3.5" />
                <span>
                  {googleConnecting
                    ? t('settings.connecting')
                    : googleConnected
                    ? t('settings.reconnectGoogle')
                    : t('settings.connectGoogle')}
                </span>
              </button>
            )}
            {onGoogleTestConnection && (
              <button
                type="button"
                onClick={() => void onGoogleTestConnection()}
                disabled={googleTesting || !googleConnected}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>{googleTesting ? t('settings.testing') : t('settings.testConnection')}</span>
              </button>
            )}
            {onGoogleRefresh && (
              <button
                type="button"
                onClick={() => void onGoogleRefresh()}
                disabled={googleSyncing || !googleConnected}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${googleSyncing ? 'animate-spin' : ''}`} />
                <span>{t('app.refresh')}</span>
              </button>
            )}
            {onGoogleDisconnect && googleConnected && (
              <button
                type="button"
                onClick={() => void onGoogleDisconnect()}
                disabled={googleConnecting}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer disabled:opacity-50"
              >
                <Unplug className="w-3.5 h-3.5" />
                <span>{t('settings.disconnect')}</span>
              </button>
            )}
          </div>
        </div>

        {(googleStatus || googleError || googleActionMessage) && (
          <div className="space-y-2">
            {googleStatus && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.tokenMode')}</p>
                  <p className="font-mono font-semibold text-slate-900 dark:text-white mt-0.5">
                    {googleStatus.tokenMode}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.lastSynced')}</p>
                  <p className="font-mono text-slate-800 dark:text-slate-200 mt-0.5">
                    {formatTimestamp(googleStatus.lastSyncedAtIso)}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.requiredScopes')}</p>
                  <p className="font-mono text-slate-700 dark:text-slate-300 mt-0.5 truncate">
                    {googleStatus.requiredPermissions?.join(', ') || 'Calendar & Tasks'}
                  </p>
                </div>
              </div>
            )}
            {(googleError || googleStatus?.lastError) && (
              <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-300">
                {googleError || googleStatus?.lastError}
              </div>
            )}
            {googleActionMessage && (
              <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3.5 py-2 text-xs text-emerald-800 dark:text-emerald-300">
                {googleActionMessage}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Header Banner */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5 text-xs font-medium">
              <span className="inline-flex items-center gap-1.5 text-blue-700 dark:text-blue-400">
                <Database className="w-4 h-4" />
                <span>{t('settings.notionBadge')}</span>
              </span>
              <span className="text-slate-300 dark:text-slate-700">·</span>
              <span
                className={`font-mono text-[11px] font-semibold ${
                  isConnected
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {notionStatusLabel}
              </span>
            </div>
            <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
              {t('settings.notionHeading')}
            </h2>
            <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 max-w-3xl leading-relaxed">
              {t('settings.notionOneWayPrefix')}{' '}
              <span className="font-semibold text-slate-900 dark:text-white">
                PaceFlow <ArrowRight className="inline w-3.5 h-3.5 mx-0.5" /> Notion
              </span>
              {t('settings.notionOneWaySuffix')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void onRefreshStatus()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>{t('app.refresh')}</span>
            </button>
            {onReconnectNotion && status?.hasStoredCredential && !isConnected && (
              <button
                type="button"
                onClick={() => void onReconnectNotion()}
                disabled={connecting}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50"
              >
                <Link2 className="w-3.5 h-3.5" />
                <span>{connecting ? t('settings.notionReconnecting') : t('settings.notionReconnect')}</span>
              </button>
            )}
            {(isConnected || status?.hasStoredCredential) && (
              <button
                type="button"
                onClick={() => void (onTestNotionConnection ? onTestNotionConnection() : onValidate())}
                disabled={validating}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>{validating ? t('settings.testing') : t('settings.testConnection')}</span>
              </button>
            )}
          </div>
        </div>

        {(error || validationError || actionMessage) && (
          <div className="mt-4 space-y-2">
            {(validationError || error) && (
              <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{validationError || error}</span>
              </div>
            )}
            {actionMessage && (
              <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3.5 py-2.5 text-xs text-emerald-800 dark:text-emerald-300 flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{actionMessage}</span>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Connection & Security Card */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-slate-600 dark:text-slate-300" />
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                {isConnected ? t('settings.notionConnectedHeading') : t('settings.notionConnectHeading')}
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t('settings.notionEncryptHint')}
            </p>
          </div>

          {isConnected && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowRotateForm((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>{showRotateForm ? t('settings.cancelRotation') : t('settings.rotateToken')}</span>
              </button>
              <button
                type="button"
                onClick={() => void onDisconnect()}
                disabled={connecting}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer disabled:opacity-50"
              >
                <Unplug className="w-3.5 h-3.5" />
                <span>{t('settings.disconnect')}</span>
              </button>
            </div>
          )}
        </div>

        {isConnected && status && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-3">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.workspaceLabel')}</p>
              <p className="mt-0.5 text-sm font-semibold text-slate-900 dark:text-white truncate">
                {status.workspaceName || 'Notion Workspace'}
              </p>
              <p className="mt-0.5 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                Token: {status.tokenHint || '****'}
              </p>
            </div>

            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-3">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.rootWorkspacePage')}</p>
              <div className="mt-0.5 flex items-center gap-1.5 min-w-0">
                <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                  {status.parentPageTitle || 'My Growth OS'}
                </p>
                {status.parentPageUrl && (
                  <a
                    href={status.parentPageUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 dark:text-blue-400 hover:underline shrink-0"
                    title="Open My Growth OS in Notion"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>
              <p className="mt-0.5 text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                {status.parentPageId || t('settings.notSelected')}
              </p>
            </div>

            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-3">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.lastSynced')}</p>
              <p className="mt-0.5 text-sm font-semibold text-slate-900 dark:text-white capitalize">
                {status.lastSyncStatus}
              </p>
              <p className="mt-0.5 text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                {formatTimestamp(status.lastSuccessfulSyncAt)}
              </p>
            </div>
          </div>
        )}

        {(!isConnected || showRotateForm) && (
          <form onSubmit={handleConnectSubmit} className="space-y-4 pt-1">
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 text-xs text-slate-600 dark:text-slate-300 space-y-1">
              <p className="font-semibold text-slate-800 dark:text-slate-100">
                {t('settings.setupChecklistTitle')}
              </p>
              <p>{t('settings.setupStep1')}</p>
              <p>{t('settings.setupStep2')}</p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="notion-token-input"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  {t('settings.notionTokenLabel')}
                </label>
                <input
                  id="notion-token-input"
                  type="password"
                  autoComplete="off"
                  value={tokenInput}
                  onChange={(e) => {
                    setTokenInput(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                  placeholder="ntn_..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                  required
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="notion-parent-input"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    {t('settings.parentPageLabel')}
                  </label>
                  <button
                    type="button"
                    onClick={() => void onPreviewPages(tokenInput.trim() || undefined)}
                    disabled={loadingPages || (!tokenInput.trim() && !isConnected)}
                    className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer disabled:opacity-40"
                  >
                    {loadingPages ? t('app.loading') : t('settings.loadSharedPages')}
                  </button>
                </div>
                {pages.length > 0 ? (
                  <select
                    id="notion-parent-input"
                    value={parentPageInput}
                    onChange={(e) => setParentPageInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    <option value="">{t('settings.autoDetectOption')}</option>
                    {pages.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title} ({p.id.slice(0, 8)}...)
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="notion-parent-input"
                    type="text"
                    value={parentPageInput}
                    onChange={(e) => setParentPageInput(e.target.value)}
                    placeholder="Optional Notion page UUID"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={connecting || !tokenInput.trim()}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Link2 className="w-3.5 h-3.5" />
                <span>
                  {connecting
                    ? t('settings.encryptingProvisioning')
                    : isConnected
                    ? t('settings.saveRotatedToken')
                    : t('settings.connectProvision')}
                </span>
              </button>
            </div>
          </form>
        )}
        {isConnected && status && !showRotateForm && (
          <div className="flex flex-col sm:flex-row sm:items-end gap-3 pt-1">
            <div className="flex-1 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="connected-parent-page-select"
                  className="text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  {t('settings.changeParentPage')}
                </label>
                <button
                  type="button"
                  onClick={() => void onPreviewPages()}
                  disabled={loadingPages}
                  className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer disabled:opacity-40"
                >
                  {loadingPages ? t('app.loading') : t('settings.fetchSharedPages')}
                </button>
              </div>
              {pages.length > 0 ? (
                <select
                  id="connected-parent-page-select"
                  value={parentPageInput}
                  onChange={(e) => setParentPageInput(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  {pages.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title} ({p.id.slice(0, 8)}...)
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="connected-parent-page-select"
                  type="text"
                  value={parentPageInput}
                  onChange={(e) => setParentPageInput(e.target.value)}
                  placeholder="Notion parent page UUID"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              )}
            </div>
            <button
              type="button"
              onClick={() =>
                void onUpdateConfig({
                  parentPageId: parentPageInput.trim() || undefined,
                  provisionWorkspace: true,
                })
              }
              disabled={!parentPageInput.trim() || parentPageInput.trim() === status.parentPageId}
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-40 shrink-0"
            >
              {t('settings.switchParentPage')}
            </button>
          </div>
        )}
      </section>

      {/* Sync Controls & Durable Outbox Status */}
      {isConnected && status && (
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                {t('settings.notionSyncControls')}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('settings.notionSyncControlsDesc')}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void onSyncNow('incremental')}
                disabled={syncing}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
                <span>{t('settings.processOutbox')}</span>
              </button>
              <button
                type="button"
                onClick={() => void onSyncNow('full')}
                disabled={syncing}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Database className="w-3.5 h-3.5" />
                <span>{syncing ? t('settings.syncingNotion') : t('settings.syncNow')}</span>
              </button>
              <button
                type="button"
                onClick={() => void onRetryFailed()}
                disabled={syncing || status.counts.failed + status.counts.retrying === 0}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0 ${
                  status.counts.failed + status.counts.retrying > 0
                    ? 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-400'
                }`}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>
                  {t('settings.retryFailedSync', {
                    count: status.counts.failed + status.counts.retrying,
                  })}
                </span>
              </button>
            </div>
          </div>

          {syncing && (
            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/30 px-3.5 py-2.5 text-xs text-blue-800 dark:text-blue-200 flex items-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span>{t('settings.syncingNotice')}</span>
            </div>
          )}

          {!syncing && (error || actionMessage) && (
            <div className="space-y-2">
              {error && (
                <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}
              {actionMessage && (
                <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3.5 py-2.5 text-xs text-emerald-800 dark:text-emerald-300 flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{actionMessage}</span>
                </div>
              )}
            </div>
          )}

          {lastSyncResult && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span
                    className={`font-mono text-[11px] font-semibold ${
                      lastSyncResult.failedCount > 0 && lastSyncResult.syncedCount === 0
                        ? 'text-red-600 dark:text-red-400'
                        : lastSyncResult.failedCount > 0
                        ? 'text-amber-600 dark:text-amber-400'
                        : lastSyncResult.syncedCount > 0
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {lastSyncResult.failedCount > 0 && lastSyncResult.syncedCount === 0
                      ? t('settings.syncFailedStatus')
                      : lastSyncResult.failedCount > 0
                      ? t('settings.partiallySyncedStatus')
                      : lastSyncResult.syncedCount > 0
                      ? t('settings.syncCompletedStatus')
                      : t('settings.noPendingItemsStatus')}
                  </span>
                  <span className="text-slate-400">·</span>
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {t('settings.runSummary', { mode: lastSyncResult.mode })}
                  </span>
                  <span className="text-slate-400">·</span>
                  <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {lastSyncResult.syncRunId}
                  </span>
                  <span className="text-slate-400">·</span>
                  <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                    {lastSyncResult.durationMs}ms
                  </span>
                </div>
                {lastSyncResult.errorDetails.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowSyncDiagnostics((v) => !v)}
                    className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                  >
                    {showSyncDiagnostics
                      ? t('settings.hideErrorDetails')
                      : t('settings.viewErrorDetails', { count: lastSyncResult.errorDetails.length })}
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
                <div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.createdCount')}</span>
                  <p className="font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {lastSyncResult.createdCount}
                  </p>
                </div>
                <div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.updatedCount')}</span>
                  <p className="font-mono font-semibold tabular-nums text-blue-600 dark:text-blue-400">
                    {lastSyncResult.updatedCount}
                  </p>
                </div>
                <div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.skippedCount')}</span>
                  <p className="font-mono font-semibold tabular-nums text-slate-700 dark:text-slate-300">
                    {lastSyncResult.skippedCount}
                  </p>
                </div>
                <div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.failedCount')}</span>
                  <p className="font-mono font-semibold tabular-nums text-red-600 dark:text-red-400">
                    {lastSyncResult.failedCount}
                  </p>
                </div>
                <div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.discoveredCount')}</span>
                  <p className="font-mono text-[11px] tabular-nums text-slate-700 dark:text-slate-300">
                    {lastSyncResult.discoveredCounts.goals}G · {lastSyncResult.discoveredCounts.tasks}T ·{' '}
                    {lastSyncResult.discoveredCounts.situationLogs}L
                  </p>
                </div>
              </div>

              {lastSyncResult.note && (
                <p className="text-[11px] text-slate-600 dark:text-slate-300">
                  {lastSyncResult.note}
                </p>
              )}

              {showSyncDiagnostics && lastSyncResult.errorDetails.length > 0 && (
                <div className="space-y-1.5 pt-2 border-t border-slate-200 dark:border-slate-800">
                  {lastSyncResult.errorDetails.map((item, idx) => (
                    <div
                      key={`${item.entityType}-${item.entityId}-${idx}`}
                      className="rounded border border-red-200 dark:border-red-900/50 bg-white dark:bg-slate-900 px-3 py-2 text-[11px] space-y-0.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-slate-900 dark:text-slate-100">
                          {item.entityName || item.entityId} ({item.entityType})
                        </span>
                        <span className="font-mono text-red-600 dark:text-red-400">
                          {item.httpStatus ? `HTTP ${item.httpStatus}` : 'Error'}
                          {item.notionCode ? ` · ${item.notionCode}` : ''}
                          {item.retryable ? ' · retryable' : ''}
                        </span>
                      </div>
                      <p className="text-red-700 dark:text-red-300">{item.message}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {(
              [
                [t('settings.syncedStatus'), status.counts.synced, 'text-emerald-600 dark:text-emerald-400'],
                [t('settings.pendingStatus'), status.counts.pending, 'text-slate-900 dark:text-slate-100'],
                [t('settings.processingStatus'), status.counts.processing, 'text-blue-600 dark:text-blue-400'],
                [t('settings.retryingStatus'), status.counts.retrying, 'text-amber-600 dark:text-amber-400'],
                [t('settings.failedCount'), status.counts.failed, 'text-red-600 dark:text-red-400'],
              ] as const
            ).map(([label, val, tone]) => (
              <div
                key={label}
                className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5"
              >
                <p className="text-[11px] text-slate-500 dark:text-slate-400">{label}</p>
                <p className={`text-lg font-mono font-semibold tabular-nums ${tone}`}>{val}</p>
              </div>
            ))}
          </div>

          {status.lastSyncError && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-300">
              {status.lastSyncError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
            {(
              [
                ['syncGoals', t('settings.syncGoalsToggle'), status.syncGoals],
                ['syncTasks', t('settings.syncTasksToggle'), status.syncTasks],
                ['syncPlanningHistory', t('settings.syncHistoryToggle'), status.syncPlanningHistory],
              ] as const
            ).map(([field, label, enabled]) => (
              <label
                key={field}
                className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 cursor-pointer"
              >
                <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                  {label}
                </span>
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => void onUpdateConfig({ [field]: e.target.checked })}
                  className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600 cursor-pointer"
                />
              </label>
            ))}
          </div>
        </section>
      )}

      {/* My Growth OS Workspace Structure & Separate Business Pages */}
      {isConnected && status && (
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                {t('settings.notionDatabasesHeading')}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('settings.databasesSubtitle', { page: status.parentPageTitle || 'My Growth OS' })}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void onUpdateConfig({ provisionWorkspace: true })}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer self-start"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t('settings.repairMissingSections')}</span>
            </button>
          </div>

          {/* Dedicated Business Pages: Fabricode and Tara (strictly separate) */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {(
              [
                ['Fabricode', status.businessPages?.fabricode],
                ['Tara', status.businessPages?.tara],
              ] as const
            ).map(([brand, ref]) => (
              <div
                key={brand}
                className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-4 flex items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <Briefcase className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                    <span className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                      {t('settings.businessWorkspaceTitle', { brand })}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {t('settings.businessWorkspaceDesc', { brand })}
                  </p>
                </div>
                {ref?.url ? (
                  <a
                    href={ref.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                  >
                    <span>{t('settings.openLink')}</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                ) : (
                  <span className="text-[11px] font-mono text-slate-400 shrink-0">
                    {ref?.pageId ? t('settings.provisioned') : t('settings.pendingStatus')}
                  </span>
                )}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {SECTION_DESCRIPTIONS.map((item) => {
              const dbRef = status.databases?.[item.key];
              return (
                <div
                  key={item.key}
                  className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 flex flex-col justify-between gap-2.5"
                >
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                        <BookOpen className="w-3.5 h-3.5 text-slate-500" />
                        {item.label}
                      </span>
                      <span
                        className={`text-[10px] font-mono ${
                          dbRef?.databaseId
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-amber-600 dark:text-amber-400'
                        }`}
                      >
                        {dbRef?.databaseId ? t('settings.ready') : t('settings.missing')}
                      </span>
                    </div>
                    <p className="text-[11px] font-mono text-blue-600 dark:text-blue-400">
                      {item.authority}
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                      {item.description}
                    </p>
                  </div>

                  {dbRef?.url && (
                    <a
                      href={dbRef.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      <span>{t('settings.openDatabase')}</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Per-Entity Sync History & Retry Controls */}
      <SyncHistoryView
        connected={isConnected}
        events={syncEvents}
        summary={syncSummary}
        pagination={syncPagination}
        historyRuns={syncHistoryRuns}
        loading={historyLoading}
        error={historyError}
        retryingEventId={retryingEventId}
        globalSyncing={syncing}
        statusFilter={historyStatusFilter}
        entityFilter={historyEntityFilter}
        pageSize={historyPageSize}
        onChangeStatusFilter={onChangeHistoryStatusFilter}
        onChangeEntityFilter={onChangeHistoryEntityFilter}
        onChangePage={onChangeHistoryPage}
        onChangePageSize={onChangeHistoryPageSize}
        onRefresh={onRefreshHistory}
        onRetryEvent={onRetrySyncEvent}
      />
    </div>
  );
}
