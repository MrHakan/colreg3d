/* ==========================================================================
   COLREG 3D — Procedural ship library
   --------------------------------------------------------------------------
   Every vessel in the app is built from code: a lofted hull with real
   sections (flat bottom, bilge radius, flared bow, raked stem, transom and
   sheer), antifouling / boot-top / topside colour bands, and a
   type-specific superstructure. Parts are merged per material into single
   vertex-coloured meshes, so a 300 m container ship carrying hundreds of
   containers costs two or three draw calls.

   Each design also returns its light MOUNTS — where the masthead, side,
   stern, towing, anchor and all-round lights physically sit on that hull,
   following Annex I (masthead spacing, sidelight height, sternlight aft).
   sim-core.js turns a COLREG configuration plus mounts into positioned
   lights, and the regression tests check the Annex I geometry of every
   design.

   Frame: +Z bow, +Y up, starboard is −X (see navigation.js). The design
   waterline is y = 0. Three.js is passed in, so this module also runs in
   Node for the tests.
   ========================================================================== */

import { STARBOARD_X } from './navigation.js';
import { mulberry32, pick, between } from './sim-core.js';

const PORT_X = -STARBOARD_X;   // +1
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/* ── Shared materials ──────────────────────────────────────────────────── */

/**
 * One set per scene. `paint` carries hulls and structures; `glow` carries
 * windows and deck lamps and is dark glass by day, lit by night; `sail` is
 * double-sided canvas.
 */
export function createShipMaterials(THREE, { emissive = 0x0a0f16 } = {}) {
  const paint = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0.05, emissive });
  const glow = new THREE.MeshBasicMaterial({ vertexColors: true });
  const sail = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.95, side: THREE.DoubleSide, emissive
  });
  const cargo = createCargoMaterial(THREE, emissive);
  const night = new THREE.Color(1.0, 0.8, 0.52);
  const day = new THREE.Color(0.1, 0.13, 0.17);
  const api = {
    paint, glow, sail, cargo,
    /** @param {number} t 0 = night, 1 = day */
    setDaylight(t) { glow.color.copy(night).lerp(day, clamp(t, 0, 1)); },
    dispose() { paint.dispose(); glow.dispose(); sail.dispose(); cargo.dispose(); }
  };
  api.setDaylight(0);
  return api;
}

/**
 * Freight containers drawn as merged stacks: one box per run of rows and
 * tiers. The shader puts back what the merge loses: the seams between
 * boxes (2.44 m rows, 2.59 m tiers), corrugated side and end walls, and a
 * darker band along the bottom rail. Pattern detail fades out once a rib
 * is smaller than a pixel, so distant stacks do not shimmer.
 */
function createCargoMaterial(THREE, emissive) {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.15, emissive });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', `attribute vec3 aBoxMin;
attribute vec3 aBoxSize;
varying vec3 vCargo;
varying vec3 vCargoSize;
varying vec3 vCargoN;
void main() {`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
\tvCargo = position - aBoxMin;
\tvCargoSize = aBoxSize;
\tvCargoN = normal;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', `varying vec3 vCargo;
varying vec3 vCargoSize;
varying vec3 vCargoN;
float cargoSeam(float c, float pitch) {
  float d = abs(fract(c / pitch + 0.5) - 0.5) * pitch;
  float w = fwidth(c);
  // Fades out once a box is only a few pixels across, so stacks keep their colour.
  return (1.0 - smoothstep(0.04, 0.08 + w, d)) * (1.0 - smoothstep(pitch * 0.15, pitch * 0.5, w));
}
float cargoRibs(float c, float pitch) {
  float aa = 1.0 - smoothstep(pitch * 0.25, pitch * 0.6, fwidth(c));
  return mix(1.0, 0.8 + 0.2 * (0.5 + 0.5 * sin(c * 6.2831853 / pitch)), aa);
}
void main() {`)
      .replace('#include <color_fragment>', `#include <color_fragment>
\t{
\t\tvec3 n = abs(normalize(vCargoN));
\t\tvec3 c = vCargo;
\t\tvec3 size = max(vCargoSize, vec3(0.5));
\t\t// Boxes lying along x (yard stacks) swap axes so z is always the long one.
\t\tif (size.x > size.z) { n = n.zyx; c = c.zyx; size = size.zyx; }
\t\tfloat colW = size.x / max(1.0, floor(size.x / 2.4 + 0.5));
\t\tfloat tierH = size.y / max(1.0, floor(size.y / 2.55 + 0.5));
\t\tfloat shade = 1.0;
\t\tif (n.x > 0.5) {
\t\t\tshade *= cargoRibs(c.z, 0.3);
\t\t\tshade *= 1.0 - 0.6 * cargoSeam(c.y, tierH);
\t\t\tshade *= 1.0 - 0.25 * (1.0 - smoothstep(0.0, 0.25, fract(c.y / tierH) * tierH));
\t\t} else if (n.z > 0.5) {
\t\t\tshade *= cargoRibs(c.x, 0.32);
\t\t\tshade *= 1.0 - 0.6 * max(cargoSeam(c.y, tierH), cargoSeam(c.x, colW));
\t\t} else if (n.y > 0.5) {
\t\t\tshade *= mix(1.0, cargoRibs(c.z, 0.55), 0.6);
\t\t\tshade *= 1.0 - 0.55 * cargoSeam(c.x, colW);
\t\t\tshade *= 1.06;
\t\t}
\t\tdiffuseColor.rgb *= shade;
\t}`);
  };
  mat.customProgramCacheKey = () => 'cargo-v2';
  return mat;
}

/* ── Part builder: merges transformed primitives per material ──────────── */

export function createPartBuilder(THREE) {
  const buckets = new Map();
  const m4 = new THREE.Matrix4();
  const n3 = new THREE.Matrix3();
  const q = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const p = new THREE.Vector3();
  const s = new THREE.Vector3();
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  const c = new THREE.Color();
  const unit = {
    box: new THREE.BoxGeometry(1, 1, 1),
    cyl: new THREE.CylinderGeometry(0.5, 0.5, 1, 12),
    cyl6: new THREE.CylinderGeometry(0.5, 0.5, 1, 6),
    sphere: new THREE.SphereGeometry(0.5, 16, 10),
    cone: new THREE.ConeGeometry(0.5, 1, 12),
    plane: new THREE.PlaneGeometry(1, 1)
  };

  /** Adds any geometry. Use only positive scales: a mirror flips winding. */
  function add(geo, o = {}) {
    const name = o.bucket ?? 'paint';
    let b = buckets.get(name);
    if (!b) buckets.set(name, b = { pos: [], nor: [], col: [], idx: [], count: 0, bmin: null, bsize: null });
    // Cargo boxes carry their own corner and size for the container shader.
    if (o.boxMin && !b.bmin) { b.bmin = new Array(b.count * 3).fill(0); b.bsize = new Array(b.count * 3).fill(1); }
    const r = o.rot ?? [0, 0, 0];
    euler.set(r[0], r[1], r[2], 'YXZ');
    q.setFromEuler(euler);
    m4.compose(p.fromArray(o.at ?? [0, 0, 0]), q, s.fromArray(o.scale ?? [1, 1, 1]));
    n3.getNormalMatrix(m4);
    const P = geo.attributes.position;
    const N = geo.attributes.normal;
    const C = geo.attributes.color;
    if (!C) c.set(o.color ?? 0xffffff);
    const base = b.count;
    for (let i = 0; i < P.count; i++) {
      v.fromBufferAttribute(P, i).applyMatrix4(m4);
      b.pos.push(v.x, v.y, v.z);
      if (N) { n.fromBufferAttribute(N, i).applyMatrix3(n3).normalize(); b.nor.push(n.x, n.y, n.z); }
      else b.nor.push(0, 1, 0);
      if (C) b.col.push(C.getX(i), C.getY(i), C.getZ(i));
      else b.col.push(c.r, c.g, c.b);
      if (b.bmin) {
        b.bmin.push(...(o.boxMin ?? [0, 0, 0]));
        b.bsize.push(...(o.boxSize ?? [1, 1, 1]));
      }
    }
    if (geo.index) for (let i = 0; i < geo.index.count; i++) b.idx.push(base + geo.index.getX(i));
    else for (let i = 0; i < P.count; i++) b.idx.push(base + i);
    b.count += P.count;
  }

  return {
    THREE,
    add,
    box(w, h, d, at, color, o = {}) { add(unit.box, { ...o, at, scale: [w, h, d], color }); },
    /** A run of freight containers (one or more rows × tiers) as one box. */
    cargo(w, h, d, at, color, o = {}) {
      add(unit.box, {
        ...o, bucket: 'cargo', at, scale: [w, h, d], color,
        boxMin: [at[0] - w / 2, at[1] - h / 2, at[2] - d / 2], boxSize: [w, h, d]
      });
    },
    /** Elliptic cylinder, axis vertical unless `rot` is given. */
    cyl(w, h, d, at, color, o = {}) { add(o.seg === 6 ? unit.cyl6 : unit.cyl, { ...o, at, scale: [w, h, d], color }); },
    rod(r, h, at, color, o = {}) { add(unit.cyl6, { ...o, at, scale: [r * 2, h, r * 2], color }); },
    taper(rTop, rBottom, h, at, color, o = {}) {
      const g = new THREE.CylinderGeometry(rTop, rBottom, h, o.seg ?? 12);
      add(g, { ...o, at, color }); g.dispose();
    },
    sphere(w, h, d, at, color, o = {}) { add(unit.sphere, { ...o, at, scale: [w, h, d], color }); },
    cone(r, h, at, color, o = {}) { add(unit.cone, { ...o, at, scale: [r * 2, h, r * 2], color }); },
    plane(w, h, at, color, o = {}) { add(unit.plane, { ...o, at, scale: [w, h, 1], color }); },
    finish() {
      const out = {};
      for (const [name, b] of buckets) {
        if (!b.count) continue;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
        g.setAttribute('normal', new THREE.Float32BufferAttribute(b.nor, 3));
        g.setAttribute('color', new THREE.Float32BufferAttribute(b.col, 3));
        if (b.bmin) {
          g.setAttribute('aBoxMin', new THREE.Float32BufferAttribute(b.bmin, 3));
          g.setAttribute('aBoxSize', new THREE.Float32BufferAttribute(b.bsize, 3));
        }
        g.setIndex(b.idx);
        g.computeBoundingSphere();
        out[name] = g;
      }
      Object.values(unit).forEach((g) => g.dispose());
      buckets.clear();
      return out;
    }
  };
}

/* ── Hull lofting ──────────────────────────────────────────────────────── */

/** Plan-form fractions for station u (0 = stern, 1 = stem). */
function hullForm(h, u) {
  const bow = h.bow ?? 0.2, stern = h.stern ?? 0.12, transom = h.transom ?? 0.7;
  const flare = h.flare ?? 1, fine = h.fine ?? 1.8, T = h.T;
  let w = 1, wd = 1, wb = 1, keel = -T;
  if (u > 1 - bow) {
    const t = clamp((u - (1 - bow)) / bow, 0, 1);
    w = Math.pow(Math.max(0, 1 - Math.pow(t, fine)), 0.7);
    wd = Math.pow(Math.max(0, 1 - Math.pow(t, fine + 0.8 * flare)), 0.55);
    wb = Math.pow(1 - t, 1.6);
    keel = -T + T * 0.55 * t * t * t;
  } else if (u < stern) {
    const t = clamp((stern - u) / stern, 0, 1);
    w = 1 - (1 - transom) * t * t;
    wd = 1 - (1 - transom) * t * t * 0.7;
    wb = 1 - 0.85 * t;
    keel = -T + T * (h.sternRise ?? 0.8) * smooth(0, 1, t);
  }
  const fb = h.D - h.T;
  const sheerF = h.sheerFwd ?? h.D * 0.1;
  const sheerA = h.sheerAft ?? h.D * 0.04;
  const deck = fb + sheerF * Math.max(0, (u - 0.5) / 0.5) ** 2 + sheerA * Math.max(0, (0.3 - u) / 0.3) ** 2;
  return { w, wd: Math.max(wd, w), wb, keel, deck };
}

/** Station parameter for a longitudinal position (waterline-length based). */
function stationAt(h, z) {
  const z0 = -h.L / 2 + (h.overhang ?? 0.02) * h.L;
  const z1 = h.L / 2 - (h.rake ?? 0.025) * h.L;
  return clamp((z - z0) / (z1 - z0), 0, 1);
}

/** Deck height (sheer included) and deck half-breadth at a z position. */
export function hullDeckAt(h, z) { return hullForm(h, stationAt(h, z)).deck; }
export function hullHalfBreadthAt(h, z) {
  return Math.max(0, hullForm(h, stationAt(h, z)).wd * h.B / 2 - (h.bulwark ? 0.25 : 0));
}

/**
 * Lofted hull as one indexed BufferGeometry with a colour attribute.
 * Sections: centreline keel → flat of bottom → bilge arc → vertical side →
 * flare to the deck edge, with duplicated rows at each colour band so the
 * antifouling, boot-top, topside and optional stripe stay crisp.
 */
export function hullGeometry(THREE, h) {
  const { L, B } = h;
  const half = B / 2;
  const S = h.stations ?? 40;
  const rakeL = (h.rake ?? 0.025) * L;
  const overL = (h.overhang ?? 0.02) * L;
  const z0 = -L / 2 + overL;
  const z1 = L / 2 - rakeL;
  const bilge = h.bilge ?? 0.22;
  const col = (hex) => new THREE.Color(hex);
  const C = {
    bottom: col(h.colors?.bottom ?? 0x7d2c26),
    boot: col(h.colors?.boot ?? 0x17191c),
    top: col(h.colors?.top ?? 0x24364d),
    deck: col(h.colors?.deck ?? 0x5d625c)
  };
  const stripe = h.colors?.stripe != null ? col(h.colors.stripe) : null;
  const stripeH = h.stripeHeight ?? 1;
  const bulwark = h.bulwark ?? 0;

  const rings = [];
  for (let i = 0; i <= S; i++) {
    const u = i / S;
    const f = hullForm(h, u);
    const hw = f.w * half;
    const hd = f.wd * half;
    const deckY = f.deck;
    let hb = hw * (1 - bilge) * f.wb;
    const r = Math.max(0.05, Math.min(hw - hb, -f.keel * 0.9));
    hb = Math.max(0, hw - r);
    const side = (y) => (y <= 0 ? hw : hw + (hd - hw) * Math.pow(clamp(y / deckY, 0, 1), 1.6));
    const inner = Math.max(0, hd - 0.25);
    const pts = [[0, f.keel, C.bottom], [hb, f.keel, C.bottom]];
    for (const a of [0.33, 0.66]) {
      const th = (a * Math.PI) / 2;
      pts.push([hb + r * Math.sin(th), f.keel + r * (1 - Math.cos(th)), C.bottom]);
    }
    const yBilge = f.keel + r;
    pts.push([hw, yBilge, C.bottom]);
    const yA = Math.max(yBilge, -0.7);
    pts.push([side(yA), yA, C.bottom], [side(yA), yA, C.boot]);
    const yB = Math.max(yA, 0.6);
    pts.push([side(yB), yB, C.boot], [side(yB), yB, C.top]);
    if (stripe && h.stripeAtSheer) {
      const s0 = Math.max(yB, deckY - stripeH);
      const yM = Math.max(yB, (yB + s0) / 2);
      pts.push([side(yM), yM, C.top], [side(s0), s0, C.top], [side(s0), s0, stripe], [hd, deckY, stripe]);
      if (bulwark) pts.push([hd, deckY + bulwark, stripe], [inner, deckY + bulwark, stripe], [inner, deckY, C.top]);
    } else {
      const s0 = stripe ? Math.max(yB, deckY - stripeH * 1.9) : deckY;
      const yM = Math.max(yB, (yB + s0) / 2);
      pts.push([side(yM), yM, C.top]);
      if (stripe) {
        const s1 = Math.max(s0, deckY - stripeH * 0.7);
        pts.push([side(s0), s0, C.top], [side(s0), s0, stripe], [side(s1), s1, stripe], [side(s1), s1, C.top]);
      }
      pts.push([hd, deckY, C.top]);
      if (bulwark) pts.push([hd, deckY + bulwark, C.top], [inner, deckY + bulwark, C.top], [inner, deckY, C.top]);
    }
    // Rake the stem and overhang the stern: shift each point by its height.
    const zb = z0 + u * (z1 - z0);
    const span = Math.max(0.01, deckY - f.keel);
    const bowShear = smooth(1 - (h.bow ?? 0.2), 1, u);
    const sternShear = smooth(h.stern ?? 0.12, 0, u);
    const ring = pts.map(([x, y, colour]) => {
      const hn = clamp((y - f.keel) / span, 0, 1);
      return [x, y, zb + rakeL * hn * bowShear - overL * hn * sternShear, colour];
    });
    rings.push({ ring, deckY, keel: f.keel, hd: bulwark ? inner : hd });
  }

  const R = rings[0].ring.length;
  const pos = [];
  const cols = [];
  const idx = [];
  const vert = (x, y, z, colour) => {
    pos.push(x, y, z); cols.push(colour.r, colour.g, colour.b);
    return pos.length / 3 - 1;
  };

  // Shell plating, both sides. Winding derived for outward normals.
  for (const sign of [PORT_X, STARBOARD_X]) {
    const base = pos.length / 3;
    for (const { ring } of rings) for (const [x, y, z, colour] of ring) vert(sign * x, y, z, colour);
    for (let i = 0; i < S; i++) {
      for (let j = 0; j < R - 1; j++) {
        const a = base + i * R + j, b = a + R, c = b + 1, d = a + 1;
        if (sign > 0) idx.push(a, c, b, a, d, c);
        else idx.push(a, b, c, a, c, d);
      }
    }
  }

  // Deck with camber.
  const deckBase = pos.length / 3;
  const camber = h.B * 0.008;
  for (const { ring, deckY, hd } of rings) {
    const z = ring[R - 1][2];
    vert(STARBOARD_X * hd, deckY, z, C.deck);       // −X edge
    vert(0, deckY + camber, z, C.deck);
    vert(PORT_X * hd, deckY, z, C.deck);            // +X edge
  }
  for (let i = 0; i < S; i++) {
    const L0 = deckBase + i * 3, C0 = L0 + 1, R0 = L0 + 2;
    const L1 = L0 + 3, C1 = L1 + 1, R1 = L1 + 2;
    idx.push(L0, C1, C0, L0, L1, C1, C0, R1, R0, C0, C1, R1);
  }

  // Transom: fan from the section centre.
  const first = rings[0];
  const zO = first.ring.reduce((sum, p) => sum + p[2], 0) / R;
  const O = vert(0, (first.keel + first.deckY) / 2, zO, C.top);
  const portIdx = first.ring.map(([x, y, z, colour]) => vert(PORT_X * x, y, z, colour));
  const stbdIdx = first.ring.map(([x, y, z, colour]) => vert(STARBOARD_X * x, y, z, colour));
  for (let j = 0; j < R - 1; j++) {
    idx.push(O, portIdx[j + 1], portIdx[j]);
    idx.push(O, stbdIdx[j], stbdIdx[j + 1]);
  }
  idx.push(O, stbdIdx[R - 1], portIdx[R - 1]);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/* ── Superstructure helpers ────────────────────────────────────────────── */

const WHITE = 0xe9e9e4;
const LIT = [0xffffff, 0xfff1d6, 0xdfeaff];
const DARK_GLASS = 0x262c33;

function litColour(rng, p) {
  return rng() < p ? pick(rng, LIT) : DARK_GLASS;
}

/** Row of window panes on a side wall at x (sign picks the facing). */
function windowsSide(b, rng, { x, y, z0, z1, h, seg = 4, lit = 0.6 }) {
  const facing = x >= 0 ? Math.PI / 2 : -Math.PI / 2;
  const count = Math.max(1, Math.round((z1 - z0) / seg));
  const len = (z1 - z0) / count;
  for (let i = 0; i < count; i++) {
    b.plane(len * 0.82, h, [x + Math.sign(x || 1) * 0.04, y, z0 + len * (i + 0.5)], litColour(rng, lit),
      { bucket: 'glow', rot: [0, facing, 0] });
  }
}

/** Row of window panes on a fore/aft wall at z, facing +Z (dir 1) or −Z. */
function windowsEnd(b, rng, { z, y, w, h, dir = 1, seg = 3, lit = 0.6 }) {
  const count = Math.max(1, Math.round(w / seg));
  const len = w / count;
  for (let i = 0; i < count; i++) {
    b.plane(len * 0.82, h, [-w / 2 + len * (i + 0.5), y, z + dir * 0.04], litColour(rng, lit),
      { bucket: 'glow', rot: [0, dir > 0 ? 0 : Math.PI, 0] });
  }
}

/**
 * Stacked accommodation block with a bridge on top and wings to `wings`
 * breadth. Returns heights and the conning position.
 */
function accommodation(b, rng, o) {
  const hL = o.hL ?? 2.8;
  const colour = o.color ?? WHITE;
  let y = o.y0;
  for (let k = 0; k < o.levels; k++) {
    const inset = k >= o.levels - 2 ? (o.stepIn ?? 0) : 0;
    const w = o.width - inset;
    b.box(w, hL, o.depth, [0, y + hL / 2, o.zFront - o.depth / 2], colour);
    const wy = y + hL * 0.58;
    windowsEnd(b, rng, { z: o.zFront, y: wy, w: w * 0.86, h: hL * 0.34, lit: o.lit ?? 0.55 });
    windowsEnd(b, rng, { z: o.zFront - o.depth, y: wy, w: w * 0.7, h: hL * 0.34, dir: -1, lit: (o.lit ?? 0.55) * 0.6 });
    for (const sx of [PORT_X, STARBOARD_X]) {
      windowsSide(b, rng, { x: sx * w / 2, y: wy, z0: o.zFront - o.depth + 0.8, z1: o.zFront - 0.8, h: hL * 0.34, lit: o.lit ?? 0.55 });
    }
    y += hL;
  }
  const bridgeFloor = y;
  const bd = Math.min(o.depth, o.bridgeDepth ?? 8);
  const bh = 3;
  b.box(o.width * 0.94, bh, bd, [0, y + bh / 2, o.zFront - bd / 2], colour);
  // Bridge windows: dark, as on a real bridge at night.
  b.plane(o.width * 0.88, 1.3, [0, y + 1.85, o.zFront + 0.05], 0x1c2228, { bucket: 'glow' });
  for (const sx of [PORT_X, STARBOARD_X]) {
    b.plane(bd * 0.8, 1.3, [sx * (o.width * 0.47 + 0.05), y + 1.85, o.zFront - bd / 2], 0x1c2228,
      { bucket: 'glow', rot: [0, sx > 0 ? Math.PI / 2 : -Math.PI / 2, 0] });
  }
  if (o.wings) {
    b.box(o.wings, 0.35, 3.2, [0, y + 0.15, o.zFront - 1.6], colour);
    b.box(o.wings, 1.1, 0.15, [0, y + 0.85, o.zFront - 0.05], colour);
  }
  const roof = y + bh;
  b.box(o.width * 0.96, 0.3, bd + 0.6, [0, roof + 0.15, o.zFront - bd / 2], 0xbfc3c4);
  return {
    bridgeFloor, roof: roof + 0.3,
    bridgeZ: o.zFront - bd / 2,
    eye: [0, bridgeFloor + 1.75, o.zFront + 0.35]
  };
}

function funnel(b, { z, y0, h, w, d, color = WHITE, band = null, cap = 0x1b1c1e }) {
  b.cyl(w, h, d, [0, y0 + h / 2, z], color);
  if (band != null) b.cyl(w * 1.01, h * 0.2, d * 1.01, [0, y0 + h * 0.62, z], band);
  b.cyl(w * 1.02, h * 0.1, d * 1.02, [0, y0 + h * 0.95, z], cap);
  return y0 + h;
}

function mast(b, { x = 0, z, y0, y1, r = 0.22, color = 0xd8d4c8, yard = 0 }) {
  b.rod(r, y1 - y0, [x, (y0 + y1) / 2, z], color);
  if (yard) b.box(yard, 0.18, 0.25, [x, y1 - Math.min(2, (y1 - y0) * 0.2), z], color);
}

function radarScanner(b, at, size = 4) {
  b.box(size, 0.22, 0.35, at, 0x2a2d31);
}

function lifeboats(b, { z0, z1, y, x, count }) {
  const step = (z1 - z0) / count;
  for (let i = 0; i < count; i++) {
    for (const sx of [PORT_X, STARBOARD_X]) {
      b.sphere(2.2, 1.7, step * 0.8, [sx * x, y, z0 + step * (i + 0.5)], 0xf07a1d);
    }
  }
}

/** Light mounts shared by most designs, from a handful of key positions. */
function mountsFrom(o) {
  const step = o.step ?? 2;
  return {
    mastheadFwd: o.mastheadFwd ?? null,
    mastheadAft: o.mastheadAft ?? null,
    side: o.side,
    stern: o.stern,
    towing: o.towing ?? [o.stern[0], o.stern[1] + step, o.stern[2]],
    stack: o.stack,
    anchorFwd: o.anchorFwd,
    anchorAft: o.anchorAft ?? null,
    combined: o.combined ?? null,
    shapes: o.shapes ?? o.stack,
    eye: o.eye ?? [0, o.stack.top, o.stack.z],
    vertStep: step
  };
}

/** Sidelight height that respects Annex I §2(g): ≤ ¾ of the forward masthead. */
function sidelightHeight(fb, mastheadY, wanted) {
  return Math.min(wanted, fb + 0.75 * (mastheadY - fb) - 0.3);
}

/* ── Designs ───────────────────────────────────────────────────────────── */

function addHull(b, h) {
  b.add(hullGeometry(b.THREE, h));
  return {
    deckAt: (z) => hullDeckAt(h, z),
    halfAt: (z) => hullHalfBreadthAt(h, z)
  };
}

const HULL_COLOURS = [0x1f3a5f, 0x8b1e23, 0x1d4b3a, 0x3c4247, 0x2c6c9a, 0x262c34, 0x4b2a5e, 0x9a4a1c];
const CONTAINER_COLOURS = [0xb23a2f, 0x2d6fa8, 0x2a7a4b, 0xd9a521, 0xc9692a, 0x6c3b8a, 0x9aa6a8,
  0x2f3f52, 0xe6e6e2, 0x8e2a24, 0x1f5f8b, 0x7a7f39, 0x3c8d93];

/**
 * Aft-accommodation merchant ship. `cargo(z0, z1)` fills the deck between
 * the forecastle and the house; container ships, tankers, bulkers, LNG
 * carriers and coasters differ only there.
 */
function aftHouseShip(b, s, rng, o) {
  const { L, B, D, T } = s;
  const fb = D - T;
  const hullColour = o.hullColour ?? pick(rng, HULL_COLOURS);
  const hp = {
    L, B, D, T, bow: 0.17, stern: 0.1, transom: 0.78, flare: 1.4, fine: 2, rake: 0.025, overhang: 0.03,
    sheerFwd: D * 0.12, sheerAft: D * 0.02, bulwark: o.bulwark ?? 1.1,
    colors: { top: hullColour, deck: o.deckColour ?? 0x50565b, stripe: o.stripe ?? null },
    ...o.hull
  };
  const H = addHull(b, hp);

  const houseFront = -L / 2 + L * (o.houseAt ?? 0.21);
  const depth = clamp(L * 0.055, 8, 18);
  const levels = o.levels ?? Math.round(clamp(3 + L / 55, 4, 9));
  const houseW = Math.min(B * 0.72, H.halfAt(houseFront - depth / 2) * 2 - 1);
  const y0 = H.deckAt(houseFront);
  const acc = accommodation(b, rng, {
    zFront: houseFront, depth, width: houseW, y0, levels, wings: B + 0.6,
    color: o.houseColour ?? WHITE, lit: 0.5
  });
  const funnelZ = houseFront - depth - Math.max(3, L * 0.02);
  const funnelTop = funnel(b, {
    z: funnelZ, y0, h: levels * 2.8 + 3 + L * 0.012, w: B * 0.2, d: Math.max(5, L * 0.03),
    color: o.funnelColour ?? WHITE, band: o.funnelBand ?? hullColour
  });

  // Forecastle breakwater and foremast.
  const foreZ = L / 2 - L * 0.075;
  const foreBase = H.deckAt(foreZ);
  b.box(H.halfAt(L / 2 - L * 0.11) * 1.7, 2.2, 0.5, [0, H.deckAt(L / 2 - L * 0.11) + 1.1, L / 2 - L * 0.11], 0xd7d7d0);
  const foreH = Math.max(Math.min(B, 12), 6) + 2.5;
  const mastheadFwd = [0, foreBase + foreH - 0.4, foreZ];
  mast(b, { z: foreZ, y0: foreBase, y1: foreBase + foreH, r: 0.3, yard: 3 });

  // Radar mast on the bridge roof.
  const aftY = Math.max(acc.roof + 6.5, mastheadFwd[1] + 5);
  const mastZ = acc.bridgeZ - 1;
  mast(b, { z: mastZ, y0: acc.roof, y1: aftY + 0.6, r: 0.25, yard: 5 });
  radarScanner(b, [0, aftY - 2.6, mastZ + 1.2], 5);
  radarScanner(b, [0, Math.min(aftY - 4.2, acc.roof + 2.5), mastZ - 0.8], 3.5);

  // Cargo area.
  o.cargo?.(b, H, houseFront + 2.5, L / 2 - L * 0.12, fb, acc.eye);
  o.aftCargo?.(b, H, -L / 2 + L * 0.05, funnelZ - Math.max(5, L * 0.03), fb);

  const sideY = sidelightHeight(fb, mastheadFwd[1], acc.bridgeFloor + 0.9);
  const onWing = sideY >= acc.bridgeFloor;
  const sideX = onWing ? B / 2 + 0.2 : houseW / 2 + 0.6;
  const sideZ = houseFront - 1.2;
  for (const sx of [PORT_X, STARBOARD_X]) {
    b.box(0.25, 1.4, 1.5, [sx * (sideX + 0.3), sideY, sideZ - 0.1], 0x0b0c0e);
    if (!onWing) b.box(1, 0.2, 1.4, [sx * (sideX - 0.2), sideY - 0.7, sideZ], 0x9aa0a3);
  }
  const sternDeck = H.deckAt(-L / 2);
  return mountsFrom({
    mastheadFwd,
    mastheadAft: [0, aftY, mastZ],
    side: { x: sideX, y: sideY, z: sideZ },
    stern: [0, sternDeck + (hp.bulwark ? hp.bulwark + 0.4 : 1.2), -L / 2 + 0.4],
    stack: { x: 0, z: mastZ, top: aftY - 2, step: 2 },
    anchorFwd: [0, foreBase + 5, foreZ + 0.4],
    anchorAft: [0, sternDeck + 3, -L / 2 + 1.5],
    shapes: { x: 0, z: foreZ, top: mastheadFwd[1] - 1.5, step: 2 },
    eye: acc.eye,
    funnelTop
  });
}

const DESIGNS = {
  container(b, s, rng) {
    const { L, B } = s;
    const bay = 13.2;
    const rows = Math.max(4, Math.floor((B * 0.9) / 2.44));
    const maxTiers = clamp(Math.round(L / 42), 3, 8);
    // SOLAS V/22: the sea surface may be hidden for no more than two ship
    // lengths or 500 m ahead of the bow, so stacks stay under the sightline.
    const blind = Math.min(2 * L, 500);
    const bays = (H, z0, z1, limit, eye) => {
      for (let z = z0; z + bay <= z1; z += bay) {
        const zc = z + bay / 2;
        const yd = H.deckAt(zc) + 0.2;
        let cap = limit;
        if (eye) {
          const top = eye[1] * (1 - (z + bay - eye[2]) / (L / 2 + blind - eye[2]));
          cap = Math.max(1, Math.min(limit, Math.floor((top - yd - 1.2) / 2.6)));
        }
        const width = Math.min(B * 0.88, H.halfAt(zc) * 1.9);
        b.box(width, 1.2, bay - 0.6, [0, yd + 0.6, zc], 0x474d52);
        const n = Math.max(2, Math.min(rows, Math.floor(width / 2.44)));
        let row = 0;
        while (row < n) {
          const take = Math.min(n - row, 1 + Math.floor(rng() * 4));
          const tiers = Math.max(1, Math.min(cap, maxTiers - Math.floor(rng() * rng() * maxTiers)));
          const x = -width / 2 + (row + take / 2) * (width / n);
          const w = take * (width / n) - 0.12;
          const lower = Math.ceil(tiers / 2);
          b.cargo(w, lower * 2.6, 12.2, [x, yd + 1.2 + lower * 1.3, zc], pick(rng, CONTAINER_COLOURS));
          if (tiers > lower) {
            b.cargo(w, (tiers - lower) * 2.6, 12.2, [x, yd + 1.2 + lower * 2.6 + (tiers - lower) * 1.3, zc],
              pick(rng, CONTAINER_COLOURS));
          }
          row += take;
        }
      }
    };
    return aftHouseShip(b, s, rng, {
      houseAt: 0.2, bulwark: 1.2,
      cargo: (_, H, z0, z1, fb, eye) => bays(H, z0, z1, maxTiers, eye),
      aftCargo: (_, H, z0, z1) => bays(H, z0, z1, Math.max(2, maxTiers - 2))
    });
  },

  tanker(b, s, rng) {
    const { L, B } = s;
    const deckColour = pick(rng, [0x3d5a3c, 0x7a3b2e, 0x5a5f61]);
    return aftHouseShip(b, s, rng, {
      houseAt: 0.18, deckColour, hullColour: pick(rng, [0x262c34, 0x7d1f1f, 0x1d3f2e, 0x23324a, 0x5a1d1d]),
      hull: { bow: 0.15, stern: 0.09, transom: 0.8, fine: 2.4, flare: 1.1 },
      cargo: (_, H, z0, z1) => {
        const yd = H.deckAt((z0 + z1) / 2);
        for (const x of [-B * 0.08, -B * 0.03, B * 0.03, B * 0.08]) {
          b.cyl(0.7, z1 - z0, 0.7, [x, yd + 0.7, (z0 + z1) / 2], 0x8b8f86, { rot: [Math.PI / 2, 0, 0], seg: 6 });
        }
        b.box(1.4, 0.25, z1 - z0, [B * 0.16, yd + 2.4, (z0 + z1) / 2], 0xc9c9c0);
        const mid = (z0 + z1) / 2 - L * 0.04;
        b.box(B * 0.7, 1.4, 4, [0, yd + 0.9, mid], 0x6e736c);
        b.rod(0.9, 8, [B * 0.3, yd + 4, mid + 4], 0xe3c341);
        b.box(0.8, 0.8, 18, [B * 0.3, yd + 10, mid + 4], 0xe3c341, { rot: [0.45, 0.6, 0] });
        for (let z = z0 + 6; z < z1 - 4; z += Math.max(10, L * 0.05)) {
          b.cyl(2.2, 1, 2.2, [-B * 0.22, yd + 0.6, z], 0x7c8077);
          b.cyl(2.2, 1, 2.2, [B * 0.22, yd + 0.6, z], 0x7c8077);
        }
      }
    });
  },

  bulk(b, s, rng) {
    const { L, B } = s;
    const holds = clamp(Math.round(L / 30), 5, 9);
    const cranes = L < 220;
    const coverColour = pick(rng, [0x9a3c2a, 0x2e4b6b, 0x4d5a3d, 0x7a7a72]);
    return aftHouseShip(b, s, rng, {
      houseAt: 0.15, deckColour: 0x7a3b2e,
      hull: { bow: 0.15, stern: 0.09, transom: 0.8, fine: 2.6 },
      cargo: (_, H, z0, z1) => {
        const pitch = (z1 - z0) / holds;
        for (let i = 0; i < holds; i++) {
          const zc = z0 + pitch * (i + 0.5);
          const yd = H.deckAt(zc);
          const w = Math.min(B * 0.6, H.halfAt(zc) * 1.4);
          b.box(w, 1.8, pitch * 0.66, [0, yd + 0.9, zc], 0x6b6f6c);
          b.box(w + 0.4, 0.8, pitch * 0.68, [0, yd + 2.2, zc], coverColour);
          if (cranes && i < holds - 1 && i % 2 === 0) {
            const zk = z0 + pitch * (i + 1);
            b.rod(1.4, 9, [0, yd + 4.5, zk], 0xd8b93a);
            b.box(4, 3, 4, [0, yd + 10, zk], 0xd8b93a);
            b.box(0.9, 0.9, 24, [0, yd + 15, zk + (i % 4 ? -9 : 9)], 0xd8b93a, { rot: [i % 4 ? 0.5 : -0.5, 0, 0] });
          }
        }
      }
    });
  },

  lng(b, s, rng) {
    const { L, B } = s;
    const tanks = L > 270 ? 5 : 4;
    const blind = Math.min(2 * L, 500);
    return aftHouseShip(b, s, rng, {
      // Moss carriers sit the bridge high to look over the tank covers.
      houseAt: 0.16, levels: Math.round(clamp(5 + L / 55, 6, 11)),
      hullColour: pick(rng, [0x1f3a5f, 0x7d1f1f, 0x2c6c9a]), deckColour: 0x5c6460,
      hull: { bow: 0.18, stern: 0.1, transom: 0.8 },
      cargo: (_, H, z0, z1, fb, eye) => {
        const pitch = (z1 - z0) / tanks;
        const R = Math.min(B * 0.44, pitch * 0.48);
        for (let i = 0; i < tanks; i++) {
          const zc = z0 + pitch * (i + 0.5);
          const yd = H.deckAt(zc);
          const yc = yd + R * 0.3;
          // SOLAS V/22: the dome stays under the sightline from the conning
          // position to the sea min(2L, 500 m) ahead. A straight line falling
          // at slope k clears a half-ellipse of height h and half-length R
          // if its height over the centre exceeds √(h² + (kR)²).
          let h = R;
          if (eye) {
            const k = eye[1] / (L / 2 + blind - eye[2]);
            const room = eye[1] - k * (zc - eye[2]) - yc - 0.6;
            h = clamp(Math.sqrt(Math.max(0, room * room - (k * R) ** 2)), R * 0.45, R);
          }
          b.cyl(R * 1.9, R * 0.5, R * 1.9, [0, yd + R * 0.25, zc], 0xd9d9d2);
          b.sphere(R * 2, h * 2, R * 2, [0, yc, zc], 0xf1f0ea);
        }
        b.box(B * 0.16, 2.4, z1 - z0, [B * 0.36, H.deckAt((z0 + z1) / 2) + 1.2, (z0 + z1) / 2], 0x8d918b);
      }
    });
  },

  coaster(b, s, rng) {
    const { L, B } = s;
    const coverColour = pick(rng, [0x2f6f4f, 0x7a3b2e, 0x3e5774, 0x8a8a7e]);
    return aftHouseShip(b, s, rng, {
      houseAt: 0.16, levels: Math.round(clamp(L / 25, 3, 5)), bulwark: 1.2,
      hullColour: pick(rng, [0x2b5d3a, 0x1f3a5f, 0x8b1e23, 0x2f2f33, 0x2b7aa0, 0x5f3a20]),
      hull: { bow: 0.2, stern: 0.12, transom: 0.75, sheerFwd: s.D * 0.2 },
      cargo: (_, H, z0, z1) => {
        const holds = L > 100 ? 3 : 2;
        const pitch = (z1 - z0) / holds;
        for (let i = 0; i < holds; i++) {
          const zc = z0 + pitch * (i + 0.5);
          const yd = H.deckAt(zc);
          b.box(B * 0.66, 1.9, pitch * 0.78, [0, yd + 0.95, zc], coverColour);
          if (i < holds - 1 || holds === 2) {
            const zk = z0 + pitch * (i + 1) - (i === holds - 1 ? pitch * 0.5 : 0);
            b.rod(0.9, 8, [B * 0.3, yd + 4, zk], 0xc9a227);
            b.box(0.6, 0.6, 17, [B * 0.3, yd + 9.5, zk + 6], 0xc9a227, { rot: [-0.55, 0, 0] });
          }
        }
      }
    });
  },

  cruise(b, s, rng) {
    const { L, B, D, T } = s;
    const fb = D - T;
    const accent = pick(rng, [0x1d4f91, 0x0e6e7a, 0x8b1e23, 0x1f2f4d]);
    const H = addHull(b, {
      L, B, D, T, bow: 0.22, stern: 0.12, transom: 0.85, flare: 1.6, fine: 1.7, rake: 0.04, overhang: 0.02,
      sheerFwd: D * 0.08, sheerAft: 0, bulwark: 1.2, stripeHeight: 1.4,
      colors: { top: 0xf2f2ee, boot: 0x1d2b4d, stripe: accent, deck: 0x9d7c55 }
    });
    const levels = Math.round(clamp(L / 26, 7, 14));
    const hL = 2.9;
    const z0 = -L / 2 + L * 0.07;
    const z1 = L / 2 - L * 0.2;
    const y0 = fb;
    // Hull decks with balcony glazing, then a stepped superstructure.
    for (let k = 0; k < levels; k++) {
      const front = z1 - Math.max(0, k - levels + 5) * L * 0.012;
      const aft = z0 + Math.max(0, k - levels + 4) * L * 0.035;
      const w = B * (k < levels - 2 ? 0.98 : 0.86);
      const y = y0 + k * hL;
      b.box(w, hL, front - aft, [0, y + hL / 2, (front + aft) / 2], 0xf4f4f0);
      for (const sx of [PORT_X, STARBOARD_X]) {
        windowsSide(b, rng, { x: sx * w / 2, y: y + hL * 0.55, z0: aft + 1, z1: front - 1, h: hL * 0.5, seg: 9, lit: 0.7 });
      }
      windowsEnd(b, rng, { z: front, y: y + hL * 0.55, w: w * 0.8, h: hL * 0.45, seg: 6, lit: 0.6 });
    }
    const top = y0 + levels * hL;
    lifeboats(b, { z0: z0 + L * 0.12, z1: z1 - L * 0.1, y: y0 + 3.5 * hL, x: B * 0.49 + 0.8, count: Math.round(L / 28) });
    // Pool deck and funnel.
    b.box(B * 0.3, 0.6, L * 0.08, [0, top + 0.3, z0 + L * 0.42], 0x3fb7d1);
    const funnelZ = z0 + L * 0.16;
    const funnelTop = funnel(b, { z: funnelZ, y0: top, h: 12, w: B * 0.3, d: L * 0.06, color: accent, band: 0xf4f4f0 });
    // Bridge forward with wings.
    const bridgeFloor = y0 + (levels - 3) * hL;
    const bridgeFront = z1 - Math.max(0, levels - 3 - levels + 5) * L * 0.012 + 0.2;
    b.box(B + 1.6, 0.4, 3.6, [0, bridgeFloor + 0.2, bridgeFront - 1.8], 0xf4f4f0);
    b.plane(B * 0.9, 1.4, [0, bridgeFloor + 1.6, bridgeFront + 0.06], 0x1c2228, { bucket: 'glow' });
    const mastZ = bridgeFront - 5;
    const fwdY = top + 5;
    mast(b, { z: mastZ, y0: top, y1: fwdY + 0.6, r: 0.3, yard: 6 });
    radarScanner(b, [0, fwdY - 2.2, mastZ + 1], 5);
    const aftY = Math.max(funnelTop + 3, fwdY + 5);
    mast(b, { z: funnelZ - L * 0.05, y0: top, y1: aftY + 0.6, r: 0.3 });
    const sideY = sidelightHeight(fb, fwdY, bridgeFloor + 0.9);
    const sideZ = bridgeFront - 1.5;
    for (const sx of [PORT_X, STARBOARD_X]) b.box(0.25, 1.4, 1.5, [sx * (B / 2 + 1.1), sideY, sideZ - 0.1], 0x0b0c0e);
    return mountsFrom({
      mastheadFwd: [0, fwdY, mastZ],
      mastheadAft: [0, aftY, funnelZ - L * 0.05],
      side: { x: B / 2 + 0.8, y: sideY, z: sideZ },
      stern: [0, H.deckAt(-L / 2) + 1.6, -L / 2 + 0.4],
      stack: { x: 0, z: mastZ, top: fwdY - 2, step: 2 },
      anchorFwd: [0, H.deckAt(L / 2 - 6) + 6, L / 2 - 6],
      anchorAft: [0, H.deckAt(-L / 2) + 2.5, -L / 2 + 1.5],
      eye: [0, bridgeFloor + 1.75, bridgeFront + 0.3],
      funnelTop
    });
  },

  ferry(b, s, rng) {
    const { L, B, D, T } = s;
    const fb = D - T;
    const accent = pick(rng, [0x1d4f91, 0xc0392b, 0x0e6e7a, 0x2e7d32, 0xd35400]);
    const small = L < 60;
    const H = addHull(b, {
      L, B, D, T, bow: small ? 0.25 : 0.2, stern: 0.12, transom: 0.85, flare: 1.3, fine: 1.8, rake: 0.03,
      sheerFwd: D * 0.1, sheerAft: 0, bulwark: 1, stripeHeight: 1.1,
      colors: { top: small ? 0xf2f2ee : pick(rng, [0xf2f2ee, accent]), stripe: small ? accent : 0xf2f2ee, deck: 0x6c7173 }
    });
    const levels = small ? 2 : Math.round(clamp(L / 32, 3, 6));
    const hL = 2.8;
    const z0 = -L / 2 + L * (small ? 0.12 : 0.1);
    const z1 = L / 2 - L * (small ? 0.22 : 0.2);
    for (let k = 0; k < levels; k++) {
      const aft = z0 + k * L * 0.03;
      const front = z1 - k * L * 0.015;
      const w = B * (0.96 - k * 0.04);
      const y = fb + k * hL;
      b.box(w, hL, front - aft, [0, y + hL / 2, (front + aft) / 2], 0xf4f4f0);
      for (const sx of [PORT_X, STARBOARD_X]) {
        windowsSide(b, rng, { x: sx * w / 2, y: y + hL * 0.55, z0: aft + 0.6, z1: front - 0.6, h: hL * 0.42, seg: 3.5, lit: 0.85 });
      }
      windowsEnd(b, rng, { z: front, y: y + hL * 0.55, w: w * 0.85, h: hL * 0.42, seg: 2.5, lit: 0.8 });
    }
    const top = fb + levels * hL;
    const bridgeFront = z1 - (levels - 1) * L * 0.015;
    const bridgeFloor = top;
    b.box(B * 0.7, 2.8, Math.min(8, L * 0.1), [0, top + 1.4, bridgeFront - Math.min(4, L * 0.05)], 0xf4f4f0);
    b.plane(B * 0.62, 1.2, [0, top + 1.8, bridgeFront + 0.05], 0x1c2228, { bucket: 'glow' });
    b.box(B + 0.4, 0.35, 2.5, [0, top + 0.2, bridgeFront - 1.3], 0xf4f4f0);
    const funnelZ = z0 + L * 0.12;
    const funnelTop = funnel(b, { z: funnelZ, y0: top, h: small ? 3.5 : 7, w: B * 0.22, d: Math.max(3, L * 0.05), color: accent, band: 0xf4f4f0 });
    if (!small) lifeboats(b, { z0: z0 + 4, z1: z1 - 8, y: fb + hL * 1.6, x: B * 0.48 + 0.6, count: Math.round(L / 30) });
    const bridgeMastZ = bridgeFront - Math.min(4, L * 0.05);
    const bridgeMastY = top + 2.8 + (small ? 4 : 5.5);
    mast(b, { z: bridgeMastZ, y0: top + 2.8, y1: bridgeMastY + 0.5, r: 0.2, yard: 3 });
    radarScanner(b, [0, bridgeMastY - 1.8, bridgeMastZ + 0.8], 3);
    // Annex I 3(a): the forward masthead light no more than L/4 from the
    // stem. A long ferry's bridge sits further aft, so she carries a foremast.
    let mastZ = bridgeMastZ, fwdY = bridgeMastY;
    if (L >= 50 && L / 2 - bridgeMastZ > L / 4 - 1) {
      mastZ = L / 4 + 1;
      const base = H.deckAt(mastZ);
      fwdY = Math.max(base + Math.min(B, 12) + 1, fb + clamp(B, 6, 12) + 0.5);
      mast(b, { z: mastZ, y0: base, y1: fwdY + 0.5, r: 0.28 });
      b.cyl(1.2, 1.2, 1.2, [0, base + 0.6, mastZ], 0xd8d4c8);
    }
    const aftY = Math.max(funnelTop + 2.5, fwdY + 4.6);
    if (L >= 50) mast(b, { z: funnelZ - 2, y0: top, y1: aftY + 0.5, r: 0.2 });
    const sideY = sidelightHeight(fb, fwdY, bridgeFloor + 0.8);
    const sideX = sideY >= bridgeFloor ? B / 2 + 0.2 : B * 0.48 + 0.3;
    for (const sx of [PORT_X, STARBOARD_X]) b.box(0.2, 1, 1.1, [sx * (sideX + 0.2), sideY, bridgeFront - 1.2], 0x0b0c0e);
    return mountsFrom({
      mastheadFwd: [0, fwdY, mastZ],
      mastheadAft: L >= 50 ? [0, aftY, funnelZ - 2] : null,
      side: { x: sideX, y: sideY, z: bridgeFront - 1.1 },
      stern: [0, H.deckAt(-L / 2) + 1.4, -L / 2 + 0.4],
      stack: { x: 0, z: bridgeMastZ, top: bridgeMastY - (small ? 1 : 2), step: small ? 1 : 2 },
      anchorFwd: [0, H.deckAt(L / 2 - 4) + 3.5, L / 2 - 4],
      anchorAft: [0, H.deckAt(-L / 2) + 2.2, -L / 2 + 1],
      eye: [0, bridgeFloor + 1.7, bridgeFront + 0.3],
      step: small ? 1 : 2
    });
  },

  tug(b, s, rng) {
    const { L, B, D, T } = s;
    const fb = D - T;
    const hullColour = pick(rng, [0xb8322a, 0x1d1f22, 0x1f4f8c, 0x2d6a4f, 0xd97b1c]);
    const H = addHull(b, {
      L, B, D, T, bow: 0.36, stern: 0.26, transom: 0.82, flare: 1.4, fine: 1.6, rake: 0.05, overhang: 0.02,
      sheerFwd: D * 0.45, sheerAft: 0, bilge: 0.4, bulwark: 0.9, stripeAtSheer: true, stripeHeight: 0.9,
      colors: { top: hullColour, stripe: 0x121315, deck: 0x6f6a5c }
    });
    const houseFront = L * 0.24;
    const houseLen = L * 0.32;
    const yd = H.deckAt(houseFront - houseLen / 2);
    b.box(B * 0.62, 2.5, houseLen, [0, yd + 1.25, houseFront - houseLen / 2], 0xf0efe9);
    windowsSide(b, rng, { x: B * 0.31, y: yd + 1.5, z0: houseFront - houseLen + 0.5, z1: houseFront - 0.5, h: 0.6, seg: 2, lit: 0.5 });
    windowsSide(b, rng, { x: -B * 0.31, y: yd + 1.5, z0: houseFront - houseLen + 0.5, z1: houseFront - 0.5, h: 0.6, seg: 2, lit: 0.5 });
    // Wheelhouse with all-round glazing.
    const wy = yd + 2.5;
    const wz = houseFront - 2.4;
    b.box(B * 0.5, 2.6, 4.2, [0, wy + 1.3, wz], 0xf0efe9);
    b.plane(B * 0.46, 1.1, [0, wy + 1.7, wz + 2.15], 0x1c2228, { bucket: 'glow' });
    for (const sx of [PORT_X, STARBOARD_X]) {
      b.plane(3.8, 1.1, [sx * (B * 0.25 + 0.04), wy + 1.7, wz], 0x1c2228, { bucket: 'glow', rot: [0, sx > 0 ? Math.PI / 2 : -Math.PI / 2, 0] });
    }
    b.box(B * 0.54, 0.25, 4.6, [0, wy + 2.7, wz], 0x3b3d40);
    // Exhaust stacks, towing staple and winch.
    for (const sx of [PORT_X, STARBOARD_X]) b.cyl(0.8, 3.4, 1, [sx * B * 0.18, yd + 3.2, houseFront - houseLen + 1.2], hullColour);
    b.box(B * 0.7, 0.4, 0.4, [0, H.deckAt(-L * 0.3) + 2.6, -L * 0.3], 0x2b2b2b);
    for (const sx of [PORT_X, STARBOARD_X]) b.box(0.4, 2.6, 0.4, [sx * B * 0.34, H.deckAt(-L * 0.3) + 1.3, -L * 0.3], 0x2b2b2b);
    b.cyl(1.6, B * 0.4, 1.6, [0, H.deckAt(-L * 0.12) + 1, -L * 0.12], 0x4a4f55, { rot: [0, 0, Math.PI / 2] });
    // Mast with vertical masthead lights.
    const mastBase = wy + 2.8;
    // Annex I 2(a)(i): at least the breadth (6–12 m) above the hull.
    const mastheadFwd = [0, Math.max(mastBase + 3, fb + clamp(B, 6, 12) + 0.2), wz];
    mast(b, { z: wz, y0: mastBase, y1: mastheadFwd[1] + 4.6, r: 0.13, yard: 2 });
    const sideY = sidelightHeight(fb, mastheadFwd[1], wy + 0.6);
    for (const sx of [PORT_X, STARBOARD_X]) b.box(0.2, 0.9, 0.9, [sx * (B * 0.25 + 0.35), sideY, wz + 1.2], 0x0b0c0e);
    return mountsFrom({
      mastheadFwd,
      side: { x: B * 0.25 + 0.15, y: sideY, z: wz + 1.3 },
      stern: [0, H.deckAt(-L / 2) + 1.6, -L / 2 + 0.4],
      towing: [0, H.deckAt(-L / 2) + 3.6, -L / 2 + 0.4],
      stack: { x: 0, z: wz - 0.4, top: mastBase + 1.8, step: 1.5 },
      anchorFwd: [0, H.deckAt(L / 2 - 2) + 2.5, L / 2 - 2],
      shapes: { x: 0, z: wz - 0.4, top: mastBase + 1.5, step: 1.5 },
      eye: [0, wy + 1.7, wz + 2.4],
      step: 2
    });
  },

  barge(b, s, rng) {
    const { L, B, D, T } = s;
    const H = addHull(b, {
      L, B, D, T, bow: 0.07, stern: 0.07, transom: 0.92, flare: 0.3, fine: 4, rake: 0.02, overhang: 0.02,
      sheerFwd: 0.4, sheerAft: 0.2, bilge: 0.08, sternRise: 0.6,
      colors: { top: pick(rng, [0x2f3337, 0x6b2d22, 0x3a4a5c]), deck: 0x5f5a50, bottom: 0x5b2a22 }
    });
    const yd = H.deckAt(0);
    if (rng() < 0.5) {
      b.box(B * 0.92, 0.6, L * 0.82, [0, yd + 0.3, 0], 0x55585b);
      b.sphere(B * 0.8, B * 0.45, L * 0.75, [0, yd + 0.6, 0], pick(rng, [0x8a7a62, 0x6d6a66, 0xa39274]));
    } else {
      for (let z = -L * 0.4; z < L * 0.38; z += 12.5) {
        b.box(B * 0.86, 2.6 * (1 + Math.floor(rng() * 2)), 12.1, [0, yd + 1.3, z + 6.2], pick(rng, CONTAINER_COLOURS));
      }
    }
    return mountsFrom({
      side: { x: B / 2 - 0.3, y: yd + 1.4, z: L / 2 - 2 },
      stern: [0, H.deckAt(-L / 2) + 1.4, -L / 2 + 0.5],
      stack: { x: 0, z: L / 2 - 3, top: yd + 4, step: 1 },
      anchorFwd: [0, yd + 3, L / 2 - 2],
      step: 1
    });
  },

  trawler(b, s, rng) {
    const { L, B, D, T } = s;
    const fb = D - T;
    const hullColour = pick(rng, [0x1f4f8c, 0xb8322a, 0x2d6a4f, 0xe6e4dc, 0xd97b1c, 0x203a5a]);
    const H = addHull(b, {
      L, B, D, T, bow: 0.3, stern: 0.2, transom: 0.72, flare: 1.7, fine: 1.6, rake: 0.05, overhang: 0.03,
      sheerFwd: D * 0.38, sheerAft: D * 0.06, bilge: 0.35, bulwark: 1, stripeHeight: 0.5,
      colors: { top: hullColour, stripe: hullColour === 0xe6e4dc ? 0x1f4f8c : 0xe6e4dc, deck: 0x7b7264 }
    });
    const step = L >= 20 ? 2 : 1;
    // Whaleback shelter, wheelhouse forward of amidships, gantry aft.
    b.box(B * 0.8, 2, L * 0.16, [0, H.deckAt(L * 0.36) + 1, L * 0.36], 0xe9e8e2);
    const wz = L * 0.14;
    const yd = H.deckAt(wz);
    b.box(B * 0.66, 2.4, L * 0.22, [0, yd + 1.2, wz - L * 0.05], 0xe9e8e2);
    b.box(B * 0.56, 2.4, L * 0.13, [0, yd + 3.6, wz], 0xf2f1ec);
    b.plane(B * 0.5, 1, [0, yd + 4, wz + L * 0.065 + 0.04], 0x1c2228, { bucket: 'glow' });
    for (const sx of [PORT_X, STARBOARD_X]) {
      windowsSide(b, rng, { x: sx * B * 0.28, y: yd + 4, z0: wz - L * 0.05, z1: wz + L * 0.05, h: 0.8, seg: 1.6, lit: 0.6 });
    }
    const roof = yd + 4.8;
    const stackTop = roof + 1 + 2 * step;
    const fwdY = L >= 20 ? Math.max(stackTop + 0.6, fb + clamp(B, 6, 12) + 0.2) : stackTop + 0.6;
    mast(b, { z: wz, y0: roof, y1: fwdY + 0.3, r: 0.12, yard: 1.6 });
    const gz = -L / 2 + 1.6;
    const gy = H.deckAt(gz);
    const gTop = Math.max(stackTop + 1.6, gy + 6);
    for (const sx of [PORT_X, STARBOARD_X]) b.box(0.45, gTop - gy, 0.45, [sx * B * 0.36, (gy + gTop) / 2, gz], 0xd5a12a);
    b.box(B * 0.78, 0.5, 0.5, [0, gTop, gz], 0xd5a12a);
    b.cyl(1.7, B * 0.5, 1.7, [0, gy + 1.2, -L * 0.22], 0x31476b, { rot: [0, 0, Math.PI / 2] });
    for (const sx of [PORT_X, STARBOARD_X]) {
      b.box(0.18, 0.18, B * 0.9, [sx * B * 0.55, roof + 2, wz - 1], 0xc9c4b6, { rot: [0, sx * 1.2, 0.35 * sx] });
    }
    const sideY = sidelightHeight(fb, fwdY, yd + 3.2);
    for (const sx of [PORT_X, STARBOARD_X]) b.box(0.18, 0.8, 0.8, [sx * (B * 0.28 + 0.3), sideY, wz + L * 0.04], 0x0b0c0e);
    return mountsFrom({
      mastheadFwd: [0, fwdY, wz],
      mastheadAft: [0, gTop + 0.4, gz],
      side: { x: B * 0.28 + 0.1, y: sideY, z: wz + L * 0.04 + 0.2 },
      stern: [0, gy + 1.4, -L / 2 + 0.5],
      stack: { x: 0, z: wz, top: stackTop, step },
      anchorFwd: [0, H.deckAt(L / 2 - 2) + 2.5, L / 2 - 2],
      shapes: { x: 0, z: wz - 0.2, top: stackTop - 0.5, step: 1.2 },
      eye: [0, yd + 4.2, wz + L * 0.06],
      step
    });
  },

  sailboat(b, s, rng) {
    const { L, B, D, T } = s;
    const fb = D - T;
    const hullColour = pick(rng, [0xf4f4f0, 0xf4f4f0, 0x1d2b4d, 0x8b1e23, 0x2d6a4f]);
    const H = addHull(b, {
      L, B, D, T, bow: 0.42, stern: 0.45, transom: 0.55, flare: 0.6, fine: 1.5, rake: 0.06, overhang: 0.06,
      sheerFwd: D * 0.12, sheerAft: 0, bilge: 0.7, stripeHeight: 0.18, stations: 32,
      colors: { top: hullColour, boot: 0x1d2b4d, stripe: hullColour === 0xf4f4f0 ? 0x1d4f91 : 0xf4f4f0, deck: 0xb08a5a }
    });
    const mz = L * 0.08;
    const yd = H.deckAt(mz);
    b.box(B * 0.55, 0.7, L * 0.34, [0, yd + 0.35, mz - L * 0.08], 0xf1f1ec);
    for (const sx of [PORT_X, STARBOARD_X]) windowsSide(b, rng, { x: sx * B * 0.275, y: yd + 0.4, z0: mz - L * 0.2, z1: mz + 0.3, h: 0.22, seg: 1, lit: 0.35 });
    const mastTop = yd + L * 1.25;
    mast(b, { z: mz, y0: yd, y1: mastTop, r: 0.09, color: 0xcfd3d6, yard: B * 0.45 });
    const boomY = yd + 1.9;
    b.rod(0.07, L * 0.42, [0, boomY, mz - L * 0.21], 0xcfd3d6, { rot: [Math.PI / 2, 0, 0] });
    // Mainsail and genoa as flat triangles (double-sided canvas).
    const sail = (pts, colour) => {
      const g = new b.THREE.BufferGeometry();
      g.setAttribute('position', new b.THREE.Float32BufferAttribute(pts.flat(), 3));
      g.computeVertexNormals();
      b.add(g, { bucket: 'sail', color: colour }); g.dispose();
    };
    const trim = (rng() - 0.5) * 2.2;
    const sailColour = pick(rng, [0xf6f2e6, 0xf6f2e6, 0xe9e4d6]);
    sail([[0, boomY + 0.2, mz], [trim, boomY + 0.2, mz - L * 0.4], [0, mastTop - 0.6, mz]], sailColour);
    sail([[0, yd + 0.8, L / 2 - 0.4], [trim * 1.5, yd + 1, mz - L * 0.22], [0, yd + L * 1.02, mz + 0.2]], sailColour);
    return mountsFrom({
      side: { x: B * 0.22, y: H.deckAt(L / 2 - 1.2) + 0.6, z: L / 2 - 1.2 },
      stern: [0, H.deckAt(-L / 2) + 0.7, -L / 2 + 0.3],
      stack: { x: 0, z: mz, top: mastTop - 0.4, step: 1 },
      combined: [0, mastTop + 0.15, mz],
      anchorFwd: [0, yd + 3, mz + 0.2],
      mastheadFwd: [0, yd + L * 0.65, mz + 0.2],
      eye: [0, H.deckAt(-L * 0.3) + 1.6, -L * 0.3],
      step: 1
    });
  },

  motorboat(b, s, rng) {
    const { L, B, D, T } = s;
    const fb = D - T;
    const hullColour = pick(rng, [0xf4f4f0, 0xf4f4f0, 0x1d2b4d, 0x2f3337]);
    const H = addHull(b, {
      L, B, D, T, bow: 0.36, stern: 0.08, transom: 0.92, flare: 1.2, fine: 1.4, rake: 0.1, overhang: 0.0,
      sheerFwd: D * 0.25, sheerAft: 0, bilge: 0.5, stripeHeight: 0.25, stations: 28,
      colors: { top: hullColour, boot: 0x2a2f36, stripe: 0x6d7b8a, deck: 0xc9b38a }
    });
    const cz = -L * 0.02;
    const yd = H.deckAt(cz);
    b.box(B * 0.72, 1.3, L * 0.42, [0, yd + 0.65, cz], 0xf6f6f2);
    b.box(B * 0.66, 0.9, L * 0.3, [0, yd + 1.75, cz - L * 0.03], 0xf6f6f2);
    b.plane(B * 0.6, 0.7, [0, yd + 1.75, cz + L * 0.12 + 0.05], 0x1c2228, { bucket: 'glow', rot: [-0.5, 0, 0] });
    for (const sx of [PORT_X, STARBOARD_X]) windowsSide(b, rng, { x: sx * B * 0.36, y: yd + 0.9, z0: cz - L * 0.18, z1: cz + L * 0.15, h: 0.4, seg: 1.4, lit: 0.4 });
    const archY = yd + 2.2 + Math.min(1.5, L * 0.12);
    for (const sx of [PORT_X, STARBOARD_X]) b.box(0.18, archY - yd - 2.2, 0.4, [sx * B * 0.3, (archY + yd + 2.2) / 2, cz - L * 0.14], 0xd8dbde);
    b.box(B * 0.62, 0.22, 0.45, [0, archY, cz - L * 0.14], 0xd8dbde);
    const top = archY + 0.9;
    b.rod(0.05, 0.9, [0, archY + 0.45, cz - L * 0.14], 0xd8dbde);
    const sideY = Math.min(H.deckAt(cz + L * 0.2) + 0.5, sidelightHeight(fb, top, H.deckAt(cz + L * 0.2) + 0.5));
    return mountsFrom({
      mastheadFwd: [0, top, cz - L * 0.14],
      side: { x: B * 0.36 + 0.05, y: sideY, z: cz + L * 0.2 },
      stern: [0, H.deckAt(-L / 2) + 0.6, -L / 2 + 0.2],
      stack: { x: 0, z: cz - L * 0.14, top, step: 1 },
      anchorFwd: [0, top - 0.3, cz - L * 0.14],
      eye: [0, yd + 2.1, cz + L * 0.05],
      step: 1
    });
  },

  pilot(b, s, rng) {
    const { L, B, D, T } = s;
    const fb = D - T;
    const H = addHull(b, {
      L, B, D, T, bow: 0.4, stern: 0.1, transom: 0.9, flare: 1.3, fine: 1.5, rake: 0.06, overhang: 0,
      sheerFwd: D * 0.3, sheerAft: 0, bilge: 0.45, bulwark: 0.6, stripeAtSheer: true, stripeHeight: 0.6,
      colors: { top: 0x1b1d20, stripe: 0xf07a1d, deck: 0x55595e }
    });
    const wz = L * 0.05;
    const yd = H.deckAt(wz);
    b.box(B * 0.66, 2.4, L * 0.34, [0, yd + 1.2, wz], 0xf07a1d);
    b.plane(B * 0.6, 0.9, [0, yd + 1.6, wz + L * 0.17 + 0.05], 0x1c2228, { bucket: 'glow' });
    for (const sx of [PORT_X, STARBOARD_X]) windowsSide(b, rng, { x: sx * B * 0.33, y: yd + 1.6, z0: wz - L * 0.14, z1: wz + L * 0.15, h: 0.8, seg: 1.5, lit: 0.3 });
    b.box(B * 0.7, 0.2, L * 0.36, [0, yd + 2.5, wz], 0xe8e8e4);
    const mastTop = yd + 2.6 + 4.2;
    mast(b, { z: wz - 1, y0: yd + 2.6, y1: mastTop, r: 0.1, yard: 1.8 });
    const sideY = Math.min(yd + 1.4, sidelightHeight(fb, mastTop, yd + 1.4));
    return mountsFrom({
      mastheadFwd: [0, mastTop - 2.2, wz - 1],
      side: { x: B * 0.33 + 0.1, y: sideY, z: wz + L * 0.14 },
      stern: [0, H.deckAt(-L / 2) + 1, -L / 2 + 0.3],
      stack: { x: 0, z: wz - 1, top: mastTop - 0.2, step: 1 },
      anchorFwd: [0, yd + 2.4, L / 2 - 1.5],
      eye: [0, yd + 1.7, wz + L * 0.12],
      step: 1
    });
  }
};

export const DESIGN_TYPES = Object.freeze(Object.keys(DESIGNS));

/**
 * Builds one vessel from a spec ({type, L, B, D, T, seed}). Returns its
 * group (meshes share `materials`), the light mounts and a disposer for the
 * geometry it owns.
 */
export function buildShip(THREE, spec, materials) {
  const design = DESIGNS[spec.type];
  if (!design) throw new RangeError(`Unknown ship type: ${spec.type}`);
  const rng = mulberry32(spec.seed ?? 1);
  const b = createPartBuilder(THREE);
  const mounts = design(b, spec, rng);
  const geometries = b.finish();
  const group = new THREE.Group();
  group.name = spec.type;
  for (const [bucket, geometry] of Object.entries(geometries)) {
    const mesh = new THREE.Mesh(geometry, materials[bucket] ?? materials.paint);
    mesh.userData.bucket = bucket;
    group.add(mesh);
  }
  return {
    group, mounts, spec,
    dispose() { for (const geometry of Object.values(geometries)) geometry.dispose(); group.removeFromParent(); }
  };
}

/* ── The trainer's own vessel ──────────────────────────────────────────── */

/**
 * The Learn/Quiz/Encounter vessel: an 80 m general-cargo ship built around
 * the fixed light mounts of lights.js (`V` is its VESSEL constant), so every
 * lamp position in the rule database lands on real structure — sidelights
 * on the house-front screens, the masthead lights on the fore- and mainmast,
 * the sternlight on the taffrail and the all-round stack up the mainmast.
 */
export function buildTrainerVessel(THREE, V) {
  const materials = createShipMaterials(THREE, { emissive: 0x121b26 });
  const rng = mulberry32(80);
  const b = createPartBuilder(THREE);
  const L = V.loa, B = V.beam, T = V.draft, D = V.freeboard + V.draft;
  const hp = {
    L, B, D, T, bow: 0.2, stern: 0.13, transom: 0.74, flare: 1.4, fine: 1.9, rake: 0.03, overhang: 0.025,
    sheerFwd: 1.6, sheerAft: 0.4, bulwark: 1, stripeHeight: 0.45,
    colors: { top: 0x1f2c3d, stripe: 0xd9d6cc, deck: 0x3c4a42 }
  };
  const H = addHull(b, hp);
  const F = V.mast.fore;
  const M = V.mast.main;
  const deck = (z) => H.deckAt(z);

  // Midship house: full breadth forward so the sidelight screens sit on it.
  const houseFront = 9.6;
  const houseAft = -22;
  const lvl = 3;
  b.box(B * 0.92, lvl, houseFront - houseAft, [0, deck(0) + lvl / 2, (houseFront + houseAft) / 2], 0xd9dcd6);
  b.box(B * 0.78, lvl, houseFront - houseAft - 4, [0, deck(0) + lvl * 1.5, (houseFront + houseAft) / 2 - 2], 0xd9dcd6);
  for (const k of [0, 1]) {
    const w = k ? B * 0.78 : B * 0.92;
    const zf = k ? houseFront - 4 : houseFront;
    for (const sx of [PORT_X, STARBOARD_X]) {
      windowsSide(b, rng, { x: sx * w / 2, y: deck(0) + lvl * (k + 0.6), z0: houseAft + 1, z1: zf - 2.2, h: 0.9, seg: 2.4, lit: 0.6 });
    }
    windowsEnd(b, rng, { z: zf, y: deck(0) + lvl * (k + 0.6), w: w * 0.8, h: 0.9, seg: 2.2, lit: 0.5 });
  }
  // Bridge on the forward end of the house, wings to full breadth.
  const bridgeFloor = deck(0) + lvl * 2;
  b.box(B * 0.7, 3, 7, [0, bridgeFloor + 1.5, houseFront - 7.5], 0xe4e6e1);
  b.plane(B * 0.64, 1.2, [0, bridgeFloor + 1.9, houseFront - 3.95], 0x1c2228, { bucket: 'glow' });
  b.box(B + 0.4, 0.3, 2.6, [0, bridgeFloor + 0.15, houseFront - 5.3], 0xe4e6e1);
  b.box(B * 0.76, 0.3, 8, [0, bridgeFloor + 3.15, houseFront - 7.5], 0x9ea3a2);
  radarScanner(b, [0, bridgeFloor + 4.3, houseFront - 6.5], 3.6);
  b.rod(0.12, 1.1, [0, bridgeFloor + 3.8, houseFront - 6.5], 0x2a2d31);
  // Sidelight screens (Annex I §5: matt black inboard screens).
  for (const sx of [PORT_X, STARBOARD_X]) {
    b.box(0.3, 1.6, 1.4, [sx * (B / 2 - 0.15), 9, 8], 0x07090b);
    b.box(0.9, 0.18, 1.4, [sx * (B / 2 - 0.5), 8.1, 8], 0x8d9396);
  }
  // Funnel on the house top, aft of the mainmast.
  funnel(b, { z: -19, y0: deck(0) + lvl * 2, h: 6, w: 3.2, d: 4.6, color: 0x23272b, band: 0xb8322a, cap: 0x111214 });
  // Mainmast carries the after masthead light and the all-round stack.
  mast(b, { z: M.z, y0: deck(0) + lvl * 2, y1: M.y + 7.4, r: 0.32, color: 0xc9b48a, yard: 5 });
  b.box(1.8, 0.15, 1.8, [0, M.y - 0.9, M.z], 0x8d8770);
  // Foremast with the fore yard for Rule 27(f); its base stays low so the
  // day-shape hoist hanging from it is not hidden.
  b.cyl(1.2, 0.8, 1.2, [0, deck(F.z) + 0.4, F.z], 0xd9dcd6);
  mast(b, { z: F.z, y0: deck(F.z), y1: F.y + 7.6, r: 0.3, color: 0xc9b48a });
  b.box(13, 0.22, 0.3, [0, F.y + 3, F.z], 0xc9b48a);
  for (const [z, tilt] of [[F.z + 1.6, -0.75], [F.z - 1.6, 0.75]]) {
    b.box(0.25, 0.25, 9, [PORT_X * 1.2, deck(F.z) + 4.5, z + Math.sign(-tilt) * 3.2], 0xc9b48a, { rot: [tilt, 0, 0] });
  }
  // Hatch covers fore and aft.
  for (const [z0, z1] of [[19, 32], [11, 13.8], [-36, -24.5]]) {
    const zc = (z0 + z1) / 2;
    b.box(B * 0.62, 1.3, z1 - z0, [0, deck(zc) + 0.65, zc], 0x5b4a3a);
    b.box(B * 0.66, 0.25, z1 - z0 + 0.3, [0, deck(zc) + 1.4, zc], 0x6a5642);
  }
  // Forecastle and anchor-light jackstaff; poop with taffrail.
  b.box(H.halfAt(36) * 1.9, 1.5, 7, [0, deck(36) + 0.75, 36.4], 0x3c4a42);
  mast(b, { z: 34, y0: deck(34) + 1.5, y1: 13.6, r: 0.12, color: 0xc9b48a });
  for (const sx of [PORT_X, STARBOARD_X]) b.cyl(0.7, 1.2, 0.7, [sx * 2.2, deck(37) + 2.1, 37.6], 0x2b2b2b, { seg: 6 });
  mast(b, { z: -36, y0: deck(-36), y1: 8.4, r: 0.1, color: 0xc9b48a });
  b.box(3.4, 0.6, 0.6, [0, 6.9, -39], 0x8d9396);
  lifeboats(b, { z0: -21, z1: -12, y: deck(0) + lvl * 2 + 0.9, x: B * 0.39 + 0.6, count: 1 });

  const geometries = b.finish();
  const group = new THREE.Group();
  group.name = 'trainer-vessel';
  for (const [bucket, geometry] of Object.entries(geometries)) {
    group.add(new THREE.Mesh(geometry, materials[bucket] ?? materials.paint));
  }
  return {
    group,
    materials: [materials.paint, materials.glow, materials.sail, materials.cargo],
    setDaylight: materials.setDaylight,
    dispose() { Object.values(geometries).forEach((g) => g.dispose()); materials.dispose(); }
  };
}
