/* =========================================================================
   eApel — Absensi Apel Face ID
   Sistem absensi apel dengan pengenalan wajah (face-api.js) + radius lokasi
   ========================================================================= */

/* ---------------------------- Storage layer ----------------------------
   Memakai window.storage (persistent storage bawaan artifact Claude) jika
   tersedia. Saat aplikasi ini di-deploy mandiri (mis. GitHub Pages), akan
   otomatis fallback ke localStorage supaya tetap berfungsi.
---------------------------------------------------------------------- */
const CLOUD = !!(window.storage && window.storage.get);
const KEYS = { config: 'eapel_config', pegawai: 'eapel_pegawai_db', absensi: 'eapel_absensi_db' };

async function storageGet(key) {
  if (CLOUD) {
    const r = await window.storage.get(key, true);
    if (!r) throw new Error('not found');
    return r.value;
  }
  const v = localStorage.getItem(key);
  if (v === null) throw new Error('not found');
  return v;
}
async function storageSet(key, value) {
  if (CLOUD) return window.storage.set(key, value, true);
  localStorage.setItem(key, value);
}

/* ------------------------------ App state ------------------------------ */
const DEFAULT_CONFIG = {
  namaTempat: 'Kantor Pusat',
  latitude: null,
  longitude: null,
  radius: 100,
  jamMulai: '07:00',
  jamSelesai: '08:00',
  adminPin: '123456'
};

let DB = { config: null, pegawai: {}, absensi: [] };
let PENDING_CAPTURE = null; // holds {match, position, jarak, dalamJam, now} while employee picks a manual area category
let ROLE = null;            // null | 'admin-login' | 'admin' | 'pegawai'
let ADMIN_PAGE = 'dashboard';
let PEGAWAI_VIEW = 'absen'; // 'absen' | 'daftar'
let SEARCH_PEGAWAI = '';
let FILTER_TANGGAL = '';
let FILTER_BAGIAN = '';
let FILTER_SEARCH = '';

let faceApiReady = false;
let modelLoadPromise = null;
let camStream = null;
const THRESHOLD = 0.5;
const MODEL_URL = 'https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js/weights/';

/* ------------------------------- Helpers -------------------------------- */
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function formatDate(iso) {
  try { return new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(iso)); }
  catch (e) { return iso; }
}
function formatDateTime(iso) {
  try { return new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso)); }
  catch (e) { return iso; }
}
function nowTimeStr() { const d = new Date(); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
function isWithinTime(now, start, end) { return now >= start && now <= end; }
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, toRad = x => x * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function toast(msg) {
  const root = document.getElementById('toastRoot');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}
function openModal(title, bodyHtml) {
  document.getElementById('modalRoot').innerHTML = `
  <div class="modal-backdrop" onclick="closeModal(event)">
    <div class="modal-card" onclick="event.stopPropagation()">
      <div class="modal-head"><h3>${title}</h3><button onclick="closeModal()" class="modal-close">&times;</button></div>
      <div class="modal-body">${bodyHtml}</div>
    </div>
  </div>`;
}
function closeModal() { document.getElementById('modalRoot').innerHTML = ''; }

/* ------------------------------- DB layer ------------------------------- */
async function loadDB() {
  try { DB.config = JSON.parse(await storageGet(KEYS.config)); }
  catch (e) { DB.config = { ...DEFAULT_CONFIG }; await storageSet(KEYS.config, JSON.stringify(DB.config)); }
  try { DB.pegawai = JSON.parse(await storageGet(KEYS.pegawai)); }
  catch (e) { DB.pegawai = {}; }
  try { DB.absensi = JSON.parse(await storageGet(KEYS.absensi)); }
  catch (e) { DB.absensi = []; }
}
async function saveConfig() { await storageSet(KEYS.config, JSON.stringify(DB.config)); }
async function savePegawai() { await storageSet(KEYS.pegawai, JSON.stringify(DB.pegawai)); }
async function saveAbsensi() { await storageSet(KEYS.absensi, JSON.stringify(DB.absensi)); }

/* ------------------------------ Face engine ------------------------------ */
function ensureFaceApi() {
  if (faceApiReady) return Promise.resolve();
  if (modelLoadPromise) return modelLoadPromise;
  modelLoadPromise = Promise.all([
    faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
    faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
    faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL)
  ]).then(() => { faceApiReady = true; });
  return modelLoadPromise;
}
function averageDescriptors(list) {
  const len = list[0].length, sum = new Float32Array(len);
  list.forEach(d => { for (let i = 0; i < len; i++) sum[i] += d[i]; });
  for (let i = 0; i < len; i++) sum[i] /= list.length;
  return sum;
}
function matchFace(desc) {
  let best = null, bestDist = Infinity;
  Object.values(DB.pegawai).forEach(p => {
    const d = faceapi.euclideanDistance(desc, Float32Array.from(p.descriptor));
    if (d < bestDist) { bestDist = d; best = p; }
  });
  if (best && bestDist < THRESHOLD) return { ...best, distance: bestDist };
  return null;
}
function grabSnapshot(video) {
  const canvas = document.getElementById('hiddenCanvas');
  const size = 240; canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d');
  const vw = video.videoWidth || 480, vh = video.videoHeight || 480;
  const side = Math.min(vw, vh), sx = (vw - side) / 2, sy = (vh - side) / 2;
  ctx.save();
  ctx.translate(size, 0); ctx.scale(-1, 1); // mirror to match preview
  ctx.drawImage(video, sx, sy, side, side, 0, 0, size, size);
  ctx.restore();
  return canvas.toDataURL('image/jpeg', 0.85);
}
function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Layanan lokasi tidak didukung oleh browser ini.'));
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error('Waktu tunggu lokasi habis. Pastikan GPS/Location Service aktif dan izin lokasi diberikan.')); }
    }, 12000);
    navigator.geolocation.getCurrentPosition(
      pos => { if (!settled) { settled = true; clearTimeout(timer); resolve(pos); } },
      err => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  });
}
function locationErrorMessage(e) {
  if (e && e.code === 1) return 'Izin lokasi ditolak. Aktifkan izin lokasi untuk halaman ini di pengaturan browser, lalu muat ulang halaman.';
  if (e && e.code === 2) return 'Lokasi tidak dapat ditentukan. Pastikan GPS/Location Service perangkat aktif.';
  if (e && e.code === 3) return 'Waktu tunggu GPS habis. Coba lagi di area dengan sinyal GPS yang lebih baik.';
  return (e && e.message) || 'Gagal mengambil lokasi. Aktifkan izin lokasi pada browser.';
}

/* Proactively surface the browser's location permission prompt as soon as
   the attendance screen opens, instead of waiting until after the 3-second
   face scan — and show an inline warning if location is blocked/denied. */
function geoWarningHtml(msg) { return `<div class="geo-warning">📍 ${escapeHtml(msg)}</div>`; }
function renderGeoBannerFromState(state) {
  const el = document.getElementById('geoBanner');
  if (!el) return;
  if (state === 'denied') {
    el.innerHTML = geoWarningHtml('Izin lokasi diblokir untuk halaman ini. Aktifkan izin lokasi di pengaturan browser lalu muat ulang halaman agar sistem dapat memverifikasi radius saat absen.');
  } else if (state === 'prompt') {
    navigator.geolocation.getCurrentPosition(() => { if (el) el.innerHTML = ''; }, (err) => { if (el) el.innerHTML = geoWarningHtml(locationErrorMessage(err)); }, { timeout: 8000 });
  } else {
    el.innerHTML = '';
  }
}
async function checkGeoStatus() {
  const el = document.getElementById('geoBanner');
  if (!el) return;
  if (!navigator.geolocation) { el.innerHTML = geoWarningHtml('Perangkat/browser ini tidak mendukung layanan lokasi.'); return; }
  if (navigator.permissions && navigator.permissions.query) {
    try {
      const status = await navigator.permissions.query({ name: 'geolocation' });
      renderGeoBannerFromState(status.state);
      status.onchange = () => renderGeoBannerFromState(status.state);
      return;
    } catch (e) { /* Permissions API not supported for geolocation — fall through */ }
  }
  navigator.geolocation.getCurrentPosition(() => { if (el) el.innerHTML = ''; }, (err) => { if (el) el.innerHTML = geoWarningHtml(locationErrorMessage(err)); }, { timeout: 8000 });
}

/* ------------------------------- Camera ------------------------------- */
async function startCamera() {
  const video = document.getElementById('camVideo');
  if (!video) return;
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 480 }, height: { ideal: 480 } }, audio: false });
    video.srcObject = camStream;
    await video.play();
  } catch (e) {
    const st = document.getElementById('statusText');
    if (st) st.textContent = 'Tidak dapat mengakses kamera. Periksa izin kamera pada browser.';
  }
}
function stopCamera() {
  if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; }
}

/* Runs a 3-second capture loop, sampling face descriptors. */
async function runCapture(videoId, ringId) {
  const video = document.getElementById(videoId);
  const ring = document.getElementById(ringId);
  const collected = [];
  const duration = 3000, start = performance.now();
  const circumference = 339.292;
  function tick() {
    const elapsed = performance.now() - start;
    const pct = Math.min(elapsed / duration, 1);
    if (ring) ring.style.strokeDashoffset = String(circumference * (1 - pct));
    if (elapsed < duration) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  const iv = setInterval(async () => {
    try {
      const det = await faceapi.detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 })).withFaceLandmarks().withFaceDescriptor();
      if (det) collected.push(det.descriptor);
    } catch (e) { /* ignore single-frame errors */ }
  }, 180);
  await new Promise(r => setTimeout(r, duration));
  clearInterval(iv);
  if (ring) ring.style.strokeDashoffset = '0';
  return collected;
}

/* ------------------------------- Router -------------------------------- */
function renderApp() {
  const app = document.getElementById('app');
  if (!ROLE) app.innerHTML = tplRoleSelect();
  else if (ROLE === 'admin-login') app.innerHTML = tplAdminLogin();
  else if (ROLE === 'admin') app.innerHTML = tplAdminShell();
  else if (ROLE === 'pegawai') app.innerHTML = tplPegawaiShell();

  if (ROLE === 'admin-login') setTimeout(() => document.getElementById('pinInput')?.focus(), 50);
  if (ROLE === 'pegawai') { stopCamera(); setTimeout(startCamera, 60); if (PEGAWAI_VIEW === 'absen') setTimeout(checkGeoStatus, 80); }
  else { stopCamera(); }
}

function selectRole(r) {
  if (r === 'admin') { ROLE = 'admin-login'; renderApp(); }
  else { ROLE = 'pegawai'; PEGAWAI_VIEW = 'absen'; renderApp(); }
}
function logout() { stopCamera(); ROLE = 'pegawai'; PEGAWAI_VIEW = 'absen'; ADMIN_PAGE = 'dashboard'; renderApp(); }
function goAdmin() { ROLE = 'admin-login'; renderApp(); }
function gotoAdmin(page) { ADMIN_PAGE = page; renderApp(); }

function submitPin() {
  const val = document.getElementById('pinInput').value;
  if (val === (DB.config.adminPin || DEFAULT_CONFIG.adminPin)) { ROLE = 'admin'; ADMIN_PAGE = 'dashboard'; renderApp(); }
  else { document.getElementById('pinError').textContent = 'PIN salah. Coba lagi.'; document.getElementById('pinInput').value = ''; document.getElementById('pinInput').focus(); }
}

/* ============================= TEMPLATES ============================= */

const ICONS = {
  seal: '<path d="M12 2a5 5 0 015 5c0 2.5-2 5-5 8-3-3-5-5.5-5-8a5 5 0 015-5zm0 2a3 3 0 00-3 3c0 1.4 1.2 3.2 3 5.3 1.8-2.1 3-3.9 3-5.3a3 3 0 00-3-3zM4 21c0-3 3.6-5 8-5s8 2 8 5v1H4v-1z"/>',
  user: '<path d="M12 12a5 5 0 100-10 5 5 0 000 10zm0 2c-4.4 0-8 2.2-8 5v3h16v-3c0-2.8-3.6-5-8-5z"/>',
  shield: '<path d="M12 2l8 3v6c0 5-3.4 9-8 11-4.6-2-8-6-8-11V5l8-3zm0 2.2L6 6.4V11c0 3.8 2.4 7 6 8.7 3.6-1.7 6-4.9 6-8.7V6.4l-6-2.2z"/>',
  dash: '<path d="M4 4h7v7H4V4zm9 0h7v4h-7V4zm0 7h7v9h-7v-9zM4 13h7v7H4v-7z"/>',
  people: '<path d="M9 12a4 4 0 100-8 4 4 0 000 8zm7-1a3 3 0 100-6 3 3 0 000 6zM9 14c-4 0-7 2-7 4.5V21h14v-2.5c0-2.5-3-4.5-7-4.5zm7 .2c2.6.5 4 2 4 4.3V21h-3v-2.5c0-1.6-.5-2.9-1.6-4.1.2-.1.4-.2.6-.2z"/>',
  report: '<path d="M6 2h9l5 5v15H6V2zm8 1.5V8h4.5L14 3.5zM8 13h8v2H8v-2zm0 4h8v2H8v-2zm0-8h4v2H8V9z"/>',
  gear: '<path d="M12 8a4 4 0 100 8 4 4 0 000-8zm9 4a7.1 7.1 0 01-.1 1.2l2 1.6-2 3.4-2.4-1a7.3 7.3 0 01-2 1.2l-.3 2.6H10.8l-.3-2.6a7.3 7.3 0 01-2-1.2l-2.4 1-2-3.4 2-1.6A7.1 7.1 0 016 12c0-.4 0-.8.1-1.2l-2-1.6 2-3.4 2.4 1a7.3 7.3 0 012-1.2L10.8 2h2.4l.3 2.6c.7.3 1.4.7 2 1.2l2.4-1 2 3.4-2 1.6c.1.4.1.8.1 1.2z"/>',
  camera: '<path d="M9 3l-1.8 2H4a2 2 0 00-2 2v11a2 2 0 002 2h16a2 2 0 002-2V7a2 2 0 00-2-2h-3.2L15 3H9zm3 5a5 5 0 110 10 5 5 0 010-10zm0 2a3 3 0 100 6 3 3 0 000-6z"/>',
  check: '<circle cx="12" cy="12" r="10" fill="#1E8E5A"/><path d="M8 12.5l2.5 2.5L16 9" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  warn: '<circle cx="12" cy="12" r="10" fill="#B4790C"/><path d="M12 7v6" stroke="#fff" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="16.5" r="1.2" fill="#fff"/>',
  cross: '<circle cx="12" cy="12" r="10" fill="#C0392B"/><path d="M9 9l6 6M15 9l-6 6" stroke="#fff" stroke-width="2" stroke-linecap="round"/>'
};
function icon(name, cls) { return `<svg class="${cls||''}" viewBox="0 0 24 24">${ICONS[name]}</svg>`; }

function tplRoleSelect() {
  return `
  <div class="role-screen">
    <div class="role-brand">
      <div class="role-seal">${icon('seal')}</div>
      <h1>eApel</h1>
      <p>Absensi Apel · Pengenalan Wajah &amp; Radius Lokasi</p>
    </div>
    <div class="role-tiles">
      <button class="role-tile" onclick="selectRole('pegawai')">
        <div class="role-tile-icon">${icon('user')}</div>
        <h3>Pegawai</h3>
        <p>Rekam kehadiran apel dengan pemindaian wajah 3 detik.</p>
        <span class="go">Rekam Absensi →</span>
      </button>
      <button class="role-tile" onclick="selectRole('admin')">
        <div class="role-tile-icon">${icon('shield')}</div>
        <h3>Administrator</h3>
        <p>Kelola data pegawai, laporan absensi, dan konfigurasi lokasi.</p>
        <span class="go">Masuk Admin →</span>
      </button>
    </div>
    <div class="role-footer">Aplikasi Absensi Apel Face ID — dikembangkan &amp; dikelola melalui GitHub</div>
  </div>`;
}

function tplAdminLogin() {
  return `
  <div class="auth-screen">
    <div class="auth-card">
      <div class="role-seal">${icon('shield')}</div>
      <h2>Masuk Administrator</h2>
      <p>Masukkan PIN administrator untuk melanjutkan.</p>
      <input type="password" id="pinInput" maxlength="12" inputmode="numeric" placeholder="••••••" onkeydown="if(event.key==='Enter')submitPin()">
      <div class="error-text" id="pinError"></div>
      <button class="btn-primary" onclick="submitPin()">Masuk</button>
      <button class="btn-link" onclick="ROLE='pegawai';renderApp();">← Kembali</button>
      <p class="hint">PIN default: 123456 — ubah melalui menu Konfigurasi setelah masuk.</p>
    </div>
  </div>`;
}

/* --------------------------- Admin: shell ------------------------------ */
function tplAdminShell() {
  const pages = { dashboard: tplDashboard, pegawai: tplDaftarPegawai, laporan: tplLaporanAbsensi, konfigurasi: tplKonfigurasi };
  return `
  <div class="admin-layout">
    <aside class="sidebar">
      <div class="brand">
        <div class="mark">${icon('seal')}</div>
        <div class="brand-text"><b>eApel</b><span>Admin Panel</span></div>
      </div>
      <nav>
        <button class="navitem ${ADMIN_PAGE==='dashboard'?'active':''}" onclick="gotoAdmin('dashboard')">${icon('dash')}Dashboard</button>
        <button class="navitem ${ADMIN_PAGE==='pegawai'?'active':''}" onclick="gotoAdmin('pegawai')">${icon('people')}Daftar Pegawai</button>
        <button class="navitem ${ADMIN_PAGE==='laporan'?'active':''}" onclick="gotoAdmin('laporan')">${icon('report')}Laporan Absensi</button>
        <button class="navitem ${ADMIN_PAGE==='konfigurasi'?'active':''}" onclick="gotoAdmin('konfigurasi')">${icon('gear')}Konfigurasi</button>
      </nav>
      <button class="logout-btn" onclick="logout()">Keluar</button>
    </aside>
    <main class="admin-main">${pages[ADMIN_PAGE]()}</main>
  </div>`;
}

/* --------------------------- Admin: dashboard --------------------------- */
function tplDashboard() {
  const totalPegawai = Object.keys(DB.pegawai).length;
  const todayStr = new Date().toDateString();
  const today = DB.absensi.filter(r => new Date(r.timestamp).toDateString() === todayStr);
  const hadir = today.filter(r => r.status === 'hadir').length;
  const diluarJam = today.filter(r => r.status === 'diluar_jam').length;
  const luarArea = today.filter(r => r.status === 'luar_area').length;
  const recent = [...DB.absensi].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)).slice(0, 6);
  const cfg = DB.config;
  return `
  <div class="page-header">
    <div><p class="eyebrow">Ringkasan</p><h2>Dashboard</h2><p>Kondisi absensi apel hari ini.</p></div>
  </div>
  <div class="stat-grid">
    <div class="stat-card"><div class="num">${totalPegawai}</div><div class="lbl">Pegawai Terdaftar</div></div>
    <div class="stat-card accent"><div class="num">${hadir}</div><div class="lbl">Hadir Tepat Waktu (Hari Ini)</div></div>
    <div class="stat-card"><div class="num">${diluarJam}</div><div class="lbl">Di Luar Jam (Hari Ini)</div></div>
    <div class="stat-card"><div class="num">${luarArea}</div><div class="lbl">Luar Area / Kategori Manual</div></div>
  </div>
  <div class="two-col">
    <div class="card">
      <h3>Aktivitas Absensi Terbaru</h3>
      ${recent.length === 0 ? '<div class="empty">Belum ada aktivitas absensi.</div>' : recent.map(r => `
        <div class="activity-row">
          <div class="who"><b>${escapeHtml(r.nama)}</b><span>${escapeHtml(r.nip)} · ${escapeHtml(r.bagian)}</span></div>
          <div><span class="badge badge-${r.status}">${statusLabel(r.status)}</span></div>
          <div class="when">${formatDateTime(r.timestamp)}</div>
        </div>`).join('')}
    </div>
    <div class="card">
      <h3>Konfigurasi Lokasi</h3>
      <div class="activity-row"><div class="who"><b>Nama Tempat</b></div><div class="when">${escapeHtml(cfg.namaTempat)}</div></div>
      <div class="activity-row"><div class="who"><b>Batas Radius</b></div><div class="when">${cfg.radius} meter</div></div>
      <div class="activity-row"><div class="who"><b>Jam Absensi</b></div><div class="when">${cfg.jamMulai} – ${cfg.jamSelesai}</div></div>
      <div class="activity-row"><div class="who"><b>Koordinat</b></div><div class="when mono">${cfg.latitude!=null?cfg.latitude.toFixed(5)+', '+cfg.longitude.toFixed(5):'Belum diatur'}</div></div>
      <button class="btn-secondary" style="margin-top:14px;width:100%" onclick="gotoAdmin('konfigurasi')">Ubah Konfigurasi</button>
    </div>
  </div>`;
}
function statusLabel(s) { return s === 'hadir' ? 'Hadir' : s === 'diluar_jam' ? 'Di Luar Jam' : s === 'luar_area' ? 'Luar Area' : 'Ditolak'; }

/* --------------------------- Admin: pegawai ----------------------------- */
function tplDaftarPegawai() {
  return `
  <div class="page-header">
    <div><p class="eyebrow">Data Pegawai</p><h2>Daftar Pegawai</h2><p>Data pegawai yang telah merekam wajah melalui menu Rekam Data Pegawai.</p></div>
  </div>
  <input class="search-input" type="text" placeholder="Cari nama atau NIP…" oninput="onSearchPegawai(this.value)">
  <div class="table-wrap">
    <table>
      <thead><tr><th>Foto</th><th>Nama</th><th>NIP</th><th>Bagian</th><th>Face Descriptor</th><th>Tanggal Daftar</th><th></th></tr></thead>
      <tbody id="pegawaiTbody">${renderPegawaiRows()}</tbody>
    </table>
  </div>`;
}
function renderPegawaiRows() {
  const q = SEARCH_PEGAWAI.toLowerCase();
  const list = Object.values(DB.pegawai).filter(p => p.nama.toLowerCase().includes(q) || p.nip.includes(SEARCH_PEGAWAI));
  if (list.length === 0) return `<tr><td colspan="7" class="empty">Belum ada pegawai terdaftar.</td></tr>`;
  return list.sort((a,b)=>a.nama.localeCompare(b.nama)).map(p => `
    <tr>
      <td><img class="thumb" src="${p.foto}" alt=""></td>
      <td>${escapeHtml(p.nama)}</td>
      <td class="mono">${escapeHtml(p.nip)}</td>
      <td>${escapeHtml(p.bagian)}</td>
      <td><button class="badge-btn" onclick="showDescriptor('${p.nip}')">✓ Tersimpan (128d)</button></td>
      <td>${formatDate(p.tanggalDaftar)}</td>
      <td><button class="btn-danger-ghost" onclick="deletePegawai('${p.nip}')">Hapus</button></td>
    </tr>`).join('');
}
function onSearchPegawai(v) { SEARCH_PEGAWAI = v; document.getElementById('pegawaiTbody').innerHTML = renderPegawaiRows(); }
function showDescriptor(nip) {
  const p = DB.pegawai[nip];
  if (!p) return;
  const arr = p.descriptor.map(x => x.toFixed(5));
  openModal(`Face Descriptor — ${escapeHtml(p.nama)}`,
    `<p class="muted-sm">Vektor wajah 128-dimensi yang digunakan sistem untuk mencocokkan wajah pegawai saat absen.</p>
     <pre class="descriptor-pre">[${arr.join(', ')}]</pre>`);
}
function deletePegawai(nip) {
  const p = DB.pegawai[nip];
  if (!p) return;
  if (!confirm(`Hapus data pegawai "${p.nama}" (${nip})? Riwayat absensi yang sudah tercatat tidak akan terhapus.`)) return;
  delete DB.pegawai[nip];
  savePegawai().then(() => { document.getElementById('pegawaiTbody').innerHTML = renderPegawaiRows(); toast('Data pegawai dihapus.'); });
}

/* --------------------------- Admin: laporan ------------------------------ */
function getFilteredAbsensi() {
  return DB.absensi.filter(r => {
    if (FILTER_TANGGAL && new Date(r.timestamp).toISOString().slice(0, 10) !== FILTER_TANGGAL) return false;
    if (FILTER_BAGIAN && r.bagian !== FILTER_BAGIAN) return false;
    if (FILTER_SEARCH) {
      const q = FILTER_SEARCH.toLowerCase();
      if (!r.nama.toLowerCase().includes(q) && !r.nip.includes(FILTER_SEARCH)) return false;
    }
    return true;
  }).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
}
function tplLaporanAbsensi() {
  const bagianList = [...new Set(Object.values(DB.pegawai).map(p => p.bagian))];
  return `
  <div class="page-header">
    <div><p class="eyebrow">Laporan</p><h2>Laporan Absensi</h2><p>Riwayat hasil absensi apel seluruh pegawai.</p></div>
    <button class="btn-secondary" onclick="exportCSV()">⬇ Ekspor CSV</button>
  </div>
  <div class="filter-bar">
    <input type="date" onchange="FILTER_TANGGAL=this.value;renderLaporanTable();" value="${FILTER_TANGGAL}">
    <select onchange="FILTER_BAGIAN=this.value;renderLaporanTable();">
      <option value="">Semua Bagian</option>
      ${bagianList.map(b => `<option value="${escapeHtml(b)}" ${FILTER_BAGIAN===b?'selected':''}>${escapeHtml(b)}</option>`).join('')}
    </select>
    <input type="text" placeholder="Cari nama / NIP…" oninput="FILTER_SEARCH=this.value;renderLaporanTable();">
  </div>
  <div class="table-wrap">
    <table>
      <thead><tr><th>Timestamp</th><th>Nama</th><th>NIP</th><th>Bagian</th><th>Lokasi Absensi</th><th>Keterangan</th></tr></thead>
      <tbody id="laporanTbody">${renderLaporanRows()}</tbody>
    </table>
  </div>`;
}
function renderLaporanRows() {
  const rows = getFilteredAbsensi();
  if (rows.length === 0) return `<tr><td colspan="6" class="empty">Tidak ada data absensi untuk filter ini.</td></tr>`;
  return rows.map(r => `
    <tr>
      <td class="mono">${formatDateTime(r.timestamp)}</td>
      <td>${escapeHtml(r.nama)}</td>
      <td class="mono">${escapeHtml(r.nip)}</td>
      <td>${escapeHtml(r.bagian)}</td>
      <td>${r.lat!=null ? `${Math.round(r.jarak||0)} m dari titik &middot; <a class="btn-link" style="text-decoration:underline" href="https://www.google.com/maps?q=${r.lat},${r.lng}" target="_blank" rel="noopener">Lihat Peta</a>` : '—'}</td>
      <td><span class="badge badge-${r.status}">${escapeHtml(r.keterangan)}</span></td>
    </tr>`).join('');
}
function renderLaporanTable() { document.getElementById('laporanTbody').innerHTML = renderLaporanRows(); }
function exportCSV() {
  const rows = getFilteredAbsensi();
  const header = ['Timestamp', 'Nama', 'NIP', 'Bagian', 'Latitude', 'Longitude', 'Jarak(m)', 'Keterangan'];
  const lines = [header.join(',')];
  rows.forEach(r => lines.push([
    r.timestamp, `"${r.nama}"`, r.nip, `"${r.bagian}"`, r.lat ?? '', r.lng ?? '',
    r.jarak != null ? Math.round(r.jarak) : '', `"${(r.keterangan || '').replace(/"/g, '""')}"`
  ].join(',')));
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = 'laporan-absensi-apel.csv'; a.click();
  URL.revokeObjectURL(url);
}

/* --------------------------- Admin: konfigurasi -------------------------- */
function tplKonfigurasi() {
  const c = DB.config;
  return `
  <div class="page-header">
    <div><p class="eyebrow">Pengaturan</p><h2>Konfigurasi</h2><p>Atur lokasi tempat apel, radius absensi, dan jam absensi.</p></div>
  </div>
  <div class="card" style="max-width:640px">
    <div class="field">
      <label>Nama Tempat</label>
      <input id="cfgNama" type="text" value="${escapeHtml(c.namaTempat)}" placeholder="cth. Lapangan Apel Kantor Pusat">
    </div>
    <div class="field-row">
      <div class="field"><label>Latitude</label><input id="cfgLat" type="text" value="${c.latitude ?? ''}" placeholder="-6.200000"></div>
      <div class="field"><label>Longitude</label><input id="cfgLng" type="text" value="${c.longitude ?? ''}" placeholder="106.816666"></div>
    </div>
    <button class="btn-secondary" id="geoBtn" onclick="useCurrentLocation()">📍 Gunakan Lokasi Saat Ini</button>
    <div class="field" style="margin-top:18px">
      <label>Batas Radius Absensi (meter)</label>
      <input id="cfgRadius" type="number" min="5" value="${c.radius}">
      <div class="desc">Pegawai harus berada dalam radius ini dari titik lokasi untuk dapat absen.</div>
    </div>
    <div class="field-row">
      <div class="field"><label>Jam Mulai Absensi</label><input id="cfgJamMulai" type="time" value="${c.jamMulai}"></div>
      <div class="field"><label>Jam Selesai Absensi</label><input id="cfgJamSelesai" type="time" value="${c.jamSelesai}"></div>
    </div>
    <div class="field">
      <label>PIN Administrator</label>
      <input id="cfgPin" type="text" maxlength="12" value="${escapeHtml(c.adminPin)}">
      <div class="desc">Digunakan untuk masuk ke panel Administrator.</div>
    </div>
    <button class="btn-primary btn-block" onclick="saveKonfigurasi()">Simpan Konfigurasi</button>
  </div>`;
}
async function useCurrentLocation() {
  const btn = document.getElementById('geoBtn');
  btn.disabled = true; btn.textContent = 'Mengambil lokasi…';
  try {
    const pos = await getPosition();
    document.getElementById('cfgLat').value = pos.coords.latitude.toFixed(6);
    document.getElementById('cfgLng').value = pos.coords.longitude.toFixed(6);
    toast('Lokasi saat ini berhasil diambil.');
  } catch (e) { alert('Gagal mengambil lokasi. Pastikan izin lokasi browser diaktifkan.'); }
  btn.disabled = false; btn.textContent = '📍 Gunakan Lokasi Saat Ini';
}
async function saveKonfigurasi() {
  const lat = parseFloat(document.getElementById('cfgLat').value);
  const lng = parseFloat(document.getElementById('cfgLng').value);
  DB.config = {
    namaTempat: document.getElementById('cfgNama').value.trim() || 'Kantor',
    latitude: isNaN(lat) ? null : lat,
    longitude: isNaN(lng) ? null : lng,
    radius: parseInt(document.getElementById('cfgRadius').value) || 100,
    jamMulai: document.getElementById('cfgJamMulai').value || '07:00',
    jamSelesai: document.getElementById('cfgJamSelesai').value || '08:00',
    adminPin: document.getElementById('cfgPin').value.trim() || DEFAULT_CONFIG.adminPin
  };
  await saveConfig();
  toast('Konfigurasi berhasil disimpan.');
}

/* ============================ PEGAWAI VIEWS ============================ */
function tplPegawaiShell() {
  return `
  <div class="pegawai-layout">
    <header class="pegawai-header">
      <div class="brand-mini"><div class="mark">${icon('seal')}</div><b>eApel</b></div>
      <button class="admin-entry" onclick="goAdmin()" title="Masuk Administrator" aria-label="Masuk Administrator">${icon('shield')}</button>
    </header>
    <main class="pegawai-main">
      ${PEGAWAI_VIEW === 'absen' ? tplRekamAbsensi() : tplRekamPegawai()}
    </main>
  </div>`;
}

function tplRekamAbsensi() {
  return `
  <div class="absen-wrap">
    <p class="eyebrow">eApel · Apel Pagi</p>
    <h2>Absensi Wajah</h2>
    <p class="sub">Posisikan wajah di dalam bingkai, lalu tekan mulai. Proses berlangsung 3 detik.</p>
    <div id="geoBanner"></div>
    <div class="cam-frame">
      <video id="camVideo" autoplay playsinline muted></video>
      <svg class="ring-overlay" viewBox="0 0 120 120">
        <circle class="ring-track" cx="60" cy="60" r="54"></circle>
        <circle id="ringProgress" class="ring-progress" cx="60" cy="60" r="54"></circle>
      </svg>
    </div>
    <div class="status-text" id="statusText">Kamera siap. Tekan "Mulai Absen".</div>
    <button class="btn-gold btn-block" id="startBtn" onclick="beginAbsenCapture()">Mulai Absen</button>
    <div id="resultArea"></div>
    <p class="small-note">Wajah tidak dikenali? Sistem akan menawarkan opsi untuk merekam data pegawai baru.</p>
  </div>`;
}

function setStatus(msg) { const el = document.getElementById('statusText'); if (el) el.textContent = msg; }

async function beginAbsenCapture() {
  const btn = document.getElementById('startBtn');
  const resultArea = document.getElementById('resultArea');
  if (!btn) return;
  btn.disabled = true;
  resultArea.innerHTML = '';
  setStatus('Memuat model pengenalan wajah…');
  try { await ensureFaceApi(); } catch (e) { setStatus('Gagal memuat model. Periksa koneksi internet.'); btn.disabled = false; return; }
  setStatus('Arahkan wajah ke kamera…');
  const collected = await runCapture('camVideo', 'ringProgress');
  btn.disabled = false;

  if (collected.length === 0) {
    setStatus('Pemindaian selesai.');
    showNotRecognized('Wajah tidak terdeteksi. Pastikan pencahayaan cukup dan wajah terlihat jelas di dalam bingkai.');
    return;
  }
  const avgDesc = averageDescriptors(collected);
  const match = matchFace(avgDesc);
  if (!match) {
    setStatus('Pemindaian selesai.');
    showNotRecognized('Wajah tidak dikenali dalam database pegawai.');
    return;
  }

  setStatus('Wajah dikenali. Memeriksa lokasi GPS…');
  let position;
  try { position = await getPosition(); }
  catch (e) { setStatus('Pemindaian selesai.'); showResultDanger('Gagal Mengambil Lokasi', locationErrorMessage(e)); return; }

  const cfg = DB.config;
  let jarak = null, dalamRadius = true;
  if (cfg.latitude != null && cfg.longitude != null) {
    jarak = haversine(position.coords.latitude, position.coords.longitude, cfg.latitude, cfg.longitude);
    dalamRadius = jarak <= cfg.radius;
  }
  const now = nowTimeStr();
  const dalamJam = isWithinTime(now, cfg.jamMulai, cfg.jamSelesai);

  if (!dalamRadius) {
    PENDING_CAPTURE = { match, position, jarak, dalamJam, now };
    setStatus('Lokasi di luar radius. Pilih keterangan kehadiran.');
    showAreaChooser(jarak);
    return;
  }

  let status, keterangan;
  if (!dalamJam) { status = 'diluar_jam'; keterangan = `Hadir - Di luar jam absensi (${now})`; }
  else { status = 'hadir'; keterangan = 'Hadir - Tepat waktu'; }

  const record = {
    id: genId(), timestamp: new Date().toISOString(), nip: match.nip, nama: match.nama, bagian: match.bagian,
    lat: position.coords.latitude, lng: position.coords.longitude, jarak, keterangan, status
  };
  DB.absensi.push(record);
  await saveAbsensi();
  setStatus('Absensi tercatat.');
  showResultRecord(record, jarak);
}

const AREA_CATEGORIES = [
  { key: 'apel_gabungan', label: 'Apel Gabungan' },
  { key: 'senam', label: 'Senam' },
  { key: 'tugas_luar', label: 'Tugas Luar' },
  { key: 'wfh', label: 'WFH' }
];
function showAreaChooser(jarak) {
  document.getElementById('resultArea').innerHTML = `
    <div class="result-card warn area-chooser">
      <div class="head">${icon('warn')}<h4>Lokasi Di Luar Radius</h4></div>
      <p class="note">Jarak Anda sekitar ${Math.round(jarak)} m dari titik lokasi (batas ${DB.config.radius} m). Pilih keterangan berikut agar absensi tetap tercatat:</p>
      <div class="area-options">
        ${AREA_CATEGORIES.map(o => `<button class="area-opt" onclick="confirmAreaChoice('${o.key}')">${escapeHtml(o.label)}</button>`).join('')}
      </div>
      <div class="result-actions"><button class="btn-link" onclick="cancelAreaChoice()">Batal &amp; Ulangi Pemindaian</button></div>
    </div>`;
}
async function confirmAreaChoice(key) {
  if (!PENDING_CAPTURE) return;
  const { match, position, jarak, dalamJam, now } = PENDING_CAPTURE;
  const cat = AREA_CATEGORIES.find(c => c.key === key);
  const label = cat ? cat.label : key;
  let keterangan = `Hadir - ${label} (Di luar radius, jarak ${Math.round(jarak)} m)`;
  if (!dalamJam) keterangan += ` · Di luar jam absensi (${now})`;
  const record = {
    id: genId(), timestamp: new Date().toISOString(), nip: match.nip, nama: match.nama, bagian: match.bagian,
    lat: position.coords.latitude, lng: position.coords.longitude, jarak, keterangan, status: 'luar_area', kategori: key, kategoriLabel: label
  };
  DB.absensi.push(record);
  await saveAbsensi();
  PENDING_CAPTURE = null;
  setStatus('Absensi tercatat.');
  showResultRecord(record, jarak);
}
function cancelAreaChoice() {
  PENDING_CAPTURE = null;
  document.getElementById('resultArea').innerHTML = '';
  beginAbsenCapture();
}

function showNotRecognized(msg) {
  document.getElementById('resultArea').innerHTML = `
    <div class="not-recognized">
      <p>⚠ ${escapeHtml(msg)}</p>
      <div class="btns">
        <button class="btn-primary" onclick="beginAbsenCapture()">Coba Lagi</button>
        <button class="btn-secondary" onclick="gotoRekamPegawai()">Rekam Data Pegawai</button>
      </div>
    </div>`;
}
function showResultDanger(title, msg) {
  document.getElementById('resultArea').innerHTML = `
    <div class="result-card danger">
      <div class="head">${icon('cross')}<h4>${escapeHtml(title)}</h4></div>
      <p style="margin:0;font-size:13.5px;color:#8a2d20">${escapeHtml(msg)}</p>
      <div class="result-actions"><button class="btn-primary" onclick="beginAbsenCapture()">Coba Lagi</button></div>
    </div>`;
}
function showResultRecord(r, jarak) {
  const map = {
    hadir: { cls: 'success', ic: 'check', title: 'Absensi Berhasil' },
    diluar_jam: { cls: 'warn', ic: 'warn', title: 'Absensi Tercatat — Di Luar Jam' },
    luar_area: { cls: 'warn', ic: 'warn', title: 'Absensi Tercatat — Luar Area' },
    ditolak: { cls: 'danger', ic: 'cross', title: 'Absensi Ditolak' }
  }[r.status];
  document.getElementById('resultArea').innerHTML = `
    <div class="result-card ${map.cls}">
      <div class="head">${icon(map.ic)}<h4>${map.title}</h4></div>
      <dl>
        <div><dt>Nama</dt><dd>${escapeHtml(r.nama)}</dd></div>
        <div><dt>NIP</dt><dd class="mono">${escapeHtml(r.nip)}</dd></div>
        <div><dt>Bagian</dt><dd>${escapeHtml(r.bagian)}</dd></div>
        <div><dt>Waktu</dt><dd>${formatDateTime(r.timestamp)}</dd></div>
        ${jarak != null ? `<div><dt>Jarak dari lokasi</dt><dd>${Math.round(jarak)} m</dd></div>` : ''}
        ${r.kategoriLabel ? `<div><dt>Kategori</dt><dd>${escapeHtml(r.kategoriLabel)}</dd></div>` : ''}
        <div><dt>Keterangan</dt><dd>${escapeHtml(r.keterangan)}</dd></div>
      </dl>
      <div class="result-actions"><button class="btn-secondary" onclick="document.getElementById('resultArea').innerHTML='';setStatus('Kamera siap. Tekan &quot;Mulai Absen&quot;.');">Selesai</button></div>
    </div>`;
}

function gotoRekamPegawai() { PEGAWAI_VIEW = 'daftar'; renderApp(); }
function gotoRekamAbsensi() { PEGAWAI_VIEW = 'absen'; renderApp(); }

function tplRekamPegawai() {
  return `
  <div class="absen-wrap">
    <button class="btn-link back-link" onclick="gotoRekamAbsensi()">← Kembali ke Rekam Absensi</button>
    <p class="eyebrow">Pendaftaran</p>
    <h2>Rekam Data Pegawai</h2>
    <p class="sub">Isi data lalu rekam wajah selama 3 detik. NIP yang sudah terdaftar tidak dapat didaftarkan ulang.</p>
    <div class="reg-form">
      <div class="field"><label>NIP</label><input id="regNip" type="text" placeholder="Nomor Induk Pegawai"></div>
      <div class="field"><label>Nama Lengkap</label><input id="regNama" type="text" placeholder="Nama pegawai"></div>
      <div class="field"><label>Bagian</label><input id="regBagian" type="text" placeholder="cth. Sekretariat, Keuangan, dst."></div>
      <div class="cam-frame">
        <video id="camVideo" autoplay playsinline muted></video>
        <svg class="ring-overlay" viewBox="0 0 120 120">
          <circle class="ring-track" cx="60" cy="60" r="54"></circle>
          <circle id="ringProgress" class="ring-progress" cx="60" cy="60" r="54"></circle>
        </svg>
      </div>
      <div class="status-text" id="statusText">Lengkapi data lalu tekan tombol di bawah untuk merekam wajah.</div>
      <div class="error-text" id="regError"></div>
      <button class="btn-gold btn-block" id="regSubmitBtn" onclick="submitRegistration()">Rekam Wajah &amp; Simpan (3 detik)</button>
      <div id="regResultArea"></div>
    </div>
  </div>`;
}

async function submitRegistration() {
  const nip = document.getElementById('regNip').value.trim();
  const nama = document.getElementById('regNama').value.trim();
  const bagian = document.getElementById('regBagian').value.trim();
  const errEl = document.getElementById('regError');
  errEl.textContent = '';
  if (!nip || !nama || !bagian) { errEl.textContent = 'Semua kolom (NIP, Nama, Bagian) wajib diisi.'; return; }
  if (DB.pegawai[nip]) { errEl.textContent = `NIP ${nip} sudah terdaftar atas nama ${DB.pegawai[nip].nama}.`; return; }

  const btn = document.getElementById('regSubmitBtn');
  btn.disabled = true;
  setStatus('Memuat model pengenalan wajah…');
  try { await ensureFaceApi(); } catch (e) { setStatus('Gagal memuat model. Periksa koneksi internet.'); btn.disabled = false; return; }
  setStatus('Menangkap wajah, tetap di depan kamera…');
  const collected = await runCapture('camVideo', 'ringProgress');
  btn.disabled = false;

  if (collected.length === 0) {
    setStatus('Wajah tidak terdeteksi. Pastikan pencahayaan cukup dan coba lagi.');
    return;
  }
  const avgDesc = averageDescriptors(collected);
  const dup = matchFace(avgDesc);
  if (dup) {
    setStatus('Pemindaian selesai.');
    errEl.textContent = `Wajah ini sudah terdaftar atas nama ${dup.nama} (NIP ${dup.nip}).`;
    return;
  }
  const video = document.getElementById('camVideo');
  const snapshot = grabSnapshot(video);
  DB.pegawai[nip] = { nip, nama, bagian, foto: snapshot, descriptor: Array.from(avgDesc), tanggalDaftar: new Date().toISOString() };
  await savePegawai();
  setStatus('Data pegawai berhasil disimpan.');
  document.getElementById('regResultArea').innerHTML = `
    <div class="result-card success">
      <div class="head">${icon('check')}<h4>Pendaftaran Berhasil</h4></div>
      <p style="margin:0;font-size:13.5px">Data ${escapeHtml(nama)} (${escapeHtml(nip)}) telah tersimpan. Silakan lanjut merekam absensi.</p>
      <div class="result-actions"><button class="btn-primary" onclick="gotoRekamAbsensi()">Ke Rekam Absensi</button></div>
    </div>`;
}

/* -------------------------------- Init ---------------------------------- */
async function init() {
  await loadDB();
  document.getElementById('boot').classList.add('hidden');
  ROLE = 'pegawai';
  PEGAWAI_VIEW = 'absen';
  renderApp();
}
window.addEventListener('DOMContentLoaded', init);
window.addEventListener('beforeunload', stopCamera);
