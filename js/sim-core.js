/* ==========================================================================
   COLREG 3D — Voyage simulation core
   --------------------------------------------------------------------------
   Pure logic for the Simulation mode: no DOM, no WebGL, fully testable in
   Node. Everything here works in navigation coordinates — metres east (e)
   and north (n), headings clockwise from north — and the renderer maps them
   into the scene (x = −e, z = n; see voyage.js).

     • seedable randomness, vessel catalogue and fictional names
     • COLREG status → rule-database configuration, light mounting, Rule 22
       ranges and aids-to-navigation light characters
     • own-ship manoeuvring model (telegraph, rudder, bow thruster)
     • three scenarios: strait transit, harbour departure, open sea
     • traffic: lane following, ferries, fishing, anchorages, tows, spacing
       and give-way behaviour for vessels that the rules make give way
     • target assessment (Rules 13–15 plus Rule 18 responsibilities),
       collision and grounding checks
   ========================================================================== */

import { norm360, angleDelta, resolveLight, STARBOARD_X } from './navigation.js';
import { classifyEncounter } from './encounter.js';
import { imazuLayout, imazuCaseNumber, IMAZU_RUN, IMAZU_SAFE, IMAZU_ARRIVE, IMAZU_PAST } from './imazu.js';

export const KN = 0.514444;          // m/s per knot
export const NM = 1852;              // metres per nautical mile
const RAD = Math.PI / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/* ── Randomness ────────────────────────────────────────────────────────── */

/** Small, fast, seedable PRNG. Returns floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const pick = (rng, list) => list[Math.floor(rng() * list.length) % list.length];
export const between = (rng, lo, hi) => lo + (hi - lo) * rng();
export function weighted(rng, table) {
  const total = table.reduce((sum, [, w]) => sum + w, 0);
  let r = rng() * total;
  for (const [value, w] of table) { r -= w; if (r <= 0) return value; }
  return table[table.length - 1][0];
}

/** Smooth 2D value noise in [−1, 1]; deterministic, no tables. */
export function valueNoise(x, y) {
  const hash = (i, j) => {
    let h = Math.imul(i, 374761393) + Math.imul(j, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = x - xi, fy = y - yi;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
  return (a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy) * 2 - 1;
}

/* ── Vessel catalogue ──────────────────────────────────────────────────── */

/** Proportions are fractions of length; speeds in knots. */
export const SHIP_TYPES = Object.freeze({
  container: { label: 'Container ship', L: [150, 330], B: 0.14, D: 0.082, T: 0.045, speed: [14, 21] },
  tanker: { label: 'Tanker', L: [110, 330], B: 0.18, D: 0.095, T: 0.06, speed: [11, 15] },
  bulk: { label: 'Bulk carrier', L: [120, 290], B: 0.16, D: 0.092, T: 0.058, speed: [11, 14] },
  lng: { label: 'LNG carrier', L: [250, 295], B: 0.16, D: 0.1, T: 0.042, speed: [16, 19] },
  coaster: { label: 'General cargo ship', L: [70, 125], B: 0.16, D: 0.09, T: 0.055, speed: [10, 13] },
  cruise: { label: 'Cruise ship', L: [200, 330], B: 0.125, D: 0.07, T: 0.027, speed: [16, 21] },
  ferry: { label: 'Passenger ferry', L: [45, 180], B: 0.17, D: 0.085, T: 0.035, speed: [12, 20] },
  tug: { label: 'Tug', L: [24, 38], B: 0.35, D: 0.16, T: 0.12, speed: [8, 12] },
  barge: { label: 'Barge', L: [40, 70], B: 0.26, D: 0.075, T: 0.05, speed: [0, 0] },
  trawler: { label: 'Fishing vessel', L: [18, 45], B: 0.26, D: 0.15, T: 0.09, speed: [3, 10] },
  sailboat: { label: 'Sailing yacht', L: [9, 18], B: 0.3, D: 0.13, T: 0.055, speed: [4, 8] },
  motorboat: { label: 'Motor yacht', L: [7, 14], B: 0.33, D: 0.17, T: 0.06, speed: [12, 22] },
  pilot: { label: 'Pilot boat', L: [14, 20], B: 0.31, D: 0.17, T: 0.07, speed: [10, 18] }
});

/** Ships the trainee can take command of. */
export const OWN_SHIPS = Object.freeze({
  container: { type: 'container', L: 220, label: 'Container ship · 220 m' },
  ferry: { type: 'ferry', L: 140, label: 'Ro-Pax ferry · 140 m' },
  coaster: { type: 'coaster', L: 95, label: 'General cargo · 95 m' },
  tug: { type: 'tug', L: 32, label: 'Harbour tug · 32 m' }
});

const NAMES = {
  big: ['Aegean Star', 'Marmara Dawn', 'Nordic Pioneer', 'Cape Horizon', 'Blue Meridian', 'Silver Tide',
    'Levant Trader', 'Anatolian Sun', 'Ionian Breeze', 'Polar Light', 'Atlas Voyager', 'Orion Express',
    'Kuzey Rüzgarı', 'Ege Güneşi', 'Pelagos', 'Morning Glory', 'Sea Falcon', 'Amber Wave', 'Northern Spirit',
    'Coral Bay', 'Ocean Pilgrim', 'Deniz Yıldızı', 'Poyraz', 'Lodos', 'Karayel', 'Mistral Bay', 'Cygnus',
    'Andromeda', 'Taurus Bridge', 'Halcyon', 'Meltem', 'Sirius Line'],
  small: ['Yakamoz', 'Martı', 'Reis', 'Hamsi', 'Palamut', 'Lüfer', 'Kestrel', 'Albatross', 'Sirocco',
    'Gümüş', 'Dolphin', 'Ada', 'Petrel', 'Kaptan', 'Mercan', 'Sinbad', 'Zephyr', 'Kırlangıç']
};

/** Fictional name, with a hull number for working craft. */
export function shipName(type, rng) {
  if (type === 'pilot') return `Pilot ${1 + Math.floor(rng() * 9)}`;
  if (type === 'tug') return `${pick(rng, ['Kaptan', 'Hercules', 'Ercan', 'Boğa', 'Titan', 'Atlas'])} ${1 + Math.floor(rng() * 12)}`;
  if (type === 'barge') return `Barge ${100 + Math.floor(rng() * 800)}`;
  const small = ['trawler', 'sailboat', 'motorboat'].includes(type);
  return pick(rng, small ? NAMES.small : NAMES.big) + (small && rng() < 0.5 ? ` ${1 + Math.floor(rng() * 20)}` : '');
}

/**
 * Picks a vessel name not in `used`, keeping `preferred` when it is free and
 * falling back to a numbered name if the name list runs out.
 */
export function uniqueShipName(type, rng, used, preferred = null) {
  if (preferred && !used.has(preferred)) return preferred;
  if (type === 'pilot' || type === 'tug' || type === 'barge') {
    for (let i = 0; i < 24; i++) {
      const candidate = shipName(type, rng);
      if (!used.has(candidate)) return candidate;
    }
    const prefix = type === 'pilot' ? 'Pilot' : type === 'tug' ? 'Tug' : 'Barge';
    for (let n = type === 'barge' ? 100 : 1; ; n++) {
      const candidate = `${prefix} ${n}`;
      if (!used.has(candidate)) return candidate;
    }
  }
  const small = ['trawler', 'sailboat', 'motorboat'].includes(type);
  const pool = small ? NAMES.small : NAMES.big;
  const free = pool.filter((name) => !used.has(name));
  if (free.length) return pick(rng, free);
  const base = preferred && !/\s\d+$/.test(preferred) ? preferred : pick(rng, pool);
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Concrete dimensions for one vessel of a type. */
export function makeShipSpec(type, rng, overrides = {}) {
  const t = SHIP_TYPES[type];
  if (!t) throw new RangeError(`Unknown ship type: ${type}`);
  const L = Math.round(overrides.L ?? between(rng, t.L[0], t.L[1]));
  return {
    type, L,
    B: Math.round(L * t.B * 10) / 10,
    D: Math.max(1.2, Math.round(L * t.D * 10) / 10),
    T: Math.max(0.5, Math.round(L * t.T * 10) / 10),
    maxSpeedKn: t.speed[1],
    seed: overrides.seed ?? Math.floor(rng() * 2 ** 31),
    name: overrides.name ?? shipName(type, rng),
    combinedLantern: overrides.combinedLantern ?? (type === 'sailboat' && L < 20 && rng() < 0.5),
    label: t.label
  };
}

/* ── COLREG status → rule-database configuration ───────────────────────── */

/**
 * `precedence` orders Rule 18 responsibilities for a power-driven vessel:
 * 5 NUC/RAM, 4 constrained by draught, 3 fishing, 2 sailing, 1 power-driven.
 */
export const STATUSES = Object.freeze({
  underway: { label: 'Power-driven, underway', precedence: 1,
    entry: (s) => (s.L < 12 ? 'power-under-12m' : s.L < 50 ? 'power-under-50m' : 'power-50m-and-over') },
  anchored: { label: 'At anchor', precedence: 0,
    entry: (s) => (s.L < 50 ? 'anchored-under-50m' : 'anchored-50m-and-over') },
  moored: { label: 'Made fast alongside', precedence: 0, entry: () => null },
  towing: { label: 'Towing, tow 200 m or less', precedence: 1, entry: () => 'towing-under-200m' },
  towed: { label: 'Being towed', precedence: 1, entry: () => 'vessel-towed' },
  trawling: { label: 'Engaged in trawling', precedence: 3, entry: () => 'fishing-trawling' },
  fishing: { label: 'Engaged in fishing', precedence: 3, entry: () => 'fishing-other' },
  sailing: { label: 'Sailing', precedence: 2,
    entry: (s) => (s.combinedLantern ? 'sailing-under-20m-combined' : 'sailing-underway') },
  pilot: { label: 'Pilot vessel on pilotage duty', precedence: 1, entry: () => 'pilot-underway' },
  cbd: { label: 'Constrained by her draught', precedence: 4, entry: () => 'constrained-by-draught' },
  nuc: { label: 'Not under command', precedence: 5, entry: () => 'nuc-making-way' },
  ram: { label: 'Restricted in her ability to manoeuvre', precedence: 5, entry: () => 'ram-making-way' }
});

export function colregEntryId(spec, status) {
  return (STATUSES[status] ?? STATUSES.underway).entry(spec);
}

/**
 * Positions a configuration's lights on a hull's mounts. All-round lights
 * stack down the mast in database order (the data lists them top first:
 * green over white, white over red, red over red). Masthead lights in a
 * vertical line rise from the forward masthead position.
 */
export function mountLights(entry, mounts) {
  const st = mounts.stack;
  const step = mounts.vertStep ?? 2;
  const fwd = mounts.mastheadFwd ?? mounts.mastheadAft ?? [st.x ?? 0, st.top + 1, st.z];
  let stackIndex = 0;
  const up = (p, dy) => [p[0], p[1] + dy, p[2]];
  return (entry?.lights ?? []).map((light) => {
    const { arc, centre } = resolveLight(light);
    let pos;
    switch (light.id) {
      case 'masthead-fwd': case 'masthead-vert-3': pos = fwd; break;
      case 'masthead-vert-2': pos = up(fwd, step); break;
      case 'masthead-vert-1': pos = up(fwd, step * 2); break;
      case 'masthead-aft': pos = mounts.mastheadAft ?? [fwd[0], fwd[1] + 4.5, fwd[2] - 2]; break;
      case 'sidelight-stbd': pos = [STARBOARD_X * mounts.side.x, mounts.side.y, mounts.side.z]; break;
      case 'sidelight-port': pos = [-STARBOARD_X * mounts.side.x, mounts.side.y, mounts.side.z]; break;
      case 'sternlight': pos = mounts.stern; break;
      case 'towing': pos = mounts.towing; break;
      case 'anchor-fwd': pos = mounts.anchorFwd; break;
      case 'anchor-aft': pos = mounts.anchorAft ?? mounts.stern; break;
      case 'combined-lantern-stbd': case 'combined-lantern-port': case 'combined-lantern-stern':
        pos = mounts.combined ?? fwd; break;
      default: pos = [st.x ?? 0, st.top - stackIndex++ * st.step, st.z];
    }
    return {
      id: light.id, label: light.label ?? light.id, colour: light.colour ?? 'white',
      arc, centre, flashing: light.flashing === true, pos: [...pos], rule: light.rule
    };
  });
}

/** Rule 22 minimum ranges of visibility, in nautical miles. */
export function lightRangeNm(lightId, length) {
  const kind = /^masthead/.test(lightId) ? 'masthead'
    : /^(sidelight|combined)/.test(lightId) ? 'side' : 'other';
  if (length >= 50) return { masthead: 6, side: 3, other: 3 }[kind];
  if (length >= 20) return { masthead: 5, side: 2, other: 2 }[kind];
  if (length >= 12) return { masthead: 3, side: 2, other: 2 }[kind];
  return { masthead: 2, side: 1, other: 2 }[kind];
}

/* ── Aids to navigation: light characters ──────────────────────────────── */

/**
 * Parses chart abbreviations such as "Fl(2) W 10s", "LFl W 10s", "Iso G 4s",
 * "Oc R 6s", "Q", "VQ(3) 5s" and "F R" into alternating on/off phases.
 */
export function parseCharacter(text) {
  const m = /^(F|Fl|LFl|Iso|Oc|Q|VQ)(?:\((\d+)\))?(?:\s+([WRGY]))?(?:\s+(\d+(?:\.\d+)?)s)?$/.exec(String(text).trim());
  if (!m) throw new SyntaxError(`Unrecognised light character: ${text}`);
  const [, kind, groupText, letter = 'W', periodText] = m;
  const colour = { W: 'white', R: 'red', G: 'green', Y: 'yellow' }[letter];
  const group = Number(groupText ?? 1);
  const period = Number(periodText ?? 0);
  let phases;
  if (kind === 'F') phases = [1, 0];
  else if (kind === 'Iso') phases = [period / 2, period / 2];
  else if (kind === 'Oc') phases = [period * 0.75, period * 0.25];
  else if (kind === 'LFl') phases = [2, Math.max(1, period - 2)];
  else {
    const [on, gap] = kind === 'Fl' ? [0.5, 1] : kind === 'Q' ? [0.4, 0.6] : [0.2, 0.3];
    phases = [];
    for (let i = 0; i < group; i++) phases.push(on, gap);
    const used = phases.reduce((sum, p) => sum + p, 0);
    if (period > used) phases[phases.length - 1] += period - used;
  }
  return { text, kind, group, colour, phases, period: phases.reduce((sum, p) => sum + p, 0) };
}

/** Whether a light of this character is lit at time t (seconds). */
export function characterOn(character, t) {
  const { phases, period } = character;
  if (!period) return true;
  let x = ((t % period) + period) % period;
  for (let i = 0; i < phases.length; i++) {
    if (x < phases[i]) return i % 2 === 0;
    x -= phases[i];
  }
  return false;
}

/* ── Own-ship manoeuvring model ────────────────────────────────────────── */

export const TELEGRAPH = Object.freeze([
  { order: -3, label: 'Full astern', short: 'F.AST', frac: -0.55 },
  { order: -2, label: 'Half astern', short: 'H.AST', frac: -0.38 },
  { order: -1, label: 'Slow astern', short: 'S.AST', frac: -0.2 },
  { order: 0, label: 'Stop', short: 'STOP', frac: 0 },
  { order: 1, label: 'Dead slow ahead', short: 'D.SLOW', frac: 0.2 },
  { order: 2, label: 'Slow ahead', short: 'SLOW', frac: 0.38 },
  { order: 3, label: 'Half ahead', short: 'HALF', frac: 0.62 },
  { order: 4, label: 'Full ahead', short: 'FULL', frac: 1 }
]);
export const RUDDER_MAX = 35;
export const telegraphEntry = (order) => TELEGRAPH.find((t) => t.order === order) ?? TELEGRAPH[3];

/** Maximum rate of turn (deg/s) at full speed and full rudder. */
export const maxRateOfTurn = (L) => clamp(260 / L, 0.5, 8);

/**
 * Steering gear slew rate (deg/s). SOLAS II-1/29 asks for 35° one side to
 * 30° the other in 28 s at most; big ships sit near that limit, small craft
 * with light rudders are quicker.
 */
export const rudderRate = (L) => clamp(520 / L, 2.4, 6);

/** Pivot point distance forward of amidships when making headway, as a fraction of L. */
export const PIVOT_AHEAD = 0.25;

/** Rate of turn (deg/s) a single right-hand screw adds going full astern: the bow cants to starboard. */
export const PROP_WALK = 0.05;

/** Sideways drift as a fraction of the wind's beam component, once the ship has settled (~20 s). */
export const LEEWAY = 0.02;

/** Shallow-water squat in metres is SQUAT_K · STW² (knots) when the water is under 1.5 draughts deep. */
export const SQUAT_K = 0.012;

/**
 * Bank effect at 10 knots through the water with a bank right alongside:
 * the stern is drawn towards it (m/s of sway) and the bow sheers away from
 * it (deg/s of yaw). Both go with the square of the speed and fade out two
 * beams off the ship's side.
 */
export const BANK_SUCTION = 0.10;
export const BANK_SHEER = 0.08;

/* Share of hull resistance that grows linearly with speed (the rest goes
   with its square), so a stopped engine lets a ship coast for a long time
   but she does come to rest. */
const LINEAR_DRAG = 0.3;

/**
 * Handling figures for the own-ship types, after typical sea-trial data:
 * crash stop from full ahead in ship lengths, time the engine needs at rest
 * before it can run the other way (s), yaw time constant (s), and twin screws
 * (no prop walk). Other types get figures scaled from their length.
 */
const HANDLING = Object.freeze({
  container: { stopL: 8, tacticalL: 4.3, reversal: 20, yawTau: 22, twin: false },
  ferry: { stopL: 5, tacticalL: 3.6, reversal: 6, yawTau: 12, twin: true },
  coaster: { stopL: 6, tacticalL: 3.8, reversal: 10, yawTau: 10, twin: false },
  tug: { stopL: 3, tacticalL: 2.6, reversal: 3, yawTau: 3, twin: true }
});
/** Of the other types, those with twin screws as they are built: cruise ships, pilot boats, motor yachts. */
const TWIN_SCREW = new Set(['cruise', 'pilot', 'motorboat']);

/** Extra hull drag in a turn at full rate: a hard-over turn bleeds speed to about 73 %. */
const TURN_DRAG = 1.6;

const thrustOf = (f) => (f * Math.abs(f) + LINEAR_DRAG * f) / (1 + LINEAR_DRAG);
const dragOf = (u, turning = 0) => (u * Math.abs(u) * (1 + TURN_DRAG * turning) + LINEAR_DRAG * u) / (1 + LINEAR_DRAG);

/** Straight-line crash stop from full ahead, in ship lengths, for a speed time scale tau. */
function crashStopLengths(tau, h, L, V) {
  const dt = 0.5, astern = TELEGRAPH[0].frac;
  let u = 1, engine = 1, idle = 0, x = 0, reversed = false;
  for (let t = 0; t < 7200 && u > 0; t += dt) {
    if (engine === 0 && idle >= h.reversal) reversed = true;
    const want = reversed ? astern : 0;
    engine = Math.abs(want - engine) <= h.ramp * dt ? want : engine + Math.sign(want - engine) * h.ramp * dt;
    idle = engine === 0 ? idle + dt : 0;
    u += ((thrustOf(engine) - dragOf(u)) / tau) * dt;
    x += Math.max(0, u) * V * dt;
  }
  return x / L;
}

export function handlingOf(spec) {
  const { L, maxSpeedKn } = spec;
  const base = HANDLING[spec.type] ?? {
    stopL: clamp(L / 28, 3, 10), tacticalL: 3.8, reversal: clamp(L / 11, 3, 20), yawTau: 3 + L * 0.04, twin: TWIN_SCREW.has(spec.type)
  };
  const h = { ...base, ramp: clamp(25 / L, 0.1, 0.5) };   // engine load change per second (fraction of full)
  const V = Math.max(1, maxSpeedKn) * KN;
  /* Speed time scale tau (du/dt = (thrust − drag) / tau, u = speed / max),
     solved so a crash stop ends stopL lengths on, as on sea trials. */
  let lo = 5, hi = 3000;
  for (let i = 0; i < 32; i++) {
    const mid = (lo + hi) / 2;
    if (crashStopLengths(mid, h, L, V) < h.stopL) lo = mid; else hi = mid;
  }
  h.tau = (lo + hi) / 2;
  // Rate of turn scales with speed over length, so the turning circle is a fixed number of lengths.
  h.rotMax = (360 / Math.PI) * V / (h.tacticalL * L);
  return h;
}

export function createOwnShip(spec, start) {
  const telegraph = start.telegraph ?? 0;
  const frac = telegraphEntry(telegraph).frac;
  const speed = frac * spec.maxSpeedKn * KN;
  const h = norm360(start.heading);
  return {
    spec, e: start.e, n: start.n, heading: h, speed,
    // helm: the ordered rudder angle; null lets callers set `rudder` directly.
    rot: 0, telegraph, rudder: 0, helm: null, thruster: 0,
    // engine: actual output as a telegraph fraction; it lags the order.
    engine: frac, engineDir: Math.sign(frac), stopClock: Infinity, leeway: 0,
    // Ground velocity beyond her own way through the water (m/s east, north):
    // sway, leeway and current.
    drift: [0, 0],
    handling: handlingOf(spec),
    // env: { current(e, n) → [east, north] m/s, windFrom (deg), windKn }
    env: null
  };
}

/** True while the engine is still running down or waiting to restart the other way. */
export const engineReversing = (st) => {
  const order = telegraphEntry(st.telegraph).frac;
  return order !== 0 && Math.sign(st.engine) !== Math.sign(order);
};

/**
 * Advances own ship by dt seconds. First-order lags give big ships their
 * long acceleration, stopping and turning times; the rudder works on flow,
 * so it is weak at low speed and reversed with sternway; the bow thruster
 * only bites below about 4 knots. The steering gear moves the rudder
 * towards the helm order at its slew rate, and a turning ship pivots about
 * a point well forward of amidships (aft of it with sternway), so her
 * stern swings out of the turn.
 */
export function stepOwnShip(st, dt) {
  const { L, maxSpeedKn } = st.spec;
  const hd = st.handling ?? (st.handling = handlingOf(st.spec));
  if (st.engine === undefined) {
    st.engine = telegraphEntry(st.telegraph).frac; st.engineDir = Math.sign(st.engine);
    st.stopClock = Infinity; st.leeway = 0;
  }
  if (st.helm != null) {
    const order = clamp(st.helm, -RUDDER_MAX, RUDDER_MAX);
    const step = rudderRate(L) * dt;
    st.rudder += clamp(order - st.rudder, -step, step);
  }

  /* Engine: follows the telegraph at its load-change rate, but to run the
     other way it must first stop and stay stopped for the reversal time. */
  const order = telegraphEntry(st.telegraph).frac;
  let want = order;
  if (want !== 0 && st.engineDir !== 0 && Math.sign(want) !== st.engineDir) {
    if (st.engine !== 0 || st.stopClock < hd.reversal) want = 0;
    else st.engineDir = Math.sign(want);
  }
  const load = hd.ramp * dt;
  st.engine = Math.abs(want - st.engine) <= load ? want : st.engine + Math.sign(want - st.engine) * load;
  st.stopClock = st.engine === 0 ? st.stopClock + dt : 0;
  if (st.engine !== 0) st.engineDir = Math.sign(st.engine);

  // Thrust against resistance; a hard turn adds drag, so she loses speed in it.
  const maxV = maxSpeedKn * KN;
  const u = st.speed / maxV;
  const rotMax = hd.rotMax;
  st.speed += ((thrustOf(st.engine) - dragOf(u, Math.min(1, (st.rot / rotMax) ** 2))) / hd.tau) * maxV * dt;

  // The rudder works on the water flowing past it: her way, or the screw race
  // when the engine runs ahead (a kick ahead gives steerage from rest). With
  // sternway the race first has to overcome the water coming from astern.
  const wash = st.engine > 0 ? 0.5 * st.engine : 0;
  const flow = clamp(u >= 0 ? Math.max(u, wash) : u + wash, -0.5, 1);
  let rotTarget = (clamp(st.rudder, -RUDDER_MAX, RUDDER_MAX) / RUDDER_MAX) * rotMax * flow * (flow < 0 ? 0.6 : 1);
  const thrusterGrip = clamp(1 - Math.abs(st.speed) / (4 * KN), 0, 1);
  rotTarget += st.thruster * clamp(110 / L, 0.2, 4) * thrusterGrip;
  // A right-hand single screw going astern walks the stern to port.
  if (!hd.twin && st.engine < 0) rotTarget += PROP_WALK * (st.engine / TELEGRAPH[0].frac);
  // Bank effect: with a bank or shoal closer on one side, the stern is drawn
  // towards it and the bow sheers away. Only with headway; negligible slow.
  let bankSway = 0;
  st.bank = 0;
  if (st.env?.depthAt && st.speed > 0.5 * KN) {
    const near = bankProximity(st, st.env.depthAt, st.env.isLand);
    const v2 = (st.speed / (10 * KN)) ** 2;
    st.bank = near.stbd - near.port;   // + = the nearer bank is to starboard
    rotTarget -= st.bank * BANK_SHEER * v2;
    bankSway = st.bank * BANK_SUCTION * v2;
  }
  st.rot += (rotTarget - st.rot) * (1 - Math.exp(-dt / hd.yawTau));
  st.heading = norm360(st.heading + st.rot * dt);

  const h = st.heading * RAD;
  st.e += Math.sin(h) * st.speed * dt;
  st.n += Math.cos(h) * st.speed * dt;
  // Sway that puts the pivot point PIVOT_AHEAD·L forward (aft with sternway):
  // positive to starboard. Fades through zero speed, where thrusters rule.
  const way = clamp(st.speed / (2 * KN), -1, 1);
  let lateral = -way * PIVOT_AHEAD * L * st.rot * RAD + bankSway;
  if (st.thruster) lateral += st.thruster * 0.3 * thrusterGrip * clamp(60 / L, 0.15, 1);

  // Wind pushes her sideways (leeway, settling over ~20 s); current sets her bodily.
  const env = st.env;
  if (env) {
    if (env.windKn && env.leeway !== false) {
      const to = (env.windFrom + 180) * RAD;
      const beam = (Math.sin(to) * Math.cos(h) - Math.cos(to) * Math.sin(h)) * env.windKn * KN;
      st.leeway += (LEEWAY * beam - st.leeway) * (1 - Math.exp(-dt / 20));
      lateral += st.leeway;
    }
  }
  const set = env?.current?.(st.e, st.n) ?? [0, 0];
  const drift = st.drift ?? (st.drift = [0, 0]);
  drift[0] = Math.cos(h) * lateral + set[0];
  drift[1] = -Math.sin(h) * lateral + set[1];
  st.e += drift[0] * dt;
  st.n += drift[1] * dt;
  return st;
}

/** Velocity over the ground [east, north] in m/s: way through the water plus drift. */
export function groundVelocity(s) {
  const h = s.heading * RAD;
  return [Math.sin(h) * s.speed + (s.drift?.[0] ?? 0), Math.cos(h) * s.speed + (s.drift?.[1] ?? 0)];
}

/** Course and speed over the ground: [COG in degrees, SOG in m/s]. */
export function overGround(s) {
  const [ve, vn] = groundVelocity(s);
  return [norm360(Math.atan2(ve, vn) / RAD), Math.hypot(ve, vn)];
}

/**
 * Under-keel clearance at the shallowest of the hull's bow, stern, sides and
 * middle: depth − draught − squat. `depthAt(e, n)` is the seabed height
 * (negative under water). Squat follows SQUAT_K·STW² in water under 1.5
 * draughts deep and fades out by 4 draughts.
 */
export function underKeel(ship, depthAt) {
  const { bow, stern } = footprint(ship);
  const h = ship.heading * RAD;
  const half = ship.spec.B * 0.45;
  const side = [Math.cos(h) * half, -Math.sin(h) * half];
  const pts = [bow, stern, [ship.e, ship.n], [ship.e + side[0], ship.n + side[1]], [ship.e - side[0], ship.n - side[1]]];
  let depth = Infinity;
  for (const p of pts) depth = Math.min(depth, -depthAt(p[0], p[1]));
  const T = ship.spec.T;
  const stw = ship.speed / KN;
  const squat = SQUAT_K * stw * stw * (1 - smooth(1.5, 4, depth / T));
  return { depth, squat, ukc: depth - T - squat };
}

/**
 * How close the nearest bank is on each side: 1 right alongside, falling to
 * 0 two beams off the ship's side (or with no bank that close). A bank is
 * land or a solid structure (`isLand`), or water that shoals against the
 * water she is in: shallower than 1.2 draughts and than 0.6 of the depth
 * under her, so the flat floor of a basin is not a bank but its quay wall
 * is. It is looked for abeam of amidships and of the quarter, where the
 * suction acts. `depthAt(e, n)` is the seabed height (negative under water).
 * @returns {{port: number, stbd: number}}
 */
export function bankProximity(ship, depthAt, isLand = null) {
  const { B, T, L } = ship.spec;
  const h = ship.heading * RAD;
  const fwd = [Math.sin(h), Math.cos(h)], stbd = [Math.cos(h), -Math.sin(h)];
  const here = Math.max(T, -depthAt(ship.e, ship.n));
  const shoalAt = Math.min(1.2 * T, 0.6 * here);
  const shoal = (e, n) => (isLand?.(e, n) ?? false) || -depthAt(e, n) < shoalAt;
  const reach = 2 * B, stepOut = B / 2;
  const out = { port: 0, stbd: 0 };
  for (const side of [1, -1]) {
    let nearest = reach;
    for (const along of [0, -0.3 * L]) {
      const e0 = ship.e + fwd[0] * along, n0 = ship.n + fwd[1] * along;
      const at = (d) => {
        const off = side * (B / 2 + d);
        return shoal(e0 + stbd[0] * off, n0 + stbd[1] * off);
      };
      // Walk out from the side, then narrow the first shoal step down.
      let lo = -1, hi = -1;
      for (let d = 0; d <= nearest + 1e-9; d += stepOut) {
        if (at(d)) { hi = d; lo = Math.max(0, d - stepOut); break; }
      }
      if (hi < 0) continue;
      if (hi > 0) {
        for (let i = 0; i < 4; i++) {
          const mid = (lo + hi) / 2;
          if (at(mid)) hi = mid; else lo = mid;
        }
      }
      nearest = Math.min(nearest, hi);
    }
    out[side > 0 ? 'stbd' : 'port'] = clamp(1 - nearest / reach, 0, 1);
  }
  return out;
}

/** Least distance between two hulls (centreline segments less half beams), in metres. */
export function hullClearance(a, b) {
  const fa = footprint(a), fb = footprint(b);
  return Math.max(0, segmentDistance(fa.stern, fa.bow, fb.stern, fb.bow) - (a.spec.B + b.spec.B) / 2);
}

/* ── Geometry helpers ──────────────────────────────────────────────────── */

export const trueBearingTo = (from, to) => norm360(Math.atan2(to.e - from.e, to.n - from.n) / RAD);
export const distance = (a, b) => Math.hypot(a.e - b.e, a.n - b.n);
const rect = (e, n, r) => e >= r.e0 && e <= r.e1 && n >= r.n0 && n <= r.n1;

function segmentDistance(p1, p2, q1, q2) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const toSeg = (p, a, b) => {
    const vx = b[0] - a[0], vy = b[1] - a[1];
    const len2 = vx * vx + vy * vy || 1e-9;
    const t = clamp(((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2, 0, 1);
    return d(p, [a[0] + vx * t, a[1] + vy * t]);
  };
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const intersect = cross(p1, p2, q1) * cross(p1, p2, q2) < 0 && cross(q1, q2, p1) * cross(q1, q2, p2) < 0;
  if (intersect) return 0;
  return Math.min(toSeg(p1, q1, q2), toSeg(p2, q1, q2), toSeg(q1, p1, p2), toSeg(q2, p1, p2));
}

/** Bow and stern points of a vessel's centreline. */
export function footprint(ship) {
  const h = ship.heading * RAD;
  const half = ship.spec.L * 0.46;
  return {
    bow: [ship.e + Math.sin(h) * half, ship.n + Math.cos(h) * half],
    stern: [ship.e - Math.sin(h) * half, ship.n - Math.cos(h) * half]
  };
}

export function shipsCollide(a, b) {
  if (distance(a, b) > (a.spec.L + b.spec.L) / 2 + 20) return false;
  const fa = footprint(a), fb = footprint(b);
  return segmentDistance(fa.stern, fa.bow, fb.stern, fb.bow) < (a.spec.B + b.spec.B) * 0.42;
}

/** Hull points (bow, stern, both sides amidships) that are on land. */
export function groundingPoints(ship, isLand) {
  const h = ship.heading * RAD;
  const { bow, stern } = footprint(ship);
  const half = ship.spec.B * 0.45;
  const side = [Math.cos(h) * half, -Math.sin(h) * half];     // starboard
  const pts = { bow, stern, starboard: [ship.e + side[0], ship.n + side[1]], port: [ship.e - side[0], ship.n - side[1]] };
  return Object.entries(pts).filter(([, p]) => isLand(p[0], p[1])).map(([name]) => name);
}

/* ── Target assessment ─────────────────────────────────────────────────── */

const RULE18_PHRASE = {
  nuc: 'not under command', ram: 'restricted in her ability to manoeuvre',
  trawling: 'engaged in fishing', fishing: 'engaged in fishing', sailing: 'sailing'
};

/**
 * Classifies a target from own ship's bridge: the Rules 13–15 geometry from
 * encounter.js, then the Rule 18 responsibilities that override crossing and
 * head-on (but never overtaking), and special cases for anchored vessels.
 * @param {{narrow?: boolean, visualRange?: number, riskCpa?: number, overtaking?: Map}} ctx narrow
 *   channel or traffic lane (Rules 9/10); beyond `visualRange` metres a target is not in sight
 *   (Rule 19); `overtaking` maps target ids to 'own' or 'target' while an overtaking that began
 *   earlier is not yet past and clear (Rule 13(d))
 */
export function assessTarget(own, target, ctx = {}) {
  const range = Math.max(1, distance(own, target));
  const trueBearing = trueBearingTo(own, target);
  const relBearing = norm360(trueBearing - own.heading);
  // Closing rate, CPA and TCPA from the signed velocities over the ground
  // (sternway, set and leeway included); headings for aspect and lights.
  const verdict = classifyEncounter({
    relBearing, targetHeading: target.heading, range,
    targetSpeed: Math.max(0, target.speed / KN),
    ownHeading: own.heading, ownSpeed: Math.max(0, own.speed / KN),
    ownVelocity: groundVelocity(own), targetVelocity: groundVelocity(target)
  });
  const status = STATUSES[target.status] ?? STATUSES.underway;
  const out = { ...verdict, trueBearing, relBearing, range, status: target.status, statusLabel: status.label };

  if (target.status === 'anchored' || target.status === 'moored') {
    return {
      ...out, rule: target.status === 'anchored' ? 'Rule 30 / Rule 8' : 'Rule 8',
      situation: target.status === 'anchored' ? 'Vessel at anchor' : 'Vessel alongside',
      ownRole: 'giveway', targetRole: 'none', doubt: false,
      action: 'She cannot get out of your way. Pass at a safe distance and a safe speed, taking early action (Rules 6, 8 and 16).'
    };
  }
  if (ctx.visualRange && range > ctx.visualRange) {
    return rule19(out, verdict, ctx, ctx.overtaking?.get?.(target.id));
  }
  // Rule 13(d): once overtaking, always overtaking until finally past and
  // clear; a later change of bearing does not turn it into a crossing.
  const overtook = ctx.overtaking?.get?.(target.id);
  const nowOvertaking = verdict.rule.startsWith('Rule 13');
  if (overtook === 'own' && !(nowOvertaking && verdict.ownRole === 'giveway')) {
    return {
      ...out, rule: 'Rule 13(d)', situation: 'Overtaking — not yet past and clear',
      ownRole: 'giveway', targetRole: 'standon', doubt: false,
      action: 'You came up as the overtaking vessel. A later change of bearing does not make this a crossing: keep out of her way until you are finally past and clear (Rule 13(d)).'
    };
  }
  if (overtook === 'target' && !(nowOvertaking && verdict.ownRole === 'standon')) {
    return {
      ...out, rule: 'Rule 13(d)', situation: 'Being overtaken — she is not yet past and clear',
      ownRole: 'standon', targetRole: 'giveway', doubt: false,
      action: 'She came up as the overtaking vessel and stays the give-way vessel until finally past and clear (Rule 13(d)). Keep your course and speed (Rule 17(a)(i)) and watch her closely.'
    };
  }
  if (!verdict.closing) return out;
  if (verdict.rule.startsWith('Rule 13') && verdict.ownRole === 'giveway') {
    if (status.precedence > 1) {
      out.action += ' Rule 18 opens with “except where Rules 9, 10 and 13 otherwise require”: overtaking still makes you give way.';
    }
    return out;
  }
  if (status.precedence >= 2 && !(verdict.rule.startsWith('Rule 13') && verdict.ownRole === 'standon')) {
    if (target.status === 'cbd') {
      return {
        ...out, rule: 'Rule 18(d)', situation: 'Constrained by her draught',
        ownRole: 'giveway', targetRole: 'standon', doubt: false,
        action: 'Avoid impeding the safe passage of a vessel constrained by her draught showing the Rule 28 signals (Rule 18(d)(i)); she must navigate with particular caution (Rule 18(d)(ii)).'
      };
    }
    let action = `A power-driven vessel underway shall keep out of the way of a vessel ${RULE18_PHRASE[target.status] ?? 'with priority'} (Rule 18(a)).`;
    if (ctx.narrow && ['trawling', 'fishing', 'sailing'].includes(target.status)) {
      action += ' In a narrow channel or traffic lane she must also not impede your passage (Rules 9 and 10), but once risk of collision exists Rule 18 applies.';
    }
    return {
      ...out, rule: 'Rule 18(a)', situation: `She is ${RULE18_PHRASE[target.status] ?? status.label.toLowerCase()}`,
      ownRole: 'giveway', targetRole: 'standon', doubt: false, action
    };
  }
  return out;
}

/**
 * Rule 19: vessels not in sight of one another in or near an area of
 * restricted visibility. There is no stand-on vessel; whoever detects a
 * developing close-quarters situation by radar alone takes avoiding action,
 * subject to the two prohibitions of Rule 19(d).
 */
function rule19(out, verdict, ctx, overtook = null) {
  const rel = out.relBearing;
  const forward = rel < 90 || rel > 270;
  // An overtaking remembered from before (Rule 13(d)) holds as well as one seen now.
  const beingOvertaken = overtook === 'target' || (overtook !== 'own' && verdict.rule.startsWith('Rule 13')
    && verdict.targetRole === 'giveway' && verdict.ownRole === 'standon');
  const overtakingHer = overtook === 'own' || (overtook !== 'target' && verdict.rule.startsWith('Rule 13')
    && verdict.ownRole === 'giveway');
  const close = verdict.closing && verdict.tcpa > 0 && verdict.cpa < (ctx.riskCpa ?? 926);
  let action;
  if (forward && !overtakingHer) {
    action = 'She is forward of your beam: avoid an alteration of course to port (Rule 19(d)(i)) — alter to starboard and/or reduce speed.';
  } else if (forward) {
    action = 'You are overtaking her: an alteration to port is not prohibited for a vessel being overtaken (Rule 19(d)(i)), but keep well clear.';
  } else {
    action = `She is ${Math.abs(rel - 180) < 22.5 ? 'astern' : 'abaft your beam'}: avoid an alteration of course towards her (Rule 19(d)(ii)).`;
  }
  if (beingOvertaken) action += ' She is coming up from astern and must also act under Rule 19.';
  action += ' On hearing her fog signal forward of the beam, reduce to the minimum speed at which you can keep your course, and navigate with extreme caution (Rule 19(e)). Proceed at a safe speed (Rule 6) sounding the signals of Rule 35.';
  return {
    ...out, rule: 'Rule 19', situation: 'Not in sight — detected by radar only',
    ownRole: close ? 'giveway' : 'none', targetRole: close ? 'giveway' : 'none', doubt: false,
    restricted: true, overtaking: overtakingHer ? 'own' : beingOvertaken ? 'target' : null, action
  };
}

/* ── Scenarios ─────────────────────────────────────────────────────────── */

/** Strait plan: a winding channel whose shores open out at both ends. */
export const STRAIT = Object.freeze({
  centre: (n) => 320 * Math.sin(n / 2300 + 0.4) + 160 * Math.sin(n / 870 + 1.3),
  halfWidth: (n) => {
    const a = Math.abs(n);
    let w = 860 + 240 * Math.sin(n / 1500 + 2.1) + 110 * Math.sin(n / 640);
    if (a > 5200) w += (a - 5200) ** 2 / 600;
    return w;
  },
  /** Lanes stop well short of the shore, clear of the ferry slips. */
  laneHalf: (n) => Math.min(STRAIT.halfWidth(n) - 260, 880),
  bridgeN: 1300,
  exitN: 8200
});

const straitLand = (e, n) => Math.abs(e - STRAIT.centre(n)) - STRAIT.halfWidth(n);

/** Hills that rise from a beach; d is distance inland from the shoreline. */
export function shoreHeight(d, e, n, relief = 1) {
  if (d <= 0) return Math.max(-40, d * 0.08);
  const ridge = 1.5 * smooth(0, 30, d) + Math.max(0, d - 30) * 0.07;
  const hills = valueNoise(e / 900, n / 900) * 55 + valueNoise(e / 260, n / 260) * 12;
  return Math.min(240, ridge + Math.max(0, hills + 24) * smooth(80, 700, d) * relief);
}

const HARBOUR = Object.freeze({
  quayN: 420,
  breakwaters: [
    { e0: -1360, e1: -1290, n0: -660, n1: 440 },
    { e0: -1360, e1: -190, n0: -700, n1: -630 },
    { e0: 190, e1: 1360, n0: -700, n1: -630 },
    { e0: 1290, e1: 1360, n0: -660, n1: 440 }
  ],
  entrance: { e: 0, n: -665 },
  fairway: { e: 0, n: -3600 },
  coastN: (e) => 420 - 900 * smooth(1500, 6500, Math.abs(e))
});

/**
 * Harbour soundings in metres: the basin is dredged to 16 m alongside and
 * throughout; outside the breakwaters the natural bottom shelves from 13 m
 * to about 32 m at the fairway buoy and 40 m beyond, and the buoyed channel
 * (480 m between the lateral buoys) is dredged to 18 m until the natural
 * depth exceeds it.
 */
export function harbourDepth(e, n) {
  if (n > HARBOUR.entrance.n - 35) return 16;
  const natural = Math.min(40, 13 + (HARBOUR.entrance.n - 35 - n) * 0.0065);
  const inChannel = 1 - smooth(230, 300, Math.abs(e));
  return Math.max(natural, inChannel * 18 + (1 - inChannel) * natural);
}

const ISLET = Object.freeze({ e: 2600, n: 7400, r: 230 });

export const densityCount = (density, [lo, mid, hi]) => ({ light: lo, moderate: mid, heavy: hi }[density] ?? mid);

/** Route through a lane at fraction k of the half-width (positive = east). */
function straitLane(k, n0, n1, step = 450) {
  const pts = [];
  const dir = Math.sign(n1 - n0);
  for (let n = n0; dir > 0 ? n <= n1 : n >= n1; n += dir * step) pts.push([STRAIT.centre(n) + k * STRAIT.laneHalf(n), n]);
  return pts;
}

/**
 * A waypoint index whose distance from own ship lies in [min, max]: the
 * first such point along the route (`first`) or a random one.
 */
export function pointInWindow(route, own, min, max, rng = null) {
  const ok = [];
  for (let i = 0; i < route.length - 1; i++) {
    const d = Math.hypot(route[i][0] - own.e, route[i][1] - own.n);
    if (d >= min && d <= max) { if (!rng) return i; ok.push(i); }
  }
  return ok.length ? ok[Math.floor(rng() * ok.length)] : -1;
}

/** Anchors a ship at the first sampled position clear of other traffic. */
export function anchorClear(ctx, add, sample) {
  const { rng } = ctx;
  for (let tries = 0; tries < 16; tries++) {
    const [e, n, heading] = sample();
    if (!clearOf(ctx, e, n, 650)) continue;
    return add(entity(weighted(rng, [['tanker', 3], ['bulk', 3], ['container', 2], ['coaster', 2]]), rng, {
      status: 'anchored', mode: 'anchored', speedKn: 0, e, n, heading: norm360(heading)
    }));
  }
  return null;
}

/** A new vessel joins at least this far from a helmed vessel (own ship's windows are the scenario's). */
const HELMED_JOIN_CLEAR = 2500;

/** True when no traffic vessel lies within r metres of (e, n). */
export function clearOf(ctx, e, n, r) {
  return !ctx.ships.some((s) => Math.hypot(s.e - e, s.n - n) < (s.mode === 'helmed' ? Math.max(r, HELMED_JOIN_CLEAR) : r) + s.spec.L / 2);
}

/**
 * Where a vessel joins a route out of sight: the first point min–max metres from own ship. When a
 * helmed vessel lies on that point, the first point at least min from own ship and every helmed
 * vessel and within max of one of them, so a trainee's ship holding station there never closes a lane.
 */
export function joinPoint(ctx, route, own, min, max) {
  const index = pointInWindow(route, own, min, max);
  const helmed = ctx.ships.filter((s) => s.mode === 'helmed');
  if (index < 0 || !helmed.length) return index;
  const [e, n] = route[index];
  if (!helmed.some((h) => Math.hypot(h.e - e, h.n - n) < HELMED_JOIN_CLEAR + h.spec.L / 2)) return index;
  const humans = [own, ...helmed];
  for (let i = 0; i < route.length - 1; i++) {
    const d = humans.map((h) => Math.hypot(route[i][0] - h.e, route[i][1] - h.n));
    if (d.every((x) => x >= min) && d.some((x) => x <= max)) return i;
  }
  return -1;
}

export const COMMERCIAL = [['container', 26], ['tanker', 18], ['bulk', 20], ['lng', 5], ['coaster', 16], ['cruise', 5], ['ferry', 4], ['tow', 6]];

export const SCENARIOS = Object.freeze({
  strait: {
    id: 'strait',
    label: 'Strait transit',
    brief: 'Northbound through a winding strait with a traffic separation scheme, crossing ferries, a suspension bridge and lighthouses at both entrances.',
    objective: 'Transit northbound in the eastern traffic lane and clear the northern entrance.',
    narrow: true,
    /** Rule 9/10 waters: inside the strait proper, not the open approaches. */
    narrowAt: () => true,
    start: (spec) => ({ e: STRAIT.centre(-8400) + 380, n: -8400, heading: 0, telegraph: spec.L > 60 ? 3 : 2 }),
    isLand: (e, n) => straitLand(e, n) > 0,
    heightAt: (e, n) => shoreHeight(straitLand(e, n), e, n),
    /** Surface current setting south down the channel: 1 kn mid-stream, slacker by the banks. */
    current(e, n) {
      const off = Math.abs(e - STRAIT.centre(n)) / STRAIT.halfWidth(n);
      if (off >= 1) return [0, 0];
      const slope = (STRAIT.centre(n + 50) - STRAIT.centre(n - 50)) / 100;
      const k = -(0.35 + 0.65 * (1 - off * off)) * KN / Math.hypot(slope, 1);
      return [k * slope, k];
    },
    terrain: { e0: -9000, e1: 9000, n0: -9600, n1: 9600, step: 150 },
    progress: (own) => clamp((own.n + 8400) / (STRAIT.exitN + 8400), 0, 1),
    done: (own) => own.n > STRAIT.exitN,
    warnings(own) {
      const out = [];
      if (Math.abs(own.n) < 5600) {
        const offset = own.e - STRAIT.centre(own.n);
        const southbound = Math.abs(angleDelta(own.heading, 180)) < 70;
        if (!southbound && offset < -40) out.push({ id: 'lane', rule: 'Rule 10(b)(i)', text: 'Wrong traffic lane — northbound traffic keeps to the eastern lane.' });
        else if (Math.abs(offset) < 40) out.push({ id: 'zone', rule: 'Rule 10(b)(ii)', text: 'In the separation zone — keep clear of the separation line.' });
      }
      return out;
    },
    aids() {
      const aids = [];
      const shore = (n, side, inland) => STRAIT.centre(n) + side * (STRAIT.halfWidth(n) + inland);
      aids.push({ kind: 'lighthouse', name: 'South Point', e: shore(-5300, -1, 70), n: -5300, character: 'Fl(2) W 10s', height: 24 });
      aids.push({ kind: 'lighthouse', name: 'Kale Burnu', e: shore(-5650, 1, 70), n: -5650, character: 'Fl(3) W 15s', height: 28 });
      aids.push({ kind: 'lighthouse', name: 'North Cape', e: shore(5450, -1, 70), n: 5450, character: 'LFl W 10s', height: 26 });
      aids.push({ kind: 'lighthouse', name: 'Fener Ada', e: shore(5200, 1, 70), n: 5200, character: 'Fl W 5s', height: 22 });
      for (let n = -4800, i = 0; n <= 4800; n += 1600, i++) {
        if (Math.abs(n - STRAIT.bridgeN) < 300) continue;
        aids.push({ kind: 'special', name: `TSS ${i + 1}`, e: STRAIT.centre(n), n, character: 'Fl Y 4s', phase: i * 0.7 });
      }
      return aids;
    },
    bridge: () => ({ n: STRAIT.bridgeN, e0: STRAIT.centre(STRAIT.bridgeN) - STRAIT.halfWidth(STRAIT.bridgeN) - 60,
      e1: STRAIT.centre(STRAIT.bridgeN) + STRAIT.halfWidth(STRAIT.bridgeN) + 60, deck: 72, tower: 185 }),
    ferryCrossings: [-2600, 2700, 4300],
    houses(rng, count = 1100) {
      const out = [];
      const towns = [-4300, -2600, -900, 1300, 2700, 4300];
      for (let tries = 0; out.length < count && tries < count * 4; tries++) {
        const n = rng() < 0.8 ? pick(rng, towns) + (rng() - 0.5) * 1700 : between(rng, -6500, 6500);
        const side = rng() < 0.5 ? -1 : 1;
        const d = 30 + 900 * rng() ** 1.8;
        const e = STRAIT.centre(n) + side * (STRAIT.halfWidth(n) + d);
        const h = shoreHeight(straitLand(e, n), e, n);
        if (h <= 0.5 || h > 130) continue;
        out.push({ e, n, h, w: between(rng, 8, 16), d: between(rng, 8, 14), storeys: 1 + Math.floor(rng() * rng() * 6), rot: rng() * Math.PI });
      }
      return out;
    },
    populate(ctx, own, add) {
      const { rng, density } = ctx;
      for (let i = 0; i < densityCount(density, [5, 9, 13]); i++) this.spawnLane(ctx, own, add, rng() < 0.5 ? 1 : -1, true);
      this.ferryCrossings.slice(0, densityCount(density, [1, 2, 3])).forEach((n, i) => {
        const n2 = n + 380;
        const west = [STRAIT.centre(n) - STRAIT.halfWidth(n) + 110, n];
        const east = [STRAIT.centre(n2) + STRAIT.halfWidth(n2) - 110, n2];
        const route = rng() < 0.5 ? [west, east] : [east, west];
        const s = add(entity('ferry', rng, { L: between(rng, 48, 72), status: 'underway', route, mode: 'route', loop: 'pingpong', dwell: 50, speedKn: between(rng, 11, 14), yields: true }));
        // Crossing ferries wait at the slip for a gap in the lanes (Rule 10(c)).
        s.ferry = s.scheduled = true;
        setAt(s, 0);
        s.speed = 0;
        s.waitUntil = rng() * 60;
      });
      for (let i = 0; i < densityCount(density, [1, 3, 5]); i++) {
        // Inshore craft keep clear of the ferry slips and the bridge piers.
        let n = 0;
        const side = rng() < 0.5 ? -1 : 1;
        ctx.inshore ??= [];
        for (let tries = 0; tries < 16; tries++) {
          n = between(rng, -4800, 3000);
          const slip = [...this.ferryCrossings, STRAIT.bridgeN].some((c) => c > n - 700 && c < n + 2500);
          const taken = ctx.inshore.some((u) => u.side === side && u.n < n + 2300 && u.n + 2300 > n);
          if (!slip && !taken) break;
        }
        ctx.inshore.push({ n, side });
        const type = rng() < 0.6 ? 'trawler' : 'sailboat';
        const span = between(rng, 900, 1800);
        const off = between(rng, 110, 170);
        const route = [];
        for (let k = 0; k <= 6; k++) {
          const nn = n + (span * k) / 6;
          route.push([STRAIT.centre(nn) + side * (STRAIT.halfWidth(nn) - off), nn]);
        }
        const s = add(entity(type, rng, { L: type === 'trawler' ? between(rng, 14, 24) : undefined,
          status: type === 'trawler' ? 'fishing' : 'sailing', route, mode: 'route', loop: 'pingpong', yields: true,
          speedKn: type === 'trawler' ? between(rng, 2, 3.5) : between(rng, 4, 6) }));
        placeAlong(s, rng());
      }
      for (let i = 0; i < densityCount(density, [2, 3, 5]); i++) {
        anchorClear(ctx, add, () => [STRAIT.centre(-8000) - between(rng, 1600, 3800), between(rng, -9400, -7000), between(rng, 185, 215)]);
      }
    },
    /** One lane ship; `initial` scatters it along the lane, else it enters out of sight. */
    spawnLane(ctx, own, add, dir, initial) {
      const { rng } = ctx;
      const k = dir * between(rng, 0.22, 0.58);
      const route = dir > 0 ? straitLane(k, -16000, 16000) : straitLane(k, 16000, -16000);
      const index = initial ? pointInWindow(route, own, 1500, 10500, rng) : joinPoint(ctx, route, own, 7000, 10500);
      if (index < 0 || !clearOf(ctx, route[index][0], route[index][1], 900)) return null;
      const kind = weighted(rng, COMMERCIAL);
      if (kind === 'tow') return spawnTow(ctx, add, route, index, `lane${dir}`);
      const s = add(entity(kind, rng, {
        status: kind === 'tanker' && rng() < 0.35 ? 'cbd' : rng() < 0.03 ? 'nuc' : 'underway',
        route, mode: 'route', loop: 'once', routeKey: `lane${dir}`
      }));
      if (s.status === 'nuc') s.targetSpeed = Math.min(s.targetSpeed, 4 * KN);
      if (s.status === 'cbd') s.targetSpeed = Math.min(s.targetSpeed, 10 * KN);
      setAt(s, index);
      return s;
    },
    maintain(ctx, own, add, ships) {
      const lane = ships.filter((s) => s.routeKey?.startsWith('lane') && !s.towedBy).length;
      if (lane < densityCount(ctx.density, [5, 9, 13])) this.spawnLane(ctx, own, add, ctx.rng() < 0.5 ? 1 : -1, false);
    }
  },

  harbour: {
    id: 'harbour',
    label: 'Harbour departure',
    brief: 'Let go from the quay, turn in the basin, leave between the breakwater heads and follow the buoyed channel (IALA Region A) to the fairway buoy.',
    objective: 'Unberth, clear the harbour entrance and reach the fairway buoy.',
    narrow: true,
    narrowAt: (e, n) => n > -3300 && Math.abs(e) < 1400,
    /** 1 inside the harbour limits, easing to open water over 1500 m beyond them (safe distance). */
    narrowness: (e, n) => clamp(1 - Math.max(-3300 - n, Math.abs(e) - 1400, 0) / 1500, 0, 1),
    harbour: HARBOUR,
    start: (spec) => ({ e: -700, n: HARBOUR.quayN - spec.B / 2 - 1.5, heading: 90, telegraph: 0 }),
    isLand: (e, n) => n > HARBOUR.coastN(e) || HARBOUR.breakwaters.some((r) => rect(e, n, r)),
    heightAt(e, n) {
      const d = n - HARBOUR.coastN(e);
      if (d <= 0) return Math.max(-25, d * 0.1);
      const port = 1 - smooth(1300, 1800, Math.abs(e));
      const portH = d < 460 ? 3 : 3 + (d - 460) * 0.06 + Math.max(0, valueNoise(e / 700, n / 700) * 40 + 15) * smooth(460, 1000, d);
      return port * portH + (1 - port) * shoreHeight(d, e, n, 0.8);
    },
    /** Slack inside the breakwaters; a 0.4 kn westerly set builds outside them. */
    current: (e, n) => [-0.4 * KN * smooth(-700, -1100, n), 0],
    /** Charted depth for the sea's colour and the keel (seabed height, negative). */
    seabedAt(e, n) {
      const d = n - HARBOUR.coastN(e);
      if (d > 0) return this.heightAt(e, n);
      const port = 1 - smooth(1300, 1800, Math.abs(e));
      return -(port * harbourDepth(e, n) + (1 - port) * Math.min(25, -d * 0.1));
    },
    terrain: { e0: -9000, e1: 9000, n0: -900, n1: 7000, step: 140 },
    progress(own) {
      const left = clamp(Math.hypot(own.e + 700, own.n - HARBOUR.quayN) / 160, 0, 1) * 0.25;
      const toEntrance = clamp((HARBOUR.quayN - own.n) / (HARBOUR.quayN - HARBOUR.entrance.n), 0, 1) * 0.35;
      const toFairway = clamp((HARBOUR.entrance.n - own.n) / (HARBOUR.entrance.n - HARBOUR.fairway.n), 0, 1) * 0.4;
      return left + toEntrance + toFairway;
    },
    done: (own) => Math.hypot(own.e - HARBOUR.fairway.e, own.n - HARBOUR.fairway.n) < 260,
    warnings(own) {
      const out = [];
      const inBasin = own.n > HARBOUR.entrance.n && Math.abs(own.e) < 1290;
      if (inBasin && Math.abs(own.speed) > 6.3 * KN) out.push({ id: 'speed', rule: 'Rule 6', text: 'Harbour speed limit 6 kn — proceed at a safe speed.' });
      const outbound = Math.abs(angleDelta(own.heading, 180)) < 60;
      if (outbound && own.n < -800 && own.n > -3300 && own.e > 40) out.push({ id: 'channel', rule: 'Rule 9(a)', text: 'Keep to the starboard (western) side of the channel.' });
      return out;
    },
    aids() {
      const H = HARBOUR;
      const aids = [
        { kind: 'head-port', name: 'West breakwater head', e: -215, n: -665, character: 'Fl R 4s', height: 10 },
        { kind: 'head-stbd', name: 'East breakwater head', e: 215, n: -665, character: 'Fl G 4s', height: 10, phase: 2 },
        { kind: 'safe-water', name: 'Fairway buoy', e: H.fairway.e, n: H.fairway.n, character: 'LFl W 10s' },
        { kind: 'lighthouse', name: 'Burun', e: -4200, n: H.coastN(-4200) + 60, character: 'Fl(3) W 15s', height: 30 },
        { kind: 'lighthouse', name: 'Doğu Feneri', e: 5200, n: H.coastN(5200) + 50, character: 'Oc W 6s', height: 22 }
      ];
      [-1300, -2050, -2800].forEach((n, i) => {
        const pair = i % 2 ? '(2) ' : ' ';
        aids.push({ kind: 'lateral-port', name: `No. ${i * 2 + 2}`, e: -240, n, character: `Fl${pair.trim() ? '(2)' : ''} R ${i % 2 ? 6 : 3}s`, phase: i * 0.4 });
        aids.push({ kind: 'lateral-stbd', name: `No. ${i * 2 + 1}`, e: 240, n, character: `Fl${pair.trim() ? '(2)' : ''} G ${i % 2 ? 6 : 3}s`, phase: i * 0.9 });
      });
      return aids;
    },
    houses(rng, count = 900) {
      const out = [];
      for (let tries = 0; out.length < count && tries < count * 4; tries++) {
        const e = rng() < 0.75 ? (rng() - 0.5) * 5200 : between(rng, -8000, 8000);
        const d = 480 + 2200 * rng() ** 1.6;
        const n = HARBOUR.coastN(e) + (Math.abs(e) > 1500 ? d - 400 : d);
        const h = this.heightAt(e, n);
        if (h <= 1 || h > 150) continue;
        out.push({ e, n, h, w: between(rng, 9, 18), d: between(rng, 9, 16), storeys: 1 + Math.floor(rng() * rng() * 7), rot: rng() < 0.6 ? 0 : rng() * Math.PI });
      }
      return out;
    },
    populate(ctx, own, add) {
      const { rng, density } = ctx;
      const q = HARBOUR.quayN;
      const berthed = (type, L, e, heading) => {
        const s = add(entity(type, rng, { L, status: 'moored', mode: 'moored', speedKn: 0, heading }));
        s.e = e; s.n = q - s.spec.B / 2 - 1.5;
        return s;
      };
      berthed('container', between(rng, 170, 210), 380, 270);
      const leaver = berthed('container', between(rng, 150, 190), 820, 270);
      leaver.departAt = between(rng, 150, 360);
      leaver.departRoute = [[620, 220], [250, -200], [-70, -560], [-110, -1000], [-110, -2400], [-600, -5200], [-1500, -14000]];
      berthed('ferry', between(rng, 90, 120), -1170 + 10, 90);
      for (let i = 0; i < densityCount(density, [2, 3, 5]); i++) {
        anchorClear(ctx, add, () => [(i % 2 ? 1 : -1) * between(rng, 1700, 4200), between(rng, -5400, -3000), between(rng, 160, 230)]);
      }
      const pilot = add(entity('pilot', rng, { status: 'pilot', mode: 'route', loop: 'loop', speedKn: 9, yields: true,
        route: [[450, -4300], [1050, -4300], [1050, -4900], [450, -4900]] }));
      placeAlong(pilot, rng());
      const tug = add(entity('tug', rng, { status: 'underway', mode: 'route', loop: 'pingpong', dwell: 40, speedKn: 6,
        route: [[1000, 150], [200, -280], [-900, 80]] }));
      placeAlong(tug, rng());
      for (let i = 0; i < densityCount(density, [1, 2, 4]); i++) {
        const type = rng() < 0.5 ? 'trawler' : rng() < 0.5 ? 'sailboat' : 'motorboat';
        let a, b;
        for (let tries = 0; tries < 12; tries++) {
          a = [between(rng, -5000, -1500), between(rng, -5500, -2000)];
          b = [between(rng, 1000, 5000), between(rng, -6000, -2200)];
          if (clearOf(ctx, a[0], a[1], 700) && clearOf(ctx, b[0], b[1], 700)) break;
        }
        const s = add(entity(type, rng, { status: type === 'trawler' ? 'trawling' : type === 'sailboat' ? 'sailing' : 'underway',
          mode: 'route', loop: 'pingpong', route: rng() < 0.5 ? [a, b] : [b, a], yields: true,
          speedKn: type === 'trawler' ? 3.5 : undefined }));
        placeAlong(s, rng());
      }
      for (let i = 0; i < densityCount(density, [2, 3, 5]); i++) this.spawnCoastal(ctx, own, add, true);
      this.spawnArrival(ctx, own, add, true);
    },
    spawnCoastal(ctx, own, add, initial) {
      const { rng } = ctx;
      // Westbound traffic keeps to the north of the coastal route, eastbound to the south.
      const dir = rng() < 0.5 ? 1 : -1;
      const n = dir > 0 ? between(rng, -8600, -7700) : between(rng, -7300, -6400);
      const route = [[-dir * 20000, n], [dir * 20000, n + between(rng, -300, 300)]];
      const e = initial ? between(rng, -9000, 9000) : -dir * 10000;
      const nAt = route[0][1] + (route[1][1] - route[0][1]) * ((e - route[0][0]) / (route[1][0] - route[0][0]));
      if (Math.hypot(e - own.e, nAt - own.n) < 2500 || !clearOf(ctx, e, nAt, 900)) return null;
      const kind = weighted(rng, COMMERCIAL);
      const s = add(entity(kind === 'tow' ? 'coaster' : kind, rng, { status: 'underway', mode: 'route', loop: 'once', route, routeKey: `coast${dir}` }));
      s.e = e; s.n = nAt;
      s.wp = 1; s.heading = trueBearingTo(s, { e: route[1][0], n: route[1][1] });
      return s;
    },
    /** An inbound ship that follows the channel in and berths at the east quay. */
    spawnArrival(ctx, own, add) {
      const { rng } = ctx;
      const type = weighted(rng, [['container', 3], ['coaster', 3], ['ferry', 1]]);
      const route = [[130, -14000], [130, -2600], [110, -1100], [80, -560], [300, -150], [880, 220], [1080, 300]];
      const s = add(entity(type, rng, {
        L: type === 'container' ? between(rng, 150, 180) : undefined,
        status: 'underway', mode: 'route', loop: 'once', route, routeKey: 'arrival',
        slowZone: { n: -1500, speedKn: 6 }
      }));
      s.e = 130; s.n = -7600; s.wp = 1; s.heading = 0;
      s.berth = { e: 1080, n: HARBOUR.quayN - s.spec.B / 2 - 1.5, heading: 90 };
      return s;
    },
    maintain(ctx, own, add, ships) {
      const coastal = ships.filter((s) => s.routeKey?.startsWith('coast')).length;
      if (coastal < densityCount(ctx.density, [2, 3, 5])) this.spawnCoastal(ctx, own, add, false);
    }
  },

  open: {
    id: 'open',
    label: 'Open sea passage',
    brief: 'Deep water, no land but an islet with a lighthouse. Traffic arrives from every quarter on courses that cross yours: head-on, crossing and overtaking.',
    objective: 'Make good a course of 000° for 8 nautical miles, keeping clear as the rules require.',
    narrow: false,
    narrowAt: () => false,
    start: (spec) => ({ e: 0, n: 0, heading: 0, telegraph: spec.L > 60 ? 3 : 3 }),
    isLand: (e, n) => SCENARIOS.open.heightAt(e, n) > 0,
    heightAt(e, n) {
      const d = Math.hypot(e - ISLET.e, n - ISLET.n);
      if (d > ISLET.r * 1.6) return -40;
      const r = ISLET.r * (1 + 0.18 * valueNoise(e / 90, n / 90));
      return d < r ? 4 + 34 * (1 - (d / r) ** 2) + valueNoise(e / 40, n / 40) * 3 : Math.max(-40, (r - d) * 0.3);
    },
    terrain: { e0: ISLET.e - 420, e1: ISLET.e + 420, n0: ISLET.n - 420, n1: ISLET.n + 420, step: 20 },
    obstacles: [{ e: ISLET.e, n: ISLET.n, r: ISLET.r * 1.5 }],
    progress: (own) => clamp(own.n / (8 * NM), 0, 1),
    done: (own) => own.n >= 8 * NM,
    warnings: () => [],
    aids: () => [{ kind: 'lighthouse', name: 'Kaya Ada', e: ISLET.e, n: ISLET.n, character: 'Fl(3) W 15s', height: 24, base: 30 }],
    houses: () => [],
    populate(ctx, own, add) {
      const { rng, density } = ctx;
      const want = densityCount(density, [5, 8, 12]);
      for (let i = 0, tries = 0; i < want && tries < want * 6; tries++) if (this.spawnEncounter(ctx, own, add, i)) i++;
      const fleet = densityCount(density, [1, 3, 4]);
      const centre = [between(rng, -3500, -1200), between(rng, 4500, 9000)];
      for (let i = 0; i < fleet; i++) {
        // Each trawler works her own ground, about a mile from the next.
        const c = [centre[0] - i * 1700 + between(rng, -200, 200), centre[1] + between(rng, -600, 600)];
        const r = between(rng, 300, 600);
        const route = Array.from({ length: 6 }, (_, k) => [c[0] + Math.sin(k * 1.05) * r, c[1] + Math.cos(k * 1.05) * r]);
        const s = add(entity('trawler', rng, { status: 'trawling', mode: 'route', loop: 'loop', route, speedKn: between(rng, 2.5, 4) }));
        placeAlong(s, rng());
      }
    },
    /**
     * A vessel on a course that brings her within about a mile of own ship's
     * predicted position in 8–25 minutes: head-on, crossing from either
     * side, overtaking or being overtaken.
     */
    spawnEncounter(ctx, own, add, index = 0) {
      const { rng } = ctx;
      const kind = weighted(rng, [...COMMERCIAL, ['sailboat', 6], ['motorboat', 4], ['trawler', 5]]);
      const type = kind === 'tow' ? 'tug' : kind;
      const status = type === 'sailboat' ? 'sailing' : type === 'trawler' ? (rng() < 0.6 ? 'trawling' : 'underway')
        : type === 'tug' ? 'towing' : rng() < 0.04 ? 'nuc' : rng() < 0.04 ? 'ram' : 'underway';
      const plan = weighted(rng, [['headon', 2], ['stbd', 3], ['port', 3], ['overtaking', 1.2], ['overtaken', 1.2], ['random', 1.5]]);
      const ownSpeed = Math.max(own.speed, 5 * KN);
      const spec = makeShipSpec(type, rng);
      let speedKn = between(rng, SHIP_TYPES[type].speed[0], SHIP_TYPES[type].speed[1]);
      let course;
      if (plan === 'headon') course = own.heading + 180 + between(rng, -8, 8);
      else if (plan === 'stbd') course = own.heading - between(rng, 50, 130);
      else if (plan === 'port') course = own.heading + between(rng, 50, 130);
      else if (plan === 'overtaking') { course = own.heading + between(rng, -8, 8); speedKn = Math.min(speedKn, ownSpeed / KN * 0.6); }
      else if (plan === 'overtaken') { course = own.heading + between(rng, -10, 10); speedKn = Math.max(speedKn, ownSpeed / KN * 1.45); }
      else course = rng() * 360;
      if (status === 'trawling') speedKn = between(rng, 2.5, 4);
      if (status === 'nuc' || status === 'ram') speedKn = Math.min(speedKn, 5);
      if (status === 'towing') speedKn = Math.min(speedKn, 7);
      course = norm360(course);
      const tc = between(rng, 480, 1500) + index * 150;
      // Stagger the meetings so that two vessels never converge on own ship together.
      const meetAt = (ctx.time ?? 0) + tc;
      if (ctx.ships.some((o) => o.meetAt && Math.abs(o.meetAt - meetAt) < 150)) return null;
      const h = own.heading * RAD;
      const miss = 1300 * rng() ** 1.6;
      const missAngle = rng() * Math.PI * 2;
      const cpa = [own.e + Math.sin(h) * ownSpeed * tc + Math.cos(missAngle) * miss, own.n + Math.cos(h) * ownSpeed * tc + Math.sin(missAngle) * miss];
      const v = speedKn * KN;
      const start = [cpa[0] - Math.sin(course * RAD) * v * tc, cpa[1] - Math.cos(course * RAD) * v * tc];
      const range = Math.hypot(start[0] - own.e, start[1] - own.n);
      if (range < 2800 || range > 10500 || !clearOf(ctx, start[0], start[1], 1200)) return null;
      if (SCENARIOS.open.isLand(start[0], start[1])) return null;
      const far = [start[0] + Math.sin(course * RAD) * 60000, start[1] + Math.cos(course * RAD) * 60000];
      if (status === 'towing') {
        const tug = spawnTow(ctx, add, [start, far], 0, 'open', speedKn);
        tug.meetAt = meetAt;
        return tug;
      }
      const s = add(entity(type, rng, { spec, status, mode: 'route', loop: 'once', route: [start, far], speedKn, routeKey: 'open' }));
      s.e = start[0]; s.n = start[1]; s.wp = 1; s.heading = course; s.meetAt = meetAt;
      return s;
    },
    maintain(ctx, own, add, ships) {
      const moving = ships.filter((s) => s.routeKey === 'open' && !s.towedBy).length;
      if (moving < densityCount(ctx.density, [5, 8, 12])) this.spawnEncounter(ctx, own, add);
    }
  },
  imazu: {
    id: 'imazu',
    label: 'Imazu drill',
    brief: 'One of the 22 Imazu encounters (Imazu 1987, as tabulated by Sawada et al. 2021): one to three ships on collision courses, all timed to meet you at the same point. They hold course and speed whatever you do.',
    objective: 'Make good 000° to the waypoint 12 nautical miles ahead and reach it within half a mile, keeping clear as the rules require.',
    narrow: false,
    narrowAt: () => false,
    /** The paper's safe passing distance, the same for every ship here. */
    safeDistance: IMAZU_SAFE,
    /** The debrief follows every target from the start: the farthest begins 12 nm off. */
    pickup: (2 * IMAZU_RUN + 1) * NM,
    /** Targets hold their tracks over the ground, so wind does not set own ship off hers either. */
    leeway: false,
    start: (spec) => ({ e: 0, n: -IMAZU_RUN * NM, heading: 0, telegraph: imazuTelegraph(spec) }),
    isLand: () => false,
    heightAt: () => -60,
    terrain: null,
    obstacles: [],
    progress: (own) => clamp(1 - Math.hypot(own.e, own.n - IMAZU_RUN * NM) / (2 * IMAZU_RUN * NM), 0, 1),
    done: (own) => Math.hypot(own.e, own.n - IMAZU_RUN * NM) < IMAZU_ARRIVE,
    /** Distance from the drill waypoint (m). */
    waypointDistance: (own) => Math.hypot(own.e, own.n - IMAZU_RUN * NM),
    /** Past the waypoint latitude outside the arrival circle (this exercise's guide). */
    passedWaypoint: (own) => own.n >= IMAZU_RUN * NM && Math.hypot(own.e, own.n - IMAZU_RUN * NM) >= IMAZU_ARRIVE,
    /** Clearly past the waypoint without reaching the arrival circle (this exercise's guide). */
    missed: (own) => own.n >= IMAZU_RUN * NM + IMAZU_PAST && Math.hypot(own.e, own.n - IMAZU_RUN * NM) >= IMAZU_ARRIVE,
    /** Further from the waypoint than at the start by IMAZU_PAST, whichever way she went (this exercise's guide). */
    strayed: (own) => Math.hypot(own.e, own.n - IMAZU_RUN * NM) >= 2 * IMAZU_RUN * NM + IMAZU_PAST,
    warnings: () => [],
    aids: () => [],
    houses: () => [],
    /** The case's targets, timed against own ship's speed at her drill order. */
    populate(ctx, own, add) {
      const { rng } = ctx;
      const start = this.start(own.spec);
      const speed = telegraphEntry(start.telegraph).frac * own.spec.maxSpeedKn * KN;
      const layout = imazuLayout(ctx.drillCase, speed);
      for (const t of layout.targets) {
        const type = weighted(rng, [['container', 4], ['bulk', 3], ['tanker', 3], ['coaster', 3], ['lng', 1]]);
        const h = t.heading * RAD;
        const far = [t.e + Math.sin(h) * 60000, t.n + Math.cos(h) * 60000];
        const s = add(entity(type, rng, { status: 'underway', mode: 'route', loop: 'once', route: [[t.e, t.n], far], speedKn: t.speed / KN, heading: t.heading }));
        s.drill = true;
      }
    },
    maintain() {}
  }
});

/**
 * The drill order for the Imazu cases: the ahead order whose speed is
 * nearest the paper's 12 knots (6 nm in 30 minutes).
 */
export function imazuTelegraph(spec) {
  let best = TELEGRAPH[TELEGRAPH.length - 1];
  for (const t of TELEGRAPH) {
    if (t.frac <= 0) continue;
    if (Math.abs(t.frac * spec.maxSpeedKn - 12) < Math.abs(best.frac * spec.maxSpeedKn - 12)) best = t;
  }
  return best.order;
}

export const SCENARIO_IDS = Object.freeze(Object.keys(SCENARIOS));

/* ── Traffic ───────────────────────────────────────────────────────────── */

/** A traffic vessel in navigation coordinates. */
export function entity(type, rng, o = {}) {
  const spec = o.spec ?? makeShipSpec(type, rng, { L: o.L });
  const t = SHIP_TYPES[type];
  const speedKn = o.speedKn ?? between(rng, t.speed[0], t.speed[1]);
  const route = o.route ?? null;
  const s = {
    id: 0, spec, status: o.status ?? 'underway', mode: o.mode ?? 'route',
    e: o.e ?? route?.[0][0] ?? 0, n: o.n ?? route?.[0][1] ?? 0,
    heading: norm360(o.heading ?? 0), speed: speedKn * KN, targetSpeed: speedKn * KN, cruiseSpeed: speedKn * KN,
    route, wp: 1, loop: o.loop ?? 'once', dwell: o.dwell ?? 0, waitUntil: 0, routeKey: o.routeKey ?? null, yields: o.yields === true,
    rotMax: maxRateOfTurn(spec.L) * 0.7, slowZone: o.slowZone ?? null, alive: true
  };
  if (s.mode !== 'route') s.speed = s.targetSpeed = 0;
  s.entryId = colregEntryId(spec, s.status);
  if (route && route.length > 1 && o.heading === undefined) s.heading = trueBearingTo({ e: route[0][0], n: route[0][1] }, { e: route[1][0], n: route[1][1] });
  return s;
}

/** Puts a route-following vessel at waypoint index i, heading for i + 1. */
export function setAt(s, i) {
  const r = s.route;
  const a = r[Math.min(i, r.length - 2)];
  const b = r[Math.min(i + 1, r.length - 1)];
  s.e = a[0]; s.n = a[1]; s.wp = Math.min(i + 1, r.length - 1);
  s.heading = trueBearingTo({ e: a[0], n: a[1] }, { e: b[0], n: b[1] });
}

/** Puts a vessel a fraction of the way along its route's first leg set. */
export function placeAlong(s, fraction) {
  const r = s.route;
  const legs = r.length - (s.loop === 'loop' ? 0 : 1);
  const x = clamp(fraction, 0, 0.999) * legs;
  const i = Math.floor(x);
  const a = r[i % r.length], b = r[(i + 1) % r.length];
  const f = x - i;
  s.e = a[0] + (b[0] - a[0]) * f; s.n = a[1] + (b[1] - a[1]) * f;
  s.wp = (i + 1) % r.length;
  s.heading = trueBearingTo({ e: a[0], n: a[1] }, { e: b[0], n: b[1] });
}

/** A tug with a barge on a hawser, sharing one route. */
export function spawnTow(ctx, add, route, index, routeKey, speedKn) {
  const { rng } = ctx;
  const tug = add(entity('tug', rng, { status: 'towing', mode: 'route', loop: 'once', route, routeKey, speedKn: speedKn ?? between(rng, 6, 8) }));
  setAt(tug, index);
  if (routeKey === 'open') { tug.e = route[0][0]; tug.n = route[0][1]; tug.wp = 1; }
  const barge = add(entity('barge', rng, { status: 'towed', mode: 'towed', speedKn: 0, routeKey }));
  barge.towedBy = tug.id;
  tug.tow = { barge: barge.id, length: between(rng, 110, 170), trail: [] };
  const h = tug.heading * RAD;
  const back = tug.tow.length + barge.spec.L / 2;
  barge.e = tug.e - Math.sin(h) * back; barge.n = tug.n - Math.cos(h) * back; barge.heading = tug.heading;
  return tug;
}

/**
 * Closest point of approach between two vessels, from their current motion.
 * Uses velocity over the ground where a vessel tracks it (own ship, with
 * current and leeway); traffic holds its lanes over the ground.
 */
export function closestApproach(a, b) {
  const pe = b.e - a.e, pn = b.n - a.n;
  const va = groundVelocity(a), vb = groundVelocity(b);
  const ve = vb[0] - va[0];
  const vn = vb[1] - va[1];
  const v2 = ve * ve + vn * vn;
  const tcpa = v2 > 1e-6 ? -(pe * ve + pn * vn) / v2 : 0;
  const t = Math.max(0, tcpa);
  return { cpa: Math.hypot(pe + ve * t, pn + vn * t), tcpa };
}

const asUnderway = (s) => ({ e: s.e, n: s.n, heading: s.heading, speed: Math.max(0, s.speed), status: 'underway' });

/*
 * A traffic vessel with `holdsCourse: true` (an instructor's target ship) keeps the course and speed
 * she is given: no rule, spacing or last-moment action steers or slows her, and the rest of the
 * traffic keeps clear of her by the rules, as of any vessel that does not give way. The numbers below
 * are the exercise's guides, not COLREG figures.
 */

/**
 * Under this speed through the water (kn) a vessel that holds her course shows no course to cross or
 * meet by: the traffic passes her clear (Rules 2, 8 and 16), as a vessel at anchor, HOLD_PASS_M off.
 */
export const HOLD_STOPPED_KN = 2;
/** How far beyond both half lengths the traffic passes a vessel that holds her course lying stopped (m). */
export const HOLD_PASS_M = 500;
/** The same in a channel or fairway, where the water across is the limit. */
export const HOLD_PASS_NARROW_M = 250;
/**
 * In a channel, how long a vessel waits short of the gap beside one lying stopped before it is her
 * turn (s): she goes through, and the vessels coming the other way that can still stop short of it
 * wait for her, as a VTS would sort it out.
 */
export const HOLD_TURN_S = 240;
/**
 * Steerage way (kn): a vessel that holds her course, ordered a new course while slower than this,
 * kicks ahead and gathers it to turn, then settles back to her ordered speed.
 */
export const STEERAGE_KN = 3;
/** Her turning radius with the helm hard over, in ship lengths: half the tactical diameter of handlingOf's 3.8 L. */
const TURN_RADIUS_L = 1.9;
/**
 * The rudder's grip in the screw race while she kicks ahead with little way on, as a share of her
 * full rate of turn (the own-ship model's race at slow ahead: half of 0.38).
 */
const KICK_FLOW = 0.2;
// A ferry at her terminal (this simulation's guide): how hard she comes off her way, m/s², and her speed alongside.
const FERRY_BRAKE = 0.15, FERRY_CRAWL_KN = 2;
/** A course change bigger than this (°) is one she kicks ahead for; she stops kicking within KICK_DONE of it. */
const KICK_DEG = 5, KICK_DONE = 1;

/**
 * Traffic manager. `step` advances every vessel, keeps spacing on shared
 * routes, makes the vessel that the rules make give way act (towards other
 * traffic and towards own ship), retires vessels that are done or far away
 * and lets the scenario top the traffic back up.
 *
 * `add` puts a vessel in the traffic; one with `mode: 'helmed'` is steered
 * from outside (another trainee's ship): the caller moves her, and the
 * traffic treats her like own ship (gives way to her by the rules, never
 * retires her, and keeps vessels near her alive). `remove` takes a vessel out.
 * The traffic owns a vessel's `id`, `alive` and `prev`: the caller moving a
 * helmed vessel sets only her e, n, heading, speed, drift and status.
 * `own` is needed to build the traffic (it is placed around her) even when
 * the steps go on without one (`step(dt, null)`, around the helmed vessels).
 *
 * A route vessel added with `holdsCourse: true` (an instructor's target) keeps
 * her ordered course and speed: the traffic never steers, slows or swings her,
 * and keeps clear of her by the rules. Where the rules make her the give-way
 * vessel, the stand-on vessel acts once it is apparent she will not (Rule
 * 17(a)(ii)); lying stopped or barely making way (HOLD_STOPPED_KN) she is
 * passed clear, as a vessel at anchor. She turns like a ship: her rate of
 * turn goes with her way through the water, and from rest she kicks ahead to
 * gather steerage way (STEERAGE_KN) instead of pivoting on the spot.
 */
export function createTraffic(scenario, { seed = 1, density = 'moderate', own, drillCase = 1 }) {
  const rng = mulberry32(seed);
  const ships = [];
  const byId = new Map();
  let nextId = 1;
  let time = 0;
  let maintainClock = 0;
  // Own ship is not in the traffic list; manoeuvres made for her refer to her by this id.
  const OWN = 'own';
  let ownRef = null;
  const find = (id) => (id === OWN ? ownRef : byId.get(id));
  const ctx = { rng, density, scenario, ships, drillCase: imazuCaseNumber(drillCase) };
  // Separate PRNG for name deduplication so traffic geometry stays identical for a given seed.
  const nameRng = mulberry32(seed ^ 0x9e3779b9);
  const usedNames = new Set();
  const add = (s) => {
    // A helmed vessel keeps the name she was given; the traffic's names keep clear of it.
    if (s.mode !== 'helmed') s.spec.name = uniqueShipName(s.spec.type, nameRng, usedNames, s.spec.name);
    usedNames.add(s.spec.name);
    if (s.mode === 'helmed') s.alive = true;
    s.id = nextId++;
    ships.push(s);
    byId.set(s.id, s);
    return s;
  };
  scenario.populate(ctx, own, add);

  const remove = (id) => {
    const s = byId.get(id);
    if (!s) return false;
    s.alive = false;
    byId.delete(id);
    const i = ships.indexOf(s);
    if (i >= 0) ships.splice(i, 1);
    memos.delete(id);
    for (const m of memos.values()) m.delete(id);
    // A tow goes with her tug; a tug left without her tow is under way again.
    if (s.tow) remove(s.tow.barge);
    const tug = s.towedBy ? byId.get(s.towedBy) : null;
    if (tug?.tow?.barge === id) { tug.tow = null; setStatus(tug, 'underway'); }
    for (const o of ships) if (o.avoid?.of === id) o.avoid = null;
    return true;
  };
  /** Rule 13(d) memory for each helmed vessel (own ship's is the caller's): AI vessel id → 'own' | 'target'. */
  const memos = new Map();
  /** Own ship and the helmed vessels: the ones the traffic keeps clear of by the rules. */
  const humans = (own) => {
    const list = ships.filter((s) => s.mode === 'helmed' && s.alive !== false);
    return own ? [own, ...list] : list;
  };

  const precedenceOf = (s) => STATUSES[s.status]?.precedence ?? 1;
  const narrowAt = (e, n) => (scenario.narrowAt ? scenario.narrowAt(e, n) : !!scenario.narrow);
  const moving = (s) => s.alive && s.mode === 'route' && !s.towedBy;
  /** A vessel that holds her course, lying stopped or barely making way. */
  const heldStopped = (s) => s.holdsCourse === true && Math.abs(s.speed) < HOLD_STOPPED_KN * KN;
  /** How far ahead a vessel starts to pass one of them clear. */
  const heldReach = (s) => Math.max(2000, s.spec.L * 10);

  function setStatus(s, status) {
    s.status = status;
    s.entryId = colregEntryId(s.spec, status);
  }

  /**
   * Whether a crossing ferry can leave the slip: no vessel underway will pass
   * her crossing line while she is on it, give or take a couple of minutes.
   */
  function gapToCross(f) {
    const A = [f.e, f.n], B = f.route[f.wp];
    const D = [B[0] - A[0], B[1] - A[1]];
    const T = Math.hypot(D[0], D[1]) / Math.max(0.5, f.cruiseSpeed);
    for (const o of ships) {
      if (o === f || !o.alive || (o.mode !== 'route' && o.mode !== 'towed') || o.ferry) continue;
      if (Math.hypot(o.e - f.e, o.n - f.n) > 9000) continue;
      const h = o.heading * RAD;
      const V = [Math.sin(h) * Math.max(o.speed, 0.3), Math.cos(h) * Math.max(o.speed, 0.3)];
      const det = -V[0] * D[1] + D[0] * V[1];
      if (Math.abs(det) < 1e-6) continue;
      const w = [A[0] - o.e, A[1] - o.n];
      const t = (w[0] * -D[1] + D[0] * w[1]) / det;
      const u = (V[0] * w[1] - V[1] * w[0]) / det;
      if (u < -0.15 || u > 1.15) continue;
      const pass = (o.spec.L + f.spec.L) / Math.max(1, o.speed) + 120;
      if (t > -pass && Math.abs(t - u * T) < pass) return false;
    }
    return true;
  }

  /** Distance off the current route leg, in metres. */
  function crossTrack(s) {
    const r = s.route;
    const a = r[(s.wp - 1 + r.length) % r.length], b = r[s.wp];
    const de = b[0] - a[0], dn = b[1] - a[1];
    const len = Math.hypot(de, dn) || 1;
    return Math.abs((s.e - a[0]) * dn - (s.n - a[1]) * de) / len;
  }

  /** Tug-assisted sideways move onto or off a berth. */
  function crab(s, dt) {
    const c = s.crab;
    const de = c.e - s.e, dn = c.n - s.n;
    const d = Math.hypot(de, dn);
    const move = Math.min(d, c.speed * dt);
    if (d > 1e-6) { s.e += (de / d) * move; s.n += (dn / d) * move; }
    s.heading = norm360(s.heading + clamp(angleDelta(s.heading, c.heading), -0.6 * dt, 0.6 * dt));
    s.speed = 0;
    if (d < 0.5 && Math.abs(angleDelta(s.heading, c.heading)) < 0.5) {
      s.crab = null;
      if (c.then === 'moored') { s.mode = 'moored'; setStatus(s, 'moored'); s.targetSpeed = 0; }
      else { s.mode = 'route'; s.speed = 0.3; }
    }
  }

  /** Whether a route vessel is past her next waypoint along the leg to it. */
  function wentBy(s) {
    const r = s.route;
    if (s.wp < 1) return false;
    const a = r[s.wp - 1], b = r[s.wp];
    return (s.e - b[0]) * (b[0] - a[0]) + (s.n - b[1]) * (b[1] - a[1]) > 0;
  }

  /**
   * The course to pass a stopped vessel that holds her course `room` clear: her route's course if it
   * already passes clear on the chosen side, else the tangent to that ring of water round her. The side
   * is chosen once: in a channel her starboard side of it when there is water (Rule 9(a)), elsewhere
   * the way the route already leans; and the side with water when only one has it.
   */
  function passHeld(s, o, desired) {
    const clearance = o.spec.L / 2 + s.spec.L / 2 + s.avoid.room;
    const d = Math.max(1, distance(s, o));
    const brg = trueBearingTo(s, o);
    const rel = angleDelta(brg, desired);   // + = her route runs to the right of her
    // Once she is abaft the beam the pass is made: back to the route, never round for her again.
    if (Math.abs(angleDelta(s.heading, brg)) > 90) return desired;
    if (s.avoid.side === undefined) {
      s.avoid.side = rel >= 0 ? 1 : -1;
      if (scenario.isLand) {
        const hr = brg * RAD, out = clearance + Math.max(150, s.spec.L);   // with sea room beyond the ring
        const wet = (side) => !scenario.isLand(o.e + Math.cos(hr) * out * side, o.n - Math.sin(hr) * out * side);
        if (narrowAt(o.e, o.n) && wet(1)) s.avoid.side = 1;
        else if (!wet(s.avoid.side) && wet(-s.avoid.side)) s.avoid.side = -s.avoid.side;
      }
      // Kept for her: a pass that has to start again (another action came between) keeps its side.
      s.heldPass = { of: o.id, side: s.avoid.side };
    }
    const half = d > clearance ? Math.asin(clearance / d) / RAD : 90 + 45 * (1 - d / clearance);
    if (Math.abs(rel) >= half && Math.sign(rel) === s.avoid.side) return desired;
    return norm360(brg + s.avoid.side * half);
  }

  /** A ferry stopped at her terminal swings on the spot for the crossing back. True once her bow is on it. */
  function swing(s, dt) {
    const [e, n] = s.route[s.wp];
    const off = angleDelta(s.heading, trueBearingTo(s, { e, n }));
    s.heading = norm360(s.heading + clamp(off, -s.rotMax * dt, s.rotMax * dt));
    return Math.abs(off) < 5;
  }

  function follow(s, dt) {
    if (s.waitUntil > time) {
      s.speed = Math.max(0, s.speed - FERRY_BRAKE * dt);
      if (s.ferry && s.speed === 0) swing(s, dt);
      return;
    }
    // A ferry leaves her terminal with her bow on the crossing, not in a wide turn under way.
    if (s.ferry && !s.committed && s.speed === 0 && !swing(s, dt)) return;
    if (s.ferry && !s.committed) {
      if (!gapToCross(s)) { s.waitUntil = time + 15; return; }
      s.committed = true;
    }
    const r = s.route;
    const target = r[s.wp];
    const dist = Math.hypot(target[0] - s.e, target[1] - s.n);
    // Once she has passed a stopped vessel that holds her course wide, a waypoint she has gone by
    // abeam counts as reached, so she does not turn back for it.
    if (dist < Math.max(70, s.spec.L * 0.7) || (s.heldPass && wentBy(s))) {
      if (s.wp < r.length - 1) s.wp++;
      else if (s.loop === 'loop') s.wp = 0;
      else if (s.loop === 'pingpong') { s.route = r.slice().reverse(); s.wp = 1; s.waitUntil = time + s.dwell; s.committed = false; }
      else if (s.berth) {
        s.mode = 'crab'; s.crab = { ...s.berth, speed: 0.35, then: 'moored' }; s.berth = null; s.speed = 0;
        return;
      } else { s.alive = false; return; }
    }
    // A vessel that holds her course takes no avoiding action, whoever set one.
    if (s.holdsCourse && s.avoid) s.avoid = null;
    let avoiding = s.avoid && s.avoid.until > time;
    const other = !avoiding ? null : s.avoid.obstacle ?? (s.avoid.of ? find(s.avoid.of) : null);
    // Once the other vessel is passing clear, the manoeuvre is over; and no
    // manoeuvre may carry her far off her track.
    const drift = avoiding && (s.avoid.level ?? 0) < 2 && crossTrack(s) - (s.avoid.xt0 ?? 0) > Math.max(900, s.spec.L * 5);
    if (avoiding && ((other && closestApproach(s, other).tcpa < 0) || drift)) {
      s.avoid = null; avoiding = false;
    }
    let desired = trueBearingTo(s, { e: r[s.wp][0], n: r[s.wp][1] });
    if (avoiding && s.avoid.room !== undefined && other) desired = passHeld(s, other, desired);
    else if (avoiding && s.avoid.aim && other) {
      // Steer for a point clear of her: astern when crossing, abeam when overtaking.
      const ho = other.heading * RAD;
      const clearance = other.spec.L / 2 + s.spec.L / 2 + (s.avoid.room ?? 250);
      let ae, an;
      if (s.avoid.aim === 'astern') { ae = other.e - Math.sin(ho) * clearance; an = other.n - Math.cos(ho) * clearance; }
      else if (s.avoid.aim === 'clear') {
        // A vessel that is not under way: pass her on the side already open,
        // judged once against the intended track.
        const hr = desired * RAD;
        if (s.avoid.side === undefined) {
          const lat = (other.e - s.e) * Math.cos(hr) - (other.n - s.n) * Math.sin(hr);
          s.avoid.side = lat > 0 ? -1 : 1;
        }
        ae = other.e + Math.cos(hr) * clearance * s.avoid.side;
        an = other.n - Math.sin(hr) * clearance * s.avoid.side;
      } else {
        const side = s.avoid.side ?? 1;
        ae = other.e + Math.cos(ho) * clearance * side + Math.sin(ho) * clearance;
        an = other.n - Math.sin(ho) * clearance * side + Math.cos(ho) * clearance;
      }
      const off = angleDelta(desired, trueBearingTo(s, { e: ae, n: an }));
      desired = norm360(desired + (s.avoid.aim === 'astern' ? clamp(off, 15, 90) : clamp(off, -85, 85)));
    } else if (avoiding && s.avoid.turn) desired = norm360(desired + s.avoid.turn);
    if (avoiding && scenario.isLand) {
      // Never steer for the shore to avoid a ship: hold the track and use speed instead.
      const look = Math.max(150, s.spec.L * 1.5);
      const hd = desired * RAD;
      if (scenario.isLand(s.e + Math.sin(hd) * look, s.n + Math.cos(hd) * look)) desired = trueBearingTo(s, { e: r[s.wp][0], n: r[s.wp][1] });
    }
    let rate = s.rotMax;
    let want = s.targetSpeed;
    if (s.holdsCourse) {
      // She turns like a ship, on a circle of TURN_RADIUS_L lengths: her rate of turn goes with her way
      // and reaches the traffic's full rate at service speed. Ordered round with less than steerage way,
      // she kicks ahead: the screw race gives the rudder some grip and she gathers way to turn.
      const off = Math.abs(angleDelta(s.heading, desired));
      if (!s.kick && off > KICK_DEG && want < STEERAGE_KN * KN) s.kick = true;
      else if (s.kick && off < KICK_DONE) s.kick = false;
      if (s.kick) want = Math.max(want, STEERAGE_KN * KN);
      const full = s.rotMax * RAD * TURN_RADIUS_L * s.spec.L;   // speed (m/s) for her full rate of turn
      rate = s.rotMax * clamp(Math.max(Math.max(0, s.speed) / full, s.kick ? KICK_FLOW : 0), 0, 1);
    }
    const turn = clamp(angleDelta(s.heading, desired), -rate * dt, rate * dt);
    s.heading = norm360(s.heading + turn);
    if (s.slowZone && s.n > s.slowZone.n) want = Math.min(want, s.slowZone.speedKn * KN);
    if (avoiding && s.avoid.slow !== undefined) want *= s.avoid.slow;
    if (s.berth && s.wp === r.length - 1) want = Math.min(want, Math.max(0.5, dist / 150));
    const accel = 0.02 + 2 / s.spec.L;
    let brake = accel * 1.6;
    if (s.ferry && s.loop === 'pingpong' && s.wp === r.length - 1) {
      // Off her way in time: she comes to her terminal at a crawl and stops there, not over the shore beyond.
      const left = Math.max(0, dist - Math.max(70, s.spec.L * 0.7));
      want = Math.min(want, Math.max(FERRY_CRAWL_KN * KN, Math.sqrt(2 * 0.8 * FERRY_BRAKE * left)));
      brake = Math.max(brake, FERRY_BRAKE);
    }
    s.speed += clamp(want - s.speed, -brake * dt, accel * dt);
    const h = s.heading * RAD;
    s.e += Math.sin(h) * s.speed * dt;
    s.n += Math.cos(h) * s.speed * dt;
  }

  function towAlong(tug, dt) {
    const barge = byId.get(tug.tow.barge);
    if (!barge) return;
    const trail = tug.tow.trail;
    const last = trail[trail.length - 1];
    if (!last || Math.hypot(tug.e - last[0], tug.n - last[1]) > 4) trail.push([tug.e, tug.n]);
    let need = tug.tow.length + barge.spec.L / 2 + tug.spec.L / 2;
    let point = null;
    for (let i = trail.length - 1; i > 0; i--) {
      const seg = Math.hypot(trail[i][0] - trail[i - 1][0], trail[i][1] - trail[i - 1][1]);
      if (seg >= need) {
        const f = need / seg;
        point = [trail[i][0] + (trail[i - 1][0] - trail[i][0]) * f, trail[i][1] + (trail[i - 1][1] - trail[i][1]) * f];
        trail.splice(0, Math.max(0, i - 2));
        break;
      }
      need -= seg;
    }
    if (!point) {
      const h = tug.heading * RAD;
      const back = tug.tow.length + barge.spec.L / 2 + tug.spec.L / 2;
      point = [tug.e - Math.sin(h) * back, tug.n - Math.cos(h) * back];
    }
    const moved = Math.hypot(point[0] - barge.e, point[1] - barge.n);
    if (moved > 0.01) barge.heading = trueBearingTo(barge, { e: point[0], n: point[1] });
    barge.speed = dt > 0 ? moved / dt : 0;
    barge.e = point[0]; barge.n = point[1];
  }

  /**
   * Sets an avoiding action unless a stronger one is running. A manoeuvre
   * already under way for the same vessel is held, not re-planned, so it
   * cannot dither as the geometry changes.
   */
  function avoid(s, action) {
    if (s.holdsCourse) return;   // she holds her course and speed
    const cur = s.avoid && s.avoid.until > time ? s.avoid : null;
    if (cur && (cur.level ?? 0) > (action.level ?? 0)) return;
    if (cur && action.of && cur.of === action.of && (cur.level ?? 0) === (action.level ?? 0)) {
      cur.until = Math.max(cur.until, action.until);
      return;
    }
    action.xt0 = cur?.xt0 ?? (s.route ? crossTrack(s) : 0);
    s.avoid = action;
  }

  /**
   * Where `s` stands relative to `other`'s track: `before` while she has yet
   * to reach it, so waiting keeps her clear; once on it, stopping would leave
   * her in the way, so she presses on across.
   */
  function crossingState(s, other) {
    const h = other.heading * RAD;
    const de = s.e - other.e, dn = s.n - other.n;
    const lateral = de * Math.cos(h) - dn * Math.sin(h);   // + = to her starboard
    const ahead = de * Math.sin(h) + dn * Math.cos(h);
    const hs = s.heading * RAD;
    const unitLat = Math.sin(hs) * Math.cos(h) - Math.cos(hs) * Math.sin(h);
    const band = s.spec.L / 2 + other.spec.B / 2 + 60;
    const towards = lateral * unitLat < 0;
    if (!towards) return 'on';
    // Could she cross ahead with a minute to spare at her service speed?
    const cross = (Math.abs(lateral) + band) / Math.max(0.5, Math.abs(unitLat) * s.cruiseSpeed);
    const arrive = (ahead - other.spec.L / 2) / Math.max(0.5, other.speed);
    if (ahead > 0 && cross + 60 < arrive) return 'on';
    return Math.abs(lateral) > band ? 'before' : 'on';
  }

  /** The action a give-way vessel takes; head-on vessels both go to starboard. */
  function giveWay(s, other, rule, tcpa, narrow) {
    // Small craft act late and briefly; ships a few minutes out.
    if (tcpa > (s.spec.L < 25 ? 240 : 480)) return;
    const until = time + Math.min(360, tcpa + 60);
    const headOn = rule.startsWith('Rule 14');
    const overtaking = rule.startsWith('Rule 13');
    const of = other === ownRef ? OWN : other.id;
    if (narrow) {
      if (overtaking) avoid(s, { of, until, slow: clamp(other.speed / Math.max(0.5, s.cruiseSpeed) * 0.85, 0.15, 1), level: 1 });
      else if (headOn) avoid(s, { of, until, slow: 0.6, turn: 10, level: 1 });
      else if (crossingState(s, other) === 'before') avoid(s, { of, until: time + Math.min(120, tcpa), slow: 0.05, level: 1 });
      else avoid(s, { of, until: time + 60, slow: 1.15, level: 1 });
    } else if (headOn) {
      avoid(s, { of, until, turn: 35, level: 1 });
    } else if (overtaking) {
      const ho = other.heading * RAD;
      const lateral = (s.e - other.e) * Math.cos(ho) - (s.n - other.n) * Math.sin(ho);
      avoid(s, { of, until, aim: 'abeam', side: lateral >= 0 ? 1 : -1, level: 1 });
    } else {
      avoid(s, { of, until, aim: 'astern', level: 1 });
    }
  }

  /** A stand-on vessel in a channel eases down for a vessel stopped across her track. */
  function blocked(s, other) {
    const h = s.heading * RAD;
    const de = other.e - s.e, dn = other.n - s.n;
    const ahead = de * Math.sin(h) + dn * Math.cos(h);
    const lateral = Math.abs(de * Math.cos(h) - dn * Math.sin(h));
    if (ahead > 0 && ahead < Math.max(1200, s.spec.L * 6) && lateral < other.spec.L / 2 + s.spec.B + 40) {
      avoid(s, { until: time + 30, slow: clamp((ahead - s.spec.L) / 1500, 0, 0.6), level: 1 });
    }
  }

  /**
   * Rule 17(a)(ii): the stand-on vessel acts once it is apparent that the give-way vessel, one that holds
   * her course, is not taking action: six minutes out (three for small craft). Forward of the beam she
   * eases down and alters to starboard (never to port for a vessel on her port side, Rule 17(c)); in a
   * channel she eases down only. Abaft the beam she keeps her way and opens from her side.
   */
  function standOn(s, other, tcpa, narrow) {
    if (tcpa > (s.spec.L < 25 ? 180 : 360)) return;
    const h = s.heading * RAD;
    const de = other.e - s.e, dn = other.n - s.n;
    const ahead = de * Math.sin(h) + dn * Math.cos(h);
    const lateral = de * Math.cos(h) - dn * Math.sin(h);   // + = she is to starboard
    const forward = ahead > Math.abs(lateral) * 0.5;
    const until = time + Math.min(360, tcpa + 60);
    if (forward) avoid(s, { of: other.id, until, slow: narrow ? 0.3 : 0.5, turn: narrow ? 0 : 40, level: 1 });
    else avoid(s, { of: other.id, until, turn: narrow ? 0 : lateral > 0 ? -30 : 30, slow: narrow ? 1.15 : undefined, level: 1 });
  }

  /** Rule 17(b): when collision cannot be avoided by the give-way vessel alone. */
  function lastMoment(s, other, tcpa, narrow) {
    if (s.ferry && s.committed) { avoid(s, { until: time + 60, slow: 1.15, level: 2 }); return; }
    const h = s.heading * RAD;
    const de = other.e - s.e, dn = other.n - s.n;
    const ahead = de * Math.sin(h) + dn * Math.cos(h);
    const lateral = de * Math.cos(h) - dn * Math.sin(h);
    // Forward of the beam: ease down and go to starboard. Abeam or abaft:
    // keep way on and open the distance from her side.
    const forward = ahead > Math.abs(lateral) * 0.5;
    const slow = forward ? Math.min(0.25, s.speed / Math.max(0.5, s.targetSpeed)) : 1;
    const turn = narrow ? 0 : forward ? 35 : lateral > 0 ? -25 : 25;
    avoid(s, { until: time + Math.min(240, tcpa + 60), slow, turn, level: 2 });
  }

  const memoOf = (human) => {
    let m = memos.get(human.id);
    if (!m) memos.set(human.id, (m = new Map()));
    return m;
  };
  /** A helmed vessel's overtaking ends once finally past and clear (as own ship's in the debrief). */
  function forgetPassed() {
    for (const [hid, m] of memos) {
      const human = byId.get(hid);
      for (const [sid, who] of m) {
        const s = byId.get(sid);
        if (!human || !s || !s.alive) { m.delete(sid); continue; }
        const range = distance(s, human);
        const [ahead, behind] = who === 'own' ? [human, s] : [s, human];
        const h = behind.heading * RAD;
        const along = (ahead.e - behind.e) * Math.sin(h) + (ahead.n - behind.n) * Math.cos(h);
        const opening = !(closestApproach(s, human).tcpa > 0);
        const room = 2 * (s.spec.L + human.spec.L);
        if (opening && ((along > (s.spec.L + human.spec.L) / 2 && range > room) || range > 3 * NM)) m.delete(sid);
      }
    }
  }

  function interact(own, overtaking) {
    for (const s of ships) if (s.mode === 'route') s.targetSpeed = s.cruiseSpeed;
    // Spacing on shared routes: follow the vessel ahead at her speed.
    for (const s of ships) {
      if (!moving(s) || !s.routeKey || s.holdsCourse) continue;
      const h = s.heading * RAD;
      for (const o of ships) {
        if (o === s || !moving(o) || o.routeKey !== s.routeKey) continue;
        const de = o.e - s.e, dn = o.n - s.n;
        const ahead = de * Math.sin(h) + dn * Math.cos(h);
        const lateral = Math.abs(de * Math.cos(h) - dn * Math.sin(h));
        if (ahead > 0 && ahead < Math.max(900, (s.spec.L + o.spec.L) * 2.2) && lateral < 250) {
          s.targetSpeed = Math.min(s.targetSpeed, o.speed * 0.95);
        }
      }
    }
    // Traffic among itself: whoever the rules make give way does so.
    const live = ships.filter(moving);
    const pairs = ships.filter((s) => moving(s) || (s.alive && s.towedBy));
    for (let i = 0; i < pairs.length; i++) {
      for (let j = i + 1; j < pairs.length; j++) {
        const a = pairs[i], b = pairs[j];
        if (a.tow?.barge === b.id || b.tow?.barge === a.id) continue;
        // Drill targets keep their straight tracks even through one another, as in the paper;
        // so do two vessels that both hold their course.
        if (a.drill && b.drill) continue;
        const holdA = !!a.holdsCourse, holdB = !!b.holdsCourse;
        if (holdA && holdB) continue;
        // Lying stopped or barely making way she is passed clear, or waited for, below.
        if ((holdA && heldStopped(a)) || (holdB && heldStopped(b))) continue;
        if (Math.abs(a.e - b.e) > 5000 || Math.abs(a.n - b.n) > 5000) continue;
        const { cpa, tcpa } = closestApproach(a, b);
        const narrow = narrowAt((a.e + b.e) / 2, (a.n + b.n) / 2);
        const safe = narrow ? Math.max(200, (a.spec.L + b.spec.L) * 0.9) : Math.max(320, (a.spec.L + b.spec.L) * 1.25);
        if (!(cpa < safe && tcpa > 0 && tcpa < 720)) continue;
        const towA = !!a.towedBy, towB = !!b.towedBy;
        if (cpa < (a.spec.L + b.spec.L) / 2 + 60 && tcpa < 150) {
          if (!towA) lastMoment(a, b, tcpa, narrow);
          if (!towB) lastMoment(b, a, tcpa, narrow);
          continue;
        }
        // Drill targets hold course and speed; one that holds her course (holdsCourse) is given way to by the rules.
        if ((a.drill && !holdA) || (b.drill && !holdB)) continue;
        const ra = assessTarget(asUnderway(a), asUnderway(b));
        if (!ra.closing) continue;
        let giveA = ra.ownRole === 'giveway', giveB = ra.targetRole === 'giveway';
        if (!ra.rule.startsWith('Rule 13')) {
          const pa = precedenceOf(a), pb = precedenceOf(b);
          if (pa !== pb) { giveA = pa < pb; giveB = pb < pa; }
          // Rules 9(b)–(d) and 10(j): small craft, fishing and crossing vessels shall not impede.
          const ya = a.yields && !a.committed, yb = b.yields && !b.committed;
          if (narrow && ya !== yb) { giveA = ya; giveB = yb; }
        }
        // A tow cannot manoeuvre, and a ferry part-way across presses on.
        if (towA || (a.ferry && a.committed)) { giveA = false; giveB = !towB && !(b.ferry && b.committed); }
        if (towB || (b.ferry && b.committed)) { giveB = false; giveA = !towA && !(a.ferry && a.committed); }
        if (a.ferry && a.committed) avoid(a, { of: b.id, until: time + 60, slow: 1.15, level: 1 });
        if (b.ferry && b.committed) avoid(b, { of: a.id, until: time + 60, slow: 1.15, level: 1 });
        // She who holds her course never gives way: the other, stand-on, acts under Rule 17(a)(ii).
        if (holdA && giveA && !giveB && !towB && !(b.ferry && b.committed)) standOn(b, a, tcpa, narrow);
        if (holdB && giveB && !giveA && !towA && !(a.ferry && a.committed)) standOn(a, b, tcpa, narrow);
        if (holdA) giveA = false;
        if (holdB) giveB = false;
        if (giveA) giveWay(a, b, ra.rule, tcpa, narrow);
        if (giveB) giveWay(b, a, ra.rule, tcpa, narrow);
        if (narrow) { blocked(a, b); blocked(b, a); }
      }
    }
    // Vessels at anchor or alongside cannot get out of the way (Rule 8).
    for (const s of live) {
      const h = s.heading * RAD;
      for (const o of ships) {
        if (o.mode !== 'anchored' && !(o.mode === 'helmed' && o.status === 'anchored')) continue;
        const de = o.e - s.e, dn = o.n - s.n;
        const ahead = de * Math.sin(h) + dn * Math.cos(h);
        const lateral = de * Math.cos(h) - dn * Math.sin(h);
        const clear = o.spec.L / 2 + s.spec.L / 2 + 120;
        if (ahead > 0 && ahead < Math.max(1500, s.spec.L * 8) && Math.abs(lateral) < clear) {
          avoid(s, { of: o.id, until: time + (ahead + clear) / Math.max(1, s.speed), aim: 'clear', level: 1 });
        }
      }
    }
    // A vessel that holds her course lying stopped or barely making way shows no course to cross or
    // meet by: the traffic keeps clear of her and passes HOLD_PASS_M off (Rules 2, 8 and 16), as firmly
    // as a charted danger (level 3, over a last-moment action between two others). With her hull still
    // across the bow (no water to pass), a vessel eases down to stop short of her.
    for (const s of live) {
      const o = s.heldPass && byId.get(s.heldPass.of);
      if (s.heldPass && !(o && o.alive && heldStopped(o) && distance(s, o) < heldReach(s) + o.spec.L + 1000)) s.heldPass = null;
      if (s.gapWait && s.gapWait.of !== s.heldPass?.of) s.gapWait = null;
    }
    /** How long she has waited short of the gap beside `o`, waiting her turn (s). */
    const waited = (x, o) => (x.gapWait?.of === o.id ? time - x.gapWait.since : 0);
    for (const o of ships) {
      if (!o.alive || !heldStopped(o)) continue;
      const { bow, stern } = footprint(o);
      for (const s of live) {
        if (s === o || s.holdsCourse) continue;
        const h = s.heading * RAD;
        const de = o.e - s.e, dn = o.n - s.n;
        const ahead = de * Math.sin(h) + dn * Math.cos(h);
        const lateral = de * Math.cos(h) - dn * Math.sin(h);
        const narrow = narrowAt(o.e, o.n);
        const room = narrow ? HOLD_PASS_NARROW_M : HOLD_PASS_M;
        const clear = o.spec.L / 2 + s.spec.L / 2 + room;
        if (!(ahead > 0 && ahead < heldReach(s) && Math.abs(lateral) < clear)) continue;
        const lat = (p) => (p[0] - s.e) * Math.cos(h) - (p[1] - s.n) * Math.sin(h);
        const reach = (s.spec.B + o.spec.B) / 2 + 40;
        const inWay = Math.min(lat(bow), lat(stern)) - reach < 0 && Math.max(lat(bow), lat(stern)) + reach > 0;
        let slow = inWay ? clamp((ahead - s.spec.L) / 1500, 0, 0.6) : undefined;
        // Rule 9 in a channel: of two vessels meeting in the gap she leaves on one side, the one with
        // her more nearly across her track waits short of it for the other, who has the clearer water,
        // and neither enters while the other is in it.
        // One too close to stop short of the gap (inside a minute and a half at her speed) goes on through it.
        if (narrow && ahead - clear > Math.max(0, s.speed) * 90) {
          const side = s.heldPass?.of === o.id ? s.heldPass.side : lateral > 0 ? -1 : 1;
          const mine = waited(s, o), myTurn = mine >= HOLD_TURN_S;
          const giveTurn = [];
          let waits = false;
          // When she would be in the gap at her own speed, and when the other would.
          const vs = Math.max(1, s.cruiseSpeed ?? s.targetSpeed), gs = clear + s.spec.L / 2;
          const sIn = (ahead - gs) / vs, sOut = (ahead + gs) / vs;
          for (const q of live) {
            if (q === s || q.holdsCourse || Math.abs(angleDelta(q.heading, s.heading)) < 135) continue;
            if (((q.e - o.e) * Math.cos(h) - (q.n - o.n) * Math.sin(h)) * side <= 0) continue;   // the other gap
            if (distance(q, o) > 6000) continue;
            const hq = q.heading * RAD;
            const qAhead = (o.e - q.e) * Math.sin(hq) + (o.n - q.n) * Math.cos(hq);
            // One waiting her turn would go at her own speed.
            const vq = Math.max(0.5, waited(q, o) > 0 ? Math.max(q.speed, q.cruiseSpeed ?? q.targetSpeed) : q.speed);
            const gq = o.spec.L / 2 + q.spec.L / 2 + room;
            if ((qAhead + gq) / vq < sIn || (qAhead - gq) / vq > sOut) continue;   // not there together
            const qLat = Math.abs((o.e - q.e) * Math.cos(hq) - (o.n - q.n) * Math.sin(hq));
            const inGap = Math.abs(qAhead) < gq || qAhead - gq < q.speed * 90;
            // Then the one that has waited her turn; then the one with her less nearly across her track.
            const theirs = waited(q, o), qTurn = theirs >= HOLD_TURN_S;
            const first = inGap || (qTurn && (!myTurn || theirs > mine)) ||
              (!myTurn && !qTurn && (qLat > Math.abs(lateral) || (qLat === Math.abs(lateral) && q.id < s.id)));
            if (first) {
              waits = true;
              slow = Math.min(slow ?? 1, clamp((ahead - clear - s.spec.L) / 1500, 0, 0.6));
              // Her turn: she waits only for the ones already committed to it, and holds the rest back.
              if (myTurn && inGap) continue;
              giveTurn.length = 0;
              break;
            }
            if (myTurn) giveTurn.push({ q, stop: clamp((qAhead - gq - q.spec.L) / 1500, 0, 0.6) });
          }
          if (waits) s.gapWait ??= { of: o.id, since: time };
          if (s.gapWait?.of === o.id) s.gapWait.waits = waits;
          // Her turn: the vessels coming the other way stop short of the gap until she has passed them.
          for (const { q, stop } of giveTurn) {
            avoid(q, { of: s.id, until: time + 120, slow: stop, level: 3 });
            if (q.avoid?.of === s.id) q.avoid.slow = stop;
          }
        }
        if (s.gapWait?.of === o.id && ahead < clear) s.gapWait = null;   // into the gap: her turn is spent
        const side = s.heldPass?.of === o.id ? s.heldPass.side : undefined;
        avoid(s, { of: o.id, until: time + (ahead + clear) / Math.max(1, s.speed), aim: 'clear', room, side, slow, level: 3 });
        if (s.avoid?.of === o.id && s.avoid.room !== undefined) s.avoid.slow = slow;   // the same pass: speed by the geometry now
      }
    }
    // Charted dangers: a point of land is passed like a ship at anchor.
    for (const ob of scenario.obstacles ?? []) {
      const obstacle = { e: ob.e, n: ob.n, heading: 0, speed: 0, spec: { L: ob.r * 2, B: ob.r * 2 } };
      for (const s of live) {
        const h = s.heading * RAD;
        const de = ob.e - s.e, dn = ob.n - s.n;
        const ahead = de * Math.sin(h) + dn * Math.cos(h);
        const lateral = de * Math.cos(h) - dn * Math.sin(h);
        const clear = ob.r + s.spec.L / 2 + 150;
        if (ahead > 0 && ahead < Math.max(2500, s.spec.L * 10) && Math.abs(lateral) < clear) {
          avoid(s, { obstacle, until: time + (ahead + clear) / Math.max(1, s.speed), aim: 'clear', level: 3 });
        }
      }
    }
    // Towards own ship and the helmed vessels: strictly by the rules, so the trainees see them work.
    for (const human of humans(own)) {
      for (const s of live) {
        // Drill targets, and vessels that hold their course, never give way to her.
        if (s.drill || s.holdsCourse || distance(s, human) > 7000) continue;
        const { cpa, tcpa } = closestApproach(s, human);
        if (!(tcpa > 0 && tcpa < 900)) continue;
        const narrow = narrowAt(s.e, s.n);
        if (cpa < (s.spec.L + human.spec.L) / 2 + 30 && tcpa < 90) { lastMoment(s, human, tcpa, narrow); continue; }
        // A helmed vessel at anchor is passed clear like a vessel at anchor (above), not given way to.
        if (human !== own && human.status === 'anchored') continue;
        if (cpa > 600) continue;
        // Rule 13(d) memory, shared with own ship's assessment with the roles reversed.
        const mine = human === own ? null : memoOf(human);
        const memo = human === own ? overtaking?.get(s.id) : mine.get(s.id);
        const fromHer = assessTarget(asUnderway(s), { ...asUnderway(human), id: 'own' },
          memo ? { overtaking: new Map([['own', memo === 'own' ? 'target' : 'own']]) } : {});
        if (mine && !memo && (fromHer.rule === 'Rule 13(a)' || fromHer.rule === 'Rule 13(c)')) {
          const who = fromHer.ownRole === 'giveway' ? 'target' : fromHer.ownRole === 'standon' ? 'own' : null;
          if (who) mine.set(s.id, who);
        }
        const herPriority = precedenceOf(s) > 1 && !fromHer.rule.startsWith('Rule 13');
        if (fromHer.ownRole === 'giveway' && !herPriority && fromHer.closing) giveWay(s, human, fromHer.rule, tcpa, narrow);
      }
    }
  }

  /**
   * Last-resort safety net: traffic never runs into traffic. If two hulls
   * touch, both are put back where they were and turn away from each other.
   */
  function separate(dt) {
    const live = ships.filter((s) => s.alive && s.mode === 'route' && !s.towedBy);
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        const a = live[i], b = live[j];
        if (a.tow?.barge === b.id || b.tow?.barge === a.id) continue;
        if (a.drill && b.drill) continue;
        // A vessel that holds her course is never put back, stopped or turned: only the other is.
        if (a.holdsCourse && b.holdsCourse) continue;
        if (!shipsCollide(a, b)) continue;
        for (const s of [a, b]) if (s.prev && !s.holdsCourse) { s.e = s.prev[0]; s.n = s.prev[1]; }
        if (shipsCollide(a, b)) {
          // Already overlapping: ease them apart.
          const de = b.e - a.e, dn = b.n - a.n;
          const d = Math.hypot(de, dn) || 1;
          const push = 2 * dt;
          if (a.holdsCourse) { b.e += (de / d) * push * 2; b.n += (dn / d) * push * 2; }
          else if (b.holdsCourse) { a.e -= (de / d) * push * 2; a.n -= (dn / d) * push * 2; }
          else {
            a.e -= (de / d) * push; a.n -= (dn / d) * push;
            b.e += (de / d) * push; b.n += (dn / d) * push;
          }
        }
        for (const [s, o] of [[a, b], [b, a]]) {
          if (s.holdsCourse) continue;
          s.speed = 0;
          const h = s.heading * RAD;
          const lateral = (o.e - s.e) * Math.cos(h) - (o.n - s.n) * Math.sin(h);
          avoid(s, { until: time + 60, slow: 0.3, turn: lateral > 0 ? -50 : 50, level: 4 });
        }
      }
    }
  }

  function step(dt, own, overtaking = null) {
    ownRef = own ?? null;
    time += dt;
    ctx.time = time;
    for (const s of ships) s.prev = [s.e, s.n];
    for (const s of ships) {
      if (s.mode === 'moored' && s.departAt && time > s.departAt) {
        // Tugs walk her off the quay before she turns, so her stern clears it.
        s.mode = 'crab'; setStatus(s, 'underway');
        s.crab = { e: s.e, n: s.n - (s.spec.B / 2 + 55), heading: s.heading, speed: 0.4, then: 'route' };
        s.route = s.departRoute; s.wp = 0; s.loop = 'once'; s.routeKey = 'departure';
        s.targetSpeed = s.cruiseSpeed = Math.min(s.cruiseSpeed, 9 * KN);
        s.slowZone = { n: -1500, speedKn: 6 }; s.departAt = null;
      }
      if (s.mode === 'crab') crab(s, dt);
      else if (s.mode === 'route') follow(s, dt);
    }
    for (const s of ships) if (s.tow) towAlong(s, dt);
    separate(dt);
    if (memos.size) forgetPassed();
    interact(own, overtaking);
    const near = humans(own);
    for (const s of ships) {
      // A ferry on her timetable (`scheduled`) is never done: she must be there when a ship comes to her crossing,
      // however far off that is at the start, and nothing brings her back.
      if (!near.length || !s.alive || s.mode !== 'route' || s.towedBy || s.scheduled) continue;
      // Retired only when done with every trainee's ship.
      // Drill targets start up to 12 nm off and stay until they are past and opening.
      s.alive = !near.every((h) => {
        const d = distance(s, h);
        const opening = (s.e - h.e) * Math.sin(s.heading * RAD) + (s.n - h.n) * Math.cos(s.heading * RAD) > 0;
        return (d > 16000 && !s.drill) || (d > 11000 && opening);
      });
    }
    for (const s of ships) {
      if (!s.alive && s.tow) { const barge = byId.get(s.tow.barge); if (barge) barge.alive = false; }
    }
    for (let i = ships.length - 1; i >= 0; i--) {
      if (!ships[i].alive && ships[i].mode !== 'helmed') { byId.delete(ships[i].id); ships.splice(i, 1); }
    }
    maintainClock += dt;
    const centre = own ?? near[0];
    if (maintainClock > 6 && centre) {
      maintainClock = 0;
      scenario.maintain(ctx, centre, add, ships);
    }
  }

  return { ships, step, add, remove, get time() { return time; }, byId: (id) => byId.get(id) };
}
