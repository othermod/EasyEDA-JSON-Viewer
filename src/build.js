/* build.js — turn parsed EasyEDA scene data into three.js geometry.
 *
 * Everything is built in "shape space" (mm, Y-up, Z = height above board top)
 * and hung under a root group rotated -90° about X so shape +Z becomes world up.
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import {
  strokeContours, nestRings, ensureCCW, ensureCW, circleRing, pointInRing, ringArea, cutHoles,
} from './geom.js?v=80';

const num = (s) => parseFloat(s) || 0;
const U = 0.254;

/* ---------------- GLB part models (models3d/) ----------------
 * models3d/manifest.json maps an LCSC code to a GLB produced by
 * tools/fetch_models.mjs + tools/optimize_models.mjs.  Models are shared by
 * every board built in this page session, so the manifest, the loaded GLBs
 * and everything derived from them (seat plane, registration silhouette)
 * live at module scope and survive rebuilds (thickness change) and board
 * switches. */

const MODELS_DIR = 'models3d/';
const MAX_PARALLEL_LOADS = 6;

/* Cache-busting. This module's own ?v= (set by index.html in development,
 * replaced with a content hash by tools/deploy.py on the site) versions the
 * manifest unless MANIFEST_REV is set, and each manifest entry's `rev` —
 * written by tools/deploy.py, otherwise the manifest-wide _rev refreshed by
 * the model tools whenever a model changes — versions the GLBs. So a part
 * stays cached until it really changes, and changed code can never be
 * shadowed by a stale cached module. */
const ASSET_V = new URLSearchParams(new URL(import.meta.url).search).get('v') || '';
const MANIFEST_REV = '';   // deploy.py: content hash of the deployed manifest.json
const qs = (rev) => (rev ? '?v=' + encodeURIComponent(rev) : '');

const gltfLoader = new GLTFLoader();
gltfLoader.setMeshoptDecoder(MeshoptDecoder);

let manifestPromise = null;
function loadManifest() {
  if (!manifestPromise) {
    manifestPromise = fetch(MODELS_DIR + 'manifest.json' + qs(MANIFEST_REV || ASSET_V))
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}));
  }
  return manifestPromise;
}
let modelRev = '';

const gltfCache = new Map();   // file → Promise<gltf>
const seatCache = new Map();   // file → detected seat plane
const regCache = new Map();    // file:scale → registration silhouette
const pegCache = new Map();    // file:scale → below-board peg / pin cluster centres

/* gltfpack output stores quantized integer attributes with the dequantizing
 * scale/translation on the node (plus a vertex index).  Convert once on load
 * to the plain layout the placement code expects — float32 POSITION in mm,
 * float32 NORMAL, float32 COLOR_0, identity node transform — so everything
 * downstream sees exactly what an uncompressed export contains.  Plain
 * float32 models are left untouched. */
function normalizeModel(root) {
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  const nm = new THREE.Matrix3();
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const g = o.geometry;
    const pos = g.getAttribute('position');
    const nor = g.getAttribute('normal');
    const col = g.getAttribute('color');
    if (!pos || pos.array instanceof Float32Array) return;
    const count = pos.count;
    o.updateMatrix();
    const m = o.matrix;
    nm.getNormalMatrix(m);
    const P = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(m);
      P[i * 3] = v.x; P[i * 3 + 1] = v.y; P[i * 3 + 2] = v.z;
    }
    g.setAttribute('position', new THREE.BufferAttribute(P, 3));
    if (nor) {
      const N = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        n.fromBufferAttribute(nor, i).applyMatrix3(nm).normalize();
        N[i * 3] = n.x; N[i * 3 + 1] = n.y; N[i * 3 + 2] = n.z;
      }
      g.setAttribute('normal', new THREE.BufferAttribute(N, 3));
    }
    if (col) {
      // RGBA vertex colour only matters when some alpha is below 1
      // (gltfpack pads RGB to RGBA with an alpha of exactly 1)
      let keepAlpha = false;
      if (col.itemSize === 4) {
        for (let i = 0; i < count && !keepAlpha; i++) {
          keepAlpha = Math.abs(col.getW(i) - 1) > 1 / 255;
        }
      }
      const size = keepAlpha ? 4 : 3;
      const C = new Float32Array(count * size);
      for (let i = 0; i < count; i++) {
        C[i * size] = col.getX(i); C[i * size + 1] = col.getY(i); C[i * size + 2] = col.getZ(i);
        if (keepAlpha) C[i * size + 3] = col.getW(i);
      }
      const attr = new THREE.BufferAttribute(C, size);
      g.setAttribute('color', attr);
    }
    // the dequantizing transform now lives in the vertex data
    o.position.set(0, 0, 0);
    o.quaternion.identity();
    o.scale.set(1, 1, 1);
    o.updateMatrix();
    g.computeBoundingBox();
    g.computeBoundingSphere();
  });
}

/** Centre points of features that protrude below the model's seating plane
 *  (pegs, posts, through-hole pins). Used to anchor fallback placements to
 *  matching board drill holes when the footprint has no stored 3D outline. */
function collectModelPegs(root, s, seatZ) {
  root.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const tmpM = new THREE.Matrix4();
  const v = new THREE.Vector3();
  const cell = 0.25;
  const cells = new Map();
  const zCut = seatZ * s - 0.12;
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const pos = o.geometry.attributes.position;
    if (!pos) return;
    tmpM.multiplyMatrices(invRoot, o.matrixWorld);
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(tmpM);
      const x = v.x * s, y = v.y * s, z = v.z * s;
      if (z >= zCut) continue;
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      const key = cx + ',' + cy;
      let c = cells.get(key);
      if (!c) { c = { minX: x, maxX: x, minY: y, maxY: y }; cells.set(key, c); }
      if (x < c.minX) c.minX = x; if (x > c.maxX) c.maxX = x;
      if (y < c.minY) c.minY = y; if (y > c.maxY) c.maxY = y;
    }
  });
  const seen = new Set(), out = [];
  for (const start of cells.keys()) {
    if (seen.has(start)) continue;
    const stack = [start]; seen.add(start);
    let mnX = Infinity, mxX = -Infinity, mnY = Infinity, myY = -Infinity, n = 0;
    while (stack.length) {
      const key = stack.pop(), c = cells.get(key);
      mnX = Math.min(mnX, c.minX); mxX = Math.max(mxX, c.maxX);
      mnY = Math.min(mnY, c.minY); myY = Math.max(myY, c.maxY);
      n++;
      const [cx, cy] = key.split(',').map(Number);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const nk = (cx + dx) + ',' + (cy + dy);
        if (cells.has(nk) && !seen.has(nk)) { seen.add(nk); stack.push(nk); }
      }
    }
    if (n >= 2) out.push({ x: (mnX + mxX) / 2, y: (mnY + myY) / 2 });
  }
  return out;
}

let activeLoads = 0;
const loadWaiters = [];
function acquireLoadSlot() {
  if (activeLoads < MAX_PARALLEL_LOADS) { activeLoads++; return Promise.resolve(); }
  return new Promise((r) => loadWaiters.push(r));
}
function releaseLoadSlot() {
  activeLoads--;
  const next = loadWaiters.shift();
  if (next) { activeLoads++; next(); }
}

/** Load (or reuse) one GLB. `onBytes` receives the ProgressEvent of a fresh
 *  download. A failed load is not cached, so a rebuild can retry it. */
function loadModel(file, rev = modelRev, onBytes) {
  const key = file + qs(rev);
  let p = gltfCache.get(key);
  if (p) return p;
  p = (async () => {
    await acquireLoadSlot();
    try {
      const gltf = await gltfLoader.loadAsync(MODELS_DIR + file + qs(rev), onBytes);
      normalizeModel(gltf.scene);
      return gltf;
    } finally {
      releaseLoadSlot();
    }
  })();
  p.catch(() => gltfCache.delete(key));
  gltfCache.set(key, p);
  return p;
}

/** Aggregate download progress over the models a board needs. `onProgress`
 *  is called with { label, loaded, total, loadedFiles, totalFiles } in bytes;
 *  manifest `bytes` gives the total up front, otherwise it grows as each
 *  response reports its length. */
function createModelProgress(entries, onProgress) {
  const files = entries.map((e) => ({ size: e.bytes || 0, known: e.bytes > 0, loaded: 0, done: false }));
  const emit = () => {
    if (!onProgress) return;
    let loaded = 0, total = 0, finished = 0;
    for (const f of files) {
      loaded += f.loaded; total += f.known ? f.size : f.loaded;
      if (f.done) finished++;
    }
    onProgress({ label: 'Loading 3D models…', unit: 'bytes', loaded, total, loadedFiles: finished, totalFiles: files.length });
  };
  // tracker(entry) → the onProgress callback handed to the loader
  return (entry) => {
    const f = files[entries.indexOf(entry)];
    return (ev) => {
      if (!ev || !ev.total) return;
      f.known = true;
      f.size = ev.total;
      f.loaded = ev.loaded;
      if (ev.loaded >= ev.total && !f.done) { f.done = true; emit(); return; }
      emit();
    };
  };
}

/* ---------------- material palettes ---------------- */

export const BOARD_THEMES = {
  green:  { top: 0x0d5c36, edge: 0x9fae7a, silk: 0xf3f2ec, name: 'Classic Green' },
  black:  { top: 0x17181d, edge: 0x33343a, silk: 0x3a3d42, name: 'Matte Black' },
  blue:   { top: 0x14417c, edge: 0x9fae7a, silk: 0xf3f2ec, name: 'Deep Blue' },
  red:    { top: 0x7c1f27, edge: 0xb09a86, silk: 0xf3f2ec, name: 'Crimson' },
  white:  { top: 0xe8e5da, edge: 0xc9c4b4, silk: 0x4a4a45, name: 'White' },
  yellow: { top: 0xb08a1e, edge: 0xc9b47e, silk: 0x3c342a, name: 'JLC Yellow' },
};

export const COPPER_FINISHES = {
  gold:   { color: 0xd9b45f, rough: 0.28, name: 'ENIG Gold' },
  silver: { color: 0xd7dade, rough: 0.22, name: 'HASL Silver' },
  copper: { color: 0xc07a45, rough: 0.32, name: 'Bare Copper' },
};

// 3D model placement is solved automatically per component from the
// footprint's projected model outline (layer-19 SVGNODE) and pad geometry
// that EasyEDA stores in the same JSON.  No component/LCSC-specific rotation
// tables are used.

/* ---------------- geometry soup helpers ---------------- */

function positionsOf(geo) {
  if (!geo) return null;
  const ng = geo.index ? geo.toNonIndexed() : geo;
  const pos = ng.getAttribute('position');
  const arr = new Float32Array(pos.array);
  if (ng !== geo) ng.dispose();
  return arr;
}

function mergeParts(parts) {
  const clean = parts.filter(Boolean);
  if (!clean.length) return null;
  let total = 0;
  for (const p of clean) total += p.length;
  const arr = new Float32Array(total);
  let o = 0;
  for (const p of clean) { arr.set(p, o); o += p.length; }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  const n = arr.length / 3;
  const normals = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) normals[i * 3 + 2] = 1; // shape-space +Z
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  return geo;
}

/** Flat filled geometry from nested ring groups, at height z.
 *  When triNet is given, one net id per output triangle is appended (from
 *  group.net, or netOverride when the caller supplies it). */
function ringsGeo(groups, z, triNet, netIdOf, netOverride) {
  const parts = [];
  for (const g of groups) {
    if (!g.outer || g.outer.pts.length < 3) continue;
    const shape = new THREE.Shape(ensureCCW(g.outer.pts).map(p => new THREE.Vector2(p.x, p.y)));
    for (const h of g.holes) {
      if (h.pts.length >= 3) shape.holes.push(new THREE.Path(ensureCW(h.pts).map(p => new THREE.Vector2(p.x, p.y))));
    }
    const geo = new THREE.ShapeGeometry(shape, 12);
    geo.translate(0, 0, z);
    const arr = positionsOf(geo);
    parts.push(arr);
    if (triNet) {
      const id = netOverride !== undefined ? netOverride : (g.net ? netIdOf(g.net) : -1);
      const n = arr.length / 9;
      for (let i = 0; i < n; i++) triNet.push(id);
    }
    geo.dispose();
  }
  return mergeParts(parts);
}

/** Flat stroke geometry from polylines, at height z.
 *  Strokes become proper offset outlines (miter joins + round caps),
 *  triangulated once — smooth silhouettes at any zoom. */
function strokesGeo(strokes, z, triNet, netIdOf) {
  const parts = [];
  for (const s of strokes) {
    if (!s.pts || s.pts.length < 2) continue;
    const hw = Math.max(s.w, 0.02) / 2;
    let tris = 0;
    for (const c of strokeContours([{ pts: s.pts, closed: s.closed }], hw)) {
      const shape = new THREE.Shape(ensureCCW(c.pts).map(p => new THREE.Vector2(p.x, p.y)));
      if (c.hole) shape.holes.push(new THREE.Path(ensureCW(c.hole).map(p => new THREE.Vector2(p.x, p.y))));
      const geo = new THREE.ShapeGeometry(shape, 8);
      geo.translate(0, 0, z);
      const arr = positionsOf(geo);
      parts.push(arr);
      tris += arr.length / 9;
      geo.dispose();
    }
    if (triNet) {
      const id = s.net ? netIdOf(s.net) : -1;
      for (let i = 0; i < tris; i++) triNet.push(id);
    }
  }
  return mergeParts(parts);
}

/** Open copper tubes (PTH barrels): radial normals, one geometry for all. */
function tubesGeo(tubes, seg = 16) {
  const pos = [], nrm = [];
  for (const t of tubes) {
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      // wall quads with radial normals (barrel seen from inside the hole)
      const quad = [
        [t.x + c0 * t.r, t.y + s0 * t.r, t.z0, c0, s0, 0],
        [t.x + c1 * t.r, t.y + s1 * t.r, t.z0, c1, s1, 0],
        [t.x + c1 * t.r, t.y + s1 * t.r, t.z1, c1, s1, 0],
        [t.x + c0 * t.r, t.y + s0 * t.r, t.z0, c0, s0, 0],
        [t.x + c1 * t.r, t.y + s1 * t.r, t.z1, c1, s1, 0],
        [t.x + c0 * t.r, t.y + s0 * t.r, t.z1, c0, s0, 0],
      ];
      for (const v of quad) { pos.push(v[0], v[1], v[2]); nrm.push(v[3], v[4], v[5]); }
    }
  }
  if (!pos.length) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nrm), 3));
  return geo;
}

function meshFrom(geo, mat, name) {
  if (!geo) return null;
  const m = new THREE.Mesh(geo, mat);
  m.name = name || '';
  m.frustumCulled = false;
  return m;
}

/* ---------------- main build ---------------- */

export async function buildBoard(data, opts = {}) {
  const T = data.thicknessMM || 1.6;
  const bb = data.bbox || { cx: 0, cy: 0, w: 100, h: 100 };
  // opts.onProgress({ label, unit: 'bytes'|'count', loaded, total, loadedFiles?, totalFiles? }) drives the loading UI
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  onProgress?.({ label: 'Building board…' });

  /* ---- net registry (for hover tooltips + net highlighting) ---- */
  const netNames = [];
  const netIdMap = new Map();
  const netIdOf = (name) => {
    if (!name) return -1;
    let id = netIdMap.get(name);
    if (id === undefined) { id = netNames.length; netNames.push(name); netIdMap.set(name, id); }
    return id;
  };
  const attachNets = (mesh, triNet, kind) => {
    if (!mesh) return mesh;
    const tris = mesh.geometry.attributes.position.count / 3;
    if (triNet.length !== tris) {
      console.warn('[net] triangle/net count mismatch on', mesh.name, triNet.length, 'vs', tris);
    }
    const arr = new Int32Array(tris).fill(-1);
    arr.set(triNet.length === tris ? triNet : triNet.slice(0, tris));
    mesh.userData.triNet = arr;
    mesh.userData.netKind = kind;
    return mesh;
  };

  // EasyEDA `objects` visibility table gates what the editor shows; honour it
  const ov = data.objVis || {};
  const visOn = (cls, f3) => {
    const e = ov[cls];
    if (!e) return true;
    return f3 ? (e.on && e.f3) : e.on;
  };
  // The `objects` table's third field marks what a 3D-only exporter kept;
  // EasyEDA exports disagree with the live editor (e.g. Prefix/Name have 3D
  // hidden even when the designator is printed on the board), so only the
  // editor-visibility flag gates text; the viewer's Labels switch is the
  // user-facing control.
  const textGate = { P: visOn('Prefix'), N: visOn('Name'), L: visOn('Text') };

  const root = new THREE.Group();
  root.rotation.x = -Math.PI / 2; // shape space → world (Y up)
  const center = new THREE.Group();
  center.position.set(-bb.cx, -bb.cy, 0);
  root.add(center);

  // ---- materials ----
  const theme = BOARD_THEMES[opts.theme || 'green'];
  const finish = COPPER_FINISHES[opts.finish || 'gold'];

  // The board substrate (mask over bare laminate) is a darker, matte tone;
  // the pour uses the full mask colour with more sheen (mask over copper).
  // Keeping those distinct makes the COPPERAREA cut-outs/clearances — which
  // are already in the source geometry — visible as dark gaps around traces,
  // pads and vias instead of hiding the pour.
  const SUBSTRATE_SHADE = 0.5;
  const matBoardTop = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(theme.top).multiplyScalar(SUBSTRATE_SHADE),
    roughness: 0.65, metalness: 0.0,
    clearcoat: 0.04, clearcoatRoughness: 0.6,
    envMapIntensity: 0.15,
  });
  const matBoardEdge = new THREE.MeshStandardMaterial({ color: theme.edge, roughness: 0.8, envMapIntensity: 0.2 });
  const matCopper = new THREE.MeshStandardMaterial({
    color: finish.color, metalness: 0.95, roughness: finish.rough, side: THREE.DoubleSide,
  });
  // bottom-side copper/pad/pour materials have the same look in normal view;
  // keeping them separate lets X-ray mode tint the bottom layers cool cyan so
  // top and bottom copper are distinguishable when both are seen at once.
  const matCopperBottom = matCopper.clone();
  // solid copper regions on outer layers (EasyEDA SOLIDREGION polygons) look
  // like copper in Solid view but are pour-like areas in X-ray, so they get
  // their own materials and fade with the pours instead of hiding far traces
  const matCopperFill = matCopper.clone();
  const matCopperFillBottom = matCopperBottom.clone();
  // pours use the mask colour at full brightness (solder mask over copper);
  // the copper finish is reserved for exposed pads, mask openings, and the
  // metal underneath masked traces/vias
  const matCopperPour = new THREE.MeshPhysicalMaterial({
    color: theme.top, metalness: 0.0, roughness: 0.46,
    clearcoat: 0.18, clearcoatRoughness: 0.4, side: THREE.DoubleSide,
    envMapIntensity: 0.22,
  });
  const matCopperPourBottom = matCopperPour.clone();
  // non-GND pours behave like traces: solid in X-ray and selectable; their
  // own material clones keep the Solid look while blending to trace colours
  const matCopperPourOther = matCopperPour.clone();
  const matCopperPourBottomOther = matCopperPourBottom.clone();
  const isGroundNet = (net) => /GND/i.test(net || '');
  // Translucent solder-resist film over copper covered by the mask (traces,
  // copper regions and tented via annular rings). 76% film lets the metallic
  // finish warm the track while the pour clearance geometry (dark substrate
  // gaps) provides crisp separation; exposed pads and layer-7/8 mask-opening
  // artwork remain bare finish on top.
  const matResist = new THREE.MeshPhysicalMaterial({
    color: theme.top, metalness: 0.0, roughness: 0.42,
    clearcoat: 0.22, clearcoatRoughness: 0.4,
    envMapIntensity: 0.25,
    transparent: true, opacity: 0.76, depthWrite: false,
    side: THREE.DoubleSide,
  });
  const matPad = new THREE.MeshStandardMaterial({
    color: finish.color, metalness: 0.95, roughness: Math.max(0.18, finish.rough - 0.08),
    side: THREE.DoubleSide,
  });
  const matPadBottom = matPad.clone();
  const matSilk = new THREE.MeshStandardMaterial({ color: theme.silk, roughness: 0.6, side: THREE.DoubleSide, envMapIntensity: 0.3 });
  const silkMats = [matSilk]; // theme retints every silk material incl. text decals
  const matCopperText = new THREE.MeshStandardMaterial({
    color: finish.color, metalness: 0.95, roughness: Math.max(0.18, finish.rough - 0.08),
    transparent: true, alphaTest: 0.35, side: THREE.DoubleSide,
  });
  const copperTextMats = [matCopperText];
  const matCopperTextBottom = matCopperText.clone();
  const copperTextBottomMats = [matCopperTextBottom];
  const matHole = new THREE.MeshStandardMaterial({ color: 0x0a0b0d, roughness: 1, side: THREE.DoubleSide, envMapIntensity: 0.2 });
  // selected-net highlight: magenta on the top copper, lime on the bottom so
  // the two sides stay distinguishable where they overlap in X-ray
  const netHiMat = (color) => new THREE.MeshBasicMaterial({
    color, toneMapped: false, side: THREE.DoubleSide,
    transparent: true, opacity: 0.92, depthWrite: false,
  });
  const matNetHiTop = netHiMat(0xff3fb4);
  const matNetHiBottom = netHiMat(0x6dff3a);

  // ---- layer groups ----
  const layers = {};
  const groupFor = (name) => {
    const g = new THREE.Group();
    g.name = name;
    center.add(g);
    layers[name] = g;
    return g;
  };
  const gBoard = groupFor('board');
  const gCopperTop = groupFor('copperTop');
  const gCopperBottom = groupFor('copperBottom');
  const gPads = groupFor('pads');
  const gSilkTop = groupFor('silkTop');
  const gSilkBottom = groupFor('silkBottom');
  const gLabels = groupFor('labels');
  const gBodies = groupFor('bodies');
  const gModels = groupFor('models');
  const gNetHi = groupFor('netHighlight');
  // highlight meshes are ordered individually (top/bottom split) so a selected
  // net's far-side copper fades with the board like normal far traces
  const netHiMeshes = [];
  gBodies.visible = gModels.visible = visOn('Component');
  gCopperTop.visible = gCopperBottom.visible = visOn('Track');

  /* ---- board substrate ---- */
  const nested = nestRings(data.outlineRings);
  // vias are drilled bores too: cut them through the substrate as well, or
  // the solid board floor shows up inside every barrel and hides the hole
  const substrateHoles = [
    ...data.holes.map(h => ({ cx: h.cx, cy: h.cy, r: h.r })),
    ...data.vias.map(v => ({ cx: v.x, cy: v.y, r: Math.max(v.rIn - 0.005, 0.05) })),
  ];
  for (const h of substrateHoles) {
    const ring = { pts: circleRing(h.cx, h.cy, h.r, 28) };
    let best = null;
    for (const o of nested) {
      if (pointInRing({ x: h.cx, y: h.cy }, o.outer.pts)) {
        if (!best || ringArea(o.outer.pts) < ringArea(best.outer.pts)) best = o;
      }
    }
    if (best) best.holes.push(ring);
  }
  const boardShapes = nested
    .filter(o => o.outer.pts.length >= 3)
    .map(o => {
      const s = new THREE.Shape(ensureCCW(o.outer.pts).map(p => new THREE.Vector2(p.x, p.y)));
      for (const hl of o.holes) {
        if (hl.pts.length >= 3) s.holes.push(new THREE.Path(ensureCW(hl.pts).map(p => new THREE.Vector2(p.x, p.y))));
      }
      return s;
    });
  let boardParts = null; // { top, bottom, edge } — split for the X-ray pass
  if (boardShapes.length) {
    const geo = new THREE.ExtrudeGeometry(boardShapes, { depth: T, bevelEnabled: false });
    geo.translate(0, 0, -T);
    // One ExtrudeGeometry holds the top/bottom caps and every side wall
    // (outer rim + hole walls) with two materials.  In the opaque pass depth
    // testing sorts them, but once transparency is on there is no depth
    // write — the edge triangles would paint over the top face around every
    // hole.  Split into top, bottom and edge meshes so the X-ray pass can
    // order them (bottom → edge → top from above, reversed from below).
    const src = geo.attributes.position, nrm = geo.attributes.normal;
    const idx = geo.index;
    const triCount = (idx ? idx.count : src.count) / 3;
    const gi = (i) => idx ? idx.getX(i) : i;
    const bucket = { top: { p: [], n: [] }, bottom: { p: [], n: [] }, edge: { p: [], n: [] } };
    for (let t = 0; t < triCount; t++) {
      const a = gi(t * 3), b = gi(t * 3 + 1), c = gi(t * 3 + 2);
      // cap triangles (material 0) by their z; side walls (material 1) → edge
      const zc = (src.getZ(a) + src.getZ(b) + src.getZ(c)) / 3;
      const dst = matIndexOfTriangle(geo, t * 3) === 1
        ? bucket.edge
        : (zc > -T / 2 ? bucket.top : bucket.bottom);
      for (const v of [a, b, c]) {
        dst.p.push(src.getX(v), src.getY(v), src.getZ(v));
        if (nrm) dst.n.push(nrm.getX(v), nrm.getY(v), nrm.getZ(v));
      }
    }
    const mk = (name, d, mat) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(d.p), 3));
      if (d.n.length) g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(d.n), 3));
      else g.computeVertexNormals();
      const m = new THREE.Mesh(g, mat);
      m.name = name;
      m.receiveShadow = false;
      gBoard.add(m);
      return m;
    };
    boardParts = {
      top: mk('boardTop', bucket.top, matBoardTop),
      bottom: mk('boardBottom', bucket.bottom, matBoardTop),
      edge: mk('boardEdge', bucket.edge, matBoardEdge),
    };
    geo.dispose();
  }

  /** material index of the ExtrudeGeometry group containing vertex i */
  function matIndexOfTriangle(g, vi) {
    for (const gr of g.groups || []) if (vi >= gr.start && vi < gr.start + gr.count) return gr.materialIndex;
    return 0;
  }

  // Every bore in the board. Traces run to the centre of a pad or via, so the
  // holes are cut out of them: the dark hole discs would not hide the rest in
  // X-ray, nor under a net highlight.
  const bores = [
    ...data.holes.map(h => ({ x: h.cx, y: h.cy, r: h.r })),
    ...data.vias.map(v => ({ x: v.x, y: v.y, r: v.rIn })),
    ...[...data.pads, ...data.components.flatMap(c => c.pads)].filter(p => p.drill > 0.05 && p.center)
      .map(p => ({ x: p.center.x, y: p.center.y, r: p.drill })),
  ];
  const drilled = (geo, nets) => geo && mergeParts([cutHoles(positionsOf(geo), bores, nets)]);

  /* ---- copper: tracks, pours, mask-exposed logo ---- */
  const copperTop = [...data.copperTop];
  const copperBottom = [...data.copperBottom];
  const poursTop = [], poursBottom = [];
  {
    // safety net: EasyEDA clips pours to the board outline at render time,
    // but the exporter's drawn boundary (f[4]) can predate that clip — drop
    // any pour group that escapes the outline instead of sheeting over it
    let ox0 = Infinity, oy0 = Infinity, ox1 = -Infinity, oy1 = -Infinity;
    for (const r of data.outlineRings) for (const p of r.pts) {
      ox0 = Math.min(ox0, p.x); ox1 = Math.max(ox1, p.x);
      oy0 = Math.min(oy0, p.y); oy1 = Math.max(oy1, p.y);
    }
    const inBoard = g => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of g.outer.pts) {
        x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
        y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      }
      return x0 >= ox0 - 0.2 && x1 <= ox1 + 0.2 && y0 >= oy0 - 0.2 && y1 <= oy1 + 0.2;
    };
    let dropped = 0;
    for (const p of data.pours) {
      for (const g of p.groups) {
        if (!inBoard(g)) { dropped++; continue; }
        g.net = p.net || '';
        // layer 1 = top face, 2 = bottom face (the parser keeps outer layers only)
        if (p.layer === 1) poursTop.push(g);
        else poursBottom.push(g);
      }
    }
    if (dropped) console.warn('[pour] dropped', dropped, 'group(s) outside board outline');

  }
  const maskLogoTopGroups = data.maskFillTop.map(f => nestRings(f.rings)).flat();
  const maskLogoBottomGroups = (data.maskFillBottom || []).map(f => nestRings(f.rings)).flat();
  const copperFillTopGroups = [];
  for (const f of data.copperFillTop || []) for (const g of nestRings(f.rings)) { g.net = f.net || ''; copperFillTopGroups.push(g); }
  const copperFillBottomGroups = [];
  for (const f of data.copperFillBottom || []) for (const g of nestRings(f.rings)) { g.net = f.net || ''; copperFillBottomGroups.push(g); }

  for (const comp of data.components) {
    for (const s of comp.strokes) {
      if (s.layer === 1) copperTop.push(s);
      else if (s.layer === 2) copperBottom.push(s);
    }
    for (const sr of comp.svgRings) {
      if (sr.layer === 7) maskLogoTopGroups.push(...nestRings(sr.rings));
      else if (sr.layer === 8) maskLogoBottomGroups.push(...nestRings(sr.rings));
    }
  }

  const netTargets = [];
  {
    const fillTopGndGroups = [], fillTopOtherGroups = [];
    const fillBottomGndGroups = [], fillBottomOtherGroups = [];
    for (const g of copperFillTopGroups) (isGroundNet(g.net) ? fillTopGndGroups : fillTopOtherGroups).push(g);
    for (const g of copperFillBottomGroups) (isGroundNet(g.net) ? fillBottomGndGroups : fillBottomOtherGroups).push(g);
    const pourTopGnd = [], pourTopOther = [];
    const pourBottomGnd = [], pourBottomOther = [];
    for (const g of poursTop) (isGroundNet(g.net) ? pourTopGnd : pourTopOther).push(g);
    for (const g of poursBottom) (isGroundNet(g.net) ? pourBottomGnd : pourBottomOther).push(g);

    // non-GND fills render with the trace stacks so they stay solid/selectable
    const topNets = [], bottomNets = [];
    const strokeTop = strokesGeo(copperTop, 0.012, topNets, netIdOf);
    const fillOtherTop = ringsGeo(fillTopOtherGroups, 0.011, topNets, netIdOf);
    const geo = drilled(mergeParts([positionsOf(strokeTop), positionsOf(fillOtherTop)]), topNets);
    const m = meshFrom(geo, matCopper, 'copperTop');
    if (m) {
      attachNets(m, topNets, 'Trace');
      netTargets.push(m);
      gCopperTop.add(m);
      // same geometry, blended on top in the transparent pass: a slightly
      // translucent resist film lets the copper read through as raised trace
      const coat = meshFrom(m.geometry, matResist, 'resistTop');
      gCopperTop.add(coat);
    }
    // GND solid fills keep the pour treatment (fade in X-ray, not pickable)
    const fillTopNets = [];
    const fillTop = mergeParts([positionsOf(ringsGeo(fillTopGndGroups, 0.011, fillTopNets, netIdOf))]);
    const mFill = meshFrom(fillTop, matCopperFill, 'copperFillTop');
    if (mFill) {
      attachNets(mFill, fillTopNets, 'Copper fill');
      mFill.userData.netPickable = false;
      netTargets.push(mFill);
      gCopperTop.add(mFill);
      const coatF = meshFrom(mFill.geometry, matResist, 'resistTopFill');
      if (coatF) gCopperTop.add(coatF);
    }
    const mLogoT = meshFrom(ringsGeo(maskLogoTopGroups, 0.0128), matCopper, 'maskOpenTop');
    if (mLogoT) gCopperTop.add(mLogoT);
    // island groups of one pour overlap each other; at exactly coplanar z
    // they z-fight into jagged speckle at grazing angles, so stagger each
    // group by a fraction of a micron-per-group (sub-pixel at any zoom)
    const pourTopNets = [];
    const geoPour = mergeParts(pourTopGnd.map((g, i) => positionsOf(ringsGeo([g], 0.004 + i * 0.00002, pourTopNets, netIdOf))));
    const mPour = meshFrom(geoPour, matCopperPour, 'poursTop');
    if (mPour) {
      mPour.visible = visOn('Copper_Area');
      attachNets(mPour, pourTopNets, 'Copper pour');
      mPour.userData.netPickable = false;
      netTargets.push(mPour);
      gCopperTop.add(mPour);
    }
    const pourTopOtherNets = [];
    const geoPourOther = mergeParts(pourTopOther.map((g, i) => positionsOf(ringsGeo([g], 0.004 + i * 0.00002, pourTopOtherNets, netIdOf))));
    const mPourOther = meshFrom(drilled(geoPourOther, pourTopOtherNets), matCopperPourOther, 'poursTopOther');
    if (mPourOther) {
      mPourOther.visible = visOn('Copper_Area');
      attachNets(mPourOther, pourTopOtherNets, 'Copper pour');
      netTargets.push(mPourOther);
      gCopperTop.add(mPourOther);
    }

    const strokeBottom = strokesGeo(copperBottom, -T - 0.012, bottomNets, netIdOf);
    const fillOtherBottom = ringsGeo(fillBottomOtherGroups, -T - 0.011, bottomNets, netIdOf);
    const geoB = drilled(mergeParts([positionsOf(strokeBottom), positionsOf(fillOtherBottom)]), bottomNets);
    const mb = meshFrom(geoB, matCopperBottom, 'copperBottom');
    if (mb) {
      attachNets(mb, bottomNets, 'Trace');
      netTargets.push(mb);
      gCopperBottom.add(mb);
      const coatB = meshFrom(mb.geometry, matResist, 'resistBottom');
      gCopperBottom.add(coatB);
    }
    const fillBottomNets = [];
    const fillBottom = mergeParts([positionsOf(ringsGeo(fillBottomGndGroups, -T - 0.011, fillBottomNets, netIdOf))]);
    const mFillB = meshFrom(fillBottom, matCopperFillBottom, 'copperFillBottom');
    if (mFillB) {
      attachNets(mFillB, fillBottomNets, 'Copper fill');
      mFillB.userData.netPickable = false;
      netTargets.push(mFillB);
      gCopperBottom.add(mFillB);
      const coatFB = meshFrom(mFillB.geometry, matResist, 'resistBottomFill');
      if (coatFB) gCopperBottom.add(coatFB);
    }
    const mLogoB = meshFrom(ringsGeo(maskLogoBottomGroups, -T - 0.0128), matCopperBottom, 'maskOpenBottom');
    if (mLogoB) gCopperBottom.add(mLogoB);
    const pourBottomNets = [];
    const geoPourB = mergeParts(pourBottomGnd.map((g, i) => positionsOf(ringsGeo([g], -T - 0.004 - i * 0.00002, pourBottomNets, netIdOf))));
    const mPourB = meshFrom(geoPourB, matCopperPourBottom, 'poursBottom');
    if (mPourB) {
      mPourB.visible = visOn('Copper_Area');
      attachNets(mPourB, pourBottomNets, 'Copper pour');
      mPourB.userData.netPickable = false;
      netTargets.push(mPourB);
      gCopperBottom.add(mPourB);
    }
    const pourBottomOtherNets = [];
    const geoPourOtherB = mergeParts(pourBottomOther.map((g, i) => positionsOf(ringsGeo([g], -T - 0.004 - i * 0.00002, pourBottomOtherNets, netIdOf))));
    const mPourOtherB = meshFrom(drilled(geoPourOtherB, pourBottomOtherNets), matCopperPourBottomOther, 'poursBottomOther');
    if (mPourOtherB) {
      mPourOtherB.visible = visOn('Copper_Area');
      attachNets(mPourOtherB, pourBottomOtherNets, 'Copper pour');
      netTargets.push(mPourOtherB);
      gCopperBottom.add(mPourOtherB);
    }
  }

  /* ---- inner copper layers (multilayer boards) ----
   * Copper between the faces sits inside the substrate, so it is no part of
   * the Solid look: X-ray mode shows it at its depth in the stack (layer 21
   * is the first one below the top face, so a 4-layer board puts it a quarter
   * of the way down), one tint per layer so a signal layer can be told from
   * a ground plane. Traces stay solid; large areas (pours, planes) stay
   * faint so they tint the board instead of hiding it. */
  const gCopperInner = groupFor('copperInner');
  // magenta, violet, coral, lime… — chosen to sit apart from the top face's
  // copper finish (gold/silver) and the bottom face's cyan
  const INNER_TINTS = [0xff5ec8, 0x8f7bff, 0xff7a4d, 0xb6ff4d, 0x5ea8ff, 0xffe066];
  const innerLegend = []; // [{layer, name, color}] top to bottom
  const innerMats = [];   // [{m, baseOpacity}]: faded in by the X-ray slider
  let copperRevealed = visOn('Track');
  {
    const recs = data.innerCopper || [];
    // stack depth: the file's copper layer count when it states one, otherwise
    // two faces plus as many inner layers as the highest layer id in use
    const deepest = recs.reduce((m, r) => Math.max(m, r.layer), 20);
    const stack = data.copperLayers || deepest - 18;
    recs.forEach((rec, i) => {
      const k = rec.layer - 20;             // 1 … stack-1: position from the top face
      const z = -T * k / stack;
      const tint = INNER_TINTS[i % INNER_TINTS.length];
      const matTrace = new THREE.MeshStandardMaterial({
        color: tint, metalness: 0.55, roughness: 0.34, side: THREE.DoubleSide,
        transparent: true, opacity: 1.0, depthWrite: false,
      });
      const matPour = matTrace.clone();
      matPour.opacity = 0.05;
      innerMats.push({ m: matTrace, baseOpacity: matTrace.opacity }, { m: matPour, baseOpacity: matPour.opacity });

      const fillGroups = [], gndFillGroups = [];
      for (const f of rec.fills) for (const g of nestRings(f.rings)) {
        g.net = f.net || '';
        (isGroundNet(g.net) ? gndFillGroups : fillGroups).push(g);
      }
      const gndPours = [], otherPours = [];
      rec.pours.forEach((p, pi) => p.groups.forEach((g) => {
        g.net = p.net || '';
        (isGroundNet(g.net) ? gndPours : otherPours).push({ g, pi });
      }));
      const nets = [];
      const mTrace = meshFrom(drilled(mergeParts([
        positionsOf(strokesGeo(rec.tracks, z + 0.004, nets, netIdOf)),
        positionsOf(ringsGeo(fillGroups, z + 0.003, nets, netIdOf)),
        positionsOf(ringsGeo(otherPours.map(o => o.g), z + 0.002, nets, netIdOf)),
      ]), nets), matTrace, 'innerTraces' + rec.layer);
      // stagger pour groups by a fraction of a micron so coplanar islands
      // don't z-fight (same trick as the outer pours)
      const pourNets = [];
      const mPour = meshFrom(mergeParts([
        positionsOf(ringsGeo(gndFillGroups, z + 0.003, pourNets, netIdOf)),
        ...gndPours.map(({ g, pi }) => positionsOf(ringsGeo([g], z + 0.002 - pi * 0.00002, pourNets, netIdOf))),
      ]), matPour, 'innerPours' + rec.layer);

      if (!mTrace && !mPour) return;
      const g = new THREE.Group();
      g.name = 'copperInner' + rec.layer;
      const kind = rec.name ? 'Inner · ' + rec.name : 'Inner layer ' + k;
      if (mTrace) { attachNets(mTrace, nets, kind); netTargets.push(mTrace); g.add(mTrace); }
      if (mPour) {
        attachNets(mPour, pourNets, kind); mPour.userData.netPickable = false;
        netTargets.push(mPour); g.add(mPour);
      }
      gCopperInner.add(g);
      innerLegend.push({
        layer: rec.layer, name: rec.name || 'Inner' + k,
        color: '#' + tint.toString(16).padStart(6, '0'),
      });
    });
  }
  gCopperInner.visible = false; // X-ray only; setXray()/setReveal() own this
  // (gNetHi stays at group order 0: mesh renderOrder places the highlight)

  /* ---- pads (SMD/TH from footprints and global pad items) ---- */
  // EasyEDA can also encode through-hole drills as separate HOLE items. Only
  // link a hole to a pad when their centres truly coincide; never move pad
  // geometry (apparently aligned NPTH holes next to SMD pads are unrelated).
  const allPads = [...data.pads, ...data.components.flatMap(c => c.pads)];
  for (const h of data.holes) {
    h.plated = false;
    for (const p of allPads) {
      if (!p.center) continue;
      const dx = p.center.x - h.cx, dy = p.center.y - h.cy;
      if (h.r > p.drill && Math.hypot(dx, dy) < 0.06) {
        p.drill = h.r;
        h.plated = true; // copper at the drill = plated through-hole
      }
    }
  }
  const padPartsTop = [], padPartsBottom = [];
  const padTopNets = [], padBottomNets = [];
  for (const pad of allPads) {
    const sides = pad.layer === 11 ? ['top', 'bottom'] : [pad.layer === 2 ? 'bottom' : 'top'];
    const pid = netIdOf(pad.net);
    for (const side of sides) {
      const rings = nestRings(pad.poly.map(p => ({ pts: p })));
      if (pad.drill > 0.05 && pad.center) {
        const dr = { pts: circleRing(pad.center.x, pad.center.y, pad.drill, 20) };
        for (const g of rings) g.holes.push(dr);
      }
      const z = side === 'top' ? 0.014 : -T - 0.014;
      const arr = positionsOf(ringsGeo(rings, z, side === 'top' ? padTopNets : padBottomNets, netIdOf, pid));
      (side === 'top' ? padPartsTop : padPartsBottom).push(arr);
    }
  }
  const padMeshT = meshFrom(mergeParts(padPartsTop), matPad, 'padsTop');
  if (padMeshT) {
    padMeshT.visible = visOn('Pad');
    attachNets(padMeshT, padTopNets, 'Pad');
    netTargets.push(padMeshT);
    gPads.add(padMeshT);
  }
  const padMeshB = meshFrom(mergeParts(padPartsBottom), matPadBottom, 'padsBottom');
  if (padMeshB) {
    padMeshB.visible = visOn('Pad');
    attachNets(padMeshB, padBottomNets, 'Pad');
    netTargets.push(padMeshB);
    gPads.add(padMeshB);
  }

  /* ---- vias + TH drills: gold annulus, copper barrel through the board ----
   * The old flat dark discs sat ON the surface and hid the bores; a real PTH
   * is an open tube of copper through the substrate. */
  {
    const annTop = [], annBottom = [], barrels = [];
    const coatTop = [], coatBottom = [];
    const viaTopNets = [], viaBottomNets = [];
    for (const v of data.vias) {
      const rOut = v.rOut;
      const rIn = v.rIn;
      const vid = netIdOf(v.net);
      const ann = [{ outer: { pts: circleRing(v.x, v.y, rOut, 28) }, holes: [{ pts: circleRing(v.x, v.y, rIn, 24) }] }];
      annTop.push(positionsOf(ringsGeo(ann, 0.014, viaTopNets, netIdOf, vid)));
      annBottom.push(positionsOf(ringsGeo(ann, -T - 0.014, viaBottomNets, netIdOf, vid)));
      // vias are tented by default: coat the same annular rings in resist
      coatTop.push(positionsOf(ringsGeo(ann, 0.014)));
      coatBottom.push(positionsOf(ringsGeo(ann, -T - 0.014)));
      barrels.push({ x: v.x, y: v.y, r: Math.max(rIn - 0.01, 0.05), z0: 0.02, z1: -T - 0.02 });
    }
    // holes are rendered as transparent voids/barrels: their copper annuli
    // come from the pad shapes themselves (or from vias), so there is no
    // extra circular annulus to draw here (it z-fought and leaked outside
    // non-circular pads)
    for (const h of data.holes) {
      barrels.push({ x: h.cx, y: h.cy, r: Math.max(h.r - 0.01, 0.05), z0: 0.02, z1: -T - 0.02 });
    }
    // top and bottom annuli are separate meshes: the bottom face is drawn
    // before the substrate in the X-ray pass (so it fades in with the board),
    // the top face after it
    const maT = meshFrom(mergeParts(annTop), matPad, 'viaRingsTop');
    if (maT) {
      maT.visible = visOn('Via');
      attachNets(maT, viaTopNets, 'Via');
      netTargets.push(maT);
      gPads.add(maT);
    }
    const maB = meshFrom(mergeParts(annBottom), matPadBottom, 'viaRingsBottom');
    if (maB) {
      maB.visible = visOn('Via');
      attachNets(maB, viaBottomNets, 'Via');
      netTargets.push(maB);
      gPads.add(maB);
    }
    const vcT = meshFrom(mergeParts(coatTop), matResist, 'viaResistTop');
    if (vcT) { vcT.visible = visOn('Via'); gPads.add(vcT); }
    const vcB = meshFrom(mergeParts(coatBottom), matResist, 'viaResistBottom');
    if (vcB) { vcB.visible = visOn('Via'); gPads.add(vcB); }
    // bore walls read dark in every real PCB render — no light gets down a
    // 0.3 mm hole; gold barrels made each hole look like a filled disc
    const mb = meshFrom(tubesGeo(barrels), matHole, 'barrels');
    if (mb) { mb.visible = visOn('Via'); gPads.add(mb); }
  }

  /* ---- drill voids ----------------------------------------------------
   * Flat dark discs at every drill, via and TH pad bore, sitting above the
   * pour stack. EasyEDA's clipped pour contours are scrambled walks whose
   * triangulation cannot be trusted to keep voids open, so the bore void is
   * drawn explicitly (this is also how EasyEDA itself renders bores: flat
   * dark) instead of being cut out of an unreliable copper fill. */
  {
    const voidRings = [];
    for (const h of data.holes) {
      voidRings.push({ outer: { pts: circleRing(h.cx, h.cy, h.r, 24) }, holes: [] });
    }
    for (const v of data.vias) {
      voidRings.push({ outer: { pts: circleRing(v.x, v.y, Math.max(v.rIn - 0.005, 0.05), 20) }, holes: [] });
    }
    for (const c of data.components) {
      for (const p of c.pads) {
        if (p.drill > 0.05 && p.center) {
          voidRings.push({ outer: { pts: circleRing(p.center.x, p.center.y, Math.max(p.drill - 0.01, 0.05), 20) }, holes: [] });
        }
      }
    }
    for (const p of data.pads) {
      if (p.drill > 0.05 && p.center) {
        voidRings.push({ outer: { pts: circleRing(p.center.x, p.center.y, Math.max(p.drill - 0.01, 0.05), 20) }, holes: [] });
      }
    }
    // above the trace/pour stack, below pads and annuli, so nothing copper
    // or silk can sheet over a bore and refill it
    const vt = meshFrom(ringsGeo(voidRings, 0.013), matHole, 'voidsTop');
    if (vt) gPads.add(vt);
    const vb = meshFrom(ringsGeo(voidRings, -T - 0.013), matHole, 'voidsBottom');
    if (vb) gPads.add(vb);
  }

  /* ---- silkscreen + labels ---- */
  const silkTopStrokes = [...data.silkTop];
  const silkBottomStrokes = [...data.silkBottom];
  const silkTopFills = [];
  const silkBottomFills = [];
  // component labels (designators/values) live in the labels group so the
  // Labels switch hides them; free board text (title blocks) is silk and
  // follows the Silk switch instead
  const labelTextTop = [];
  const labelTextBottom = [];
  const silkTextTop = [];
  const silkTextBottom = [];

  for (const rec of data.silkFillTop) {
    if (rec.type === 'text') {
      if (rec.hidden || !textGate[rec.kind]) continue;
      if (rec.kind === 'L') silkTextTop.push(rec); else labelTextTop.push(rec);
    } else silkTopFills.push(...nestRings(rec.rings));
  }
  for (const rec of data.silkFillBottom) {
    if (rec.type === 'text') {
      if (rec.hidden || !textGate[rec.kind]) continue;
      if (rec.kind === 'L') silkTextBottom.push(rec); else labelTextBottom.push(rec);
    } else silkBottomFills.push(...nestRings(rec.rings));
  }

  for (const comp of data.components) {
    for (const s of comp.strokes) {
      if (s.layer === 3) silkTopStrokes.push(s);
      else if (s.layer === 4) silkBottomStrokes.push(s);
    }
    for (const sr of comp.svgRings) {
      if (sr.layer === 3) silkTopFills.push(...nestRings(sr.rings));
      else if (sr.layer === 4) silkBottomFills.push(...nestRings(sr.rings));
    }
    for (const t of comp.texts) {
      if (t.hidden || !textGate[t.kind]) continue;
      if (t.kind === 'L') (t.layer === 4 ? silkTextBottom : silkTextTop).push(t);
      else (t.layer === 4 ? labelTextBottom : labelTextTop).push(t);
    }
  }

  /* ---- text: rasterised stroke decals -------------------------------
   * Glyph centrelines are stroked on an offscreen canvas (round joins /
   * caps, perfect at any corner) and projected back as alpha decals.
   * Offset-contour stroking self-intersects at 0.18 mm glyph corners,
   * so text gets the texture treatment while traces keep geometry. */
  const matSilkText = new THREE.MeshStandardMaterial({
    color: theme.silk, roughness: 0.6, metalness: 0,
    transparent: true, alphaTest: 0.35, side: THREE.DoubleSide,
  });
  const PX_PER_MM = 96;
  const textDecals = (records, z, groupName, baseMat = matSilkText, matList = null) => {
    for (const r of records) {
      let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity;
      for (const s of r.subs) for (const p of s.pts) {
        if (p.x < mnx) mnx = p.x; if (p.x > mxx) mxx = p.x;
        if (p.y < mny) mny = p.y; if (p.y > mxy) mxy = p.y;
      }
      if (!isFinite(mnx)) continue;
      const pad = r.penW;
      const w = (mxx - mnx) + pad * 2, h = (mxy - mny) + pad * 2;
      const cw = Math.max(8, Math.ceil(w * PX_PER_MM));
      const ch = Math.max(8, Math.ceil(h * PX_PER_MM));
      const cv = document.createElement('canvas');
      cv.width = cw; cv.height = ch;
      const ctx = cv.getContext('2d');
      ctx.clearRect(0, 0, cw, ch);
      // EasyEDA writes text two ways: closed outline contours (fill with the
      // even-odd rule so counters open) and open stroke centrelines (pen them).
      // Classify per subpath so both encodings render correctly.
      // sparse centreline data gets Chaikin-smoothed so stroked glyphs
      // read as smooth curves instead of faceted polylines
      const chaikin = (pts) => {
        let out = pts;
        for (let k = 0; k < 2; k++) {
          const n = out.length;
          const next = [out[0]];
          for (let i = 0; i < n - 1; i++) {
            const a = out[i], b = out[i + 1];
            next.push(
              { x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 },
              { x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
          }
          next.push(out[n - 1]);
          out = next;
        }
        return out;
      };
      const trace = (s, smooth) => {
        const pts = smooth ? chaikin(s.pts) : s.pts;
        pts.forEach((p, i) => {
          // canvas y is down; shape space y is up
          const px = (p.x - mnx + pad) * PX_PER_MM;
          const py = (mxy - p.y + pad) * PX_PER_MM;
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        });
      };
      // some records store closed contours without a Z flag — detect by gap
      const isClosed = (s) => s.closed ||
        Math.hypot(s.pts[0].x - s.pts[s.pts.length - 1].x,
                   s.pts[0].y - s.pts[s.pts.length - 1].y) < 0.01;
      const closedSubs = r.subs.filter(isClosed);
      const openSubs = r.subs.filter(s => !isClosed(s));
      if (openSubs.length) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = Math.max(1, r.penW * PX_PER_MM);
        ctx.lineCap = 'butt';
        ctx.lineJoin = 'miter';
        ctx.miterLimit = 3;
        for (const s of openSubs) {
          ctx.beginPath();
          trace(s, true);
          ctx.stroke();
        }
      }
      if (closedSubs.length) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        for (const s of closedSubs) { trace(s, false); ctx.closePath(); }
        ctx.fill('evenodd');
      }
      const tex = new THREE.CanvasTexture(cv);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      const mat = baseMat.clone();
      mat.map = tex;
      if (matList) matList.push(mat);
      else if (baseMat === matCopperText) copperTextMats.push(mat);
      else silkMats.push(mat);
      // PlaneGeometry already lies in the shape-space XY plane; the root
      // group's rotation maps it onto the board.
      const geo = new THREE.PlaneGeometry(w, h);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set((mnx + mxx) / 2, (mny + mxy) / 2, z);
      mesh.name = groupName + ':text';
      mesh.renderOrder = 2;
      layers[groupName].add(mesh);
    }
  };

  {
    const a = meshFrom(strokesGeo(silkTopStrokes, 0.022), matSilk, 'silkTopStrokes');
    if (a) gSilkTop.add(a);
    const b = meshFrom(ringsGeo(silkTopFills, 0.022), matSilk, 'silkTopFills');
    if (b) gSilkTop.add(b);
    textDecals(silkTextTop, 0.024, 'silkTop');
    const c = meshFrom(strokesGeo(silkBottomStrokes, -T - 0.022), matSilk, 'silkBottomStrokes');
    if (c) gSilkBottom.add(c);
    const d = meshFrom(ringsGeo(silkBottomFills, -T - 0.022), matSilk, 'silkBottomFills');
    if (d) gSilkBottom.add(d);
    textDecals(silkTextBottom, -T - 0.024, 'silkBottom');
    // component labels only: separate toggle, slightly above the silk graphics
    textDecals(labelTextTop, 0.026, 'labels');
    textDecals(labelTextBottom, -T - 0.026, 'labels');
    // exposed-copper artwork (layers 7/8) is part of the copper/mask stack
    textDecals(data.maskTextTop || [], 0.016, 'copperTop', matCopperText);
    textDecals(data.maskTextBottom || [], -T - 0.016, 'copperBottom', matCopperTextBottom, copperTextBottomMats);
  }

  /* ---- X-ray / transparent PCB --------------------------------------
   * The X-ray slider (0 = Solid … 1 = full X-ray) fades the substrate and
   * renders both copper stacks translucent without depth writes, so top and
   * bottom traces, pours and pads are all visible at once from either face.
   * Bottom-side metal is tinted cool cyan in this mode to keep the two sides
   * distinguishable. Baseline material properties are recorded here so
   * returning the slider to 0 restores the normal layered look exactly. */
  const XRAY_TINT = { copper: 0x69d8ff, pad: 0x8ee8ff, pour: 0x2a86a6 };
  let curTheme = BOARD_THEMES[opts.theme] ? opts.theme : 'green';
  let curFinish = COPPER_FINISHES[opts.finish] ? opts.finish : 'gold';
  let xrayT = 0; // 0 = Solid, 1 = full X-ray
  const xrayPlan = [];
  const xrayMat = (m, opacity) => {
    if (!m || xrayPlan.some(e => e.m === m)) return;
    xrayPlan.push({
      m, opacity,
      base: { transparent: m.transparent, opacity: m.opacity, depthWrite: m.depthWrite, alphaTest: m.alphaTest },
    });
  };
  // X-ray intent: look through the board to the far-side traces.  The
  // substrate and the big copper pours (GND/power planes) fade almost away,
  // while traces, pads and vias stay solid so both copper layers read
  // clearly at once (bottom copper shifts to cyan below).
  xrayMat(matBoardTop, 0.04);
  xrayMat(matBoardEdge, 0.10);
  xrayMat(matCopper, 1.0);
  xrayMat(matCopperBottom, 1.0);
  xrayMat(matCopperPour, 0.03);
  xrayMat(matCopperPourBottom, 0.05);
  xrayMat(matCopperFill, 0.04);
  xrayMat(matCopperFillBottom, 0.06);
  xrayMat(matCopperPourOther, 1.0);
  xrayMat(matCopperPourBottomOther, 1.0);
  xrayMat(matPad, 1.0);
  xrayMat(matPadBottom, 1.0);
  xrayMat(matResist, 0.06);
  xrayMat(matHole, 0.14);
  xrayMat(matSilk, 0.16);
  for (const m of silkMats) xrayMat(m, 0.20);
  xrayMat(matCopperText, 1.0);
  xrayMat(matCopperTextBottom, 1.0);
  for (const m of copperTextMats) xrayMat(m, 1.0);
  for (const m of copperTextBottomMats) xrayMat(m, 1.0);

  // colour blend from a solid-look colour to its X-ray tint by xrayT
  const _mixA = new THREE.Color(), _mixB = new THREE.Color();
  const mixHex = (target, solidHex, xrayHex, t) =>
    target.copy(_mixA.setHex(solidHex)).lerp(_mixB.setHex(xrayHex), t);

  function applyBoardPalette() {
    const th = BOARD_THEMES[curTheme], fi = COPPER_FINISHES[curFinish];
    const t = xrayT;
    const roughPad = Math.max(0.18, fi.rough - 0.08);
    matBoardTop.color.setHex(th.top).multiplyScalar(SUBSTRATE_SHADE);
    matBoardEdge.color.setHex(th.edge);
    matCopperPour.color.setHex(th.top);
    mixHex(matCopperPourBottom.color, th.top, XRAY_TINT.pour, t);
    // non-GND pours are normal conductors: blend from their Solid masked
    // look to the trace colours in X-ray (top finish, bottom cyan)
    matCopperPourOther.color.setHex(th.top);
    mixHex(matCopperPourOther.color, th.top, fi.color, t);
    matCopperPourOther.roughness = 0.46 + (fi.rough - 0.46) * t;
    matCopperPourOther.metalness = 0.95 * t;
    matCopperPourBottomOther.color.setHex(th.top);
    mixHex(matCopperPourBottomOther.color, th.top, XRAY_TINT.copper, t);
    matCopperPourBottomOther.roughness = 0.46 + (0.34 - 0.46) * t;
    matCopperPourBottomOther.metalness = 0.55 * t;
    matResist.color.setHex(th.top);
    for (const m of silkMats) m.color.setHex(th.silk);

    matCopper.color.setHex(fi.color); matCopper.roughness = fi.rough;
    matCopperFill.color.setHex(fi.color); matCopperFill.roughness = fi.rough;
    matPad.color.setHex(fi.color); matPad.roughness = roughPad;
    for (const m of copperTextMats) { m.color.setHex(fi.color); m.roughness = roughPad; }

    mixHex(matCopperBottom.color, fi.color, XRAY_TINT.copper, t);
    matCopperBottom.roughness = fi.rough + (0.34 - fi.rough) * t;
    matCopperBottom.metalness = 0.95 + (0.55 - 0.95) * t;
    mixHex(matCopperFillBottom.color, fi.color, XRAY_TINT.copper, t);
    matCopperFillBottom.roughness = matCopperBottom.roughness;
    matCopperFillBottom.metalness = matCopperBottom.metalness;
    mixHex(matPadBottom.color, fi.color, XRAY_TINT.pad, t);
    matPadBottom.roughness = roughPad + (0.30 - roughPad) * t;
    matPadBottom.metalness = 0.95 + (0.60 - 0.95) * t;
    for (const m of copperTextBottomMats) {
      mixHex(m.color, fi.color, XRAY_TINT.copper, t);
      m.roughness = roughPad + (0.34 - roughPad) * t;
      m.metalness = 0.95 + (0.55 - 0.95) * t;
    }
  }
  applyBoardPalette();

  // ---- back-to-front order for the transparent (X-ray) pass ----------------
  // Every board mesh sits at the same origin, so three's transparent sort
  // cannot separate the layers and falls back to creation order — the far
  // face (created later) would paint over the near face as soon as opacity
  // drops.  Each face is therefore ordered by distance from the board
  // surface (pours, copper, resist, holes, pads, vias, silk, labels) and the
  // whole stack is drawn far face → inner layers → substrate → near face.
  // The order flips when the camera crosses to the other side of the board.
  let xraySideTop = true;
  const _camLocal = new THREE.Vector3();
  let xrayOrdered = false;
  const setRO = (o, v) => {
    if (o.userData._ro === undefined) o.userData._ro = o.renderOrder;
    o.renderOrder = v;
  };
  // 'mid' = inside the board stack, drawn just before the substrate: the
  // hole barrels run from face to face, and drawing them on the near face
  // (as at first) made every hole stick out of the board in 3D.  The board's
  // drill cut-outs still reveal them inside the holes.
  const XRAY_TIER = {
    poursTop: ['top', 0], copperFillTop: ['top', 0.5], poursTopOther: ['top', 0.8], copperTop: ['top', 1], 'copperTop:text': ['top', 1.5],
    resistTopFill: ['top', 2], resistTop: ['top', 2.1],
    voidsTop: ['top', 2.5], maskOpenTop: ['top', 3], padsTop: ['top', 4], viaRingsTop: ['top', 5],
    viaResistTop: ['top', 6], silkTopStrokes: ['top', 7], silkTopFills: ['top', 7.2], 'silkTop:text': ['top', 9],
    poursBottom: ['bottom', 0], copperFillBottom: ['bottom', 0.5], poursBottomOther: ['bottom', 0.8], copperBottom: ['bottom', 1],
    'copperBottom:text': ['bottom', 1.5], resistBottomFill: ['bottom', 2], resistBottom: ['bottom', 2.1],
    voidsBottom: ['bottom', 2.5], maskOpenBottom: ['bottom', 3],
    padsBottom: ['bottom', 4], viaRingsBottom: ['bottom', 5], viaResistBottom: ['bottom', 6],
    silkBottomStrokes: ['bottom', 7], silkBottomFills: ['bottom', 7.2], 'silkBottom:text': ['bottom', 9],
    barrels: ['mid', 0],
  };
  const xrayOrderGroups = [layers.board, layers.copperTop, layers.copperBottom, layers.pads,
    layers.silkTop, layers.silkBottom, layers.labels];
  function applyXrayOrder() {
    const top = xraySideTop;
    // far face first (deepest feature at its far end), then the substrate,
    // then the near face from the substrate outwards
    for (const g of xrayOrderGroups) g.traverse(o => {
      if (!o.isMesh) return;
      if (g === layers.board) return; // substrate parts ordered below
      let e = XRAY_TIER[o.name];
      if (!e && o.name === 'labels:text') e = [o.position.z > -T / 2 ? 'top' : 'bottom', 10];
      if (!e) return;
      let side = e[0];
      if (side === 'mid') { setRO(o, 28.5); return; } // inside the stack, just under the top face
      if (side === 'near') side = top ? 'top' : 'bottom';
      const near = side === (top ? 'top' : 'bottom');
      setRO(o, near ? 40 + e[1] : 10 - e[1]);
    });
    if (boardParts) {
      // substrate: far face, hole/rim walls, near face — the near face drawn
      // after the walls hides them except through the drill cut-outs
      setRO(boardParts.bottom, top ? 27 : 31);
      setRO(boardParts.top, top ? 31 : 27);
      setRO(boardParts.edge, 28);
    }
    // A selected net's far-side highlight sits inside the stack, before the
    // substrate, so it is attenuated by the board/pours exactly like the far
    // traces it outlines; the near-side highlight stays on top.
    for (const h of netHiMeshes) {
      const near = (h.name === 'netHighlightTop') === top;
      setRO(h, near ? 60 : 11);
    }
    const maxK = (data.innerCopper || []).reduce((m, r) => Math.max(m, r.layer - 20), 1);
    const span = Math.max(1, maxK - 1);
    for (const grp of layers.copperInner.children) {
      const k = parseInt(grp.name.replace('copperInner', ''), 10) - 20;
      // deepest inner layer first when looking from the top, topmost first from below
      const idx = top ? (maxK - k) : (k - 1);
      grp.traverse(o => { if (o.isMesh) setRO(o, 15 + (idx / span) * 11); });
    }
    xrayOrdered = true;
  }
  function restoreXrayOrder() {
    if (!xrayOrdered) return;
    for (const g of xrayOrderGroups) g.traverse(o => { if (o.isMesh && o.userData._ro !== undefined) o.renderOrder = o.userData._ro; });
    layers.copperInner.traverse(o => { if (o.isMesh && o.userData._ro !== undefined) o.renderOrder = o.userData._ro; });
    for (const h of netHiMeshes) if (h.userData._ro !== undefined) h.renderOrder = h.userData._ro;
    xrayOrdered = false;
  }
  /** Called from the render loop: re-sorts the transparent pass when the
   *  camera moves from one side of the board to the other. */
  function syncXraySide(cam) {
    if (!cam) return;
    _camLocal.copy(cam.position);
    center.worldToLocal(_camLocal);
    const top = _camLocal.z > -T / 2;
    if (top === xraySideTop) return;
    xraySideTop = top;
    if (xrayT > 0) applyXrayOrder();
  }

  function applyXrayLevel() {
    const t = xrayT;
    for (const e of xrayPlan) {
      const op = t <= 0 ? e.base.opacity : e.base.opacity + (e.opacity - e.base.opacity) * t;
      // any level of transparency must go through the transparent pass, or
      // the opacity is ignored and the material is drawn opaque underneath it
      const tr = t > 0 || e.base.transparent;
      if (e.m.transparent !== tr) { e.m.transparent = tr; e.m.needsUpdate = true; }
      e.m.opacity = op;
      // alphaTest compares against opacity * texture alpha; scale it with the
      // opacity so fading a text decal doesn't discard the whole glyph once
      // opacity drops below the fixed threshold (silk text vanished at ~80%)
      if (e.base.alphaTest) {
        const ratio = e.base.opacity > 0 ? op / e.base.opacity : 1;
        e.m.alphaTest = e.base.alphaTest * ratio;
      }
      e.m.depthWrite = t > 0 ? false : e.base.depthWrite;
    }
    for (const it of innerMats) it.m.opacity = it.baseOpacity * t;
    if (t > 0) applyXrayOrder(); else restoreXrayOrder();
    applyBoardPalette();
    gCopperInner.visible = copperRevealed && t > 0;
  }

  /** v: 0 = Solid … 1 = full X-ray (booleans are accepted for convenience). */
  function setXray(v) {
    const t = v === true ? 1 : v === false ? 0 : Math.min(1, Math.max(0, Number(v) || 0));
    if (t === xrayT) return;
    xrayT = t;
    applyXrayLevel();
  }

  function footprintBBox(comp) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of (comp.bodyRings || [])) {
      for (const p of (r.pts || (r.outer && r.outer.pts) || [])) {
        x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
        y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      }
    }
    return x0 === Infinity ? null : { x0, y0, x1, y1 };
  }

  /* One group per component; no procedural stand-in bodies — a part without
   * a 3D model simply shows its pads and silkscreen. */
  const compGroups = [];
  for (const comp of data.components) {
    const cg = new THREE.Group();
    cg.name = 'comp:' + (comp.ref || comp.name);
    cg.userData.comp = comp;
    gBodies.add(cg);
    compGroups.push(cg);
    comp._group = cg;

    const mm = comp.modelMeta && comp.modelMeta.c_origin
      ? String(comp.modelMeta.c_origin).split(',').map(Number) : null;
    comp._focus = mm && !isNaN(mm[0])
      ? { x: mm[0] * U - bb.cx, z: mm[1] * U + bb.cy }
      : { x: comp.x - bb.cx, z: -comp.y + bb.cy };
  }

  /* ---- GLB 3D models ---- */
  const manifest = await loadManifest();
  modelRev = typeof manifest._rev === 'string' ? manifest._rev : '';
  const modelStatus = {};

  /* Models are keyed by the footprint's EasyEDA model UUID (the exact model
   * EasyEDA displays); an LCSC-keyed manifest entry is only a fallback for
   * footprints saved without a 3D model. */
  const modelEntry = (comp) => {
    const uuid = comp.modelMeta && comp.modelMeta.uuid;
    if (uuid && manifest[uuid] && typeof manifest[uuid] === 'object') return manifest[uuid];
    if (comp.lcsc) {
      if (manifest[comp.lcsc] && typeof manifest[comp.lcsc] === 'object') return manifest[comp.lcsc];
      // Footprints saved without a 3D model fall back to a model fetched for
      // their LCSC code. It may be keyed by the model's UUID and only carry
      // the LCSC code in its entry (e.g. C431541 for SW1).
      if (!uuid) {
        for (const [k, e] of Object.entries(manifest)) {
          if (k !== '_rev' && e && typeof e === 'object' && e.lcsc === comp.lcsc &&
              e.status === 'ok' && e.file) return e;
        }
      }
    }
    return null;
  };

  /* Start every model this board needs before the placement loop: the loop
   * still awaits them in component order (so the placement results are
   * identical), but the downloads overlap instead of running one at a time. */
  const wanted = [];
  const seenFiles = new Set();
  let toPlace = 0;
  for (const comp of data.components) {
    const entry = modelEntry(comp);
    if (!entry || !entry.file || entry.status !== 'ok') continue;
    toPlace++;
    if (!seenFiles.has(entry.file)) { seenFiles.add(entry.file); wanted.push(entry); }
  }
  const trackerFor = createModelProgress(wanted, onProgress);
  for (const entry of wanted) loadModel(entry.file, entry.rev || modelRev, trackerFor(entry));

  /* ---- automatic model registration data (per GLB file) ----
   * Build a rasterised XY silhouette of the model plus compact pin-1 marker
   * candidates (unusual small coloured features such as the laser dot/chamfer
   * on IC packages).  Nothing here is tied to a component reference or LCSC
   * code; it is derived purely from the model geometry/colours. */
  function collectModelReg(root, s = 1) {
    root.updateMatrixWorld(true);
    const invRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
    const tmpM = new THREE.Matrix4();
    const v = new THREE.Vector3();
    const tri = [];          // x1,y1,x2,y2,x3,y3 in scaled model mm
    const vx = [], vy = [], vk = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    root.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      const geo = o.geometry;
      const pos = geo.attributes.position;
      if (!pos) return;
      tmpM.multiplyMatrices(invRoot, o.matrixWorld);
      const n = pos.count;
      const tx = new Float32Array(n), ty = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(tmpM);
        const x = v.x * s, y = v.y * s;
        tx[i] = x; ty[i] = y;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        vx.push(x); vy.push(y);
      }
      const col = geo.attributes.color;
      if (col) {
        for (let i = 0; i < n; i++) {
          const rr = Math.round(col.getX(i) * 1000) + 1;
          const gg = Math.round(col.getY(i) * 1000) + 1;
          const bb = Math.round(col.getZ(i) * 1000) + 1;
          vk.push(((rr * 1001 + gg) * 1001 + bb));
        }
      } else {
        for (let i = 0; i < n; i++) vk.push(-1);
      }
      const idx = geo.index;
      const count = idx ? idx.count : n;
      for (let t = 0; t + 2 < count; t += 3) {
        const i0 = idx ? idx.getX(t) : t;
        const i1 = idx ? idx.getX(t + 1) : t + 1;
        const i2 = idx ? idx.getX(t + 2) : t + 2;
        tri.push(tx[i0], ty[i0], tx[i1], ty[i1], tx[i2], ty[i2]);
      }
    });
    if (!isFinite(minX) || !tri.length) return null;
    const maxDim = Math.max(maxX - minX, maxY - minY, 0.5);
    const mScale = Math.max(12, Math.min(64, 256 / maxDim));
    const padPx = 2;
    const x0 = minX - padPx / mScale;
    const y1 = maxY + padPx / mScale;
    const W = Math.max(1, Math.ceil((maxX - minX) * mScale) + padPx * 2);
    const H = Math.max(1, Math.ceil((maxY - minY) * mScale) + padPx * 2);
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    const pPos = new Path2D(), pNeg = new Path2D();
    for (let t = 0; t < tri.length; t += 6) {
      const ax = (tri[t] - x0) * mScale, ay = (y1 - tri[t + 1]) * mScale;
      const bx = (tri[t + 2] - x0) * mScale, by = (y1 - tri[t + 3]) * mScale;
      const cx = (tri[t + 4] - x0) * mScale, cy = (y1 - tri[t + 5]) * mScale;
      const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (Math.abs(cross) < 1e-7) continue;
      const path = cross > 0 ? pPos : pNeg;
      // No closePath() here: fill() closes every subpath anyway, and calling
      // closePath() on a Path2D that keeps growing is quadratic in Chromium
      // (4.7 s for one 55k-triangle model, identical pixels without it).
      path.moveTo(ax, ay); path.lineTo(bx, by); path.lineTo(cx, cy);
    }
    // filled in two passes by winding sign; source-over keeps the union even
    // where front- and back-facing triangles overlap
    if (tri.length) { ctx.fill(pPos, 'nonzero'); ctx.fill(pNeg, 'nonzero'); }
    const img = ctx.getImageData(0, 0, W, H).data;
    const mask = new Uint8Array(W * H);
    let area = 0;
    for (let i = 0; i < mask.length; i++) {
      if (img[i * 4] > 127) { mask[i] = 1; area++; }
    }
    const reg = {
      scale: mScale, x0, y1, W, H, data: mask, area, maxDim,
      // EasyEDA's stored 3D outline (and its own viewer placement) is
      // anchored on the model's XY bounding-box centre rather than an
      // arbitrary OBJ origin; keep that centre for placement.
      cx: (minX + maxX) / 2, cy: (minY + maxY) / 2,
      markers: [],
    };
    if (!area) return reg;

    // compact pin-1 marker candidates from small colour clusters
    if (vk.length) {
      const groups = new Map();
      for (let i = 0; i < vk.length; i++) {
        const k = vk[i];
        let a = groups.get(k);
        if (!a) { a = []; groups.set(k, a); }
        a.push(i);
      }
      const cell = 0.25;
      const cX = (minX + maxX) / 2, cY = (minY + maxY) / 2;
      for (const idxs of groups.values()) {
        if (idxs.length > vk.length * 0.55) continue;
        const cells = new Map();
        for (const id of idxs) {
          const x = vx[id], y = vy[id];
          const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
          const key = cx + ',' + cy;
          let c = cells.get(key);
          if (!c) { c = { minX: x, maxX: x, minY: y, maxY: y, n: 0 }; cells.set(key, c); }
          if (x < c.minX) c.minX = x; if (x > c.maxX) c.maxX = x;
          if (y < c.minY) c.minY = y; if (y > c.maxY) c.maxY = y;
          c.n++;
        }
        const seen = new Set();
        const cands = [];
        for (const startKey of cells.keys()) {
          if (seen.has(startKey)) continue;
          const stack = [startKey]; seen.add(startKey);
          let mnX = Infinity, mxX = -Infinity, mnY = Infinity, mxY = -Infinity, cnt = 0;
          while (stack.length) {
            const key = stack.pop();
            const c = cells.get(key);
            if (c.minX < mnX) mnX = c.minX; if (c.maxX > mxX) mxX = c.maxX;
            if (c.minY < mnY) mnY = c.minY; if (c.maxY > mxY) mxY = c.maxY;
            cnt += c.n;
            const [ccx, ccy] = key.split(',').map(Number);
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
              const nk = (ccx + dx) + ',' + (ccy + dy);
              if (cells.has(nk) && !seen.has(nk)) { seen.add(nk); stack.push(nk); }
            }
          }
          const w = mxX - mnX, h = mxY - mnY;
          if (cnt < 50 || cnt > 450) continue;
          if (Math.max(w, h) > 1.5 || Math.min(w, h) < 0.03) continue;
          if (Math.max(w, h) / Math.max(Math.min(w, h), 1e-3) > 2.5) continue;
          cands.push({ x: (mnX + mxX) / 2, y: (mnY + mxY) / 2, w, h, n: cnt });
        }
        // drop mirrored/rotated duplicate clusters (pins, pad rows, ...)
        for (let i = 0; i < cands.length; i++) {
          const a = cands[i];
          let repeated = false;
          for (let j = 0; j < cands.length && !repeated; j++) {
            if (i === j) continue;
            const b = cands[j];
            if (Math.max(a.n, b.n) / Math.min(a.n, b.n) > 1.6) continue;
            if (Math.max(a.w, b.w) / Math.min(a.w, b.w) > 1.25) continue;
            if (Math.max(a.h, b.h) / Math.min(a.h, b.h) > 1.25) continue;
            const ax = a.x - cX, ay = a.y - cY, bx = b.x - cX, by = b.y - cY;
            const tol = 0.25;
            if (Math.hypot(ax + bx, ay + by) < tol ||
                Math.hypot(ax + bx, ay - by) < tol ||
                Math.hypot(ax - bx, ay + by) < tol ||
                Math.hypot(-ay - bx, ax - by) < tol ||
                Math.hypot(ay - bx, -ax - by) < tol) {
              repeated = true;
            }
          }
          if (!repeated) reg.markers.push({ x: a.x, y: a.y });
        }
      }
    }
    return reg;
  }

  function buildOutlineMask(comp, O, scale) {
    const outlines = comp.modelOutlines;
    if (!outlines || !outlines.length) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const arr of outlines) for (let i = 0; i + 1 < arr.length; i += 2) {
      const x = arr[i] - O.x, y = arr[i + 1] - O.y;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    if (!isFinite(minX)) return null;
    const margin = Math.max(0.25, 2 / scale);
    const xmin = minX - margin, ymax = maxY + margin;
    const W = Math.max(1, Math.ceil((maxX - minX + 2 * margin) * scale));
    const H = Math.max(1, Math.ceil((maxY - minY + 2 * margin) * scale));
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    for (const arr of outlines) {
      if (arr.length < 6) continue;
      ctx.beginPath();
      for (let i = 0; i + 1 < arr.length; i += 2) {
        const px = (arr[i] - O.x - xmin) * scale;
        const py = (ymax - (arr[i + 1] - O.y)) * scale;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath(); ctx.fill();
    }
    const img = ctx.getImageData(0, 0, W, H).data;
    const vals = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (img[(y * W + x) * 4] > 127) {
        vals.push(xmin + (x + 0.5) / scale, ymax - (y + 0.5) / scale);
      }
    }
    if (vals.length < 20) return null;
    return { pixels: new Float32Array(vals), area: vals.length / 2 };
  }

  function buildPadMask(comp, O, scale) {
    const layer = comp.side === 'bottom' ? 2 : 1;
    const pads = (comp.pads || []).filter(p => p.layer === layer || p.layer === 11);
    if (!pads.length) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pads) for (const ring of (p.poly || [])) for (const pt of ring) {
      const x = pt.x - O.x, y = pt.y - O.y;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    if (!isFinite(minX)) return null;
    const margin = Math.max(0.25, 2 / scale);
    const xmin = minX - margin, ymax = maxY + margin;
    const W = Math.max(1, Math.ceil((maxX - minX + 2 * margin) * scale));
    const H = Math.max(1, Math.ceil((maxY - minY + 2 * margin) * scale));
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    for (const p of pads) for (const ring of (p.poly || [])) {
      if (ring.length < 3) continue;
      ctx.beginPath();
      for (let i = 0; i < ring.length; i++) {
        const px = (ring[i].x - O.x - xmin) * scale;
        const py = (ymax - (ring[i].y - O.y)) * scale;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath(); ctx.fill();
    }
    const img = ctx.getImageData(0, 0, W, H).data;
    const vals = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (img[(y * W + x) * 4] > 127) {
        vals.push(xmin + (x + 0.5) / scale, ymax - (y + 0.5) / scale);
      }
    }
    if (vals.length < 20) return null;
    return { pixels: new Float32Array(vals), area: vals.length / 2 };
  }

  function coverageAgainstMask(pix, reg, yawDeg, mirror) {
    const rad = yawDeg * Math.PI / 180;
    const c = Math.cos(rad), sn = Math.sin(rad);
    const pts = pix.pixels;
    const m = reg, data = m.data, W = m.W, H = m.H, ms = m.scale;
    const mx0 = m.x0, my1 = m.y1, mcx = m.cx, mcy = m.cy;
    let inter = 0;
    for (let k = 0; k < pts.length; k += 2) {
      const bx = pts[k], by = pts[k + 1];
      const lx = mcx + mirror * (c * bx + sn * by);
      const ly = mcy - sn * bx + c * by;
      const ix = Math.floor((lx - mx0) * ms);
      const iy = Math.floor((my1 - ly) * ms);
      if (ix >= 0 && ix < W && iy >= 0 && iy < H && data[iy * W + ix]) inter++;
    }
    return inter;
  }

  function searchOrientations(scoreFn, tieTol) {
    const STEP = 5, N = 360 / STEP;
    const coarse = new Float64Array(N);
    let bestC = -Infinity;
    for (let i = 0; i < N; i++) {
      coarse[i] = scoreFn(i * STEP);
      if (coarse[i] > bestC) bestC = coarse[i];
    }
    const peaks = [];
    for (let i = 0; i < N; i++) {
      const prev = coarse[(i + N - 1) % N], next = coarse[(i + 1) % N];
      if (coarse[i] >= bestC - tieTol && coarse[i] >= prev - 1e-9 && coarse[i] >= next - 1e-9) {
        peaks.push(i * STEP);
      }
    }
    if (!peaks.length) {
      for (let i = 0; i < N; i++) if (coarse[i] >= bestC - tieTol) peaks.push(i * STEP);
    }
    const refined = [];
    for (const p of peaks) {
      let bestA = p, bestS = scoreFn(p);
      for (let d = -4; d <= 4; d++) {
        if (!d) continue;
        const v = scoreFn(p + d);
        if (v > bestS) { bestS = v; bestA = p + d; }
      }
      const center = bestA;
      for (let d = -0.75; d <= 0.7501; d += 0.25) {
        const v = scoreFn(center + d);
        if (v > bestS) { bestS = v; bestA = center + d; }
      }
      bestA = ((bestA % 360) + 360) % 360;
      refined.push({ yaw: bestA, score: bestS });
    }
    refined.sort((a, b) => b.score - a.score);
    const merged = [];
    for (const r of refined) {
      let near = false;
      for (const m of merged) {
        let d = Math.abs(m.yaw - r.yaw);
        if (d > 180) d = 360 - d;
        if (d < 10) { near = true; break; }
      }
      if (!near) merged.push(r);
    }
    const top = merged[0] ? merged[0].score : 0;
    const candidates = merged.filter(r => r.score >= top - tieTol);
    return { best: top, candidates };
  }

  function pickByCrot(cands, crotDeg) {
    const c = ((crotDeg % 360) + 360) % 360;
    let best = Infinity, pick = cands[0];
    for (const cand of cands) {
      let d = Math.abs(cand.yaw - c);
      if (d > 180) d = 360 - d;
      if (d < best - 1e-6) { best = d; pick = cand; }
    }
    return pick;
  }

  function chooseOrientation(searchResult, comp, O, reg, crotDeg) {
    const cands = searchResult.candidates;
    if (!cands || !cands.length) return { yaw: crotDeg, method: 'fallback' };
    if (cands.length === 1) return { yaw: cands[0].yaw, method: 'geometry' };
    let anchor = null;
    const pad1 = (comp.pads || []).find(p => String(p.pin ?? '').trim() === '1');
    if (pad1 && pad1.center) anchor = { x: pad1.center.x - O.x, y: pad1.center.y - O.y };
    else if (comp.pin1Marker) anchor = { x: comp.pin1Marker.x - O.x, y: comp.pin1Marker.y - O.y };
    const mirror = comp.side === 'bottom' ? -1 : 1;
    if (anchor && reg.markers && reg.markers.length) {
      const scored = cands.map(cand => {
        const rad = cand.yaw * Math.PI / 180;
        const co = Math.cos(rad), si = Math.sin(rad);
        let minD = Infinity;
        for (const m of reg.markers) {
          const x = mirror * (m.x - reg.cx);
          const y = m.y - reg.cy;
          const rx = co * x - si * y;
          const ry = si * x + co * y;
          const d = Math.hypot(rx - anchor.x, ry - anchor.y);
          if (d < minD) minD = d;
        }
        return { yaw: cand.yaw, score: cand.score, markerD: minD };
      });
      scored.sort((a, b) => a.markerD - b.markerD);
      const bestD = scored[0].markerD;
      const near = scored.filter(s => s.markerD <= bestD + 0.25);
      if (near.length === 1) return { yaw: scored[0].yaw, method: 'markers' };
      return { yaw: pickByCrot(near, crotDeg).yaw, method: 'markers+crot' };
    }
    return { yaw: pickByCrot(cands, crotDeg).yaw, method: 'crot' };
  }

  /* Seating plane detection. Component models are CAD exports whose local +Z
   * points up, with the seating (board-contact) plane at some z0; pins, pegs
   * and alignment posts often poke out *below* that plane so they can pass
   * through the PCB. Using the bounding-box extreme as the contact plane
   * would stop those protrusions at the board surface and leave the body
   * hovering. Instead find the lowest substantial downward-facing horizontal
   * face (>= 4 % of the model's largest such face): that is the main body's
   * seating surface, while narrow pins/pegs fall below the threshold. */
  function detectSeatZ(model) {
    model.updateMatrixWorld(true);
    const bins = new Map(); // rounded z → down-facing area
    let zMin = Infinity, zMax = -Infinity;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    const ab = new THREE.Vector3(), ac = new THREE.Vector3(), n = new THREE.Vector3();
    model.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      const pos = o.geometry.attributes.position;
      if (!pos) return;
      const idx = o.geometry.index;
      const count = idx ? idx.count : pos.count;
      const m = o.matrixWorld;
      const v = new THREE.Vector3();
      for (let t = 0; t + 2 < count; t += 3) {
        const i0 = idx ? idx.getX(t) : t, i1 = idx ? idx.getX(t + 1) : t + 1, i2 = idx ? idx.getX(t + 2) : t + 2;
        a.fromBufferAttribute(pos, i0).applyMatrix4(m);
        b.fromBufferAttribute(pos, i1).applyMatrix4(m);
        c.fromBufferAttribute(pos, i2).applyMatrix4(m);
        if (a.z < zMin) zMin = a.z; if (a.z > zMax) zMax = a.z;
        if (b.z < zMin) zMin = b.z; if (b.z > zMax) zMax = b.z;
        if (c.z < zMin) zMin = c.z; if (c.z > zMax) zMax = c.z;
        ab.subVectors(b, a); ac.subVectors(c, a); n.crossVectors(ab, ac);
        const len = n.length();
        if (len < 1e-9) continue;
        const area = 0.5 * len;
        const nz = n.z / len;
        if (nz < -0.85) { // horizontal face pointing toward the board
          const z = (a.z + b.z + c.z) / 3;
          const k = Math.round(z * 50) / 50;
          bins.set(k, (bins.get(k) || 0) + area);
        }
      }
    });
    if (!bins.size || zMin === Infinity) return null;
    // merge neighbouring buckets (within 0.07 mm), keep ascending z
    const levels = [];
    for (const z of [...bins.keys()].sort((p, q) => p - q)) {
      const area = bins.get(z);
      if (levels.length && z - levels[levels.length - 1].z <= 0.07) {
        const L = levels[levels.length - 1];
        L.z = (L.z * L.area + z * area) / (L.area + area);
        L.area += area;
      } else levels.push({ z, area });
    }
    const maxArea = Math.max(...levels.map(l => l.area));
    const threshold = Math.max(0.02, maxArea * 0.04);
    const pick = levels.find(l => l.area >= threshold);
    const z0 = pick ? pick.z : zMin;
    return { z0, zMin, zMax, protrusion: z0 - zMin };
  }

  let placed = 0;
  for (const comp of data.components) {
    const entry = modelEntry(comp);
    if (!entry || !entry.file || entry.status !== 'ok') {
      modelStatus[comp.ref || comp.name] = 'none'; continue;
    }
    try {
      onProgress?.({ label: 'Placing 3D models…', unit: 'count', loaded: placed, total: toPlace });
      const gltf = await loadModel(entry.file, entry.rev || modelRev);
      if (!seatCache.has(entry.file)) seatCache.set(entry.file, detectSeatZ(gltf.scene));
      const model = gltf.scene.clone(true);
      const meta = comp.modelMeta || {};
      let ox = comp.x, oy = comp.y;
      if (meta.c_origin) {
        const [mx, my] = String(meta.c_origin).split(',').map(Number);
        if (!isNaN(mx)) { ox = mx * U; oy = -my * U; }
      }
      let crotDeg = comp.rot || 0;
      if (meta.c_rotation) {
        const rr = String(meta.c_rotation).split(',').map(Number);
        crotDeg = rr[2] || 0;
      }
      // Seat the model on its mounting plane: manifest seat_z is an explicit
      // override, otherwise use the detected seating plane (pins/pegs that
      // extend past it are allowed to pass through the board). Bottom side
      // mirrors through the board plane, so the mounting face is the bottom
      // face and the body hangs below it.
      const det = seatCache.get(entry.file);
      const seat = entry.seat_z != null ? entry.seat_z : (det ? -det.z0 : null);
      const bottom = comp.side === 'bottom';
      const s = entry.scale ?? 1;

      // Solve in-plane placement from the model's own geometry against the
      // projected model outline EasyEDA stores in the footprint JSON; fall
      // back to pad-polygon overlap where the stored outline is missing or
      // stale.  No component/LCSC-specific rules are involved.
      const regKey = entry.file + ':' + s;
      if (!regCache.has(regKey)) regCache.set(regKey, collectModelReg(gltf.scene, s));
      const reg = regCache.get(regKey);
      const O = { x: ox, y: oy };
      const mirror = bottom ? -1 : 1;
      let yawDegFinal = 0, regMethod = 'fallback', regScore = 0, tied = 0, holeAligned = false;
      if (reg) {
        let outlineRes = null;
        const outlineMask = buildOutlineMask(comp, O, reg.scale);
        if (outlineMask) {
          outlineRes = searchOrientations((deg) => {
            const inter = coverageAgainstMask(outlineMask, reg, deg, mirror);
            const union = outlineMask.area + reg.area - inter;
            return union > 0 ? inter / union : 0;
          }, 0.015);
        }
        if (outlineRes && outlineRes.best >= 0.82) {
          const pick = chooseOrientation(outlineRes, comp, O, reg, crotDeg);
          yawDegFinal = pick.yaw;
          regMethod = 'outline+' + pick.method;
          regScore = outlineRes.best;
          tied = outlineRes.candidates.length;
        } else {
          let padRes = null;
          const padMask = buildPadMask(comp, O, reg.scale);
          if (padMask) {
            padRes = searchOrientations((deg) => {
              const inter = coverageAgainstMask(padMask, reg, deg, mirror);
              return inter / padMask.area;
            }, 0.02);
          }
          if (padRes && padRes.best >= 0.6) {
            const pick = chooseOrientation(padRes, comp, O, reg, crotDeg);
            yawDegFinal = pick.yaw;
            regMethod = 'pads+' + pick.method;
            regScore = padRes.best;
            tied = padRes.candidates.length;
          } else if (outlineRes) {
            const pick = chooseOrientation(outlineRes, comp, O, reg, crotDeg);
            yawDegFinal = pick.yaw;
            regMethod = 'outline+' + pick.method;
            regScore = outlineRes.best;
            tied = outlineRes.candidates.length;
          } else {
            // No stored 3D outline to register against (footprint without a
            // 3D model) and the silhouette/pad fit is weak (connectors with
            // levers, switches...): keep the footprint's own rotation.
            yawDegFinal = crotDeg;
            regMethod = 'footprint-rot';
            regScore = 0;
            tied = padRes ? padRes.candidates.length : 0;
          }
        }
      } else {
        yawDegFinal = crotDeg;
      }
      comp._reg = {
        method: regMethod,
        score: +regScore.toFixed(3),
        yaw: +(((yawDegFinal % 360) + 360) % 360).toFixed(2),
        tied,
      };
      // EasyEDA mirrors bottom-side footprints across X; applying the same
      // reflection to X (with Z flipped through the board) keeps the model's
      // pin 1 on top of pad 1 instead of merely turning it over in place.
      model.scale.set(bottom ? -s : s, s, bottom ? -s : s);
      // place the model's XY bounding-box centre on the footprint origin
      // (the convention used by EasyEDA's projected model outline)
      const yawRad = THREE.MathUtils.degToRad(yawDegFinal);
      const cYaw = Math.cos(yawRad), sYaw = Math.sin(yawRad);
      const mcx = (bottom ? -1 : 1) * (reg ? reg.cx : 0);
      const mcy = reg ? reg.cy : 0;
      const offX = cYaw * mcx - sYaw * mcy;
      const offY = sYaw * mcx + cYaw * mcy;
      model.position.set(ox - offX, oy - offY, 0);
      model.rotation.set(0, 0, yawRad);
      // Footprints without a stored 3D outline fall back to the footprint's
      // rotation and bbox-centre anchoring, which can miss the footprint's
      // origin (e.g. SW1: footprint body/pegs are offset from its origin).
      // If the model has pegs/pins below its seating plane that match the
      // footprint's drill holes, shift it so those features line up.
      if (regMethod === 'footprint-rot' && det && !holeAligned) {
        const pegKey = entry.file + ':' + s + ':' + String(det.z0 ?? 0);
        if (!pegCache.has(pegKey)) pegCache.set(pegKey, collectModelPegs(gltf.scene, s, det.z0 ?? 0));
        const pegs = pegCache.get(pegKey);
        const fp = footprintBBox(comp);
        if (fp && pegs.length >= 2) {
          const holes = data.holes.filter(h =>
            h.cx > fp.x0 - 0.3 && h.cx < fp.x1 + 0.3 &&
            h.cy > fp.y0 - 0.3 && h.cy < fp.y1 + 0.3);
          if (holes.length === pegs.length) {
            const cosY = Math.cos(yawRad), sinY = Math.sin(yawRad);
            const mxScale = bottom ? -s : s;
            const cur = pegs.map(p => {
              const px = mxScale * p.x, py = s * p.y;
              return { x: cosY * px - sinY * py + model.position.x,
                       y: sinY * px + cosY * py + model.position.y };
            });
            const avg = (arr, get) => arr.reduce((sum, o) => sum + get(o), 0) / arr.length;
            const dx = avg(holes, h => h.cx) - avg(cur, p => p.x);
            const dy = avg(holes, h => h.cy) - avg(cur, p => p.y);
            const used = new Set();
            let fits = true;
            for (const p of cur) {
              let best = -1, bestD = 0.35;
              for (let j = 0; j < holes.length; j++) {
                if (used.has(j)) continue;
                const d = Math.hypot(p.x + dx - holes[j].cx, p.y + dy - holes[j].cy);
                if (d < bestD) { bestD = d; best = j; }
              }
              if (best < 0) { fits = false; break; }
              used.add(best);
            }
            if (fits) {
              model.position.x += dx;
              model.position.y += dy;
              holeAligned = true;
              comp._reg.holeAligned = true;
            }
          }
        }
      }
      // place the mounting plane on the board face; the rest of the model's
      // local z span is the body (away from the board) plus any pins/pegs
      // that are allowed to pass through the board
      if (seat != null) model.position.z = bottom ? (-T - seat) : seat;
      model.updateMatrixWorld(true);
      if (seat == null) {
        // no seating plane could be detected — fall back to bbox seating
        const wb0 = new THREE.Box3().setFromObject(model);
        if (bottom) {
          if (wb0.max.z > -T + 0.05) model.position.z += (-T - 0.02) - wb0.max.z;
        } else if (wb0.min.z > 0.15) {
          model.position.z += 0.02 - wb0.min.z;
        }
        model.updateMatrixWorld(true);
      }
      comp._seat = {
        seat,
        z0: det ? det.z0 : null,
        protrusion: det ? det.protrusion : 0,
        source: entry.seat_z != null ? 'manifest' : det ? 'auto' : 'bbox',
      };
      model.traverse(o => {
        if (!o.isMesh) return;
        o.castShadow = true;
        if (bottom) {
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          mats.forEach(m => { if (m) m.side = THREE.DoubleSide; });
        }
      });
      // shape-space bbox (model has no parent transform yet) for validation
      comp._shapeBB = new THREE.Box3().setFromObject(model);
      comp._group.add(model);
      modelStatus[comp.ref || comp.name] = 'model';
      placed++;
    } catch (e) {
      console.warn('model load failed for', comp.lcsc, e);
      modelStatus[comp.ref || comp.name] = 'none';
    }
  }

  /* ---- placement validation ------------------------------------------
   * Cross-check every placed model against the footprint geometry from the
   * same JSON (the body rings are the in-plane reference, and the board
   * planes are the seating reference). A gross misplacement on a new board
   * — wrong yaw, wrong origin, floating or sunk part — surfaces as a console
   * warning plus api.placementReport instead of passing silently. */
  const placementReport = [];
  for (const comp of data.components) {
    const ref = comp.ref || comp.name;
    const rec = { ref, lcsc: comp.lcsc || '', status: modelStatus[ref] || 'none' };
    if (comp._reg) {
      rec.orient = comp._reg;
      if (comp._reg.method === 'fallback') {
        rec.warn = 'model orientation could not be solved from footprint geometry';
      }
    }
    const fp = footprintBBox(comp);
    if (fp) {
      rec.footprint = {
        cx: +((fp.x0 + fp.x1) / 2).toFixed(2), cy: +((fp.y0 + fp.y1) / 2).toFixed(2),
        sx: +(fp.x1 - fp.x0).toFixed(2), sy: +(fp.y1 - fp.y0).toFixed(2),
      };
    }
    if (comp._shapeBB && fp) {
      const b = comp._shapeBB;
      rec.dCenter = +Math.hypot(
        (b.min.x + b.max.x) / 2 - (fp.x0 + fp.x1) / 2,
        (b.min.y + b.max.y) / 2 - (fp.y0 + fp.y1) / 2).toFixed(2);
      rec.dSize = +Math.max(
        Math.abs((b.max.x - b.min.x) - (fp.x1 - fp.x0)),
        Math.abs((b.max.y - b.min.y) - (fp.y1 - fp.y0))).toFixed(2);
      if (comp._seat) {
        rec.seat = +(comp._seat.seat ?? 0).toFixed(2);
        rec.seatSource = comp._seat.source;
        if (comp._seat.protrusion > 0.05) rec.protrusion = +comp._seat.protrusion.toFixed(2);
        if (comp._seat.source === 'bbox') rec.warn = 'no seating plane detected; used bbox fallback';
      }
      // leaded packages extend past the body ring, so allow a few mm of size
      // delta; don't flag an already-confidence-checked automatic placement
      // or a footprint-rotation placement (no outline to compare against)
      const confidentOrient = comp._reg && (
        comp._reg.method === 'footprint-rot' ||
        (comp._reg.score >= 0.85 && comp._reg.method !== 'fallback'));
      if (!confidentOrient && (rec.dCenter > 0.75 || rec.dSize > 3.0)) {
        rec.warn = (rec.warn ? rec.warn + '; ' : '') +
          `in-plane mismatch dCenter=${rec.dCenter}mm dSize=${rec.dSize}mm`;
      }
    }
    if (rec.warn) console.warn('[placement]', ref, rec.warn);
    placementReport.push(rec);
  }

  /* ---- net summary + highlight overlay ---- */
  const netSummary = {};
  const addNet = (name, field) => {
    if (!name) return;
    const s = netSummary[name] || (netSummary[name] = { pads: 0, tracks: 0, vias: 0, pours: 0 });
    s[field]++;
  };
  for (const p of allPads) addNet(p.net, 'pads');
  for (const s of copperTop) addNet(s.net, 'tracks');
  for (const s of copperBottom) addNet(s.net, 'tracks');
  for (const v of data.vias) addNet(v.net, 'vias');
  // ground pours are left out: they are not part of the highlight either
  for (const g of [...poursTop, ...poursBottom]) if (!isGroundNet(g.net)) addNet(g.net, 'pours');
  for (const rec of data.innerCopper || []) {
    for (const s of rec.tracks) addNet(s.net, 'tracks');
    for (const p of rec.pours) if (!isGroundNet(p.net)) for (const g of p.groups) addNet(p.net, 'pours');
  }

  function setNetHighlight(name) {
    for (const m of netHiMeshes) {
      gNetHi.remove(m);
      m.geometry.dispose();
    }
    netHiMeshes.length = 0;
    if (!name) return 0;
    const id = netIdMap.get(name);
    if (id === undefined) return 0;
    const topChunks = [], bottomChunks = [];
    let totalTop = 0, totalBottom = 0;
    for (const m of netTargets) {
      if (m.userData.netPickable === false) continue;   // ground pours would cover the whole board
      const tn = m.userData.triNet;
      const posAttr = m.geometry && m.geometry.attributes.position;
      if (!tn || !posAttr) continue;
      const pos = posAttr.array;
      let cT = 0, cB = 0;
      for (let t = 0; t < tn.length; t++) {
        if (tn[t] !== id) continue;
        const i = t * 9;
        const zc = (pos[i + 2] + pos[i + 5] + pos[i + 8]) / 3;
        if (zc < -T / 2) cB++; else cT++;
      }
      if (!cT && !cB) continue;
      const outT = cT ? new Float32Array(cT * 9) : null;
      const outB = cB ? new Float32Array(cB * 9) : null;
      let oT = 0, oB = 0;
      for (let t = 0; t < tn.length; t++) {
        if (tn[t] !== id) continue;
        const i = t * 9;
        const zc = (pos[i + 2] + pos[i + 5] + pos[i + 8]) / 3;
        const bottom = zc < -T / 2;
        // lift the overlay just clear of the copper on whichever side it sits
        const dz = bottom ? -0.02 : 0.02;
        const out = bottom ? outB : outT;
        let o = bottom ? oB : oT;
        for (let k = 0; k < 9; k += 3) {
          out[o++] = pos[i + k];
          out[o++] = pos[i + k + 1];
          out[o++] = pos[i + k + 2] + dz;
        }
        if (bottom) oB = o; else oT = o;
      }
      if (outT) { topChunks.push(outT); totalTop += cT; }
      if (outB) { bottomChunks.push(outB); totalBottom += cB; }
    }
    const makeHi = (chunks, total, nm, mat) => {
      if (!chunks.length) return;
      let arr = new Float32Array(total * 9);
      let o = 0;
      for (const c of chunks) { arr.set(c, o); o += c.length; }
      arr = cutHoles(arr, bores);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = nm;
      mesh.frustumCulled = false;
      mesh.renderOrder = 60;
      gNetHi.add(mesh);
      netHiMeshes.push(mesh);
    };
    makeHi(topChunks, totalTop, 'netHighlightTop', matNetHiTop);
    makeHi(bottomChunks, totalBottom, 'netHighlightBottom', matNetHiBottom);
    if (xrayT > 0) applyXrayOrder();
    return totalTop + totalBottom;
  }

  /** World-space box of the highlighted net and the faces it is on. */
  function netBounds() {
    if (!netHiMeshes.length) return null;
    root.updateMatrixWorld(true);
    const box = new THREE.Box3();
    for (const m of netHiMeshes) box.expandByObject(m);
    const on = (name) => netHiMeshes.some(m => m.name === name);
    return { box, top: on('netHighlightTop'), bottom: on('netHighlightBottom') };
  }

  /* ---- selected-part marker: a frame around the footprint and body ---- */
  const matMarker = new THREE.MeshBasicMaterial({
    color: 0x6ab3ea, side: THREE.DoubleSide, transparent: true, depthWrite: false, toneMapped: false,
  });
  let marker = null;
  function setPartMarker(comp) {
    if (marker) { gNetHi.remove(marker); marker.geometry.dispose(); marker = null; }
    if (!comp) return;
    const pts = comp.pads.flatMap(p => p.poly.flat());
    root.updateMatrixWorld(true);
    const body = new THREE.Box3().setFromObject(comp._group);
    if (!body.isEmpty()) for (const v of [body.min, body.max]) { const p = gNetHi.worldToLocal(v.clone()); pts.push({ x: p.x, y: p.y }); }
    if (!pts.length) return;
    const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
    const frame = (d) => {
      const x0 = Math.min(...xs) - d, x1 = Math.max(...xs) + d, y0 = Math.min(...ys) - d, y1 = Math.max(...ys) + d;
      return { pts: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }] };
    };
    const z = comp.side === 'bottom' ? -T - 0.04 : 0.04;
    marker = meshFrom(ringsGeo([{ outer: frame(0.55), holes: [frame(0.35)] }], z), matMarker, 'partMarker');
    marker.renderOrder = 70;
    gNetHi.add(marker);
  }

  /* ---- public API ---- */
  return {
    root, center, layers, compGroups, modelStatus, placementReport,
    netNames, netTargets, netSummary, setNetHighlight, netBounds, setPartMarker,
    /** inner copper layers with their X-ray tint, top to bottom (empty on a
     *  two-layer board) */
    innerLayers: innerLegend,
    bounds: { w: bb.w, h: bb.h, cx: bb.cx, cy: bb.cy, thickness: T },
    mats: {
      matBoardTop, matBoardEdge, matCopper, matCopperBottom, matCopperFill, matCopperFillBottom,
      matCopperPour, matCopperPourBottom, matResist, matPad, matPadBottom, matSilk, matHole,
    },
    setTheme(name) {
      if (!BOARD_THEMES[name]) return;
      curTheme = name;
      applyBoardPalette();
    },
    setFinish(name) {
      if (!COPPER_FINISHES[name]) return;
      curFinish = name;
      applyBoardPalette();
    },
    /** X-ray transparency: 0 = Solid … 1 = full X-ray (fades the substrate and
     *  both copper stacks so top and bottom traces/pads show together;
     *  bottom-side metal turns cyan). isXray() is true once it is > 0. */
    setXray,
    isXray: () => xrayT > 0,
    getXray: () => xrayT,
    syncXraySide,
    /** show/hide the copper stack (traces, fills, pours and their resist coat) */
    setReveal(reveal) {
      copperRevealed = reveal;
      gCopperTop.visible = reveal;
      gCopperBottom.visible = reveal;
      gCopperInner.visible = reveal && xrayT > 0;
    },
    dispose() {
      root.traverse(o => {
        if (o.isMesh) {
          o.geometry?.dispose();
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          mats.forEach(m => m && m.dispose && m.dispose());
        }
      });
    },
  };
}