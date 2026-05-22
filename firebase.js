/**
 * PathTrace — firebase.js
 * Firebase configuration, auth helpers, and Realtime Database helpers.
 *
 * HOW TO SET UP:
 * 1. Go to https://console.firebase.google.com
 * 2. Create a project (e.g. "pathtrace")
 * 3. Add a Web App → copy the firebaseConfig values below
 * 4. Enable Authentication → Sign-in method → Phone (or Anonymous for demo)
 * 5. Enable Realtime Database → Start in test mode
 *    Rules (paste in Firebase console):
 *    {
 *      "rules": {
 *        "technicians": { ".read": true, ".write": true },
 *        "locations":   { ".read": true, ".write": true },
 *        "journeys":    { ".read": true, ".write": true }
 *      }
 *    }
 */

// ─── PASTE YOUR FIREBASE CONFIG HERE ──────────────────────────────────────────
const FIREBASE_CONFIG = {
  apiKey:            "YOUR_API_KEY",
  authDomain:        "YOUR_PROJECT.firebaseapp.com",
  databaseURL:       "https://YOUR_PROJECT-default-rtdb.firebaseio.com",
  projectId:         "YOUR_PROJECT",
  storageBucket:     "YOUR_PROJECT.appspot.com",
  messagingSenderId: "YOUR_SENDER_ID",
  appId:             "YOUR_APP_ID",
};
// ──────────────────────────────────────────────────────────────────────────────

// Firebase SDK imports (compat version — no bundler needed)
const FIREBASE_SCRIPTS = [
  "https://www.gstatic.com/firebasejs/10.7.0/firebase-app-compat.js",
  "https://www.gstatic.com/firebasejs/10.7.0/firebase-auth-compat.js",
  "https://www.gstatic.com/firebasejs/10.7.0/firebase-database-compat.js",
];

/** Load Firebase scripts dynamically, then initialise */
async function loadFirebase() {
  for (const src of FIREBASE_SCRIPTS) {
    await new Promise((res, rej) => {
      if (document.querySelector(`script[src="${src}"]`)) { res(); return; }
      const s = document.createElement('script');
      s.src = src; s.onload = res; s.onerror = rej;
      document.head.appendChild(s);
    });
  }

  if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
  window.db   = firebase.database();
  window.auth = firebase.auth();
  return { db: window.db, auth: window.auth };
}

/* ============================================================
   AUTH HELPERS
   ============================================================ */

/** Anonymous sign-in (fallback if phone auth not configured) */
async function signInAnonymously() {
  const cred = await firebase.auth().signInAnonymously();
  return cred.user;
}

/** Save technician profile to RTDB + localStorage */
async function saveTechnicianProfile(profile) {
  const key = profile.uid || profile.mobile.replace(/\D/g,'');
  localStorage.setItem('pt_profile', JSON.stringify({ ...profile, uid: key }));
  if (window.db) {
    await db.ref(`technicians/${key}`).set({
      name:        profile.name,
      mobile:      profile.mobile,
      techId:      profile.techId || '',
      uid:         key,
      registeredAt: Date.now(),
    });
  }
  return key;
}

/** Get current technician from localStorage */
function getCurrentTech() {
  try { return JSON.parse(localStorage.getItem('pt_profile') || 'null'); }
  catch { return null; }
}

/** Check if user is logged in */
function isLoggedIn() {
  return !!getCurrentTech();
}

/** Logout */
function logout() {
  localStorage.removeItem('pt_profile');
  if (window.auth) firebase.auth().signOut().catch(() => {});
  window.location.href = 'login.html';
}

/* ============================================================
   LOCATION SYNC HELPERS
   ============================================================ */

/** Push live location update for a technician */
async function pushLocation(uid, lat, lng, speed, accuracy, battery) {
  if (!window.db) return;
  await db.ref(`locations/${uid}`).set({
    lat, lng, speed: speed || 0,
    accuracy: accuracy || 0,
    battery:  battery  || null,
    ts: Date.now(),
  });
}

/** Listen to all live locations (for dashboard) */
function onLocationsUpdate(callback) {
  if (!window.db) return () => {};
  const ref = db.ref('locations');
  ref.on('value', snap => callback(snap.val() || {}));
  return () => ref.off();
}

/** Listen to all technicians (for dashboard list) */
function onTechniciansUpdate(callback) {
  if (!window.db) return () => {};
  const ref = db.ref('technicians');
  ref.on('value', snap => callback(snap.val() || {}));
  return () => ref.off();
}

/* ============================================================
   JOURNEY SYNC HELPERS
   ============================================================ */

/** Save completed journey to RTDB */
async function saveJourneyCloud(uid, journey) {
  if (!window.db) return;
  const key = `j_${journey.startTime}`;
  await db.ref(`journeys/${uid}/${key}`).set(journey);
}

/** Load all journeys for a technician from RTDB */
async function loadJourneysCloud(uid) {
  if (!window.db) return {};
  const snap = await db.ref(`journeys/${uid}`).once('value');
  return snap.val() || {};
}

/* ============================================================
   INDEXEDDB — local journey storage
   ============================================================ */

const IDB_NAME    = 'pathtrace';
const IDB_VERSION = 1;
const IDB_STORE   = 'journeys';

function openIDB() {
  return new Promise((res, rej) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'startTime' });
      }
    };
    req.onsuccess = e => res(e.target.result);
    req.onerror   = e => rej(e.target.error);
  });
}

async function idbSaveJourney(journey) {
  const db  = await openIDB();
  const tx  = db.transaction(IDB_STORE, 'readwrite');
  tx.objectStore(IDB_STORE).put(journey);
  return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; });
}

async function idbGetAllJourneys() {
  const db  = await openIDB();
  const tx  = db.transaction(IDB_STORE, 'readonly');
  const req = tx.objectStore(IDB_STORE).getAll();
  return new Promise((res, rej) => {
    req.onsuccess = () => res(req.result || []);
    req.onerror   = () => rej(req.error);
  });
}

async function idbDeleteJourney(startTime) {
  const db  = await openIDB();
  const tx  = db.transaction(IDB_STORE, 'readwrite');
  tx.objectStore(IDB_STORE).delete(startTime);
  return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; });
}
