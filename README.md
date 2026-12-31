# EasyEDA JSON Viewer — interactive 3D PCB viewer for the browser

A fully offline, browser-based 3D viewer for **EasyEDA Standard (legacy) PCB source
files** (`PCB_*.json`). Every trace, pad, via, pour and silkscreen stroke in real
millimetre scale, real 3D part models, net highlighting, X-ray view — no cloud, no
account, no export step. Drop a file on the page and it renders.

The same code powers a **board gallery site**: a landing page with pre-rendered
thumbnails of every board (e.g. [othermod.com/pcb](https://othermod.com/pcb/)),
each opening in the viewer. The repo holds code and tooling only — boards,
models and images are generated with the tools below and kept out of git.

![Viewer](https://othermod.com/pcb/og-cover.jpg)

## Run it

```bash
./serve.sh          # → http://127.0.0.1:8017/
```

Open the URL and drag & drop a PCB source file, click **Open file**, or use
`?src=<url-or-path>`. Any static server works (`python3 -m http.server`);
`serve.py`/`serve.sh` add the `/_files` endpoint the viewer uses for
auto-discovery when no catalogue exists. A server is required: browsers refuse
ES-module imports and `fetch` from `file://`.

Schematic files (`SCH_*.json`) are detected and refused politely.

## Publish a board gallery

```
boards/<id>/<version>/         that version's PCB_*.json and SCH_*.json exports
boards.json                    the catalogue the landing page is built from
thumbs/<id>-<version>-iso.webp card images: 3D view, and top view on hover
thumbs/<id>-<version>-top.webp
models3d/manifest.json         model UUID → part model (models3d/*.glb)
```

1. **Add boards** — one folder per board, one folder per version inside it, for
   example `boards/pspi-6/1.6/PCB_1.6_2026-12-22.json` and
   `boards/pspi-6/1.6/SCH_1.6_2026-12-22.json`, then

   ```bash
   node tools/catalog.mjs            # npm run catalog
   ```

   creates or refreshes `boards.json`. The board folder becomes its id
   (`?board=pspi-6`, or `?board=pspi-6&version=1.5` for an older version); the
   highest version is the default. The tool sets each version's `pcb`,
   `schematic`, `date`, `stats` and card images, and keeps everything else, so the rest is
   yours to write:

   ```json
   {
     "project": {
       "name": "othermod", "url": "https://othermod.com",
       "heading": "Explore the boards", "description": "…",
       "links": [{ "label": "GitHub", "url": "https://github.com/othermod" }]
     },
     "boards": [{
       "id": "pspi-6", "order": 1,
       "title": "PSPi 6", "subtitle": "Main board", "description": "…",
       "store": "https://othermod.com/product/pspi-6-board/",
       "versions": [{
         "version": "1.6",
         "files": {
           "pcb": "boards/pspi-6/1.6/PCB_1.6_2026-12-22.json",
           "schematic": "boards/pspi-6/1.6/SCH_1.6_2026-12-22.json"
         },
         "github": "https://github.com/othermod/PSPi-Version-6/tree/main/boards/pspi/1.6"
       }]
     }]
   }
   ```

   `project.links` appear in the top bar, `store` is the **Buy** button and
   `link` an optional **Project page** button. The **Files** menu in the
   gallery and the viewer offers a version's `files` as downloads and its
   `github` folder (Gerber, BOM, pick and place) as a link. A version without a
   `pcb` file can be added by hand, with `"files": {}` and a `github` folder; it
   is listed for its files only.

2. **Card images** are rendered by the viewer itself, ahead of time:

   ```bash
   npm install && npx playwright install chromium   # once
   npm run thumbs                    # → thumbs/<id>-<version>-iso.webp + -top.webp, links them in boards.json
   ```

   Headless Chromium loads every version of each board, renders a 1600 × 1000 perspective and a
   top-down view with a transparent background, and the catalogue tool links
   the files. Or do it by hand: open a board and press `T` (downloads the two
   files), then rerun `node tools/catalog.mjs`. Re-run after changing the 3D
   look or a board.

3. **Part models** (optional — parts without a model show only their pads
   and silkscreen; there are no placeholder bodies):

   ```bash
   node tools/fetch_models.mjs boards/*/*/PCB*.json         # download from EasyEDA
   node tools/optimize_models.mjs                    # ~10× smaller, meshopt-compressed
   ```

   See *3D models* below.

4. **Deploy** to a folder on a static host:

   ```bash
   cp deploy.example.json deploy.json   # fill in host + directory + public URL
   python3 tools/deploy.py --dry-run    # what would change on the server
   python3 tools/deploy.py              # upload what changed, then verify live
   ```

   The deploy stages a self-contained copy in `.build/` (only the vendor
   modules actually imported, only usable models) with content-hashed URLs, and
   uploads it over FTPS into **one directory** — `remote_dir` under the web
   root, never the web root itself. It reads, writes and deletes nothing
   outside that directory; obsolete files from earlier deploys are only removed
   with `--prune`, and only files it put there itself. After uploading it
   fetches the live site and every referenced asset, and checks the host's
   homepage still answers. `--stage` builds `.build/` for a local test;
   `--verify` checks the live site against a fresh stage.

   Credentials come from `~/.netrc` (`machine <host>`) or `FTP_USER` /
   `FTP_PASSWORD`; `connect_host`/`tls_host` are for hosts whose certificate
   name differs from the FTP address. The link-preview image (`og-cover.jpg`)
   and the `<title>`/`og:*` tags are generated from `boards.json`.

After editing anything in `src/`, run `node tools/bump.mjs` (`npm run bump`): it
bumps the `?v=` on every module reference so a browser never runs stale code.
The deploy replaces those with content hashes.

## Controls

The viewer opens in **2D mode** — an orthographic, flat view of the board that
still renders the 3D component models. Drag to pan, wheel to zoom; the board
never rotates or revolves. **Front** / **Back** switch between the two board
faces. Switch to **3D** (button or `M`) for the orbitable perspective view with
all view angles.

| Input | Action |
|---|---|
| **2D** mode (`M` toggles 2D/3D) | drag: pan · wheel: zoom (zooms toward cursor) · no rotation |
| **3D** mode | drag: orbit (horizontal drag turns the board left/right around its vertical axis) · right-drag or two-finger: pan · wheel: zoom |
| `1`–`6` | view presets: Iso / Front / Edge / Side / Back / Corner (3D); only `2` Front and `5` Back exist in 2D |
| `space` | turntable auto-rotate (3D only; Spin toggle) |
| `H` | hide all UI (clean capture) |
| `S` | save 2× PNG · **Save image** menu for 2× or 4× |
| `X` | toggle between Solid and the last X-ray transparency level (same as the **X-ray** slider) |
| `+` / `-` | zoom in / out |
| `L` | show / hide the layers panel |
| `B` | board gallery: open it, or go back to the current board (`Esc` does too) |
| `?` | list of controls and shortcuts |
| `T` | export the gallery card images for the current board |
| `R` | reset view (refit current side in 2D, Iso in 3D) · `Esc` clears the selected part / net |
| hover a trace, pad or via | tooltip with the net name and object kind |
| click a trace, pad or via | highlights all traces, pads, vias and pours on that net (net card shows object counts); GND pours/fills are not pick targets, so a ground plane does not get selected by accident, while non-GND pours/fills behave like traces |
| click a part | info card (ref, value, MPN, LCSC link) + **Focus camera** |

With a catalogue, the landing page is the gallery (`?board=<id>` opens a board,
the browser back/forward buttons work, **Boards** returns to it, and the board's
name and version open menus to switch). Without one, the viewer auto-loads the
first `PCB_*.json` it finds (or any file in `boards/`) and behaves as a plain
file viewer. Without WebGL the gallery still works and opening a board explains
what is missing.

The side panel holds the layers: **Parts**, **Silkscreen** (silk graphics + free
board text such as title blocks), **Part labels** (designators and values) and
**Copper** (traces, pours and their resist coat). Below them are the **X-ray**
slider (0 % = Solid … 100 % = full X-ray), board colour, copper finish (ENIG
gold / silver / bare copper), board thickness (0.8–2.0 mm) and the board's
details. The bar under the board switches 2D/3D, picks a view, spins and zooms.
Toggle states, the X-ray level, board options and the
2D/3D mode persist in localStorage. Front/Back 2D views are mirrored like
physically turning the board over, so back-side silkscreen reads correctly.

Pulling the **X-ray** slider right fades the PCB continuously with the goal of
seeing the far-side traces from the front: the substrate, solder resist,
silkscreen and GND copper pours / solid fills fade almost completely away,
while traces, pads, vias and non-GND pours/fills stay solid on both faces so
they never disappear. Bottom-side copper shifts from the selected finish to
cool cyan as the slider goes right while top-side copper keeps the finish,
making the two layers easy to tell apart even where they cross. On a
multilayer board the **inner layers** fade in at their real depth in the stack:
inner traces show solid in each layer's own colour (magenta, violet, … from the
top inner layer down) while inner planes stay faint; a legend under the
slider names them, and they take part in net hover/click like surface copper.
Inner copper is never shown at 0 %, where it sits inside the opaque board. Net
hover/click works through the transparent board and still highlights the whole
net on both sides; turn **Parts** off as well to uncover copper hidden under
component bodies. At 100 % the board is nearly invisible and all traces on
every copper layer read clearly at once; returning the slider to 0 % restores
the exact opaque layered look.

The board theme tints the mask colour. Mask over bare substrate is a darker,
matte shade; copper pours use the full mask colour with a slight sheen, and the
silkscreen follows the theme's own silk tone. The source copper-pour geometry
(including its clearance cut-outs) is rendered as its own layer, so the gaps
around traces, pads and vias read as dark substrate and the ground plane is
clearly visible. Board surfaces do not receive cast shadows — contrast comes
from the layer geometry, not lighting/shadow patches. The copper finish
selector sets the bare-metal colour on exposed pads, mask-opening artwork and
the metal underneath the resist film.

Solder resist is drawn from the actual copper geometry: top/bottom traces,
solid copper regions and via annular rings (tented vias) sit under a 76%
translucent mask-coloured film, so the copper finish subtly warms every track
and via ring. Exposed SMD/through-hole pads and layer-7/8 solder-mask-opening
artwork remain bare finish and sit on top of the film where the mask is
opened.

Lighting is camera-relative with a symmetric environment map, so the front and
back of the board (and every 3D orbit angle) are lit identically — the back is
never left in shadow.

Object visibility from the EasyEDA export (`objects` table in the JSON) is
honoured at load: e.g. `Name~true~false` hides value legends, a `Prefix`
class flag would hide designators. Each text item also carries its own display
flag (field 12, `none` = hidden in EasyEDA); hidden designators, values and
board texts are not drawn. The Part labels switch overrides the global class flags
on top of that, but never un-hides individually hidden text.

## What it renders

Everything in the EasyEDA source JSON, in real millimetre scale:

- board substrate extruded from the layer-10 outline (stitched tracks + arcs),
  with real drill holes (mounting holes + TH pin drills)
- top/bottom copper: tracks and solid copper regions under a translucent
  solder-resist coat, copper pours (with relief holes), exposed mask
  graphics/logos (layers 7/8), top-level board pads and mounting/TH holes
  defined outside footprints (e.g. the frame component); mask-exposed copper
  text follows the selected finish
- pads (SMD + through-hole: rect, ellipse, oval/stadium, polygon, with drill
  voids), vias (tented translucent annulus over the copper ring + dark drill),
  pad fills, circles and solid regions
- silkscreen: strokes, arcs, circles, solid fills and the embedded vector glyph
  outlines (board titles, part values, designators); footprint reference/value
  labels from outline-frame library objects are suppressed like EasyEDA does
- net inspection: copper tracks, pads, vias, copper pours and solid copper
  regions carry their net from the source JSON; hovering shows the net name,
  clicking highlights the whole net in bright magenta on the top side and bright lime green on the bottom side
- inner copper layers on multilayer boards (EasyEDA layer ids 21–32): tracks,
  solid regions, copper areas and plane zones with their clearance cut-outs,
  kept per layer and shown in X-ray mode (see Controls)
- component 3D models: the real EasyEDA part models, keyed by the model UUID
  embedded in each footprint (layer-19 SVGNODE), with their original plastic
  / metal colours (see below). Parts without a model draw no body at all —
  just their pads and silkscreen (no placeholder blocks).
- 3D models are placed automatically and generically — no component/LCSC-specific
  rotation table. Each model is projected to its 2D silhouette and matched in a
  full 360° search (with bottom-side X mirroring) against the projected model
  outline EasyEDA stores on layer 19, anchored on the model's XY bounding-box
  centre. If an outline is missing or stale (or the footprint has no stored 3D
  model at all), the model silhouette is matched against the footprint's pad
  polygons; if that fit is weak, the footprint's own rotation is kept. For
  symmetric silhouettes the
  orientation is resolved against the footprint's pin-1 pad using compact
  pin-1 marks on the model (coloured dots/chamfers) when present, with EasyEDA's
  stored 3D rotation as a final tie-break. The vertical seat is taken from the
  model geometry itself: the lowest substantial downward-facing face is treated
  as the mounting plane, so pins, locating pegs and solder tabs that protrude
  past it pass through the board while the body stays flush. (A manifest
  `seat_z` entry remains available as an explicit override when a model needs
  one.) `placementReport` exposes the chosen yaw, method and fit score.

The top/bottom camera presets fit the whole board in view and the bottom preset
flips horizontally (like turning the board over) so bottom-side silkscreen reads
correctly.

## 3D models (`models3d/`)

Real models live in `models3d/*.glb` with a `manifest.json` describing each one.
Every component in an EasyEDA board file embeds the exact 3D model the editor
displays: the layer-19 `SVGNODE`'s `attrs.uuid` (parsed as
`comp.modelMeta.uuid`). EasyEDA serves that model as a coloured OBJ in
millimetres from

    GET https://modules.easyeda.com/3dmodel/{model_uuid}

with its MTL (`newmtl`/`Kd`) inlined. No LCSC product lookup is needed, so the
batch fetch is not rate-limited and the model matches what EasyEDA shows.
Models are keyed in the manifest by that model UUID — the same LCSC code can
use different footprint models on one board (a 0402 resistor in the H0.4 or
H0.5 variant), so LCSC codes are not used as model keys. An LCSC-keyed entry
is still honoured as a fallback for footprints saved without a 3D model.

`tools/fetch_models.mjs` automates the fetch:

```bash
node tools/fetch_models.mjs boards/*/*/PCB*.json   # missing/outdated models; --force rebuilds all
node tools/optimize_models.mjs              # meshopt-compress, ~10× smaller
```

The OBJ is tessellated to flat-shaded triangles (millimetres, Z-up) and its
per-material `Kd` colours are carried into the GLB as linear `COLOR_0`, so parts
keep their real plastic/metal colours. Old entries (or entries built by an
earlier LCSC-API pass, which could return a different model than the board uses)
are rebuilt automatically (`fetched: 2`). `tools/optimize_models.mjs` (needs
`npm install` for gltfpack) re-encodes every GLB with meshopt compression and
quantized attributes, decoded in the browser by the vendored `meshopt_decoder`;
nothing is simplified. Each entry's `rev` in a deployed manifest is the file's
content hash, so a part stays cached until it changes.

To add a part by hand: drop its `.glb` into `models3d/`, add a `manifest.json`
entry keyed by the model UUID (or by LCSC code for a footprint without one:
`file`, `status: "ok"`, `scale: 1`), reload. Parts without a model draw no
body — only their pads and silkscreen.

## Known quirks

- Silkscreen text is rasterised per string onto a 96 px/mm canvas decal. EasyEDA
  stores text two ways and both are handled: closed outline contours are filled
  with the even-odd rule (crisp font-like glyphs), open stroke centrelines are
  pen-stroked (Chaikin-smoothed, miter joins, flat caps). The decal is flat, so
  text has no relief and won't cast shadows.
- Copper pours are rendered as flat fills (no 3D copper thickness); fine at video
  distances, wrong under extreme macro zoom.
- Pads/graphics on layers added after the original implementation (layer 3/4
  SILK/copper fills, mask text, global top-level pads, oval pads) are rendered
  where the source JSON defines them; any layer we have not seen yet is skipped.
- Inner copper layers exist in X-ray mode only (see Controls). Their depth is
  assumed evenly spaced through the board — the real stack-up is not in the
  file — and large planes are drawn faint so they tint what is above them
  rather than hide it. The stack size comes from the file's layer table
  (`copperLayers` in the parsed data; a 4-layer board reads 1, 2, 21, 22), which
  is also what the catalogue's `layers` stat uses.
- EasyEDA OBJ coordinates are millimetres; the fetcher rejects implausibly
  sized exports instead of guessing a unit scale. If a part has no 3D model (or
  its fetch failed), it is left without a body — pads and silkscreen only.

## Layout

```
index.html          UI shell + import map (three.js vendored locally)
src/parser.js       EasyEDA JSON → scene data (units, layers, stitching)
src/geom.js         SVG-path parsing, polygon nesting, stroke triangulation
src/build.js        scene data → three.js meshes, materials, GLB loading + placement
src/gallery.js      boards.json catalogue → landing-page gallery
src/menus.js        dropdown menus and the Files menu
src/main.js         app shell: routing, camera presets, picking, capture, thumbnails, UI wiring
vendor/three/       three.js r188 + addons (local, offline)
vendor/fonts/       Open Sans, the interface font (OFL)
tools/catalog.mjs   boards/<id>/<version>/ → boards.json (+ stats), links card images
tools/thumbs.mjs    headless render of the card images (Playwright)
tools/fetch_models.mjs, tools/optimize_models.mjs   part models
tools/bump.mjs      bump ?v= on every module reference
tools/deploy.py     stage .build/ with hashed URLs, upload over FTPS, verify
serve.py / serve.sh local static server with file auto-discovery
```

Node ≥ 20 for the tools; Python 3 for `serve.py` and `deploy.py` (Pillow
optional, for the link-preview image).
