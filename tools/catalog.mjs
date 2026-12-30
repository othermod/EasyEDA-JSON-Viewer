/* catalog.mjs — create and refresh boards.json, the board gallery catalogue.
 *
 * Every boards/*.json (EasyEDA Standard PCB export) gets an entry with a
 * stable id and computed stats; titles, descriptions, tags, links and card
 * images you edit by hand in boards.json are preserved. Run it after adding
 * or replacing a board file:
 *
 *   node tools/catalog.mjs               # add new boards, refresh stats
 *   node tools/catalog.mjs --remove      # also drop entries whose file is gone
 *
 * Card images are exported from the viewer (press T on a loaded board) into
 * thumbs/<id>-iso.webp and thumbs/<id>-top.webp; the tool links them when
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
  console.error(`no ${BOARDS_DIR}/ directory — drop EasyEDA PCB_*.json exports there`);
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
  if (!(x1 > x0 && y1 > y0)) { const b = data.bbox || {}; return null; }
  return { w: x1 - x0, h: y1 - y0 };
}

const files = fs.readdirSync(path.join(ROOT, BOARDS_DIR)).filter(f => f.toLowerCase().endsWith('.json')).sort();
let added = 0, updated = 0;

for (const file of files) {
  const rel = `${BOARDS_DIR}/${file}`;
  let entry = catalog.boards.find(b => b.file === rel);
  const isNew = !entry;
  if (isNew) {
    entry = { id: slugOf(file), file: rel, title: titleOf(file) };
    catalog.boards.push(entry);
  }
  try {
    const data = parsePCB(JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')), file);
    const s = data.stats;
    const size = outlineSize(data);
    const hasBottom = data.copperBottom?.length > 0 || data.components?.some(c => c.side === 'bottom');
    // the file's own layer stack when it states one (inner layers included);
    // otherwise the old guess from what is on the bottom
    const layers = data.copperLayers || (hasBottom ? 2 : 1);
    // distinct net names on copper strokes, fills, pours, pads and vias
    const nets = new Set();
    for (const key of ['copperTop', 'copperBottom', 'copperFillTop', 'copperFillBottom', 'pours', 'vias']) {
      for (const item of data[key] || []) if (item?.net) nets.add(item.net);
    }
    for (const comp of data.components || []) for (const p of comp.pads || []) if (p.net) nets.add(p.net);
    for (const p of data.pads || []) if (p.net) nets.add(p.net);
    for (const rec of data.innerCopper || []) {
      for (const s of rec.tracks || []) if (s.net) nets.add(s.net);
      for (const f of rec.fills || []) if (f.net) nets.add(f.net);
      for (const p of rec.pours || []) if (p.net) nets.add(p.net);
    }
    const stats = {
      ...(size ? { size: `${size.w.toFixed(1)} × ${size.h.toFixed(1)} mm` } : {}),
      parts: s.components, nets: nets.size, pads: s.pads, vias: s.vias, tracks: s.tracks,
      layers, thickness: `${(data.thicknessMM || 1.6).toFixed(1)} mm`,
    };
    for (const k of Object.keys(stats)) if (stats[k] == null) delete stats[k];
    entry.stats = stats;
    const date = file.match(/_(\d{4}-\d{2}-\d{2})\.json$/);
    if (date) entry.date = date[1];
  } catch (e) {
    console.warn(`could not parse ${rel}: ${e.message}`);
  }
  const iso = `${THUMBS_DIR}/${entry.id}-iso.webp`, top = `${THUMBS_DIR}/${entry.id}-top.webp`;
  if (!entry.thumb && fs.existsSync(path.join(ROOT, iso))) entry.thumb = iso;
  if (!entry.thumbAlt && fs.existsSync(path.join(ROOT, top))) entry.thumbAlt = top;
  if (!entry.thumb) console.warn(`no card image for ${entry.id} yet — load the board in the viewer, press T, save into ${THUMBS_DIR}/`);
  if (isNew) { added++; console.log(`added   ${entry.id}  ← ${rel}`); }
  else updated++;
}

const before = catalog.boards.length;
if (removeMissing) {
  catalog.boards = catalog.boards.filter(b => {
    const keep = fs.existsSync(path.join(ROOT, b.file));
    if (!keep) console.log(`removed ${b.id} (file missing: ${b.file})`);
    return keep;
  });
} else {
  for (const b of catalog.boards) {
    if (!fs.existsSync(path.join(ROOT, b.file))) console.warn(`entry ${b.id}: file missing (${b.file}) — remove it by hand or run with --remove`);
  }
}
catalog.boards.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(b.date || '').localeCompare(String(a.date || '')));
fs.writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n');
console.log(`\nboards.json: ${catalog.boards.length} boards (${added} added, ${updated} refreshed${removeMissing ? `, ${before - catalog.boards.length} removed` : ''})`);
