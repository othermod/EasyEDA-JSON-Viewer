/* One-off: adds othermod's support, GitHub and shop links to boards.json.
 * Run from the repo folder:  node add-links.mjs
 * Also removes the "Project page" links that only open the home page.
 * Other links that are already set are left alone. */
import fs from 'node:fs';

const catalog = JSON.parse(fs.readFileSync('boards.json', 'utf8'));
const STORE = {
  'pspi-6': 'https://othermod.com/product/pspi-6-board/',
  'pspi-6-cm4-carrier': 'https://othermod.com/product/pspi-6-compute-module-4-carrier/',
  'pspi-6-headphone': 'https://othermod.com/product/pspi-6-headphone-board/',
};
catalog.project ??= {};
catalog.project.support ??= 'https://linktr.ee/othermod';
catalog.project.links ??= [{ label: 'GitHub', url: 'https://github.com/othermod' }];
for (const board of catalog.boards) {
  if (STORE[board.id]) board.store ??= STORE[board.id];
  // "Project page" only opened the home page; Buy goes to the product page
  if (/^https?:\/\/(www\.)?othermod\.com\/?$/.test(board.link || '')) delete board.link;
}
fs.writeFileSync('boards.json', JSON.stringify(catalog, null, 2) + '\n');
console.log('boards.json: links added');
