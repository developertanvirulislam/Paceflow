import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  APILoadingStatus,
  APIProvider,
  AdvancedMarker,
  Circle,
  Map as GoogleMap,
  Pin,
  useApiLoadingStatus,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import { Crosshair, Loader2, MapPin, Search, Sliders } from 'lucide-react';
import {
  clampRadiusMeters,
  isValidLatitude,
  isValidLongitude,
  PLACE_ALARM_LIMITS,
  RADIUS_PRESETS_METERS,
} from '../../shared/placeAlarm';
import { geocodePlaceAddress, reverseGeocodePlaceCoords } from '../services/apiClient';
import { requestCurrentBrowserPosition } from '../services/geofencePlatform';
import { useI18n } from '../i18n';

export interface SelectedPlaceLocation {
  latitude: number;
  longitude: number;
  radiusMeters: number;
  locationName: string;
  formattedAddress?: string;
  placeId?: string;
}

interface PlaceAlarmMapPickerProps {
  value: SelectedPlaceLocation;
  onChange: (next: SelectedPlaceLocation) => void;
  onQuotaExceeded?: () => void;
}

interface GooglePlacePredictionLike {
  placeId?: string;
  text?: { text?: string };
  mainText?: { text?: string };
  secondaryText?: { text?: string };
  toPlace: () => {
    id?: string;
    displayName?: string | null;
    formattedAddress?: string | null;
    location?: { lat: () => number; lng: () => number } | null;
    fetchFields: (opts: { fields: string[] }) => Promise<unknown>;
  };
}

interface GooglePlacesLibLike {
  AutocompleteSessionToken?: new () => unknown;
  AutocompleteSuggestion?: {
    fetchAutocompleteSuggestions: (request: {
      input: string;
      sessionToken?: unknown;
      includedRegionCodes?: string[];
    }) => Promise<{ suggestions?: Array<{ placePrediction?: GooglePlacePredictionLike }> }>;
  };
}

interface AutocompleteSuggestionItem {
  id: string;
  mainText: string;
  secondaryText: string;
  placePrediction?: GooglePlacePredictionLike;
  fallbackCoords?: { lat: number; lng: number; formattedAddress: string; placeId?: string };
}

const DEFAULT_DHAKA_CENTER = { lat: 23.8103, lng: 90.4125 };

function getZoomForRadius(radiusMeters: number): number {
  if (radiusMeters <= 120) return 17;
  if (radiusMeters <= 300) return 16;
  if (radiusMeters <= 700) return 15;
  if (radiusMeters <= 1500) return 14;
  if (radiusMeters <= 4000) return 13;
  return 11;
}

function MapCameraSync({
  center,
  radiusMeters,
}: {
  center: { lat: number; lng: number };
  radiusMeters: number;
}) {
  const map = useMap();
  const prevCenterRef = useRef<{ lat: number; lng: number } | null>(null);

  useEffect(() => {
    if (!map) return;
    const prev = prevCenterRef.current;
    const movedFar =
      !prev ||
      Math.abs(prev.lat - center.lat) > 0.0005 ||
      Math.abs(prev.lng - center.lng) > 0.0005;
    if (movedFar) {
      map.panTo(center);
      map.setZoom(getZoomForRadius(radiusMeters));
      prevCenterRef.current = center;
    }
  }, [map, center, radiusMeters]);

  return null;
}

function GooglePlacesSearchAndMap({
  value,
  onChange,
  onQuotaExceeded,
}: PlaceAlarmMapPickerProps) {
  const { t } = useI18n();
  const apiStatus = useApiLoadingStatus();
  const placesLib = useMapsLibrary('places') as unknown as GooglePlacesLibLike | null;

  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [suggestions, setSuggestions] = useState<AutocompleteSuggestionItem[]>([]);
  const [locatingGps, setLocatingGps] = useState(false);
  const [geoMessage, setGeoMessage] = useState<string | null>(null);
  const [customRadiusInput, setCustomRadiusInput] = useState(String(value.radiusMeters));

  const sessionTokenRef = useRef<unknown>(null);
  const debounceRef = useRef<number | null>(null);
  const valueRef = useRef(value);

  useEffect(() => {
    valueRef.current = value;
    setCustomRadiusInput(String(value.radiusMeters));
  }, [value]);

  useEffect(() => {
    if (apiStatus === APILoadingStatus.AUTH_FAILURE || apiStatus === APILoadingStatus.FAILED) {
      onQuotaExceeded?.();
    }
  }, [apiStatus, onQuotaExceeded]);

  const checkQuotaError = useCallback(
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      if (
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('OVER_QUERY_LIMIT') ||
        msg.includes('Quota')
      ) {
        onQuotaExceeded?.();
        window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
      }
    },
    [onQuotaExceeded]
  );

  const runReverseLookup = useCallback(
    async (lat: number, lng: number, preserveCustomName: boolean) => {
      try {
        const rev = await reverseGeocodePlaceCoords(lat, lng);
        const cur = valueRef.current;
        onChange({
          ...cur,
          latitude: lat,
          longitude: lng,
          formattedAddress: rev.formattedAddress || cur.formattedAddress,
          placeId: rev.placeId || cur.placeId,
          locationName:
            preserveCustomName && cur.locationName.trim()
              ? cur.locationName
              : rev.suggestedName || cur.locationName || t('mapPicker.defaultPinnedName'),
        });
      } catch {
        // Coordinates are already saved cleanly even if reverse geocode proxy is unavailable
      }
    },
    [onChange, t]
  );

  const fetchSuggestions = useCallback(
    async (inputText: string) => {
      const trimmed = inputText.trim();
      if (trimmed.length < 2) {
        setSuggestions([]);
        return;
      }

      setSearching(true);
      setGeoMessage(null);

      try {
        if (placesLib?.AutocompleteSuggestion) {
          if (!sessionTokenRef.current && placesLib.AutocompleteSessionToken) {
            sessionTokenRef.current = new placesLib.AutocompleteSessionToken();
          }

          const request = {
            input: trimmed,
            ...(sessionTokenRef.current ? { sessionToken: sessionTokenRef.current } : {}),
            includedRegionCodes: ['BD'],
          };

          const { suggestions: rawSuggestions } =
            await placesLib.AutocompleteSuggestion.fetchAutocompleteSuggestions(request);

          const mapped: AutocompleteSuggestionItem[] = (rawSuggestions ?? [])
            .filter((s): s is { placePrediction: GooglePlacePredictionLike } => Boolean(s.placePrediction))
            .slice(0, 6)
            .map((s, idx) => {
              const pred = s.placePrediction;
              return {
                id: pred.placeId || `sug_${idx}`,
                mainText: pred.mainText?.text || pred.text?.text || trimmed,
                secondaryText: pred.secondaryText?.text || '',
                placePrediction: pred,
              };
            });

          setSuggestions(mapped);
          setSearching(false);
          return;
        }
      } catch (err) {
        checkQuotaError(err);
      }

      // Server Geocoding v4 fallback if Places JS library isn't ready
      try {
        const res = await geocodePlaceAddress(trimmed, 'BD');
        setSuggestions(
          res.results.map((r, idx) => ({
            id: r.placeId || `geo_${idx}`,
            mainText: r.formattedAddress.split(',')[0] || r.formattedAddress,
            secondaryText: r.formattedAddress,
            fallbackCoords: {
              lat: r.latitude,
              lng: r.longitude,
              formattedAddress: r.formattedAddress,
              placeId: r.placeId,
            },
          }))
        );
      } catch (err) {
        checkQuotaError(err);
        setGeoMessage(t('mapPicker.errSearchPlaces'));
      } finally {
        setSearching(false);
      }
    },
    [placesLib, checkQuotaError, t]
  );

  const handleSearchInputChange = (nextText: string) => {
    setSearchQuery(nextText);
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      void fetchSuggestions(nextText);
    }, 320);
  };

  const handleSelectSuggestion = async (item: AutocompleteSuggestionItem) => {
    setSuggestions([]);
    setGeoMessage(null);
    setSearching(true);

    try {
      if (item.placePrediction) {
        const place = item.placePrediction.toPlace();
        await place.fetchFields({
          fields: ['displayName', 'formattedAddress', 'location', 'id'],
        });
        // Reset session token immediately after fetchFields completes
        sessionTokenRef.current = null;

        if (place.location) {
          const lat = place.location.lat();
          const lng = place.location.lng();
          const chosenName = (place.displayName || item.mainText || value.locationName).slice(
            0,
            PLACE_ALARM_LIMITS.LOCATION_NAME_MAX
          );
          onChange({
            ...value,
            latitude: lat,
            longitude: lng,
            locationName: chosenName,
            formattedAddress: (place.formattedAddress || item.secondaryText || '').slice(
              0,
              PLACE_ALARM_LIMITS.FORMATTED_ADDRESS_MAX
            ),
            placeId: (place.id || '').slice(0, 200),
          });
          setSearchQuery(place.formattedAddress || chosenName);
        }
      } else if (item.fallbackCoords) {
        onChange({
          ...value,
          latitude: item.fallbackCoords.lat,
          longitude: item.fallbackCoords.lng,
          locationName: item.mainText.slice(0, PLACE_ALARM_LIMITS.LOCATION_NAME_MAX),
          formattedAddress: item.fallbackCoords.formattedAddress.slice(
            0,
            PLACE_ALARM_LIMITS.FORMATTED_ADDRESS_MAX
          ),
          placeId: (item.fallbackCoords.placeId || '').slice(0, 200),
        });
        setSearchQuery(item.fallbackCoords.formattedAddress);
      }
    } catch (err) {
      checkQuotaError(err);
      setGeoMessage(t('mapPicker.errPlaceDetails'));
    } finally {
      setSearching(false);
    }
  };

  const handleUseCurrentLocation = async () => {
    setLocatingGps(true);
    setGeoMessage(null);
    try {
      const pos = await requestCurrentBrowserPosition();
      const preserveCustomName = Boolean(value.locationName.trim());
      onChange({
        ...value,
        latitude: pos.latitude,
        longitude: pos.longitude,
      });
      await runReverseLookup(pos.latitude, pos.longitude, preserveCustomName);
    } catch (err: unknown) {
      const msg = (err as { message?: string })?.message;
      setGeoMessage(msg || t('mapPicker.errGps'));
    } finally {
      setLocatingGps(false);
    }
  };

  const center = {
    lat: isValidLatitude(value.latitude) ? value.latitude : DEFAULT_DHAKA_CENTER.lat,
    lng: isValidLongitude(value.longitude) ? value.longitude : DEFAULT_DHAKA_CENTER.lng,
  };

  return (
    <div className="space-y-3">
      {/* Search + Use Current Location Bar */}
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => handleSearchInputChange(e.target.value)}
            placeholder={t('mapPicker.searchPlaceholder')}
            className="w-full pl-9 pr-9 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          {searching && (
            <Loader2 className="w-4 h-4 text-indigo-500 animate-spin absolute right-3 top-1/2 -translate-y-1/2" />
          )}

          {suggestions.length > 0 && (
            <div className="absolute z-30 left-0 right-0 mt-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg max-h-60 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {suggestions.map((sug) => (
                <button
                  key={sug.id}
                  type="button"
                  onClick={() => void handleSelectSuggestion(sug)}
                  className="w-full text-left px-3 py-2.5 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 transition-colors flex items-start gap-2.5"
                >
                  <MapPin className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                      {sug.mainText}
                    </div>
                    {sug.secondaryText && (
                      <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {sug.secondaryText}
                      </div>
                    )}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => void handleUseCurrentLocation()}
          disabled={locatingGps}
          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors disabled:opacity-60 shrink-0"
        >
          {locatingGps ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Crosshair className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
          )}
          {t('mapPicker.useCurrentLocation')}
        </button>
      </div>

      {geoMessage && (
        <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-md px-2.5 py-1.5">
          {geoMessage}
        </div>
      )}

      {/* Interactive Google Map with Draggable Pin + Geofence Circle */}
      <div className="relative w-full h-[340px] rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800">
        <GoogleMap
          mapId="DEMO_MAP_ID"
          internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
          defaultCenter={center}
          defaultZoom={getZoomForRadius(value.radiusMeters)}
          gestureHandling="greedy"
          streetViewControl={false}
          mapTypeControl={false}
          fullscreenControl={true}
          onClick={(ev) => {
            const ll = ev.detail.latLng;
            if (!ll) return;
            const preserveCustomName = Boolean(value.locationName.trim());
            onChange({
              ...value,
              latitude: ll.lat,
              longitude: ll.lng,
            });
            void runReverseLookup(ll.lat, ll.lng, preserveCustomName);
          }}
        >
          <MapCameraSync center={center} radiusMeters={value.radiusMeters} />

          <AdvancedMarker
            position={center}
            draggable={true}
            title={value.locationName || t('mapPicker.markerDefaultTitle')}
            onDragEnd={(ev) => {
              const latLng = ev.latLng;
              if (!latLng) return;
              const lat = latLng.lat();
              const lng = latLng.lng();
              const preserveCustomName = Boolean(value.locationName.trim());
              onChange({
                ...value,
                latitude: lat,
                longitude: lng,
              });
              void runReverseLookup(lat, lng, preserveCustomName);
            }}
          >
            <Pin background="#4f46e5" glyphColor="#ffffff" borderColor="#312e81" />
          </AdvancedMarker>

          <Circle
            center={center}
            radius={clampRadiusMeters(value.radiusMeters)}
            strokeColor="#4f46e5"
            strokeOpacity={0.9}
            strokeWeight={2}
            fillColor="#6366f1"
            fillOpacity={0.18}
            clickable={false}
          />
        </GoogleMap>

        <div className="absolute bottom-2 left-2 right-2 sm:right-auto pointer-events-none bg-white/95 dark:bg-slate-900/95 backdrop-blur-sm border border-slate-200 dark:border-slate-700 rounded-md px-2.5 py-1.5 text-[11px] text-slate-600 dark:text-slate-300 shadow-sm">
          {t('mapPicker.dragHint', { lat: center.lat.toFixed(5), lng: center.lng.toFixed(5) })}
        </div>
      </div>

      {/* Location Name & Radius Controls */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
            {t('mapPicker.customNameLabel')}
          </label>
          <input
            type="text"
            required
            maxLength={PLACE_ALARM_LIMITS.LOCATION_NAME_MAX}
            value={value.locationName}
            onChange={(e) => onChange({ ...value, locationName: e.target.value })}
            placeholder={t('mapPicker.customNamePlaceholder')}
            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          {value.formattedAddress && (
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate" title={value.formattedAddress}>
              {value.formattedAddress}
            </p>
          )}
        </div>

        <div>
          <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
            {t('mapPicker.radiusLabel')}
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            {RADIUS_PRESETS_METERS.map((preset) => {
              const selected = value.radiusMeters === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => onChange({ ...value, radiusMeters: preset })}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-semibold border transition-colors ${
                    selected
                      ? 'bg-indigo-600 border-indigo-600 text-white'
                      : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {preset >= 1000
                    ? `${preset / 1000}${t('mapPicker.kmShort')}`
                    : `${preset}${t('mapPicker.meterShort')}`}
                </button>
              );
            })}
            <div className="flex items-center gap-1">
              <Sliders className="w-3.5 h-3.5 text-slate-400" />
              <input
                type="number"
                min={PLACE_ALARM_LIMITS.MIN_RADIUS_METERS}
                max={PLACE_ALARM_LIMITS.MAX_RADIUS_METERS}
                step={25}
                value={customRadiusInput}
                onChange={(e) => {
                  setCustomRadiusInput(e.target.value);
                  const num = Number(e.target.value);
                  if (Number.isFinite(num) && num >= PLACE_ALARM_LIMITS.MIN_RADIUS_METERS) {
                    onChange({ ...value, radiusMeters: clampRadiusMeters(num) });
                  }
                }}
                aria-label={t('mapPicker.customRadiusAria')}
                className="w-20 px-2 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-slate-100"
              />
              <span className="text-xs text-slate-500">{t('mapPicker.meterShort')}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ManualLocationFallbackPicker({
  value,
  onChange,
  onQuotaExceeded,
}: PlaceAlarmMapPickerProps) {
  const { t } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [locating, setLocating] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const handleGeocodeSearch = async () => {
    const q = searchQuery.trim();
    if (!q) return;
    setSearching(true);
    setMessage(null);
    try {
      const res = await geocodePlaceAddress(q, 'BD');
      const first = res.results[0];
      if (!first) {
        setMessage(t('mapPicker.fallbackNoMatch'));
        return;
      }
      onChange({
        ...value,
        latitude: first.latitude,
        longitude: first.longitude,
        formattedAddress: first.formattedAddress,
        placeId: first.placeId,
        locationName:
          value.locationName.trim() ||
          first.formattedAddress.split(',')[0] ||
          q,
      });
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === 'RESOURCE_EXHAUSTED' || code === 'OVER_QUERY_LIMIT') {
        onQuotaExceeded?.();
      }
      setMessage((err as Error)?.message || t('mapPicker.fallbackErrGeocode'));
    } finally {
      setSearching(false);
    }
  };

  const handleUseGps = async () => {
    setLocating(true);
    setMessage(null);
    try {
      const pos = await requestCurrentBrowserPosition();
      onChange({
        ...value,
        latitude: pos.latitude,
        longitude: pos.longitude,
      });
    } catch (err: unknown) {
      setMessage((err as { message?: string })?.message || t('mapPicker.fallbackErrGps'));
    } finally {
      setLocating(false);
    }
  };

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 p-3.5">
      <div className="text-xs text-slate-600 dark:text-slate-300">
        {t('mapPicker.fallbackNoticeBefore')} <code className="font-mono text-[11px]">VITE_GOOGLE_MAPS_API_KEY</code>{t('mapPicker.fallbackNoticeAfter')}
      </div>

      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t('mapPicker.fallbackSearchPlaceholder')}
          className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm"
        />
        <button
          type="button"
          onClick={() => void handleGeocodeSearch()}
          disabled={searching}
          className="px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-60"
        >
          {searching ? t('mapPicker.searchingBtn') : t('mapPicker.lookupBtn')}
        </button>
        <button
          type="button"
          onClick={() => void handleUseGps()}
          disabled={locating}
          className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold"
        >
          {locating ? t('mapPicker.locatingBtn') : t('mapPicker.useGpsBtn')}
        </button>
      </div>

      {message && (
        <div className="text-xs text-amber-700 dark:text-amber-300">{message}</div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div>
          <label className="block text-xs font-semibold mb-1">{t('mapPicker.placeNameLabel')}</label>
          <input
            type="text"
            required
            value={value.locationName}
            onChange={(e) => onChange({ ...value, locationName: e.target.value })}
            placeholder={t('mapPicker.placeNamePlaceholder')}
            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm"
          />
        </div>
        <div>
          <label className="block text-xs font-semibold mb-1">{t('mapPicker.latitudeLabel')}</label>
          <input
            type="number"
            step="0.00001"
            value={value.latitude}
            onChange={(e) => onChange({ ...value, latitude: Number(e.target.value) })}
            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm"
          />
        </div>
        <div>
          <label className="block text-xs font-semibold mb-1">{t('mapPicker.longitudeLabel')}</label>
          <input
            type="number"
            step="0.00001"
            value={value.longitude}
            onChange={(e) => onChange({ ...value, longitude: Number(e.target.value) })}
            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-semibold text-slate-600 dark:text-slate-300 mr-1">
          {t('mapPicker.radiusColon')}
        </span>
        {RADIUS_PRESETS_METERS.map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => onChange({ ...value, radiusMeters: preset })}
            className={`px-2.5 py-1 rounded-md text-xs font-semibold border ${
              value.radiusMeters === preset
                ? 'bg-indigo-600 border-indigo-600 text-white'
                : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'
            }`}
          >
            {preset >= 1000
              ? `${preset / 1000}${t('mapPicker.kmShort')}`
              : `${preset}${t('mapPicker.meterShort')}`}
          </button>
        ))}
      </div>
    </div>
  );
}

export function PlaceAlarmMapPicker({
  value,
  onChange,
  onQuotaExceeded,
}: PlaceAlarmMapPickerProps) {
  const { language } = useI18n();
  const mapsApiKey = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();

  if (!mapsApiKey) {
    return (
      <ManualLocationFallbackPicker
        value={value}
        onChange={onChange}
        onQuotaExceeded={onQuotaExceeded}
      />
    );
  }

  return (
    <APIProvider apiKey={mapsApiKey} language={language} region="BD">
      <GooglePlacesSearchAndMap
        value={value}
        onChange={onChange}
        onQuotaExceeded={onQuotaExceeded}
      />
    </APIProvider>
  );
}
