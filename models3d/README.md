# models3d/ — 3D part models (not in the repository)

The viewer looks up each component's LCSC code in `models3d/manifest.json` and
loads the matching `.glb`. Parts without a model render as procedural bodies,
so this directory may be empty or absent.

To populate it:

```bash
npm install
node tools/fetch_models.mjs boards/<board>.json   # download from EasyEDA (LCSC parts on the board)
node tools/optimize_models.mjs                    # re-encode for the web (~10× smaller)
```

Both steps update `manifest.json`. Models keep their LCSC code as file name
(`C16190.glb`); the manifest records the source URL, bounding box and, after
optimisation, the byte size and encoder.

A hand-made model works too: drop `models3d/<code>.glb` next to a manifest
entry `{ "file": "<code>.glb", "status": "ok", "scale": 1 }` (millimetres,
Z-up, origin at the footprint origin).
