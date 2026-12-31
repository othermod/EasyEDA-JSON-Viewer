/* bump.mjs — bump the development cache-busting version.
 *
 * Every reference to an app module carries the same ?v=N: index.html loads
 * src/main.js?v=N, and the modules import each other as ./x.js?v=N. After
 * editing anything in src/, run  npm run bump  so a browser cannot keep
 * serving the old module from its cache. The local server (serve.py) also
 * sends Cache-Control: no-store, and the deployment replaces N with a content
 * hash, so this is only a convenience.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['index.html', 'src/main.js', 'src/build.js', 'src/parser.js', 'src/geom.js', 'src/gallery.js',
  'src/parts.js', 'src/nets.js'];

const versions = new Set();
for (const rel of FILES) {
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const m of text.matchAll(/\?v=(\d+)/g)) versions.add(Number(m[1]));
}
if (versions.size > 1) {
  console.error('inconsistent ?v= versions found:', [...versions].join(', '), '— fix by hand');
  process.exit(1);
}
const current = versions.size ? [...versions][0] : 0;
const next = current + 1;
let touched = 0;
for (const rel of FILES) {
  const file = path.join(ROOT, rel);
  const text = fs.readFileSync(file, 'utf8');
  const out = text.replace(/\?v=\d+/g, '?v=' + next);
  if (out !== text) { fs.writeFileSync(file, out); touched++; }
}
console.log(`?v=${current} → ?v=${next} in ${touched} files`);
