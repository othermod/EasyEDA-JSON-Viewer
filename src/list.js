/* list.js — a searchable, alphabetical list in the side panel (parts, nets). */

const $ = (id) => document.getElementById(id);

export function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

/** Drives the elements #tab-<id>s, #<id>-search, #<id>-list, #<id>-empty and
 *  #<id>-count. `onPick(item)` runs when a row is chosen. */
export function createList(id, onPick) {
  const list = $(id + '-list'), search = $(id + '-search'), empty = $(id + '-empty');
  const visibleRows = () => [...list.querySelectorAll('button:not([hidden])')];
  let rows = new Map();          // item → { row, text }

  function filter() {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    for (const { row, text } of rows.values()) row.hidden = !words.every((w) => text.includes(w));
    empty.hidden = visibleRows().length > 0;
  }
  search.addEventListener('input', filter);

  // arrow keys move through the list, starting from the search box
  $(`tab-${id}s`).addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target === search) visibleRows()[0]?.click();
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const stops = [search, ...visibleRows()];
    stops[stops.indexOf(e.target) + step]?.focus();
  });

  return {
    /** `items` are listed by name; `describe(item)`: { name, cells, text, title }
     *  with the row's elements, the text to search and the tooltip. */
    setItems(items, describe) {
      const described = items.map((item) => ({ item, ...describe(item) }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      rows = new Map();
      search.value = '';
      list.replaceChildren(...described.map(({ item, cells, text, title }) => {
        const row = el('button');
        row.append(...cells);
        row.title = title;
        row.addEventListener('click', () => onPick(item));
        rows.set(item, { row, text: text.toLowerCase() });
        return row;
      }));
      $(id + '-count').textContent = rows.size;
      filter();
    },
    /** Mark the item selected in the viewer (null for none). */
    setCurrent(item) {
      list.querySelector('[aria-current]')?.removeAttribute('aria-current');
      const row = rows.get(item)?.row;
      if (!row) return;
      row.setAttribute('aria-current', 'true');
      // bring it to the middle, unless it is already in view
      const r = row.getBoundingClientRect(), box = list.getBoundingClientRect();
      if (r.top < box.top || r.bottom > box.bottom) row.scrollIntoView({ block: 'center' });
    },
  };
}
