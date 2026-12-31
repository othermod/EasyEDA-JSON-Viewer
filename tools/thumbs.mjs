/* thumbs.mjs — render the gallery card images ahead of time.
 *
 * Loads each board from boards.json in headless Chromium (Playwright), calls
 * the viewer's own exportThumbs() and writes thumbs/<id>-<version>-iso.webp and
 * -top.webp for every version (1600 × 1000, transparent background), then refreshes
 * boards.json the same way catalog.mjs does. Run it after adding or changing
 * a board, or after any change to the 3D look:
 *
 *   node tools/thumbs.mjs                       # every board
 *   node tools/thumbs.mjs --only pspi-6         # just these (repeatable)
 *   node tools/thumbs.mjs --url http://127.0.0.1:8017   # use a running server
 *
 * Setup (once per machine):
 *   npm install && npx playwright install chromium
 *
 * The same images can be exported by hand: load a board in the viewer and
 * press T.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const THUMBS_DIR = path.join(ROOT, 'thumbs');
const args = process.argv.slice(2);
const argValue = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const only = [];
for (let i = 0; i < args.length; i++) if (args[i] === '--only' && args[i + 1]) only.push(args[++i]);
const externalUrl = argValue('--url');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.glb': 'model/gltf-binary', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

/** Minimal static server for the repo root (no caching, ephemeral port). */
function startServer() {
  const server = http.createServer((req, res) => {
    let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('thumbs: playwright is not installed — run `npm install` (and `npx playwright install chromium` once).');
  process.exit(1);
}

const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'boards.json'), 'utf8'));
let boards = catalog.boards || [];
if (only.length) {
  boards = boards.filter(b => only.includes(b.id));
  const missing = only.filter(id => !boards.some(b => b.id === id));
  if (missing.length) console.warn(`no such board id in boards.json: ${missing.join(', ')}`);
}
if (!boards.length) { console.error('thumbs: nothing to do (boards.json has no boards' + (only.length ? ' matching --only' : '') + ')'); process.exit(1); }
const jobs = boards.flatMap((board) => (board.versions || [{ version: '', files: { pcb: board.file } }])
  .filter((v) => v.files.pcb).map((v) => ({ board, version: v.version })));
fs.mkdirSync(THUMBS_DIR, { recursive: true });

const { server, url } = externalUrl ? { server: null, url: externalUrl.replace(/\/$/, '') } : await startServer();
const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
let failed = 0;
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.warn(`  page error: ${e.message}`));
  for (const { board, version } of jobs) {
    process.stdout.write(`${board.id} ${version} … `);
    try {
      await page.goto(`${url}/?${new URLSearchParams({ board: board.id, version })}`, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__viewer?.api && !document.getElementById('loading')?.classList.contains('show'), null, { timeout: 120000 });
      await page.waitForTimeout(300);
      const res = await page.evaluate(() => window.__viewer.exportThumbs({ download: false }));
      if (!res) throw new Error('exportThumbs returned nothing');
      const written = [];
      for (const [name, img] of Object.entries(res.images)) {
        const m = /^data:image\/(\w+);base64,(.*)$/s.exec(img.url);
        if (!m) throw new Error(`unexpected ${name} image payload`);
        const buf = Buffer.from(m[2], 'base64');
        const file = path.join(THUMBS_DIR, `${res.id}-${name}.${m[1]}`);
        fs.writeFileSync(file, buf);
        written.push(toWebP(file, m[1]));
      }
      console.log(written.join(', '));
    } catch (e) {
      failed++;
      console.log(`FAILED — ${e.message}`);
    }
  }
} finally {
  await browser.close();
  server?.close();
}

/** Playwright's Chromium encodes WebP; a browser that cannot yields PNG, which
 *  is converted here when Pillow is available. Returns the file name written. */
function toWebP(file, ext) {
  if (ext === 'webp') return path.basename(file);
  const out = file.replace(/\.png$/, '.webp');
  const r = spawnSync('python3', ['-c', 'import sys; from PIL import Image; Image.open(sys.argv[1]).save(sys.argv[2], "WEBP", quality=92, method=6)', file, out], { stdio: 'ignore' });
  if (r.status === 0) { fs.unlinkSync(file); return path.basename(out) + ' (png → webp)'; }
  console.warn(`\n  kept PNG (no Pillow to convert): ${path.basename(file)} — board.json expects .webp, convert it by hand`);
  return path.basename(file);
}

if (failed) { console.error(`\nthumbs: ${failed} of ${jobs.length} failed`); process.exit(1); }
await import('./catalog.mjs');   // link the new images into boards.json
