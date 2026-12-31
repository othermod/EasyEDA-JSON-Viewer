/* catalog.mjs — create and refresh boards.json, the board gallery catalogue.
 *
 * One folder per board, one folder per version inside it:
 *
 *   boards/pspi-6/1.6/PCB_….json      EasyEDA PCB export: 3D view + download
 *   boards/pspi-6/1.6/SCH_….json      EasyEDA schematic export: download only
 *
 * The board folder is its id (?board=pspi-6). Versions are sorted newest first.
 * A PCB_*.json directly in boards/ is a board with a single, unnamed version.
 *
 * Everything you write in boards.json is kept: titles, descriptions, store and
 * project links, order, and each version's "github" folder. The tool only sets
 * a version's files, date, stats and card images.
 *
 *   node tools/catalog.mjs               # add new boards and versions, refresh stats
 *   node tools/catalog.mjs --remove      # also drop versions and boards whose files are gone
 *
 * Card images are exported from the viewer (press T on a loaded board) into
 * thumbs/<id>-<version>-iso.webp and -top.webp; the tool links them when
 * present and warns otherwise.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePCB } from '../src/parser.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOARDS_DIR = 'boards';
const THUMBS_DIR = 'thumbs';
const CATALOG = path.join(ROOT, 'boards.json');
const removeMissing = process.argv.includes('--remove');

if (!fs.existsSync(path.join(ROOT, BOARDS_DIR))) {
  console.error(`no ${BOARDS_DIR}/ directory — add boards/<board>/<version>/PCB_*.json`);
  process.exit(1);
}
const catalog = fs.existsSync(CATALOG) ? JSON.parse(fs.readFileSync(CATALOG, 'utf8')) : {};
catalog.project = catalog.project || {};
if (!Array.isArray(catalog.boards)) catalog.boards = [];

/* PCB_PSPi-6-CM4-Carrier_2026-12-22.json → pspi-6-cm4-carrier */
function slugOf(file) {
  const base = path.basename(file, '.json').replace(/_\d{4}-\d{2}-\d{2}$/, '');
  const slug = base.replace(/^(pcb|sch)_/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return /^[a-z]/.test(slug) ? slug : 'board-' + slug;
}

function titleOf(file) {
  return path.basename(file, '.json').replace(/_\d{4}-\d{2}-\d{2}$/, '')
    .replace(/^PCB_/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function outlineSize(data) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const ring of data.outlineRings || []) {
    for (const p of ring.pts) {
      if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
    }
  }
  if (!(x1 > x0 && y1 > y0)) return null;
  return { w: x1 - x0, h: y1 - y0 };
}

const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const list = (rel) => fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })
  .filter((d) => !d.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
const jsonsIn = (rel) => list(rel).filter((d) => d.isFile() && /\.json$/i.test(d.name)).map((d) => d.name);

/** Size, parts, nets… of a PCB file. */
function statsOf(rel) {
  const data = parsePCB(JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')), path.basename(rel));
  const s = data.stats;
  const size = outlineSize(data);
  const hasBottom = data.copperBottom.length > 0 || data.components.some(c => c.side === 'bottom');
  // distinct net names on copper strokes, fills, pours, pads and vias
  const nets = new Set();
  const add = (items) => { for (const i of items || []) if (i.net) nets.add(i.net); };
  for (const key of ['copperTop', 'copperBottom', 'copperFillTop', 'copperFillBottom', 'pours', 'vias', 'pads']) add(data[key]);
  for (const comp of data.components) add(comp.pads);
  for (const rec of data.innerCopper) { add(rec.tracks); add(rec.fills); add(rec.pours); }
  return {
    ...(size ? { size: `${size.w.toFixed(1)} × ${size.h.toFixed(1)} mm` } : {}),
    parts: s.components, nets: nets.size, pads: s.pads, vias: s.vias, tracks: s.tracks,
    // the file's own layer stack when it states one, otherwise a guess from what is on the bottom
    layers: data.copperLayers || (hasBottom ? 2 : 1),
    thickness: `${data.thicknessMM.toFixed(1)} mm`,
  };
}

/* ---- find the boards on disk: [{ id, title, version, files }] ---- */
const found = [];
for (const d of list(BOARDS_DIR)) {
  const rel = `${BOARDS_DIR}/${d.name}`;
  if (d.isFile() && /\.json$/i.test(d.name) && !/^SCH/i.test(d.name)) {
    found.push({ id: slugOf(d.name), title: titleOf(d.name), version: '', files: { pcb: rel } });
  }
  if (!d.isDirectory()) continue;
  for (const v of list(rel).filter((x) => x.isDirectory())) {
    const dir = `${rel}/${v.name}`;
    const names = jsonsIn(dir);
    const sch = names.filter((n) => /^SCH/i.test(n)), pcb = names.filter((n) => !/^SCH/i.test(n));
    if (pcb.length > 1 || sch.length > 1) console.warn(`${dir}: more than one PCB or schematic file, using the last by name`);
    const files = {};
    if (pcb.length) files.pcb = `${dir}/${pcb.pop()}`;
    if (sch.length) files.schematic = `${dir}/${sch.pop()}`;
    if (!files.pcb && !files.schematic) { console.warn(`${dir}: no PCB_*.json or SCH_*.json`); continue; }
    found.push({ id: slugOf(d.name), title: titleOf(d.name), version: v.name, files });
  }
}

/* ---- merge them into the catalogue ---- */
let added = 0, updated = 0;
for (const b of catalog.boards) {
  // entries written before versions existed: one file per board
  if (!b.versions) b.versions = b.file ? [{ version: '', files: { pcb: b.file }, thumb: b.thumb, thumbAlt: b.thumbAlt }] : [];
  for (const k of ['file', 'stats', 'date', 'thumb', 'thumbAlt']) delete b[k];
}
for (const f of found) {
  // a file keeps its board even when that board's id was edited by hand
  let board = catalog.boards.find((b) => b.versions.some((v) => v.files.pcb === f.files.pcb && f.files.pcb))
    || catalog.boards.find((b) => b.id === f.id);
  if (!board) { board = { id: f.id, title: f.title, versions: [] }; catalog.boards.push(board); }
  let v = board.versions.find((x) => x.version === f.version)
    // the unnamed version of an older catalogue, now moved into its version folder
    || board.versions.find((x) => !x.version && path.basename(x.files.pcb || '') === path.basename(f.files.pcb || '-'));
  if (v) { v.version = f.version; updated++; }
  else { v = { version: f.version, files: {} }; board.versions.push(v); added++; console.log(`added   ${board.id} ${f.version}`); }
  v.files = { ...v.files, ...f.files };
  const date = (f.files.pcb || f.files.schematic).match(/_(\d{4}-\d{2}-\d{2})\.json$/);
  if (date) v.date = date[1];
  if (f.files.pcb) {
    try { v.stats = statsOf(f.files.pcb); } catch (e) { console.warn(`could not parse ${f.files.pcb}: ${e.message}`); }
  }
}

/* ---- files that are gone ---- */
for (const b of catalog.boards) {
  for (const v of b.versions) {
    for (const [kind, file] of Object.entries(v.files)) {
      if (exists(file)) continue;
      if (removeMissing) delete v.files[kind];
      else console.warn(`${b.id} ${v.version}: file missing (${file}) — fix it by hand or run with --remove`);
    }
  }
  if (removeMissing) b.versions = b.versions.filter((v) => v.github || Object.keys(v.files).length);
  b.versions.sort((x, y) => y.version.localeCompare(x.version, undefined, { numeric: true }));
  for (const v of b.versions) {
    const base = `${THUMBS_DIR}/${[b.id, v.version].filter(Boolean).join('-')}`;
    if (exists(`${base}-iso.webp`)) v.thumb = `${base}-iso.webp`;
    if (exists(`${base}-top.webp`)) v.thumbAlt = `${base}-top.webp`;
    if (v.files.pcb && !v.thumb) console.warn(`no card image for ${b.id} ${v.version} yet — run  npm run thumbs  (or press T in the viewer and save into ${THUMBS_DIR}/)`);
  }
}
if (removeMissing) {
  catalog.boards = catalog.boards.filter((b) => b.versions.length || console.log(`removed ${b.id}`));
}
const newest = (b) => b.versions.map((v) => v.date || '').sort().pop() || '';
catalog.boards.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || newest(b).localeCompare(newest(a)));
fs.writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n');
console.log(`\nboards.json: ${catalog.boards.length} boards (${added} versions added, ${updated} refreshed)`);
