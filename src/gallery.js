/* gallery.js — the board picker.
 *
 * boards.json (next to index.html) lists the boards a site publishes:
 *
 *   {
 *     "project": {
 *       "name": "…", "url": "https://…", "heading": "…", "description": "…",
 *       "support": "https://…",                                // Support button in the top bar
 *       "links": [{ "label": "GitHub", "url": "https://…" }]   // shown in the top bar
 *     },
 *     "boards": [
 *       {
 *         "id": "pspi-6",                       // URL: ?board=pspi-6
 *         "title": "PSPi 6", "subtitle": "Main board",
 *         "description": "…",                   // one or two sentences
 *         "store": "https://…",                 // Buy button
 *         "link": "https://…",                  // project page
 *         "versions": [                         // newest first; URL: &version=1.5
 *           { "version": "1.6", "date": "…", "stats": { … },
 *             "files": { "pcb": "boards/…", "schematic": "boards/…" },
 *             "github": "https://github.com/…",           // folder with Gerber, BOM…
 *             "thumb": "thumbs/pspi-6-1.6-iso.webp",      // 3D render
 *             "thumbAlt": "thumbs/pspi-6-1.6-top.webp" }  // top view, on hover
 *         ]
 *       }
 *     ]
 *   }
 *
 * tools/catalog.mjs finds versions and their JSON files and computes stats; the card
 * images are exported from the viewer itself (press T). Without a catalogue the
 * viewer skips the gallery and behaves as a plain file viewer.
 */
import { wireMenu, fillFilesMenu } from './menus.js?v=85';

const $ = (id) => document.getElementById(id);

/* Cache-busting for the catalogue. Empty while developing; tools/deploy.py
 *  replaces it with a content hash of the deployed boards.json. */
const CATALOG_REV = '';

export async function loadCatalog(url = 'boards.json') {
  try {
    const r = await fetch(url + (CATALOG_REV ? '?v=' + encodeURIComponent(CATALOG_REV) : ''));
    if (!r.ok) return null;
    const c = await r.json();
    if (!c || !Array.isArray(c.boards) || !c.boards.length) return null;
    // catalogues written before versions existed: one file per board
    for (const b of c.boards) b.versions ??= [{ ...b, version: '', files: { pcb: b.file } }];
    return c;
  } catch {
    return null;
  }
}

/** Versions the viewer can show, newest first (older ones may only have Gerbers). */
export const viewableVersions = (board) => board.versions.filter((v) => v.files.pcb);

/* Stand-in for a board that has no card image yet: a plain board outline. */
const PLACEHOLDER = '<svg viewBox="0 0 320 200" fill="none" stroke="#4a4f55" stroke-width="2" aria-hidden="true">' +
  '<path d="M20 20h230l50 45v115H20z"/><rect x="80" y="65" width="80" height="70"/><circle cx="265" cy="150" r="10"/></svg>';
const CHEVRON = '<svg class="icon" aria-hidden="true"><use href="#i-chevron"/></svg>';

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function image(src) {
  if (!src) return null;
  const im = new Image();
  im.loading = 'lazy';
  im.src = src;
  // decorative: the card's own text names the board
  im.alt = '';
  im.decoding = 'async';
  im.draggable = false;
  return im;
}

function externalLink(cls, text, url) {
  const a = el('a', cls, text);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noreferrer';
  return a;
}

function factsLine(version) {
  if (!version.files.pcb) return 'Files only, no 3D view for this version';
  const s = version.stats || {};
  return [
    s.size,
    s.parts != null && s.parts + (s.parts === 1 ? ' part' : ' parts'),
    s.layers != null && s.layers + (s.layers === 1 ? ' layer' : ' layers'),
  ].filter(Boolean).join(', ');
}

function createCard(board, onOpen) {
  const name = board.title || board.id;
  const card = el('article', 'g-card');
  let version = viewableVersions(board)[0] || board.versions[0];
  let current = null;            // version open in the viewer, if it is this board

  const thumb = el('div', 'g-thumb');

  const head = el('div', 'g-title');
  head.appendChild(el('h2', '', name));
  let picker = null;
  if (board.versions.length > 1) {
    picker = el('select');
    picker.setAttribute('aria-label', 'Version of ' + name);
    for (const v of board.versions) picker.add(new Option(v.version));
    picker.addEventListener('change', () => { version = board.versions[picker.selectedIndex]; update(); });
    head.appendChild(picker);
  } else if (version.version) head.appendChild(el('span', 'g-version', version.version));

  const facts = el('p', 'g-facts');
  const actions = el('div', 'g-actions');

  // Plain links keep working (middle click, open in new tab); a normal
  // click stays in the single-page app
  const open = el('a', 'btn g-open');
  open.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onOpen(board, { version: version.version });
  });

  const wrap = el('div', 'menu-wrap');
  const filesBtn = el('button', '', 'Files');
  filesBtn.setAttribute('aria-haspopup', 'true');
  filesBtn.setAttribute('aria-label', 'Download files for ' + name);
  filesBtn.insertAdjacentHTML('beforeend', CHEVRON);
  const filesMenu = el('div', 'menu');
  filesMenu.hidden = true;
  wrap.append(filesBtn, filesMenu);
  wireMenu(filesBtn, filesMenu);

  actions.append(open, wrap);
  if (board.link) actions.appendChild(externalLink('btn', 'Project page', board.link));
  if (board.store) actions.appendChild(externalLink('btn g-buy', 'Buy', board.store));

  function updateImages() {
    const iso = image(version.thumb), alt = image(version.thumbAlt);
    if (!iso) { thumb.innerHTML = PLACEHOLDER; return; }
    iso.className = 'iso';
    if (alt) alt.className = 'alt';
    thumb.replaceChildren(...[iso, alt].filter(Boolean));
  }

  let shown = null;
  function update() {
    if (version !== shown) { shown = version; updateImages(); }
    if (picker) picker.selectedIndex = board.versions.indexOf(version);
    facts.textContent = factsLine(version);
    wrap.hidden = !fillFilesMenu(filesMenu, board, version);
    open.hidden = !version.files.pcb;
    open.href = boardUrl(board, version.version);
    open.textContent = version === current ? 'Back to board' : 'View board';
    open.setAttribute('aria-label', open.textContent + ', ' + name);
  }
  update();

  const text = board.description || board.subtitle;
  card.append(thumb, head, ...(text ? [el('p', 'g-text', text)] : []), facts, actions);
  return {
    card,
    /** `v` is the version shown in the viewer, or null when another board is. */
    setCurrent(v) { current = v; if (v) version = v; update(); },
  };
}

/** Address of a board; the newest version has the plain one. `selection` is
 *  { net: name } or { part: designator }. */
export function boardUrl(board, version, selection = null) {
  const q = new URLSearchParams({ board: board.id });
  // a link to a net or part keeps its version: a newer one may differ
  if (version && (selection || version !== viewableVersions(board)[0]?.version)) q.set('version', version);
  for (const [key, name] of Object.entries(selection || {})) q.set(key, name);
  return '?' + q;
}

/** Build the gallery DOM inside #gallery (see index.html). Returns the
 *  controller used by main.js: show(), hide(), markCurrent(board, version), isOpen(). */
export function createGallery({ catalog, onOpen, onFile }) {
  const root = $('gallery');
  const project = catalog.project || {};
  $('g-heading').textContent = project.heading || 'Explore the boards';
  $('g-desc').textContent = project.description || 'Interactive 3D views of the project’s PCBs — every trace, part and net, right in your browser.';

  const cards = new Map(catalog.boards.map((b) => [b, createCard(b, onOpen)]));
  $('g-grid').replaceChildren(...[...cards.values()].map((c) => c.card));

  $('site-links').replaceChildren(...(project.links || []).map((l) => externalLink('btn', l.label, l.url)));
  $('g-links').replaceChildren(...(project.links || []).map((l) => externalLink('btn', l.label, l.url)));
  if (project.support) {
    const label = ['Support', project.name].filter(Boolean).join(' ');
    const btn = $('btn-support');
    btn.href = project.support;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.querySelector('span').textContent = label;
    btn.hidden = false;
  }
  $('g-open').addEventListener('click', onFile);

  let open = false;
  return {
    show() { open = true; root.classList.add('show'); },
    hide() { open = false; root.classList.remove('show'); },
    isOpen: () => open,
    markCurrent(board, version) {
      for (const [b, card] of cards) card.setCurrent(b === board ? version : null);
    },
  };
}
