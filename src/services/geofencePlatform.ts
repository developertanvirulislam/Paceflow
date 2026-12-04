import type {
  LocationPermissionState,
  PlaceAlarm,
  PlatformGeofenceCapability,
  PlatformGeofenceRuntime,
} from '../../shared/placeAlarm';

export interface CapacitorPlaceGeofenceBridge {
  runtime: 'capacitor_ios' | 'capacitor_android';
  requestAlwaysLocationPermission(): Promise<LocationPermissionState>;
  registerCircularGeofences(alarms: PlaceAlarm[]): Promise<{ registeredCount: number }>;
  unregisterGeofence(alarmId: string): Promise<void>;
  getNativePlatformNote(): string;
}

declare global {
  interface Window {
    Capacitor?: {
      getPlatform?: () => string;
      Plugins?: {
        PaceFlowGeofence?: Partial<CapacitorPlaceGeofenceBridge>;
      };
    };
  }
}

export function detectPlatformGeofenceCapability(): PlatformGeofenceCapability {
  if (typeof window !== 'undefined' && window.Capacitor?.getPlatform) {
    const plat = window.Capacitor.getPlatform();
    if (plat === 'ios') {
      return {
        runtime: 'capacitor_ios',
        supportsForegroundWatch: true,
        supportsClosedAppBackgroundGeofencing: Boolean(window.Capacitor.Plugins?.PaceFlowGeofence),
        supportsManualCheckIn: true,
        requiresNativeLocationPlugin: true,
        maxRecommendedGeofences: 20, // iOS CoreLocation CLCircularRegion hard limit per app
        honestSummary: window.Capacitor.Plugins?.PaceFlowGeofence
          ? 'Native iOS bridge detected (CoreLocation CLCircularRegion supports background geofencing with Always permission, up to 20 active regions).'
          : 'iOS Capacitor shell detected without a native CoreLocation geofence plugin installed. Foreground monitoring and manual check-in remain available.',
      };
    }
    if (plat === 'android') {
      return {
        runtime: 'capacitor_android',
        supportsForegroundWatch: true,
        supportsClosedAppBackgroundGeofencing: Boolean(window.Capacitor.Plugins?.PaceFlowGeofence),
        supportsManualCheckIn: true,
        requiresNativeLocationPlugin: true,
        maxRecommendedGeofences: 100, // Android GeofencingClient per-app limit
        honestSummary: window.Capacitor.Plugins?.PaceFlowGeofence
          ? 'Native Android bridge detected (Google Play Services GeofencingClient + WorkManager supports background geofencing with ACCESS_BACKGROUND_LOCATION).'
          : 'Android Capacitor shell detected without a native GeofencingClient plugin installed. Foreground monitoring and manual check-in remain available.',
      };
    }
  }

  return {
    runtime: 'web_pwa' satisfies PlatformGeofenceRuntime,
    supportsForegroundWatch:
      typeof navigator !== 'undefined' && 'geolocation' in navigator,
    supportsClosedAppBackgroundGeofencing: false,
    supportsManualCheckIn:
      typeof navigator !== 'undefined' && 'geolocation' in navigator,
    requiresNativeLocationPlugin: true,
    maxRecommendedGeofences: 50,
    honestSummary:
      'Running as a Web PWA: browser security prevents continuous GPS geofencing when the app is closed or suspended. Place Alarms work reliably while PaceFlow is open via Foreground Monitoring or Manual Location Check-In, and deliver alerts via Web Push. Closed-app background geofencing requires a native wrapper (Capacitor + iOS CLCircularRegion / Android GeofencingClient).',
  };
}

export async function queryLocationPermissionState(): Promise<LocationPermissionState> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return 'not_requested';
  }
  if (!('geolocation' in navigator)) {
    return 'location_services_disabled';
  }

  try {
    if ('permissions' in navigator && typeof navigator.permissions?.query === 'function') {
      const status = await navigator.permissions.query({
        name: 'geolocation' as PermissionName,
      });
      if (status.state === 'granted') {
        // Web browsers only grant While-Using foreground permission (never Always-on background)
        return 'granted_while_using';
      }
      if (status.state === 'denied') {
        const prevDenied = window.localStorage.getItem('paceflow_geo_denied_count');
        return Number(prevDenied || 0) >= 2 ? 'permanently_denied' : 'denied';
      }
      return 'not_requested';
    }
  } catch {
    // Fallback below if browser restricts navigator.permissions.query
  }

  return 'not_requested';
}

export function mapGeolocationErrorToPermissionState(
  error: GeolocationPositionError
): LocationPermissionState {
  if (error.code === error.PERMISSION_DENIED) {
    if (typeof window !== 'undefined') {
      const nextCount = Number(window.localStorage.getItem('paceflow_geo_denied_count') || 0) + 1;
      window.localStorage.setItem('paceflow_geo_denied_count', String(nextCount));
      return nextCount >= 2 ? 'permanently_denied' : 'denied';
    }
    return 'denied';
  }
  if (error.code === error.POSITION_UNAVAILABLE) {
    return 'location_services_disabled';
  }
  return 'not_requested';
}

export function requestCurrentBrowserPosition(options?: PositionOptions): Promise<{
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  permissionState: LocationPermissionState;
}> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      reject({
        permissionState: 'location_services_disabled' as LocationPermissionState,
        message: 'Geolocation is not supported or is disabled in this browser.',
      });
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (typeof window !== 'undefined') {
          window.localStorage.removeItem('paceflow_geo_denied_count');
        }
        resolve({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracyMeters: Math.round(pos.coords.accuracy || 50),
          permissionState: 'granted_while_using',
        });
      },
      (err) => {
        const mapped = mapGeolocationErrorToPermissionState(err);
        reject({
          permissionState: mapped,
          message:
            mapped === 'location_services_disabled'
              ? 'Device Location Services appear turned off or unavailable.'
              : mapped === 'permanently_denied'
              ? 'Location access is blocked in browser site settings. Re-enable Location permission for this site to check in or use foreground monitoring.'
              : err.message || 'Location permission was declined.',
        });
      },
      {
        enableHighAccuracy: true,
        timeout: 12000,
        maximumAge: 15000,
        ...options,
      }
    );
  });
}

export function getPermissionGuidanceCopy(state: LocationPermissionState): {
  label: string;
  tone: 'emerald' | 'amber' | 'rose' | 'slate';
  description: string;
  recoverySteps?: string[];
} {
  switch (state) {
    case 'granted_always':
      return {
        label: 'Always Allowed (Native)',
        tone: 'emerald',
        description:
          'Background and foreground geofencing are permitted on this device.',
      };
    case 'granted_while_using':
      return {
        label: 'While Using App (Web PWA)',
        tone: 'emerald',
        description:
          'Foreground location monitoring and manual check-ins are ready while PaceFlow is open. Browsers do not allow closed-app background GPS tracking.',
      };
    case 'denied':
      return {
        label: 'Permission Denied',
        tone: 'amber',
        description:
          'Location access was declined. PaceFlow will never auto-prompt again until you explicitly choose Retry or enable it in your browser.',
        recoverySteps: [
          'Click "Grant Location Access" when you are ready to approve the browser prompt.',
          'Or manually pin locations on the map — no GPS access is required to create Place Alarms.',
        ],
      };
    case 'permanently_denied':
      return {
        label: 'Blocked in Browser Settings',
        tone: 'rose',
        description:
          'Browser site settings currently block location access for PaceFlow.',
        recoverySteps: [
          'Open your browser address bar Site Settings / Lock icon.',
          'Change Location from "Block" to "Allow".',
          'Reload PaceFlow or click "Refresh Permission Status".',
        ],
      };
    case 'location_services_disabled':
      return {
        label: 'Location Services Off',
        tone: 'rose',
        description:
          'Your device OS Location / GPS service is unavailable or turned off.',
        recoverySteps: [
          'Enable Location Services in your device or OS privacy settings.',
          'Ensure GPS / Wi-Fi positioning is active, then click "Check Status".',
        ],
      };
    default:
      return {
        label: 'Not Requested Yet',
        tone: 'slate',
        description:
          'PaceFlow only asks for location access when you opt in to foreground monitoring, tap Check Location Now, or tap Use Current Location on the map.',
      };
  }
}
