// =============================================================================
// app.js — station config, dump1090/readsb polling, geo math, panel dragging,
// and all DOM rendering. Talks to the 3D scope through RadarScene's small API.
// =============================================================================
import { RadarScene } from "./radar.js";

const STORAGE_KEY = "adsb-dash-config-v1";

const DEFAULT_CONFIG = {
  url: "http://localhost:8080/data/aircraft.json",
  lat: null,
  lon: null,
  altFt: 0,
  pollMs: 1000,
  ringsNm: [25, 50, 100, 150],
  exaggeration: 10,
  showTrails: true,
};

// -----------------------------------------------------------------------------
// Geo helpers — receiver-centered local East/North/Up
// -----------------------------------------------------------------------------
const NM_PER_KM = 1 / 1.852;

function toRad(d){ return (d * Math.PI) / 180; }

function haversineNm(lat1, lon1, lat2, lon2){
  const R_km = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R_km * c * NM_PER_KM;
}

function bearingDeg(lat1, lon1, lat2, lon2){
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
            Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  const brng = (Math.atan2(y, x) * 180) / Math.PI;
  return (brng + 360) % 360;
}

function localEastNorthKm(lat0, lon0, lat, lon){
  const R_km = 6371;
  const east = toRad(lon - lon0) * Math.cos(toRad(lat0)) * R_km;
  const north = toRad(lat - lat0) * R_km;
  return { east, north };
}

// -----------------------------------------------------------------------------
// Config persistence
// -----------------------------------------------------------------------------
function loadConfig(){
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}
function saveConfig(cfg){
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg)); } catch { /* ignore */ }
}

// -----------------------------------------------------------------------------
// Application state
// -----------------------------------------------------------------------------
const state = {
  config: loadConfig(),
  aircraft: new Map(),      // hex -> normalized record
  selectedHex: null,
  connected: false,
  startTime: Date.now(),
  lastMessages: null,
  lastMessagesAt: null,
  msgsPerSec: null,
  totalSeenHexes: new Set(),
  maxAltFt: 0,
  maxRangeNm: 0,
  pollTimer: null,
};

const radarScene = new RadarScene(document.getElementById("scope-mount"));

// -----------------------------------------------------------------------------
// Normalizing dump1090 / dump1090-fa / readsb aircraft.json records
// -----------------------------------------------------------------------------
function normalize(raw){
  const alt = numOrNull(raw.altitude ?? raw.alt_baro ?? raw.alt_geom);
  const gs = numOrNull(raw.speed ?? raw.gs);
  const track = numOrNull(raw.track ?? raw.true_heading ?? raw.mag_heading);
  const vrate = numOrNull(raw.vert_rate ?? raw.baro_rate ?? raw.geom_rate);
  const lat = numOrNull(raw.lat);
  const lon = numOrNull(raw.lon);
  const squawk = raw.squawk ? String(raw.squawk) : null;
  return {
    hex: raw.hex,
    flight: (raw.flight || "").trim() || null,
    lat, lon,
    altFt: alt,
    gsKt: gs,
    trackDeg: track,
    vrateFpm: vrate,
    squawk,
    category: raw.category || null,
    emergency: squawk === "7500" || squawk === "7600" || squawk === "7700",
  };
}
function numOrNull(v){
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

// -----------------------------------------------------------------------------
// Polling
// -----------------------------------------------------------------------------
async function pollOnce(){
  const { url } = state.config;
  if (!url) return;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(url, { cache: "no-store", signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    handleData(data);
    setConnected(true);
  } catch (err){
    setConnected(false);
  }
}

function handleData(data){
  const list = Array.isArray(data.aircraft) ? data.aircraft : [];
  const now = Date.now();

  // messages/sec
  if (typeof data.messages === "number"){
    if (state.lastMessages != null && state.lastMessagesAt != null){
      const dMsg = data.messages - state.lastMessages;
      const dSec = (now - state.lastMessagesAt) / 1000;
      if (dSec > 0 && dMsg >= 0) state.msgsPerSec = dMsg / dSec;
    }
    state.lastMessages = data.messages;
    state.lastMessagesAt = now;
  }

  const { lat: rLat, lon: rLon, altFt: rAlt } = state.config;
  const haveStation = typeof rLat === "number" && typeof rLon === "number";

  state.aircraft.clear();
  for (const raw of list){
    const ac = normalize(raw);
    if (!ac.hex) continue;
    state.totalSeenHexes.add(ac.hex);
    if (ac.altFt != null) state.maxAltFt = Math.max(state.maxAltFt, ac.altFt);

    if (haveStation && ac.lat != null && ac.lon != null){
      const { east, north } = localEastNorthKm(rLat, rLon, ac.lat, ac.lon);
      ac.eastKm = east;
      ac.northKm = north;
      ac.distNm = haversineNm(rLat, rLon, ac.lat, ac.lon);
      ac.brgDeg = bearingDeg(rLat, rLon, ac.lat, ac.lon);
      state.maxRangeNm = Math.max(state.maxRangeNm, ac.distNm);
    }
    state.aircraft.set(ac.hex, ac);
  }

  pushRadar();
  renderList();
  renderTarget();
  renderStats();
}

function pushRadar(){
  const items = [];
  for (const ac of state.aircraft.values()){
    if (ac.eastKm == null || ac.northKm == null) continue;
    items.push({
      hex: ac.hex,
      eastKm: ac.eastKm,
      northKm: ac.northKm,
      altFt: ac.altFt ?? 0,
      headingDeg: ac.trackDeg ?? 0,
      emergency: ac.emergency,
    });
  }
  radarScene.setSelected(state.selectedHex);
  radarScene.updateAircraft(items);
}

function setConnected(ok){
  state.connected = ok;
  const dot = document.getElementById("conn-dot");
  const label = document.getElementById("conn-label");
  dot.classList.toggle("live", ok);
  label.textContent = ok ? "LIVE" : "NO SIGNAL";
}

function startPolling(){
  stopPolling();
  pollOnce();
  state.pollTimer = setInterval(pollOnce, Math.max(250, state.config.pollMs || 1000));
}
function stopPolling(){
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

// -----------------------------------------------------------------------------
// Rendering — aircraft list
// -----------------------------------------------------------------------------
const listEl = document.getElementById("aircraft-list");
const listCountEl = document.getElementById("list-count");

function renderList(){
  const items = [...state.aircraft.values()].sort((a, b) => (a.distNm ?? 1e9) - (b.distNm ?? 1e9));
  listCountEl.textContent = items.length;

  if (items.length === 0){
    listEl.innerHTML = `<div class="aircraft-list-empty">NO TRACKS</div>`;
    return;
  }

  listEl.innerHTML = items.map(ac => {
    const cls = ["aircraft-row"];
    if (ac.hex === state.selectedHex) cls.push("selected");
    if (ac.emergency) cls.push("emergency");
    const flight = ac.flight || ac.hex.toUpperCase();
    const alt = ac.altFt != null ? Math.round(ac.altFt).toLocaleString() : "—";
    const gs = ac.gsKt != null ? Math.round(ac.gsKt) : "—";
    const dist = ac.distNm != null ? ac.distNm.toFixed(0) + "nm" : "—";
    return `<div class="${cls.join(" ")}" data-hex="${ac.hex}">
      <span>${escapeHtml(flight)}</span><span>${alt}</span><span>${gs}</span><span>${dist}</span>
    </div>`;
  }).join("");
}

listEl.addEventListener("click", (e) => {
  const row = e.target.closest("[data-hex]");
  if (!row) return;
  state.selectedHex = row.dataset.hex;
  renderList();
  renderTarget();
  radarScene.setSelected(state.selectedHex);
  radarScene.focusOn(state.selectedHex);
});

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// -----------------------------------------------------------------------------
// Rendering — target detail panel
// -----------------------------------------------------------------------------
const targetEmptyEl = document.getElementById("target-empty");
const targetDetailEl = document.getElementById("target-detail");

function renderTarget(){
  const ac = state.selectedHex ? state.aircraft.get(state.selectedHex) : null;
  if (!ac){
    targetEmptyEl.hidden = false;
    targetDetailEl.hidden = true;
    if (state.selectedHex && !state.aircraft.has(state.selectedHex)) state.selectedHex = null;
    return;
  }
  targetEmptyEl.hidden = true;
  targetDetailEl.hidden = false;

  set("t-flight", ac.flight || "UNKNOWN");
  set("t-hex", ac.hex.toUpperCase());
  set("t-alt", ac.altFt != null ? `${Math.round(ac.altFt).toLocaleString()} FT` : "—");
  set("t-spd", ac.gsKt != null ? `${Math.round(ac.gsKt)} KT` : "—");
  set("t-trk", ac.trackDeg != null ? `${Math.round(ac.trackDeg)}°` : "—");
  set("t-vs", ac.vrateFpm != null ? `${ac.vrateFpm > 0 ? "+" : ""}${Math.round(ac.vrateFpm)} FPM` : "—");
  set("t-sqk", ac.squawk || "—");
  set("t-cat", ac.category || "—");
  set("t-dist", ac.distNm != null ? `${ac.distNm.toFixed(1)} NM` : "—");
  set("t-brg", ac.brgDeg != null ? `${Math.round(ac.brgDeg)}°` : "—");
  set("t-pos", ac.lat != null ? `${ac.lat.toFixed(4)}, ${ac.lon.toFixed(4)}` : "—");
}
function set(id, val){ document.getElementById(id).textContent = val; }

// -----------------------------------------------------------------------------
// Rendering — station stats + status bar
// -----------------------------------------------------------------------------
function renderStats(){
  set("s-maxalt", state.maxAltFt ? `${Math.round(state.maxAltFt).toLocaleString()} FT` : "—");
  set("s-maxrange", state.maxRangeNm ? `${state.maxRangeNm.toFixed(0)} NM` : "—");
  set("s-total", state.totalSeenHexes.size);
  set("s-poll", `${state.config.pollMs} MS`);

  set("stat-tracks", state.aircraft.size);
  set("stat-mps", state.msgsPerSec != null ? state.msgsPerSec.toFixed(1) : "—");
  set("stat-range", state.maxRangeNm ? `${state.maxRangeNm.toFixed(0)} nm` : "— nm");
}

function tickUptime(){
  const s = Math.floor((Date.now() - state.startTime) / 1000);
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  set("stat-uptime", `${hh}:${mm}:${ss}`);
}
setInterval(tickUptime, 1000);

function updateStationLabel(){
  const { lat, lon } = state.config;
  const el = document.getElementById("station-id");
  el.textContent = (typeof lat === "number" && typeof lon === "number")
    ? `STATION ${lat.toFixed(3)}, ${lon.toFixed(3)}`
    : "STATION UNSET";
}

// -----------------------------------------------------------------------------
// Draggable panels
// -----------------------------------------------------------------------------
function makeDraggable(panel){
  const handle = panel.querySelector("[data-drag-handle]");
  let dragging = false, startX = 0, startY = 0, origX = 0, origY = 0;

  const onDown = (e) => {
    if (e.target.closest("[data-collapse]")) return;
    dragging = true;
    panel.classList.add("dragging");
    const rect = panel.getBoundingClientRect();
    origX = rect.left; origY = rect.top;
    startX = e.clientX; startY = e.clientY;
    panel.style.left = origX + "px";
    panel.style.top = origY + "px";
    panel.style.right = "auto";
    panel.style.bottom = "auto";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };
  const onMove = (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX, dy = e.clientY - startY;
    const maxLeft = window.innerWidth - panel.offsetWidth - 4;
    const maxTop = window.innerHeight - panel.offsetHeight - 4;
    panel.style.left = Math.min(Math.max(4, origX + dx), Math.max(4, maxLeft)) + "px";
    panel.style.top = Math.min(Math.max(4, origY + dy), Math.max(4, maxTop)) + "px";
  };
  const onUp = () => {
    dragging = false;
    panel.classList.remove("dragging");
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  handle.addEventListener("pointerdown", onDown);

  const collapseBtn = panel.querySelector("[data-collapse]");
  collapseBtn.addEventListener("click", () => {
    panel.classList.toggle("collapsed");
    collapseBtn.textContent = panel.classList.contains("collapsed") ? "+" : "–";
  });
}
document.querySelectorAll("[data-panel]").forEach(makeDraggable);

// -----------------------------------------------------------------------------
// Config modal
// -----------------------------------------------------------------------------
const overlay = document.getElementById("config-overlay");
const form = document.getElementById("config-form");
const errorEl = document.getElementById("config-error");

function openConfig(){
  document.getElementById("cfg-url").value = state.config.url || "";
  document.getElementById("cfg-lat").value = state.config.lat ?? "";
  document.getElementById("cfg-lon").value = state.config.lon ?? "";
  document.getElementById("cfg-alt").value = state.config.altFt ?? 0;
  document.getElementById("cfg-poll").value = state.config.pollMs ?? 1000;
  document.getElementById("cfg-rings").value = state.config.ringsNm.join(",");
  document.getElementById("cfg-exag").value = state.config.exaggeration ?? 10;
  document.getElementById("cfg-trails").checked = !!state.config.showTrails;
  errorEl.hidden = true;
  overlay.hidden = false;
}
function closeConfig(){ overlay.hidden = true; }

document.getElementById("btn-config").addEventListener("click", openConfig);
document.getElementById("btn-config-close").addEventListener("click", closeConfig);
overlay.addEventListener("click", (e) => { if (e.target === overlay) closeConfig(); });

document.getElementById("btn-config-locate").addEventListener("click", () => {
  if (!navigator.geolocation){
    errorEl.textContent = "Geolocation isn't available in this browser.";
    errorEl.hidden = false;
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      document.getElementById("cfg-lat").value = pos.coords.latitude.toFixed(6);
      document.getElementById("cfg-lon").value = pos.coords.longitude.toFixed(6);
    },
    () => {
      errorEl.textContent = "Couldn't get your location — enter it manually instead.";
      errorEl.hidden = false;
    }
  );
});

form.addEventListener("submit", (e) => {
  e.preventDefault();
  const url = document.getElementById("cfg-url").value.trim();
  const lat = parseFloat(document.getElementById("cfg-lat").value);
  const lon = parseFloat(document.getElementById("cfg-lon").value);
  const altFt = parseFloat(document.getElementById("cfg-alt").value) || 0;
  const pollMs = parseInt(document.getElementById("cfg-poll").value, 10) || 1000;
  const ringsNm = document.getElementById("cfg-rings").value
    .split(",").map(s => parseFloat(s.trim())).filter(n => Number.isFinite(n) && n > 0);
  const exaggeration = parseFloat(document.getElementById("cfg-exag").value) || 1;
  const showTrails = document.getElementById("cfg-trails").checked;

  if (!url){
    errorEl.textContent = "Enter the URL to your dump1090 / readsb aircraft.json feed.";
    errorEl.hidden = false;
    return;
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lon)){
    errorEl.textContent = "Receiver latitude and longitude are required to plot the radar scope.";
    errorEl.hidden = false;
    return;
  }

  state.config = {
    ...state.config,
    url, lat, lon, altFt, pollMs,
    ringsNm: ringsNm.length ? ringsNm : DEFAULT_CONFIG.ringsNm,
    exaggeration, showTrails,
  };
  saveConfig(state.config);
  applyConfigToScene();
  updateStationLabel();
  startPolling();
  closeConfig();
});

document.getElementById("btn-recenter").addEventListener("click", () => radarScene.recenter());

function applyConfigToScene(){
  radarScene.configure({
    ringsNm: state.config.ringsNm,
    exaggeration: state.config.exaggeration,
    showTrails: state.config.showTrails,
  });
}

// -----------------------------------------------------------------------------
// Boot
// -----------------------------------------------------------------------------
applyConfigToScene();
updateStationLabel();
renderList();
renderStats();

const hasStation = typeof state.config.lat === "number" && typeof state.config.lon === "number";
if (!hasStation){
  openConfig();
} else {
  startPolling();
}
