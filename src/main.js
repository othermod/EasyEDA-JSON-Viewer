/* main.js — EasyEDA PCB viewer application shell.
 *
 * Boot flow (see boot() at the bottom):
 *   ?src=<url>        load that file straight away (no gallery)
 *   boards.json       site catalogue → board gallery as the landing page;
 *                     ?board=<id> opens one directly (gallery stays one key away)
 *   otherwise         local auto-discovery (serve.py) or the drop zone
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { parsePCB } from './parser.js?v=57';
import { buildBoard, BOARD_THEMES, COPPER_FINISHES } from './build.js?v=57';
import { loadCatalog, createGallery } from './gallery.js?v=57';

/* ---------------- DOM ---------------- */
const $ = (id) => document.getElementById(id);
const canvas = $('view');
const elLoading = $('loading');
const elLoadLabel = $('load-label');
const elLoadSub = $('load-sub');
const elLoadBar = $('load-bar');
const elLoadFill = $('load-fill');
const elError = $('error');
const elDrop = $('drop');
const elTitle = $('board-title');
const elStats = $('board-stats');
const elCard = $('info-card');
const elNetCard = $('net-card');
const elNetTip = $('net-tip');

function showError(msg) {
  elError.textContent = msg;
  elError.classList.add('show');
  setTimeout(() => elError.classList.remove('show'), 6000);
}
window.addEventListener('error', (e) => showError('JS error: ' + e.message));
window.addEventListener('unhandledrejection', (e) => showError('Async error: ' + (e.reason?.message || e.reason)));

/* ---------------- renderer / scene ---------------- */
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b0d12);

const camera3d = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.5, 4000);
// Board coordinates lie in the XZ plane (thickness along Y); the board's
// vertical axis is Z, just like in the 2D view. Keeping the camera roll tied
// to it makes horizontal drags orbit around the vertical axis (left/right)
// instead of spinning around the board normal or flipping front-to-back.
camera3d.up.set(0, 0, -1);
camera3d.position.set(60, 50, 80);

// Flat 2D view: orthographic, straight top/bottom, pan + zoom only.
const camera2d = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000);
camera2d.up.set(0, 0, -1);
camera2d.position.set(0, 400, 0);

// Symmetric studio environment: the same gradient/highlights exist above and
// below so board front/back and every orbit angle receive identical ambient
// and specular light (a ceiling-heavy room map left the back side dark).
function makeSymmetricStudioEnv() {
  const w = 512, h = 256;
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#5f6a7f'); g.addColorStop(0.25, '#8e99ae'); g.addColorStop(0.5, '#c3ccdb');
  g.addColorStop(0.75, '#8e99ae'); g.addColorStop(1, '#5f6a7f');
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  const blobs = [
    [0.15, 0.25, 70, 0.30], [0.15, 0.75, 70, 0.30],
    [0.50, 0.50, 120, 0.18],
    [0.82, 0.25, 60, 0.27], [0.82, 0.75, 60, 0.27],
  ];
  for (const [fx, fy, rad, a] of blobs) {
    const rg = ctx.createRadialGradient(fx * w, fy * h, 1, fx * w, fy * h, rad);
    rg.addColorStop(0, `rgba(255,255,255,${a})`);
    rg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = rg; ctx.fillRect(0, 0, w, h);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
scene.environment = makeSymmetricStudioEnv();
scene.environmentIntensity = 0.85;

// Camera-relative light rig: every side of the board gets the same readable
// key/fill/rim lighting no matter whether you orbit in 3D or flip to the back
// in 2D. updateLighting() re-aims the lights each frame from the active camera.
const key = new THREE.DirectionalLight(0xfff4e2, 3.0);
key.castShadow = true;
key.shadow.mapSize.set(2048, 2048);
key.shadow.bias = -0.0002;
key.shadow.normalBias = 0.06;
scene.add(key);
scene.add(key.target);

const fill = new THREE.DirectionalLight(0xc4d9ff, 0.7);
scene.add(fill);

const rim = new THREE.DirectionalLight(0xffffff, 1.0);
scene.add(rim);

// fully symmetric hemisphere: ambient is identical for up-facing and
// down-facing surfaces (front vs back of the board)
scene.add(new THREE.HemisphereLight(0xc6d0e0, 0xc6d0e0, 0.5));

const _lightDir = new THREE.Vector3();
const _camRight = new THREE.Vector3();
const _camUp = new THREE.Vector3();
const _camDir = new THREE.Vector3();
function updateLighting() {
  camera.updateMatrixWorld();
  const e = camera.matrixWorld.elements;
  _camRight.set(e[0], e[1], e[2]).normalize();
  _camUp.set(e[4], e[5], e[6]).normalize();
  _camDir.set(e[8], e[9], e[10]).normalize(); // target → camera
  const b = boardApi?.bounds;
  const D = b ? Math.max(b.w, b.h) * 1.5 + 40 : 240;
  // key: viewer's upper-right, ~35° off the view axis (relief + shadows)
  _lightDir.copy(_camDir).multiplyScalar(0.82)
    .addScaledVector(_camUp, 0.50)
    .addScaledVector(_camRight, 0.30).normalize();
  key.position.copy(_lightDir).multiplyScalar(D);
  key.target.position.set(0, 0, 0);
  key.target.updateMatrixWorld();
  // fill: viewer's lower-left, cool and soft, lifts the shadow side
  _lightDir.copy(_camDir).multiplyScalar(0.65)
    .addScaledVector(_camRight, -0.70)
    .addScaledVector(_camUp, 0.15).normalize();
  fill.position.copy(_lightDir).multiplyScalar(D * 0.8);
  // rim: behind the board from the viewer's perspective, outlines the body
  _lightDir.copy(_camDir).multiplyScalar(-0.65)
    .addScaledVector(_camUp, 0.70)
    .addScaledVector(_camRight, 0.25).normalize();
  rim.position.copy(_lightDir).multiplyScalar(D * 0.9);
}

const controls3d = new OrbitControls(camera3d, renderer.domElement);
controls3d.enableDamping = true;
controls3d.dampingFactor = 0.065;
controls3d.minDistance = 5;
controls3d.maxDistance = 1200;
controls3d.autoRotateSpeed = 0.55;
controls3d.target.set(0, 0, 0);

const controls2d = new OrbitControls(camera2d, renderer.domElement);
controls2d.enableDamping = true;
controls2d.dampingFactor = 0.065;
controls2d.enableRotate = false;
controls2d.screenSpacePanning = true;
controls2d.zoomToCursor = true;
controls2d.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
controls2d.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN };
controls2d.minZoom = 0.25;
controls2d.maxZoom = 80;
controls2d.target.set(0, 0, 0);
controls2d.enabled = false;

let camera = camera3d;
let controls = controls3d;

function fitShadow() {
  const b = boardApi?.bounds;
  const r = b ? Math.max(b.w, b.h) * 0.75 + 20 : 90;
  const c = key.shadow.camera;
  c.left = -r; c.right = r; c.top = r; c.bottom = -r;
  c.near = 30; c.far = 800;
  c.updateProjectionMatrix();
  key.target.position.set(0, 0, 0);
  key.target.updateMatrixWorld();
}

/* ---------------- state ---------------- */
let boardApi = null;
let boardData = null;
let currentEntry = null;       // catalogue entry of the loaded board (null for dropped files)
let catalog = null;            // parsed boards.json (null when the site has none)
let gallery = null;            // gallery controller
let loadToken = 0;             // ignores builds superseded by a newer load
let selectedComp = null;
let selectedNet = null;
let viewMode = '2d';           // '2d' (ortho top/bottom) | '3d' (orbitable)
let twoDSide = 'front';        // which board face the 2D camera looks at
let saved2d = null, saved3d = null;
let hoverDirty = false;
let lastHoverAt = 0;
const hoverClient = { x: 0, y: 0 };
const opts = { theme: 'green', finish: 'gold', thickness: 1.6 };

/* ---------------- persisted user preferences ----------------
 * The EasyEDA export does not reliably carry the editor's label/visibility
 * toggle into the JSON (its `objects` table disagrees with the live client
 * state), so viewer preferences live here instead. */
const PREF_KEY = 'pcb3d-viewer-prefs';
const PREF_CONTROLS = [
  ['chk-copper', 'copper'], ['chk-silk', 'silk'], ['chk-labels', 'labels'],
  ['chk-parts', 'parts'], ['chk-rotate', 'spin'],
];
/** X-ray transparency slider level, 0 (Solid) … 1 (full X-ray). */
const xrayLevel = () => Math.min(1, Math.max(0, (parseFloat($('rng-xray').value) || 0) / 100));
const setXraySlider = (pct) => {
  $('rng-xray').value = String(Math.round(Math.min(100, Math.max(0, pct))));
  $('xray-val').textContent = $('rng-xray').value + '%';
};
function readPrefs() {
  try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}'); } catch { return {}; }
}
function savePrefs() {
  const p = {
    theme: $('sel-theme').value, finish: $('sel-finish').value,
    thickness: $('sel-thickness').value, mode: viewMode,
    xray: xrayLevel(),
  };
  for (const [id, key] of PREF_CONTROLS) p[key] = $(id).checked;
  try { localStorage.setItem(PREF_KEY, JSON.stringify(p)); } catch { /* private mode */ }
}
function applyPrefsToControls() {
  const p = readPrefs();
  for (const [id, key] of PREF_CONTROLS) {
    if (typeof p[key] === 'boolean') $(id).checked = p[key];
  }
  if (typeof p.xray === 'number') setXraySlider(p.xray * 100);
  else if (p.pcb === false) setXraySlider(100); // older saved prefs: PCB off = full X-ray
  if (p.theme) $('sel-theme').value = p.theme;
  if (p.finish) $('sel-finish').value = p.finish;
  if (p.thickness) $('sel-thickness').value = p.thickness;
  viewMode = p.mode === '3d' ? '3d' : '2d';
}
function syncOptsFromControls() {
  opts.theme = $('sel-theme').value;
  opts.finish = $('sel-finish').value;
  opts.thickness = parseFloat($('sel-thickness').value) || 1.6;
}

/* ---------------- camera presets ---------------- */
const PRESETS = ['iso', 'front', 'edge', 'side', 'back', 'corner'];
const PRESET_DIRS = {
  front: [0, 1, 0],
  edge: [0, 0.22, 1.05],
  side: [1.12, 0.28, 0],
  // viewed from below so the board mirrors horizontally (physical flip around
  // the vertical axis) and back-side silkscreen text reads correctly
  back: [0, -1, 0],
  corner: [0.72, 0.62, 0.32],
  iso: [0.55, 0.78, 0.30],
};
let tween = null;

/** Distance from the board centre along `dir` at which a perspective camera
 *  with vertical FOV `vfovDeg` fits the whole board slab (plus `margin`). */
function fitDistance(dir, vfovDeg, aspect, margin = 1.14) {
  const b = boardApi?.bounds || { w: 100, h: 100, thickness: 1.6 };
  // Project the board bbox onto the camera basis and pick the smallest
  // distance that fits both the vertical and horizontal FOV.
  const right = new THREE.Vector3().crossVectors(camera3d.up, dir);
  if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
  right.normalize();
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();
  const T = b.thickness || 1.6;
  let hw = 0, hh = 0, hd = 0;
  for (const x of [-b.w / 2, b.w / 2]) {
    for (const z of [-b.h / 2, b.h / 2]) {
      for (const y of [0, T]) {
        const v = new THREE.Vector3(x, y, z);
        hw = Math.max(hw, Math.abs(v.dot(right)));
        hh = Math.max(hh, Math.abs(v.dot(up)));
        hd = Math.max(hd, Math.abs(v.dot(dir)));
      }
    }
  }
  const tanV = THREE.MathUtils.degToRad(vfovDeg / 2);
  aspect = Math.max(aspect || 1, 0.1);
  return Math.max(hh / Math.tan(tanV), hw / (Math.tan(tanV) * aspect)) * margin + hd + 1;
}

function presetPos(name) {
  const dir = new THREE.Vector3(...(PRESET_DIRS[name] || PRESET_DIRS.iso)).normalize();
  return dir.multiplyScalar(fitDistance(dir, camera3d.fov, camera3d.aspect));
}

function flyTo(pos, target, dur = 900) {
  tween = {
    t0: performance.now(), dur,
    fromPos: camera.position.clone(), toPos: pos.clone(),
    fromTgt: controls.target.clone(), toTgt: target.clone(),
  };
}

/* ---------------- 2D / 3D view modes ---------------- */
const ORTHO_DIST = 400;

function updatePresetButtons(activeName) {
  document.querySelectorAll('[data-preset]').forEach(b => {
    b.classList.toggle('active', b.dataset.preset === activeName);
  });
}

/** Ortho frustum that fits the board in a view of the given aspect. */
function orthoFrustum(aspect, margin = 1.12) {
  const b = boardApi?.bounds || { w: 100, h: 100, thickness: 1.6 };
  aspect = Math.max(aspect || 1, 0.1);
  const viewH = Math.max(b.h * margin, (b.w * margin) / aspect);
  return { left: -viewH * aspect / 2, right: viewH * aspect / 2, top: viewH / 2, bottom: -viewH / 2 };
}

function updateOrthoFrustum() {
  const f = orthoFrustum(window.innerWidth / Math.max(1, window.innerHeight));
  camera2d.left = f.left; camera2d.right = f.right;
  camera2d.top = f.top; camera2d.bottom = f.bottom;
  camera2d.updateProjectionMatrix();
}

function place2DCamera(x, z, side = twoDSide) {
  camera2d.up.set(0, 0, -1);
  camera2d.position.set(x, side === 'back' ? -ORTHO_DIST : ORTHO_DIST, z);
  controls2d.target.set(x, 0, z);
  camera2d.lookAt(controls2d.target);
  camera2d.updateProjectionMatrix();
  controls2d.update();
}

function fit2D(side = 'front') {
  twoDSide = side === 'back' ? 'back' : 'front';
  tween = null;
  updateOrthoFrustum();
  camera2d.zoom = 1;
  place2DCamera(0, 0);
  updatePresetButtons(twoDSide);
}

function restore2D(s) {
  twoDSide = s.side === 'back' ? 'back' : 'front';
  updateOrthoFrustum();
  camera2d.zoom = s.zoom || 1;
  camera2d.up.set(0, 0, -1);
  camera2d.position.copy(s.pos);
  controls2d.target.copy(s.target);
  camera2d.lookAt(controls2d.target);
  camera2d.updateProjectionMatrix();
  controls2d.update();
  updatePresetButtons(twoDSide);
}

function applyModeState() {
  if (viewMode === '2d') {
    camera = camera2d; controls = controls2d;
    controls2d.enabled = true; controls3d.enabled = false;
    controls2d.autoRotate = false;
  } else {
    camera = camera3d; controls = controls3d;
    controls3d.enabled = true; controls2d.enabled = false;
    controls3d.autoRotate = $('chk-rotate').checked;
  }
  $('btn-2d').classList.toggle('active', viewMode === '2d');
  $('btn-3d').classList.toggle('active', viewMode === '3d');
  const spin = $('chk-rotate');
  spin.disabled = viewMode === '2d';
  $('lbl-rotate').classList.toggle('disabled', viewMode === '2d');
  // 2D offers only Front / Back (board faces); the other angles are 3D-only
  document.querySelectorAll('[data-preset]').forEach(b => {
    b.hidden = viewMode === '2d' && b.dataset.mode === '3d';
  });
  syncViewer();
}

function setViewMode(mode, opts = {}) {
  const next = mode === '3d' ? '3d' : '2d';
  if (next === viewMode) {
    if (next === '3d' && opts.preset) apply3DPreset(opts.preset, opts.instant);
    else if (next === '2d' && (opts.side || opts.preset)) fit2D(opts.side || opts.preset);
    return;
  }
  if (viewMode === '2d') {
    saved2d = { side: twoDSide, pos: camera2d.position.clone(), target: controls2d.target.clone(), zoom: camera2d.zoom };
  } else {
    saved3d = { pos: camera3d.position.clone(), target: controls3d.target.clone() };
  }
  viewMode = next;
  tween = null;
  hoverDirty = false;
  hideNetTip();
  applyModeState();
  savePrefs();
  if (viewMode === '2d') {
    if (saved2d && !opts.reset2d) restore2D(saved2d);
    else fit2D(opts.side || opts.preset || 'front');
  } else {
    if (opts.preset) apply3DPreset(opts.preset, opts.instant);
    else if (saved3d && !opts.reset3d) {
      camera3d.position.copy(saved3d.pos);
      controls3d.target.copy(saved3d.target);
      controls3d.update();
      updatePresetButtons(null);
    } else {
      apply3DPreset('iso', opts.instant === true);
    }
  }
}

function apply3DPreset(name, instant = false) {
  const p = presetPos(name);
  const t = new THREE.Vector3(0, 0, 0);
  if (instant) { camera3d.position.copy(p); controls3d.target.copy(t); tween = null; }
  else flyTo(p, t);
  updatePresetButtons(name);
}

function applyPreset(name, instant = false) {
  if (viewMode === '2d') {
    if (name === 'front' || name === 'back') { fit2D(name); return; }
    setViewMode('3d', { preset: name, instant });
    return;
  }
  apply3DPreset(name, instant);
}

function resetView() {
  if (viewMode === '2d') fit2D(twoDSide);
  else apply3DPreset('iso');
}

function focusComp(comp) {
  const f = comp._focus || { x: 0, z: 0 };
  const span = Math.max(12, Math.min(45, (boardApi?.bounds.w || 100) * 0.22));
  if (viewMode === '2d') {
    updateOrthoFrustum();
    const zoom = Math.max(controls2d.minZoom, Math.min(controls2d.maxZoom, (camera2d.top * 2) / span));
    camera2d.zoom = zoom;
    place2DCamera(f.x, f.z);
    tween = null;
    return;
  }
  const tgt = new THREE.Vector3(f.x, 0, f.z);
  const dir = camera3d.position.clone().sub(controls3d.target).normalize();
  const dist = Math.max(14, Math.min(40, (boardApi?.bounds.w || 100) * 0.22));
  flyTo(tgt.clone().add(dir.multiplyScalar(dist)), tgt, 800);
}

const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/* ---------------- loading UI ---------------- */
const fmtMB = (bytes) => (bytes / 1048576).toFixed(bytes > 10 * 1048576 ? 0 : 1) + ' MB';
const hideLoading = () => elLoading.classList.remove('show');

/** `frac` in 0..1 shows a progress bar; null shows an indeterminate one. */
function showLoading(label, sub = '', frac = null) {
  elLoading.classList.add('show');
  elLoadLabel.textContent = label;
  elLoadSub.textContent = sub;
  elLoadBar.classList.add('show');
  if (frac == null || !isFinite(frac)) {
    elLoadBar.classList.add('indeterminate');
    elLoadFill.style.width = '0';
  } else {
    elLoadBar.classList.remove('indeterminate');
    elLoadFill.style.width = Math.min(100, Math.max(2, frac * 100)).toFixed(1) + '%';
  }
}

/* Receives buildBoard's onProgress({ label, loaded, total, unit, loadedFiles, totalFiles }). */
function onBuildProgress(i) {
  if (i.unit === 'bytes') {
    const files = i.totalFiles ? ` · ${Math.min(i.loadedFiles, i.totalFiles)}/${i.totalFiles} models` : '';
    if (i.total) showLoading(i.label, `${fmtMB(i.loaded)} of ${fmtMB(i.total)}${files}`, i.loaded / i.total);
    else showLoading(i.label, `${i.loadedFiles || 0}/${i.totalFiles || 0} models`);
  } else if (i.total) {
    showLoading(i.label, `${Math.min(i.loaded, i.total)} / ${i.total}`, i.loaded / i.total);
  } else {
    showLoading(i.label);
  }
}

/* ---------------- loading ---------------- */
/** Board outline bounding box in mm (falls back to the data bbox when the
 *  outline has no extent, e.g. a partial file). */
function boardSize(data) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const ring of data.outlineRings || []) {
    for (const p of ring.pts) {
      if (p.x < x0) x0 = p.x;
      if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.y > y1) y1 = p.y;
    }
  }
  if (x1 > x0 && y1 > y0) return { w: x1 - x0, h: y1 - y0 };
  const b = data.bbox || { w: 0, h: 0 };
  return { w: b.w, h: b.h };
}

const fileNameLabel = (name) =>
  name.replace(/\.json$/i, '').replace(/^(PCB|SCH)_/, '').replace(/_\d{4}-\d{2}-\d{2}$/, '');
const siteName = () => catalog?.project?.name || 'PCB Viewer';
const boardFileName = (url) => decodeURIComponent(url.split(/[?#]/)[0].split('/').pop());
const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

/** Build the current boardData with `opts` and swap it into the scene.
 *  Returns false when a newer load superseded this build. */
async function buildCurrent() {
  const token = loadToken;
  clearSelection();
  hoverDirty = false;
  hideNetTip();
  if (boardApi) { scene.remove(boardApi.root); boardApi.dispose(); boardApi = null; syncXrayLegend(); }
  const api = await buildBoard(boardData, { ...opts, onProgress: onBuildProgress });
  if (token !== loadToken) { api.dispose(); return false; }
  boardApi = api;
  scene.add(boardApi.root);
  applyModeState();
  fitShadow();
  applyToggles();
  syncViewer();
  return true;
}

async function loadJsonText(text, name, entry = null) {
  let json;
  try { json = JSON.parse(text); } catch (e) { showError('Not valid JSON: ' + e.message); hideLoading(); backToGalleryIfEmpty(); return; }
  if (json.schematics || json.docType === '5' || json.docType === '1') {
    showError('That looks like a schematic file — this viewer renders PCB source files (PCB_*.json).');
    hideLoading();
    backToGalleryIfEmpty();
    return;
  }
  const token = ++loadToken;
  showLoading('Reading ' + fileNameLabel(name) + '…');
  await new Promise(r => setTimeout(r, 30)); // let the spinner paint
  try {
    const data = parsePCB(json, name);
    if (token !== loadToken) return;
    boardData = data;
    currentEntry = entry;
    opts.thickness = data.thicknessMM || opts.thickness; // the file's own thickness first
    if (!(await buildCurrent()) || token !== loadToken) return;
    applyPrefsToControls();
    syncOptsFromControls();
    // a different thickness saved in the viewer's preferences wins
    if (opts.thickness !== data.thicknessMM) await rebuild();
    applyToggles();
    saved2d = null; saved3d = null; twoDSide = 'front';
    applyModeState();
    if (viewMode === '2d') fit2D('front'); else apply3DPreset('iso', true);
    updateStats(data);
    gallery?.markCurrent(entry?.id || null);
    document.title = (entry?.title || fileNameLabel(name)) + ' · ' + siteName();
    elDrop.classList.remove('show');
    hideLoading();
  } catch (e) {
    console.error(e);
    window.__err = e.stack || String(e);
    hideLoading();
    showError('Build failed: ' + e.message);
    backToGalleryIfEmpty();
  }
}

async function loadUrl(url, entry = null) {
  showLoading('Downloading ' + (entry?.title || fileNameLabel(boardFileName(url))) + '…');
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    await loadJsonText(text, boardFileName(url), entry);
  } catch (e) {
    hideLoading();
    showError('Could not load ' + url + ': ' + e.message);
    if (catalog) showGallery({ push: false });
    else elDrop.classList.add('show');
  }
}

async function loadLocalFile(file) {
  currentEntry = null;
  history.replaceState(null, '', location.pathname); // a local file has no shareable URL
  // the gallery (landing page or board picker) covers the viewer while it is
  // open — get out of its way for every route here: the toolbar's Open…, the
  // gallery's own Open… button and drag & drop
  hideGallery();
  await loadJsonText(await file.text(), file.name);
}

/* ---------------- board gallery / routing ---------------- */
function setUrlBoard(id, mode /* 'push' | 'replace' */) {
  const url = new URL(location.href);
  url.search = '';
  if (id) url.searchParams.set('board', id);
  history[mode === 'push' ? 'pushState' : 'replaceState']({ board: id || null }, '', url);
}

function showGallery({ push = true } = {}) {
  if (!gallery) return;
  clearSelection();
  hideNetTip();
  gallery.show({ over: !!boardApi });
  if (push) setUrlBoard(null, 'push');
  document.title = catalog?.project?.name ? catalog.project.name + ' · PCB Viewer' : 'EasyEDA PCB Viewer';
}

/** After a failed file load: with no board left to show, the gallery is the page again. */
function backToGalleryIfEmpty() {
  if (catalog && !boardApi) showGallery({ push: false });
}

function hideGallery() {
  gallery?.hide();
}

function toggleGallery() {
  if (!gallery) return;
  if (gallery.isOpen()) {
    if (boardApi) { hideGallery(); setUrlBoard(currentEntry?.id || null, 'push'); }
  } else {
    showGallery({ push: true });
  }
}

async function openBoard(entry, { push = true } = {}) {
  hideGallery();
  setUrlBoard(entry.id, push ? 'push' : 'replace');
  await loadUrl(entry.file, entry);
}

/* Browser back/forward: the URL decides between the gallery and a board. */
async function routeFromUrl() {
  if (!catalog) return;
  const id = new URLSearchParams(location.search).get('board');
  const entry = id ? catalog.boards.find((b) => b.id === id) : null;
  if (entry) {
    if (entry === currentEntry && boardApi) hideGallery();
    else await openBoard(entry, { push: false });
  } else {
    showGallery({ push: false });
  }
}

async function autoDetect() {
  // serve.py exposes /_files → JSON list of board files next to this page
  try {
    const r = await fetch('./_files');
    if (r.ok) {
      const files = await r.json();
      const pcb = files.find(f => /^PCB.*\.json$/i.test(f.split('/').pop())) || files.find(f => /\.json$/i.test(f));
      if (pcb) { await loadUrl(encodePath(pcb)); return; }
    }
  } catch { /* not serve.py */ }
  // fallback: parse a plain directory listing
  try {
    const r = await fetch('./');
    if (r.ok) {
      const html = await r.text();
      const m = html.match(/href="([^"]*PCB[^"]*\.json)"/i) || html.match(/href="([^"]+\.json)"/i);
      if (m) { await loadUrl(encodePath(decodeURIComponent(m[1]).replace(/^\.\//, ''))); return; }
    }
  } catch { /* file:// */ }
  hideLoading();
  elDrop.classList.add('show');
}

function updateStats(data) {
  const s = data.stats;
  const { w, h } = boardSize(data);
  const title = currentEntry?.title
    ? currentEntry.title + (currentEntry.subtitle ? '  ·  ' + currentEntry.subtitle : '')
    : fileNameLabel(data.title);
  elTitle.textContent = title;
  const layers = data.copperLayers > 2 ? `<span>${data.copperLayers} layers</span>` : '';
  elStats.innerHTML =
    `<span>${w.toFixed(1)} × ${h.toFixed(1)} mm</span>` + layers +
    `<span>${s.components} parts</span>` +
    `<span>${s.vias} vias</span>` +
    `<span>${s.tracks} tracks</span>` +
    `<span>${s.pads} pads</span>` +
    `<span>${data.holes.length} drill holes</span>`;
}

/* ---------------- picking / info card / net highlight ---------------- */
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let downPos = null;

function isVisibleDeep(o) {
  for (let p = o; p; p = p.parent) if (!p.visible) return false;
  return true;
}

/* One ray for board, copper and (optionally) components. In Solid mode the
 * board substrate occludes everything on its far side, so bottom-side parts and
 * copper are not picked through the board from the top (and vice versa); in
 * X-ray mode the board is transparent, so both sides are pickable directly. */
function raycastAt(clientX, clientY, withComponents = true) {
  if (!boardApi) return null;
  pointer.x = (clientX / window.innerWidth) * 2 - 1;
  pointer.y = -(clientY / window.innerHeight) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);

  const boardOpaque = boardApi.layers.board && !(boardApi.isXray && boardApi.isXray());
  const occHits = boardOpaque ? raycaster.intersectObject(boardApi.layers.board, true) : [];
  const ocDist = occHits.length ? occHits[0].distance : Infinity;

  let comp = null, compDist = Infinity;
  if (withComponents) {
    const compHits = raycaster.intersectObjects(boardApi.compGroups, true);
    for (const h of compHits) {
      if (h.distance > ocDist + 0.05) break;
      if (!isVisibleDeep(h.object)) continue;
      let o = h.object;
      while (o && !o.userData.comp) o = o.parent;
      if (o) { comp = o.userData.comp; compDist = h.distance; break; }
    }
  }

  let net = null;
  if (boardApi.netTargets && boardApi.netTargets.length) {
    // Large copper pours/fills are visual only: clicking a ground plane must
    // not select its net; traces, pads and vias are the pick targets.
    const list = boardApi.netTargets.filter((o) => isVisibleDeep(o) && o.userData.netPickable !== false);
    const hits = raycaster.intersectObjects(list, false);
    for (const h of hits) {
      if (h.distance > ocDist + 0.05) break;
      const tn = h.object.userData.triNet;
      const id = tn && h.faceIndex != null ? tn[h.faceIndex] : -1;
      if (id == null || id < 0) continue;
      const name = boardApi.netNames[id];
      if (!name) continue;
      net = { net: name, kind: h.object.userData.netKind || 'Copper', distance: h.distance };
      break;
    }
  }
  return { comp, compDist, net };
}

function showNetTip(hit, x, y) {
  $('net-tip-name').textContent = hit.net;
  $('net-tip-kind').textContent = hit.kind;
  $('net-tip-hint').textContent = selectedNet === hit.net ? 'net highlighted' : 'click to highlight';
  elNetTip.classList.add('show');
  const pad = 14;
  const w = elNetTip.offsetWidth, h = elNetTip.offsetHeight;
  let tx = x + pad, ty = y + pad;
  if (tx + w > window.innerWidth - 8) tx = x - w - pad;
  if (ty + h > window.innerHeight - 8) ty = y - h - pad;
  elNetTip.style.left = Math.max(8, tx) + 'px';
  elNetTip.style.top = Math.max(8, ty) + 'px';
}

function hideNetTip() {
  if (elNetTip.classList.contains('show')) elNetTip.classList.remove('show');
}

function updateHover() {
  hoverDirty = false;
  if (!boardApi || downPos) { hideNetTip(); return; }
  const r = raycastAt(hoverClient.x, hoverClient.y, true);
  if (!r || !r.net) { hideNetTip(); return; }
  // a component body in front of the copper means the pointer is on the part
  if (r.comp && r.compDist <= r.net.distance) { hideNetTip(); return; }
  showNetTip(r.net, hoverClient.x, hoverClient.y);
}

canvas.addEventListener('pointerdown', (e) => { downPos = { x: e.clientX, y: e.clientY }; hideNetTip(); });
canvas.addEventListener('pointermove', (e) => {
  hoverClient.x = e.clientX; hoverClient.y = e.clientY;
  hoverDirty = true;
});
canvas.addEventListener('pointerleave', () => { hoverDirty = false; hideNetTip(); });
canvas.addEventListener('wheel', () => { hoverDirty = true; }, { passive: true });
canvas.addEventListener('pointerup', (e) => {
  if (!downPos) return;
  const moved = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
  downPos = null;
  if (moved > 6 || !boardApi) return;
  const r = raycastAt(e.clientX, e.clientY, true);
  if (!r) return;
  if (r.comp && (!r.net || r.compDist <= r.net.distance)) { selectComp(r.comp); return; }
  if (r.net) { selectNet(r.net.net); return; }
  clearSelection();
});

function forEachMeshMaterial(mesh, fn) {
  if (!mesh.isMesh || !mesh.material) return;
  if (Array.isArray(mesh.material)) mesh.material.forEach(m => fn(m));
  else fn(mesh.material);
}

/** true when `fn` returns true for any of the mesh's materials */
function someMaterial(mesh, fn) {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some(m => m && fn(m));
}

function selectComp(comp) {
  deselect();
  clearNet();
  selectedComp = comp;
  comp._group.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    // clone shared materials (GLB clones share materials between parts) so
    // highlighting one component cannot light up unrelated parts
    if (!o.userData._origMat) {
      o.userData._origMat = o.material;
      o.material = Array.isArray(o.material) ? o.material.map(m => m.clone()) : o.material.clone();
    }
    forEachMeshMaterial(o, (m) => {
      if (m.emissive) {
        m.userData._prevEmissive = m.emissive.getHex();
        m.userData._prevEmissiveIntensity = m.emissiveIntensity;
        m.emissive.setHex(0x2a5cc8);
        m.emissiveIntensity = 0.5;
      }
    });
  });
  showCard(comp);
}

function deselect() {
  if (!selectedComp) { elCard.classList.remove('show'); return; }
  selectedComp._group.traverse((o) => {
    if (o.isMesh && o.userData._origMat) {
      if (Array.isArray(o.material)) o.material.forEach(m => m.dispose && m.dispose());
      else o.material.dispose && o.material.dispose();
      o.material = o.userData._origMat;
      delete o.userData._origMat;
    }
  });
  selectedComp = null;
  elCard.classList.remove('show');
}

function clearNet() {
  if (!selectedNet) { elNetCard.classList.remove('show'); return; }
  selectedNet = null;
  boardApi?.setNetHighlight(null);
  elNetCard.classList.remove('show');
}

function selectNet(name) {
  if (!boardApi || !name) { clearNet(); return; }
  deselect();
  selectedNet = name;
  const tris = boardApi.setNetHighlight(name);
  const s = boardApi.netSummary?.[name] || {};
  const parts = [];
  if (s.pads) parts.push(s.pads + (s.pads === 1 ? ' pad' : ' pads'));
  if (s.tracks) parts.push(s.tracks + (s.tracks === 1 ? ' track' : ' tracks'));
  if (s.vias) parts.push(s.vias + (s.vias === 1 ? ' via' : ' vias'));
  if (s.pours) parts.push(s.pours + (s.pours === 1 ? ' pour' : ' pours'));
  $('net-card-name').textContent = name;
  $('net-card-stats').textContent = parts.join(' · ') || (tris ? tris + ' shaded triangles' : '');
  elNetCard.classList.add('show');
  // refresh the tooltip hint if it is currently visible over this net
  if (elNetTip.classList.contains('show') && $('net-tip-name').textContent === name) {
    $('net-tip-hint').textContent = 'net highlighted';
  }
}

function clearSelection() {
  deselect();
  clearNet();
}

function showCard(comp) {
  $('card-ref').textContent = comp.ref || comp.name || '?';
  $('card-value').textContent = comp.value || '';
  $('card-pkg').textContent = comp.name || '';
  const lcsc = comp.lcsc || '';
  $('card-lcsc').innerHTML = lcsc
    ? `LCSC <a href="https://www.lcsc.com/product-detail/_${lcsc}.html" target="_blank" rel="noreferrer">${lcsc}</a>`
    : '';
  $('card-mpn').textContent = comp.mpn || '';
  $('card-model').textContent = boardApi?.modelStatus[comp.ref || comp.name] === 'model' ? '3D model ✓' : 'no 3D model';
  $('card-pads').textContent = comp.pads.length + ' pads';
  const focusBtn = $('card-focus');
  focusBtn.onclick = () => focusComp(comp);
  elCard.classList.add('show');
}

/* ---------------- capture ---------------- */
function capture(scale = 2) {
  if (!boardApi) return;
  const pr = renderer.getPixelRatio();
  // large MSAA targets (e.g. 4x on HiDPI) can exceed GPU memory and silently
  // produce corrupted pixels, so cap the physical pixel count as well
  const maxDim = 8192;
  const maxPixels = 20e6;
  const px = window.innerWidth * window.innerHeight * pr * pr;
  const effScale = Math.min(scale, maxDim / (Math.max(window.innerWidth, window.innerHeight) * pr), Math.sqrt(maxPixels / px));
  const w = Math.max(1, Math.round(window.innerWidth * effScale));
  const h = Math.max(1, Math.round(window.innerHeight * effScale));
  renderer.setSize(w, h, false);
  if (camera.isPerspectiveCamera) {
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  renderer.render(scene, camera);
  const url = renderer.domElement.toDataURL('image/png');
  renderer.setSize(window.innerWidth, window.innerHeight, true);
  if (camera.isPerspectiveCamera) {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = (boardData?.title || 'pcb').replace(/\.json$/i, '') + '_capture.png';
  a.click();
}

/* ---------------- gallery card images ----------------
 * Card images are rendered by the viewer itself (Shift+T): a 3/4 view and a
 * top view at THUMB_W×THUMB_H with a transparent background. Alpha comes from
 * a second pass that draws every opaque mesh flat white on black, so the
 * result composites cleanly on any card background. Files are named
 * <board id>-iso / <board id>-top and belong in thumbs/ (see tools/catalog.mjs). */
const THUMB_W = 1600, THUMB_H = 1000;
const THUMB_DIR = new THREE.Vector3(0.62, 0.56, 0.78).normalize();

/** World-space points a card image must frame: the board outline on both
 *  faces plus every component's bounding-box corners. */
function thumbContentPoints() {
  const pts = [];
  const bb = boardData.bbox || { cx: 0, cy: 0 };
  const T = boardApi.bounds.thickness || 1.6;
  const v = new THREE.Vector3();
  boardApi.root.updateMatrixWorld(true);
  for (const ring of boardData.outlineRings || []) {
    for (const p of ring.pts) {
      for (const z of [0, -T]) pts.push(boardApi.root.localToWorld(v.set(p.x - bb.cx, p.y - bb.cy, z)).clone());
    }
  }
  const box = new THREE.Box3();
  for (const g of boardApi.compGroups || []) {
    box.setFromObject(g);
    if (box.isEmpty()) continue;
    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) pts.push(new THREE.Vector3(x, y, z));
      }
    }
  }
  if (!pts.length) {
    // no outline: fall back to the corners of the board's bounding box
    const b = boardApi.bounds;
    for (const x of [-b.w / 2, b.w / 2]) for (const z of [-b.h / 2, b.h / 2]) for (const y of [0, -T]) pts.push(new THREE.Vector3(x, y, z));
  }
  return pts;
}

/** Camera position and look-at target along `dir` from which a perspective
 *  camera frames `pts` tightly and centred. Fitting and recentring interact
 *  (the nearest point dominates the fit), so alternate until stable. */
function framePoints(pts, dir, vfovDeg, aspect, margin = 1.06) {
  const tanV = Math.tan(THREE.MathUtils.degToRad(vfovDeg / 2));
  const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), dir).normalize();
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();
  const target = new THREE.Vector3();
  for (const p of pts) target.add(p);
  target.multiplyScalar(1 / pts.length);
  let dist = 1;
  for (let iter = 0; iter < 16; iter++) {
    dist = 0;
    for (const p of pts) {
      const dr = p.dot(right) - target.dot(right), du = p.dot(up) - target.dot(up), dd = p.dot(dir) - target.dot(dir);
      dist = Math.max(dist, dd + Math.abs(dr) * margin / (tanV * aspect), dd + Math.abs(du) * margin / tanV);
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      const d = dist - (p.dot(dir) - target.dot(dir));
      const nx = (p.dot(right) - target.dot(right)) / (d * tanV * aspect);
      const ny = (p.dot(up) - target.dot(up)) / (d * tanV);
      minX = Math.min(minX, nx); maxX = Math.max(maxX, nx);
      minY = Math.min(minY, ny); maxY = Math.max(maxY, ny);
    }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    if (Math.abs(cx) < 1e-4 && Math.abs(cy) < 1e-4) break;
    target.addScaledVector(right, cx * dist * tanV * aspect).addScaledVector(up, cy * dist * tanV);
  }
  return { target, dist: dist + 0.5 };
}

function thumbCameras() {
  const aspect = THUMB_W / THUMB_H;
  const pts = thumbContentPoints();
  const persp = new THREE.PerspectiveCamera(34, aspect, 0.5, 4000);
  const fit = framePoints(pts, THUMB_DIR, persp.fov, aspect);
  persp.position.copy(THUMB_DIR).multiplyScalar(fit.dist).add(fit.target);
  persp.lookAt(fit.target);

  // straight-down ortho view framed on the content's footprint
  const top = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000);
  const box = new THREE.Box3();
  for (const p of pts) box.expandByPoint(p);
  const cx = (box.min.x + box.max.x) / 2, cz = (box.min.z + box.max.z) / 2;
  const m = 1.06, viewH = Math.max((box.max.z - box.min.z) * m, ((box.max.x - box.min.x) * m) / aspect);
  top.left = -viewH * aspect / 2; top.right = viewH * aspect / 2; top.top = viewH / 2; top.bottom = -viewH / 2;
  top.up.set(0, 0, -1);
  top.position.set(cx, ORTHO_DIST, cz);
  top.lookAt(cx, 0, cz);
  top.updateProjectionMatrix();
  return { iso: persp, top };
}

function renderThumbViews() {
  const matte = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  const black = new THREE.Color(0x000000);
  const saved = {
    background: scene.background, override: scene.overrideMaterial,
    camera, pixelRatio: renderer.getPixelRatio(),
  };
  // Translucent surfaces (resist film, text decals, x-ray materials) add no
  // silhouette of their own: hide them for the matte pass.
  const faded = [];
  boardApi.root.traverse((o) => {
    if (o.visible && o.isMesh && someMaterial(o, (m) => m.transparent || m.opacity < 1)) faded.push(o);
  });
  const views = {};
  try {
    renderer.setPixelRatio(1);                 // exact THUMB_W × THUMB_H pixels
    renderer.setSize(THUMB_W, THUMB_H, false);
    for (const [name, cam] of Object.entries(thumbCameras())) {
      camera = cam;                            // the light rig follows the active camera
      updateLighting();
      renderer.render(scene, cam);
      const beauty = renderer.domElement.toDataURL('image/png');
      for (const o of faded) o.visible = false;
      scene.background = black;
      scene.overrideMaterial = matte;
      renderer.render(scene, cam);
      const alpha = renderer.domElement.toDataURL('image/png');
      scene.background = saved.background;
      scene.overrideMaterial = saved.override;
      for (const o of faded) o.visible = true;
      views[name] = { beauty, alpha };
    }
  } finally {
    scene.background = saved.background;
    scene.overrideMaterial = saved.override;
    camera = saved.camera;
    updateLighting();
    renderer.setPixelRatio(saved.pixelRatio);
    renderer.setSize(window.innerWidth, window.innerHeight, true);
    matte.dispose();
  }
  return views;
}

async function dataURLToImageData(url) {
  const blob = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(blob);
  const cv = document.createElement('canvas');
  cv.width = bmp.width; cv.height = bmp.height;
  const ctx = cv.getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return ctx.getImageData(0, 0, cv.width, cv.height);
}

/** Composites each view's beauty and alpha passes into one RGBA image
 *  (un-doing the dark scene background at anti-aliased edges) and encodes it
 *  as WebP, or PNG where the browser cannot encode WebP. */
async function composeThumbs(views) {
  const out = {};
  const bg = [11, 13, 18]; // scene background, for edge un-mixing
  for (const [name, v] of Object.entries(views)) {
    const beauty = await dataURLToImageData(v.beauty);
    const alpha = (await dataURLToImageData(v.alpha)).data;
    const d = beauty.data;
    for (let i = 0; i < d.length; i += 4) {
      const a = alpha[i] / 255;
      if (a === 0) { d[i + 3] = 0; continue; }
      for (let k = 0; k < 3; k++) d[i + k] = Math.min(255, Math.max(0, (d[i + k] - bg[k] * (1 - a)) / a));
      d[i + 3] = Math.round(a * 255);
    }
    const cv = document.createElement('canvas');
    cv.width = beauty.width; cv.height = beauty.height;
    cv.getContext('2d').putImageData(beauty, 0, 0);
    const probe = cv.toDataURL('image/webp');
    const webp = probe.startsWith('data:image/webp');
    out[name] = { url: webp ? probe : cv.toDataURL('image/png'), ext: webp ? 'webp' : 'png' };
  }
  return out;
}

/** Renders the card images for the current board. With `download` they are
 *  saved as thumbs/<id>-iso.<ext> and thumbs/<id>-top.<ext>; the result is
 *  also returned (data URLs) for scripted use. */
async function exportThumbs({ download = true } = {}) {
  if (!boardApi) return null;
  // canonical look for card images, whatever the viewer's current state
  const look = { xray: boardApi.getXray?.() ?? (boardApi.isXray?.() ? 1 : 0) };
  const layerVis = {};
  for (const [k, layer] of Object.entries(boardApi.layers)) layerVis[k] = layer.visible;
  try {
    boardApi.setXray(false);
    // inner copper is X-ray only — it is not part of the card images' look
    for (const [k, layer] of Object.entries(boardApi.layers)) if (k !== 'copperInner') layer.visible = true;
    clearSelection();
    const views = renderThumbViews();
    const images = await composeThumbs(views);
    const id = currentEntry?.id || fileNameLabel(boardData.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'board';
    if (download) {
      for (const [name, img] of Object.entries(images)) {
        const a = document.createElement('a');
        a.href = img.url;
        a.download = `${id}-${name}.${img.ext}`;
        a.click();
      }
    }
    return { id, images };
  } finally {
    boardApi.setXray(look.xray);
    for (const [k, layer] of Object.entries(boardApi.layers)) layer.visible = layerVis[k];
    syncXrayLegend();
  }
}

/* ---------------- UI wiring ---------------- */
function wireUI() {
  document.querySelectorAll('[data-preset]').forEach(btn => {
    btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
  });

  $('chk-copper').addEventListener('change', (e) => boardApi?.setReveal(e.target.checked));
  $('chk-silk').addEventListener('change', (e) => {
    if (!boardApi) return;
    boardApi.layers.silkTop.visible = e.target.checked;
    boardApi.layers.silkBottom.visible = e.target.checked;
  });
  $('chk-labels').addEventListener('change', (e) => {
    if (boardApi) boardApi.layers.labels.visible = e.target.checked;
  });
  $('chk-parts').addEventListener('change', (e) => {
    if (!boardApi) return;
    boardApi.layers.bodies.visible = e.target.checked;
    boardApi.layers.models.visible = e.target.checked;
  });
  $('rng-xray').addEventListener('input', (e) => {
    const pct = parseFloat(e.target.value) || 0;
    if (pct > 0) lastXrayPct = pct;
    $('xray-val').textContent = pct + '%';
    boardApi?.setXray(pct / 100);
    syncXrayLegend();
  });
  $('rng-xray').addEventListener('change', savePrefs);
  $('chk-rotate').addEventListener('change', (e) => { controls.autoRotate = e.target.checked && viewMode === '3d'; });
  $('btn-2d').addEventListener('click', () => setViewMode('2d'));
  $('btn-3d').addEventListener('click', () => setViewMode('3d'));
  $('btn-boards').addEventListener('click', toggleGallery);

  $('sel-theme').addEventListener('change', (e) => { opts.theme = e.target.value; boardApi?.setTheme(opts.theme); });
  $('sel-finish').addEventListener('change', (e) => { opts.finish = e.target.value; boardApi?.setFinish(opts.finish); });
  $('sel-thickness').addEventListener('change', async () => {
    syncOptsFromControls();
    savePrefs();
    await rebuild();
  });

  $('btn-capture').addEventListener('click', () => capture(2));
  $('btn-hi').addEventListener('click', () => capture(4));
  $('btn-reset').addEventListener('click', () => resetView());

  const fileInput = $('file-input');
  $('btn-open').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files[0];
    fileInput.value = '';
    if (f) await loadLocalFile(f);
  });

  // drag & drop
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; elDrop.classList.add('show'); });
  window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; if (!boardData) elDrop.classList.add('show'); else elDrop.classList.remove('show'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    elDrop.classList.remove('show');
    const f = e.dataTransfer.files[0];
    if (f) await loadLocalFile(f);
  });

  // keyboard
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
    const k = e.key.toLowerCase();
    // while the gallery is open it owns the screen; only B / Esc reach the viewer
    if (gallery?.isOpen() && k !== 'b' && k !== 'escape') return;
    if (k === 'b') toggleGallery();
    else if (k === 'h') document.body.classList.toggle('ui-hidden');
    else if (k === 'm') setViewMode(viewMode === '2d' ? '3d' : '2d');
    else if (k === ' ') {
      if (viewMode !== '3d') return;
      e.preventDefault(); controls.autoRotate = !controls.autoRotate; $('chk-rotate').checked = controls.autoRotate;
    }
    else if (k === 's') capture(2);
    else if (k === 'x') {
      // Solid ↔ X-ray shortcut: back to the last transparency level used
      const rng = $('rng-xray');
      const cur = parseFloat(rng.value) || 0;
      setXraySlider(cur > 0 ? 0 : (lastXrayPct || 100));
      rng.dispatchEvent(new Event('input', { bubbles: true }));
      savePrefs();
    }
    else if (k === 'r') resetView();
    else if (k === 't') exportThumbs();
    else if (k === 'escape') {
      if (gallery?.isOpen()) { if (boardApi) { hideGallery(); setUrlBoard(currentEntry?.id || null, 'push'); } }
      else if (selectedComp || selectedNet) clearSelection();
      else if (gallery) showGallery();
    }
    else if (k >= '1' && k <= '6') {
      if (viewMode === '2d') {
        if (k === '2') fit2D('front');
        else if (k === '5') fit2D('back');
      } else applyPreset(PRESETS[parseInt(k) - 1]);
    }
  });

  window.addEventListener('popstate', routeFromUrl);

  window.addEventListener('resize', () => {
    camera3d.aspect = window.innerWidth / window.innerHeight;
    camera3d.updateProjectionMatrix();
    if (viewMode === '2d') updateOrthoFrustum();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // persist every control so preferences survive reloads
  for (const [id] of PREF_CONTROLS) $(id).addEventListener('change', savePrefs);
  $('sel-theme').addEventListener('change', savePrefs);
  $('sel-finish').addEventListener('change', savePrefs);
}

function applyToggles() {
  if (!boardApi) return;
  boardApi.setReveal($('chk-copper').checked);
  boardApi.layers.silkTop.visible = $('chk-silk').checked;
  boardApi.layers.silkBottom.visible = $('chk-silk').checked;
  boardApi.layers.labels.visible = $('chk-labels').checked;
  boardApi.layers.bodies.visible = $('chk-parts').checked;
  boardApi.layers.models.visible = $('chk-parts').checked;
  boardApi.setTheme(opts.theme);
  boardApi.setFinish(opts.finish);
  boardApi.setXray(xrayLevel());
  $('xray-val').textContent = $('rng-xray').value + '%';
  syncXrayLegend();
}

/** X-ray mode shows a multilayer board's inner copper, one tint per layer;
 *  the legend in the control bar names them. Nothing to show in Solid mode or
 *  on a two-layer board. */
let lastXrayPct = 100; // keyboard X restores this level
let legendFor = null;
function syncXrayLegend() {
  const show = !!boardApi && (boardApi.getXray?.() || 0) > 0.02 && boardApi.innerLayers?.length > 0;
  const box = $('xray-legend');
  if (show && legendFor !== boardApi) {
    box.textContent = '';
    const label = document.createElement('span');
    label.className = 'ctl-label';
    label.textContent = 'Inner';
    box.appendChild(label);
    for (const l of boardApi.innerLayers) {
      const item = document.createElement('span');
      item.className = 'lg';
      item.title = l.name + ' — copper layer inside the board';
      const dot = document.createElement('i');
      dot.style.background = dot.style.color = l.color;
      item.append(dot, document.createTextNode(l.name));
      box.appendChild(item);
    }
    legendFor = boardApi;
  }
  box.classList.toggle('show', show);
  $('xray-sep').classList.toggle('show', show);
}

/** Thickness change: rebuild in place; the camera is left where it is. */
async function rebuild() {
  if (!boardData) return;
  boardData.thicknessMM = opts.thickness;
  try {
    await buildCurrent();
  } finally {
    hideLoading();
  }
}

/* ---------------- render loop ---------------- */
function animate(now) {
  requestAnimationFrame(animate);
  if (tween) {
    const t = Math.min(1, (now - tween.t0) / tween.dur);
    const e = easeInOut(t);
    camera.position.lerpVectors(tween.fromPos, tween.toPos, e);
    controls.target.lerpVectors(tween.fromTgt, tween.toTgt, e);
    if (t >= 1) tween = null;
  }
  controls.update();
  if (viewMode === '3d') {
    // Keep depth precision usable when zoomed far out: the copper/silk/resist
    // layers are stacked only ~0.002-0.02 mm apart, so pull the perspective
    // near plane out with the orbit distance instead of leaving it at 0.5 mm.
    const d = camera3d.position.distanceTo(controls3d.target);
    const near = Math.max(0.5, d * 0.12);
    if (Math.abs(camera3d.near - near) > near * 0.01) {
      camera3d.near = near;
      camera3d.updateProjectionMatrix();
    }
  }
  updateLighting();
  boardApi?.syncXraySide?.(camera);
  renderer.render(scene, camera);
  if (hoverDirty && now - lastHoverAt > 45) { lastHoverAt = now; updateHover(); }
}

/* ---------------- boot ---------------- */
async function boot() {
  const params = new URLSearchParams(location.search);
  const src = params.get('src');
  if (src) { await loadUrl(src); return; }

  catalog = await loadCatalog();
  if (catalog && catalog.boards.length) {
    gallery = createGallery({
      catalog,
      onOpen: (entry) => openBoard(entry, { push: true }),
      onFile: () => $('file-input').click(),
    });
    $('btn-boards').hidden = false;
    applyPrefsToControls();
    syncOptsFromControls();
    const id = params.get('board');
    const entry = id ? catalog.boards.find((b) => b.id === id) : null;
    if (entry) await openBoard(entry, { push: false });
    else {
      if (id) showError('Unknown board: ' + id);
      showGallery({ push: false });
    }
    return;
  }
  await autoDetect();
}

/* Debug/automation hook (see README): window.__viewer.api is the board API. */
const viewer = { api: null, data: null, THREE, scene, camera, controls, mode: viewMode, exportThumbs };
window.__viewer = viewer;
function syncViewer() {
  Object.assign(viewer, { api: boardApi, data: boardData, camera, controls, mode: viewMode });
}

wireUI();
requestAnimationFrame(animate);
boot();
