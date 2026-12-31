# models3d/ — 3D part models (not in the repository)

The viewer attaches a model by the shape's EasyEDA model UUID
(`modelMeta.uuid`, from the footprint's layer-19 `SVGNODE`) and falls back to
the component's LCSC code for footprints saved without a 3D model. Models are
stored as `.glb` (millimetres, Z-up, flat-shaded, with per-material colours as
`COLOR_0`) and listed in `manifest.json`.

Parts without a model draw no body at all — only their pads and silkscreen;
there are no placeholder blocks.

To populate the directory:

```bash
node tools/fetch_models.mjs boards/*/*/PCB*.json   # fetch by the board's model UUIDs
node tools/optimize_models.mjs              # re-encode for the web (~10× smaller)
```

`fetch_models.mjs` reads each component's `modelMeta.uuid` straight from the
board file and downloads the matching coloured OBJ from
`https://modules.easyeda.com/3dmodel/{uuid}` (no LCSC API needed). Footprints
without a model UUID fall back to the LCSC product API. Manifest entries are
keyed by model UUID; `fetched: 2` marks models built by this pipeline, and
older entries are rebuilt automatically.

A hand-made model works too: drop `models3d/<name>.glb` next to a manifest
entry keyed by its model UUID (or by LCSC code for a footprint without one):
`{ "file": "<name>.glb", "status": "ok", "scale": 1 }` (millimetres, Z-up,
origin at the footprint origin).
