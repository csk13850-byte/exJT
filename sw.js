/**
 * PathTrace v3 — sw.js
 *
 * Background capabilities:
 *  1. App shell + tile caching for offline
 *  2. Persistent "Journey Active" notification (cannot be dismissed on Android)
 *  3. Notification action buttons: ⏹ Stop Journey | 📊 View Stats
 *  4. Receives live stats from page via postMessage, updates notification every 60s
 *  5. Can command the page to stop tracking via SW → page message
 *
 * GPS stays in the page (browsers forbid GPS in SW).
 * Android Chrome keeps watchPosition running while the tab is alive in background.
 * The persistent notification prevents the OS from killing the tab.
 */

const CACHE_NAME = 'pathtrace-v3';

const SHELL = [
  './', './index.html', './login.html', './dashboard.html',
  './history.html', './style.css', './script.js', './dashboard.js',
  './auth.js', './firebase.js',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
  'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js',
  'https://cdn.sheetjs.com/xlsx-0.20.1/package/dist/xlsx.full.min.js',
];

/* ── SW-side journey state (updated by page messages) ── */
let swState = {
  tracking:  false,
  techName:  '',
  distance:  0,
  speed:     0,
  stops:     0,
  startTime: null,
};

let notifTimer = null; // interval handle for periodic notification refresh

/* ════════ INSTALL ════════ */
self.addEventListener('install', ev => {
  self.skipWaiting();
  ev.waitUntil(
    caches.open(CACHE_NAME).then(cache =>
      Promise.allSettled(SHELL.map(u => cache.add(u).catch(() => {})))
    )
  );
});

/* ════════ ACTIVATE ════════ */
self.addEventListener('activate', ev => {
  ev.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

/* ════════ FETCH — cache strategy ════════ */
self.addEventListener('fetch', ev => {
  const url = new URL(ev.request.url);

  // Tile servers → network first, cache fallback
  if (url.hostname.includes('openstreetmap') || url.hostname.includes('tile.')) {
    ev.respondWith(
      fetch(ev.request)
        .then(res => {
          caches.open(CACHE_NAME).then(c => c.put(ev.request, res.clone()));
          return res;
        })
        .catch(() => caches.match(ev.request))
    );
    return;
  }

  // Everything else → cache first
  ev.respondWith(
    caches.match(ev.request).then(cached => cached || fetch(ev.request))
  );
});

/* ════════ MESSAGES from page ════════ */
self.addEventListener('message', async ev => {
  const { type, payload } = ev.data || {};

  switch (type) {

    case 'JOURNEY_START':
      swState = {
        tracking:  true,
        techName:  payload.techName || 'Technician',
        distance:  0,
        speed:     0,
        stops:     0,
        startTime: payload.startTime || Date.now(),
      };
      await showActiveNotification();
      startNotifRefresh();
      break;

    case 'LOCATION_UPDATE':
      // Page sends stats every GPS fix
      swState.distance = payload.distance || 0;
      swState.speed    = payload.speed    || 0;
      swState.stops    = payload.stops    || 0;
      break;

    case 'JOURNEY_STOP':
      swState.tracking = false;
      stopNotifRefresh();
      await showCompleteNotification(payload);
      break;

    case 'GET_STATE':
      if (ev.source) ev.source.postMessage({ type: 'SW_STATE', payload: swState });
      break;
  }
});

/* ════════ NOTIFICATION CLICK — action buttons ════════ */
self.addEventListener('notificationclick', ev => {
  ev.notification.close();

  if (ev.action === 'stop_journey') {
    // Tell all page clients to stop the journey
    ev.waitUntil(broadcastToClients({ type: 'SW_CMD_STOP' }));

  } else if (ev.action === 'view_stats') {
    ev.waitUntil(focusOrOpen('./index.html'));

  } else {
    // Tap on notification body → open app
    ev.waitUntil(focusOrOpen('./index.html'));
  }
});

/* ════════ NOTIFICATION HELPERS ════════ */

async function showActiveNotification() {
  const reg = self.registration;
  if (!reg.showNotification) return;

  const elapsed = fmtDur(swState.startTime ? Date.now() - swState.startTime : 0);

  await reg.showNotification('📍 Journey Active — PathTrace', {
    body:     `${swState.techName}  ·  ${elapsed}  ·  ${swState.distance.toFixed(2)} km  ·  ${swState.speed.toFixed(0)} km/h  ·  ${swState.stops} stops`,
    icon:     './icon-192.png',
    badge:    './icon-192.png',
    tag:      'pathtrace-live',   // same tag = replaces previous notification
    renotify: false,
    silent:   true,
    // 'ongoing' keeps it pinned on Android (not swipeable)
    // It's a non-standard hint — Chrome on Android respects it
    sticky:   true,
    actions:  [
      { action: 'stop_journey', title: '⏹ Stop Journey' },
      { action: 'view_stats',   title: '📊 Stats'       },
    ],
    data: { url: './index.html' },
  });
}

async function showCompleteNotification(summary) {
  const reg = self.registration;
  if (!reg.showNotification) return;

  const { distance = 0, duration = 0, stops = 0, avgSpeed = 0, techName = 'Technician' } = summary || {};

  await reg.showNotification('✅ Journey Saved — PathTrace', {
    body:     `${techName}  ·  ${distance.toFixed(2)} km  ·  ${fmtDur(duration)}  ·  ${stops} stops  ·  Avg ${avgSpeed.toFixed(1)} km/h`,
    icon:     './icon-192.png',
    badge:    './icon-192.png',
    tag:      'pathtrace-live',
    renotify: true,
    silent:   false,
    vibrate:  [200, 100, 300],
    actions:  [
      { action: 'view_stats', title: '📊 View Summary' },
    ],
    data: { url: './index.html' },
  });
}

/** Refresh the active notification every 60 seconds */
function startNotifRefresh() {
  stopNotifRefresh();
  notifTimer = setInterval(async () => {
    if (!swState.tracking) { stopNotifRefresh(); return; }
    await showActiveNotification();
  }, 60_000);
}
function stopNotifRefresh() {
  if (notifTimer) { clearInterval(notifTimer); notifTimer = null; }
}

/* ════════ UTILS ════════ */
function fmtDur(ms) {
  if (!ms || ms < 0) return '00:00:00';
  const s  = Math.floor(ms / 1000);
  const h  = Math.floor(s / 3600);
  const m  = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p  = n => String(n).padStart(2, '0');
  return `${p(h)}:${p(m)}:${p(ss)}`;
}

async function broadcastToClients(msg) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  clients.forEach(c => c.postMessage(msg));
}

async function focusOrOpen(path) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const c of clients) {
    if (new URL(c.url).pathname.endsWith(path.replace('.', ''))) return c.focus();
  }
  return self.clients.openWindow(path);
}
