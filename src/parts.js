/* parts.js — the parts list in the side panel. */
import { createList, el } from './list.js?v=80';

function describe(comp) {
  const name = comp.ref || comp.name || '?';
  const cells = [el('b', '', name), el('span', '', comp.value || '')];
  if (comp.side === 'bottom') cells.push(el('small', '', 'Back'));
  return {
    name,
    cells,
    text: [name, comp.value, comp.name, comp.mpn, comp.lcsc].filter(Boolean).join(' '),
    title: [comp.value, comp.name].filter(Boolean).join('\n'),
  };
}

/** `onPick(comp)` runs when a part is chosen. */
export function createPartList(onPick) {
  const list = createList('part', onPick);
  return {
    setParts: (components) => list.setItems(components, describe),
    setCurrent: list.setCurrent,
  };
}
