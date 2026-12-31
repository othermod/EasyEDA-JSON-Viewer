/* nets.js — the nets list in the side panel. */
import { createList, el } from './list.js?v=76';

/** `onPick(name)` runs when a net is chosen. */
export function createNetList(onPick) {
  const list = createList('net', onPick);
  return {
    /** `summary`: net name → { pads, … } */
    setNets: (summary) => list.setItems(Object.keys(summary), (name) => {
      const pads = summary[name].pads;
      return {
        name,
        cells: [el('b', '', name), el('small', '', pads + (pads === 1 ? ' pad' : ' pads'))],
        text: name,
        title: name,
      };
    }),
    setCurrent: list.setCurrent,
  };
}
