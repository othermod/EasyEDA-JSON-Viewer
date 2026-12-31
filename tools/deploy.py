#!/usr/bin/env python3
"""deploy.py — stage the viewer into .build/ and publish that directory.

What goes to the site is a self-contained copy of what the boards need, with
content-hashed URLs so a browser can never pair new HTML with old code:

  .build/
    index.html              import map and module entry carry hashes
    src/*.js                relative imports carry hashes
    vendor/three-<hash>/    only the modules actually imported
    vendor/fonts/           the interface font
    assets/                 logo and other static images used by the page
    boards.json, boards/    catalogue entries point at hashed URLs
    thumbs/                 card images referenced by the catalogue
    models3d/               manifest (ok models with a file) + those GLBs
    og-cover.jpg            link-preview image (needs Pillow)
    .htaccess               cache headers and MIME types, this directory only
    _deployed.json          files + hashes this deploy put on the server

Everything is uploaded into ONE remote directory (deploy.json → remote_dir),
never above it. Nothing outside it is read, written or deleted. Files are
deleted only with --prune, and only files a previous deploy listed in
_deployed.json.

Usage:
  python3 tools/deploy.py --stage      build .build/ only (try it locally)
  python3 tools/deploy.py --dry-run    stage and show the upload plan
  python3 tools/deploy.py              upload what changed, then verify live
  python3 tools/deploy.py --prune      also delete files the site no longer needs
  python3 tools/deploy.py --verify     check the live site against a fresh stage

Copy deploy.example.json to deploy.json and fill it in. The FTP password comes
from ~/.netrc (machine <host>) or $FTP_PASSWORD; it is never printed.
"""
import argparse
import ftplib
import hashlib
import io
import json
import netrc
import os
import posixpath
import re
import shutil
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / '.build'
CONFIG_FILE = ROOT / 'deploy.json'
DEPLOYED = '_deployed.json'
HTACCESS = '.htaccess'
STAGE_INFO = '.stage.json'          # .build/ only: what a verification needs
IMMUTABLE = 'public, max-age=31536000, immutable'
# never a deployment target, whatever deploy.json says
DENIED_SEGMENTS = {'wp-admin', 'wp-content', 'wp-includes', 'wp-json', 'wp-login.php',
                   'store', 'cgi-bin', '.well-known'}
UA = 'pcb-viewer-deploy/1.0 (+tools/deploy.py)'

HTACCESS_FULL = """\
# EasyEDA PCB Viewer — static site in this directory only.
# Written by tools/deploy.py: cache headers and MIME types, nothing else. Safe to delete.
DirectoryIndex index.html
Options -Indexes

<IfModule mod_mime.c>
  AddType text/javascript .js
  AddType image/webp .webp
  AddType model/gltf-binary .glb
  AddType font/woff2 .woff2
</IfModule>

<IfModule mod_headers.c>
  <FilesMatch "\\.(html|json)$">
    Header set Cache-Control "no-cache"
  </FilesMatch>
  <FilesMatch "\\.(js|webp|jpg|png|svg|glb|woff2)$">
    Header set Cache-Control "public, max-age=31536000, immutable"
  </FilesMatch>
</IfModule>
"""
# for hosts that reject some of the directives above
HTACCESS_MINIMAL = """\
# EasyEDA PCB Viewer — static site in this directory only.
# Written by tools/deploy.py. Safe to delete.
DirectoryIndex index.html
"""


def warn(msg):
    print('  warning: ' + msg, file=sys.stderr)


def die(msg):
    sys.exit('deploy: ' + msg)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def short(data):
    return sha(data)[:12]


def read(rel):
    return (ROOT / rel).read_bytes()


# ---------------------------------------------------------------- imports

STATIC_IMPORT = re.compile(r"""(?:^|[;\n}])\s*(?:import|export)\s+[\w*\s{},$]*?\s*from\s*(['"])([^'"\n]+)\1""", re.M)
BARE_IMPORT = re.compile(r"""(?:^|[;\n])\s*import\s*(['"])([^'"\n]+)\1""", re.M)
DYNAMIC_IMPORT = re.compile(r"""import\(\s*(['"])([^'"\n]+)\1\s*\)""")
RELATIVE_JS = re.compile(r"""(from\s*)(['"])(\.{1,2}/[^'"\n]+?\.js)(?:\?v=[^'"\n]*)?\2""")


def imports_of(text):
    for rx in (STATIC_IMPORT, BARE_IMPORT, DYNAMIC_IMPORT):
        for m in rx.finditer(text):
            yield m.group(2)


def resolve_import(spec, importer):
    """Module specifier → path relative to the repo root, or None for bare
    specifiers the import map does not cover (node: builtins and the like)."""
    path = spec.split('?')[0]
    if path == 'three':
        return 'vendor/three/three.module.js'
    if path.startswith('three/addons/'):
        return 'vendor/three/jsm/' + path[len('three/addons/'):]
    if path.startswith('.'):
        return posixpath.normpath(posixpath.join(posixpath.dirname(importer), path))
    return None


def vendor_closure(sources):
    """Vendor files reachable from the given source texts through 'three' and
    'three/addons/' specifiers, following relative imports inside vendor."""
    seen, stack = set(), []
    for rel, text in sources.items():
        for spec in imports_of(text):
            r = resolve_import(spec, rel)
            if r and r.startswith('vendor/'):
                stack.append(r)
    while stack:
        v = stack.pop()
        if v in seen:
            continue
        if not (ROOT / v).is_file():
            warn(f'imported but missing: {v}')
            continue
        seen.add(v)
        for spec in imports_of((ROOT / v).read_text(encoding='utf-8')):
            r = resolve_import(spec, v)
            if r and r.startswith('vendor/'):
                stack.append(r)
    return seen


# ---------------------------------------------------------------- staging

def escape(s):
    return str(s).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;')


def cover_font(size, weight):
    """The interface font, or a system one when Pillow cannot read it."""
    from PIL import ImageFont
    try:
        font = ImageFont.truetype(str(ROOT / 'vendor/fonts/open-sans.woff2'), size)
        font.set_variation_by_axes([weight])
        return font
    except (OSError, NotImplementedError):
        pass
    for path in ('DejaVuSans-Bold.ttf', 'LiberationSans-Bold.ttf', 'Arialbd.ttf', 'Helvetica.ttc'):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return None


def og_cover(thumb, project):
    """1200 × 630 link-preview image: a board's 3D render under the site name,
    in the viewer's own colours. Needs Pillow; returns JPEG bytes or None."""
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        warn('Pillow not installed — no og-cover.jpg (pip install Pillow)')
        return None
    W, H, MARGIN, TOP = 1200, 630, 60, 160
    img = Image.new('RGB', (W, H), '#1a1c1f')

    board = Image.open(io.BytesIO(thumb)).convert('RGBA')
    board = board.crop(board.getchannel('A').getbbox())   # drop the empty border
    scale = min((W - 2 * MARGIN) / board.width, (H - TOP - 30) / board.height)
    board = board.resize((round(board.width * scale), round(board.height * scale)), Image.LANCZOS)
    img.paste(board, ((W - board.width) // 2, TOP + (H - TOP - 30 - board.height) // 2), board)

    draw = ImageDraw.Draw(img)
    for y, size, weight, colour, text in ((36, 52, 700, '#eceded', project.get('name') or 'PCB Viewer'),
                                          (106, 26, 400, '#a3a7ad', project.get('description') or '')):
        font = cover_font(size, weight)
        if font and draw.textlength(text, font=font) <= W - 2 * MARGIN:
            draw.text((MARGIN, y), text, font=font, fill=colour)

    out = io.BytesIO()
    img.save(out, 'JPEG', quality=90, optimize=True, progressive=True)
    return out.getvalue()


def inject_meta(html, cfg, project, og_image):
    """Static title, description and link-preview tags. index.html carries
    generic ones for local use; the running app sets the title per board."""
    name = cfg.get('title') or (f"{project['name']} · PCB Viewer" if project.get('name') else 'EasyEDA PCB Viewer')
    desc = cfg.get('description') or project.get('description') or \
        'Interactive 3D views of EasyEDA Standard PCB files: every trace, part and net, right in your browser.'
    url = cfg.get('url', '').rstrip('/')
    site = project.get('name') or 'PCB Viewer'

    # drop the generic tags so nothing is duplicated
    html = re.sub(r'<title>[^<]*</title>\n?', '', html)
    html = re.sub(r'<meta (?:name="description"|property="og:[^"]+"|name="twitter:[^"]+")[^>]*>\n?', '', html)
    html = re.sub(r'<link rel="canonical"[^>]*>\n?', '', html)

    block = [
        f'<title>{escape(name)}</title>',
        f'<meta name="description" content="{escape(desc)}">',
        '<meta property="og:type" content="website">',
        f'<meta property="og:site_name" content="{escape(site)}">',
        f'<meta property="og:title" content="{escape(name)}">',
        f'<meta property="og:description" content="{escape(desc)}">',
    ]
    if url:
        block += [f'<meta property="og:url" content="{escape(url)}/">',
                  f'<link rel="canonical" href="{escape(url)}/">']
    if og_image:
        image = f'{url}/og-cover.jpg'
        block += [f'<meta property="og:image" content="{escape(image)}">',
                  '<meta property="og:image:width" content="1200">',
                  '<meta property="og:image:height" content="630">',
                  f'<meta property="og:image:alt" content="{escape(name)}">',
                  '<meta name="twitter:card" content="summary_large_image">',
                  f'<meta name="twitter:title" content="{escape(name)}">',
                  f'<meta name="twitter:description" content="{escape(desc)}">',
                  f'<meta name="twitter:image" content="{escape(image)}">']
    out = html.replace('<head>\n', '<head>\n' + '\n'.join(block) + '\n', 1)
    if out == html:
        die('index.html: could not find <head> to inject the meta tags into')
    return out


def stage(cfg):
    """Build the file set. Returns (files, info)."""
    files = {}

    def put(rel, data):
        rel = posixpath.normpath(rel)
        if rel.startswith('/') or rel.startswith('..'):
            die(f'refusing to stage {rel}')
        files[rel] = data
        return short(data)

    if not (ROOT / 'boards.json').is_file():
        die('boards.json missing — run `node tools/catalog.mjs` first')
    catalog = json.loads(read('boards.json'))
    project = catalog.get('project', {})

    # board files, downloads + card images, referenced by hash
    for board in catalog.get('boards', []):
        if not board.get('versions'):
            die(f"boards.json: board {board.get('id')!r} has no versions — run `node tools/catalog.mjs` first")
        for version in board['versions']:
            for kind, f in version['files'].items():
                if not (ROOT / f).is_file():
                    die(f"boards.json: board {board.get('id')!r} has no file {f!r}")
                version['files'][kind] = f'{f}?v={put(f, read(f))}'
            for key in ('thumb', 'thumbAlt'):
                if version.get(key) and (ROOT / version[key]).is_file():
                    version[key] = f"{version[key]}?v={put(version[key], read(version[key]))}"
    catalog_rev = put('boards.json', (json.dumps(catalog, indent=2, ensure_ascii=False) + '\n').encode())

    # 3D models: every entry the viewer could use, each versioned by its own hash
    manifest_path = ROOT / 'models3d' / 'manifest.json'
    manifest = json.loads(manifest_path.read_bytes()) if manifest_path.is_file() else {}
    staged, revs = {'_rev': ''}, []
    for code, entry in manifest.items():
        if code.startswith('_') or not isinstance(entry, dict) or entry.get('status') != 'ok' or not entry.get('file'):
            continue
        src = 'models3d/' + entry['file']
        if not (ROOT / src).is_file():
            warn(f'model {src} is in the manifest but missing — skipped')
            continue
        e = {k: entry[k] for k in ('file', 'format', 'bbox_mm', 'up_axis', 'scale', 'seat_z', 'status', 'part', 'bytes', 'lcsc')
             if k in entry}
        e['rev'] = put(src, read(src))
        staged[code] = e
        revs.append(f"{e['file']}:{e['rev']}")
    staged['_rev'] = short('\n'.join(sorted(revs)).encode())
    manifest_rev = put('models3d/manifest.json', (json.dumps(staged, indent=1) + '\n').encode())

    # the app: each module's ?v= becomes the hash of the module it imports
    src = {p.relative_to(ROOT).as_posix(): p.read_text(encoding='utf-8') for p in sorted((ROOT / 'src').glob('*.js'))}
    hooks = {'src/build.js': ('MANIFEST_REV', manifest_rev), 'src/gallery.js': ('CATALOG_REV', catalog_rev)}
    done, pending = {}, dict(src)
    while pending:
        progressed = False
        for rel, text in list(pending.items()):
            deps = [r for r in (resolve_import(s, rel) for s in imports_of(text)) if r in pending and r != rel]
            if deps:
                continue
            if rel in hooks:
                name, value = hooks[rel]
                text, n = re.subn(rf"const {name} = '[^']*';", f"const {name} = '{value}';", text)
                if n != 1:
                    die(f"{rel}: expected exactly one `const {name} = '';` to fill in")

            def rehash(m):   # ./geom.js?v=12 → ./geom.js?v=<hash of geom.js>
                target = resolve_import(m.group(3), rel)
                return m.group(0) if target not in done else f'{m.group(1)}{m.group(2)}{m.group(3)}?v={done[target]}{m.group(2)}'
            text = RELATIVE_JS.sub(rehash, text)
            done[rel] = put(rel, text.encode())
            del pending[rel]
            progressed = True
        if not progressed:
            die(f'circular or missing imports among: {", ".join(sorted(pending))}')
    if 'src/main.js' not in done:
        die('src/main.js missing')

    # vendor: only what is imported, under a directory named after its content
    closure = vendor_closure({rel: files[rel].decode() for rel in done})
    vendor_dir = 'vendor/three-' + short(''.join(sorted(sha(read(v)) for v in closure)).encode())
    for v in sorted(closure):
        put(f'{vendor_dir}/{v[len("vendor/three/"):]}', read(v))

    # index.html: font, logo and other static assets, import map + entry module + site meta
    html = read('index.html').decode('utf-8')
    font = 'vendor/fonts/open-sans.woff2'
    html = html.replace(f'./{font}', f'./{font}?v={put(font, read(font))}')
    assets_dir = ROOT / 'assets'
    if assets_dir.is_dir():
        for p in sorted(assets_dir.iterdir()):
            if not p.is_file() or p.name.startswith('.'):
                continue
            rel = p.relative_to(ROOT).as_posix()
            html = html.replace(f'./{rel}', f'./{rel}?v={put(rel, read(rel))}')
    html, n = re.subn(r'(<script type="module" src=")\./src/main\.js(?:\?v=[^"]*)?(")',
                      rf'\g<1>./src/main.js?v={done["src/main.js"]}\g<2>', html)
    if n != 1:
        die('index.html: module entry <script src="./src/main.js…"> not found')
    for old, new in (('"./vendor/three/three.module.js"', f'"./{vendor_dir}/three.module.js"'),
                     ('"./vendor/three/jsm/"', f'"./{vendor_dir}/jsm/"')):
        if old not in html:
            die(f'index.html: import map entry {old} not found')
        html = html.replace(old, new)
    og_image = None
    first = next((v['thumb'].split('?')[0] for b in catalog.get('boards', []) for v in b['versions'] if v.get('thumb')), None)
    if cfg.get('url') and first:
        og_image = og_cover(files[first], project)
        if og_image:
            put('og-cover.jpg', og_image)
    put('index.html', inject_meta(html, cfg, project, og_image).encode())
    put(HTACCESS, HTACCESS_FULL.encode())

    info = {
        'url': cfg.get('url', '').rstrip('/') + '/',
        'main': done['src/main.js'],
        'vendor_dir': vendor_dir,
        'vendor_files': len(closure),
        'catalog_rev': catalog_rev,
        'manifest_rev': manifest_rev,
    }
    return files, info


def write_build(files, info):
    shutil.rmtree(BUILD, ignore_errors=True)
    for rel, data in files.items():
        p = BUILD / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    (BUILD / STAGE_INFO).write_text(json.dumps(info, indent=1) + '\n')


# ---------------------------------------------------------------- ftp

def validate_remote_dir(cfg):
    parts = [p for p in cfg.get('remote_dir', '').split('/') if p and p not in ('.', '..')]
    remote = '/' + '/'.join(parts)          # exactly one leading slash, no trailing one
    if 'public_html' not in parts or parts[-1] == 'public_html':
        die('deploy.json: remote_dir must be a directory *below* the web root, e.g. '
            '"/domains/example.com/public_html/pcb" — never the web root itself')
    below = parts[parts.index('public_html') + 1:]
    if any(p in DENIED_SEGMENTS for p in parts):
        die(f'deploy.json: remote_dir {remote!r} is not allowed')
    if len(below) > 1:
        warn(f'remote_dir is {len(below)} levels below the web root')
    cfg['remote_dir'] = remote
    return remote


def credentials(host):
    login = os.environ.get('FTP_USER')
    pw = os.environ.get('FTP_PASSWORD')
    if not (login and pw):
        try:
            auth = netrc.netrc(os.path.expanduser('~/.netrc')).authenticators(host)
        except (FileNotFoundError, netrc.NetrcParseError) as e:
            die(f'no credentials for {host}: {e}; set FTP_USER/FTP_PASSWORD or add to ~/.netrc')
        if auth:
            login, pw = login or auth[0], pw or auth[2]
    if not (login and pw):
        die(f'no credentials for {host} — add a "machine {host}" line to ~/.netrc or set FTP_USER/FTP_PASSWORD')
    return login, pw


def connect(cfg):
    host = cfg['host']
    login, pw = credentials(host)
    connect_host = cfg.get('connect_host', host)
    ftp = ftplib.FTP_TLS(context=ssl.create_default_context(), timeout=180)
    ftp.connect(connect_host, int(cfg.get('port', 21)))
    # the certificate is checked against a name it was issued for
    ftp.host = cfg.get('tls_host', connect_host)
    ftp.auth()
    ftp.login(login, pw)
    ftp.prot_p()                       # encrypted data connections too
    ftp.set_pasv(True)
    ftp.sendcmd('TYPE I')              # binary mode, so SIZE works
    return ftp


def remote_path(base, rel):
    rel = posixpath.normpath(rel)
    if rel.startswith('/') or rel.startswith('..') or rel == '.':
        die(f'refusing path {rel!r}')
    return f'{base}/{rel}'


def exists(ftp, path):
    """True when the server really changes into `path` (the PWD it reports
    must match: some servers accept paths that do not exist)."""
    try:
        ftp.cwd(path)
    except (ftplib.error_perm, ftplib.error_temp):
        return False
    if ftp.pwd().rstrip('/') != path:
        warn(f'server maps {path} to {ftp.pwd()}')
        return False
    return True


def ensure_dir(ftp, path, create=True):
    """cd into `path`, creating it if `create`. Never creates a parent: the
    web root must already exist."""
    if exists(ftp, path):
        return False
    if not create:
        die(f'{path} does not exist on the server (would be created by a real deploy)')
    try:
        ftp.mkd(path)
    except ftplib.error_perm as e:
        die(f'cannot create {path}: {e}')
    ftp.cwd(path)
    return True


def fetch_deployed(ftp, base):
    buf = io.BytesIO()
    try:
        ftp.retrbinary('RETR ' + remote_path(base, DEPLOYED), buf.write)
        doc = json.loads(buf.getvalue())
        return doc if isinstance(doc.get('files'), dict) else None
    except (ftplib.error_perm, ValueError):
        return None


def plan(ftp, base, files, prune, create):
    """What would change on the server. Prints it; returns (todo, obsolete)."""
    if exists(ftp, base):
        pass
    elif not create:
        print(f'{base} does not exist yet — a real deploy creates it')
    else:
        try:
            ftp.mkd(base)
            print(f'created {base}')
        except ftplib.error_perm as e:
            die(f'cannot create {base}: {e}')
    ftp.cwd('/')
    prev = fetch_deployed(ftp, base) or {'files': {}}
    todo = [rel for rel, data in sorted(files.items()) if prev['files'].get(rel, {}).get('sha256') != sha(data)]
    obsolete = sorted(rel for rel in prev['files'] if rel not in files)
    total = sum(len(files[r]) for r in todo)
    print(f'target {base}')
    print(f'{len(files)} files: {len(todo)} to upload ({total / 1024:.0f} KB), '
          f'{len(files) - len(todo)} already current' + (f', {len(obsolete)} obsolete' if obsolete else ''))
    for rel in todo:
        print(f'  + {rel}  ({len(files[rel]) / 1024:.1f} KB)')
    return todo, obsolete


def upload(ftp, base, files, prune=False):
    todo, obsolete = plan(ftp, base, files, prune, create=True)
    if not todo and not (prune and obsolete):
        print('nothing to do')
        return
    # assets first, index.html last: the site never points at something missing
    order = [r for r in todo if r != 'index.html'] + [r for r in todo if r == 'index.html']
    dirs = set()
    for r in order:
        d = posixpath.dirname(remote_path(base, r))
        while len(d) > len(base):          # every ancestor below the base
            dirs.add(d)
            d = posixpath.dirname(d)
    for d in sorted(dirs):                  # parents sort before their children
        ensure_dir(ftp, d)
    ftp.cwd('/')
    t0 = time.time()
    for rel in order:
        full = remote_path(base, rel)
        data = files[rel]
        ftp.storbinary(f'STOR {full}', io.BytesIO(data))
        size = ftp.size(full)
        if size is not None and size != len(data):
            die(f'upload of {rel} is truncated ({size} of {len(data)} bytes) — run the deploy again')
        print(f'  ↑ {rel}  {len(data) / 1024:.1f} KB')
    print(f'uploaded {len(order)} files in {time.time() - t0:.1f}s')
    if prune:
        for rel in obsolete:
            ftp.delete(remote_path(base, rel))
            print(f'  − {rel}')
    elif obsolete:
        print(f'{len(obsolete)} files of earlier deploys kept (drop them with --prune)')


def put_htaccess(ftp, base, text):
    full = remote_path(base, HTACCESS)
    ftp.storbinary(f'STOR {full}', io.BytesIO(text.encode()))


def drop_htaccess(ftp, base):
    try:
        ftp.delete(remote_path(base, HTACCESS))
    except ftplib.error_perm:
        pass


# ---------------------------------------------------------------- verify

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def http(url, limit=256):
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept-Encoding': 'identity'})
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=60) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read(limit)
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, b''
    except (urllib.error.URLError, OSError) as e:
        return 0, {}, str(e).encode()


def referenced(files, info):
    """(path under the site, what its content type must contain) for every
    file the first page load of each board touches."""
    cat = json.loads(files['boards.json'])
    man = json.loads(files['models3d/manifest.json'])
    reqs = [(f'src/{n}?v={short(files["src/" + n])}', 'javascript')
            for n in ('main.js', 'parser.js', 'build.js', 'gallery.js', 'menus.js', 'list.js', 'parts.js', 'nets.js', 'geom.js')]
    reqs.append((f'{info["vendor_dir"]}/three.module.js', 'javascript'))
    reqs.append((f'boards.json?v={info["catalog_rev"]}', 'json'))
    reqs += [(f, 'json' if f.split('?')[0].endswith('.json') else '')
             for b in cat['boards'] for v in b['versions'] for f in v['files'].values()]
    reqs += [(v[k], 'image') for b in cat['boards'] for v in b['versions'] for k in ('thumb', 'thumbAlt') if v.get(k)]
    reqs += [(f'{rel}?v={short(data)}', 'image') for rel, data in files.items() if rel.startswith('assets/')]
    reqs.append((f'models3d/manifest.json?v={info["manifest_rev"]}', 'json'))
    reqs += [(f"models3d/{e['file']}?v={e['rev']}", '') for e in man.values() if isinstance(e, dict)]
    if 'og-cover.jpg' in files:
        reqs.append(('og-cover.jpg', 'image'))
    return reqs


def verify(files, info, cfg, quick=False):
    """Fetch the live site. Returns a list of problems (empty = fine)."""
    base = info['url']
    problems = []
    status, headers, body = http(base, 400_000)
    ctype = headers.get('content-type', '')
    if status != 200 or 'text/html' not in ctype:
        problems.append(f'GET {base} → {status} {ctype}'.rstrip())
    elif f'main.js?v={info["main"]}'.encode() not in body or info['vendor_dir'].encode() not in body:
        problems.append(f'GET {base} is online but does not serve this build')
    else:
        print(f'✓ {base}  {status}  cache-control: {headers.get("cache-control", "(none)")}')
    if quick or problems:
        return problems

    ok = 0
    for path, kind in referenced(files, info):
        status, headers, _ = http(base + urllib.parse.quote(path, safe='/?=&'))
        ctype = headers.get('content-type', '')
        if status != 200 or (kind and kind not in ctype):
            problems.append(f'GET {path} → {status} {ctype or "(no content-type)"}'.rstrip())
        else:
            ok += 1
    sample = http(base + f'src/main.js?v={info["main"]}')[1]
    print(f'✓ {ok} of {len(referenced(files, info))} referenced files answered 200 with the right type'
          f'  (js cache-control: {sample.get("cache-control", "(none)")}; content-encoding: {sample.get("content-encoding", "none")})')

    for page in (cfg.get('homepage'), cfg.get('url', '').rstrip('/') + '/'):
        if not page:
            continue
        status, headers, _ = http(page, 1024)
        note = f'  etag {headers["etag"]}' if headers.get('etag') else ''
        print(f'  {page} → {status}{note}')
        if status != 200:
            problems.append(f'{page} → {status}')
    for p in problems:
        print('  ✗ ' + p)
    return problems


# ---------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description='stage and publish the PCB viewer')
    g = ap.add_mutually_exclusive_group()
    g.add_argument('--stage', action='store_true', help='only build .build/')
    g.add_argument('--dry-run', action='store_true', help='stage and list what would be uploaded')
    g.add_argument('--verify', action='store_true', help='check the live site, change nothing')
    ap.add_argument('--prune', action='store_true',
                    help='delete files earlier deploys put on the server that are no longer needed')
    ap.add_argument('--no-htaccess', action='store_true', help='leave the server directory config alone')
    args = ap.parse_args()

    if not CONFIG_FILE.is_file():
        die('deploy.json missing — copy deploy.example.json and fill it in')
    cfg = json.loads(CONFIG_FILE.read_text())
    for key in ('host', 'remote_dir', 'url'):
        if not cfg.get(key):
            die(f'deploy.json: "{key}" is required')
    base = validate_remote_dir(cfg)

    files, info = stage(cfg)
    # .htaccess is handled separately (it is the one file that could break the
    # server), so it is not recorded in _deployed.json
    content = {k: v for k, v in files.items() if k != HTACCESS}
    content[DEPLOYED] = (json.dumps({
        'time': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'url': info['url'],
        'files': {rel: {'sha256': sha(data), 'bytes': len(data)} for rel, data in sorted(content.items())},
    }, indent=1) + '\n').encode()
    write_build({**content, HTACCESS: files[HTACCESS]}, info)
    print(f'staged {len(content) + 1} files, {sum(len(v) for v in files.values()) / 1024:.0f} KB → {BUILD.relative_to(ROOT)}/')
    print(f'  main.js?v={info["main"]}   {info["vendor_dir"]}/ ({info["vendor_files"]} files)   '
          f'{len(json.loads(files["models3d/manifest.json"])) - 1} models   '
          f'{len(json.loads(files["boards.json"])["boards"])} boards')

    if args.stage:
        return
    if args.verify:
        sys.exit(1 if verify(files, info, cfg) else 0)

    ftp = connect(cfg)
    try:
        if args.dry_run:
            plan(ftp, base, content, args.prune, create=False)
            return
        upload(ftp, base, content, prune=args.prune)
        served = not verify(files, info, cfg, quick=True)   # with the server's own directory index
        if not args.no_htaccess:
            # The directory config is the one file that could break the server.
            # Add it, check; if the server rejects it, fall back to the minimal
            # variant, and if that fails too take it off again.
            put_htaccess(ftp, base, HTACCESS_FULL)
            if verify(files, info, cfg, quick=True):
                if not served:
                    drop_htaccess(ftp, base)
                    die(f'the site does not serve the build even with .htaccess (removed again)')
                warn('the server rejected .htaccess — trying the minimal variant')
                put_htaccess(ftp, base, HTACCESS_MINIMAL)
                if verify(files, info, cfg, quick=True):
                    drop_htaccess(ftp, base)
                    warn('removed .htaccess; the site works, just without cache headers')
            else:
                print(f'  {HTACCESS} active')
                served = True
        if not served:
            die('the site does not serve the new build')
        verify(files, info, cfg)
    finally:
        ftp.quit()
    print('done — ' + info['url'])


if __name__ == '__main__':
    main()
