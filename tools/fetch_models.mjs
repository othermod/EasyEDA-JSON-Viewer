/* fetch_models.mjs — batch-fetch 3D models for a board's LCSC parts.
 *
 * Recipe (documented in README):
 *   1. GET https://easyeda.com/api/products/{LCSC}/components  → model uuid
 *   2. GET https://modules.easyeda.com/3dmodel/{uuid}          → coloured OBJ
 *   3. tessellate OBJ → GLB (flat-shaded, mm, Z-up) + manifest entry
 *
 * Usage: node tools/fetch_models.mjs boards/<board>.json [--only=REF,REF]
 * Parts already in models3d/manifest.json are skipped unless forced.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePCB } from '../src/parser.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODELS = path.join(ROOT, 'models3d');
const boardPath = process.argv[2];
if (!boardPath) { console.error('usage: node tools/fetch_models.mjs <board.json>'); process.exit(1); }
const only = (process.argv.find(a => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);

const json = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
const data = parsePCB(json, path.basename(boardPath));
const manifestPath = path.join(MODELS, 'manifest.json');
const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
/* _rev versions the GLB URLs in the browser (see src/build.js): bump it on
 * every manifest change so a replaced model is never served from cache. */
function saveManifest() {
  manifest._rev = new Date().toISOString();
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 1) + '\n');
}

const codes = [...new Set(data.components.map(c => c.lcsc).filter(Boolean))];
const force = process.argv.includes('--force');
// --repair: the products API rate-limits this IP, but the model OBJ endpoint
// is open and failed entries kept their source_url — rebuild from that alone
const repair = process.argv.includes('--repair');
let todo;
if (repair) todo = Object.keys(manifest).filter(c => manifest[c].status !== 'ok' && manifest[c].source_url);
else if (force) todo = codes;
else todo = codes.filter(c => !manifest[c] || manifest[c].status === 'failed');
if (only.length) {
  const refs = new Set(only);
  todo = todo.filter(c => refs.has(c) || refs.has((data.components.find(x => x.lcsc === c) || {}).ref));
}
console.log(`board has ${codes.length} LCSC codes; ${todo.length} need models`);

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
 * groups). The per-material Kd is the part's real colour (black IC bodies,
 * white shells, tan caps…) — carry it through as COLOR_0 instead of painting
 * everything one grey. glTF COLOR_0 is linear, MTL Kd is sRGB. */
function objToGLBArrays(text) {
  const s2l = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const mats = {};
  let mtlName = null;
  for (const line of text.split('\n')) {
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
  for (const line of text.split('\n')) {
    if (line.startsWith('v ')) {
      const p = line.trim().split(/\s+/).map(Number);
      verts.push([p[1], p[2], p[3]]); // OBJ y/z → keep as-is (Z-up assumed)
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

for (const lcsc of todo) {
  const ref = (data.components.find(c => c.lcsc === lcsc) || {}).ref || lcsc;
  try {
    let uuid, j = null;
    if (repair) {
      uuid = (manifest[lcsc].source_url.match(/[0-9a-f]{32}/) || [])[0];
      if (!uuid) throw new Error('no uuid in source_url');
    } else {
      let r = await fetch(`https://easyeda.com/api/products/${lcsc}/components`);
      if (r.status === 403 || r.status === 429) {
        // the API rate-limits bursts; back off once before giving up
        await new Promise(res => setTimeout(res, 3000));
        r = await fetch(`https://easyeda.com/api/products/${lcsc}/components`);
      }
      if (!r.ok) throw new Error('api ' + r.status);
      j = await r.json();
      // the components doc lists component/owner/symbol/footprint/… uuids;
      // the 3D model uuid is the last one (verified against known manifest entries)
      const uuids = [...new Set(JSON.stringify(j).match(/[0-9a-f]{32}/g) || [])];
      uuid = uuids[uuids.length - 1];
      if (!uuid) throw new Error('no uuid');
    }
    const or = await fetch(`https://modules.easyeda.com/3dmodel/${uuid}`);
    if (!or.ok) throw new Error('obj ' + or.status);
    const { positions, normals, colors } = objToGLBArrays(await or.text());
    if (positions.length < 12) throw new Error('empty mesh');
    // unit sanity: EasyEDA OBJs are mm; a sub-millimetre bbox means metres
    let maxDim = 0;
    for (let i = 0; i < positions.length; i += 3) {
      maxDim = Math.max(maxDim, Math.abs(positions[i]), Math.abs(positions[i + 1]), Math.abs(positions[i + 2]));
    }
    if (maxDim < 1) {
      const s = 1000;
      for (let i = 0; i < positions.length; i++) positions[i] *= s;
      maxDim *= s;
    }
    // plausibility: no board part exceeds ~60 mm; 1000-class OBJs are
    // placeholder/unit-broken exports and must not become "models"
    const span = (() => {
      let a = 0;
      for (let i = 0; i < positions.length; i += 3) a = Math.max(a, positions[i], positions[i + 1], positions[i + 2]);
      return a * 2;
    })();
    if (span > 100) throw new Error(`implausible bbox ${span.toFixed(0)}mm`);
    const file = lcsc + '.glb';
    writeGLB(path.join(MODELS, file), positions, normals, colors);
    const mn = min3(positions), mx = max3(positions);
    const prev = manifest[lcsc] || {};
    manifest[lcsc] = Object.assign({}, prev, {
      file, format: 'glb',
      bbox_mm: [ +(mx[0] - mn[0]).toFixed(3), +(mx[1] - mn[1]).toFixed(3), +(mx[2] - mn[2]).toFixed(3) ],
      up_axis: 'z',
      origin_note: 'EasyEDA footprint origin; z=0 approx board top; auto-fetched OBJ, flat-shaded',
      source_url: `https://modules.easyeda.com/3dmodel/${uuid}`,
      scale_note: 'Units are MILLIMETRES, Z-up (CAD convention).',
      status: 'ok',
      part: (j && j.result && j.result.title) || prev.part || '',
      lcsc_item: (j && j.result && j.result.lcsc && j.result.lcsc.url) || prev.lcsc_item || '',
    });
    delete manifest[lcsc].error;
    saveManifest();
    console.log('ok', lcsc, ref, (mx[0] - mn[0]).toFixed(1) + 'x' + (mx[1] - mn[1]).toFixed(1) + 'x' + (mx[2] - mn[2]).toFixed(1));
  } catch (e) {
    // a transient API hiccup must not downgrade a model we already have:
    // only record 'failed' when there is no good entry to keep
    const prev = manifest[lcsc];
    if (!prev || prev.status !== 'ok') {
      manifest[lcsc] = Object.assign({}, prev, { status: 'failed', error: String(e.message || e) });
      saveManifest();
    }
    console.log('FAIL', lcsc, ref, e.message || e);
  }
  await new Promise(res => setTimeout(res, 400));
}
console.log('done');