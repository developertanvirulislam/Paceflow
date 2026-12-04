import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Clock,
  RefreshCw,
  Send,
  Smartphone,
  Trash2,
} from 'lucide-react';
import {
  fetchNotificationHistory,
  fetchNotificationPreferences,
  fetchPushSubscriptions,
  fetchVapidPublicKey,
  registerPushSubscription,
  removePushSubscription,
  saveNotificationPreferences,
  sendTestPushNotification,
} from '../services/apiClient';
import type { VapidPublicKeyResponse } from '../services/apiClientCore';
import type {
  NotificationPreferences,
  NotificationQueueItem,
  NotificationType,
  PushSubscriptionRecord,
} from '../types';
import { formatTime12h } from '../utils/alarmUtils';
import { useI18n, type I18nContextValue, type TranslationKey } from '../i18n';

const NOTIFICATION_TYPE_KEYS: Record<NotificationType, TranslationKey> = {
  task_starting: 'notifPanel.type.task_starting',
  upcoming_reminder: 'notifPanel.type.upcoming_reminder',
  session_ending: 'notifPanel.type.session_ending',
  break_reminder: 'notifPanel.type.break_reminder',
  missed_task: 'notifPanel.type.missed_task',
  schedule_change: 'notifPanel.type.schedule_change',
  rescheduled_reminder: 'notifPanel.type.rescheduled_reminder',
  deadline_approaching: 'notifPanel.type.deadline_approaching',
};

interface BrowserPushDiagnostic {
  supported: boolean;
  swRegistered: boolean;
  hasSubscription: boolean;
  endpoint: string;
  applicationServerKeyBase64: string;
  keyMismatch: boolean;
  isIosNonStandalone: boolean;
  diagnosticNote?: string;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null | undefined): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function detectDeviceLabel(t: I18nContextValue['t']): string {
  if (typeof navigator === 'undefined') return t('notifPanel.device.webBrowser');
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return t('notifPanel.device.iosPwa');
  if (/Android/i.test(ua)) return t('notifPanel.device.android');
  if (/Mac/i.test(ua)) return t('notifPanel.device.macos');
  if (/Windows/i.test(ua)) return t('notifPanel.device.windows');
  return t('notifPanel.device.desktop');
}

function isIosBrowserNotStandalone(): boolean {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  if (!isIos) return false;
  const standalone =
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia?.('(display-mode: standalone)')?.matches === true;
  return !standalone;
}

async function ensureServiceWorkerRegistration(
  t: I18nContextValue['t'],
  timeoutMs = 8000
): Promise<ServiceWorkerRegistration> {
  if (!('serviceWorker' in navigator)) {
    throw new Error(t('notifPanel.errSwUnsupported'));
  }

  let reg = await navigator.serviceWorker.getRegistration('/');
  if (!reg) {
    reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  }

  const readyPromise = navigator.serviceWorker.ready;
  const timeoutPromise = new Promise<never>((_, reject) => {
    window.setTimeout(() => {
      reject(new Error(t('notifPanel.errSwTimeout')));
    }, timeoutMs);
  });

  const activeReg = await Promise.race([readyPromise, timeoutPromise]);
  return activeReg || reg;
}

async function inspectBrowserPushState(
  serverPublicKey: string,
  t: I18nContextValue['t']
): Promise<BrowserPushDiagnostic> {
  const isIosNonStandalone = isIosBrowserNotStandalone();
  if (
    typeof window === 'undefined' ||
    !('Notification' in window) ||
    !('serviceWorker' in navigator)
  ) {
    return {
      supported: false,
      swRegistered: false,
      hasSubscription: false,
      endpoint: '',
      applicationServerKeyBase64: '',
      keyMismatch: false,
      isIosNonStandalone,
      diagnosticNote: isIosNonStandalone
        ? t('notifPanel.diagIosAddHome')
        : t('notifPanel.diagNoApi'),
    };
  }

  try {
    const reg =
      (await navigator.serviceWorker.getRegistration('/')) ??
      (await navigator.serviceWorker.getRegistration());
    if (!reg) {
      return {
        supported: 'PushManager' in window,
        swRegistered: false,
        hasSubscription: false,
        endpoint: '',
        applicationServerKeyBase64: '',
        keyMismatch: false,
        isIosNonStandalone,
        diagnosticNote: t('notifPanel.diagSwInactive'),
      };
    }

    if (!('pushManager' in reg)) {
      return {
        supported: false,
        swRegistered: true,
        hasSubscription: false,
        endpoint: '',
        applicationServerKeyBase64: '',
        keyMismatch: false,
        isIosNonStandalone,
        diagnosticNote: isIosNonStandalone
          ? t('notifPanel.diagIosHomeIcon')
          : t('notifPanel.diagNoPushManager'),
      };
    }

    const sub = await reg.pushManager.getSubscription();
    if (!sub) {
      return {
        supported: true,
        swRegistered: true,
        hasSubscription: false,
        endpoint: '',
        applicationServerKeyBase64: '',
        keyMismatch: false,
        isIosNonStandalone,
      };
    }

    const appKeyB64 = arrayBufferToBase64Url(sub.options?.applicationServerKey);
    const keyMismatch = Boolean(serverPublicKey && appKeyB64 && appKeyB64 !== serverPublicKey);

    return {
      supported: true,
      swRegistered: true,
      hasSubscription: true,
      endpoint: sub.endpoint,
      applicationServerKeyBase64: appKeyB64,
      keyMismatch,
      isIosNonStandalone,
      ...(keyMismatch
        ? {
            diagnosticNote: t('notifPanel.diagKeyMismatchNote'),
          }
        : {}),
    };
  } catch (err) {
    return {
      supported: true,
      swRegistered: false,
      hasSubscription: false,
      endpoint: '',
      applicationServerKeyBase64: '',
      keyMismatch: false,
      isIosNonStandalone,
      diagnosticNote: err instanceof Error ? err.message : t('notifPanel.diagInspectErr'),
    };
  }
}

export function NotificationSettingsPanel() {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [vapidStatus, setVapidStatus] = useState<VapidPublicKeyResponse | null>(null);
  const [vapidFetchError, setVapidFetchError] = useState<string | null>(null);
  const [browserPush, setBrowserPush] = useState<BrowserPushDiagnostic>({
    supported: typeof window !== 'undefined' && 'Notification' in window,
    swRegistered: false,
    hasSubscription: false,
    endpoint: '',
    applicationServerKeyBase64: '',
    keyMismatch: false,
    isIosNonStandalone: false,
  });
  const [subscriptions, setSubscriptions] = useState<PushSubscriptionRecord[]>([]);
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(null);
  const [history, setHistory] = useState<NotificationQueueItem[]>([]);
  const [accountSyncWarning, setAccountSyncWarning] = useState<string | null>(null);
  const [subscribing, setSubscribing] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [testingPush, setTestingPush] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    setVapidFetchError(null);
    setAccountSyncWarning(null);

    // 1. Fetch public VAPID status strictly independently so auth failures on user endpoints never fake "VAPID Pending"
    let resolvedServerKey = '';
    try {
      const vapid = await fetchVapidPublicKey();
      setVapidStatus(vapid);
      if (vapid.configured && vapid.publicKey) {
        resolvedServerKey = vapid.publicKey;
      }
    } catch (err: unknown) {
      setVapidStatus(null);
      setVapidFetchError(
        err instanceof Error ? err.message : t('notifPanel.errVapidEndpoint')
      );
    }

    // 2. Inspect this device's Service Worker + browser PushManager in parallel with account data
    const [browserRes, subsRes, prefsRes, histRes] = await Promise.allSettled([
      inspectBrowserPushState(resolvedServerKey, t),
      fetchPushSubscriptions(),
      fetchNotificationPreferences(),
      fetchNotificationHistory(),
    ]);

    if (browserRes.status === 'fulfilled') {
      setBrowserPush(browserRes.value);
    }

    const accountWarnings: string[] = [];
    if (subsRes.status === 'fulfilled') {
      setSubscriptions(subsRes.value.subscriptions || []);
    } else {
      accountWarnings.push(
        subsRes.reason instanceof Error
          ? subsRes.reason.message
          : t('notifPanel.warnLoadSubs')
      );
    }

    if (prefsRes.status === 'fulfilled') {
      setPreferences(prefsRes.value.preferences);
    } else {
      accountWarnings.push(
        prefsRes.reason instanceof Error
          ? prefsRes.reason.message
          : t('notifPanel.warnLoadPrefs')
      );
    }

    if (histRes.status === 'fulfilled') {
      setHistory(histRes.value.items || []);
    }

    if (accountWarnings.length > 0) {
      setAccountSyncWarning(accountWarnings[0]);
    }

    setLoading(false);
  }, [t]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const vapidConfigured = Boolean(
    vapidStatus?.configured && vapidStatus?.publicKey && vapidStatus?.keyValid !== false
  );
  const vapidPublicKey = vapidStatus?.publicKey || '';

  const handleSubscribeDevice = async () => {
    setSubscribing(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) {
        throw new Error(t('notifPanel.errNoPushBrowser'));
      }
      if (!vapidConfigured || !vapidPublicKey) {
        throw new Error(vapidStatus?.warning || t('notifPanel.errVapidNotReady'));
      }

      const permission = await Notification.requestPermission();
      if (permission === 'denied') {
        throw new Error(t('notifPanel.errPermissionBlocked'));
      }
      if (permission !== 'granted') {
        throw new Error(t('notifPanel.errPermissionDismissed'));
      }

      const registration = await ensureServiceWorkerRegistration(t);
      if (!('pushManager' in registration)) {
        throw new Error(t('notifPanel.errPushMgrMissing'));
      }

      let pushSub = await registration.pushManager.getSubscription();
      if (pushSub) {
        const existingAppKey = arrayBufferToBase64Url(pushSub.options?.applicationServerKey);
        if (existingAppKey && existingAppKey !== vapidPublicKey) {
          // Rotate stale subscription bound to an old server VAPID key
          await pushSub.unsubscribe().catch(() => false);
          pushSub = null;
        }
      }

      if (!pushSub) {
        const appServerKey = urlBase64ToUint8Array(vapidPublicKey);
        pushSub = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey.buffer as ArrayBuffer,
        });
      }

      const p256dh = arrayBufferToBase64Url(pushSub.getKey('p256dh'));
      const authKey = arrayBufferToBase64Url(pushSub.getKey('auth'));
      if (!p256dh || !authKey) {
        throw new Error(t('notifPanel.errEncryptionKeysMissing'));
      }

      await registerPushSubscription({
        endpoint: pushSub.endpoint,
        keys: { p256dh, auth: authKey },
        deviceLabel: detectDeviceLabel(t),
        userAgent: navigator.userAgent,
      });

      setStatusMsg(t('notifPanel.statusSubscribed'));
      await loadAll();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : t('notifPanel.errSubscribeFailed'));
    } finally {
      setSubscribing(false);
    }
  };

  const handleRemoveDevice = async (subscriptionId: string) => {
    setErrorMsg(null);
    try {
      await removePushSubscription(subscriptionId);
      setSubscriptions((prev) => prev.filter((s) => s.id !== subscriptionId));
      setStatusMsg(t('notifPanel.statusRemoved'));
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : t('notifPanel.errRemoveFailed'));
    }
  };

  const handleSavePrefs = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!preferences) return;
    setSavingPrefs(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await saveNotificationPreferences({
        enabled: preferences.enabled,
        timezone: preferences.timezone,
        leadMinutes: preferences.leadMinutes,
        quietHoursEnabled: preferences.quietHoursEnabled,
        quietHoursStart: preferences.quietHoursStart,
        quietHoursEnd: preferences.quietHoursEnd,
        weekendNotificationsEnabled: preferences.weekendNotificationsEnabled,
        retryEnabled: preferences.retryEnabled !== false,
        retryIntervalSeconds: preferences.retryIntervalSeconds ?? 60,
        maxRetryAttempts: preferences.maxRetryAttempts ?? 3,
        enabledTypes: preferences.enabledTypes,
      });
      setPreferences(res.preferences);
      setStatusMsg(t('notifPanel.statusPrefsSaved'));
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : t('notifPanel.errPrefsSave'));
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleSendTestPush = async () => {
    setTestingPush(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await sendTestPushNotification();
      setStatusMsg(
        t('notifPanel.statusTestDispatched', {
          count: res.deliveredCount,
          expired:
            res.expiredRemoved > 0
              ? t('notifPanel.statusTestExpired', { count: res.expiredRemoved })
              : '',
        })
      );
      await loadAll();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : t('notifPanel.errTestFailed'));
    } finally {
      setTestingPush(false);
    }
  };

  const browserPermission =
    typeof window !== 'undefined' && 'Notification' in window
      ? Notification.permission
      : 'unsupported';

  const currentDeviceSyncedOnAccount = Boolean(
    browserPush.hasSubscription &&
      browserPush.endpoint &&
      subscriptions.some((s) => s.endpoint === browserPush.endpoint && s.active !== false)
  );

  // Explicit 4-state diagnostic labels
  const serverVapidLabel = vapidFetchError
    ? t('notifPanel.vapid.unreachable')
    : !vapidStatus
    ? t('notifPanel.vapid.checking')
    : vapidStatus.source === 'missing'
    ? t('notifPanel.vapid.missing')
    : vapidStatus.keyValid === false
    ? t('notifPanel.vapid.invalidPair')
    : vapidStatus.subjectValid === false
    ? t('notifPanel.vapid.invalidSubject')
    : vapidStatus.source === 'dev_cache'
    ? t('notifPanel.vapid.readyDev')
    : t('notifPanel.vapid.readyEnv');

  const serverVapidTone = vapidConfigured
    ? vapidStatus?.source === 'dev_cache'
      ? 'text-amber-700 dark:text-amber-400'
      : 'text-emerald-700 dark:text-emerald-400'
    : 'text-red-700 dark:text-red-400';

  const permissionLabel =
    browserPermission === 'granted'
      ? t('notifPanel.perm.granted')
      : browserPermission === 'denied'
      ? t('notifPanel.perm.blocked')
      : browserPermission === 'default'
      ? t('notifPanel.perm.prompt')
      : browserPush.isIosNonStandalone
      ? t('notifPanel.perm.iosHome')
      : t('notifPanel.perm.unsupported');

  const permissionTone =
    browserPermission === 'granted'
      ? 'text-emerald-700 dark:text-emerald-400'
      : browserPermission === 'denied' || browserPermission === 'unsupported'
      ? 'text-red-700 dark:text-red-400'
      : 'text-amber-700 dark:text-amber-400';

  const thisDeviceLabel = browserPush.keyMismatch
    ? t('notifPanel.dev.keyMismatch')
    : currentDeviceSyncedOnAccount
    ? t('notifPanel.dev.synced')
    : browserPush.hasSubscription
    ? t('notifPanel.dev.syncNeeded')
    : subscriptions.length > 0
    ? t('notifPanel.dev.otherDevices', {
        count: subscriptions.length,
        plural: subscriptions.length === 1 ? '' : t('notifPanel.dev.otherPluralS'),
      })
    : t('notifPanel.dev.notSubscribed');

  const thisDeviceTone =
    currentDeviceSyncedOnAccount && !browserPush.keyMismatch
      ? 'text-emerald-700 dark:text-emerald-400'
      : browserPush.keyMismatch
      ? 'text-red-700 dark:text-red-400'
      : 'text-amber-700 dark:text-amber-400';

  const activeAccountSubCount = subscriptions.filter((s) => s.active !== false).length;
  const deliveryReadyLabel =
    !vapidConfigured
      ? t('notifPanel.delivery.blocked')
      : activeAccountSubCount === 0
      ? t('notifPanel.delivery.waiting')
      : t('notifPanel.delivery.ready', { count: activeAccountSubCount });

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              {t('notifPanel.title')}
            </h2>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t('notifPanel.descBefore')}{' '}
            <span className="font-mono">VAPID_PUBLIC_KEY</span> {t('notifPanel.descMid')}{' '}
            <span className="font-mono">VAPID_PRIVATE_KEY</span> {t('notifPanel.descAfter')}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>{t('notifPanel.refreshBtn')}</span>
        </button>
      </div>

      <div className="p-5 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Diagnostics, Device Registration & Preferences */}
        <div className="lg:col-span-6 space-y-5">
          {/* 4-State Diagnostic Summary */}
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 divide-y divide-slate-200 dark:divide-slate-800">
            <div className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
              <span className="text-slate-600 dark:text-slate-400">{t('notifPanel.diagRow1')}</span>
              <span className={`font-mono font-medium tabular-nums ${serverVapidTone}`}>
                {serverVapidLabel}
              </span>
            </div>
            <div className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
              <span className="text-slate-600 dark:text-slate-400">{t('notifPanel.diagRow2')}</span>
              <span className={`font-mono font-medium ${permissionTone}`}>{permissionLabel}</span>
            </div>
            <div className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
              <span className="text-slate-600 dark:text-slate-400">{t('notifPanel.diagRow3')}</span>
              <span className={`font-mono font-medium text-right ${thisDeviceTone}`}>
                {thisDeviceLabel}
              </span>
            </div>
            <div className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
              <span className="text-slate-600 dark:text-slate-400">{t('notifPanel.diagRow4')}</span>
              <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">
                {deliveryReadyLabel}
              </span>
            </div>

            {(vapidStatus?.warning || vapidFetchError || browserPush.diagnosticNote || accountSyncWarning) && (
              <div className="px-4 py-2.5 space-y-1 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50/60 dark:bg-amber-950/20">
                {vapidFetchError && (
                  <p>{t('notifPanel.serverCheckErrPrefix', { err: vapidFetchError })}</p>
                )}
                {vapidStatus?.warning && (
                  <p className="flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{vapidStatus.warning}</span>
                  </p>
                )}
                {browserPush.diagnosticNote && <p>{browserPush.diagnosticNote}</p>}
                {accountSyncWarning && (
                  <p>{t('notifPanel.accountSyncPrefix', { msg: accountSyncWarning })}</p>
                )}
              </div>
            )}

            <div className="p-4 space-y-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleSubscribeDevice()}
                  disabled={subscribing || !vapidConfigured}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <Bell className="w-3.5 h-3.5" />
                  <span>
                    {subscribing
                      ? t('notifPanel.subscribingBtn')
                      : browserPush.keyMismatch
                      ? t('notifPanel.repairBtn')
                      : currentDeviceSyncedOnAccount
                      ? t('notifPanel.resyncBtn')
                      : t('notifPanel.subscribeBtn')}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleSendTestPush()}
                  disabled={testingPush || activeAccountSubCount === 0 || !vapidConfigured}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>
                    {testingPush ? t('notifPanel.sendingTestBtn') : t('notifPanel.sendTestBtn')}
                  </span>
                </button>
              </div>

              {subscriptions.length > 0 && (
                <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    {t('notifPanel.savedDevicesLabel')} (
                    <span className="font-mono tabular-nums">{subscriptions.length}</span>)
                  </p>
                  {subscriptions.map((sub) => {
                    const isCurrent = Boolean(browserPush.endpoint && sub.endpoint === browserPush.endpoint);
                    return (
                      <div
                        key={sub.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-slate-800 dark:text-slate-200 truncate">
                            {sub.deviceLabel}
                            {isCurrent && (
                              <span className="ml-2 text-[11px] font-normal text-emerald-700 dark:text-emerald-400">
                                {t('notifPanel.thisDeviceBadge')}
                              </span>
                            )}
                            {sub.active === false && (
                              <span className="ml-2 text-[11px] font-normal text-red-600 dark:text-red-400">
                                {t('notifPanel.expiredBadge')}
                              </span>
                            )}
                          </p>
                          <p className="text-[11px] font-mono text-slate-400 truncate">
                            {sub.endpoint.slice(0, 48)}...
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleRemoveDevice(sub.id)}
                          title={t('notifPanel.removeDeviceTitle')}
                          aria-label={t('notifPanel.removeDeviceAria', { label: sub.deviceLabel })}
                          className="p-1.5 rounded-md text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {statusMsg && (
            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3.5 py-2 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>{statusMsg}</span>
            </div>
          )}

          {errorMsg && (
            <p className="rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 px-3.5 py-2 text-xs text-red-700 dark:text-red-300">
              {errorMsg}
            </p>
          )}

          {preferences && (
            <form onSubmit={handleSavePrefs} className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={preferences.enabled}
                    onChange={(e) =>
                      setPreferences((p) => (p ? { ...p, enabled: e.target.checked } : p))
                    }
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span>{t('notifPanel.enableQueueLabel')}</span>
                </label>

                <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={preferences.weekendNotificationsEnabled}
                    onChange={(e) =>
                      setPreferences((p) =>
                        p ? { ...p, weekendNotificationsEnabled: e.target.checked } : p
                      )
                    }
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span>{t('notifPanel.weekendAlertsLabel')}</span>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('notifPanel.timezoneLabel')}
                  </label>
                  <input
                    type="text"
                    value={preferences.timezone}
                    onChange={(e) =>
                      setPreferences((p) => (p ? { ...p, timezone: e.target.value } : p))
                    }
                    className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('notifPanel.leadTimeLabel')}
                  </label>
                  <select
                    value={preferences.leadMinutes}
                    onChange={(e) =>
                      setPreferences((p) =>
                        p ? { ...p, leadMinutes: Number(e.target.value) || 10 } : p
                      )
                    }
                    className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-slate-900 dark:text-slate-100"
                  >
                    {[5, 10, 15, 30].map((m) => (
                      <option key={m} value={m}>
                        {t('notifPanel.leadOption', { minutes: m })}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 space-y-2.5">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={preferences.quietHoursEnabled}
                    onChange={(e) =>
                      setPreferences((p) =>
                        p ? { ...p, quietHoursEnabled: e.target.checked } : p
                      )
                    }
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span>{t('notifPanel.quietHoursLabel')}</span>
                </label>

                {preferences.quietHoursEnabled && (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        {t('notifPanel.quietStartLabel')}
                      </label>
                      <input
                        type="time"
                        value={preferences.quietHoursStart}
                        onChange={(e) =>
                          setPreferences((p) =>
                            p ? { ...p, quietHoursStart: e.target.value } : p
                          )
                        }
                        className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        {t('notifPanel.quietEndLabel')}
                      </label>
                      <input
                        type="time"
                        value={preferences.quietHoursEnd}
                        onChange={(e) =>
                          setPreferences((p) =>
                            p ? { ...p, quietHoursEnd: e.target.value } : p
                          )
                        }
                        className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 space-y-2.5">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={preferences.retryEnabled !== false}
                    onChange={(e) =>
                      setPreferences((p) => (p ? { ...p, retryEnabled: e.target.checked } : p))
                    }
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span>{t('notifPanel.retryOnDismissLabel')}</span>
                </label>

                {preferences.retryEnabled !== false && (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        {t('notifPanel.retryIntervalLabel')}
                      </label>
                      <select
                        value={preferences.retryIntervalSeconds ?? 60}
                        onChange={(e) =>
                          setPreferences((p) =>
                            p ? { ...p, retryIntervalSeconds: Number(e.target.value) || 60 } : p
                          )
                        }
                        className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                      >
                        {[30, 60, 120, 180].map((sec) => (
                          <option key={sec} value={sec}>
                            {t('notifPanel.secondsOption', { sec })}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        {t('notifPanel.maxRetryCapLabel')}
                      </label>
                      <select
                        value={preferences.maxRetryAttempts ?? 3}
                        onChange={(e) =>
                          setPreferences((p) =>
                            p
                              ? { ...p, maxRetryAttempts: Math.max(0, Math.min(5, Number(e.target.value))) }
                              : p
                          )
                        }
                        className="w-full font-mono text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                      >
                        {[0, 1, 2, 3, 4, 5].map((cap) => (
                          <option key={cap} value={cap}>
                            {cap === 0
                              ? t('notifPanel.retryZeroOption')
                              : t('notifPanel.retryCountOption', {
                                  cap,
                                  plural: cap === 1 ? '' : t('notifPanel.retryPluralS'),
                                })}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {t('notifPanel.retryDesc')}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(Object.keys(NOTIFICATION_TYPE_KEYS) as NotificationType[]).map((typeKey) => (
                  <label
                    key={typeKey}
                    className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={preferences.enabledTypes[typeKey] !== false}
                      onChange={(e) =>
                        setPreferences((p) =>
                          p
                            ? {
                                ...p,
                                enabledTypes: {
                                  ...p.enabledTypes,
                                  [typeKey]: e.target.checked,
                                },
                              }
                            : p
                        )
                      }
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    <span>{t(NOTIFICATION_TYPE_KEYS[typeKey])}</span>
                  </label>
                ))}
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={savingPrefs}
                  className="px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  {savingPrefs ? t('app.saving') : t('notifPanel.saveRulesBtn')}
                </button>
              </div>
            </form>
          )}
        </div>

        {/* Right: Server Queue & Delivery History */}
        <div className="lg:col-span-6 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-slate-500" />
              <span>
                {t('notifPanel.queueTitle')} (
                <span className="font-mono tabular-nums">{history.length}</span>)
              </span>
            </h3>
            <span className="text-[11px] text-slate-400">
              {t('notifPanel.suppressedHint')}
            </span>
          </div>

          {history.length === 0 ? (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
              {t('notifPanel.queueEmpty')}
            </div>
          ) : (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 divide-y divide-slate-200 dark:divide-slate-800 max-h-[420px] overflow-y-auto">
              {history.slice(0, 30).map((item) => (
                <div key={item.id} className="px-3.5 py-2.5 space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                      {item.title}
                    </span>
                    <span
                      className={`text-[11px] font-mono shrink-0 ${
                        item.status === 'sent'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : item.status === 'scheduled'
                          ? 'text-blue-700 dark:text-blue-400'
                          : item.status === 'snoozed'
                          ? 'text-amber-700 dark:text-amber-400'
                          : item.status === 'failed'
                          ? 'text-red-700 dark:text-red-400'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {t(`notifPanel.status.${item.status}` as TranslationKey)}
                    </span>
                  </div>
                  <p className="text-slate-600 dark:text-slate-300">{item.body}</p>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-slate-400">
                    <span>
                      {item.dayDate} · {formatTime12h(item.scheduledTime)}
                    </span>
                    <span>·</span>
                    <span>{t(NOTIFICATION_TYPE_KEYS[item.type] || 'notifPanel.type.task_starting')}</span>
                    {item.retryAttempt !== undefined && item.retryAttempt > 0 && (
                      <>
                        <span>·</span>
                        <span className="text-slate-600 dark:text-slate-300">
                          {t('notifPanel.retryNumBadge', { num: item.retryAttempt })}
                        </span>
                      </>
                    )}
                    {item.dismissalCount !== undefined && item.dismissalCount > 0 && (
                      <>
                        <span>·</span>
                        <span>
                          {t('notifPanel.dismissedCountBadge', { count: item.dismissalCount })}
                        </span>
                      </>
                    )}
                    {item.actionTaken && (
                      <>
                        <span>·</span>
                        <span className="text-blue-600 dark:text-blue-400">
                          {t('notifPanel.actionBadge', { action: item.actionTaken })}
                        </span>
                      </>
                    )}
                    {(item.suppressedReason || item.lastError) && (
                      <>
                        <span>·</span>
                        <span className="text-amber-600 dark:text-amber-400 font-sans">
                          {item.suppressedReason || item.lastError}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            <p className="font-semibold text-slate-700 dark:text-slate-300">
              {t('notifPanel.platformTitle')}
            </p>
            <p>
              <strong className="text-slate-700 dark:text-slate-300">
                {t('notifPanel.platformDesktopLabel')}
              </strong>{' '}
              {t('notifPanel.platformDesktopDesc')}
            </p>
            <p>
              <strong className="text-slate-700 dark:text-slate-300">
                {t('notifPanel.platformAndroidLabel')}
              </strong>{' '}
              {t('notifPanel.platformAndroidDesc')}
            </p>
            <p>
              <strong className="text-slate-700 dark:text-slate-300">
                {t('notifPanel.platformIosLabel')}
              </strong>{' '}
              {t('notifPanel.platformIosDesc')}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
