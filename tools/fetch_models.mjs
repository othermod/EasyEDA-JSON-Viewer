/* fetch_models.mjs — batch-fetch 3D models for the parts on EasyEDA boards.
 *
 * Every component on an EasyEDA board carries the exact 3D model the editor
 * displays: the layer-19 SVGNODE's `attrs.uuid` (comp.modelMeta.uuid).  EasyEDA
 * serves that model as a coloured mm OBJ from
 *   GET https://modules.easyeda.com/3dmodel/{uuid}
 * with its MTL (newmtl/Kd) inlined.  Taking the UUID straight from the board
 * means the model is exactly what EasyEDA shows, needs no LCSC product lookup,
 * and is not subject to that API's rate limits.  The same LCSC code can use
 * different footprint models on one board (a 0402 resistor placed with the
 * H0.4 or H0.5 variant, for instance), so models are keyed in the manifest by
 * model UUID, never by LCSC code.
 *
 * Parts whose footprint has no 3D model (no SVGNODE uuid) fall back to the
 * LCSC product API to find a model UUID; if that lookup fails the part is
 * simply left without a model.  Such a model is still stored under its UUID
 * and the viewer also accepts an LCSC-keyed manifest entry as a fallback.
 *
 * Models are built by tessellating the OBJ to flat-shaded triangles (mm,
 * Z-up) with the per-material Kd colour carried as linear COLOR_0, then the
 * manifest entry is marked `fetched: 2` — older entries are rebuilt
 * automatically.  Run tools/optimize_models.mjs afterwards to meshopt-compress
 * the new GLBs.
 *
 * Usage: node tools/fetch_models.mjs boards/<board>/<version>/PCB*.json [--only=REF,REF] [--force]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePCB } from '../src/parser.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODELS = path.join(ROOT, 'models3d');
const args = process.argv.slice(2);
const boardPaths = args.filter(a => !a.startsWith('--'));
if (!boardPaths.length) {
  console.error('usage: node tools/fetch_models.mjs <board.json> [<board.json> …] [--only=REF,REF] [--force]');
  process.exit(1);
}
const only = new Set((args.find(a => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean));
const force = args.includes('--force');

const manifestPath = path.join(MODELS, 'manifest.json');
let manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
/* _rev versions the GLB URLs in the browser (see src/build.js): bump it on
 * every manifest change so a replaced model is never served from cache. */
function saveManifest() {
  manifest._rev = new Date().toISOString();
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 1) + '\n');
}
const uuidOfUrl = (url) => ((String(url || '').match(/[0-9a-f]{32}/) || [])[0] || '');
const UUID_RE = /^[0-9a-f]{32}$/;

/* ---- collect components from all boards, grouped by model UUID ---- */
const boardComps = [];
for (const boardPath of boardPaths) {
  const json = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
  const data = parsePCB(json, path.basename(boardPath));
  boardComps.push(...data.components);
}
const selected = boardComps.filter(comp => !only.size || only.has(comp.ref) || only.has(comp.lcsc));
const noMetaLcscs = new Set(boardComps.filter(c => !(c.modelMeta && c.modelMeta.uuid) && c.lcsc).map(c => c.lcsc));
// Also include footprints without a model UUID from every board in the repo:
// otherwise fetching models for a board without SW1 would migrate SW1's
// deliberate LCSC-keyed fallback (C431541) to a UUID key and lose it.
{
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (!ent.name.startsWith('.')) visit(p); continue; }
      if (!/\.json$/i.test(ent.name) || /^SCH/i.test(ent.name)) continue;
      try {
        const d = parsePCB(JSON.parse(fs.readFileSync(p, 'utf8')), ent.name);
        for (const c of d.components) if (!(c.modelMeta && c.modelMeta.uuid) && c.lcsc) noMetaLcscs.add(c.lcsc);
      } catch { /* ignore stray json */ }
    }
  };
  visit(path.join(ROOT, 'boards'));
}

/* Migrate any older LCSC-keyed manifest entries to UUID keys, except a
 * deliberate LCSC fallback for footprints stored without a 3D model. */
{
  const old = manifest;
  const fresh = { _rev: old._rev || '' };
  for (const [k, v] of Object.entries(old)) {
    if (k === '_rev' || !v || typeof v !== 'object') continue;
    const u = uuidOfUrl(v.source_url);
    if (UUID_RE.test(k)) fresh[k] = v;
    else if (u && !(noMetaLcscs.has(k) && v.status === 'ok')) fresh[u] = fresh[u] || Object.assign({ lcsc: k }, v);
    else fresh[k] = v;
  }
  manifest = fresh;
}
const oldReferenced = new Set(Object.entries(manifest)
  .filter(([k, v]) => k !== '_rev' && v && typeof v === 'object' && v.file)
  .map(([, v]) => v.file));

const groups = new Map(); // uuid → { uuid, lcscs:Set, title, comps:[] }
const noModelRefs = [];
for (const comp of selected) {
  const uuid = comp.modelMeta && comp.modelMeta.uuid;
  if (uuid) {
    if (!groups.has(uuid)) groups.set(uuid, { uuid, lcscs: new Set(), title: comp.model3dName || comp.name || '', comps: [] });
    const g = groups.get(uuid);
    if (comp.lcsc) g.lcscs.add(comp.lcsc);
    g.comps.push(comp);
    if (!g.title && comp.model3dName) g.title = comp.model3dName;
    continue;
  }
  // No model in the footprint: a good LCSC-keyed fallback entry already in
  // the manifest is enough; otherwise ask the LCSC product API for a model.
  const lcsc = comp.lcsc;
  if (!lcsc) { noModelRefs.push(`${comp.ref || comp.name} (no LCSC code)`); continue; }
  const prev = manifest[lcsc];
  if (prev && prev.status === 'ok' && prev.source_url && prev.file && fs.existsSync(path.join(MODELS, prev.file))) continue;
  let r = null;
  try {
    r = await fetch(`https://easyeda.com/api/products/${lcsc}/components`);
    if (r.status === 403 || r.status === 429) {
      await new Promise(res => setTimeout(res, 3000));
      r = await fetch(`https://easyeda.com/api/products/${lcsc}/components`);
    }
    if (r.ok) {
      const j = await r.json();
      // the components doc lists component/owner/symbol/footprint/… uuids;
      // the 3D model uuid is the last one (verified against known entries)
      const uuids = [...new Set(JSON.stringify(j).match(/[0-9a-f]{32}/g) || [])];
      const u2 = uuids[uuids.length - 1] || '';
      if (u2) {
        if (!groups.has(u2)) groups.set(u2, { uuid: u2, lcscs: new Set(), title: comp.model3dName || comp.name || '', comps: [] });
        const g = groups.get(u2);
        g.lcscs.add(lcsc);
        g.comps.push(comp);
        continue;
      }
    }
  } catch { /* fall through */ }
  noModelRefs.push(`${comp.ref || comp.name} (${lcsc}${r ? ', api ' + r.status : ''})`);
}
if (noModelRefs.length) console.log('components without a usable model:', noModelRefs.join(', '));

/* ---- pick one file per UUID (prefer a file an existing entry already uses) ---- */
const uuidGroups = [...groups.values()];
const fileFor = new Map();
const claimedFiles = new Set();
for (const g of uuidGroups) {
  const e = manifest[g.uuid];
  if (e && e.file && !claimedFiles.has(e.file)) {
    fileFor.set(g.uuid, e.file);
    claimedFiles.add(e.file);
  }
}
for (const g of uuidGroups) {
  if (fileFor.has(g.uuid)) continue;
  const codes = [...g.lcscs].sort();
  let file = null;
  for (const lcsc of codes) {
    const f = lcsc + '.glb';
    if (!claimedFiles.has(f)) { file = f; break; }
  }
  if (!file) file = 'u-' + g.uuid + '.glb';
  fileFor.set(g.uuid, file);
  claimedFiles.add(file);
}

/* ---- minimal GLB writer: flat-shaded triangles, mm, Z-up ---- */
function writeGLB(file, positions, normals, colors) {
  const n = positions.length / 3;
  const posBuf = Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength);
  const nrmBuf = Buffer.from(normals.buffer, normals.byteOffset, normals.byteLength);
  const colBuf = Buffer.from(colors.buffer, colors.byteOffset, colors.byteLength);
  const json = {
    asset: { version: '2.0', generator: 'pcb-viewer fetch_models' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: 'model' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 }, material: 0 }] }],
    materials: [{
      name: 'model',
      pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0.0, roughnessFactor: 0.55 },
      doubleSided: true,
    }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: n, type: 'VEC3', min: min3(positions), max: max3(positions) },
      { bufferView: 1, componentType: 5126, count: n, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: n, type: 'VEC3' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length },
      { buffer: 0, byteOffset: posBuf.length, byteLength: nrmBuf.length },
      { buffer: 0, byteOffset: posBuf.length + nrmBuf.length, byteLength: colBuf.length },
    ],
    buffers: [{ byteLength: posBuf.length + nrmBuf.length + colBuf.length }],
  };
  const jsonBuf = Buffer.from(JSON.stringify(json));
  const jsonPad = Buffer.alloc((4 - (jsonBuf.length % 4)) % 4, 0x20);
  const bin = Buffer.concat([posBuf, nrmBuf, colBuf,
    Buffer.alloc((4 - (posBuf.length + nrmBuf.length + colBuf.length) % 4) % 4, 0)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546C67, 0); header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBuf.length + jsonPad.length + 8 + bin.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(jsonBuf.length + jsonPad.length, 0); jh.writeUInt32LE(0x4E4F534A, 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(bin.length, 0); bh.writeUInt32LE(0x004E4942, 4);
  fs.writeFileSync(file, Buffer.concat([header, jh, jsonBuf, jsonPad, bh, bin]));
}
function min3(p) { const m = [Infinity, Infinity, Infinity]; for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) m[k] = Math.min(m[k], p[i + k]); return m; }
function max3(p) { const m = [-Infinity, -Infinity, -Infinity]; for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) m[k] = Math.max(m[k], p[i + k]); return m; }

/* ---- OBJ parse → flat-shaded triangles ----
 * EasyEDA OBJs embed their MTL inline (newmtl/Kd blocks + usemtl before face
 * groups).  The per-material Kd is the part's real colour (black IC bodies,
 * white shells, silver shields, tan caps…) — carry it through as COLOR_0
 * instead of painting everything one grey.  glTF COLOR_0 is linear, MTL Kd
 * is sRGB.  Coordinates are in millimetres: never rescale them (a 0402 is
 * only 1 mm long, so a "looks like metres" heuristic would destroy it). */
function objToGLBArrays(text) {
  const s2l = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const mats = {};
  let mtlName = null;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith('newmtl ')) mtlName = line.slice(7).trim();
    else if (line.startsWith('Kd ') && mtlName) {
      const k = line.trim().split(/\s+/).slice(1, 4).map(Number);
      if (k.length === 3 && k.every(isFinite)) mats[mtlName] = k.map(s2l);
    }
  }
  const verts = [];
  const positions = [];
  const normals = [];
  const colors = [];
  let cur = null;
  for (const line of lines) {
    if (line.startsWith('v ')) {
      const p = line.trim().split(/\s+/).map(Number);
      verts.push([p[1], p[2], p[3]]); // OBJ is Z-up already
    } else if (line.startsWith('usemtl ')) {
      cur = mats[line.slice(7).trim()] || null;
    } else if (line.startsWith('f ')) {
      const idx = line.trim().split(/\s+/).slice(1).map(t => parseInt(t, 10) - 1);
      for (let i = 1; i + 1 < idx.length; i++) {
        const tri = [idx[0], idx[i], idx[i + 1]];
        const a = verts[tri[0]], b = verts[tri[1]], c = verts[tri[2]];
        if (!a || !b || !c) continue;
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        let nx = u[1] * v[2] - u[2] * v[1], ny = u[2] * v[0] - u[0] * v[2], nz = u[0] * v[1] - u[1] * v[0];
        const len = Math.hypot(nx, ny, nz) || 1; nx /= len; ny /= len; nz /= len;
        const col = cur || [0.5, 0.5, 0.5];
        for (const t of tri) { positions.push(...verts[t]); normals.push(nx, ny, nz); colors.push(...col); }
      }
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
  };
}

const FETCH_VERSION = 2;
let fetched = 0, skipped = 0, failed = 0;

for (const g of uuidGroups) {
  const codes = [...g.lcscs].sort();
  const file = fileFor.get(g.uuid);
  const prevEntry = manifest[g.uuid];
  const upToDate = !force && prevEntry && prevEntry.status === 'ok' &&
    prevEntry.fetched === FETCH_VERSION && prevEntry.file === file &&
    uuidOfUrl(prevEntry.source_url) === g.uuid && fs.existsSync(path.join(MODELS, file));
  if (upToDate) { skipped++; continue; }
  const label = codes.join(',') || g.uuid.slice(0, 8);
  const url = `https://modules.easyeda.com/3dmodel/${g.uuid}`;
  try {
    const or = await fetch(url);
    if (!or.ok) throw new Error('obj ' + or.status);
    const { positions, normals, colors } = objToGLBArrays(await or.text());
    if (positions.length < 12) throw new Error('empty mesh');
    const mn = min3(positions), mx = max3(positions);
    const dims = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
    const span = Math.max(...dims);
    // EasyEDA OBJs are in millimetres; a 0402 is 1 mm and the largest board
    // parts are ~60 mm — reject unit-broken exports instead of guessing scale
    if (!(span > 0.05) || span > 100) throw new Error(`implausible bbox ${dims.map(d => d.toFixed(2)).join('x')} mm`);
    writeGLB(path.join(MODELS, file), positions, normals, colors);
    const entry = Object.assign({}, prevEntry, {
      file,
      format: 'glb',
      bbox_mm: dims.map(d => +d.toFixed(3)),
      up_axis: 'z',
      origin_note: 'EasyEDA footprint origin; z=0 approx board top; auto-fetched OBJ, flat-shaded',
      source_url: url,
      scale_note: 'Units are MILLIMETRES, Z-up (CAD convention).',
      status: 'ok',
      fetched: FETCH_VERSION,
      lcsc: codes[0] || g.uuid,
      part: (prevEntry && prevEntry.part) || g.title || codes[0] || g.uuid,
    });
    delete entry.error;
    delete entry.bytes;
    delete entry.optimized;
    manifest[g.uuid] = entry;
    saveManifest();
    fetched++;
    console.log('ok', file.padEnd(16), label.padEnd(28), dims.map(d => d.toFixed(2)).join('x'));
  } catch (e) {
    if (!prevEntry || prevEntry.status !== 'ok') {
      manifest[g.uuid] = Object.assign({}, prevEntry, { status: 'failed', error: String(e.message || e) });
      saveManifest();
    }
    failed++;
    console.log('FAIL', label, e.message || e);
  }
  await new Promise(res => setTimeout(res, 120));
}

/* Delete .glb files that older manifest entries used but nothing references
 * any more (rebuilds, merged duplicates, failed leftovers). */
for (const name of fs.readdirSync(MODELS).filter(f => f.endsWith('.glb'))) {
  if (!oldReferenced.has(name)) continue;
  const used = Object.values(manifest).some(e => e && typeof e === 'object' && e.file === name);
  if (!used) { try { fs.unlinkSync(path.join(MODELS, name)); } catch { /* ignore */ } }
}
saveManifest();
console.log(`done: ${fetched} fetched, ${skipped} already current, ${failed} failed (${selected.length} components on ${boardPaths.length} board${boardPaths.length === 1 ? '' : 's'})`);
if (fetched) console.log('run "node tools/optimize_models.mjs" next to compress the new GLBs');
