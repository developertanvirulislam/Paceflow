import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Compass,
  Edit3,
  History,
  Info,
  Loader2,
  MapPin,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Smartphone,
  Trash2,
} from 'lucide-react';
import {
  formatPlaceAlarmRuleSummary,
  type LocationPermissionState,
  type PlaceAlarm,
  type PlaceAlarmEvent,
  type PlatformGeofenceCapability,
} from '../../shared/placeAlarm';
import { getPermissionGuidanceCopy } from '../services/geofencePlatform';
import type { DailyTask } from '../types';

interface PlaceAlarmsViewProps {
  placeAlarms: PlaceAlarm[];
  placeAlarmEvents: PlaceAlarmEvent[];
  tasks: DailyTask[];
  capability: PlatformGeofenceCapability;
  permissionState: LocationPermissionState;
  foregroundWatchEnabled: boolean;
  isMonitoring: boolean;
  checkingNow: boolean;
  lastCheckTimeIso: string | null;
  lastAccuracyMeters: number | null;
  monitorError: string | null;
  onCreateNew: () => void;
  onEditAlarm: (alarm: PlaceAlarm) => void;
  onToggleActive: (alarmId: string, active: boolean) => Promise<void>;
  onDeleteAlarm: (alarmId: string) => Promise<void>;
  onOpenTask: (task: DailyTask) => void;
  onToggleForegroundWatch: (enabled: boolean) => Promise<void>;
  onCheckLocationNow: () => Promise<unknown>;
  onGrantLocationPermission: () => Promise<unknown>;
  onRefreshPermissionState: () => Promise<unknown>;
}

type PlaceSubTab = 'active' | 'paused' | 'history' | 'platform';

export function PlaceAlarmsView({
  placeAlarms,
  placeAlarmEvents,
  tasks,
  capability,
  permissionState,
  foregroundWatchEnabled,
  isMonitoring,
  checkingNow,
  lastCheckTimeIso,
  lastAccuracyMeters,
  monitorError,
  onCreateNew,
  onEditAlarm,
  onToggleActive,
  onDeleteAlarm,
  onOpenTask,
  onToggleForegroundWatch,
  onCheckLocationNow,
  onGrantLocationPermission,
  onRefreshPermissionState,
}: PlaceAlarmsViewProps) {
  const [subTab, setSubTab] = useState<PlaceSubTab>('active');
  const [searchTerm, setSearchTerm] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const activeAlarms = useMemo(() => placeAlarms.filter((a) => a.active), [placeAlarms]);
  const pausedAlarms = useMemo(() => placeAlarms.filter((a) => !a.active), [placeAlarms]);

  const filteredList = useMemo(() => {
    const base = subTab === 'paused' ? pausedAlarms : activeAlarms;
    const q = searchTerm.trim().toLowerCase();
    if (!q) return base;
    return base.filter((a) => {
      const linked = a.linkedTaskId ? taskMap.get(a.linkedTaskId) : undefined;
      return (
        a.title.toLowerCase().includes(q) ||
        a.locationName.toLowerCase().includes(q) ||
        (a.formattedAddress || '').toLowerCase().includes(q) ||
        (linked?.title || '').toLowerCase().includes(q)
      );
    });
  }, [subTab, activeAlarms, pausedAlarms, searchTerm, taskMap]);

  const groupedByLocation = useMemo(() => {
    const groups = new Map<string, PlaceAlarm[]>();
    for (const alarm of filteredList) {
      const key = alarm.locationName.trim() || 'Saved Place';
      const arr = groups.get(key) ?? [];
      arr.push(alarm);
      groups.set(key, arr);
    }
    return Array.from(groups.entries());
  }, [filteredList]);

  const permissionCopy = getPermissionGuidanceCopy(permissionState);

  const badgeToneClasses: Record<typeof permissionCopy.tone, string> = {
    emerald:
      'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-200 dark:border-emerald-800',
    amber:
      'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-200 dark:border-amber-800',
    rose: 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/40 dark:text-rose-200 dark:border-rose-800',
    slate:
      'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  };

  return (
    <div className="space-y-5">
      {/* Header & Primary Controls */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <MapPin className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100">
                Place Alarms
              </h2>
              <span
                className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${
                  badgeToneClasses[permissionCopy.tone]
                }`}
              >
                {permissionCopy.label}
              </span>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400 max-w-2xl">
              Location-based reminders linked directly to your PaceFlow tasks. Trigger on entry, exit, or selected days without duplicate tasks.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void onCheckLocationNow()}
              disabled={checkingNow}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-60"
            >
              {checkingNow ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Compass className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              )}
              Check Location Now
            </button>

            <button
              type="button"
              onClick={() => void onToggleForegroundWatch(!foregroundWatchEnabled)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold transition-colors ${
                foregroundWatchEnabled
                  ? 'bg-emerald-600 border-emerald-600 text-white hover:bg-emerald-700'
                  : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50'
              }`}
            >
              {foregroundWatchEnabled ? (
                <PauseCircle className="w-3.5 h-3.5" />
              ) : (
                <PlayCircle className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              )}
              {foregroundWatchEnabled
                ? isMonitoring
                  ? 'Foreground Monitor Active'
                  : 'Foreground Monitor On'
                : 'Enable Foreground Monitor'}
            </button>

            <button
              type="button"
              onClick={onCreateNew}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
            >
              <Plus className="w-4 h-4" />
              New Place Alarm
            </button>
          </div>
        </div>

        {/* Honest Platform Capability Notice */}
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
          <div className="flex items-start gap-2">
            <Info className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
            <span>{capability.honestSummary}</span>
          </div>
          {lastCheckTimeIso && (
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 shrink-0">
              Last check: {new Date(lastCheckTimeIso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              {lastAccuracyMeters !== null ? ` (±${lastAccuracyMeters}m)` : ''}
            </span>
          )}
        </div>

        {monitorError && (
          <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{monitorError}</span>
          </div>
        )}

        {/* Sub-navigation */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-100 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { id: 'active' as const, label: `Active (${activeAlarms.length})`, icon: Bell },
              { id: 'paused' as const, label: `Paused (${pausedAlarms.length})`, icon: PauseCircle },
              { id: 'history' as const, label: `Event History (${placeAlarmEvents.length})`, icon: History },
              { id: 'platform' as const, label: 'Permissions & Platform', icon: Shield },
            ].map((tab) => {
              const Icon = tab.icon;
              const isSelected = subTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                    isSelected
                      ? 'bg-indigo-600 border-indigo-600 text-white'
                      : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {tab.label}
                </button>
              );
            })}
          </div>

          {(subTab === 'active' || subTab === 'paused') && (
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Filter by place or task..."
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>
          )}
        </div>
      </div>

      {/* Active / Paused Place Alarms grouped by location */}
      {(subTab === 'active' || subTab === 'paused') && (
        <div className="space-y-4">
          {groupedByLocation.length === 0 ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-8 text-center space-y-2.5">
              <MapPin className="w-8 h-8 text-slate-300 dark:text-slate-600 mx-auto" />
              <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                {subTab === 'active'
                  ? 'No active Place Alarms yet.'
                  : 'No paused or completed Place Alarms.'}
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Pin an office, fabric market, campus, library, or home zone so PaceFlow surfaces the right task the moment you arrive or leave.
              </p>
              {subTab === 'active' && (
                <button
                  type="button"
                  onClick={onCreateNew}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
                >
                  <Plus className="w-4 h-4" />
                  Create First Place Alarm
                </button>
              )}
            </div>
          ) : (
            groupedByLocation.map(([locationLabel, alarms]) => (
              <div
                key={locationLabel}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden"
              >
                <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <MapPin className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                    <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                      {locationLabel}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                      {alarms.length}
                    </span>
                  </div>
                  {alarms[0]?.formattedAddress && (
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-xs sm:max-w-md">
                      {alarms[0].formattedAddress}
                    </span>
                  )}
                </div>

                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                  {alarms.map((alarm) => {
                    const linkedTask = alarm.linkedTaskId
                      ? taskMap.get(alarm.linkedTaskId)
                      : undefined;
                    const displayTitle = linkedTask?.title || alarm.title;
                    const snoozedActive =
                      alarm.snoozedUntilIso && Date.parse(alarm.snoozedUntilIso) > Date.now();
                    const isConfirmingDelete = confirmDeleteId === alarm.id;

                    return (
                      <div
                        key={alarm.id}
                        className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                              {displayTitle}
                            </span>
                            <span className="px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[11px] font-medium text-slate-700 dark:text-slate-300">
                              {formatPlaceAlarmRuleSummary(alarm)}
                            </span>
                            {snoozedActive && (
                              <span className="px-2 py-0.5 rounded-md border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                                Snoozed until{' '}
                                {new Date(alarm.snoozedUntilIso!).toLocaleTimeString([], {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </span>
                            )}
                            {linkedTask && (
                              <button
                                type="button"
                                onClick={() => onOpenTask(linkedTask)}
                                className="px-2 py-0.5 rounded-md border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/40 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 hover:underline"
                              >
                                {linkedTask.isDone ? 'Linked Task (Done)' : 'Open Linked Task'}
                              </button>
                            )}
                          </div>

                          {alarm.description && (
                            <p className="text-xs text-slate-600 dark:text-slate-400">
                              {alarm.description}
                            </p>
                          )}

                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            Status: {alarm.lastPresenceState || 'unknown'}
                            {alarm.lastTriggeredAtIso
                              ? ` · Last triggered ${new Date(alarm.lastTriggeredAtIso).toLocaleString()}`
                              : ''}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => void onToggleActive(alarm.id, !alarm.active)}
                            className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                          >
                            {alarm.active ? 'Pause' : 'Resume'}
                          </button>
                          <button
                            type="button"
                            onClick={() => onEditAlarm(alarm)}
                            className="p-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                            title="Edit Place Alarm"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          {!isConfirmingDelete ? (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(alarm.id)}
                              className="p-1.5 rounded-lg border border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                              title="Delete Place Alarm"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          ) : (
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={async () => {
                                  await onDeleteAlarm(alarm.id);
                                  setConfirmDeleteId(null);
                                }}
                                className="px-2 py-1 rounded bg-rose-600 text-white text-[11px] font-semibold hover:bg-rose-700"
                              >
                                Delete
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-[11px]"
                              >
                                Cancel
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Event History (no raw GPS breadcrumb trails) */}
      {subTab === 'history' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          {placeAlarmEvents.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
              No Place Alarm trigger events recorded yet. Only actual geofence entry/exit transitions are logged (never continuous GPS trails).
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {placeAlarmEvents.map((ev) => (
                <div key={ev.id} className="px-4 py-3 flex items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                          ev.transition === 'ENTER'
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200'
                            : 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-200'
                        }`}
                      >
                        {ev.transition}
                      </span>
                      <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                        {ev.alarmTitle}
                      </span>
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        at {ev.locationName}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      {new Date(ev.occurredAtIso).toLocaleString()} · ~{ev.distanceMeters}m from center (±{ev.accuracyMeters}m)
                    </div>
                  </div>
                  {ev.deliveredPush && (
                    <span className="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
                      Notified
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Permissions & Native Platform Architecture Tab */}
      {subTab === 'platform' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Shield className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Location Permission Status
                </h3>
              </div>
              <button
                type="button"
                onClick={() => void onRefreshPermissionState()}
                className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
              >
                <RefreshCw className="w-3 h-3" />
                Refresh
              </button>
            </div>

            <div className={`rounded-lg border p-3 ${badgeToneClasses[permissionCopy.tone]}`}>
              <div className="text-xs font-bold">{permissionCopy.label}</div>
              <p className="text-xs mt-1 opacity-90">{permissionCopy.description}</p>
            </div>

            {permissionCopy.recoverySteps && (
              <ul className="space-y-1.5 text-xs text-slate-600 dark:text-slate-300 list-disc pl-4">
                {permissionCopy.recoverySteps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ul>
            )}

            <div className="pt-1 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void onGrantLocationPermission()}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                {permissionState === 'granted_while_using' || permissionState === 'granted_always'
                  ? 'Test Location Access'
                  : 'Grant Location Access'}
              </button>
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
            <div className="flex items-center gap-2">
              <Smartphone className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Web PWA vs Native Background Geofencing
              </h3>
            </div>
            <div className="space-y-2 text-xs text-slate-600 dark:text-slate-300">
              <p>
                <strong>Current Runtime:</strong>{' '}
                {capability.runtime === 'web_pwa'
                  ? 'Web PWA (Browser Geolocation + Web Push)'
                  : capability.runtime}
              </p>
              <p>
                <strong>Closed-app background geofencing:</strong>{' '}
                {capability.supportsClosedAppBackgroundGeofencing ? 'Supported' : 'Not supported by browsers'}
              </p>
              <p>
                Browsers restrict <code className="font-mono text-[11px]">navigator.geolocation</code> to active foreground sessions. For reliable closed-app geofencing on mobile phones, PaceFlow includes a native bridge adapter (<code className="font-mono text-[11px]">CapacitorPlaceGeofenceBridge</code>) targeting:
              </p>
              <ul className="list-disc pl-4 space-y-1">
                <li>
                  <strong>iOS Native:</strong> CoreLocation <code className="font-mono text-[11px]">CLCircularRegion</code> (up to 20 hardware regions with &ldquo;Always&rdquo; location permission).
                </li>
                <li>
                  <strong>Android Native:</strong> Google Play Services <code className="font-mono text-[11px]">GeofencingClient</code> + <code className="font-mono text-[11px]">WorkManager</code> (<code className="font-mono text-[11px]">ACCESS_BACKGROUND_LOCATION</code>).
                </li>
              </ul>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Privacy guarantee: PaceFlow never records raw GPS movement trails or location breadcrumbs—only transition events when an alarm triggers, and deleting an alarm removes all associated event records.
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
