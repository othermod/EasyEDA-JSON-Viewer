/* parser.js — EasyEDA Standard (legacy) PCB JSON → scene data.
 *
 * Coordinate contract: everything leaving this module is in "shape space" —
 * millimetres, Y-up. EasyEDA JSON is Y-down in units of 0.254 mm (10 mil),
 * so T(x,y) = (x*U, -y*U) converts once, here.
 *
 * Item formats (all '~'-delimited strings):
 *   TRACK ~ width ~ layer ~ net ~ "x y x y ..." ~ gId ~ 0
 *   ARC   ~ width ~ layer ~ net ~ svgPathD ~ gId ~ 0
 *   CIRCLE~ x ~ y ~ r ~ lineWidth ~ layer ~ gId ~ 0 ~~
 *   VIA   ~ x ~ y ~ diameter ~ net ~ holeRadius ~ gId ~ 0
 *   TEXT  ~ kind(N|P|L) ~ x ~ y ~ h ~ rot ~ a ~ layer ~ a ~ size ~ string ~ glyphPathD ~ style ~ gId ~~ 0
 *   SOLIDREGION ~ layer ~ net ~ pathD ~ fill ~ gId ~~~~ 0
 *   PAD   ~ RECT ~ x ~ y ~ w ~ h ~ layer ~ net ~ a ~ drillR ~ "corners" ~ rot ~ gId ~ 0 ~~ Y ~ 0 ~ 0 ~ 0.2 ~ "x,y"
 *   HOLE  ~ x ~ y ~ radius ~ gId ~ 0
 *   SVGNODE ~ {json: gId, nodeName, layerid, attrs{d?, c_origin, c_rotation, z, c_width, c_height, uuid?...}}
 *   COPPERAREA ~ a ~ layer ~ net ~ outlineD ~ clearance ~ style ~ gId ~ spoke ~ none ~ holesJson
 *   LIB   ~ x ~ y ~ `attrs` ~ rot ~ ~ gId ~ ... #@$ item #@$ item ...
 */

import { parsePathD, circleRing, cleanPts, nestRings, bboxOfRings } from './geom.js?v=63';

export const UNIT_MM = 0.254; // 1 EasyEDA unit = 10 mil = 0.254 mm

const L = {
  TOP: 1, BOTTOM: 2, SILK_TOP: 3, SILK_BOTTOM: 4,
  PASTE_TOP: 5, PASTE_BOTTOM: 6, MASK_TOP: 7, MASK_BOTTOM: 8,
  OUTLINE: 10, MULTI: 11, DOC: 12, MODEL3D: 19,
  COMP_SHAPE: 99, LEAD: 100, MARK: 101,
};

export function parsePCB(json, fileName) {
  const U = UNIT_MM;
  const T = (x, y) => ({ x: x * U, y: -y * U });

  const data = {
    title: fileName || 'PCB',
    thicknessMM: 1.6,
    outlineRings: [],     // [{pts}] closed loops (shape space)
    holes: [],            // {cx, cy, r} board drill holes (mm)
    pads: [],             // global pads (top-level or from the board frame)
    copperTop: [],        // strokes {w, net, pts:[{x,y}]}
    copperBottom: [],
    copperFillTop: [],    // {rings, net} flat rings for solid copper regions on layer 1
    copperFillBottom: [], // {rings, net} flat rings for solid copper regions on layer 2
    pours: [],            // {layer, net, groups:[{outer, holes}]} nested ring groups
    vias: [],             // {x, y, rOut, rIn, sizeMm, net}
    innerCopper: [],      // per inner layer (21…32), top to bottom:
                          // {layer, name, color, tracks, fills, pours}
    silkTop: [],          // strokes
    silkBottom: [],
    silkFillTop: [],      // {rings, kind?, string?}
    silkFillBottom: [],
    maskFillTop: [],      // solder-mask openings (layer 7), nested rings
    maskFillBottom: [],   // solder-mask openings (layer 8), nested rings
    maskTextTop: [],      // solder-mask-opening text (layer 7)
    maskTextBottom: [],   // solder-mask-opening text (layer 8)
    components: [],
    bbox: null,
    stats: {},
  };

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const track = (pts) => {
    for (const p of pts) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
  };

  const num = (s) => parseFloat(s) || 0;
  const ptsFromStr = (s) => {
    const n = String(s).trim().split(/[\s,]+/).map(parseFloat).filter(v => !isNaN(v));
    const pts = [];
    for (let i = 0; i + 1 < n.length; i += 2) pts.push({ x: n[i], y: n[i + 1] });
    return pts.map(p => T(p.x, p.y));
  };
  // parse an SVG-ish path in JSON coords → shape-space rings (mm, Y-up)
  const pathRings = (d, keepClosed = false) =>
    parsePathD(d)
      .map(s => ({ pts: cleanPts(s.pts.map(p => T(p.x, p.y)), 1e-4), closed: keepClosed && s.closed }))
      .filter(r => r.pts.length >= 3);

  // ---------- generic item dispatcher ----------
  function handleItem(item, ctx) {
    const f = item.split('~');
    const t = f[0];
    switch (t) {
      case 'TRACK': {
        const w = num(f[1]) * U, layer = num(f[2]), net = f[3] || '';
        const rawPts = ptsFromStr(f[4]);
        const pts = cleanPts(rawPts);
        if (pts.length < 2) return;
        // EasyEDA closes a TRACK loop by repeating its first point at the end
        // (e.g. a footprint's rectangular silkscreen outline). cleanPts drops
        // that duplicate, so remember closure explicitly or the stroker leaves
        // the closing segment open and one side of the outline vanishes.
        const first = rawPts[0], last = rawPts[rawPts.length - 1];
        const closed = pts.length >= 3 && rawPts.length >= 4 &&
          Math.hypot(first.x - last.x, first.y - last.y) < 1e-4;
        track(pts);
        routeStroke({ w, layer, net, pts, closed }, ctx);
        break;
      }
      case 'ARC': {
        const w = num(f[1]) * U, layer = num(f[2]), net = f[3] || '';
        for (const s of pathRings(f[4], true)) {
          if (s.pts.length < 2) continue;
          track(s.pts);
          routeStroke({ w, layer, net, pts: s.pts, closed: s.closed }, ctx);
        }
        break;
      }
      case 'CIRCLE': {
        // CIRCLE~x~y~r~lineWidth~layer~gId~0
        const c = T(num(f[1]), num(f[2]));
        const layer = num(f[5]);
        // layer 101 = pin-1 marking: source radii are degenerate, use a sane dot
        const r = layer === L.MARK ? 0.30 : num(f[3]) * U;
        const w = layer === L.MARK ? r * 2 : num(f[4]) * U;
        const ring = circleRing(c.x, c.y, Math.max(r, 1e-4), 64);
        track(ring);
        if (ctx.component && layer === L.MARK) ctx.component.pin1Marker = { x: c.x, y: c.y };
        routeStroke({ w: Math.max(w, 0.05), layer, net: '', pts: ring, closed: true }, ctx);
        break;
      }
      case 'VIA': {
        // VIA~x~y~diameter~net~holeRadius~gId~0 (all sizes in 10-mil units)
        const p = T(num(f[1]), num(f[2]));
        const rOut = ((num(f[3]) || 2) * U) / 2;
        const rIn = (num(f[5]) || 0.6) * U;
        data.vias.push({ x: p.x, y: p.y, rOut, rIn, sizeMm: rOut * 2, net: f[4] || '' });
        track([p]);
        break;
      }
      case 'TEXT': {
        // glyph paths are STROKE centrelines (the editor pens them with a
        // width), not filled outlines — keep them as polylines to stroke.
        const kind = f[1];
        const layer = num(f[7]);
        const str = f[10] || '';
        const subs = parsePathD(f[11] || '')
          .map(s => ({ pts: s.pts.map(p => T(p.x, p.y)), closed: s.closed }))
          .filter(s => s.pts.length >= 2);
        if (!subs.length) break;
        const sizeU = num(f[9]) || 4.5;
        // monoline weight matching EasyEDA's silk render (~11% of em size)
        const penW = Math.max(0.05, sizeU * U * 0.11);
        const anchor = T(num(f[2]), num(f[3]));
        // field 12 is the per-text display flag: 'none' = hidden in the editor
        const display = (f[12] || '').trim().toLowerCase();
        track(subs.flatMap(s => s.pts));
        const rec = { type: 'text', kind, layer, str, subs, penW, anchor, hidden: display === 'none' };
        if (ctx.component) ctx.component.texts.push(rec);
        else routeText(rec);
        break;
      }
      case 'RECT': {
        // RECT~x~y~w~h~layer~gId~... ; x,y is the top-left corner in Y-down units
        const x = num(f[1]), y = num(f[2]), w = num(f[3]), h = num(f[4]);
        const layer = num(f[5]);
        const rings = [{
          pts: [T(x, y), T(x + w, y), T(x + w, y + h), T(x, y + h)],
        }];
        track(rings[0].pts);
        routeFill(rings, layer);
        break;
      }
      case 'SOLIDREGION': {
        const layer = num(f[1]);
        const fill = f[4] || 'solid';
        const subs = pathRings(f[3]);
        if (!subs.length) break;
        track(subs.flatMap(s => s.pts));
        if (layer === L.COMP_SHAPE && ctx.component) {
          ctx.component.bodyRings.push(...subs);
        } else if (layer === L.LEAD && ctx.component) {
          for (const s of subs) ctx.component.pads.push({ layer: L.TOP, net: f[2] || '', drill: 0, poly: [s.pts], src: 'lead', pin: '' });
        } else if (layer === L.DOC) {
          // document/keepout — ignore visually
        } else if (fill !== 'cutout' && fill !== 'npth') {
          routeFill(subs, layer, f[2] || '');
        }
        break;
      }
      case 'PAD': {
        // PAD~shape~x~y~w~h~layer~net~a~drillR~corners~rot~gId...
        const c = T(num(f[2]), num(f[3]));
        const shape = String(f[1] || 'RECT').toUpperCase();
        const layer = num(f[6]);
        const net = f[7] || '';
        const drillR = num(f[9]) * U; // mm radius, 0 = SMD
        const cornerPts = f[10] ? ptsFromStr(f[10]) : null;
        const wMm = num(f[4]) * U, hMm = num(f[5]) * U;
        const rot = (-num(f[11]) * Math.PI) / 180;
        const cr = Math.cos(rot), sr = Math.sin(rot);
        const local = (lx, ly) => ({ x: c.x + lx * cr - ly * sr, y: c.y + lx * sr + ly * cr });
        let ring;
        if (shape === 'ELLIPSE') {
          const rx = wMm / 2, ry = hMm / 2;
          const n = Math.max(24, Math.ceil((rx + ry) * 12));
          ring = [];
          for (let i = 0; i < n; i++) {
            const a = (i / n) * Math.PI * 2;
            ring.push(local(rx * Math.cos(a), ry * Math.sin(a)));
          }
        } else if (shape === 'OVAL') {
          const r = Math.min(wMm, hMm) / 2;
          let p1, p2;
          if (cornerPts && cornerPts.length >= 2) {
            [p1, p2] = cornerPts;
          } else {
            // fallback: endpoints along the local major axis
            const major = (Math.max(wMm, hMm) - Math.min(wMm, hMm)) / 2;
            if (wMm >= hMm) { p1 = local(-major, 0); p2 = local(major, 0); }
            else { p1 = local(0, -major); p2 = local(0, major); }
          }
          const dx = p2.x - p1.x, dy = p2.y - p1.y;
          const len = Math.hypot(dx, dy);
          if (len < 1e-5) {
            ring = [];
            const n = Math.max(24, Math.ceil(r * 24));
            for (let i = 0; i < n; i++) {
              const a = (i / n) * Math.PI * 2;
              ring.push({ x: p1.x + r * Math.cos(a), y: p1.y + r * Math.sin(a) });
            }
          } else {
            const ang = Math.atan2(dy, dx);
            const n = Math.max(12, Math.ceil(r * 24));
            ring = [];
            for (let i = 0; i <= n; i++) {
              const a = ang + Math.PI / 2 - (Math.PI * i) / n;
              ring.push({ x: p2.x + r * Math.cos(a), y: p2.y + r * Math.sin(a) });
            }
            for (let i = 0; i <= n; i++) {
              const a = ang - Math.PI / 2 - (Math.PI * i) / n;
              ring.push({ x: p1.x + r * Math.cos(a), y: p1.y + r * Math.sin(a) });
            }
          }
        } else if (shape === 'POLYGON' && cornerPts && cornerPts.length >= 3) {
          ring = cornerPts;
        } else if (shape === 'RECT' && cornerPts && cornerPts.length >= 3) {
          ring = cornerPts;
        } else {
          const hw = wMm / 2, hh = hMm / 2;
          ring = [local(-hw, -hh), local(hw, -hh), local(hw, hh), local(-hw, hh)];
        }
        const pin = (f[8] || '').trim();
        const pad = { layer, net, drill: drillR, poly: [ring], center: c, pin, src: 'pad' };
        if (ctx.component) ctx.component.pads.push(pad);
        else data.pads.push(pad);
        break;
      }
      case 'HOLE': {
        // HOLE~x~y~radius~gId~0 — like the PAD hole field, EasyEDA stores
        // a radius here (verified against the editor's own render)
        const c = T(num(f[1]), num(f[2]));
        const r = num(f[3]) * U;
        data.holes.push({ cx: c.x, cy: c.y, r });
        break;
      }
      case 'SVGNODE': {
        let j;
        try { j = JSON.parse(f[1]); } catch { return; }
        const layerid = num(j.attrs?.layerid ?? j.layerid);
        const attrs = j.attrs || {};
        if (layerid === L.MODEL3D) {
          if (ctx.component) {
            ctx.component.modelMeta = { ...ctx.component.modelMeta, ...attrs };
            // EasyEDA also stores the 3D model's projected outline on this
            // layer (a polyline in board coordinates).  It is an objective
            // placement reference for aligning the GLB model, including
            // model-specific base orientation and bottom-side mirroring.
            const outlines = [];
            for (const n of (j.childNodes || [])) {
              const a = n.attrs || {};
              const pts = [];
              const add = (x, y) => { const p = T(x, y); pts.push(p.x, p.y); };
              if (typeof a.points === 'string') {
                const nums = a.points.trim().split(/[\s,]+/).map(Number)
                  .filter(v => Number.isFinite(v));
                for (let i = 0; i + 1 < nums.length; i += 2) add(nums[i], nums[i + 1]);
              } else if (typeof a.d === 'string') {
                for (const ring of pathRings(a.d)) for (const p of ring.pts) pts.push(p.x, p.y);
              }
              if (pts.length >= 6) outlines.push(pts);
            }
            if (outlines.length) ctx.component.modelOutlines = outlines;
          }
        } else if (attrs.d) {
          const rings = pathRings(attrs.d);
          if (!rings.length) break;
          track(rings.flatMap(r => r.pts));
          if (ctx.component) ctx.component.svgRings.push({ layer: layerid, rings });
          else routeFill(rings, layerid);
        }
        break;
      }
      case 'COPPERAREA': {
        const layer = num(f[2]);
        const net = f[3] || '';
        // f[10] carries the clipped contour set (board-shaped outer ring +
        // keepout holes + drill dots); f[4] is only the pre-clip drawn
        // boundary, so prefer the islands and fall back to the drawn path.
        let rings = [];
        try {
          const holeIslands = JSON.parse(f[10] || '[]');
          for (const island of holeIslands) {
            const paths = Array.isArray(island) ? island : [island];
            for (const pd of paths) rings.push(...pathRings(pd));
          }
        } catch { /* fall back to drawn path */ }
        if (!rings.length) rings = pathRings(f[4]);
        const valid = rings.filter(r => r.pts.length >= 3);
        if (!valid.length) break;
        track(valid.flatMap(r => r.pts));
        // the two outer layers are board surfaces. Pours on inner layers
        // (21…) sit inside the stack: kept per layer (shown in X-ray only),
        // like inner-layer tracks.
        if (layer === L.TOP || layer === L.BOTTOM) data.pours.push({ layer, net, groups: nestRings(valid) });
        else if (isInner(layer)) inner(layer).pours.push({ layer, net, groups: nestRings(valid) });
        break;
      }
      case 'PLANEZONE': {
        // PLANEZONE~layer~net~fill~id~path — an inner-layer plane (e.g. GND),
        // stored already clipped: one path holding the plane's contour plus
        // its clearance cut-outs around pads, tracks and vias
        const layer = num(f[1]), net = f[2] || '';
        const rings = pathRings(f[5] || '');
        if (!rings.length || !isInner(layer)) break;
        track(rings.flatMap(r => r.pts));
        inner(layer).pours.push({ layer, net, groups: nestRings(rings), plane: true });
        break;
      }
      default:
        break;
    }
  }

  // inner copper layers (EasyEDA ids 21…32: Inner1 is the first one below the
  // top face). The build shows them in X-ray mode only, at their stack depth.
  const isInner = (layer) => layer >= 21 && layer <= 32;
  const inner = (layer) => {
    let r = data.innerCopper.find(i => i.layer === layer);
    if (!r) {
      r = { layer, name: '', color: '', tracks: [], fills: [], pours: [] };
      data.innerCopper.push(r);
    }
    return r;
  };

  function routeStroke(s, ctx) {
    if (ctx.component) { ctx.component.strokes.push(s); return; }
    if (s.layer === L.TOP) data.copperTop.push(s);
    else if (s.layer === L.BOTTOM) data.copperBottom.push(s);
    else if (s.layer === L.SILK_TOP) data.silkTop.push(s);
    else if (s.layer === L.SILK_BOTTOM) data.silkBottom.push(s);
    else if (s.layer === L.OUTLINE) outlineSegs.push(s);
    else if (isInner(s.layer)) inner(s.layer).tracks.push(s);
  }

  function routeText(rec) {
    if (rec.hidden) return;
    if (rec.layer === L.SILK_TOP) data.silkFillTop.push(rec);
    else if (rec.layer === L.SILK_BOTTOM) data.silkFillBottom.push(rec);
    else if (rec.layer === L.MASK_TOP) data.maskTextTop.push(rec);
    else if (rec.layer === L.MASK_BOTTOM) data.maskTextBottom.push(rec);
  }

  function routeFill(rings, layer, net = '') {
    if (layer === L.TOP) { data.copperFillTop.push({ rings, net }); return; }
    if (layer === L.BOTTOM) { data.copperFillBottom.push({ rings, net }); return; }
    if (isInner(layer)) { inner(layer).fills.push({ rings, net }); return; }
    const rec = { type: 'fill', rings };
    if (layer === L.SILK_TOP) data.silkFillTop.push(rec);
    else if (layer === L.SILK_BOTTOM) data.silkFillBottom.push(rec);
    else if (layer === L.MASK_TOP) data.maskFillTop.push(rec);
    else if (layer === L.MASK_BOTTOM) data.maskFillBottom.push(rec);
  }

  // ---------- walk the document ----------
  const outlineSegs = [];
  const topCtx = { component: null };

  for (const item of json.shape || []) {
    if (item.startsWith('LIB~')) {
      const f = item.split('~');
      const pos = T(num(f[1]), num(f[2]));
      const attrs = {};
      // parse backtick-delimited key/value pairs
      const attrStr = f[3] || '';
      const parts = attrStr.split('`');
      for (let i = 0; i + 1 < parts.length; i += 2) attrs[parts[i]] = parts[i + 1];
      const rot = num(f[4]);

      // split embedded footprint items
      const bodyParts = item.split('#@$');
      const subItems = bodyParts.slice(1).filter(Boolean);

      // board-frame detection: contains layer-10 outline geometry
      const isFrame = subItems.some(b => {
        const g = b.split('~');
        return (g[0] === 'TRACK' || g[0] === 'ARC' || g[0] === 'CIRCLE') && num(g[g[0] === 'CIRCLE' ? 5 : 2]) === L.OUTLINE;
      });

      const comp = {
        name: attrs.package || attrs['spiceSymbolName'] || 'component',
        isFrame,
        // LIB field 7: 1 = top side, 2 = bottom side (matches pad layers)
        side: f[7] === '2' ? 'bottom' : 'top',
        x: pos.x, y: pos.y, rot,
        lcsc: attrs['Supplier Part'] || attrs['BOM_Supplier Part'] || '',
        manufacturer: attrs.Manufacturer || attrs['BOM_Manufacturer'] || '',
        mpn: attrs['Manufacturer Part'] || attrs['BOM_Manufacturer Part'] || '',
        link: attrs.link || '',
        model3dName: attrs['3DModel'] || '',
        pads: [], bodyRings: [], strokes: [], texts: [], svgRings: [], modelMeta: null,
        modelOutlines: null, pin1Marker: null,
      };

      const ctx = { component: comp };
      for (const b of subItems) handleItem(b, ctx);

      // LeadShapeLayer regions duplicate the electrical pads — drop them
      // when the footprint carries real PAD items.
      if (comp.pads.some(p => p.src === 'pad')) {
        comp.pads = comp.pads.filter(p => p.src !== 'lead');
      }

      if (comp.isFrame) {
        // frame contributes outline + holes + global pads/silks; not a component
        data.pads.push(...comp.pads);
        for (const s of comp.strokes) {
          if (s.layer === L.OUTLINE) outlineSegs.push(s);
          else if (s.layer === L.SILK_TOP) data.silkTop.push(s);
          else if (s.layer === L.SILK_BOTTOM) data.silkBottom.push(s);
          else if (s.layer === L.TOP) data.copperTop.push(s);
          else if (s.layer === L.BOTTOM) data.copperBottom.push(s);
        }
        // footprint-internal P/N texts on an outline frame are library labels,
        // not printed silk (the reference editor hides them too)
        for (const sr of comp.svgRings) {
          if (sr.layer === L.SILK_TOP) data.silkFillTop.push({ rings: sr.rings });
          else if (sr.layer === L.SILK_BOTTOM) data.silkFillBottom.push({ rings: sr.rings });
          else if (sr.layer === L.MASK_TOP) data.maskFillTop.push({ rings: sr.rings });
          else if (sr.layer === L.MASK_BOTTOM) data.maskFillBottom.push({ rings: sr.rings });
        }
      } else {
        // collect designator / value
        for (const t of comp.texts) {
          if (t.kind === 'P' && !comp.ref) comp.ref = t.str;
          if (t.kind === 'N' && !comp.value) comp.value = t.str;
        }
        data.components.push(comp);
      }
    } else {
      handleItem(item, topCtx);
    }
  }

  // ---------- stitch outline segments into closed loops ----------
  const loops = stitchLoops(outlineSegs);
  data.outlineRings = loops.map(pts => ({ pts }));

  // ---------- TH pad drills become board holes ----------
  for (const p of [...data.pads, ...data.components.flatMap(c => c.pads)]) {
    if (p.drill > 0.05 && p.center) {
      data.holes.push({ cx: p.center.x, cy: p.center.y, r: p.drill });
    }
  }
  // dedupe holes that nearly coincide
  const hs = [];
  for (const h of data.holes) {
    if (!hs.some(o => Math.abs(o.cx - h.cx) < 0.05 && Math.abs(o.cy - h.cy) < 0.05 && Math.abs(o.r - h.r) < 0.05)) hs.push(h);
  }
  data.holes = hs;

  // the view is centred on this box: use the outline, since a file can hold
  // notes and shapes outside the board
  if (data.outlineRings.length) ({ minX, minY, maxX, maxY } = bboxOfRings(data.outlineRings));
  if (minX < Infinity) {
    data.bbox = { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
  }

  // object visibility table: "Class~enabled~showIn3D" per object class.
  // (Assumed semantics: field 2 = editor visibility, field 3 = 3D visibility;
  // flip the `f3` use in build.js if the editor disagrees.)
  const objVis = {};
  for (const o of json.objects || []) {
    const p = String(o).split('~');
    if (p.length >= 2) objVis[p[0]] = { on: p[1] === 'true', f3: p[2] === 'true' };
  }
  data.objVis = objVis;

  // copper layer count, from the document's own layer table: both outer
  // layers plus the inner layers (21…32) the stack enables. EasyEDA flags
  // exactly the layers of the configured stack, so a 4-layer board reads
  // 1, 2, 21, 22. null when the file has no layer table.
  data.innerCopper.sort((a, b) => a.layer - b.layer); // top to bottom
  let innerLayers = 0, hasLayerTable = false;
  for (const l of json.layers || []) {
    hasLayerTable = true;
    const p = String(l).split('~');
    const id = num(p[0]);
    if (id >= 21 && id <= 32 && p[3] === 'true') innerLayers++;
    // the table also names each layer and gives its editor colour
    const rec = data.innerCopper.find(r => r.layer === id);
    if (rec) { rec.name = p[1] || ''; rec.color = p[2] || ''; }
  }
  data.copperLayers = hasLayerTable ? 2 + innerLayers : null;

  data.stats = {
    components: data.components.length,
    vias: data.vias.length,
    tracks: data.copperTop.length + data.copperBottom.length +
      data.innerCopper.reduce((s, r) => s + r.tracks.length, 0),
    pads: data.components.reduce((s, c) => s + c.pads.length, 0) + data.pads.length,
    outlineLoops: data.outlineRings.length,
    holes: data.holes.length,
  };

  return data;
}

/** Chain open polylines into closed loops by matching endpoints. */
function stitchLoops(segs) {
  // quantize to 0.01 mm buckets so float noise in arc sampling can't break matches
  const key = p => `${Math.round(p.x * 100)},${Math.round(p.y * 100)}`;
  const ends = new Map();
  segs.forEach((s, si) => {
    const pts = s.pts;
    if (!pts || pts.length < 2) return;
    for (const which of [0, pts.length - 1]) {
      const k = key(pts[which]);
      if (!ends.has(k)) ends.set(k, []);
      ends.get(k).push({ si, which });
    }
  });
  const used = new Array(segs.length).fill(false);
  const failed = new Set();
  const loops = [];

  function walk(startSi, reverse) {
    const usedHere = [startSi];
    let pts = segs[startSi].pts.slice();
    if (reverse) pts.reverse();
    used[startSi] = true;
    let guard = 0;
    while (guard++ < 5000) {
      const headKey = key(pts[pts.length - 1]);
      const cands = (ends.get(headKey) || []).filter(c => !used[c.si] && !usedHere.includes(c.si));
      if (!cands.length) break;
      const c = cands[0];
      used[c.si] = true; usedHere.push(c.si);
      let npts = segs[c.si].pts.slice();
      if (key(npts[0]) === headKey) pts = pts.concat(npts.slice(1));
      else pts = pts.concat(npts.reverse().slice(1));
    }
    const closed = key(pts[0]) === key(pts[pts.length - 1]) && pts.length >= 4;
    if (!closed) {
      for (const si of usedHere) used[si] = false;
      return null;
    }
    return pts;
  }

  for (let i = 0; i < segs.length; i++) {
    if (used[i] || failed.has(i)) continue;
    const loop = walk(i, false) || walk(i, true);
    if (loop) loops.push(loop);
    else failed.add(i);
  }
  return loops;
}