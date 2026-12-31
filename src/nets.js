/* nets.js — the nets list in the side panel. */
import { createList, el } from './list.js?v=82';

/** `onPick(name)` runs when a net is chosen. */
export function createNetList(onPick) {
  const list = createList('net', onPick);
  return {
    setNets: (names) => list.setItems(names, (name) => ({ name, cells: [el('b', '', name)], text: name, title: name })),
    setCurrent: list.setCurrent,
  };
}
