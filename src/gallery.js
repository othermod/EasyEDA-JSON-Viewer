/* gallery.js — the board picker.
 *
 * boards.json (next to index.html) lists the boards a site publishes:
 *
 *   {
 *     "project": { "name": "…", "heading": "…", "description": "…" },
 *     "boards": [
 *       {
 *         "id": "pspi-6",                       // URL: ?board=pspi-6
 *         "file": "boards/PCB_1.6_2026-12-22.json",
 *         "title": "PSPi 6", "subtitle": "Main board · PCB 1.6",
 *         "description": "…",                  // one or two sentences
 *         "thumb": "thumbs/pspi-6-iso.webp",    // 3D render shown on the card
 *         "thumbAlt": "thumbs/pspi-6-top.webp", // top view shown on hover
 *         "tags": ["…"], "stats": { … }, "link": "https://…"
 *       }
 *     ]
 *   }
 *
 * tools/catalog.mjs creates and refreshes entries + stats; the card images are
 * exported from the viewer itself (press T). Without a catalogue the viewer
 * skips the gallery and behaves as a plain file viewer.
 */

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
    return c;
  } catch {
    return null;
  }
}

/* Stand-in for a board that has no card image yet: a plain board outline. */
const PLACEHOLDER = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200" aria-hidden="true">',
  '<path d="M40 30h190l50 40v100H40z" fill="#124a30" stroke="#2a8a57" stroke-width="2"/>',
  '<rect x="70" y="60" width="70" height="60" rx="3" fill="#1b1d22"/>',
  '<g fill="#d9b45f"><rect x="62" y="64" width="6" height="8"/><rect x="62" y="78" width="6" height="8"/><rect x="62" y="92" width="6" height="8"/><rect x="62" y="106" width="6" height="8"/><rect x="142" y="64" width="6" height="8"/><rect x="142" y="78" width="6" height="8"/><rect x="142" y="92" width="6" height="8"/><rect x="142" y="106" width="6" height="8"/></g>',
  '<circle cx="250" cy="60" r="9" fill="#d9b45f"/><circle cx="250" cy="60" r="4" fill="#124a30"/>',
  '<path d="M70 150h60M160 150h60M220 150h40" stroke="#2a8a57" stroke-width="2"/>',
  '</svg>',
].join('');

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function image(src, alt) {
  if (!src) return null;
  const im = new Image();
  im.src = src;
  // decorative: the card's own text names the board
  im.alt = '';
  im.setAttribute('aria-hidden', 'true');
  im.title = alt;
  im.decoding = 'async';
  im.draggable = false;
  return im;
}

function chipsFor(board) {
  const s = board.stats || {};
  const out = [];
  if (s.size) out.push(s.size);
  if (s.parts != null) out.push(s.parts + (s.parts === 1 ? ' part' : ' parts'));
  if (s.layers != null) out.push(s.layers + '-layer');
  for (const t of board.tags || []) out.push(t);
  return out;
}

/** Build the gallery DOM inside #gallery (see index.html). Returns the
 *  controller used by main.js: show(), hide(), markCurrent(id), isOpen(). */
export function createGallery({ catalog, onOpen, onFile }) {
  const root = $('gallery');
  const project = catalog.project || {};
  $('g-project').textContent = project.name || 'PCB Viewer';
  $('g-heading').textContent = project.heading || 'Explore the boards';
  $('g-desc').textContent = project.description || 'Interactive 3D views of the project’s PCBs — every trace, part and net, right in your browser.';
  if (project.url) {
    const brand = $('g-brand');
    brand.href = project.url;
    brand.title = project.name;
  }

  const grid = $('g-grid');
  grid.textContent = '';
  const cards = new Map();
  catalog.boards.forEach((board, i) => {
    const card = el('a', 'g-card');
    card.href = '?board=' + encodeURIComponent(board.id);
    card.dataset.id = board.id;
    card.style.setProperty('--i', String(i));

    const thumb = el('div', 'g-thumb');
    const iso = image(board.thumb, (board.title || board.id) + ' — 3D view');
    const alt = image(board.thumbAlt, (board.title || board.id) + ' — top view');
    if (iso) { iso.className = 'iso'; thumb.appendChild(iso); }
    if (alt) { alt.className = 'alt'; thumb.appendChild(alt); }
    if (!iso) thumb.appendChild(el('div', 'g-placeholder')).innerHTML = PLACEHOLDER;

    const body = el('div', 'g-body');
    const title = el('div', 'g-title');
    title.appendChild(el('span', 'g-title-main', board.title || board.id));
    if (board.subtitle) title.appendChild(el('span', 'g-sub', board.subtitle));
    body.appendChild(title);
    if (board.description) body.appendChild(el('p', 'g-desc', board.description));
    const chips = el('div', 'g-chips');
    for (const c of chipsFor(board)) chips.appendChild(el('span', 'g-chip', c));
    body.appendChild(chips);
    if (board.link) {
      const more = el('a', 'g-link', 'Project page ↗');
      more.href = board.link;
      more.target = '_blank';
      more.rel = 'noreferrer';
      more.addEventListener('click', (e) => e.stopPropagation());
      chips.appendChild(more);
    }

    const cta = el('span', 'g-cta', 'View board');
    card.append(thumb, body, cta);

    // Plain links keep working (middle click, open in new tab); a normal
    // click stays in the single-page app
    card.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      onOpen(board, { push: true });
    });
    cards.set(board.id, card);
    grid.appendChild(card);
  });

  const openBtn = $('g-open');
  if (openBtn && onFile && !openBtn.dataset.wired) {
    openBtn.dataset.wired = '1';
    openBtn.addEventListener('click', onFile);
  }

  let open = false;
  return {
    /** @param {{over?: boolean}} opts  `over` = shown on top of a loaded board */
    show(opts = {}) {
      open = true;
      root.classList.toggle('over', !!opts.over);
      root.classList.add('show');
    },
    hide() {
      open = false;
      root.classList.remove('show');
    },
    isOpen: () => open,
    markCurrent(id) {
      for (const [bid, card] of cards) {
        const cur = bid === id;
        card.classList.toggle('current', cur);
        card.querySelector('.g-cta').textContent = cur ? 'Viewing' : 'View board';
      }
    },
  };
}
