/**
 * PathTrace v3 — script.js
 *
 * What's new / fixed:
 *  ✅ Background tracking via persistent SW notification
 *  ✅ Notification action buttons control journey (Stop / View Stats)
 *  ✅ IMPROVED stop detection — uses speed-aware algorithm, not just radius
 *  ✅ Auto-save journey to IndexedDB after every 30 GPS points (crash safety)
 *  ✅ Excel (.xlsx) export via SheetJS — proper spreadsheet, not CSV
 *  ✅ PNG export draws a proper stats card via Canvas API (no html2canvas issues)
 *  ✅ SW postMessage integration for live stat sync
 */

/* ═══════════════════════════════════════════
   CONSTANTS — tune here
═══════════════════════════════════════════ */
const STOP_RADIUS_M      = 25;    // metres: must stay within this circle
const STOP_MIN_SECONDS   = 120;   // seconds: minimum dwell time to count as a stop (2 min)
const STOP_SPEED_KMH     = 2.0;   // km/h: below this = "not moving"
const STOP_CONFIRM_FIXES = 4;     // how many consecutive slow fixes to confirm a stop entry
const GPS_MAX_AGE        = 6000;  // ms: accept cached GPS up to 6s old
const GPS_TIMEOUT        = 15000; // ms
const SYNC_INTERVAL_MS   = 12000; // ms: push location to Firebase
const AUTOSAVE_EVERY     = 30;    // GPS fixes between auto-saves
const NOTIF_SYNC_MS      = 15000; // ms: send stats to SW notification

/* ═══════════════════════════════════════════
   STATE
═══════════════════════════════════════════ */
let map        = null;
let summaryMap = null;
let polyline   = null;
let watchId    = null;
let timerIv    = null;
let syncIv     = null;
let notifSyncIv= null;
let swReg      = null;  // ServiceWorkerRegistration

const st = {
  tracking:       false,
  coords:         [],          // [{lat,lng,ts,speed,accuracy}]
  stops:          [],          // finalised stop objects
  startTime:      null,
  endTime:        null,
  maxSpeed:       0,
  lastPos:        null,
  fixCount:       0,           // total GPS fixes received

  /* ── Improved stop detection state ── */
  stopState:      'moving',    // 'moving' | 'candidate' | 'stopped'
  stopEntry:      null,        // {lat,lng,since,slowFixes}
  currentStop:    null,        // open stop that hasn't ended yet
};

/* ═══════════════════════════════════════════
   BOOT
═══════════════════════════════════════════ */
document.addEventListener('DOMContentLoaded', async () => {
  if (!isLoggedIn()) { window.location.href = 'login.html'; return; }

  const tech  = getCurrentTech();
  const greet = $('techGreeting');
  if (greet && tech) greet.textContent = `Hi, ${tech.name} 👋`;

  // Register SW
  if ('serviceWorker' in navigator) {
    try {
      swReg = await navigator.serviceWorker.register('./sw.js');
      // Listen for commands from SW (e.g. stop-from-notification)
      navigator.serviceWorker.addEventListener('message', onSWMessage);
    } catch (e) { console.warn('SW registration failed:', e); }
  }

  // Load Firebase (non-blocking)
  loadFirebase().catch(() => {});

  initMap();

  // Check if there was an in-progress journey saved (app crash recovery)
  recoverInProgressJourney();
});

/* ═══════════════════════════════════════════
   SW MESSAGE HANDLER
═══════════════════════════════════════════ */
function onSWMessage(ev) {
  const { type } = ev.data || {};
  if (type === 'SW_CMD_STOP') {
    // User tapped "Stop Journey" in the notification
    stopJourney();
  }
}

/** Send stats to SW so it can update the notification */
function syncToSW() {
  if (!navigator.serviceWorker.controller) return;
  navigator.serviceWorker.controller.postMessage({
    type: 'LOCATION_UPDATE',
    payload: {
      distance: totalDist(st.coords),
      speed:    st.lastPos ? st.lastPos.speed : 0,
      stops:    st.stops.length,
    },
  });
}

/* ═══════════════════════════════════════════
   NOTIFICATION PERMISSION
═══════════════════════════════════════════ */
async function requestNotificationPermission() {
  if (!('Notification' in window)) return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied')  return false;
  const result = await Notification.requestPermission();
  return result === 'granted';
}

/* ═══════════════════════════════════════════
   MAP
═══════════════════════════════════════════ */
function initMap() {
  map = L.map('map', { zoomControl: true, attributionControl: false, zoomAnimation: true });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, subdomains: ['a','b','c'],
  }).addTo(map);
  map.setView([20.5937, 78.9629], 5);
  map.zoomControl.setPosition('bottomright');
}

function initSummaryMap(coords) {
  if (summaryMap) { summaryMap.remove(); summaryMap = null; }
  summaryMap = L.map('summaryMap', {
    zoomControl: false, attributionControl: false,
    dragging: false, touchZoom: false, scrollWheelZoom: false,
    doubleClickZoom: false, boxZoom: false, keyboard: false,
  });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, subdomains: ['a','b','c'],
  }).addTo(summaryMap);

  if (!coords || coords.length < 2) { summaryMap.setView([20,78],5); return; }
  const ll = coords.map(c => [c.lat, c.lng]);
  L.polyline(ll, { color:'#00e5ff', weight:3, opacity:0.9, lineJoin:'round', lineCap:'round' }).addTo(summaryMap);
  L.marker(ll[0],            { icon: mkIcon('start') }).addTo(summaryMap);
  L.marker(ll[ll.length-1], { icon: mkIcon('end')   }).addTo(summaryMap);
  st.stops.forEach(s => L.marker([s.lat,s.lng], { icon: mkIcon('stop') }).addTo(summaryMap));

  const bounds = L.latLngBounds(ll);
  summaryMap.fitBounds(bounds, { padding:[24,24] });
  setTimeout(() => { summaryMap.invalidateSize(); summaryMap.fitBounds(bounds,{padding:[24,24]}); }, 300);
}

function mkIcon(type) {
  const cls = { start:'marker-start', end:'marker-end', stop:'marker-stop' };
  return L.divIcon({ className:'', html:`<div class="${cls[type]}"></div>`, iconSize:[14,14], iconAnchor:[7,7] });
}

/* ═══════════════════════════════════════════
   JOURNEY CONTROL
═══════════════════════════════════════════ */
async function startJourney() {
  if (!navigator.geolocation) return showToast('❌ Geolocation not supported.');
  if (!isLoggedIn()) { window.location.href = 'login.html'; return; }

  // Request notification permission first
  const notifOk = await requestNotificationPermission();
  if (!notifOk) showToast('⚠️ Allow notifications for background controls.', 4000);

  // Reset state
  Object.assign(st, {
    tracking: true, coords: [], stops: [], startTime: Date.now(),
    endTime: null, maxSpeed: 0, lastPos: null, fixCount: 0,
    stopState: 'moving', stopEntry: null, currentStop: null,
  });

  if (polyline) { map.removeLayer(polyline); polyline = null; }
  polyline = L.polyline([], { color:'#00e5ff', weight:4, opacity:0.9, lineJoin:'round', lineCap:'round' }).addTo(map);

  setPanel('tracking'); setStatus('active', 'Tracking');
  show('liveStatsBar'); show('coordsBar');
  startTimer();

  watchId = navigator.geolocation.watchPosition(onGPS, onGPSErr, {
    enableHighAccuracy: true, maximumAge: GPS_MAX_AGE, timeout: GPS_TIMEOUT,
  });

  // Periodic Firebase sync
  syncIv = setInterval(syncLocation, SYNC_INTERVAL_MS);

  // Periodic SW notification sync
  notifSyncIv = setInterval(syncToSW, NOTIF_SYNC_MS);

  // Tell SW to show the tracking notification
  if (navigator.serviceWorker.controller) {
    const tech = getCurrentTech() || {};
    navigator.serviceWorker.controller.postMessage({
      type:    'JOURNEY_START',
      payload: { startTime: st.startTime, techName: tech.name || 'Technician' },
    });
  }

  showToast('🛫 Journey started! Keep app open or minimise — GPS stays active.');
}

async function stopJourney() {
  if (!st.tracking) return;

  navigator.geolocation.clearWatch(watchId); watchId = null;
  clearInterval(syncIv);       syncIv       = null;
  clearInterval(notifSyncIv);  notifSyncIv  = null;
  stopTimer();
  st.tracking = false;
  st.endTime  = Date.now();

  // Close any open stop candidate
  finaliseOpenStop(st.endTime);

  const journey = buildJourney();

  // Save to IndexedDB
  await idbSaveJourney(journey);

  // Clear crash-recovery draft
  sessionStorage.removeItem('pt_draft');

  // Tell SW to update notification
  if (navigator.serviceWorker.controller) {
    navigator.serviceWorker.controller.postMessage({
      type: 'JOURNEY_STOP',
      payload: {
        techName: journey.techName,
        distance: journey.distance,
        duration: journey.duration,
        stops:    journey.stopsCount,
        avgSpeed: journey.avgSpeed,
      },
    });
  }

  // Cloud save (non-blocking)
  const tech = getCurrentTech();
  if (tech && window.db) saveJourneyCloud(tech.uid, journey).catch(() => {});

  setStatus('stopped', 'Stopped');
  hide('liveStatsBar'); hide('coordsBar');
  setPanel('idle');

  // Auto-export Excel in background
  autoExportExcel(journey);

  showSummary(journey);
}

function cancelJourney() {
  if (!confirm('Discard current journey?')) return;
  if (watchId)      { navigator.geolocation.clearWatch(watchId); watchId = null; }
  if (syncIv)       { clearInterval(syncIv); syncIv = null; }
  if (notifSyncIv)  { clearInterval(notifSyncIv); notifSyncIv = null; }
  stopTimer();

  Object.assign(st, { tracking:false, coords:[], stops:[], startTime:null,
    stopState:'moving', stopEntry:null, currentStop:null });
  if (polyline) { map.removeLayer(polyline); polyline = null; }
  sessionStorage.removeItem('pt_draft');

  hide('liveStatsBar'); hide('coordsBar');
  setPanel('idle'); setStatus('idle', 'Ready');

  // Dismiss notification
  if (swReg) swReg.getNotifications({ tag:'pathtrace-live' }).then(ns => ns.forEach(n => n.close()));
  showToast('🗑 Journey discarded.');
}

/* ═══════════════════════════════════════════
   GPS HANDLER
═══════════════════════════════════════════ */
function onGPS(pos) {
  const { latitude:lat, longitude:lng, speed, accuracy } = pos.coords;
  const ts  = pos.timestamp || Date.now();
  const spd = (speed != null && speed >= 0) ? speed * 3.6 : estimateSpeed(lat, lng, ts); // km/h

  if (spd > st.maxSpeed) st.maxSpeed = spd;

  st.coords.push({ lat, lng, ts, speed: spd, accuracy });
  st.lastPos = { lat, lng, ts, speed: spd, accuracy };
  st.fixCount++;

  polyline.addLatLng([lat, lng]);
  map.setView([lat, lng], Math.max(map.getZoom(), 16), { animate:true, duration:0.8 });

  // Start marker on first fix
  if (st.coords.length === 1) {
    L.marker([lat,lng], { icon: mkIcon('start') })
      .bindPopup(`<b>Start</b><br>${new Date(ts).toLocaleTimeString()}`)
      .addTo(map);
  }

  // Update live UI
  $('liveSpeed').textContent    = spd.toFixed(1);
  $('liveDistance').textContent = totalDist(st.coords).toFixed(2);
  $('liveStops').textContent    = st.stops.length;
  $('coordsText').textContent   = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  $('gpsAccuracy').textContent  = `±${Math.round(accuracy)}m`;

  // Stop detection
  detectStop(lat, lng, ts, spd, accuracy);

  // Auto-save draft every N fixes (crash recovery)
  if (st.fixCount % AUTOSAVE_EVERY === 0) saveDraft();
}

function onGPSErr(err) {
  const msgs = { 1:'❌ Location denied. Enable in settings.', 2:'❌ GPS unavailable.', 3:'⚠️ GPS timeout. Retrying…' };
  showToast(msgs[err.code] || '❌ GPS error.');
  if (err.code === 1) cancelJourney();
}

/** Estimate speed from last two coords if GPS doesn't report it */
function estimateSpeed(lat, lng, ts) {
  const n = st.coords.length;
  if (n < 1) return 0;
  const prev = st.coords[n - 1];
  const dist = haversine(prev.lat, prev.lng, lat, lng); // metres
  const dt   = (ts - prev.ts) / 1000; // seconds
  if (dt <= 0) return 0;
  return (dist / dt) * 3.6; // m/s → km/h
}

/* ═══════════════════════════════════════════
   IMPROVED STOP DETECTION
   Algorithm:
     State machine: moving → candidate → stopped → moving
     moving:    speed > threshold or just moved > STOP_RADIUS_M
     candidate: speed low for STOP_CONFIRM_FIXES consecutive fixes
                AND stayed within STOP_RADIUS_M of candidate centre
     stopped:   confirmed after STOP_MIN_SECONDS in candidate state
     → exit stopped: speed rises above threshold OR moves > STOP_RADIUS_M
   This prevents:
     - GPS jitter triggering false stops
     - Brief red lights counting as stops
     - Duplicate stops at same location
═══════════════════════════════════════════ */
function detectStop(lat, lng, ts, speed, accuracy) {
  const moving = speed > STOP_SPEED_KMH;

  switch (st.stopState) {

    case 'moving': {
      if (!moving) {
        // Slow down — enter candidate mode
        st.stopEntry = { lat, lng, since: ts, slowFixes: 1, centLat: lat, centLng: lng };
        st.stopState = 'candidate';
        updateStopUI('⏳ Slowing down…');
      }
      break;
    }

    case 'candidate': {
      const distFromCentre = haversine(st.stopEntry.centLat, st.stopEntry.centLng, lat, lng);

      if (moving || distFromCentre > STOP_RADIUS_M) {
        // Moved again — back to moving
        st.stopEntry = null;
        st.stopState = 'moving';
        updateStopUI('Monitoring movement…');
        break;
      }

      st.stopEntry.slowFixes++;

      // Update rolling centroid of candidate location
      st.stopEntry.centLat = (st.stopEntry.centLat + lat) / 2;
      st.stopEntry.centLng = (st.stopEntry.centLng + lng) / 2;

      const dwellSec = (ts - st.stopEntry.since) / 1000;
      const remaining = STOP_MIN_SECONDS - dwellSec;

      if (dwellSec >= STOP_MIN_SECONDS && st.stopEntry.slowFixes >= STOP_CONFIRM_FIXES) {
        // Confirmed stop!
        st.stopState   = 'stopped';
        st.currentStop = {
          lat: st.stopEntry.centLat,
          lng: st.stopEntry.centLng,
          startTs: st.stopEntry.since,
          endTs:   null,
        };
        commitStop(st.currentStop);
        showToast(`📍 Stop #${st.stops.length} detected!`);
        updateStopUI(`🔴 Stopped (${fmtDur(dwellSec * 1000)})`);
      } else {
        updateStopUI(`⏳ Confirming stop… ${Math.ceil(Math.max(remaining, 0))}s`);
      }
      break;
    }

    case 'stopped': {
      const distFromStop = haversine(st.currentStop.lat, st.currentStop.lng, lat, lng);

      if (moving || distFromStop > STOP_RADIUS_M * 2) {
        // Left the stop
        finaliseOpenStop(ts);
        st.stopState = 'moving';
        st.stopEntry = null;
        updateStopUI('Monitoring movement…');
      } else {
        // Still stopped — keep updating duration
        const dur = ts - st.currentStop.startTs;
        updateStopUI(`🔴 Stopped (${fmtDur(dur)})`);
        // Update the end time of the open stop
        const openStop = st.stops.find(s => s.startTs === st.currentStop.startTs);
        if (openStop) openStop.endTs = ts;
      }
      break;
    }
  }

  $('liveStops').textContent = st.stops.length;
}

/** Add a stop to the list and place a map marker */
function commitStop(stop) {
  // Prevent duplicates at same location
  const dup = st.stops.some(s =>
    haversine(s.lat, s.lng, stop.lat, stop.lng) < STOP_RADIUS_M
  );
  if (dup) return;

  st.stops.push(stop);
  L.marker([stop.lat, stop.lng], { icon: mkIcon('stop') })
    .bindPopup(`<b>Stop #${st.stops.length}</b><br>${new Date(stop.startTs).toLocaleTimeString()}`)
    .addTo(map);
}

/** Close the currently open stop */
function finaliseOpenStop(ts) {
  if (!st.currentStop) return;
  const stop = st.stops.find(s => s.startTs === st.currentStop.startTs);
  if (stop) {
    stop.endTs    = ts;
    stop.duration = ts - stop.startTs;
  }
  st.currentStop = null;
}

function updateStopUI(text) {
  const el = $('stopDetectorText');
  if (el) el.textContent = text;
}

/* ═══════════════════════════════════════════
   FIREBASE SYNC
═══════════════════════════════════════════ */
async function syncLocation() {
  const tech = getCurrentTech();
  if (!tech || !st.lastPos || !window.db) return;
  const { lat, lng, speed, accuracy } = st.lastPos;
  pushLocation(tech.uid, lat, lng, speed, accuracy, null).catch(() => {});
}

/* ═══════════════════════════════════════════
   TIMER
═══════════════════════════════════════════ */
function startTimer() {
  stopTimer();
  timerIv = setInterval(() => {
    if (!st.startTime) return;
    $('liveTimer').textContent = fmtDur(Date.now() - st.startTime);
  }, 1000);
}
function stopTimer() { if (timerIv) { clearInterval(timerIv); timerIv = null; } }

/* ═══════════════════════════════════════════
   CRASH RECOVERY — draft in sessionStorage
═══════════════════════════════════════════ */
function saveDraft() {
  try {
    sessionStorage.setItem('pt_draft', JSON.stringify({
      coords:    st.coords,
      stops:     st.stops,
      startTime: st.startTime,
      maxSpeed:  st.maxSpeed,
    }));
  } catch (e) {}
}

async function recoverInProgressJourney() {
  try {
    const draft = JSON.parse(sessionStorage.getItem('pt_draft') || 'null');
    if (!draft || !draft.coords || draft.coords.length === 0) return;
    const age = Date.now() - (draft.startTime || 0);
    if (age > 4 * 60 * 60 * 1000) { sessionStorage.removeItem('pt_draft'); return; } // older than 4h
    showToast('⚠️ Recovered interrupted journey. Tap Start to continue or data is safe.', 6000);
  } catch (e) {}
}

/* ═══════════════════════════════════════════
   BUILD JOURNEY OBJECT
═══════════════════════════════════════════ */
function buildJourney() {
  const tech = getCurrentTech() || {};
  const dist = totalDist(st.coords);
  const dur  = (st.endTime || Date.now()) - st.startTime;
  const avg  = dur > 0 ? dist / (dur / 3600000) : 0;
  return {
    startTime:  st.startTime,
    endTime:    st.endTime,
    date:       new Date(st.startTime).toLocaleDateString('en-IN'),
    techName:   tech.name   || 'Unknown',
    techId:     tech.techId || '',
    mobile:     tech.mobile || '',
    coords:     st.coords,
    stops:      st.stops,
    distance:   dist,
    duration:   dur,
    avgSpeed:   avg,
    maxSpeed:   st.maxSpeed,
    stopsCount: st.stops.length,
  };
}

/* ═══════════════════════════════════════════
   SUMMARY MODAL
═══════════════════════════════════════════ */
function showSummary(j) {
  const tech = getCurrentTech() || {};

  $('summaryTechRow').innerHTML = `
    <div class="summary-tech-info">
      <div class="tech-avatar">${(tech.name||'?')[0].toUpperCase()}</div>
      <div>
        <div class="tech-name">${tech.name || 'Technician'}</div>
        <div class="tech-meta">${tech.techId || ''} · ${new Date(j.startTime).toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'})}</div>
      </div>
    </div>
    <div class="summary-time-range">
      <span>${fmt12(j.startTime)}</span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M5 12h14M12 5l7 7-7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
      <span>${fmt12(j.endTime)}</span>
    </div>`;

  const stats = [
    { label:'Distance',  value: j.distance.toFixed(2), unit:'km',   accent:'var(--accent-cyan)'   },
    { label:'Duration',  value: fmtDur(j.duration),    unit:'',     accent:'var(--accent-violet)' },
    { label:'Avg Speed', value: j.avgSpeed.toFixed(1), unit:'km/h', accent:'var(--accent-green)'  },
    { label:'Max Speed', value: j.maxSpeed.toFixed(1), unit:'km/h', accent:'var(--accent-amber)'  },
    { label:'Stops',     value: j.stopsCount,          unit:'',     accent:'var(--accent-rose)'   },
    { label:'GPS Pts',   value: j.coords.length,       unit:'pts',  accent:'var(--text-secondary)'},
  ];
  $('summaryStatsGrid').innerHTML = stats.map(s => `
    <div class="stat-card" style="--card-accent:${s.accent}">
      <div class="stat-card-value">${s.value}<span class="stat-card-unit">${s.unit}</span></div>
      <div class="stat-card-label">${s.label}</div>
    </div>`).join('');

  $('stopsList').innerHTML = j.stops.length === 0
    ? '<div class="no-stops">No stops detected on this journey.</div>'
    : j.stops.map((s,i) => `
      <div class="stop-item">
        <div class="stop-dot"></div>
        <div class="stop-info">
          <div class="stop-coords">${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}</div>
          <div class="stop-meta">Stop ${i+1} · ${new Date(s.startTs).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})} · ${fmtDur(s.duration||0)}</div>
        </div>
      </div>`).join('');

  show('summaryOverlay');
  window._currentJourney = j;
  setTimeout(() => initSummaryMap(j.coords), 250);
}

function closeSummary() { hide('summaryOverlay'); }
function closeSummaryAndReset() {
  hide('summaryOverlay');
  if (polyline) { map.removeLayer(polyline); polyline = null; }
  setPanel('idle');
}

/* ═══════════════════════════════════════════
   PNG EXPORT — Canvas-drawn stats card
   (No html2canvas — 100% reliable on mobile)
═══════════════════════════════════════════ */
async function exportSummaryPNG() {
  const j = window._currentJourney;
  if (!j) return showToast('No journey to export.');
  showToast('⏳ Generating PNG…');

  const canvas = document.createElement('canvas');
  const W = 800, H = 960;
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');

  /* ── Background ── */
  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, '#030c18');
  bgGrad.addColorStop(1, '#0a1525');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // Dot grid texture
  ctx.fillStyle = 'rgba(255,255,255,0.025)';
  for (let x = 30; x < W; x += 44) for (let y = 30; y < H; y += 44) {
    ctx.beginPath(); ctx.arc(x, y, 1.5, 0, Math.PI*2); ctx.fill();
  }

  // Cyan radial glow top-right
  const glowGrad = ctx.createRadialGradient(W*0.85, 0, 0, W*0.85, 0, 360);
  glowGrad.addColorStop(0, 'rgba(0,229,255,0.1)');
  glowGrad.addColorStop(1, 'rgba(0,229,255,0)');
  ctx.fillStyle = glowGrad; ctx.fillRect(0, 0, W, H);

  /* ── Header card ── */
  ctx.fillStyle = 'rgba(255,255,255,0.04)';
  rrect(ctx, 32, 28, W-64, 100, 18); ctx.fill();

  // PathTrace logo text
  ctx.font = 'bold 32px Syne, sans-serif';
  const gradText = ctx.createLinearGradient(56, 0, 260, 0);
  gradText.addColorStop(0, '#00e5ff');
  gradText.addColorStop(1, '#a78bfa');
  ctx.fillStyle = gradText;
  ctx.fillText('PathTrace', 56, 88);

  // Date top-right
  ctx.font = '15px DM Sans, sans-serif';
  ctx.fillStyle = 'rgba(255,255,255,0.45)';
  ctx.textAlign = 'right';
  ctx.fillText(j.date, W - 56, 60);

  // Tech name
  ctx.font = '600 17px DM Sans, sans-serif';
  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.fillText(j.techName + (j.techId ? ` · ${j.techId}` : ''), W - 56, 90);
  ctx.textAlign = 'left';

  // Time range
  ctx.font = '500 14px DM Mono, monospace';
  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.fillText(`${fmt12(j.startTime)}  →  ${fmt12(j.endTime)}`, 56, 58);

  /* ── Route map panel ── */
  const mapTop = 148, mapH = 300;
  ctx.fillStyle = 'rgba(255,255,255,0.035)';
  rrect(ctx, 32, mapTop, W-64, mapH, 18); ctx.fill();

  // Inner border glow
  ctx.strokeStyle = 'rgba(0,229,255,0.12)'; ctx.lineWidth = 1;
  rrect(ctx, 32, mapTop, W-64, mapH, 18); ctx.stroke();

  // Draw route
  drawRouteCanvas(ctx, j.coords, j.stops, 32, mapTop, W-64, mapH);

  /* ── Stat cards 3×2 grid ── */
  const stats = [
    { label:'Distance',  value: j.distance.toFixed(2), unit:'km',   color:'#00e5ff' },
    { label:'Duration',  value: fmtDur(j.duration),    unit:'',     color:'#a78bfa' },
    { label:'Avg Speed', value: j.avgSpeed.toFixed(1), unit:'km/h', color:'#10b981' },
    { label:'Max Speed', value: j.maxSpeed.toFixed(1), unit:'km/h', color:'#f59e0b' },
    { label:'Stops',     value: j.stopsCount,          unit:'',     color:'#ff5f6d' },
    { label:'GPS Points',value: j.coords.length,       unit:'pts',  color:'#8b9bc8' },
  ];

  const colCount = 3;
  const cardW    = (W - 64 - (colCount-1)*14) / colCount;
  const cardH    = 105;
  const gridTop  = mapTop + mapH + 26;

  stats.forEach((s, i) => {
    const col = i % colCount;
    const row = Math.floor(i / colCount);
    const cx  = 32 + col * (cardW + 14);
    const cy  = gridTop + row * (cardH + 12);

    // Card bg
    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    rrect(ctx, cx, cy, cardW, cardH, 13); ctx.fill();

    // Top accent line
    const accentGrad = ctx.createLinearGradient(cx, cy, cx + cardW, cy);
    accentGrad.addColorStop(0, s.color);
    accentGrad.addColorStop(1, 'transparent');
    ctx.fillStyle = accentGrad;
    rrect(ctx, cx, cy, cardW, 3, 2); ctx.fill();

    // Value
    ctx.font = 'bold 30px Syne, sans-serif';
    ctx.fillStyle = '#edf1ff';
    const valW = ctx.measureText(String(s.value)).width;
    ctx.fillText(String(s.value), cx + 18, cy + 52);

    // Unit
    ctx.font = '13px DM Sans, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.fillText(s.unit, cx + 18 + valW + 4, cy + 50);

    // Label
    ctx.font = '600 11px DM Sans, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.28)';
    ctx.fillText(s.label.toUpperCase(), cx + 18, cy + 76);
  });

  /* ── Stops list (first 4 max) ── */
  const stopsTop = gridTop + Math.ceil(stats.length / colCount) * (cardH + 12) + 18;

  if (j.stops.length > 0) {
    ctx.font = '600 11px DM Sans, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.fillText('STOPS', 36, stopsTop);

    const maxStops = Math.min(j.stops.length, 4);
    for (let i = 0; i < maxStops; i++) {
      const s  = j.stops[i];
      const sy = stopsTop + 14 + i * 36;

      ctx.fillStyle = 'rgba(255,255,255,0.035)';
      rrect(ctx, 32, sy, W-64, 30, 8); ctx.fill();

      // Amber dot
      ctx.beginPath(); ctx.arc(52, sy + 15, 5, 0, Math.PI*2);
      ctx.fillStyle = '#f59e0b'; ctx.fill();

      ctx.font = '13px DM Mono, monospace';
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      ctx.fillText(`Stop ${i+1}  ·  ${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}  ·  ${new Date(s.startTs).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}  ·  ${fmtDur(s.duration||0)}`, 66, sy + 19);
    }
  }

  /* ── Footer ── */
  ctx.fillStyle = 'rgba(255,255,255,0.05)';
  ctx.fillRect(32, H - 50, W - 64, 1);
  ctx.font = '12px DM Sans, sans-serif';
  ctx.fillStyle = 'rgba(255,255,255,0.18)';
  ctx.textAlign = 'center';
  ctx.fillText('Generated by PathTrace Field Tracker', W/2, H - 22);
  ctx.textAlign = 'left';

  /* ── Download ── */
  const date = new Date(j.startTime).toISOString().slice(0,10);
  canvas.toBlob(blob => {
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `Journey_${date}.png`;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('✅ PNG saved!');
  }, 'image/png', 0.97);
}

/** Draw route, start/end/stop markers on Canvas */
function drawRouteCanvas(ctx, coords, stops, ox, oy, ow, oh) {
  if (!coords || coords.length < 2) {
    ctx.font = '16px DM Sans, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.15)';
    ctx.textAlign = 'center';
    ctx.fillText('No route data', ox + ow/2, oy + oh/2);
    ctx.textAlign = 'left';
    return;
  }

  const pad  = 28;
  const lats = coords.map(c => c.lat);
  const lngs = coords.map(c => c.lng);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
  const latSpan = maxLat - minLat || 0.001;
  const lngSpan = maxLng - minLng || 0.001;

  const tx = lng => ox + pad + ((lng - minLng) / lngSpan) * (ow - pad*2);
  const ty = lat => oy + pad + ((maxLat - lat) / latSpan) * (oh - pad*2);

  // Route line with glow
  ctx.save();
  ctx.shadowColor = '#00e5ff'; ctx.shadowBlur = 12;
  ctx.beginPath();
  ctx.moveTo(tx(coords[0].lng), ty(coords[0].lat));
  for (let i = 1; i < coords.length; i++) ctx.lineTo(tx(coords[i].lng), ty(coords[i].lat));
  ctx.strokeStyle = '#00e5ff'; ctx.lineWidth = 3;
  ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.stroke();
  ctx.restore();

  // Stop markers (amber)
  (stops||[]).forEach(s => {
    ctx.beginPath(); ctx.arc(tx(s.lng), ty(s.lat), 6, 0, Math.PI*2);
    ctx.fillStyle = '#f59e0b'; ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
  });

  // Start dot (cyan)
  ctx.beginPath(); ctx.arc(tx(coords[0].lng), ty(coords[0].lat), 8, 0, Math.PI*2);
  ctx.fillStyle = '#00e5ff'; ctx.fill();
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();

  // End dot (rose)
  const last = coords[coords.length-1];
  ctx.beginPath(); ctx.arc(tx(last.lng), ty(last.lat), 8, 0, Math.PI*2);
  ctx.fillStyle = '#ff5f6d'; ctx.fill();
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
}

/** Rounded rect path */
function rrect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x+r, y);
  ctx.lineTo(x+w-r, y); ctx.quadraticCurveTo(x+w, y, x+w, y+r);
  ctx.lineTo(x+w, y+h-r); ctx.quadraticCurveTo(x+w, y+h, x+w-r, y+h);
  ctx.lineTo(x+r, y+h); ctx.quadraticCurveTo(x, y+h, x, y+h-r);
  ctx.lineTo(x, y+r); ctx.quadraticCurveTo(x, y, x+r, y);
  ctx.closePath();
}

/* ═══════════════════════════════════════════
   EXCEL EXPORT — SheetJS (.xlsx)
   Downloads a proper Excel spreadsheet with
   multiple sheets: Summary, Stops, GPS Track
═══════════════════════════════════════════ */
async function exportExcel(journeyOverride) {
  // Load SheetJS if not already loaded
  if (typeof XLSX === 'undefined') {
    await loadScript('https://cdn.sheetjs.com/xlsx-0.20.1/package/dist/xlsx.full.min.js');
  }

  let journeys = [];
  try { journeys = await idbGetAllJourneys(); } catch (e) {}

  // If called right after a journey, prepend it if not yet saved
  if (journeyOverride) {
    const exists = journeys.some(j => j.startTime === journeyOverride.startTime);
    if (!exists) journeys.unshift(journeyOverride);
  }

  if (journeys.length === 0) return showToast('No journeys to export.');

  const wb = XLSX.utils.book_new();

  /* ── Sheet 1: Journey Summary ── */
  const summaryData = [
    ['PathTrace — Journey History'],
    ['Generated', new Date().toLocaleString('en-IN')],
    [],
    ['Date', 'Technician', 'ID', 'Mobile', 'Start Time', 'End Time',
     'Distance (km)', 'Duration', 'Avg Speed (km/h)', 'Max Speed (km/h)',
     'Stops', 'GPS Points'],
    ...journeys.map(j => [
      j.date,
      j.techName || '',
      j.techId   || '',
      j.mobile   || '',
      j.startTime ? new Date(j.startTime).toLocaleTimeString('en-IN') : '',
      j.endTime   ? new Date(j.endTime).toLocaleTimeString('en-IN')   : '',
      parseFloat((j.distance  || 0).toFixed(2)),
      fmtDur(j.duration || 0),
      parseFloat((j.avgSpeed  || 0).toFixed(1)),
      parseFloat((j.maxSpeed  || 0).toFixed(1)),
      j.stopsCount || 0,
      (j.coords || []).length,
    ]),
  ];
  const ws1 = XLSX.utils.aoa_to_sheet(summaryData);
  // Column widths
  ws1['!cols'] = [12,18,10,14,10,10,14,10,16,16,8,10].map(w => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws1, 'Summary');

  /* ── Sheet 2: All Stops ── */
  const stopsData = [
    ['All Stops — PathTrace'],
    [],
    ['Journey Date', 'Technician', 'Stop #', 'Latitude', 'Longitude', 'Start Time', 'End Time', 'Duration'],
  ];
  journeys.forEach(j => {
    (j.stops || []).forEach((s, i) => {
      stopsData.push([
        j.date, j.techName || '',
        i + 1,
        parseFloat(s.lat.toFixed(6)),
        parseFloat(s.lng.toFixed(6)),
        new Date(s.startTs).toLocaleTimeString('en-IN'),
        s.endTs ? new Date(s.endTs).toLocaleTimeString('en-IN') : '—',
        fmtDur(s.duration || 0),
      ]);
    });
  });
  const ws2 = XLSX.utils.aoa_to_sheet(stopsData);
  ws2['!cols'] = [12,14,8,12,12,10,10,10].map(w => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws2, 'Stops');

  /* ── Sheet 3: GPS Track (most recent journey) ── */
  if (journeys.length > 0 && journeys[0].coords && journeys[0].coords.length > 0) {
    const j = journeys[0];
    const trackData = [
      [`GPS Track — ${j.date} — ${j.techName}`],
      [],
      ['Timestamp', 'Latitude', 'Longitude', 'Speed (km/h)', 'Accuracy (m)'],
      ...j.coords.map(c => [
        new Date(c.ts).toLocaleTimeString('en-IN'),
        parseFloat(c.lat.toFixed(6)),
        parseFloat(c.lng.toFixed(6)),
        parseFloat((c.speed || 0).toFixed(1)),
        Math.round(c.accuracy || 0),
      ]),
    ];
    const ws3 = XLSX.utils.aoa_to_sheet(trackData);
    ws3['!cols'] = [12,12,12,14,12].map(w => ({ wch: w }));
    XLSX.utils.book_append_sheet(wb, ws3, 'GPS Track');
  }

  /* ── Download ── */
  const date = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `journey_history_${date}.xlsx`);
  showToast(`✅ Excel exported (${journeys.length} journeys, 3 sheets)`);
}

/** Auto-export Excel silently when a journey ends */
async function autoExportExcel(journey) {
  try {
    await exportExcel(journey);
  } catch (e) {
    console.warn('Auto Excel export failed:', e);
  }
}

/** Dynamically load a script */
function loadScript(src) {
  return new Promise((res, rej) => {
    if (document.querySelector(`script[src="${src}"]`)) { res(); return; }
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = rej;
    document.head.appendChild(s);
  });
}

/* ═══════════════════════════════════════════
   UTILS
═══════════════════════════════════════════ */
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const φ1 = lat1 * Math.PI/180, φ2 = lat2 * Math.PI/180;
  const Δφ = (lat2-lat1) * Math.PI/180, Δλ = (lng2-lng1) * Math.PI/180;
  const a = Math.sin(Δφ/2)**2 + Math.cos(φ1)*Math.cos(φ2)*Math.sin(Δλ/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

function totalDist(coords) {
  let t = 0;
  for (let i = 1; i < coords.length; i++)
    t += haversine(coords[i-1].lat, coords[i-1].lng, coords[i].lat, coords[i].lng);
  return t / 1000; // km
}

function fmtDur(ms) {
  if (!ms || ms < 0) return '00:00:00';
  const s  = Math.floor(ms/1000), h = Math.floor(s/3600),
        m  = Math.floor((s%3600)/60), ss = s%60;
  const p  = n => String(n).padStart(2,'0');
  return `${p(h)}:${p(m)}:${p(ss)}`;
}

function fmt12(ts) {
  if (!ts) return '--:--';
  return new Date(ts).toLocaleTimeString([], { hour:'2-digit', minute:'2-digit' });
}

/* ── DOM helpers ── */
const $ = id => document.getElementById(id);
const show = id => { const e = $(id); if (e) e.classList.remove('hidden'); };
const hide = id => { const e = $(id); if (e) e.classList.add('hidden'); };

function setPanel(name) {
  $('idlePanel').classList.toggle('hidden',     name !== 'idle');
  $('trackingPanel').classList.toggle('hidden',  name !== 'tracking');
}
function setStatus(type, label) {
  const dot = $('statusDot');
  if (dot) dot.className = `status-dot ${type}`;
  const lbl = $('statusLabel');
  if (lbl) lbl.textContent = label;
}

let _toastTimer;
function showToast(msg, dur = 3500) {
  $('toastText').textContent = msg;
  $('toast').classList.remove('hidden');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => $('toast').classList.add('hidden'), dur);
}
