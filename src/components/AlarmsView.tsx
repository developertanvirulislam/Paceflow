import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Bell,
  BellOff,
  CalendarPlus,
  CheckCircle2,
  MessageCircle,
  RefreshCw,
  Volume2,
  XCircle,
} from 'lucide-react';
import { CATEGORY_LABELS, DailyTask, FIELD_LIMITS, KnockStyle, UserProfile } from '../types';
import { useWallClock } from '../hooks/useWallClock';
import { apiRequest } from '../services/apiClient';
import {
  downloadTasksICS,
  formatTime12h,
  getTaskScheduledTime,
  isTaskOverdue,
  playAlarmChime,
} from '../utils/alarmUtils';
import { formatMinutes } from '../utils/dateUtils';
import { NotificationSettingsPanel } from './NotificationSettingsPanel';

interface AlarmsViewProps {
  todayDate: string;
  profile: UserProfile | null;
  tasks: DailyTask[];
  onSaveAlarmSettings: (settings: {
    whatsappNumber: string;
    knockStyle: KnockStyle;
    autoAlarmEnabled: boolean;
  }) => Promise<void>;
  onUpdateTaskAlarm: (taskId: string, scheduledTime: string, alarmEnabled: boolean) => Promise<void>;
}

export function AlarmsView({
  todayDate,
  profile,
  tasks,
  onSaveAlarmSettings,
  onUpdateTaskAlarm,
}: AlarmsViewProps) {
  const now = useWallClock();
  const [whatsappNumber, setWhatsappNumber] = useState(profile?.whatsappNumber || '');
  const [knockStyle, setKnockStyle] = useState<KnockStyle>(profile?.knockStyle || 'banglish');
  const [autoAlarmEnabled, setAutoAlarmEnabled] = useState(profile?.autoAlarmEnabled !== false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const [notifPermission, setNotifPermission] = useState<string>(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    return Notification.permission;
  });

  const [serverCapabilities, setServerCapabilities] = useState<{
    whatsappCloudConfigured: boolean;
    hasCloudToken: boolean;
    hasPhoneNumberId: boolean;
    webhookConfigured: boolean;
    geminiConfigured: boolean;
  }>({
    whatsappCloudConfigured: false,
    hasCloudToken: false,
    hasPhoneNumberId: false,
    webhookConfigured: false,
    geminiConfigured: false,
  });

  const [pingState, setPingState] = useState<'checking' | 'reachable' | 'unreachable'>('checking');
  const [pingLatencyMs, setPingLatencyMs] = useState<number | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);
  const [pingError, setPingError] = useState<string | null>(null);

  const [testKnockLoading, setTestKnockLoading] = useState(false);
  const [testKnockResult, setTestKnockResult] = useState<{
    message: string;
    waMeUrl: string;
    deliveredVia: string;
  } | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    setWhatsappNumber(profile?.whatsappNumber || '');
    setKnockStyle(profile?.knockStyle || 'banglish');
    setAutoAlarmEnabled(profile?.autoAlarmEnabled !== false);
  }, [profile]);

  const checkConnectionHealth = useCallback(async () => {
    setPingState('checking');
    setPingError(null);
    const started = performance.now();
    try {
      const data = await apiRequest<{
        whatsappCloudConfigured?: boolean;
        hasCloudToken?: boolean;
        hasPhoneNumberId?: boolean;
        webhookConfigured?: boolean;
        geminiConfigured?: boolean;
      }>('/api/reminders/capabilities', {
        method: 'GET',
        cache: 'no-store',
        authMode: 'none',
      });
      const elapsed = Math.max(1, Math.round(performance.now() - started));
      setServerCapabilities({
        whatsappCloudConfigured: Boolean(data.whatsappCloudConfigured),
        hasCloudToken: Boolean(data.hasCloudToken),
        hasPhoneNumberId: Boolean(data.hasPhoneNumberId),
        webhookConfigured: Boolean(data.webhookConfigured),
        geminiConfigured: Boolean(data.geminiConfigured),
      });
      setPingLatencyMs(elapsed);
      setLastCheckedAt(
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
      setPingState('reachable');
    } catch (err: unknown) {
      setPingLatencyMs(null);
      setLastCheckedAt(
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
      setPingState('unreachable');
      setPingError(err instanceof Error ? err.message : 'Unable to reach reminder status endpoint.');
    }
  }, []);

  useEffect(() => {
    void checkConnectionHealth();
  }, [checkConnectionHealth]);

  const todayTasks = useMemo(() => {
    return tasks
      .filter((t) => t.dayDate === todayDate)
      .sort((a, b) => getTaskScheduledTime(a).localeCompare(getTaskScheduledTime(b)));
  }, [tasks, todayDate]);

  const upcomingTasks = useMemo(
    () => todayTasks.filter((t) => !t.isDone),
    [todayTasks]
  );

  const cleanedDigits = useMemo(() => whatsappNumber.replace(/[^\d]/g, ''), [whatsappNumber]);
  const hasValidNumber = cleanedDigits.length >= 8;
  const hasUnsavedNumber = (profile?.whatsappNumber || '').trim() !== whatsappNumber.trim();

  const overallHealth = useMemo(() => {
    if (pingState === 'checking') {
      return {
        tone: 'neutral' as const,
        label: 'Checking Endpoint',
        summary: 'Pinging /api/reminders/capabilities to verify server readiness.',
      };
    }
    if (pingState === 'unreachable') {
      return {
        tone: 'error' as const,
        label: 'Endpoint Unreachable',
        summary: pingError || 'The reminder backend is not responding right now.',
      };
    }
    if ((serverCapabilities.whatsappCloudConfigured || serverCapabilities.webhookConfigured) && hasValidNumber) {
      return {
        tone: 'healthy' as const,
        label: 'Automated Delivery Active',
        summary: serverCapabilities.whatsappCloudConfigured
          ? 'Meta WhatsApp Cloud API and recipient number are ready for automatic knocks.'
          : 'Automation webhook and recipient number are ready for automatic knocks.',
      };
    }
    if (!hasValidNumber) {
      return {
        tone: 'warning' as const,
        label: 'Recipient Number Missing',
        summary: 'Enter a valid WhatsApp number with country code to enable direct delivery.',
      };
    }
    return {
      tone: 'warning' as const,
      label: 'Manual Link Fallback',
      summary: 'Reminder endpoint is healthy; knocks will prepare a 1-tap WhatsApp link until Cloud API or Webhook secrets are set.',
    };
  }, [pingState, pingError, serverCapabilities, hasValidNumber]);

  const handleRequestNotifications = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    const perm = await Notification.requestPermission();
    setNotifPermission(perm);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSavedNotice(null);
    try {
      await onSaveAlarmSettings({
        whatsappNumber,
        knockStyle,
        autoAlarmEnabled,
      });
      setSavedNotice('Alarm and WhatsApp agent preferences saved.');
    } finally {
      setSaving(false);
    }
  };

  const handleSendTestKnock = async (targetTask?: DailyTask) => {
    const task = targetTask || upcomingTasks[0] || todayTasks[0];
    setTestKnockLoading(true);
    setTestError(null);
    try {
      const data = await apiRequest<{
        message: string;
        waMeUrl: string;
        deliveredVia: string;
      }>('/api/reminders/knock', {
        method: 'POST',
        authMode: 'required',
        bodyJson: {
          taskTitle: task ? task.title : 'Complete 45 pages of Core Book',
          scheduledTime: task ? getTaskScheduledTime(task) : '09:00',
          plannedUnits: task ? task.plannedUnits : 45,
          unitLabel: task ? task.unitLabel : 'pages',
          estimatedMinutes: task ? task.estimatedMinutes : 45,
          category: task ? task.category : 'reading',
          whatsappNumber,
          knockStyle,
        },
      });
      setTestKnockResult(data);
    } catch (err: unknown) {
      setTestError(err instanceof Error ? err.message : 'Unable to send test knock.');
    } finally {
      setTestKnockLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <NotificationSettingsPanel />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-6 space-y-6">
        {/* Phone & Browser Alarm Setup */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-4">
          <div className="space-y-1">
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Phone &amp; Browser Alarms
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Enable live browser/phone notifications while open, or export today&apos;s schedule as a native calendar alarm (.ics) so your phone rings even when the app is closed.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              onClick={handleRequestNotifications}
              disabled={notifPermission === 'granted' || notifPermission === 'unsupported'}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap"
            >
              <Bell className="w-3.5 h-3.5" />
              <span>
                {notifPermission === 'granted'
                  ? 'Notifications Enabled'
                  : notifPermission === 'denied'
                  ? 'Notifications Blocked in Browser'
                  : notifPermission === 'unsupported'
                  ? 'Notifications Unsupported'
                  : 'Enable Phone/Browser Alerts'}
              </span>
            </button>

            <button
              type="button"
              onClick={playAlarmChime}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>Test Alarm Chime</span>
            </button>

            <button
              type="button"
              onClick={() => downloadTasksICS(upcomingTasks, `paceflow-${todayDate}.ics`)}
              disabled={upcomingTasks.length === 0}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              <CalendarPlus className="w-3.5 h-3.5" />
              <span>Sync Today&apos;s Alarms to Phone (.ics)</span>
            </button>
          </div>
        </div>

        {/* WhatsApp Agent Knock Settings */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-4">
          <div className="space-y-1">
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              WhatsApp Agent Knock
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {serverCapabilities.whatsappCloudConfigured
                ? 'Meta WhatsApp Cloud API is active on the server for automated background knocks.'
                : serverCapabilities.webhookConfigured
                ? 'Custom WhatsApp automation webhook is active on the server.'
                : 'AI crafts personalized reminder messages ready for 1-tap WhatsApp delivery (add Meta Cloud API or Webhook in server environment for zero-click background delivery).'}
            </p>
          </div>

          <form onSubmit={handleSave} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                WhatsApp Number (with country code, e.g. +88017XXXXXXXX)
              </label>
              <input
                type="tel"
                maxLength={FIELD_LIMITS.WHATSAPP_MAX}
                value={whatsappNumber}
                onChange={(e) => setWhatsappNumber(e.target.value)}
                placeholder="+8801712345678"
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                Agent Knock Tone
              </label>
              <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                {(
                  [
                    { id: 'banglish', label: 'Banglish' },
                    { id: 'english', label: 'English' },
                    { id: 'coach', label: 'Strict Coach' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setKnockStyle(opt.id)}
                    className={`py-2 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                      knockStyle === opt.id
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="flex items-center gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={autoAlarmEnabled}
                onChange={(e) => setAutoAlarmEnabled(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <span>Automatically trigger chime and agent knock at each task&apos;s scheduled time</span>
            </label>

            {savedNotice && (
              <p className="text-xs text-green-700 dark:text-green-400">{savedNotice}</p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                type="button"
                onClick={() => handleSendTestKnock()}
                disabled={testKnockLoading}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <MessageCircle className="w-3.5 h-3.5" />
                <span>{testKnockLoading ? 'Generating Knock...' : 'Preview / Test WhatsApp Knock'}</span>
              </button>

              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                {saving ? 'Saving...' : 'Save Preferences'}
              </button>
            </div>
          </form>

          {testError && (
            <p className="text-xs text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
              {testError}
            </p>
          )}

          {testKnockResult && (
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>AI Generated Agent Message</span>
                <span>
                  {testKnockResult.deliveredVia === 'whatsapp_cloud'
                    ? 'Delivered via Cloud API'
                    : testKnockResult.deliveredVia === 'webhook'
                    ? 'Sent to Webhook'
                    : 'Ready to send'}
                </span>
              </div>
              <p className="text-sm text-slate-800 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg p-3">
                {testKnockResult.message}
              </p>
              <a
                href={testKnockResult.waMeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-green-600 text-white hover:bg-green-700 transition-colors"
              >
                <MessageCircle className="w-3.5 h-3.5" />
                <span>Send via WhatsApp</span>
              </a>
            </div>
          )}
        </div>
      </div>

      {/* Right Column: Connection Monitor & Today's Timed Alarm Schedule */}
      <div className="lg:col-span-6 space-y-6">
        {/* Connection Monitor Card */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-2">
                {overallHealth.tone === 'healthy' ? (
                  <CheckCircle2 className="w-4 h-4 text-green-600 dark:text-green-400 shrink-0" />
                ) : overallHealth.tone === 'error' ? (
                  <XCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                )}
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Connection Monitor
                </h3>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {overallHealth.summary}
              </p>
            </div>

            <button
              type="button"
              onClick={() => void checkConnectionHealth()}
              disabled={pingState === 'checking'}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${pingState === 'checking' ? 'animate-spin' : ''}`}
              />
              <span>{pingState === 'checking' ? 'Pinging...' : 'Ping Status'}</span>
            </button>
          </div>

          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            <div className="px-5 py-3 flex items-center justify-between gap-4 text-xs">
              <span className="text-slate-600 dark:text-slate-400">Overall Health</span>
              <span
                className={`font-medium ${
                  overallHealth.tone === 'healthy'
                    ? 'text-green-700 dark:text-green-400'
                    : overallHealth.tone === 'error'
                    ? 'text-red-700 dark:text-red-400'
                    : 'text-amber-700 dark:text-amber-400'
                }`}
              >
                {overallHealth.label}
              </span>
            </div>

            <div className="px-5 py-3 flex items-center justify-between gap-4 text-xs">
              <span className="text-slate-600 dark:text-slate-400">Status Endpoint Ping</span>
              <span className="font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {pingState === 'reachable'
                  ? `Reachable · ${pingLatencyMs ?? 0} ms`
                  : pingState === 'checking'
                  ? 'Checking...'
                  : 'Unreachable'}
                {lastCheckedAt ? ` · ${lastCheckedAt}` : ''}
              </span>
            </div>

            <div className="px-5 py-3 flex items-center justify-between gap-4 text-xs">
              <span className="text-slate-600 dark:text-slate-400">WhatsApp Cloud API</span>
              <span
                className={`font-medium ${
                  serverCapabilities.whatsappCloudConfigured
                    ? 'text-green-700 dark:text-green-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {serverCapabilities.whatsappCloudConfigured
                  ? 'Token & Phone ID Set'
                  : serverCapabilities.hasCloudToken || serverCapabilities.hasPhoneNumberId
                  ? 'Partial Server Config'
                  : 'Not Configured (Using Fallback)'}
              </span>
            </div>

            <div className="px-5 py-3 flex items-center justify-between gap-4 text-xs">
              <span className="text-slate-600 dark:text-slate-400">Automation Webhook</span>
              <span
                className={`font-medium ${
                  serverCapabilities.webhookConfigured
                    ? 'text-green-700 dark:text-green-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {serverCapabilities.webhookConfigured ? 'Webhook URL Set' : 'Not Configured'}
              </span>
            </div>

            <div className="px-5 py-3 flex items-center justify-between gap-4 text-xs">
              <span className="text-slate-600 dark:text-slate-400">Recipient WhatsApp Number</span>
              <span
                className={`font-mono tabular-nums ${
                  hasValidNumber
                    ? 'text-slate-900 dark:text-slate-100'
                    : 'text-amber-700 dark:text-amber-400 font-medium'
                }`}
              >
                {hasValidNumber
                  ? `${whatsappNumber.trim()}${hasUnsavedNumber ? ' (unsaved)' : ''}`
                  : 'Missing'}
              </span>
            </div>

            <div className="px-5 py-3 flex items-center justify-between gap-4 text-xs">
              <span className="text-slate-600 dark:text-slate-400">AI Reminder Crafter</span>
              <span
                className={`font-medium ${
                  serverCapabilities.geminiConfigured
                    ? 'text-green-700 dark:text-green-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {serverCapabilities.geminiConfigured ? 'Gemini Active' : 'Template Fallback'}
              </span>
            </div>
          </div>
        </div>

        {/* Today's Timed Alarm Schedule */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Today&apos;s Timed Alarm Queue
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Adjust exact trigger times or toggle alerts per task.
            </p>
          </div>
          <span className="font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400">
            {upcomingTasks.length} active
          </span>
        </div>

        {todayTasks.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            No tasks scheduled for today ({todayDate}). Distribute today&apos;s workload first to schedule alarms.
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {todayTasks.map((task) => {
              const timeVal = getTaskScheduledTime(task);
              const enabled = task.alarmEnabled !== false;
              const overdue = isTaskOverdue(task, now);
              return (
                <div
                  key={task.id}
                  data-task-status={task.isDone ? 'done' : overdue ? 'overdue' : 'upcoming'}
                  className={`px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                    task.isDone
                      ? 'opacity-60'
                      : overdue
                      ? 'border-l-2 border-l-red-500/80 dark:border-l-red-500/70 bg-red-50/30 dark:bg-red-950/15'
                      : ''
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <p
                      className={`text-sm font-medium truncate ${
                        task.isDone
                          ? 'line-through text-slate-400 dark:text-slate-500'
                          : 'text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      {task.title}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5 flex flex-wrap items-center gap-1.5">
                      <span>{CATEGORY_LABELS[task.category]}</span>
                      <span>·</span>
                      <span
                        className={`inline-flex items-center gap-1 ${
                          overdue ? 'text-red-600 dark:text-red-400 font-medium' : ''
                        }`}
                      >
                        {overdue && (
                          <AlertCircle className="w-3 h-3 shrink-0" aria-label="Overdue" />
                        )}
                        <span>{formatTime12h(timeVal)}</span>
                        {overdue && <span className="font-sans text-[11px]">Overdue</span>}
                      </span>
                      <span>·</span>
                      <span>{formatMinutes(task.estimatedMinutes)}</span>
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <input
                      type="time"
                      value={timeVal}
                      disabled={task.isDone}
                      onChange={(e) => {
                        if (e.target.value) {
                          void onUpdateTaskAlarm(task.id, e.target.value, enabled);
                        }
                      }}
                      aria-label={`Alarm time for ${task.title}`}
                      className="font-mono tabular-nums text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-slate-900 dark:text-slate-100 disabled:opacity-50"
                    />
                    <button
                      type="button"
                      disabled={task.isDone}
                      onClick={() => void onUpdateTaskAlarm(task.id, timeVal, !enabled)}
                      aria-label={enabled ? `Mute alarm for ${task.title}` : `Enable alarm for ${task.title}`}
                      className={`p-2 rounded-lg border transition-colors cursor-pointer disabled:opacity-40 ${
                        enabled
                          ? 'border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-400'
                      }`}
                    >
                      {enabled ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
                    </button>
                    {!task.isDone && (
                      <button
                        type="button"
                        onClick={() => void handleSendTestKnock(task)}
                        title="Send WhatsApp knock for this task"
                        aria-label={`Knock WhatsApp for ${task.title}`}
                        className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                      >
                        <MessageCircle className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        </div>
      </div>
    </div>
    </div>
  );
}
