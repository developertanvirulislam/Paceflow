const CACHE_NAME = 'paceflow-shell-v1';
const SHELL_ASSETS = [
  '/',
  '/manifest.webmanifest',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/apple-touch-icon.png',
  '/icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => undefined)
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // NEVER cache API requests, OAuth callbacks, or Firebase auth helpers
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__/')) {
    return;
  }

  // Navigation requests: network-first with cached shell fallback for offline resilience
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put('/', copy)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => caches.match('/').then((cached) => cached || Response.error()))
    );
    return;
  }

  // Static assets: stale-while-revalidate
  if (
    url.pathname.endsWith('.png') ||
    url.pathname.endsWith('.svg') ||
    url.pathname.endsWith('.webmanifest') ||
    url.pathname.startsWith('/assets/')
  ) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const netPromise = fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => undefined);
            }
            return res;
          })
          .catch(() => cached);
        return cached || netPromise;
      })
    );
  }
});

const recentActionClickTags = new Map();

function markNotificationHandled(key) {
  if (!key) return;
  const now = Date.now();
  for (const [k, ts] of recentActionClickTags.entries()) {
    if (now - ts > 30000) recentActionClickTags.delete(k);
  }
  recentActionClickTags.set(key, now);
}

self.addEventListener('push', (event) => {
  let payload = {
    title: 'PaceFlow Task Reminder',
    body: 'You have an upcoming scheduled focus session.',
    taskId: '',
    notificationId: '',
    actionToken: '',
    type: 'task_starting',
    scheduledTime: '',
    url: '/',
    placeAlarmIds: [],
    placeAlarmGroupKey: '',
    locationName: '',
    transition: '',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      try {
        payload.body = event.data.text() || payload.body;
      } catch {
        // use defaults
      }
    }
  }

  const isPlaceAlarm =
    payload.type === 'place_alarm_trigger' ||
    (Array.isArray(payload.placeAlarmIds) && payload.placeAlarmIds.length > 0);

  const actions = isPlaceAlarm
    ? [
        { action: 'start', title: 'Start Task' },
        { action: 'snooze_30', title: 'Remind Later' },
        { action: 'open', title: 'View' },
      ]
    : [
        { action: 'start', title: 'Start Task' },
        { action: 'snooze_10', title: 'Snooze 10m' },
        { action: 'reschedule', title: 'Reschedule' },
        { action: 'dismiss_permanently', title: 'Dismiss' },
      ];

  const options = {
    body: payload.body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: payload.placeAlarmGroupKey
      ? `paceflow-place-${payload.placeAlarmGroupKey}`
      : payload.notificationId
      ? `paceflow-${payload.notificationId}`
      : `paceflow-${payload.taskId || 'reminder'}`,
    renotify: true,
    requireInteraction: true,
    data: {
      taskId: payload.taskId || '',
      notificationId: payload.notificationId || '',
      actionToken: payload.actionToken || '',
      type: payload.type || 'task_starting',
      scheduledTime: payload.scheduledTime || '',
      url: payload.url || '/',
      placeAlarmIds: Array.isArray(payload.placeAlarmIds) ? payload.placeAlarmIds : [],
      placeAlarmGroupKey: payload.placeAlarmGroupKey || '',
      locationName: payload.locationName || '',
      transition: payload.transition || '',
    },
    actions,
  };

  event.waitUntil(
    self.registration.showNotification(payload.title, options).catch(() => {
      // Fallback for browsers that disallow notification action buttons
      return self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag: options.tag,
        data: options.data,
      });
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  const data = event.notification.data || {};
  const action = event.action || 'open';
  const dedupKey = data.notificationId || event.notification.tag || '';
  markNotificationHandled(dedupKey);
  event.notification.close();

  const isPlaceAlarm =
    data.type === 'place_alarm_trigger' ||
    (Array.isArray(data.placeAlarmIds) && data.placeAlarmIds.length > 0);

  if (action === 'dismiss_permanently' && !isPlaceAlarm && data.notificationId) {
    event.waitUntil(
      fetch('/api/notifications/dismissed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notificationId: String(data.notificationId),
          taskId: String(data.taskId || ''),
          actionToken: String(data.actionToken || ''),
          permanent: true,
          reason: 'action_button',
        }),
      }).catch(() => undefined)
    );
    return;
  }

  const params = new URLSearchParams();
  if (isPlaceAlarm) {
    const ids = Array.isArray(data.placeAlarmIds) ? data.placeAlarmIds.join(',') : '';
    if (ids) params.set('placeAlarmIds', ids);
    if (data.locationName) params.set('locationName', String(data.locationName));
    if (data.transition) params.set('transition', String(data.transition));
    params.set('placeAlarmAction', action);
  } else {
    if (data.taskId) params.set('taskId', String(data.taskId));
    if (data.notificationId) params.set('notificationId', String(data.notificationId));
    params.set('notificationAction', action);
  }

  const targetUrl = `/?${params.toString()}`;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.postMessage(
            isPlaceAlarm
              ? {
                  type: 'PACEFLOW_PLACE_ALARM_ACTION',
                  action,
                  placeAlarmIds: Array.isArray(data.placeAlarmIds) ? data.placeAlarmIds : [],
                  placeAlarmGroupKey: data.placeAlarmGroupKey || '',
                  locationName: data.locationName || '',
                  transition: data.transition || 'ENTER',
                  taskId: data.taskId || '',
                }
              : {
                  type: 'PACEFLOW_NOTIFICATION_ACTION',
                  action,
                  taskId: data.taskId || '',
                  notificationId: data.notificationId || '',
                }
          );
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});

self.addEventListener('notificationclose', (event) => {
  const data = event.notification.data || {};
  const dedupKey = data.notificationId || event.notification.tag || '';
  if (dedupKey && recentActionClickTags.has(dedupKey)) {
    recentActionClickTags.delete(dedupKey);
    return;
  }

  const isPlaceAlarm =
    data.type === 'place_alarm_trigger' ||
    (Array.isArray(data.placeAlarmIds) && data.placeAlarmIds.length > 0);

  if (!isPlaceAlarm && data.notificationId && data.actionToken) {
    event.waitUntil(
      fetch('/api/notifications/dismissed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notificationId: String(data.notificationId),
          taskId: String(data.taskId || ''),
          actionToken: String(data.actionToken),
          permanent: false,
          reason: 'close',
        }),
      }).catch(() => undefined)
    );
  }
});
