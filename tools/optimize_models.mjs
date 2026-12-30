/* optimize_models.mjs — shrink the GLB part models in models3d/ for web delivery.
 *
 * fetch_models.mjs writes each part as non-indexed float32 triangle soup
 * (POSITION + NORMAL + COLOR_0, 36 bytes per vertex).  gltfpack re-encodes a
 * GLB with 16-bit quantized positions/colours, 8-bit normals and
 * EXT_meshopt_compression: a 5.9 MB connector becomes ~0.5 MB while the
 * triangle count is unchanged.  The viewer decodes this with the meshopt
 * decoder bundled with three.js (vendor/three/jsm/libs/) and converts the
 * result back to float32 on load — see normalizeModel() in src/build.js — so
 * placement and rendering are unaffected.  Models are never simplified.
 *
 * Usage:
 *   node tools/optimize_models.mjs            # optimise every plain GLB
 *   node tools/optimize_models.mjs --force    # re-optimise everything
 *   node tools/optimize_models.mjs --check    # report only, change nothing
 *
 * Requires the gltfpack devDependency:  npm install
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODELS = path.join(ROOT, 'models3d');
const MANIFEST = path.join(MODELS, 'manifest.json');
const force = process.argv.includes('--force');
const check = process.argv.includes('--check');

/* -cc          EXT_meshopt_compression
 * -vp/-vn/-vc  quantization bits: positions 16, normals 8, colours 16
 *              (colours stay precise because the pin-1 marker detection in
 *              the viewer classifies small colour features)
 * -kn -km      keep named nodes and materials
 * no -si       → no simplification: every triangle is kept */
const ARGS = ['-cc', '-vp', '16', '-vn', '8', '-vc', '16', '-kn', '-km'];

function readGlb(file) {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB');
  const jsonLen = buf.readUInt32LE(12);
  return { json: JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8')), bytes: buf.length };
}

function triangleCount(json) {
  let tris = 0;
  for (const mesh of json.meshes || []) {
    for (const prim of mesh.primitives || []) {
      if (prim.indices != null) tris += json.accessors[prim.indices].count / 3;
      else tris += json.accessors[prim.attributes.POSITION].count / 3;
    }
  }
  return Math.round(tris);
}

function findGltfpack() {
  try {
    const dir = path.dirname(createRequire(import.meta.url).resolve('gltfpack/package.json'));
    const cli = path.join(dir, 'cli.js');
    if (fs.existsSync(cli)) return cli;
  } catch { /* not installed */ }
  console.error('gltfpack is not installed — run:  npm install');
  process.exit(1);
}

if (!fs.existsSync(MODELS)) { console.error('no models3d/ directory'); process.exit(1); }
const files = fs.readdirSync(MODELS).filter((f) => f.endsWith('.glb')).sort();
if (!files.length) { console.log('models3d/ has no .glb files'); process.exit(0); }

const cli = findGltfpack();
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const version = (run('-v').stdout || '').trim();

const manifest = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) : {};
let before = 0, after = 0, done = 0, skipped = 0;

for (const name of files) {
  const file = path.join(MODELS, name);
  const src = readGlb(file);
  const optimized = (src.json.extensionsUsed || []).includes('EXT_meshopt_compression');
  if (optimized && !force) { skipped++; before += src.bytes; after += src.bytes; continue; }
  if (check) { console.log(`needs optimising  ${name}  ${(src.bytes / 1048576).toFixed(2)} MB`); continue; }

  const tmp = path.join(MODELS, name.replace(/\.glb$/, '') + '.opt.glb');
  const res = run('-i', file, '-o', tmp, ...ARGS);
  if (res.status !== 0 || !fs.existsSync(tmp)) {
    console.error(`FAILED ${name}: ${(res.stderr || res.stdout || '').trim().split('\n').pop()}`);
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    continue;
  }
  const out = readGlb(tmp);
  const tin = triangleCount(src.json), tout = triangleCount(out.json);
  // gltfpack discards degenerate (zero-area) triangles while reindexing —
  // invisible, so tolerate a sliver, but never ship a model that lost real
  // geometry: the tool promises "no simplification"
  const lost = tin - tout;
  if (lost > Math.max(0, Math.ceil(tin * 0.005))) {
    console.error(`FAILED ${name}: triangle count changed ${tin} → ${tout}; kept the original`);
    fs.unlinkSync(tmp);
    continue;
  }
  fs.renameSync(tmp, file);
  for (const entry of Object.values(manifest)) {
    if (entry && entry.file === name) {
      entry.bytes = out.bytes;
      entry.optimized = version || 'gltfpack';
    }
  }
  done++;
  before += src.bytes; after += out.bytes;
  console.log(`optimised  ${name.padEnd(16)} ${(src.bytes / 1048576).toFixed(2).padStart(7)} MB → ${(out.bytes / 1024).toFixed(0).padStart(5)} KB  (${(src.bytes / out.bytes).toFixed(1)}× smaller, ${tin} triangles${lost ? `, ${lost} degenerate dropped` : ''})`);
}

if (done || !manifest._rev) {
  // _rev versions the GLB URLs in the browser (see src/build.js)
  manifest._rev = new Date().toISOString();
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1) + '\n');
}
if (!check) {
  const mb = (n) => (n / 1048576).toFixed(2) + ' MB';
  console.log(`\n${version || 'gltfpack'}: ${done} optimised, ${skipped} already optimised, ${files.length - done - skipped} failed`);
  if (before) console.log(`models3d/*.glb total: ${mb(before)} → ${mb(after)}`);
}
