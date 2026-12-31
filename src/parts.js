/* parts.js — the searchable parts list in the side panel. */

const $ = (id) => document.getElementById(id);

// designator prefixes → heading, in display order
const GROUPS = [
  ['Chips', /^(U|IC)\d/i],
  ['Connectors', /^(CN|CON|J|JP|P|H|FPC|USB|HDMI)\d/i],
  ['Switches', /^(SW|S|K|BTN|KEY)\d/i],
  ['Transistors', /^Q\d/i],
  ['Diodes and LEDs', /^(D|LED|ZD|TVS)\d/i],
  ['Crystals', /^(X|Y)\d/i],
  ['Inductors', /^(L|FB)\d/i],
  ['Capacitors', /^C\d/i],
  ['Resistors', /^(R|RN|RP)\d/i],
  ['Other', /./],
];
const nameOf = (comp) => comp.ref || comp.name || '?';

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

/** `onPick(comp)` runs when a part is chosen. */
export function createPartList({ onPick }) {
  const list = $('part-list'), search = $('part-search'), empty = $('part-empty');
  let rows = new Map();          // comp → { row, text }

  function filter() {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    for (const { row, text } of rows.values()) row.hidden = !words.every((w) => text.includes(w));
    let any = false;
    for (const group of list.children) {
      const shown = group.querySelectorAll('button:not([hidden])').length;
      group.hidden = !shown;
      group.querySelector('h3 span').textContent = shown;
      any ||= shown > 0;
    }
    empty.hidden = any;
  }
  search.addEventListener('input', filter);

  // arrow keys move through the list, starting from the search box
  $('tab-parts').addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (e.key === 'Enter' && e.target === search) list.querySelector('section:not([hidden]) button:not([hidden])')?.click();
    if (!step) return;
    e.preventDefault();
    const stops = [search, ...list.querySelectorAll('section:not([hidden]) button:not([hidden])')];
    stops[stops.indexOf(e.target) + step]?.focus();
  });

  return {
    setParts(components) {
      rows = new Map();
      search.value = '';
      const sorted = [...components].sort((a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true }));
      const groups = new Map(GROUPS.map(([title]) => [title, []]));
      for (const comp of sorted) groups.get(GROUPS.find(([, re]) => re.test(nameOf(comp)))[0]).push(comp);
      list.replaceChildren(...[...groups].filter(([, comps]) => comps.length).map(([title, comps]) => {
        const section = el('section');
        const heading = el('h3', '', title + ' ');
        heading.append(el('span'));
        section.append(heading, ...comps.map((comp) => {
          const row = el('button');
          row.append(el('b', '', nameOf(comp)), el('span', '', comp.value || ''));
          if (comp.side === 'bottom') row.append(el('small', '', 'Back'));
          row.title = [comp.value, comp.name].filter(Boolean).join('\n');
          row.addEventListener('click', () => onPick(comp));
          const text = [nameOf(comp), comp.value, comp.name, comp.mpn, comp.lcsc].filter(Boolean).join(' ').toLowerCase();
          rows.set(comp, { row, text });
          return row;
        }));
        return section;
      }));
      filter();
    },
    /** Mark the part selected in the viewer (null for none). */
    setCurrent(comp) {
      list.querySelector('[aria-current]')?.removeAttribute('aria-current');
      const row = rows.get(comp)?.row;
      if (!row) return;
      row.setAttribute('aria-current', 'true');
      row.scrollIntoView({ block: 'nearest' });
    },
  };
}
