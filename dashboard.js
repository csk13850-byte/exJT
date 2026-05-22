/**
 * PathTrace — dashboard.js
 * Admin live-tracking dashboard.
 * Shows all technicians on a map with real-time location updates.
 * Falls back gracefully to demo mode if Firebase is not configured.
 */

const OFFLINE_THRESHOLD = 2 * 60 * 1000; // 2 minutes

let dashMap       = null;
let techMarkers   = {};   // uid → L.marker
let techData      = {};   // uid → technician profile
let locationData  = {};   // uid → {lat,lng,speed,ts}
let unsubTechs    = null;
let unsubLocs     = null;
let focusedUid    = null;

/* ── Boot ── */
document.addEventListener('DOMContentLoaded', async () => {
  initDashMap();

  try {
    await loadFirebase();
    document.getElementById('noFirebaseNotice').style.display = 'none';

    // Listen to both technicians and locations in real time
    unsubTechs = onTechniciansUpdate(onTechsSnap);
    unsubLocs  = onLocationsUpdate(onLocsSnap);
    document.getElementById('lastRefresh').textContent = 'Connected to Firebase';
  } catch (e) {
    // Firebase not configured — show demo data
    document.getElementById('noFirebaseNotice').style.display = 'block';
    loadDemoData();
  }

  // Refresh "last seen" labels every 30s
  setInterval(refreshLabels, 30000);
});

/* ── Map init ── */
function initDashMap() {
  dashMap = L.map('dashMap', { zoomControl: true, attributionControl: false });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, subdomains: ['a','b','c'],
  }).addTo(dashMap);
  dashMap.setView([20.5937, 78.9629], 5);
  dashMap.zoomControl.setPosition('bottomright');
}

/* ── Data handlers ── */
function onTechsSnap(data) {
  techData = data || {};
  renderSidebar();
}

function onLocsSnap(data) {
  locationData = data || {};
  updateMarkers();
  renderSidebar();
  document.getElementById('lastRefresh').textContent = 'Updated ' + new Date().toLocaleTimeString();
}

/* ── Markers ── */
function updateMarkers() {
  const now = Date.now();

  Object.entries(locationData).forEach(([uid, loc]) => {
    if (!loc.lat || !loc.lng) return;
    const tech    = techData[uid] || {};
    const online  = (now - loc.ts) < OFFLINE_THRESHOLD;
    const name    = tech.name || uid;
    const speed   = (loc.speed || 0).toFixed(1);

    const popupHtml = `
      <div style="font-family:'DM Sans',sans-serif;min-width:160px">
        <b style="font-size:0.95rem">${name}</b><br>
        <span style="color:#8b97c8;font-size:0.78rem">${tech.techId || ''} · ${tech.mobile || ''}</span><br>
        <hr style="border-color:rgba(255,255,255,0.07);margin:6px 0"/>
        <div style="display:flex;gap:12px;font-size:0.8rem">
          <span>🚀 ${speed} km/h</span>
          <span style="color:${online?'#10b981':'#ff6b6b'}">${online?'🟢 Online':'🔴 Offline'}</span>
        </div>
        <div style="font-size:0.72rem;color:#4a5580;margin-top:4px">Updated: ${timeAgo(loc.ts)}</div>
      </div>`;

    if (techMarkers[uid]) {
      // Update existing marker
      techMarkers[uid].setLatLng([loc.lat, loc.lng]);
      techMarkers[uid].setIcon(makeTechIcon(name, online));
      techMarkers[uid].getPopup().setContent(popupHtml);
    } else {
      // Create new marker
      const marker = L.marker([loc.lat, loc.lng], { icon: makeTechIcon(name, online) })
        .bindPopup(popupHtml, { className: 'dark-popup' })
        .addTo(dashMap);
      marker.on('click', () => focusTech(uid));
      techMarkers[uid] = marker;
    }
  });

  // Remove markers for techs with no location
  Object.keys(techMarkers).forEach(uid => {
    if (!locationData[uid]) { dashMap.removeLayer(techMarkers[uid]); delete techMarkers[uid]; }
  });
}

function makeTechIcon(name, online) {
  const initial = (name || '?')[0].toUpperCase();
  const color   = online ? '#10b981' : '#ff6b6b';
  const shadow  = online ? 'rgba(16,185,129,0.4)' : 'rgba(255,107,107,0.3)';
  return L.divIcon({
    className: '',
    html: `
      <div style="
        width:36px;height:36px;border-radius:50%;
        background:${color};border:3px solid #fff;
        box-shadow:0 0 16px ${shadow};
        display:flex;align-items:center;justify-content:center;
        font-family:'Syne',sans-serif;font-weight:800;font-size:0.9rem;
        color:#07111f;position:relative
      ">${initial}
        <div style="
          position:absolute;bottom:-2px;right:-2px;
          width:10px;height:10px;border-radius:50%;
          background:${color};border:2px solid #07111f;
          ${online ? 'animation:dashPulse 1.5s infinite' : ''}
        "></div>
      </div>
      <style>@keyframes dashPulse{0%,100%{opacity:1}50%{opacity:0.4}}</style>`,
    iconSize:   [36, 36],
    iconAnchor: [18, 36],
    popupAnchor:[0, -38],
  });
}

/* ── Sidebar ── */
function renderSidebar() {
  const now    = Date.now();
  const list   = document.getElementById('techList');
  const allIds = new Set([...Object.keys(techData), ...Object.keys(locationData)]);

  if (allIds.size === 0) {
    list.innerHTML = '<div style="text-align:center;color:var(--text-muted);font-size:0.82rem;padding:24px">No technicians found.<br>Register via the app.</div>';
    updateCounters(0, 0);
    return;
  }

  let online = 0;
  const items = [...allIds].map(uid => {
    const tech = techData[uid] || {};
    const loc  = locationData[uid];
    const isOn = loc && (now - loc.ts) < OFFLINE_THRESHOLD;
    if (isOn) online++;
    const speed = loc ? (loc.speed||0).toFixed(1) : '—';
    const ago   = loc ? timeAgo(loc.ts) : 'No data';
    return `
      <div class="tech-list-item ${focusedUid===uid?'focused':''}" onclick="focusTech('${uid}')">
        <div class="tech-led ${isOn?'online':'offline'}"></div>
        <div class="tech-item-info">
          <div class="tech-item-name">${tech.name || uid}</div>
          <div class="tech-item-sub">${tech.mobile||''} · ${ago}</div>
        </div>
        <div class="tech-item-speed">${speed}<span style="font-size:0.6rem;color:var(--text-muted)"> km/h</span></div>
      </div>`;
  });

  list.innerHTML = items.join('');
  updateCounters(allIds.size, online);
  document.getElementById('statOnline').textContent = online;
}

function updateCounters(total, online) {
  document.getElementById('cntTotal').textContent  = total;
  document.getElementById('cntOnline').textContent  = online;
  document.getElementById('cntOffline').textContent = total - online;
}

function focusTech(uid) {
  focusedUid = uid;
  const loc = locationData[uid];
  if (loc && loc.lat) {
    dashMap.setView([loc.lat, loc.lng], 16, { animate:true, duration:1 });
    if (techMarkers[uid]) techMarkers[uid].openPopup();
  }
  renderSidebar();
  // Close sidebar on mobile
  document.getElementById('dashSidebar').classList.remove('open');
}

function refreshLabels() { renderSidebar(); }

/* ── Demo data (when Firebase not configured) ── */
function loadDemoData() {
  // Simulate 3 technicians with random positions around India
  const demos = [
    { uid:'demo1', name:'Rahul Sharma',  mobile:'+91 98765 00001', techId:'TECH-001', lat:19.0760, lng:72.8777, speed:28, ts: Date.now()-30000 },
    { uid:'demo2', name:'Priya Nair',    mobile:'+91 98765 00002', techId:'TECH-002', lat:12.9716, lng:77.5946, speed:0,  ts: Date.now()-200000 },
    { uid:'demo3', name:'Arun Kumar',    mobile:'+91 98765 00003', techId:'TECH-003', lat:22.5726, lng:88.3639, speed:45, ts: Date.now()-15000 },
  ];

  demos.forEach(d => {
    techData[d.uid]    = { name:d.name, mobile:d.mobile, techId:d.techId, uid:d.uid };
    locationData[d.uid]= { lat:d.lat, lng:d.lng, speed:d.speed, ts:d.ts };
  });

  updateMarkers();
  renderSidebar();

  // Simulate movement for demo1
  setInterval(() => {
    locationData['demo1'].lat   += (Math.random()-0.5)*0.001;
    locationData['demo1'].lng   += (Math.random()-0.5)*0.001;
    locationData['demo1'].speed = 20 + Math.random()*40;
    locationData['demo1'].ts    = Date.now();
    updateMarkers();
    renderSidebar();
    document.getElementById('lastRefresh').textContent = '⚠️ Demo mode — updated ' + new Date().toLocaleTimeString();
  }, 4000);
}

/* ── Sidebar toggle (mobile) ── */
function toggleSidebar() {
  document.getElementById('dashSidebar').classList.toggle('open');
}

/* ── Util ── */
function timeAgo(ts) {
  if (!ts) return 'Never';
  const s = Math.floor((Date.now()-ts)/1000);
  if (s<10)   return 'Just now';
  if (s<60)   return `${s}s ago`;
  if (s<3600) return `${Math.floor(s/60)}m ago`;
  return `${Math.floor(s/3600)}h ago`;
}
