import { auth } from '../firebase';
import {
  ApiClientError,
  type ApiRequestOptions,
  type CompareDistributionResponse,
  createApiClient,
  type DistributeWorkloadParams,
  type DistributeWorkloadResponse,
  type DistributionComparisonMetrics,
  executeCreatePlaceAlarm,
  executeDeletePlaceAlarm,
  executeEvaluatePlaceAlarms,
  executeFetchAIProvidersCatalog,
  executeFetchNotificationHistory,
  executeFetchNotificationPreferences,
  executeFetchPlaceAlarmCapabilities,
  executeFetchPushSubscriptions,
  executeFetchVapidPublicKey,
  executeListPlaceAlarms,
  executeNotificationRescheduleAction,
  executeNotificationSnoozeAction,
  executeNotificationStartAction,
  executePlaceAlarmCompleteAction,
  executePlaceAlarmGeocode,
  executePlaceAlarmReverseGeocode,
  executePlaceAlarmSnoozeAction,
  executePlaceAlarmStartAction,
  executeProposeMoveNextDay,
  executeProposeScheduleRevision,
  executeRegisterPushSubscription,
  executeRemovePushSubscription,
  executeSaveNotificationPreferences,
  executeSendTestPushNotification,
  executeSyncNotificationQueue,
  executeTestAIProviderConnection,
  executeUpdatePlaceAlarm,
  executeValidateCustomWorkload,
  executeValidateScheduleSlot,
  executeValidateSwitchWithBacklog,
  executeValidateTaskSwap,
  looksLikeHtmlResponse,
  type CreatePlaceAlarmPayload,
  type PlaceAlarmCapabilitiesResponse,
  type ProposeScheduleRevisionParams,
  sanitizeDiagnosticText,
  type ValidateSlotParams,
  type VapidPublicKeyResponse,
} from './apiClientCore';
import type { NotificationPreferences, SelectableAIProvider } from '../types';

const AUTH_TOKEN_TIMEOUT_MS = 8000;

const defaultApiClient = createApiClient({
  getAuthToken: async () => {
    const user = auth.currentUser;
    if (!user) return null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        user.getIdToken(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Authentication token retrieval timed out.')),
            AUTH_TOKEN_TIMEOUT_MS
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
});

export function apiRequest<T>(url: string, options?: ApiRequestOptions): Promise<T> {
  return defaultApiClient.request<T>(url, options);
}

export function fetchAIProvidersCatalog(options?: { discover?: boolean; refresh?: boolean }) {
  return executeFetchAIProvidersCatalog(defaultApiClient, options);
}

export function testAIProviderConnection(params: {
  provider: SelectableAIProvider;
  model?: string;
}) {
  return executeTestAIProviderConnection(defaultApiClient, params);
}

export function proposeScheduleRevision(params: ProposeScheduleRevisionParams) {
  return executeProposeScheduleRevision(defaultApiClient, params);
}

export function validateScheduleSlot(params: ValidateSlotParams) {
  return executeValidateScheduleSlot(defaultApiClient, params);
}

export function fetchVapidPublicKey() {
  return executeFetchVapidPublicKey(defaultApiClient);
}

export function fetchPushSubscriptions() {
  return executeFetchPushSubscriptions(defaultApiClient);
}

export function registerPushSubscription(params: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  deviceLabel?: string;
  userAgent?: string;
}) {
  return executeRegisterPushSubscription(defaultApiClient, params);
}

export function removePushSubscription(subscriptionId: string) {
  return executeRemovePushSubscription(defaultApiClient, subscriptionId);
}

export function fetchNotificationPreferences() {
  return executeFetchNotificationPreferences(defaultApiClient);
}

export function saveNotificationPreferences(
  prefs: Partial<Omit<NotificationPreferences, 'ownerId' | 'updatedAtIso'>>
) {
  return executeSaveNotificationPreferences(defaultApiClient, prefs);
}

export function syncNotificationQueue(
  params: Parameters<typeof executeSyncNotificationQueue>[1]
) {
  return executeSyncNotificationQueue(defaultApiClient, params);
}

export function fetchNotificationHistory() {
  return executeFetchNotificationHistory(defaultApiClient);
}

export function sendTestPushNotification() {
  return executeSendTestPushNotification(defaultApiClient);
}

export function triggerNotificationStartAction(taskId: string, notificationId?: string) {
  return executeNotificationStartAction(defaultApiClient, { taskId, notificationId });
}

export function triggerNotificationSnoozeAction(
  taskId: string,
  notificationId?: string,
  minutes?: number
) {
  return executeNotificationSnoozeAction(defaultApiClient, { taskId, notificationId, minutes });
}

export function triggerNotificationRescheduleAction(
  params: Parameters<typeof executeNotificationRescheduleAction>[1]
) {
  return executeNotificationRescheduleAction(defaultApiClient, params);
}

export function validateCustomWorkload(params: Record<string, unknown>) {
  return executeValidateCustomWorkload(defaultApiClient, params);
}

export function proposeMoveNextDay(params: Record<string, unknown>) {
  return executeProposeMoveNextDay(defaultApiClient, params);
}

export function validateTaskSwap(params: Record<string, unknown>) {
  return executeValidateTaskSwap(defaultApiClient, params);
}

export function validateSwitchWithBacklog(params: Record<string, unknown>) {
  return executeValidateSwitchWithBacklog(defaultApiClient, params);
}

export function fetchPlaceAlarmCapabilities() {
  return executeFetchPlaceAlarmCapabilities(defaultApiClient);
}

export function listPlaceAlarmsFromServer() {
  return executeListPlaceAlarms(defaultApiClient);
}

export function createPlaceAlarmOnServer(payload: CreatePlaceAlarmPayload) {
  return executeCreatePlaceAlarm(defaultApiClient, payload);
}

export function updatePlaceAlarmOnServer(
  alarmId: string,
  patch: Partial<CreatePlaceAlarmPayload>
) {
  return executeUpdatePlaceAlarm(defaultApiClient, alarmId, patch);
}

export function deletePlaceAlarmOnServer(alarmId: string) {
  return executeDeletePlaceAlarm(defaultApiClient, alarmId);
}

export function evaluatePlaceAlarmsOnServer(params: Parameters<typeof executeEvaluatePlaceAlarms>[1]) {
  return executeEvaluatePlaceAlarms(defaultApiClient, params);
}

export function triggerPlaceAlarmStartAction(params: {
  alarmId: string;
  taskId?: string;
  eventId?: string;
}) {
  return executePlaceAlarmStartAction(defaultApiClient, params);
}

export function triggerPlaceAlarmCompleteAction(params: {
  alarmId: string;
  taskId?: string;
  eventId?: string;
  confirmed: boolean;
}) {
  return executePlaceAlarmCompleteAction(defaultApiClient, params);
}

export function triggerPlaceAlarmSnoozeAction(params: {
  alarmId: string;
  minutes: number;
  eventId?: string;
}) {
  return executePlaceAlarmSnoozeAction(defaultApiClient, params);
}

export function geocodePlaceAddress(address: string, regionCode = 'BD') {
  return executePlaceAlarmGeocode(defaultApiClient, address, regionCode);
}

export function reverseGeocodePlaceCoords(lat: number, lng: number) {
  return executePlaceAlarmReverseGeocode(defaultApiClient, lat, lng);
}

export {
  ApiClientError,
  createApiClient,
  looksLikeHtmlResponse,
  sanitizeDiagnosticText,
};
export type {
  ApiRequestOptions,
  CompareDistributionResponse,
  CreatePlaceAlarmPayload,
  DistributeWorkloadParams,
  DistributeWorkloadResponse,
  DistributionComparisonMetrics,
  PlaceAlarmCapabilitiesResponse,
  ProposeScheduleRevisionParams,
  ValidateSlotParams,
  VapidPublicKeyResponse,
};
