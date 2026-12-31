/* geom.js — 2D geometry helpers for the EasyEDA viewer.
 * Everything works in "shape space": millimetres, Y-up.
 * (EasyEDA JSON uses Y-down; parser.js flips it once, here we stay Y-up.)
 */

/* ---------------- SVG-like path parsing ---------------- */

const TOKEN_RE = /([astzlvhqctsmaz])|([-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?)/gi;

const ARG_COUNT = {
  m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0,
};

/** Parse an SVG path `d` string into flattened subpaths.
 *  Returns [{ pts: [{x,y},...], closed: bool }]
 *  Curves and arcs are sampled into polylines. */
export function parsePathD(d) {
  const tokens = String(d).match(TOKEN_RE) || [];
  const subs = [];
  let cur = null;          // current subpath point list
  let cmd = null;          // current command letter, lowercase
  let cmdAbs = true;       // was the command uppercase (absolute)?
  let x = 0, y = 0;        // current point
  let prevC2 = null;       // last cubic 2nd control point (for S)
  let prevQ = null;        // last quadratic control point (for T/Q)
  let isCubic = false;

  const push = (px, py) => { cur.pts.push({ x: px, y: py }); };

  let ti = 0;
  while (ti < tokens.length) {
    const tk = tokens[ti];
    if (/[a-zA-Z]/.test(tk)) {
      cmdAbs = tk === tk.toUpperCase();
      cmd = tk.toLowerCase();
      ti++;
      if (cmd === 'z') {
        if (cur && cur.pts.length > 1) {
          const f = cur.pts[0], l = cur.pts[cur.pts.length - 1];
          if (f.x !== l.x || f.y !== l.y) cur.pts.push({ x: f.x, y: f.y });
          cur.closed = true;
        }
        if (cur && cur.pts.length) subs.push(cur);
        cur = null;
        cmd = null;
      }
      continue;
    }
    if (cmd == null) { ti++; continue; } // orphan number
    const n = ARG_COUNT[cmd];
    if (n === undefined || n === 0) { ti++; continue; }
    const args = [];
    while (args.length < n && ti < tokens.length && !/[a-zA-Z]/.test(tokens[ti])) {
      args.push(parseFloat(tokens[ti++]));
    }
    if (args.length < n) break; // malformed tail

    const isRel = !cmdAbs;

    switch (cmd) {
      case 'm': {
        const nx = isRel ? x + args[0] : args[0];
        const ny = isRel ? y + args[1] : args[1];
        if (cur && cur.pts.length) subs.push(cur);
        cur = { pts: [], closed: false };
        x = nx; y = ny;
        push(x, y);
        // implicit following pairs are line-to, same case as the M/m
        cmdAbs = cmdAbs; // unchanged
        prevC2 = prevQ = null;
        // mark continuation: next numbers with no letter should act as L
        cmd = 'l';
        break;
      }
      case 'l': {
        const nx = isRel ? x + args[0] : args[0];
        const ny = isRel ? y + args[1] : args[1];
        x = nx; y = ny; push(x, y);
        prevC2 = prevQ = null; isCubic = false;
        break;
      }
      case 'h': {
        x = isRel ? x + args[0] : args[0];
        push(x, y);
        prevC2 = prevQ = null; isCubic = false;
        break;
      }
      case 'v': {
        y = isRel ? y + args[0] : args[0];
        push(x, y);
        prevC2 = prevQ = null; isCubic = false;
        break;
      }
      case 'c': {
        let c1x, c1y, c2x, c2y, ex, ey;
        if (isRel) {
          c1x = x + args[0]; c1y = y + args[1];
          c2x = x + args[2]; c2y = y + args[3];
          ex = x + args[4]; ey = y + args[5];
        } else {
          c1x = args[0]; c1y = args[1]; c2x = args[2]; c2y = args[3];
          ex = args[4]; ey = args[5];
        }
        sampleCubic(cur, { x, y }, { x: c1x, y: c1y }, { x: c2x, y: c2y }, { x: ex, y: ey });
        x = ex; y = ey;
        prevC2 = { x: c2x, y: c2y }; prevQ = null; isCubic = true;
        break;
      }
      case 's': {
        let c2x, c2y, ex, ey, c1x, c1y;
        if (isRel) {
          c2x = x + args[0]; c2y = y + args[1]; ex = x + args[2]; ey = y + args[3];
        } else {
          c2x = args[0]; c2y = args[1]; ex = args[2]; ey = args[3];
        }
        if (isCubic && prevC2) { c1x = 2 * x - prevC2.x; c1y = 2 * y - prevC2.y; }
        else { c1x = x; c1y = y; }
        sampleCubic(cur, { x, y }, { x: c1x, y: c1y }, { x: c2x, y: c2y }, { x: ex, y: ey });
        x = ex; y = ey;
        prevC2 = { x: c2x, y: c2y }; prevQ = null; isCubic = true;
        break;
      }
      case 'q': {
        let qx, qy, ex, ey;
        if (isRel) { qx = x + args[0]; qy = y + args[1]; ex = x + args[2]; ey = y + args[3]; }
        else { qx = args[0]; qy = args[1]; ex = args[2]; ey = args[3]; }
        sampleQuad(cur, { x, y }, { x: qx, y: qy }, { x: ex, y: ey });
        x = ex; y = ey;
        prevQ = { x: qx, y: qy }; prevC2 = null; isCubic = false;
        break;
      }
      case 't': {
        let ex, ey, qx, qy;
        if (isRel) { ex = x + args[0]; ey = y + args[1]; }
        else { ex = args[0]; ey = args[1]; }
        if (prevQ && !isCubic) { qx = 2 * x - prevQ.x; qy = 2 * y - prevQ.y; }
        else { qx = x; qy = y; }
        sampleQuad(cur, { x, y }, { x: qx, y: qy }, { x: ex, y: ey });
        x = ex; y = ey;
        prevQ = { x: qx, y: qy }; prevC2 = null; isCubic = false;
        break;
      }
      case 'a': {
        const rx = Math.abs(args[0]), ry = Math.abs(args[1]);
        const rot = args[2], fA = args[3] !== 0, fS = args[4] !== 0;
        const ex = isRel ? x + args[5] : args[5];
        const ey = isRel ? y + args[6] : args[6];
        sampleArc(cur, { x, y }, rx, ry, rot, fA, fS, { x: ex, y: ey });
        x = ex; y = ey;
        prevC2 = prevQ = null; isCubic = false;
        break;
      }
      default:
        break;
    }
  }
  if (cur && cur.pts.length) subs.push(cur);
  return subs;
}

function sampleCubic(cur, p0, p1, p2, p3, n = 10) {
  for (let k = 1; k <= n; k++) {
    const t = k / n, mt = 1 - t;
    const a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
    cur.pts.push({
      x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
      y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
    });
  }
}

function sampleQuad(cur, p0, p1, p2, n = 8) {
  for (let k = 1; k <= n; k++) {
    const t = k / n, mt = 1 - t;
    cur.pts.push({
      x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
      y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
    });
  }
}

function sampleArc(cur, p1, rxIn, ryIn, rotDeg, fA, fS, p2) {
  let rx = rxIn, ry = ryIn;
  if (rx === 0 || ry === 0) { cur.pts.push({ x: p2.x, y: p2.y }); return; }
  const phi = (rotDeg * Math.PI) / 180;
  const cp = Math.cos(phi), sp = Math.sin(phi);
  const dx = (p1.x - p2.x) / 2, dy = (p1.y - p2.y) / 2;
  const x1p = cp * dx + sp * dy;
  const y1p = -sp * dx + cp * dy;
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }
  const sign = fA !== fS ? 1 : -1;
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  const co = den === 0 ? 0 : sign * Math.sqrt(Math.max(0, num / den));
  const cxp = (co * rx * y1p) / ry;
  const cyp = (co * -ry * x1p) / rx;
  const cx = cp * cxp - sp * cyp + (p1.x + p2.x) / 2;
  const cy = sp * cxp + cp * cyp + (p1.y + p2.y) / 2;

  const ang = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    let a = Math.acos(Math.max(-1, Math.min(1, dot / (len || 1))));
    if (ux * vy - uy * vx < 0) a = -a;
    return a;
  };
  const ux = (x1p - cxp) / rx, uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx, vy = (-y1p - cyp) / ry;
  let th1 = ang(1, 0, ux, uy);
  let dth = ang(ux, uy, vx, vy);
  if (!fS && dth > 0) dth -= 2 * Math.PI;
  if (fS && dth < 0) dth += 2 * Math.PI;
  const n = Math.max(4, Math.min(72, Math.ceil(Math.abs(dth) / (Math.PI / 30))));
  for (let k = 1; k <= n; k++) {
    const th = th1 + (dth * k) / n;
    cur.pts.push({
      x: cx + rx * Math.cos(th) * cp - ry * Math.sin(th) * sp,
      y: cy + rx * Math.cos(th) * sp + ry * Math.sin(th) * cp,
    });
  }
}

/* ---------------- polygon utilities ---------------- */

export function ringArea(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    a += (pts[j].x * pts[i].y - pts[i].x * pts[j].y);
  }
  return a / 2;
}

export function pointInRing(pt, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x, yi = pts[i].y, xj = pts[j].x, yj = pts[j].y;
    if ((yi > pt.y) !== (yj > pt.y) &&
        pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function ringCentroid(pts) {
  let cx = 0, cy = 0, a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const f = pts[j].x * pts[i].y - pts[i].x * pts[j].y;
    a += f; cx += (pts[j].x + pts[i].x) * f; cy += (pts[j].y + pts[i].y) * f;
  }
  a /= 2;
  if (Math.abs(a) < 1e-12) {
    // degenerate: average
    cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    return { x: cx, y: cy };
  }
  return { x: cx / (6 * a), y: cy / (6 * a) };
}

export function ensureCCW(pts) { return ringArea(pts) < 0 ? pts.slice().reverse() : pts; }
export function ensureCW(pts) { return ringArea(pts) > 0 ? pts.slice().reverse() : pts; }

export function bboxOfRings(rings) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of rings) for (const p of r.pts ?? r) {
    if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

/** True when ring `inner` sits inside `outer`. Test several of the ring's
 *  own vertices: a concave ring's centroid can fall outside it, and a long
 *  clearance slot's centroid can coincidentally land inside a neighbouring
 *  slot, which used to misclassify one hole as an island of copper. */
function ringInside(outer, inner) {
  const n = inner.length;
  const step = Math.max(1, Math.floor(n / 16));
  let inside = 0, count = 0;
  for (let k = 0; k < n; k += step) {
    count++;
    if (pointInRing(inner[k], outer)) inside++;
  }
  return inside * 2 > count;
}

/** Group flat rings into {outer, holes[]} structures by geometric containment. */
export function nestRings(rings) {
  // rings: [{pts, closed?}] — keep only rings with >=3 points
  const rs = rings.filter(r => r.pts && r.pts.length >= 3).map(r => ({ pts: r.pts, area: Math.abs(ringArea(r.pts)) }));
  rs.sort((a, b) => b.area - a.area);
  const depth = new Array(rs.length).fill(0);
  const parent = new Array(rs.length).fill(-1);
  for (let i = 0; i < rs.length; i++) {
    for (let j = 0; j < rs.length; j++) {
      if (i === j) continue;
      // a parent encloses the ring and is strictly larger (or equal area
      // duplicate rings are ignored); checking only smaller rings inverted
      // the hierarchy and turned every nested hole into an island
      if (rs[j].area >= rs[i].area && ringInside(rs[j].pts, rs[i].pts)) {
        if (parent[i] === -1 || rs[j].area < rs[parent[i]].area) { parent[i] = j; }
      }
    }
  }
  for (let i = 0; i < rs.length; i++) {
    let d = 0, p = parent[i];
    while (p !== -1) { d++; p = parent[p]; }
    depth[i] = d;
  }
  const outers = [];
  for (let i = 0; i < rs.length; i++) {
    if (depth[i] % 2 === 0) outers.push({ outer: rs[i], holes: [] });
  }
  for (let i = 0; i < rs.length; i++) {
    if (depth[i] % 2 === 1) {
      const p = parent[i];
      // find the outer entry containing this ring
      for (const o of outers) if (o.outer === rs[p] || (p >= 0 && depth[p] % 2 === 0 && o.outer === rs[p])) { o.holes.push(rs[i]); break; }
      if (!outers.some(o => o.holes.includes(rs[i]))) {
        // fallback: attach to smallest containing outer
        let best = null;
        for (const o of outers) if (ringInside(o.outer.pts, rs[i].pts)) {
          if (!best || o.outer.area < best.outer.area) best = o;
        }
        if (best) best.holes.push(rs[i]); else outers.push({ outer: rs[i], holes: [] });
      }
    }
  }
  return outers.filter(o => o.outer.pts.length >= 3);
}

export function circleRing(cx, cy, r, seg = 48) {
  const pts = [];
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return pts;
}

/** Does the circle touch a convex polygon of [x, y, z] points? */
function circleTouches(poly, { x, y, r }) {
  let pos = false, neg = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = poly[j], dx = poly[i][0] - ax, dy = poly[i][1] - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    if (Math.hypot(ax + t * dx - x, ay + t * dy - y) < r) return true;
    if (dx * (y - ay) - dy * (x - ax) > 0) pos = true; else neg = true;
  }
  return pos !== neg;   // centre inside
}

/** Convex polygon minus a convex counter-clockwise ring, as convex pieces. */
function subtractRing(poly, ring) {
  const pieces = [];
  for (let i = 0; i < ring.length && poly.length > 2; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const side = (p) => (b.x - a.x) * (p[1] - a.y) - (b.y - a.y) * (p[0] - a.x);
    const inside = [], outside = [];
    for (let j = 0; j < poly.length; j++) {
      const p = poly[j], q = poly[(j + 1) % poly.length], sp = side(p), sq = side(q);
      (sp >= 0 ? inside : outside).push(p);
      if ((sp >= 0) !== (sq >= 0)) {
        const t = sp / (sp - sq), m = p.map((v, k) => v + (q[k] - v) * t);
        inside.push(m);
        outside.push(m);
      }
    }
    if (outside.length > 2) pieces.push(outside);
    poly = inside;
  }
  return pieces;
}

/** Cut round holes [{ x, y, r }] out of flat triangles (xyz triples). `ids`,
 *  one value per triangle, is updated in place to match the result. */
export function cutHoles(tris, holes, ids = null) {
  const rings = holes.map((h) => circleRing(h.x, h.y, h.r, 24));
  const out = [], outIds = [];
  for (let i = 0; i < tris.length; i += 9) {
    let pieces = [[0, 3, 6].map((k) => [tris[i + k], tris[i + k + 1], tris[i + k + 2]])];
    const xs = pieces[0].map((p) => p[0]), ys = pieces[0].map((p) => p[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    holes.forEach((h, n) => {
      if (h.x + h.r < x0 || h.x - h.r > x1 || h.y + h.r < y0 || h.y - h.r > y1) return;
      pieces = pieces.flatMap((p) => (circleTouches(p, h) ? subtractRing(p, rings[n]) : [p]));
    });
    for (const p of pieces) for (let k = 2; k < p.length; k++) {
      out.push(...p[0], ...p[k - 1], ...p[k]);
      if (ids) outIds.push(ids[i / 9]);
    }
  }
  if (ids) {
    ids.length = 0;
    for (const id of outIds) ids.push(id);
  }
  return new Float32Array(out);
}

/* ---------------- stroke triangulation ---------------- */

/** Build a triangle soup (positions Float32Array) for polylines drawn with
 *  a given width and round joints/caps. All at height z. */
/* ---------------- stroke outline contours ---------------- */

/** Half-circle cap arc around `c` starting at `a`, sweeping `sign`*PI.
 *  The sweep sign must be passed explicitly: left/right stroke offsets sit
 *  exactly PI apart, so any derived-direction test is ambiguous at PI. */
function capArc(c, a, segs, sign) {
  const r = Math.hypot(a.x - c.x, a.y - c.y);
  if (r < 1e-9) return [];
  const a0 = Math.atan2(a.y - c.y, a.x - c.x);
  const d = sign * Math.PI;
  const pts = [];
  for (let k = 1; k < segs; k++) {
    const t = a0 + (d * k) / segs;
    pts.push({ x: c.x + Math.cos(t) * r, y: c.y + Math.sin(t) * r });
  }
  return pts;
}

/** Build stroke-region outlines for polylines (hw = half width).
 *  Returns [{ pts, hole? }]: one simple closed loop per stroke; `hole` holds
 *  the inner loop when a closed path is stroked into a ring. Miter joins are
 *  clamped to 4x, open paths get round caps. */
export function strokeContours(polylines, hw, capArcSegs = 8) {
  const out = [];
  for (const pl of polylines) {
    const pts = (pl.pts ?? pl).map(p => ({ x: p.x, y: p.y }));
    const closed = !!pl.closed && pts.length > 2;
    const n = pts.length;
    if (n < 2) continue;
    const segs = closed ? n : n - 1;
    if (segs < 1) continue;

    // NB: for OPEN paths the segment indices must clamp, not wrap — wrapping
    // makes the last vertex use the reversed first segment and flips its
    // normal, swapping the left/right offset sides into a bowtie contour
    const dirAt = (i) => {
      const ia = closed ? ((i % n) + n) % n : Math.min(i, n - 2);
      const ib = closed ? (((i + 1) % n) + n) % n : Math.min(i + 1, n - 1);
      const a = pts[ia], b = pts[ib];
      const dx = b.x - a.x, dy = b.y - a.y;
      const L = Math.hypot(dx, dy) || 1;
      return { x: dx / L, y: dy / L };
    };
    const nrmAt = (i) => { const d = dirAt(i); return { x: -d.y, y: d.x }; };

    // per-vertex miter normals (bisector of adjacent segment normals)
    const mits = [];
    for (let i = 0; i < n; i++) {
      const ni = nrmAt(i);
      let m = ni, scale = 1;
      if (closed || (i > 0 && i < n - 1)) {
        const nm = nrmAt(i - 1);
        const bx = nm.x + ni.x, by = nm.y + ni.y;
        const bl = Math.hypot(bx, by);
        if (bl > 1e-6) {
          m = { x: bx / bl, y: by / bl };
          const dot = m.x * ni.x + m.y * ni.y;
          scale = 1 / Math.max(0.35, dot);
        }
      }
      // clamp low: glyph corners are sharp and unclamped miters spike
      mits.push({ m, scale: Math.min(scale, 2) });
    }

    const left = [], right = [];
    for (let i = 0; i < n; i++) {
      const s = hw * mits[i].scale;
      left.push({ x: pts[i].x + mits[i].m.x * s, y: pts[i].y + mits[i].m.y * s });
      right.push({ x: pts[i].x - mits[i].m.x * s, y: pts[i].y - mits[i].m.y * s });
    }

    if (closed) {
      // for a CCW centreline the left normal points inward, so the outward
      // offset loop is `right` (and vice versa)
      const area = ringArea(pts);
      const outer = area >= 0 ? right : left;
      const inner = area >= 0 ? left : right;
      // A valid inner boundary sits exactly hw away from the centreline; once
      // hw exceeds the local radius the offset loop folds through the centre
      // and the stroke region is solid (no hole).
      let innerOk = Math.abs(ringArea(inner)) > 1e-9;
      if (innerOk) {
        const step = Math.max(1, Math.floor(inner.length / 8));
        for (let k = 0; k < inner.length && innerOk; k += step) {
          if (Math.abs(distToPolyline(inner[k], pts, true) - hw) > 0.2 * hw + 1e-6) innerOk = false;
        }
      }
      if (!innerOk) out.push({ pts: outer });
      else out.push({ pts: outer, hole: inner });
      continue;
    }

    // both caps bulge away from the path (end cap outward along +d, start cap
    // outward along -d0); with this walk order that is sign -1 for both
    const contour = [];
    contour.push(...left);                                     // left[0..n-1]
    contour.push(...capArc(pts[n - 1], left[n - 1], capArcSegs, -1));
    contour.push(...right.slice(0, n - 1).reverse());         // right[n-2..0]
    contour.push(...capArc(pts[0], right[0], capArcSegs, -1));
    out.push({ pts: contour });
  }
  return out;
}

function distToPolyline(p, pts, closed) {
  let best = Infinity;
  const n = pts.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const qx = a.x + dx * t - p.x, qy = a.y + dy * t - p.y;
    const d = Math.hypot(qx, qy);
    if (d < best) best = d;
  }
  return best;
}

/** Deduplicate a point list that may contain consecutive duplicates. */
export function cleanPts(pts, eps = 1e-6) {
  const out = [];
  for (const p of pts) {
    const l = out[out.length - 1];
    if (!l || Math.abs(l.x - p.x) > eps || Math.abs(l.y - p.y) > eps) out.push(p);
  }
  if (out.length > 1) {
    const f = out[0], l = out[out.length - 1];
    if (Math.abs(f.x - l.x) < eps && Math.abs(f.y - l.y) < eps) out.pop();
  }
  return out;
}