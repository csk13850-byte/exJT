/**
 * PathTrace — auth.js
 * Handles login, register, OTP simulation, and profile management.
 * Uses simulated OTP (123456) since Firebase Phone Auth requires billing.
 * Swap in real Firebase Phone Auth by enabling it in the console.
 */

const SIMULATED_OTP = '123456';
let loginStep       = 1; // 1 = enter mobile, 2 = enter OTP
let pendingMobile   = '';

/* ── on load: redirect if already logged in ── */
document.addEventListener('DOMContentLoaded', async () => {
  if (isLoggedIn() && !window.location.pathname.includes('login')) return;
  if (isLoggedIn() && window.location.pathname.includes('login')) {
    window.location.href = 'index.html';
    return;
  }
  // Load Firebase (non-blocking — app works without it)
  loadFirebase().catch(() => console.warn('Firebase not configured — running in local mode.'));
});

/* ── tab switcher ── */
function switchTab(tab) {
  document.getElementById('loginForm').style.display    = tab === 'login'    ? 'flex' : 'none';
  document.getElementById('registerForm').style.display = tab === 'register' ? 'flex' : 'none';
  document.getElementById('tabLogin').classList.toggle('active',    tab === 'login');
  document.getElementById('tabRegister').classList.toggle('active', tab === 'register');
  clearMessages();
}

/* ── LOGIN ── */
async function handleLogin() {
  clearMessages();
  const mobile = document.getElementById('loginMobile').value.trim();

  if (loginStep === 1) {
    // Validate mobile
    if (!mobile || mobile.replace(/\D/g,'').length < 7) {
      return showError('Please enter a valid mobile number.');
    }
    pendingMobile = mobile;

    // Check if registered locally
    const stored = getStoredUsers();
    const user   = Object.values(stored).find(u => u.mobile.replace(/\D/g,'') === mobile.replace(/\D/g,''));
    if (!user) return showError('Mobile number not registered. Please register first.');

    // Simulate OTP send
    document.getElementById('otpSection').classList.add('show');
    document.getElementById('loginBtn').textContent = 'Verify OTP';
    showSuccess(`OTP sent to ${mobile}. (Demo: use 123456)`);
    loginStep = 2;

  } else {
    // Step 2: verify OTP
    const otp = document.getElementById('loginOtp').value.trim();
    if (otp !== SIMULATED_OTP) return showError('Invalid OTP. Demo OTP is 123456.');

    const stored = getStoredUsers();
    const uid    = Object.keys(stored).find(k => stored[k].mobile.replace(/\D/g,'') === pendingMobile.replace(/\D/g,''));
    const user   = stored[uid];

    localStorage.setItem('pt_profile', JSON.stringify(user));
    showSuccess('Login successful! Redirecting…');
    setTimeout(() => window.location.href = 'index.html', 1200);
  }
}

/* ── REGISTER ── */
async function handleRegister() {
  clearMessages();
  const name   = document.getElementById('regName').value.trim();
  const mobile = document.getElementById('regMobile').value.trim();
  const techId = document.getElementById('regTechId').value.trim();

  if (!name)   return showError('Please enter your full name.');
  if (!mobile || mobile.replace(/\D/g,'').length < 7) return showError('Please enter a valid mobile number.');

  const uid     = 'tech_' + mobile.replace(/\D/g,'') + '_' + Date.now();
  const profile = { uid, name, mobile, techId: techId || `TECH-${Math.floor(Math.random()*9000+1000)}`, registeredAt: Date.now() };

  // Save locally
  const stored  = getStoredUsers();
  // Check duplicate
  const dup = Object.values(stored).find(u => u.mobile.replace(/\D/g,'') === mobile.replace(/\D/g,''));
  if (dup) return showError('This mobile number is already registered. Please login.');

  stored[uid] = profile;
  localStorage.setItem('pt_users', JSON.stringify(stored));

  // Try save to Firebase
  saveTechnicianProfile(profile).catch(() => {});

  showSuccess('Account created! Please login.');
  setTimeout(() => switchTab('login'), 1500);
}

/* ── helpers ── */
function getStoredUsers() {
  try { return JSON.parse(localStorage.getItem('pt_users') || '{}'); }
  catch { return {}; }
}
function showError(msg) {
  const el = document.getElementById('errorBox');
  el.textContent = msg; el.classList.add('show');
}
function showSuccess(msg) {
  const el = document.getElementById('successBox');
  el.textContent = msg; el.classList.add('show');
}
function clearMessages() {
  document.getElementById('errorBox').classList.remove('show');
  document.getElementById('successBox').classList.remove('show');
}
