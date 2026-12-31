/* menus.js — dropdown menus shared by the gallery and the viewer. */

const menus = [];
export const openMenu = () => menus.find((m) => m.isOpen());

/** Dropdown: `btn` toggles `menu`; it closes on a choice, an outside click or Esc. */
export function wireMenu(btn, menu) {
  const set = (open) => { menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); };
  btn.addEventListener('click', () => {
    const open = menu.hidden;
    openMenu()?.close();
    set(open);
    if (open) menu.scrollIntoView({ block: 'nearest' });
  });
  menu.addEventListener('click', () => set(false));
  document.addEventListener('pointerdown', (e) => { if (!menu.contains(e.target) && !btn.contains(e.target)) set(false); });
  menus.push({ isOpen: () => !menu.hidden, close: () => set(false), focus: () => btn.focus() });
}

const FILE_KINDS = [['schematic', 'Schematic'], ['pcb', 'PCB']];

function menuLink(label, note, props) {
  const a = Object.assign(document.createElement('a'), props);
  const small = document.createElement('small');
  small.textContent = note;
  a.append(label, small);
  return a;
}

/** Fill `menu` with one version's files: the JSON sources to download, then
 *  its GitHub folder with the production files. */
export function fillFilesMenu(menu, board, version) {
  const links = [];
  for (const [kind, label] of FILE_KINDS) {
    const href = version.files[kind];
    if (href) links.push(menuLink(label, 'JSON', { href, download: [board.id, version.version, kind].filter(Boolean).join('_') + '.json' }));
  }
  if (version.github) {
    links.push(menuLink('Gerber, BOM, pick and place', 'GitHub', { href: version.github, target: '_blank', rel: 'noreferrer' }));
  }
  menu.replaceChildren(...links);
  return links.length;
}
