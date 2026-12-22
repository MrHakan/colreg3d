/* ==========================================================================
   COLREG 3D — Simulation worlds
   --------------------------------------------------------------------------
   Turns a scenario from sim-core.js into scenery: a terrain mesh sampled
   from the scenario's height function, towns of instanced houses with lit
   windows at night, lighthouses, breakwater lights and IALA Region A buoys
   that flash to their charted characters, the suspension bridge of the
   strait and the quays, cranes and container yard of the harbour.

   Navigation coordinates (e east, n north) map to the scene as x = −e,
   z = n (starboard is −X, see navigation.js). Light glows are drawn without
   depth testing, like a lens flare, after a line-of-sight test against the
   terrain, so the glow of a distant light is never cut in half by the sea in
   front of it.
   ========================================================================== */

import { createPartBuilder } from './ship-models.js';
import { parseCharacter, characterOn, mulberry32, valueNoise, NM } from './sim-core.js';
import { LIGHT_COLOURS } from './lights.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const X = (e) => -e;
const pick = (rng, list) => list[Math.floor(rng() * list.length) % list.length];

/** Nominal ranges (nautical miles) of the aids, for the glow fade. */
const AID_RANGE = { lighthouse: 18, 'head-port': 5, 'head-stbd': 5, 'safe-water': 6, special: 4, 'lateral-port': 3, 'lateral-stbd': 3, obstruction: 4 };

/* ── Terrain ───────────────────────────────────────────────────────────── */

/** Index i of the axis cell holding v (axis[i] <= v <= axis[i + 1]). */
function cell(list, v) {
  let lo = 0, hi = list.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid] <= v) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function axis(a, b, step) {
  const out = [];
  const n = Math.max(1, Math.round((b - a) / step));
  for (let i = 0; i <= n; i++) out.push(a + ((b - a) * i) / n);
  return out;
}

const SAND = [0.74, 0.68, 0.52];
const WET = [0.42, 0.4, 0.33];
const GRASS = [0.33, 0.42, 0.22];
const SCRUB = [0.42, 0.44, 0.27];
const FOREST = [0.17, 0.27, 0.15];
const ROCK = [0.47, 0.45, 0.41];
const URBAN = [0.5, 0.48, 0.44];

function terrainColour(e, n, h, slope, urban) {
  if (h < 0) return WET;
  if (h < 2.2) return SAND;
  const k = valueNoise(e / 420, n / 420) * 0.5 + 0.5;
  const fine = valueNoise(e / 90, n / 90) * 0.5 + 0.5;
  let c = GRASS.map((g, i) => g + (FOREST[i] - g) * smooth(0.35, 0.75, k) + (SCRUB[i] - g) * 0.4 * fine);
  if (h < 6) c = c.map((g, i) => g + (SAND[i] - g) * (1 - smooth(2.2, 6, h)));
  const rock = Math.max(smooth(0.55, 0.95, slope), smooth(150, 210, h));
  c = c.map((g, i) => g + (ROCK[i] - g) * rock);
  if (urban > 0) c = c.map((g, i) => g + (URBAN[i] - g) * urban * 0.55);
  return c;
}

/** Cells of the coarse grid laid finer inland of the shore's own and out to sea of it. */
const SHORE_CELLS = 2;

/**
 * The grid's cells near a shore, each as (split + 1)² heights at `split` times the grid's fineness; the shore is
 * looked for at that fineness, so an inlet or an islet narrower than a cell is found too. Where a finer cell
 * meets a coarse one, its edge runs straight between the corners the two share.
 * @returns {{split:number, side:number, at:Int32Array, heights:Float32Array}|null} `at` is a cell's first height, or -1
 */
function shoreGrid(heightAt, es, ns, heights, split, apron) {
  const nx = es.length, nz = ns.length, cx = nx - 1, cz = nz - 1, side = split + 1;
  const along = (list, i, a) => (a === split ? list[i + 1] : list[i] + ((list[i + 1] - list[i]) * a) / split);
  const shore = [];
  // A row of the fine grid at a time, for the lowest and the highest of each cell.
  const low = new Float32Array(cx).fill(Infinity), high = new Float32Array(cx).fill(-Infinity);
  for (let j = apron; j < cz - apron; j++) {
    low.fill(Infinity); high.fill(-Infinity);
    for (let b = 0; b <= split; b++) {
      const n = along(ns, j, b);
      for (let i = apron; i < cx - apron; i++) {
        for (let a = 0; a < side; a++) {
          const h = heightAt(along(es, i, a), n);
          if (h < low[i]) low[i] = h;
          if (h > high[i]) high[i] = h;
        }
      }
    }
    for (let i = apron; i < cx - apron; i++) if (low[i] <= 0 && high[i] > 0) shore.push(i, j);
  }
  if (!shore.length) return null;
  const at = new Int32Array(cx * cz).fill(-1);
  let count = 0;
  for (let s = 0; s < shore.length; s += 2) {
    for (let j = Math.max(apron, shore[s + 1] - SHORE_CELLS); j <= Math.min(cz - apron - 1, shore[s + 1] + SHORE_CELLS); j++) {
      for (let i = Math.max(apron, shore[s] - SHORE_CELLS); i <= Math.min(cx - apron - 1, shore[s] + SHORE_CELLS); i++) {
        if (at[j * cx + i] < 0) at[j * cx + i] = side * side * count++;
      }
    }
  }
  const fine = new Float32Array(side * side * count);
  const isFine = (i, j) => i >= 0 && j >= 0 && i < cx && j < cz && at[j * cx + i] >= 0;
  for (let j = 0; j < cz; j++) {
    for (let i = 0; i < cx; i++) {
      const o = at[j * cx + i];
      if (o < 0) continue;
      const west = isFine(i - 1, j), east = isFine(i + 1, j), south = isFine(i, j - 1), north = isFine(i, j + 1);
      const a0 = heights[j * nx + i], b0 = heights[j * nx + i + 1], c0 = heights[(j + 1) * nx + i], d0 = heights[(j + 1) * nx + i + 1];
      for (let b = 0; b < side; b++) {
        for (let a = 0; a < side; a++) {
          const u = a / split, v = b / split;
          fine[o + b * side + a] = a === 0 && !west ? a0 + (c0 - a0) * v
            : a === split && !east ? b0 + (d0 - b0) * v
              : b === 0 && !south ? a0 + (b0 - a0) * u
                : b === split && !north ? c0 + (d0 - c0) * u
                  : heightAt(along(es, i, a), along(ns, j, b));
        }
      }
      fine[o] = a0; fine[o + split] = b0; fine[o + split * side] = c0; fine[o + side * side - 1] = d0;
    }
  }
  return { split, side, at, heights: fine };
}

/**
 * Height-field mesh over the scenario's terrain box. Large boxes get an
 * apron of coarse cells out to the horizon so the land never ends in a
 * visible edge. Cells entirely below −5 m are skipped: the sea hides them.
 * With `terrain.fine`, metres, the cells near a shore are laid that much finer.
 */
function buildTerrain(THREE, scenario, { lite, urbanAt }) {
  const T = scenario.terrain;
  if (!T) return null;
  const step = T.step * (lite ? 1.5 : 1);
  const es = axis(T.e0, T.e1, step);
  const ns = axis(T.n0, T.n1, step);
  const apron = T.e1 - T.e0 > 6000 ? 2 : 0;
  if (apron) {
    es.unshift(T.e0 - 18000, T.e0 - 6000);
    es.push(T.e1 + 6000, T.e1 + 18000);
    ns.unshift(T.n0 - 18000, T.n0 - 6000);
    ns.push(T.n1 + 6000, T.n1 + 18000);
  }
  const nx = es.length, nz = ns.length;
  const heights = new Float32Array(nx * nz);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) heights[j * nx + i] = scenario.heightAt(es[i], ns[j]);

  const split = T.fine && !lite ? clamp(Math.round(step / T.fine), 1, 6) : 1;
  const shore = split > 1 ? shoreGrid((e, n) => scenario.heightAt(e, n), es, ns, heights, split, apron) : null;

  const pos = [], col = [];
  const vertex = (e, n, h, slope) => {
    pos.push(X(e), h, n);
    // Palette is sRGB; vertex colours are linear.
    for (const v of terrainColour(e, n, h, slope, urbanAt(e, n))) col.push(v ** 2.2);
    return pos.length / 3 - 1;
  };
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      const h = heights[k];
      const hx = heights[j * nx + Math.min(nx - 1, i + 1)] - heights[j * nx + Math.max(0, i - 1)];
      const hz = heights[Math.min(nz - 1, j + 1) * nx + i] - heights[Math.max(0, j - 1) * nx + i];
      const run = Math.max(1, (es[Math.min(nx - 1, i + 1)] - es[Math.max(0, i - 1)] + ns[Math.min(nz - 1, j + 1)] - ns[Math.max(0, j - 1)]) / 2);
      const slope = Math.hypot(hx, hz) / run;
      vertex(es[i], ns[j], h, slope);
    }
  }
  const index = [];
  // The finer cells' own vertices, by their place in the grid at that fineness; neighbours share an edge's.
  const known = new Map();
  const finer = (i, j, a, b) => {
    if (a % split === 0 && b % split === 0) return (j + b / split) * nx + i + a / split;
    const key = (j * split + b) * (nx * split) + i * split + a;
    let v = known.get(key);
    if (v === undefined) {
      const { at, side, heights: H } = shore;
      const o = at[j * (nx - 1) + i], h = (u, w) => H[o + clamp(w, 0, split) * side + clamp(u, 0, split)];
      const de = (es[i + 1] - es[i]) / split, dn = (ns[j + 1] - ns[j]) / split;
      const slope = Math.hypot((h(a + 1, b) - h(a - 1, b)) / (a % split ? 2 * de : de), (h(a, b + 1) - h(a, b - 1)) / (b % split ? 2 * dn : dn));
      v = vertex(a === split ? es[i + 1] : es[i] + de * a, b === split ? ns[j + 1] : ns[j] + dn * b, h(a, b), slope);
      known.set(key, v);
    }
    return v;
  };
  const isFine = (i, j) => shore !== null && i >= 0 && j >= 0 && i < nx - 1 && j < nz - 1 && shore.at[j * (nx - 1) + i] >= 0;
  const rim = [];
  for (let j = 0; j < nz - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      // x = −e mirrors the grid, so (a, b, c) is counter-clockwise from above.
      if (isFine(i, j)) {
        const o = shore.at[j * (nx - 1) + i], H = shore.heights, side = shore.side;
        for (let v = 0; v < split; v++) {
          for (let u = 0; u < split; u++) {
            const q = o + v * side + u;
            if (Math.max(H[q], H[q + 1], H[q + side], H[q + side + 1]) < -5) continue;
            const p0 = finer(i, j, u, v), p1 = finer(i, j, u + 1, v), p2 = finer(i, j, u, v + 1), p3 = finer(i, j, u + 1, v + 1);
            index.push(p0, p1, p2, p1, p3, p2);
          }
        }
        continue;
      }
      if (Math.max(heights[a], heights[b], heights[c], heights[d]) < -5) continue;
      const south = isFine(i, j - 1), east = isFine(i + 1, j), north = isFine(i, j + 1), west = isFine(i - 1, j);
      if (!south && !east && !north && !west) { index.push(a, b, c, b, d, c); continue; }
      // Beside a finer cell: the same two planes as a fan round the middle of their shared side, with that
      // cell's vertices on the edge, so no crack opens between the two.
      rim.length = 0;
      rim.push(a);
      if (south) for (let u = 1; u < split; u++) rim.push(finer(i, j - 1, u, split));
      rim.push(b);
      if (east) for (let v = 1; v < split; v++) rim.push(finer(i + 1, j, 0, v));
      rim.push(d);
      if (north) for (let u = split - 1; u > 0; u--) rim.push(finer(i, j + 1, u, 0));
      rim.push(c);
      if (west) for (let v = split - 1; v > 0; v--) rim.push(finer(i - 1, j, split, v));
      const mid = vertex((es[i] + es[i + 1]) / 2, (ns[j] + ns[j + 1]) / 2, (heights[b] + heights[c]) / 2,
        Math.hypot(heights[b] - heights[a], heights[c] - heights[a]) / (es[i + 1] - es[i]));
      for (let r = 0; r < rim.length; r++) index.push(mid, rim[r], rim[(r + 1) % rim.length]);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setIndex(index);
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'terrain';
  mesh.renderOrder = 2; // after the sea, which covers the bed, and before the sky (scene.js, ORDER)

  /** Bilinear sample of the cached grid, the finer one near a shore; deep water outside it. */
  function groundAt(e, n) {
    if (e < es[0] || e > es[nx - 1] || n < ns[0] || n > ns[nz - 1]) return -40;
    const i = cell(es, e), j = cell(ns, n);
    const fx = (e - es[i]) / (es[i + 1] - es[i]);
    const fz = (n - ns[j]) / (ns[j + 1] - ns[j]);
    const o = shore ? shore.at[j * (nx - 1) + i] : -1;
    if (o >= 0) {
      const u = Math.min(split - 1, Math.floor(fx * split)), v = Math.min(split - 1, Math.floor(fz * split));
      const x = fx * split - u, z = fz * split - v, H = shore.heights, q = o + v * shore.side + u, r = q + shore.side;
      return (H[q] * (1 - x) + H[q + 1] * x) * (1 - z) + (H[r] * (1 - x) + H[r + 1] * x) * z;
    }
    const h00 = heights[j * nx + i], h10 = heights[j * nx + i + 1];
    const h01 = heights[(j + 1) * nx + i], h11 = heights[(j + 1) * nx + i + 1];
    return (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz;
  }

  const depthAt = scenario.seabedAt ? (e, n) => scenario.seabedAt(e, n) : groundAt;
  const seabed = seabedTexture(THREE, T, depthAt, lite ? 128 : T.fine ? 512 : 256);
  return {
    mesh, groundAt, seabed,
    dispose() { geo.dispose(); mat.dispose(); seabed.texture.dispose(); }
  };
}

/**
 * Depth under the sea for the water shader (shoal colour and surf), as an
 * 8-bit texture of (height + 30) / 40 over the scenario's terrain box in
 * world space. Columns run along +x (x = −e), rows along +z (z = n).
 */
export function seabedTexture(THREE, T, groundAt, size) {
  const data = new Uint8Array(size * size);
  const x0 = -T.e1, x1 = -T.e0;
  for (let j = 0; j < size; j++) {
    const n = T.n0 + ((j + 0.5) / size) * (T.n1 - T.n0);
    for (let i = 0; i < size; i++) {
      const e = -(x0 + ((i + 0.5) / size) * (x1 - x0));
      data[j * size + i] = Math.round(clamp((groundAt(e, n) + 30) / 40, 0, 1) * 255);
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RedFormat, THREE.UnsignedByteType);
  texture.unpackAlignment = 1;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return { texture, x0, z0: T.n0, x1, z1: T.n1, size, data };
}

/* ── Trees ─────────────────────────────────────────────────────────────── */

/**
 * Where the terrain colour reads as woodland, scatter stone-pine canopies
 * and a few cypresses, so hills have a silhouette instead of a smooth
 * green skin. Instanced: two draw calls whatever the count.
 */
function buildTrees(THREE, scenario, groundAt, urbanAt, rng, lite) {
  const T = scenario.terrain;
  if (!T) return null;
  const want = lite ? 300 : 2400;
  const pines = [], cypresses = [];
  for (let tries = 0; tries < want * 8 && pines.length + cypresses.length < want; tries++) {
    const e = T.e0 + rng() * (T.e1 - T.e0);
    const n = T.n0 + rng() * (T.n1 - T.n0);
    const h = groundAt(e, n);
    if (h < 7 || h > 190) continue;
    const k = valueNoise(e / 420, n / 420) * 0.5 + 0.5;
    if (k < 0.42 + rng() * 0.25) continue;
    if (urbanAt(e, n) > 0.15) continue;
    const slope = Math.hypot(groundAt(e + 12, n) - groundAt(e - 12, n), groundAt(e, n + 12) - groundAt(e, n - 12)) / 24;
    if (slope > 0.75) continue;
    (rng() < 0.16 ? cypresses : pines).push([X(e), h, n, 0.7 + rng() * 0.6, rng() * Math.PI * 2]);
  }
  if (!pines.length && !cypresses.length) return null;
  // Stone pine: a flat umbrella crown on a bare trunk (30 triangles).
  const crown = new THREE.IcosahedronGeometry(1, 0);
  crown.scale(5.5, 2.4, 5.5);
  crown.translate(0, 9.5, 0);
  const trunk = new THREE.CylinderGeometry(0.3, 0.45, 8.5, 5, 1, true).toNonIndexed();
  trunk.translate(0, 4.25, 0);
  const pine = mergeTinted(THREE, [[crown, 0x2c4a26], [trunk, 0x4a3b2c]]);
  const spire = new THREE.ConeGeometry(1.4, 13, 6);
  spire.translate(0, 7.5, 0);
  const pineMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, flatShading: true });
  const cypMat = new THREE.MeshStandardMaterial({ color: 0x223a22, roughness: 1, flatShading: true });
  const group = new THREE.Group();
  group.name = 'trees';
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0), c = new THREE.Color();
  const meshes = [];
  for (const [list, geo, mat] of [[pines, pine, pineMat], [cypresses, spire, cypMat]]) {
    if (!list.length) continue;
    const mesh = new THREE.InstancedMesh(geo, mat, list.length);
    list.forEach(([x, y, z, k, rot], i) => {
      mesh.setMatrixAt(i, m.compose(p.set(x, y - 1, z), q.setFromAxisAngle(up, rot), s.set(k, k * (0.85 + 0.3 * ((i * 0.618) % 1)), k)));
      mesh.setColorAt(i, c.setHSL(0.27 + 0.05 * ((i * 0.37) % 1), 0.3, 0.75 + 0.25 * ((i * 0.73) % 1)));
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    group.add(mesh);
    meshes.push(mesh);
  }
  return {
    group, count: pines.length + cypresses.length,
    dispose() { pine.dispose(); spire.dispose(); pineMat.dispose(); cypMat.dispose(); meshes.forEach((x) => x.dispose()); }
  };
}

/** Joins non-indexed geometries into one, each part in its own vertex colour. */
function mergeTinted(THREE, parts) {
  const pos = [], nor = [], col = [];
  const c = new THREE.Color();
  for (const [g, hex] of parts) {
    const geo = g.index ? g.toNonIndexed() : g;
    pos.push(...geo.attributes.position.array);
    nor.push(...geo.attributes.normal.array);
    c.setHex(hex);
    for (let i = 0; i < geo.attributes.position.count; i++) col.push(c.r, c.g, c.b);
    if (geo !== g) geo.dispose();
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return out;
}

/* ── Towns ─────────────────────────────────────────────────────────────── */

function prismGeometry(THREE) {
  // Unit gable roof: ridge along x, eaves at z = ±0.5, height 1.
  const p = [
    -0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 1, 0, -0.5, 1, 0,   // south slope
    0.5, 0, 0.5, -0.5, 0, 0.5, -0.5, 1, 0, 0.5, 1, 0,     // north slope
    -0.5, 0, 0.5, -0.5, 0, -0.5, -0.5, 1, 0,              // west gable
    0.5, 0, -0.5, 0.5, 0, 0.5, 0.5, 1, 0                  // east gable
  ];
  const idx = [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 11, 12, 13];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

const WALLS = [0xe9e2d2, 0xf2ede4, 0xdcc9a6, 0xe7d3b8, 0xcfc8bc, 0xf0e1c8, 0xd8b99a, 0xc9d0cf, 0xe0d8c8];
const ROOFS = [0xa4472d, 0xb35a36, 0x8f3b26, 0x9c5a3c, 0x6f6a66];

function buildTown(THREE, houses, rng, windows, lite) {
  const list = lite ? houses.filter((_, i) => i % 2 === 0) : houses;
  if (!list.length) return null;
  const box = new THREE.BoxGeometry(1, 1, 1);
  box.translate(0, 0.5, 0);
  const roof = prismGeometry(THREE);
  const wallMat = new THREE.MeshStandardMaterial({ roughness: 0.92 });
  const roofMat = new THREE.MeshStandardMaterial({ roughness: 0.85 });
  const pitched = list.filter((h) => h.storeys <= 3);
  const walls = new THREE.InstancedMesh(box, wallMat, list.length);
  const roofs = new THREE.InstancedMesh(roof, roofMat, Math.max(1, pitched.length));
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const c = new THREE.Color();
  let r = 0;
  list.forEach((h, i) => {
    const H = h.storeys * 3 + 0.6;
    const base = h.h - 1.2;
    q.setFromAxisAngle(up, h.rot);
    m.compose(p.set(X(h.e), base, h.n), q, s.set(h.w, H + 1.2, h.d));
    walls.setMatrixAt(i, m);
    walls.setColorAt(i, c.setHex(h.storeys > 3 ? pick(rng, [0xd6d2c8, 0xc4c0b8, 0xe2ddd2]) : pick(rng, WALLS)));
    if (h.storeys <= 3) {
      m.compose(p.set(X(h.e), base + H + 1.2, h.n), q, s.set(h.w * 1.06, Math.min(h.w, h.d) * 0.36, h.d * 1.08));
      roofs.setMatrixAt(r, m);
      roofs.setColorAt(r++, c.setHex(pick(rng, ROOFS)));
    }
    // Lit windows on the long faces: a few per storey on most houses.
    if (rng() < 0.72) {
      const lights = 1 + Math.floor(rng() * (h.storeys + 1.5));
      for (let k = 0; k < lights; k++) {
        const face = rng() < 0.5 ? 1 : -1;
        const along = (rng() - 0.5) * h.w * 0.8;
        const out = (h.d / 2 + 0.25) * face;
        const y = base + 1.2 + 1.6 + 3 * Math.floor(rng() * h.storeys);
        const cs = Math.cos(h.rot), sn = Math.sin(h.rot);
        windows.push([X(h.e) + along * cs + out * sn, y, h.n - along * sn + out * cs, rng() < 0.82 ? 'warm' : 'cool']);
      }
    }
  });
  roofs.count = r;
  walls.instanceMatrix.needsUpdate = true;
  roofs.instanceMatrix.needsUpdate = true;
  walls.computeBoundingSphere();
  roofs.computeBoundingSphere();
  const group = new THREE.Group();
  group.name = 'town';
  group.add(walls);
  if (r) group.add(roofs);
  return { group, dispose() { box.dispose(); roof.dispose(); wallMat.dispose(); roofMat.dispose(); walls.dispose(); roofs.dispose(); } };
}


/* ── Night lamps (windows, street lights, quays) ───────────────────────── */

const LAMP_TINT = { warm: [1, 0.78, 0.48], cool: [0.82, 0.9, 1], sodium: [1, 0.62, 0.25], white: [1, 0.96, 0.88], red: [1, 0.15, 0.12] };

function buildLamps(THREE, points, size) {
  if (!points.length) return null;
  const pos = new Float32Array(points.length * 3);
  const col = new Float32Array(points.length * 3);
  points.forEach((pt, i) => {
    pos.set([pt[0], pt[1], pt[2]], i * 3);
    col.set(LAMP_TINT[pt[3]] ?? LAMP_TINT.warm, i * 3);
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.computeBoundingSphere();
  /* Additive points must not take the fog colour (they would glow blue in
     fog); they fade out with distance instead, over the visibility range. */
  const reach = { value: 1e9 };
  // A soft round dot rather than a square, with a hot centre.
  const S = 16, dot = new Uint8Array(S * S * 4);
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    const r = Math.hypot(i + 0.5 - S / 2, j + 0.5 - S / 2) / (S / 2);
    const a = Math.round(clamp(1 - r, 0, 1) ** 1.4 * 255);
    dot.set([255, 255, 255, a], (j * S + i) * 4);
  }
  const map = new THREE.DataTexture(dot, S, S);
  map.magFilter = THREE.LinearFilter;
  map.minFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  const mat = new THREE.PointsMaterial({
    size: size * 1.7, sizeAttenuation: false, vertexColors: true, transparent: true, map,
    depthWrite: false, blending: THREE.AdditiveBlending, opacity: 1, fog: false
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uReach = reach;
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', 'uniform float uReach;\nvarying float vReach;\nvoid main() {')
      .replace('#include <project_vertex>', '#include <project_vertex>\n\tvReach = 1.0 - smoothstep(uReach * 0.45, uReach, length(mvPosition.xyz));');
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'varying float vReach;\nvoid main() {')
      .replace('#include <color_fragment>', '#include <color_fragment>\n\tdiffuseColor.a *= vReach;');
  };
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  return { points: pts, material: mat, reach, dispose() { geo.dispose(); mat.dispose(); map.dispose(); } };
}

/* ── Aids to navigation ────────────────────────────────────────────────── */

function lighthouse(b, x, y, z, height, o = {}) {
  const r = clamp(height * 0.14, 2.2, 4.2);
  const bands = o.bands ?? 0xb8322a;
  // Keeper's house and tower on a plinth.
  b.box(9, 4, 7, [x + 9, y + 2, z + 4], 0xe8e2d4);
  b.box(9.6, 0.5, 7.6, [x + 9, y + 4.2, z + 4], 0x8c3a2a);
  b.cyl(r * 2.6, 2, r * 2.6, [x, y + 1, z], 0xcfc9bc);
  const H = height - 4;
  b.taper(r * 0.72, r, H, [x, y + 2 + H / 2, z], 0xf4f2ec, { seg: 16 });
  if (o.banded !== false) {
    for (const f of [0.28, 0.62]) b.taper(r * (1 - 0.28 * (f + 0.05)) + 0.05, r * (1 - 0.28 * (f - 0.05)) + 0.05, H * 0.12, [x, y + 2 + H * f, z], bands, { seg: 16 });
  }
  const top = y + 2 + H;
  b.cyl(r * 2.1, 0.4, r * 2.1, [x, top + 0.2, z], 0x2b2f33);         // gallery
  b.cyl(r * 1.25, 2.6, r * 1.25, [x, top + 1.7, z], 0xfff2c4, { bucket: 'glow' });  // lantern glass
  b.cone(r * 0.75, 1.8, [x, top + 3.9, z], 0x9b2b22);                 // dome
  return top + 1.7;
}

function lightTower(b, x, y, z, height, colour) {
  b.cyl(2.4, 1.2, 2.4, [x, y + 0.6, z], 0xbfbab0);
  b.taper(0.8, 1.05, height - 3, [x, y + 1.2 + (height - 3) / 2, z], colour, { seg: 10 });
  b.cyl(1.2, 1.2, 1.2, [x, y + height - 1.2, z], 0xfff2c4, { bucket: 'glow' });
  b.cone(0.75, 0.8, [x, y + height - 0.2, z], 0x222222);
  return y + height - 1.2;
}

/** A floating mark as its own group so it can ride the swell. */
function buoy(THREE, kind, materials) {
  const b = createPartBuilder(THREE);
  const red = 0xc4231b, green = 0x138a3c, yellow = 0xf2c20f, white = 0xf3f1ea;
  let lightY;
  if (kind === 'lateral-port' || kind === 'lateral-stbd') {
    const c = kind === 'lateral-port' ? red : green;
    b.cyl(2.6, 1.4, 2.6, [0, 0.2, 0], c);
    b.taper(0.9, 1.2, 3.2, [0, 2.5, 0], c, { seg: 10 });
    if (kind === 'lateral-port') b.box(0.9, 0.9, 0.9, [0, 4.7, 0], c);               // can topmark
    else b.cone(0.55, 1, [0, 4.75, 0], c);                                           // cone topmark
    lightY = 4.05;
  } else if (kind === 'safe-water') {
    b.sphere(3, 3, 3, [0, 1, 0], white);
    for (const a of [0, Math.PI / 2]) b.box(0.35, 3.05, 3.05, [0, 1, 0], red, { rot: [0, a, 0] });
    b.rod(0.15, 3.2, [0, 3.8, 0], 0x333333);
    b.sphere(0.8, 0.8, 0.8, [0, 5.7, 0], red);                                        // red ball topmark
    lightY = 5.05;
  } else {
    b.cyl(2.4, 1.3, 2.4, [0, 0.2, 0], yellow);
    b.taper(0.8, 1.1, 2.8, [0, 2.2, 0], yellow, { seg: 10 });
    for (const a of [Math.PI / 4, -Math.PI / 4]) b.box(0.18, 1, 0.18, [0, 4.4, 0], yellow, { rot: [0, 0, a] });   // X topmark
    lightY = 3.75;
  }
  const geos = b.finish();
  const group = new THREE.Group();
  for (const [bucket, g] of Object.entries(geos)) group.add(new THREE.Mesh(g, materials[bucket] ?? materials.paint));
  return { group, lightY, dispose() { Object.values(geos).forEach((g) => g.dispose()); } };
}

/* ── Strait: suspension bridge ─────────────────────────────────────────── */

/** Thin member between two points in a vertical x–y plane (constant z). */
function member(b, p, q, r, color) {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  const len = Math.hypot(dx, dy);
  b.rod(r, len, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, p[2]], color, { rot: [0, 0, Math.atan2(-dx, dy)] });
}

function buildBridge(b, br, scenario, lamps, beacons) {
  const { n, deck, tower } = br;
  const half = 17;
  const steel = 0xb9bec2, cableC = 0x8d9499, deckC = 0x6f767c;
  const towerE = [br.e0, br.e1];
  const ground = towerE.map((e) => Math.max(0, scenario.heightAt(e, n)));
  // Towers: two legs, three portal beams.
  towerE.forEach((e, k) => {
    const x = X(e), g = ground[k];
    for (const s of [-1, 1]) b.taper(2.6, 4.2, tower - g, [x, g + (tower - g) / 2, n + s * half], steel, { seg: 4, rot: [0, Math.PI / 4, 0] });
    for (const y of [deck - 6, (deck + tower) / 2 + 10, tower - 4]) b.box(5, 5, half * 2, [x, y, n], steel);
    beacons.push({ kind: 'obstruction', character: parseCharacter('Fl R 2s'), phase: k, pos: [x, tower + 2.5, n], colour: 'red', size: 2.4 });
  });
  // Deck, carried on to the approach viaducts.
  const x0 = X(br.e0), x1 = X(br.e1);
  const approach = 520;
  const xa = Math.max(x0, x1) + approach, xb = Math.min(x0, x1) - approach;
  b.box(xa - xb, 4.5, half * 2 + 2, [(xa + xb) / 2, deck, n], deckC);
  b.box(xa - xb, 1.2, 1, [(xa + xb) / 2, deck + 2.8, n + half + 0.6], steel);
  b.box(xa - xb, 1.2, 1, [(xa + xb) / 2, deck + 2.8, n - half - 0.6], steel);
  // Viaduct piers on the approaches.
  for (let x = Math.max(x0, x1) + 60; x < xa; x += 70) pier(x);
  for (let x = Math.min(x0, x1) - 60; x > xb; x -= 70) pier(x);
  function pier(x) {
    const g = Math.max(-2, scenario.heightAt(-x, n));
    if (g > deck - 4) return;
    b.box(4, deck - g, 10, [x, g + (deck - g) / 2, n], 0x9aa0a4);
  }
  // Main cables: a parabola between tower tops, back-stays to inland anchorages.
  const xl = Math.max(x0, x1), xr = Math.min(x0, x1);
  const cableAt = (x) => {
    const s = (x - xr) / (xl - xr);
    return deck + 5 + (tower - deck - 5) * (2 * s - 1) ** 2;
  };
  const SEG = 36;
  for (const zs of [-half, half]) {
    const z = n + zs;
    let prev = [xr, cableAt(xr), z];
    for (let i = 1; i <= SEG; i++) {
      const x = xr + ((xl - xr) * i) / SEG;
      const p = [x, cableAt(x), z];
      member(b, prev, p, 0.55, cableC);
      prev = p;
    }
    for (let x = xr + 24; x < xl - 12; x += 24) {
      const top = cableAt(x);
      member(b, [x, deck + 2, z], [x, top, z], 0.12, cableC);
    }
    for (const [xt, dir] of [[xl, 1], [xr, -1]]) {
      const xa2 = xt + dir * 360;
      const ga = Math.max(0, scenario.heightAt(-xa2, n));
      member(b, [xt, tower, z], [xa2, ga + 6, z], 0.55, cableC);
      b.box(26, 12, 14, [xa2, ga + 3, z], 0x9aa0a4);
    }
  }
  // Deck lamps both sides; cable lights trace the span at night.
  for (let x = xb + 20; x < xa; x += 38) for (const zs of [-half, half]) lamps.push([x, deck + 4.5, n + zs, 'sodium']);
  for (let i = 1; i < SEG; i += 2) {
    const x = xr + ((xl - xr) * i) / SEG;
    for (const zs of [-half, half]) lamps.push([x, cableAt(x) + 0.6, n + zs, 'white']);
  }
}

/* ── Harbour: breakwaters, quay, cranes, yard ──────────────────────────── */

/**
 * Procedural weathered concrete material for the quay apron: large-scale pour
 * variation, precast expansion joints, darker asphalt service roads with wheel
 * tracks, container-yard wear and dark tyre/oil stains. Skipped in Lite FX at
 * build time; if compiled with `lite` or switched via `uApronLite`, stain noise
 * is skipped entirely.
 */
function createApronMaterial(THREE, quayN, lite = false) {
  const mat = new THREE.MeshStandardMaterial({
    color: 0x9c978d, roughness: 0.94, metalness: 0.02, emissive: 0x0a0f16
  });
  const uApronLite = { value: lite ? 1 : 0 };
  mat.userData.uApronLite = uApronLite;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uApronLite = uApronLite;
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', 'varying vec3 vApronWorld;\nvarying vec3 vApronN;\nvoid main() {')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvApronWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;\n\tvApronN = normal;');
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', `uniform float uApronLite;
varying vec3 vApronWorld;
varying vec3 vApronN;
float apronHash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float apronNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(apronHash(i), apronHash(i + vec2(1.0, 0.0)), u.x),
             mix(apronHash(i + vec2(0.0, 1.0)), apronHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
void main() {`)
      .replace('#include <color_fragment>', `#include <color_fragment>
\tif (vApronN.y > 0.5) {
\t\tvec2 p = vApronWorld.xz;
\t\tfloat zOff = p.y - ${quayN.toFixed(1)};
\t\tfloat camDist = length(vApronWorld - cameraPosition);
\t\tfloat detailFade = 1.0 - smoothstep(180.0, 750.0, camDist);
\t\tfloat nLarge = apronNoise(p * 0.018);
\t\tfloat nMed = apronNoise(p * 0.075 + vec2(13.7, 5.2));
\t\t// Perf: skip fine grain noise beyond 750 m (saves 1 apronNoise / ~24 ALU/px).
\t\tfloat nFine = detailFade > 0.001 ? apronNoise(p * 0.32 + vec2(4.1, 19.3)) : 0.5;
\t\t// Concrete tonal mottling and aggregate grain.
\t\tfloat shade = 0.90 + 0.14 * nLarge + 0.07 * (nMed - 0.5) + 0.05 * (nFine - 0.5) * detailFade;
\t\t// Precast slab expansion joints every 14 m, faded with range to avoid shimmer.
\t\tfloat jointFade = 1.0 - smoothstep(120.0, 460.0, camDist);
\t\tif (jointFade > 0.001) {
\t\t\tvec2 j = abs(fract(p / 14.0 + 0.5) - 0.5) * 14.0;
\t\t\tfloat joint = (1.0 - smoothstep(0.08, 0.24, min(j.x, j.y))) * jointFade;
\t\t\tshade *= 1.0 - 0.09 * joint;
\t\t}
\t\t// Darker asphalt service roads: quay road (q+40..q+56) and rear road (q+206..q+222).
\t\tfloat quayRoad = smoothstep(39.2, 40.4, zOff) * (1.0 - smoothstep(55.6, 56.8, zOff)) * (1.0 - smoothstep(1098.0, 1106.0, p.x));
\t\tfloat rearRoad = smoothstep(205.2, 206.4, zOff) * (1.0 - smoothstep(221.6, 222.8, zOff));
\t\tfloat road = max(quayRoad, rearRoad);
\t\t// Perf: guard wheel-track exp() terms on road > 0.001 (saves 8 exp / ~32 ALU on ~94% of apron pixels,
\t\t// and splits quay vs rear lanes so road pixels evaluate 4 exp instead of 8).
\t\tif (road > 0.001) {
\t\t\tfloat rTrack = 0.0;
\t\t\tif (quayRoad > 0.001) {
\t\t\t\tfloat t0 = (zOff - 43.2) * 0.85, t1 = (zOff - 45.6) * 0.85, t2 = (zOff - 50.4) * 0.85, t3 = (zOff - 52.8) * 0.85;
\t\t\t\trTrack += exp(-t0 * t0) + exp(-t1 * t1) + exp(-t2 * t2) + exp(-t3 * t3);
\t\t\t}
\t\t\tif (rearRoad > 0.001) {
\t\t\t\tfloat t4 = (zOff - 209.2) * 0.85, t5 = (zOff - 211.6) * 0.85, t6 = (zOff - 216.4) * 0.85, t7 = (zOff - 218.8) * 0.85;
\t\t\t\trTrack += exp(-t4 * t4) + exp(-t5 * t5) + exp(-t6 * t6) + exp(-t7 * t7);
\t\t\t}
\t\t\tshade *= mix(1.0, 0.76 - 0.05 * clamp(rTrack, 0.0, 1.0), road);
\t\t}
\t\t// Ferry vehicle marshalling asphalt pad on the west (e < -1195 => x > 1195).
\t\tfloat ferryPad = smoothstep(1193.0, 1199.0, p.x) * smoothstep(22.0, 26.0, zOff) * (1.0 - smoothstep(114.0, 120.0, zOff));
\t\tshade *= mix(1.0, 0.80, ferryPad);
\t\t// Heavy-duty worn concrete in the eastern container stacking yard (e > 145 => x < -145).
\t\tfloat yard = (1.0 - smoothstep(-148.0, -142.0, p.x)) * smoothstep(79.0, 82.0, zOff) * (1.0 - smoothstep(156.0, 160.0, zOff));
\t\tshade *= mix(1.0, 0.86, yard);
\t\t// Lighter concrete coping along the berth face and damp salt darkening at the lip.
\t\tfloat cope = 1.0 - smoothstep(2.4, 3.8, zOff);
\t\tshade *= mix(1.0, 1.07, cope);
\t\tshade *= 1.0 - 0.14 * (1.0 - smoothstep(0.0, 0.9, zOff));
\t\tvec3 concreteTint = mix(vec3(0.97, 0.97, 0.99), vec3(1.03, 1.01, 0.98), nLarge);
\t\tdiffuseColor.rgb *= concreteTint * shade;
\t\t// Tyre scuffs and dark oil stains in working zones (apron, roads, yard, warehouse bays).
\t\t// Perf: skipped entirely in Lite FX and outside working zones (saves 2 apronNoise / ~48 ALU/px).
\t\tif (uApronLite < 0.5) {
\t\t\tfloat whForecourt = smoothstep(64.0, 68.0, zOff) * (1.0 - smoothstep(114.0, 122.0, zOff)) * smoothstep(280.0, 340.0, p.x);
\t\t\tfloat workZone = clamp((1.0 - smoothstep(35.0, 40.0, zOff)) + road + ferryPad + yard + whForecourt, 0.0, 1.0);
\t\t\tif (workZone > 0.001) {
\t\t\t\tfloat stainN = apronNoise(p * 0.045 + vec2(31.2, 7.8)) * apronNoise(p * 0.14 + vec2(2.3, 41.5));
\t\t\t\tfloat stain = smoothstep(0.40, 0.65, stainN) * workZone;
\t\t\t\tdiffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.56, 0.54, 0.50), stain * 0.74);
\t\t\t}
\t\t}
\t}`);
  };
  mat.customProgramCacheKey = () => `apron-v2-${quayN}`;
  return mat;
}

/** Instanced marine bollards (cast-iron baseplate + safety-yellow T-head barrel). */
function buildBollards(THREE, e0, e1, quayN) {
  const positions = [];
  for (let e = e0 + 15; e < e1; e += 22) positions.push([X(e), 3.5, quayN + 1.35]);
  const base = new THREE.BoxGeometry(1.15, 0.16, 1.15);
  base.translate(0, 0.08, 0);
  const barrel = new THREE.CylinderGeometry(0.28, 0.32, 0.68, 8);
  barrel.translate(0, 0.5, 0);
  const head = new THREE.CylinderGeometry(0.42, 0.34, 0.2, 8);
  head.translate(0, 0.9, 0);
  const geo = mergeTinted(THREE, [[base, 0x22262a], [barrel, 0xd9b526], [head, 0xe5c22e]]);
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.72, metalness: 0.22, emissive: 0x0a0f16
  });
  const mesh = new THREE.InstancedMesh(geo, mat, positions.length);
  mesh.name = 'bollards';
  const m = new THREE.Matrix4();
  positions.forEach(([x, y, z], i) => {
    m.makeTranslation(x, y, z);
    mesh.setMatrixAt(i, m);
  });
  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingSphere();
  return {
    mesh,
    dispose() { geo.dispose(); mat.dispose(); mesh.dispose(); }
  };
}

function buildHarbour(THREE, b, H, scenario, rng, lamps, beacons, lite) {
  const extras = [];
  const disposers = [];
  for (const r of H.breakwaters) {
    const w = r.e1 - r.e0, d = r.n1 - r.n0;
    const x = X((r.e0 + r.e1) / 2), z = (r.n0 + r.n1) / 2;
    b.box(w + 14, 8, d + 14, [x, -3, z], 0x6b6862);       // rubble mound
    b.box(w + 4, 2, d + 4, [x, 1.5, z], 0x7d7a73);
    b.box(w, 2.6, d, [x, 3.5, z], 0xb9b4a8);              // concrete crown
    // Wave wall on the seaward edge.
    if (w > d) b.box(w, 1.6, 2.2, [x, 5.6, r.n0 + 1.1], 0xa9a397);
    else b.box(2.2, 1.6, d, [X(r.e0 < 0 ? r.e0 + 1.1 : r.e1 - 1.1), 5.6, z], 0xa9a397);
  }
  // Quay wall and apron (the berth face runs along n = quayN; top surface at y = 3.5).
  const q = H.quayN;
  const e0 = -1290, e1 = 1290;
  b.box(e1 - e0, 12, 520, [0, -2.8, q + 260], 0x8f8b83);
  let apronLiteUniform = null;
  if (lite) {
    b.box(e1 - e0, 0.3, 520, [0, 3.35, q + 260], 0x9c978d);
  } else {
    const apronGeo = new THREE.BoxGeometry(e1 - e0, 0.3, 520);
    const apronMat = createApronMaterial(THREE, q, lite);
    apronLiteUniform = apronMat.userData.uApronLite;
    const apronMesh = new THREE.Mesh(apronGeo, apronMat);
    apronMesh.name = 'quay-apron';
    apronMesh.position.set(0, 3.35, q + 260);
    extras.push(apronMesh);
    disposers.push({ dispose() { apronGeo.dispose(); apronMat.dispose(); } });
  }
  // Fender rub-rail and vertical rubber fender pads along the berth face.
  b.box(e1 - e0, 2.2, 0.4, [0, 1.3, q - 0.15], 0x26292d);
  for (let e = e0 + 15; e < e1; e += 22) b.box(1.6, 2.3, 0.6, [X(e), 1.35, q - 0.45], 0x17191c);
  // Precast concrete coping and yellow safety edge line along the quay face.
  b.box(e1 - e0, 0.07, 1.0, [0, 3.535, q + 0.5], 0xbdb8ac);
  b.box(e1 - e0, 0.08, 0.48, [0, 3.54, q + 2.3], 0xe5c22e);
  // Instanced bollards along the quay edge (kept in Lite FX too).
  const bollards = buildBollards(THREE, e0, e1, q);
  extras.push(bollards.mesh);
  disposers.push(bollards);
  // Berth section dividers and rear apron safety line (e = -1100..1260).
  b.box(2360, 0.08, 0.45, [X(80), 3.54, q + 38.5], 0xe5c22e);
  for (const e of [-1060, -840, -580, -260, 160, 620, 1020]) {
    b.box(0.55, 0.08, 36.6, [X(e), 3.54, q + 19.9], 0xe5c22e);
  }
  // Quay service road lane markings (z = q+40..q+56, clear of floodlights at q+60).
  for (const dz of [40.6, 55.4]) b.box(2360, 0.08, 0.42, [X(80), 3.54, q + dz], 0xd8d5cc);
  for (let e = -1090; e < 1250; e += 24) b.box(10, 0.08, 0.36, [X(e), 3.54, q + 48], 0xe5c22e);
  // Rear port service road lane markings (z = q+206..q+222).
  for (const dz of [206.6, 221.4]) b.box(2520, 0.08, 0.42, [0, 3.54, q + dz], 0xd8d5cc);
  for (let e = -1245; e < 1245; e += 28) b.box(10, 0.08, 0.36, [X(e), 3.54, q + 214], 0xe5c22e);
  // Ferry vehicle marshalling lanes on the western terminal apron.
  for (let e = -1268; e <= -1208; e += 15) b.box(0.4, 0.08, 88, [X(e), 3.54, q + 70], 0xe5c22e);
  b.box(64, 0.08, 0.7, [X(-1238), 3.54, q + 26], 0xd8d5cc);
  // Steel gantry crane rails and yellow clearance stripes along the eastern berths.
  for (const dz of [4, 34]) {
    b.box(1044, 0.06, 1.5, [X(700), 3.53, q + dz], 0x52565a);
    b.box(1040, 0.16, 0.34, [X(700), 3.6, q + dz], 0x2b2e33);
    b.box(1040, 0.04, 0.18, [X(700), 3.7, q + dz], 0x8d9399);
    b.box(1044, 0.08, 0.26, [X(700), 3.54, q + dz - 1.15], 0xdcb829);
    b.box(1044, 0.08, 0.26, [X(700), 3.54, q + dz + 1.15], 0xdcb829);
    for (const endE of [179, 1221]) b.box(1.4, 1, 1.2, [X(endE), 4, q + dz], 0xdcb829);
  }
  // Ship-to-shore gantry cranes on the eastern container berths.
  for (const e of [300, 470, 760, 930, 1100]) crane(X(e));
  function crane(x) {
    const red = 0xc0392b, white = 0xe8e6e1;
    for (const z of [q + 4, q + 34]) for (const dx of [-9, 9]) b.box(1.6, 44, 1.6, [x + dx, 25.5, z], red);
    for (const z of [q + 4, q + 34]) b.box(20, 2, 2, [x, 46.5, z], red);
    for (const dx of [-9, 9]) b.box(1.6, 2.2, 32, [x + dx, 10, q + 19], red);
    b.box(4, 3, 120, [x, 48, q - 18], white);                      // boom, out over the berth
    b.box(9, 6, 12, [x, 52, q + 28], white);                        // machinery house
    b.box(4, 5, 4, [x, 44, q - 2], 0x2b3036);                       // trolley cab
    for (const dz of [-60, 40]) b.box(0.4, 0.4, 70, [x, 56 + (dz < 0 ? -2 : 2), q - 5 + dz * 0.25], white, { rot: [dz < 0 ? 0.12 : -0.15, 0, 0] });
    beacons.push({ kind: 'obstruction', character: parseCharacter('F R'), phase: 0, pos: [x, 56, q + 28], colour: 'red', size: 1.6 });
    lamps.push([x, 47, q - 70, 'white'], [x, 47, q - 20, 'white']);
  }
  // Container yard: stacks of 40 ft boxes behind the eastern berths, with bay guide lines.
  for (const dz of [82, 156]) b.box(1100, 0.08, 0.45, [X(700), 3.54, q + dz], 0xe5c22e);
  for (const e of [150, 520, 885, 1250]) b.box(0.45, 0.08, 74, [X(e), 3.54, q + 119], 0xe5c22e);
  const boxColours = [0xb5432f, 0x2d5f9a, 0x3f8a4a, 0xd98c2b, 0x8c8c8c, 0x6b3a7a, 0xc9b23a, 0x245a5a, 0xe2e0d8];
  for (let row = 0; row < 7; row++) {
    for (let e = 160; e < 1240; e += 14.5) {
      if (rng() < 0.18) continue;
      const tiers = 1 + Math.floor(rng() * 4);
      for (let t = 0; t < tiers; t++) b.cargo(12.2, 2.55, 2.44, [X(e), 3.5 + 1.3 + t * 2.6, q + 90 + row * 9], pick(rng, boxColours));
    }
  }
  // Warehouses and the ferry terminal on the western quay, with loading-bay markings.
  for (const [e, w, d, h] of [[-1000, 140, 60, 14], [-760, 110, 60, 12], [-420, 150, 70, 16]]) {
    b.box(w, h, d, [X(e), 3.5 + h / 2, q + 150], 0xc8c3b6);
    b.box(w + 2, 1.2, d + 2, [X(e), 3.5 + h + 0.6, q + 150], 0x6f7a80);
    b.box(w + 16, 0.08, 0.45, [X(e), 3.54, q + 68], 0xe5c22e);
    for (const s of [-1, 1]) b.box(0.45, 0.08, 44, [X(e + s * (w / 2 + 8)), 3.54, q + 90], 0xe5c22e);
  }
  b.box(48, 10, 26, [X(-1165), 8.5, q + 40], 0xe9e6dc);
  b.box(50, 1, 28, [X(-1165), 14, q + 40], 0x3b6e8f);
  b.box(14, 8, 26, [X(-1120), 7.5, q + 13], 0xd0ccc0);                  // linkspan
  b.box(30, 46, 30, [X(-120), 3.5 + 23, q + 260], 0xd9d6cc);              // port office
  for (let k = 0; k < 7; k++) lamps.push([X(-120) + 15.4, 8 + k * 6, q + 255 - (k % 2) * 8, 'cool']);
  // High-mast floodlights over the quay and yard.
  for (let e = e0 + 80; e < e1; e += 160) {
    b.rod(0.4, 30, [X(e), 18.5, q + 60], 0x9aa0a4);
    lamps.push([X(e), 34, q + 60, 'sodium'], [X(e) + 1.5, 34, q + 60, 'sodium']);
  }
  for (let e = e0 + 30; e < e1; e += 45) lamps.push([X(e), 9, q + 6, 'sodium']);
  for (const r of H.breakwaters) {
    if (r.e1 - r.e0 < r.n1 - r.n0) continue;
    for (let e = r.e0 + 40; e < r.e1 - 40; e += 90) lamps.push([X(e), 7.5, (r.n0 + r.n1) / 2, 'sodium']);
  }
  return {
    extras,
    apronLiteUniform,
    dispose() { for (const d of disposers) d.dispose(); }
  };
}

/* ── World ─────────────────────────────────────────────────────────────── */

/**
 * @param {*} THREE
 * @param {*} scenario a SCENARIOS entry
 * @param {{lite?: boolean, glowTexture: *, materials: {paint, glow, sail}}} opts
 * @returns {{group, groundAt(e,n), aids, update(t, view), dispose()}}
 */
export function buildWorld(THREE, scenario, { lite = false, glowTexture, materials }) {
  const group = new THREE.Group();
  group.name = `world-${scenario.id}`;
  const rng = mulberry32(0x5eed + scenario.id.length * 101);
  const disposers = [];

  const houses = scenario.houses?.(rng, lite ? 600 : undefined) ?? [];
  // Built-up ground: tint the terrain under the towns.
  const cells = new Map();
  for (const h of houses) {
    const key = `${Math.round(h.e / 300)},${Math.round(h.n / 300)}`;
    cells.set(key, (cells.get(key) ?? 0) + 1);
  }
  const urbanAt = (e, n) => clamp((cells.get(`${Math.round(e / 300)},${Math.round(n / 300)}`) ?? 0) / 10, 0, 1);

  const terrain = buildTerrain(THREE, scenario, { lite, urbanAt });
  if (terrain) { group.add(terrain.mesh); disposers.push(terrain); }
  const groundAt = terrain?.groundAt ?? (() => -40);
  const trees = terrain ? buildTrees(THREE, scenario, groundAt, urbanAt, mulberry32(0x7ee5 + scenario.id.length), lite) : null;
  if (trees) { group.add(trees.group); disposers.push(trees); }

  const windows = [];
  const town = buildTown(THREE, houses, rng, windows, lite);
  if (town) { group.add(town.group); disposers.push(town); }

  // Static structures merged per material, plus their lamps and beacons.
  const b = createPartBuilder(THREE);
  const lamps = [];
  const beacons = [];
  if (scenario.bridge) buildBridge(b, scenario.bridge(), scenario, lamps, beacons);
  let apronLiteUniform = null;
  if (scenario.harbour) {
    const harbour = buildHarbour(THREE, b, scenario.harbour, scenario, rng, lamps, beacons, lite);
    apronLiteUniform = harbour.apronLiteUniform;
    for (const obj of harbour.extras) group.add(obj);
    disposers.push(harbour);
  }

  // Street lights along the shore in front of the towns.
  if (scenario.id === 'strait') {
    for (const h of houses) {
      if (rng() < 0.08) lamps.push([X(h.e) + (rng() - 0.5) * 30, h.h + 6, h.n + (rng() - 0.5) * 30, 'sodium']);
    }
  }

  const floating = [];
  const aids = scenario.aids();
  for (const aid of aids) {
    const character = parseCharacter(aid.character);
    const ground = Math.max(0, groundAt(aid.e, aid.n), scenario.heightAt(aid.e, aid.n));
    if (aid.kind === 'lighthouse') {
      const y = lighthouse(b, X(aid.e), Math.max(ground, aid.base ?? 0) - 1, aid.n, aid.height ?? 24);
      beacons.push({ kind: aid.kind, aid, character, phase: aid.phase ?? 0, pos: [X(aid.e), y, aid.n], colour: character.colour, size: 4.5 });
    } else if (aid.kind === 'head-port' || aid.kind === 'head-stbd') {
      const y = lightTower(b, X(aid.e), 4.8, aid.n, aid.height ?? 10, aid.kind === 'head-port' ? 0xc4231b : 0x138a3c);
      beacons.push({ kind: aid.kind, aid, character, phase: aid.phase ?? 0, pos: [X(aid.e), y, aid.n], colour: character.colour, size: 2.6 });
    } else {
      const mark = buoy(THREE, aid.kind, materials);
      mark.group.position.set(X(aid.e), 0, aid.n);
      group.add(mark.group);
      disposers.push(mark);
      const beacon = { kind: aid.kind, aid, character, phase: aid.phase ?? 0, pos: [X(aid.e), mark.lightY, aid.n], colour: character.colour, size: 2.2, float: mark };
      floating.push(beacon);
      beacons.push(beacon);
    }
  }

  const geos = b.finish();
  for (const [bucket, g] of Object.entries(geos)) group.add(new THREE.Mesh(g, materials[bucket] ?? materials.paint));
  disposers.push({ dispose() { Object.values(geos).forEach((g) => g.dispose()); } });

  const windowLamps = buildLamps(THREE, windows, lite ? 2 : 2.4);
  const streetLamps = buildLamps(THREE, lamps, lite ? 2.6 : 3.2);
  for (const l of [windowLamps, streetLamps]) if (l) { group.add(l.points); disposers.push(l); }

  // Glow sprites for every beacon; drawn on top after a line-of-sight test.
  for (const beacon of beacons) {
    const mat = new THREE.SpriteMaterial({
      map: glowTexture, color: LIGHT_COLOURS[beacon.colour] ?? LIGHT_COLOURS.white, transparent: true,
      blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, fog: false, opacity: 0
    });
    beacon.sprite = new THREE.Sprite(mat);
    beacon.sprite.position.fromArray(beacon.pos);
    beacon.sprite.renderOrder = 10;
    beacon.level = 0;
    beacon.sight = 1;
    beacon.range = (AID_RANGE[beacon.kind] ?? 3) * NM;
    (beacon.float ? beacon.float.group : group).add(beacon.sprite);
    if (beacon.float) beacon.sprite.position.set(0, beacon.pos[1], 0);
    disposers.push({ dispose() { mat.dispose(); } });
  }

  let sightCursor = 0;
  const v = new THREE.Vector3();

  /**
   * @param {number} t simulation clock (s), drives the light characters
   * @param {{camera, dayMix:number, fogFar:number, restricted:boolean, chop:number,
   *   lineOfSight(from:number[], to:number[]):boolean, glowScale(d:number):number}} view
   */
  function update(t, view) {
    if (apronLiteUniform && view.lite !== undefined) apronLiteUniform.value = view.lite ? 1 : 0;
    const night = 1 - smooth(0.25, 0.85, view.dayMix);
    // Shore lights carry a little further than the fog's far plane.
    const reach = Number.isFinite(view.fogFar) ? view.fogFar * 1.1 : 1e9;
    for (const l of [windowLamps, streetLamps]) {
      if (!l) continue;
      l.material.opacity = night;
      l.reach.value = reach;
    }
    for (const f of floating) {
      const ph = f.phase * 1.7 + f.aid.e * 0.01;
      f.float.group.position.y = Math.sin(t * 1.1 + ph) * 0.35 * view.chop - 0.4;
      f.float.group.rotation.z = Math.sin(t * 0.9 + ph) * 0.06 * view.chop;
      f.float.group.rotation.x = Math.sin(t * 0.7 + ph * 1.3) * 0.05 * view.chop;
    }
    // Line-of-sight checks are spread across frames.
    const checks = Math.min(beacons.length, 6);
    for (let k = 0; k < checks; k++) {
      const beacon = beacons[sightCursor++ % beacons.length];
      beacon.sprite.getWorldPosition(v);
      beacon.sight = view.lineOfSight([v.x, v.y, v.z]) ? 1 : 0;
    }
    const lit = Math.max(night, view.restricted ? 1 : 0);
    for (const beacon of beacons) {
      beacon.sprite.getWorldPosition(v);
      const d = v.distanceTo(view.camera.position);
      const on = characterOn(beacon.character, t + beacon.phase) ? 1 : 0;
      // Incandescent-like ramp so flashes do not pop.
      beacon.level += (on - beacon.level) * Math.min(1, view.frameDt * 14);
      const range = Math.min(beacon.range, view.fogFar * 1.25);
      const fade = (1 - smooth(range * 0.7, range, d)) * beacon.sight * lit;
      beacon.sprite.material.opacity = beacon.level * fade;
      beacon.sprite.visible = beacon.sprite.material.opacity > 0.01;
      beacon.sprite.scale.setScalar(Math.max(beacon.size, view.glowScale(d) * (beacon.kind === 'lighthouse' ? 1.35 : 1)));
    }
  }

  return {
    group, groundAt, aids, beacons, houses: houses.length,
    trees: trees?.count ?? 0,
    seabed: terrain?.seabed ?? null,
    update,
    dispose() {
      for (const d of disposers) d.dispose();
      group.removeFromParent();
    }
  };
}
