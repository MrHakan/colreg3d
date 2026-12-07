/* ==========================================================================
   COLREG 3D — Simulation mode
   --------------------------------------------------------------------------
   The ship-handling simulator: take command of a vessel in one of three
   scenarios (strait transit, harbour departure, open sea), con her with the
   telegraph, rudder and bow thruster, and keep clear of random traffic that
   shows the lights and shapes of its status and obeys the rules itself.

     view     bridge (drag to look, wheel to zoom), chase and overhead cameras
     sensors  radar PPI with land, buoys, targets and true vectors
     rules    live Rules 13–19 assessment of every target, Rule 16/17/19
              prompts, scenario warnings (Rules 6, 9, 10) and a debrief

   The simulation itself lives in sim-core.js (pure, tested in Node); this
   module renders it and owns the bridge's DOM. Navigation coordinates map to
   the scene as x = −e, z = n, rotation.y = −heading.
   ========================================================================== */

import {
  SCENARIOS, OWN_SHIPS, KN, NM, mulberry32, makeShipSpec, createOwnShip, stepOwnShip, createTraffic,
  assessTarget, closestApproach, shipsCollide, groundingPoints, mountLights, lightRangeNm, telegraphEntry,
  underKeel, overGround, engineReversing, groundVelocity, TELEGRAPH,
  colregEntryId, RUDDER_MAX, distance
} from './sim-core.js';
import { createShipMaterials, buildShip } from './ship-models.js';
import { createEncounterLog, noteOrders, trackEncounters, summariseEncounters, recordCollision, overtakingView, scoreSummary } from './debrief.js';
import { safeDistance, domainOutline, domainRange } from './domain.js';
import { IMAZU_CASE_NUMBERS, IMAZU_ARRIVE, IMAZU_PAST, imazuCaseNumber, imazuLabel } from './imazu.js';
import { buildWorld } from './sim-world.js';
import { makeGlowTexture, LIGHT_COLOURS } from './lights.js';
import { visibilityAt, bearingOfLocal, norm360, angleDelta, STARBOARD_X } from './navigation.js';

const RAD = Math.PI / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const lerp = (a, b, t) => a + (b - a) * t;

const STEP = 0.25;                         // fixed simulation step, seconds
const WARPS = [1, 2, 4, 8, 16];
const VIEWS = ['bridge', 'chase', 'overhead'];
const VIEW_LABEL = { bridge: 'Bridge', chase: 'Chase', overhead: 'Overhead' };
const RADAR_RANGES = [0.75, 1.5, 3, 6, 12];
const DEFAULT_FOV = 42;

export const VISIBILITY = Object.freeze({
  clear: { label: 'Clear', fogNear: 1500, fogFar: 14000, visual: Infinity, restricted: false, haze: 0 },
  haze: { label: 'Haze — about 2 nm', fogNear: 500, fogFar: 4800, visual: 3700, restricted: true, haze: 0.6 },
  fog: { label: 'Fog — about 0.3 nm', fogNear: 30, fogFar: 750, visual: 560, restricted: true, haze: 1 }
});
export const SEA_STATES = Object.freeze({
  calm: { label: 'Calm', chop: 0.35, clouds: 0.2, windKn: 6 },
  moderate: { label: 'Moderate', chop: 1, clouds: 0.45, windKn: 16 },
  rough: { label: 'Rough', chop: 2, clouds: 0.8, windKn: 28 }
});
export const DENSITIES = Object.freeze(['light', 'moderate', 'heavy']);
export const VOYAGE_DEFAULTS = Object.freeze({ scenario: 'strait', ship: 'container', density: 'moderate', visibility: 'clear', sea: 'moderate', drill: 1 });

const ROLE_TEXT = { standon: 'Stand-on', giveway: 'Give-way', none: 'No role yet' };
const BADGE_RADAR = Object.freeze({ role: 'radar', text: '·' });
const BADGE_GW = Object.freeze({ role: 'giveway', text: 'GW' });
const BADGE_SO = Object.freeze({ role: 'standon', text: 'SO' });
const BADGE_NONE = Object.freeze({ role: 'none', text: '·' });

/** Responsibility readout for the selected target panel. */
export function responsibilityText(a) {
  if (a.rule === 'Rule 19') return 'Rule 19: no stand-on vessel';
  if (/^Rule 14/.test(a.rule)) return `Both alter to starboard (${a.rule})`;
  return `You: ${ROLE_TEXT[a.ownRole] ?? '—'} · She: ${ROLE_TEXT[a.targetRole] ?? '—'}`;
}

/** Compact target-table role badge; Rule 19 radar-only contacts carry no GW badge. */
export function roleBadge(a) {
  if (a.rule === 'Rule 19') return BADGE_RADAR;
  if (a.ownRole === 'giveway') return BADGE_GW;
  if (a.ownRole === 'standon') return BADGE_SO;
  return BADGE_NONE;
}
const TYPE_SHORT = {
  container: 'Container', tanker: 'Tanker', bulk: 'Bulker', lng: 'LNG', coaster: 'Cargo', cruise: 'Cruise',
  ferry: 'Ferry', tug: 'Tug', barge: 'Barge', trawler: 'Fishing', sailboat: 'Yacht', motorboat: 'Motor yacht', pilot: 'Pilot'
};

const fmtDeg = (d) => `${String(Math.round(norm360(d)) % 360).padStart(3, '0')}°`;
const fmtNm = (m) => (m / NM < 10 ? (m / NM).toFixed(2) : (m / NM).toFixed(1));
export function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}
function fmtTcpa(t) {
  if (!Number.isFinite(t) || t <= 0) return '—';
  const m = Math.floor(t / 60);
  return m >= 60 ? '>60m' : `${m}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
}

/** Validates stored voyage settings against the option lists. */
export function sanitiseVoyagePrefs(value) {
  const v = value && typeof value === 'object' ? value : {};
  const ok = (key, list) => (list.includes(v[key]) ? v[key] : VOYAGE_DEFAULTS[key]);
  return {
    scenario: ok('scenario', Object.keys(SCENARIOS)),
    ship: ok('ship', Object.keys(OWN_SHIPS)),
    density: ok('density', DENSITIES),
    visibility: ok('visibility', Object.keys(VISIBILITY)),
    sea: ok('sea', Object.keys(SEA_STATES)),
    drill: IMAZU_CASE_NUMBERS.includes(v.drill) ? v.drill : VOYAGE_DEFAULTS.drill
  };
}

/* ── Textures ──────────────────────────────────────────────────────────── */

function makeWakeTexture(THREE) {
  const w = 64, h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const g = canvas.getContext('2d');
  const img = g.createImageData(w, h);
  const rng = mulberry32(42);
  const streaks = Array.from({ length: w }, () => 0.55 + 0.45 * rng());
  for (let y = 0; y < h; y++) {
    const along = y / (h - 1);                      // 0 tail … 1 stern
    for (let x = 0; x < w; x++) {
      const across = Math.abs(x / (w - 1) - 0.5) * 2;
      const edge = 1 - smooth(0.55, 1, across);
      const centre = 0.55 + 0.45 * (1 - smooth(0, 0.35, across));
      const a = along ** 1.6 * edge * centre * streaks[x] * (0.75 + 0.25 * rng());
      const i = (y * w + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
      img.data[i + 3] = Math.round(255 * clamp(a, 0, 1));
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function wakeGeometry(THREE) {
  // Local frame: z = 0 at the stern, z = −1 at the tail; spreads to ±1.6.
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, -1.6, 0, -1, 1.6, 0, -1], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 1, 1, 0, 0, 1, 0], 2));
  geo.setIndex([0, 1, 2, 1, 3, 2]);
  return geo;
}

/* ── Horn (Rules 34 and 35) ────────────────────────────────────────────── */

let audio = null;
function soundHorn(seconds) {
  try { audio ??= new AudioContext(); } catch { return; }
  if (audio.state === 'suspended') audio.resume();
  const t = audio.currentTime;
  const out = audio.createGain();
  out.gain.setValueAtTime(0, t);
  out.gain.linearRampToValueAtTime(0.16, t + 0.06);
  out.gain.setValueAtTime(0.16, t + seconds - 0.1);
  out.gain.linearRampToValueAtTime(0, t + seconds);
  const filter = audio.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 900;
  filter.connect(out).connect(audio.destination);
  // Annex III: a large vessel's whistle sounds between 70 and 200 Hz.
  for (const [f, type, level] of [[118, 'sawtooth', 0.5], [177, 'square', 0.18], [236, 'sawtooth', 0.22]]) {
    const osc = audio.createOscillator();
    osc.type = type; osc.frequency.value = f;
    const g = audio.createGain();
    g.gain.value = level;
    osc.connect(g).connect(filter);
    osc.start(t); osc.stop(t + seconds + 0.05);
  }
}

/* ══════════════════════════════════════════════════════════════════════════
   Controller
   ══════════════════════════════════════════════════════════════════════════ */

export async function initVoyage({ bus, scene, data, prefs, savePrefs, toast }) {
  const $ = (id) => document.getElementById(`voy-${id}`);
  const hud = $('hud');
  const startButton = $('start');
  if (!scene || scene.pending || !hud) {
    const brief = $('brief');
    if (brief) brief.textContent = 'The simulation needs the 3D view, which is not available in this browser.';
    if (startButton) startButton.disabled = true;
    return { pending: true };
  }

  const { THREE, camera, controls, renderer } = scene;
  const events = new AbortController();
  const on = (el, type, fn, opts = {}) => el?.addEventListener(type, fn, { signal: events.signal, ...opts });
  const settings = sanitiseVoyagePrefs(prefs?.voyage);
  const entries = new Map((data?.entries ?? []).map((e) => [e.id, e]));

  const glowTexture = makeGlowTexture(THREE);
  const materials = createShipMaterials(THREE);
  const wakeTexture = makeWakeTexture(THREE);
  const wakeGeo = wakeGeometry(THREE);
  const shapeMat = new THREE.MeshStandardMaterial({ color: 0x0c0e11, roughness: 0.92 });
  const shapeGeo = {
    ball: new THREE.SphereGeometry(0.5, 14, 10),
    cone: new THREE.ConeGeometry(0.5, 1, 14),
    cylinder: new THREE.CylinderGeometry(0.5, 0.5, 1, 14)
  };

  const root = new THREE.Group();
  root.name = 'voyage';
  root.visible = false;
  scene.scene.add(root);

  const towLines = new THREE.LineSegments(
    new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(16 * 6), 3)),
    new THREE.LineBasicMaterial({ color: 0x24282c })
  );
  towLines.frustumCulled = false;
  root.add(towLines);

  // Own ship's domain outline on the water, shown only in overhead view (skipped in Lite FX).
  const domainUnitPts = domainOutline(1).slice(0, -1);
  const domainPos = new Float32Array(domainUnitPts.length * 3);
  for (let i = 0; i < domainUnitPts.length; i++) {
    domainPos[i * 3] = -domainUnitPts[i][0];     // starboard is -X in the scene frame
    domainPos[i * 3 + 1] = 0;
    domainPos[i * 3 + 2] = domainUnitPts[i][1];  // ahead is +Z in the scene frame
  }
  const domainRing = new THREE.LineLoop(
    new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(domainPos, 3)),
    new THREE.LineBasicMaterial({ color: 0x62cfe9, transparent: true, opacity: 0.42, depthWrite: false, fog: false })
  );
  domainRing.renderOrder = 3;
  domainRing.frustumCulled = false;
  domainRing.visible = false;
  root.add(domainRing);

  let world = null;
  let session = null;
  let active = false;
  let view = 'bridge';
  const look = { yaw: 0, pitch: -1.5, fov: 48 };
  let radarIndex = 2;
  let selectedId = null;
  const visuals = new Map();
  const followPrev = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const tmp2 = new THREE.Vector3();
  let savedTargetVisible = false;

  /* ── Ship visuals ──────────────────────────────────────────────────── */

  function buildShapes(defs, mounts, spec) {
    if (!defs?.length) return null;
    const m = mounts.shapes ?? mounts.stack;
    // Annex I §6: balls ≥ 0.6 m; drawn larger than scale so they read at range.
    const d = clamp(spec.L / 60, 0.6, 1.5) * 1.7;
    const group = new THREE.Group();
    let y = m.top;
    const gap = Math.max(m.step ?? 1.5, d * 1.55);
    const put = (geo, sy, flip, dy = 0, px = m.x ?? 0, py = y, pz = m.z) => {
      const mesh = new THREE.Mesh(geo, shapeMat);
      mesh.scale.set(d, d * sy, d);
      mesh.position.set(px, py + dy, pz);
      if (flip) mesh.rotation.x = Math.PI;
      group.add(mesh);
    };
    for (const def of defs) {
      const sideX = def.arrangement?.includes('obstruction side') ? -STARBOARD_X * (spec.B / 2 + d)
        : def.arrangement?.includes('safe-pass side') ? STARBOARD_X * (spec.B / 2 + d) : null;
      let syPos = m.top;
      for (let i = 0; i < (def.count ?? 1); i++) {
        const px = sideX ?? (m.x ?? 0);
        const py = sideX != null ? syPos : y;
        if (def.shape === 'ball') put(shapeGeo.ball, 1, false, 0, px, py);
        else if (def.shape === 'cylinder') put(shapeGeo.cylinder, 1.6, false, 0, px, py);
        else if (def.shape === 'diamond') { put(shapeGeo.cone, 0.8, false, d * 0.4, px, py); put(shapeGeo.cone, 0.8, true, -d * 0.4, px, py); }
        else if (def.shape === 'cone') {
          const together = def.arrangement === 'apexes-together';
          put(shapeGeo.cone, 1, def.arrangement === 'apex downwards' || (together && i === 0), 0, px, py);
          if (together && i === 0) { y -= d * 1.05; continue; }
        } else continue;
        if (sideX != null) syPos -= gap; else y -= gap;
      }
    }
    return group;
  }

  function disposeConfiguration(v) {
    for (const l of v.lights) { l.sprite.removeFromParent(); l.sprite.material.dispose(); }
    v.lights = [];
    v.shapes?.removeFromParent();
    v.shapes = null;
  }

  function setConfiguration(v, entryId) {
    disposeConfiguration(v);
    v.entryId = entryId;
    const entry = entryId ? entries.get(entryId) : null;
    v.entry = entry;
    if (!entry) return;
    const L = v.entity.spec.L;
    for (const def of mountLights(entry, v.built.mounts)) {
      const mat = new THREE.SpriteMaterial({
        map: glowTexture, color: LIGHT_COLOURS[def.colour] ?? LIGHT_COLOURS.white, transparent: true,
        blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, fog: false, opacity: 0
      });
      const sprite = new THREE.Sprite(mat);
      sprite.position.fromArray(def.pos);
      sprite.renderOrder = 11;
      sprite.visible = false;
      v.holder.add(sprite);
      v.lights.push({ def, sprite, range: lightRangeNm(def.id, L) * NM, base: L >= 50 ? 1.9 : L >= 20 ? 1.4 : 0.9, sight: 1 });
    }
    v.shapes = buildShapes(entry.dayShapes, v.built.mounts, v.entity.spec);
    if (v.shapes) v.holder.add(v.shapes);
  }

  function createVisual(entity, isOwn = false) {
    const built = buildShip(THREE, entity.spec, materials);
    const holder = new THREE.Group();
    holder.add(built.group);
    root.add(holder);
    const wakeMat = new THREE.MeshBasicMaterial({
      map: wakeTexture, transparent: true, depthWrite: false, opacity: 0, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
    });
    const wake = new THREE.Mesh(wakeGeo, wakeMat);
    wake.renderOrder = 2;
    root.add(wake);
    const v = {
      id: entity.id, entity, built, holder, wake, isOwn, lights: [], shapes: null, entryId: undefined, entry: null,
      phase: (entity.spec.seed % 1000) / 159, prevHeading: entity.heading, rot: 0
    };
    setConfiguration(v, entity.entryId);
    return v;
  }

  function disposeVisual(v) {
    disposeConfiguration(v);
    v.built.dispose();
    v.holder.removeFromParent();
    v.wake.removeFromParent();
    v.wake.material.dispose();
  }

  /* ── Render interpolation ──────────────────────────────────────────
     The simulation steps every STEP seconds; drawing ships where the last
     step left them would move them (and a following camera) only four
     times a second. Each step first remembers where every ship was, and
     every frame draws them between that and the latest step, by the time
     already banked towards the next one. The picture runs one step behind
     the simulation and every frame moves. */
  const prevPose = new WeakMap();
  const drawPose = new WeakMap();
  /** Before each step: where every ship is now. */
  function rememberPoses() {
    const keep = (s) => {
      let p = prevPose.get(s);
      if (!p) { p = { e: 0, n: 0, heading: 0 }; prevPose.set(s, p); }
      p.e = s.e; p.n = s.n; p.heading = s.heading;
    };
    keep(session.own);
    for (const s of session.traffic.ships) keep(s);
  }
  /** Where to draw a ship this frame (a ship with no earlier step is drawn as she is). */
  const poseOf = (s) => drawPose.get(s) ?? s;
  function interpolatePoses() {
    const alpha = clamp(session.acc / STEP, 0, 1);
    const blend = (s) => {
      const p = prevPose.get(s);
      if (!p) return;
      let d = drawPose.get(s);
      if (!d) { d = { e: 0, n: 0, heading: 0 }; drawPose.set(s, d); }
      // A jump no ship could make in one step (respawn, reset) is drawn at once.
      if (Math.abs(s.e - p.e) + Math.abs(s.n - p.n) > 60) { d.e = s.e; d.n = s.n; d.heading = s.heading; return; }
      d.e = p.e + (s.e - p.e) * alpha;
      d.n = p.n + (s.n - p.n) * alpha;
      d.heading = norm360(p.heading + angleDelta(p.heading, s.heading) * alpha);
    };
    blend(session.own);
    for (const s of session.traffic.ships) blend(s);
  }

  /** Places a visual: position, heading, sea motion and heel in a turn. */
  function place(v, s, t, dt) {
    const L = s.spec.L;
    const chop = session.sea.chop;
    const size = clamp(70 / L, 0.12, 1.6);
    const at = poseOf(s);
    // Rate of turn from the drawn heading, every frame, so the heel follows smoothly.
    if (dt > 0) {
      const turn = angleDelta(v.prevHeading, at.heading) / dt;
      v.rot += (turn - v.rot) * Math.min(1, dt * 1.5);
      v.prevHeading = at.heading;
    }
    const kn = Math.max(0, s.speed / KN);
    const heel = -clamp(v.rot * kn * 0.0035, -0.08, 0.08);
    const heave = Math.sin((t * Math.PI * 2) / (5 + L * 0.02) + v.phase) * 0.35 * chop * size;
    const roll = Math.sin((t * Math.PI * 2) / (6 + L * 0.035) + v.phase * 1.3) * 0.05 * chop * size + heel;
    const pitch = Math.sin((t * Math.PI * 2) / (4.5 + L * 0.02) + v.phase * 0.7) * 0.014 * chop * size;
    v.holder.position.set(-at.e, heave, at.n);
    v.holder.rotation.set(pitch, -at.heading * RAD, roll, 'YXZ');
    v.roll = roll;
    // The water shader draws bow waves and wakes where it can (setWaterShips);
    // otherwise a wake ribbon from the stern, length and strength with speed.
    if (scene.setWaterShips) { v.wake.visible = false; return; }
    const h = at.heading * RAD;
    const sternE = at.e - Math.sin(h) * L * 0.48, sternN = at.n - Math.cos(h) * L * 0.48;
    v.wake.position.set(-sternE, 0.12 + chop * 0.28, sternN);
    v.wake.rotation.set(0, -h, 0);
    const length = Math.max(L * (0.45 + kn * 0.09), 12 + kn * 7);
    v.wake.scale.set(s.spec.B * 1.05, 1, length);
    const day = scene.dayMix ?? 0;
    v.wake.material.opacity = clamp(kn / 12, 0, 1) * lerp(0.22, 0.6, day);
    v.wake.material.color.setScalar(lerp(0.35, 1, day));
    v.wake.visible = kn > 0.4;
  }

  /* ── Sessions ──────────────────────────────────────────────────────── */

  function ensureWorld(scenario) {
    if (world?.scenarioId === scenario.id) return;
    world?.dispose();
    world = buildWorld(THREE, scenario, { lite: scene.lite, glowTexture, materials });
    world.scenarioId = scenario.id;
    root.add(world.group);
  }

  function endSession() {
    if (!session) return;
    for (const v of visuals.values()) disposeVisual(v);
    visuals.clear();
    if (session.ownVisual) disposeVisual(session.ownVisual);
    domainRing.visible = false;
    session = null;
    selectedId = null;
  }

  function startSession(seed = (Math.random() * 2 ** 31) >>> 0) {
    endSession();
    const scenario = SCENARIOS[settings.scenario];
    ensureWorld(scenario);
    const shipDef = OWN_SHIPS[settings.ship];
    const spec = makeShipSpec(shipDef.type, mulberry32(seed ^ 0x51f15e), { L: shipDef.L, name: 'Own ship' });
    const own = createOwnShip(spec, scenario.start(spec));
    own.id = -1;
    own.status = 'underway';
    own.entryId = colregEntryId(spec, 'underway');
    const drill = scenario.id === 'imazu' ? settings.drill : null;
    const traffic = createTraffic(scenario, { seed, density: settings.density, own, drillCase: drill ?? 1 });
    session = {
      seed, scenario, own, traffic, time: 0, acc: 0, warpIndex: 0, paused: false, result: null, completed: false,
      vis: VISIBILITY[settings.visibility], sea: SEA_STATES[settings.sea],
      stats: { distance: 0, closest: Infinity, closestName: '', alerts: new Map(), waypointClosest: Infinity },
      active: new Map(), log: [], alerts: [], warnClock: 0, panelClock: 0, radarClock: 0, landClock: 0, hudClock: 0,
      label: `${scenario.label}${drill ? ` · case ${drill}` : ''} · ${shipDef.label}`, ownKey: settings.ship, density: settings.density, drill,
      depthAt: (e, n) => (scenario.seabedAt ?? scenario.heightAt).call(scenario, e, n), ukc: null,
      encounters: createEncounterLog(), encounterClock: 0, bankClock: -Infinity,
      collidedWith: new Set(), waypointWarned: false
    };
    session.stats.minUkc = Infinity;
    // The wind keeps one direction for the voyage (to the nearest 10°); the sea state sets its strength.
    own.env = {
      current: scenario.current ?? null, windFrom: Math.round(mulberry32(seed ^ 0x3d1)() * 36) * 10 % 360, windKn: 0,
      leeway: scenario.leeway !== false,
      depthAt: session.depthAt, isLand: (e, n) => scenario.isLand(e, n)
    };
    session.ownVisual = createVisual(own, true);
    look.yaw = 0; look.pitch = -1.5;
    applyConditions();
    applyView();
    hideDebrief();
    log(`${scenario.label}${drill ? ` case ${drill}` : ''}: ${scenario.objective}`);
    if (session.vis.restricted) log('Restricted visibility: Rule 19 applies to vessels not in sight. Sound the signals of Rule 35.');
    updateSetupUi();
    updatePanel(true);
    landCache.valid = false;
    bus?.dispatchEvent(new CustomEvent('voyage:start', { detail: { scenario: scenario.id, seed } }));
    return session;
  }

  function applyConditions() {
    if (!session) return;
    session.vis = VISIBILITY[settings.visibility];
    session.sea = SEA_STATES[settings.sea];
    if (session.own.env) session.own.env.windKn = session.sea.windKn ?? 0;
    if (active) {
      scene.setFog(session.vis.fogNear, session.vis.fogFar);
      scene.setSeaState(session.sea.chop);
      scene.setHaze?.(session.vis.haze ?? 0);
      scene.setClouds?.(session.sea.clouds ?? 0.4);
      scene.setSeabed?.(world?.seabed ?? null);
    }
  }

  /* ── Simulation ────────────────────────────────────────────────────── */

  function simulate(frameDt) {
    if (!session || session.paused || session.result) return;
    session.acc += frameDt * WARPS[session.warpIndex];
    let steps = 0;
    while (session.acc >= STEP && steps < 64) {
      stepOnce(STEP);
      session.acc -= STEP;
      steps++;
      if (session.result) break;
    }
    if (steps >= 64) session.acc = 0;
  }

  function stepOnce(dt) {
    rememberPoses();
    const { own, traffic, scenario, stats } = session;
    const e0 = own.e, n0 = own.n;
    noteOrders(session.encounters, own, session.time);
    stepOwnShip(own, dt);
    traffic.step(dt, own, overtakingView(session.encounters));
    session.time += dt;
    session.encounterClock += dt;
    if (session.encounterClock >= 1) {
      session.encounterClock = 0;
      trackEncounters(session.encounters, own, traffic.ships, session.time, assessContext());
    }
    noteBankEffect(own);
    stats.distance += Math.hypot(own.e - e0, own.n - n0);
    for (const s of traffic.ships) {
      const d = distance(own, s);
      if (d < stats.closest) { stats.closest = d; stats.closestName = s.spec.name; }
      if (!session.collidedWith.has(s.id) && d < (own.spec.L + s.spec.L) / 2 + 30 && shipsCollide(own, s)) {
        finish('collision', `Collision with ${s.spec.name} (${STATUS_LABEL(s)}).`, s);
        return;
      }
    }
    const aground = groundingPoints(own, scenario.isLand);
    if (aground.length) {
      finish('grounding', `Aground — ${aground.join(' and ')} on the ${scenario.id === 'harbour' ? 'shore or breakwater' : 'shore'}.`);
      return;
    }
    const keel = underKeel(own, session.depthAt);
    session.ukc = keel;
    stats.minUkc = Math.min(stats.minUkc, keel.ukc);
    if (keel.ukc <= 0) {
      finish('grounding', `Touched bottom in ${keel.depth.toFixed(1)} m of water: draught ${own.spec.T} m${keel.squat >= 0.1 ? `, squat ${keel.squat.toFixed(1)} m` : ''}.`);
      return;
    }
    if (scenario.waypointDistance) {
      stats.waypointClosest = Math.min(stats.waypointClosest, scenario.waypointDistance(own));
    }
    if (!session.completed && scenario.done(own)) {
      session.completed = true;
      finish('success', scenario.id === 'harbour' ? 'Fairway buoy reached: departure complete.'
        : scenario.id === 'strait' ? 'Northern entrance cleared: strait transit complete.'
          : scenario.id === 'imazu' ? `Waypoint reached: Imazu case ${session.drill} complete.`
            : 'Eight miles made good: passage complete.');
      return;
    }
    if (!session.completed && scenario.passedWaypoint?.(own)) {
      const off = Math.min(stats.waypointClosest, scenario.waypointDistance(own));
      if (!session.waypointWarned) {
        session.waypointWarned = true;
        log(`Passed the waypoint ${fmtNm(off)} nm off, outside the ${(IMAZU_ARRIVE / NM).toFixed(1)} nm arrival circle (the exercise's guide).`, 'warn');
      }
      if (scenario.missed?.(own)) {
        session.completed = true;
        finish('missed', `Waypoint missed: closest ${fmtNm(off)} nm, outside the ${(IMAZU_ARRIVE / NM).toFixed(1)} nm arrival circle `
          + `(ended ${(IMAZU_PAST / NM).toFixed(0)} nm past the waypoint, the exercise's guide). Imazu case ${session.drill}.`);
      }
    }
    if (!session.completed && scenario.strayed?.(own)) {
      session.completed = true;
      finish('missed', `Waypoint missed: ${fmtNm(scenario.waypointDistance(own))} nm from it, ${(IMAZU_PAST / NM).toFixed(0)} nm further `
        + `than at the start (the exercise's guide). Imazu case ${session.drill}.`);
    }
  }

  const STATUS_LABEL = (s) => `${TYPE_SHORT[s.spec.type] ?? s.spec.label}, ${(STATUS_TEXT[s.status] ?? s.status)}`;
  const STATUS_TEXT = {
    underway: 'underway', anchored: 'at anchor', moored: 'alongside', towing: 'towing', towed: 'towed',
    trawling: 'trawling', fishing: 'fishing', sailing: 'sailing', pilot: 'on pilotage duty', cbd: 'constrained by draught',
    nuc: 'not under command', ram: 'restricted in ability to manoeuvre'
  };

  function finish(kind, text, other = null) {
    if (kind === 'collision' && other) {
      session.collidedWith.add(other.id);
      recordCollision(session.encounters, session.own, other, session.time, assessContext());
    }
    session.result = { kind, text, other: other?.spec.name ?? null, time: session.time };
    if (kind !== 'success' && kind !== 'missed') {
      session.own.speed = 0; session.own.rot = 0;
    }
    log(text, kind === 'success' ? 'good' : kind === 'missed' ? 'warn' : 'bad');
    if (kind !== 'success' && kind !== 'missed') soundHorn(1.2);
    showDebrief();
  }

  /* ── Assessment, alerts and warnings ───────────────────────────────── */

  function assessContext() {
    const { own, scenario, vis } = session;
    const narrow = scenario.narrowAt(own.e, own.n);
    // The safe distance eases between narrow and open water where the scenario says how.
    const narrowness = scenario.narrowness ? scenario.narrowness(own.e, own.n) : narrow;
    return {
      narrow, visualRange: vis.restricted ? vis.visual : 0, riskCpa: narrow ? 250 : 926,
      safeDistance: safeDistance(own.spec, { narrow: narrowness, fixed: scenario.safeDistance }),
      pickup: scenario.pickup,
      overtaking: overtakingView(session.encounters)
    };
  }

  /* Tells the officer once in a while when the bank effect takes hold. */
  function noteBankEffect(own) {
    const strong = Math.abs(own.bank ?? 0) >= 0.4 && own.speed > 5 * KN;
    if (!strong || session.time - session.bankClock < 90) return;
    session.bankClock = session.time;
    const side = own.bank > 0 ? 'starboard' : 'port';
    const away = own.bank > 0 ? 'port' : 'starboard';
    log(`Bank effect: the stern is drawn towards the ${side} bank and the bow sheers to ${away}. Ease the speed and hold a little ${side} helm.`, 'warn');
  }

  function assessAll() {
    const { own, traffic } = session;
    const ctx = assessContext();
    const narrow = ctx.narrow;
    const out = [];
    for (const s of traffic.ships) {
      const range = distance(own, s);
      if (range > 12 * NM) continue;
      const a = assessTarget(own, s, ctx);
      const { cpa, tcpa } = closestApproach(own, s);
      out.push({ ship: s, a, range, cpa, tcpa });
    }
    out.sort((p, q) => p.range - q.range);
    return { list: out, narrow, ctx };
  }

  function computeAlerts(list, narrow) {
    const { own, vis } = session;
    const alerts = [];
    const closeCpa = narrow ? 250 : 926;
    for (const t of list) {
      const { ship: s, a, cpa, tcpa, range } = t;
      if (s.towedBy) continue;
      const name = s.spec.name;
      const soon = tcpa > 0 && tcpa < 12 * 60 && cpa < closeCpa;
      if (range < (own.spec.L + s.spec.L) / 2 + Math.max(60, own.spec.L * 0.6) && tcpa > 0 && cpa < (own.spec.L + s.spec.L) / 2 + 40) {
        alerts.push({ id: `danger:${s.id}`, level: 3, rule: 'Rule 8', text: `Close quarters with ${name} — take immediate action.` });
      } else if (a.rule === 'Rule 19' && soon) {
        alerts.push({ id: `r19:${s.id}`, level: 2, rule: 'Rule 19(d)', text: `${name} by radar only, CPA ${fmtNm(cpa)} nm — ${a.relBearing < 90 || a.relBearing > 270 ? 'avoid altering to port' : 'do not alter towards her'}.` });
      } else if (a.ownRole === 'giveway' && soon && s.status !== 'anchored' && s.status !== 'moored') {
        alerts.push({ id: `r16:${s.id}`, level: 2, rule: a.rule.startsWith('Rule 18') ? 'Rule 18 / 16' : 'Rule 16', text: `Give way to ${name} (${a.situation.toLowerCase()}): take early and substantial action.` });
      } else if ((s.status === 'anchored' || s.status === 'moored') && tcpa > 0 && tcpa < 6 * 60 && cpa < Math.max(150, own.spec.L)) {
        alerts.push({ id: `r8:${s.id}`, level: 2, rule: 'Rule 8', text: `${name} ${s.status === 'anchored' ? 'at anchor' : 'alongside'} — pass at a safe distance.` });
      } else if (a.ownRole === 'standon' && tcpa > 0 && cpa < closeCpa * 0.4) {
        if (tcpa < 3 * 60) alerts.push({ id: `r17b:${s.id}`, level: 3, rule: 'Rule 17(b)', text: `${name} is not keeping clear — take the action that best aids to avoid collision.` });
        else if (tcpa < 8 * 60) alerts.push({ id: `r17a:${s.id}`, level: 1, rule: 'Rule 17(a)(ii) / 34(d)', text: `${name} should be giving way. Sound at least five short blasts (H×5) if in doubt; you may act if she does not.` });
      }
    }
    if (vis.restricted && Math.abs(own.speed) / KN > (narrowSpeed(narrow))) {
      alerts.push({ id: 'r6', level: 1, rule: 'Rule 6 / 19(b)', text: 'Restricted visibility: proceed at a safe speed adapted to the conditions.' });
    }
    return alerts.sort((p, q) => q.level - p.level);
  }
  const narrowSpeed = (narrow) => (session.vis === VISIBILITY.fog ? (narrow ? 8 : 10) : 14);

  function trackAlerts(alerts) {
    const { stats } = session;
    const now = new Set();
    for (const al of alerts) {
      now.add(al.id);
      if (!session.active.has(al.id)) {
        session.active.set(al.id, session.time);
        if (!al.guide) {
          const key = al.rule;
          stats.alerts.set(key, (stats.alerts.get(key) ?? 0) + 1);
          if (al.level >= 2) log(`${al.rule}: ${al.text}`, al.level >= 3 ? 'bad' : 'warn');
        }
      }
    }
    for (const id of [...session.active.keys()]) if (!now.has(id)) session.active.delete(id);
  }

  /* ── Camera ────────────────────────────────────────────────────────── */

  function ownWorldPosition(out) {
    const own = poseOf(session.own);
    return out.set(-own.e, 0, own.n);
  }

  function applyView() {
    if (!session) return;
    const own = session.own;
    const L = own.spec.L;
    scene.setControlsDriven(view !== 'bridge');
    ownWorldPosition(followPrev);
    if (view === 'bridge') {
      camera.fov = look.fov;
    } else {
      camera.fov = DEFAULT_FOV;
      const height = own.spec.D;
      controls.target.set(followPrev.x, height, followPrev.z);
      if (view === 'chase') {
        const dist = Math.max(70, L * 2.3);
        const b = (poseOf(own).heading + 200) * RAD;
        const flat = dist * Math.cos(17 * RAD);
        camera.position.set(followPrev.x - Math.sin(b) * flat, height + dist * Math.sin(17 * RAD), followPrev.z + Math.cos(b) * flat);
      } else {
        const dist = Math.max(450, L * 6);
        camera.position.set(followPrev.x, height + dist, followPrev.z - dist * 0.2);
      }
      camera.up.set(0, 1, 0);
      controls.update();
    }
    camera.updateProjectionMatrix();
    const label = $('view');
    if (label) label.textContent = VIEW_LABEL[view];
    hud.dataset.view = view;
  }

  function updateCamera() {
    const own = session.own;
    const v = session.ownVisual;
    if (view === 'bridge') {
      tmp.fromArray(v.built.mounts.eye ?? [0, own.spec.D + 10, 0]);
      v.holder.localToWorld(tmp);
      camera.position.copy(tmp);
      camera.rotation.order = 'YXZ';
      const roll = v.roll ?? 0;
      camera.rotation.set(look.pitch * RAD + roll * Math.sin(look.yaw * RAD) * 0.8 + v.holder.rotation.x,
        Math.PI - (poseOf(own).heading + look.yaw) * RAD, roll * Math.cos(look.yaw * RAD) * 0.8);
      if (Math.abs(camera.fov - look.fov) > 0.01) { camera.fov = look.fov; camera.updateProjectionMatrix(); }
    } else {
      ownWorldPosition(tmp);
      tmp2.subVectors(tmp, followPrev);
      camera.position.add(tmp2);
      controls.target.add(tmp2);
      followPrev.copy(tmp);
    }
  }

  /* ── Light visibility ──────────────────────────────────────────────── */

  const tanRef = Math.tan((DEFAULT_FOV / 2) * RAD);
  /** World size of a glow that keeps a constant apparent size at distance d. */
  const glowScale = (d) => d * 0.0095 * (Math.tan((camera.fov / 2) * RAD) / tanRef);

  /** Terrain and hulls between the eye and a point. */
  function lineOfSight(to, exclude = null) {
    const a = camera.position;
    const dx = to[0] - a.x, dy = to[1] - a.y, dz = to[2] - a.z;
    if (world) {
      for (let k = 1; k < 16; k++) {
        const t = k / 16;
        const y = a.y + dy * t;
        if (y < 300 && world.groundAt(-(a.x + dx * t), a.z + dz * t) > y + 0.5) return false;
      }
    }
    const len2 = dx * dx + dz * dz;
    if (len2 < 1) return true;
    const check = (s) => {
      if (s === exclude || (view === 'bridge' && s === session.own)) return false;
      const at = poseOf(s);
      const cx = -at.e, cz = at.n;
      const t = ((cx - a.x) * dx + (cz - a.z) * dz) / len2;
      if (t <= 0.02 || t >= 0.98) return false;
      const px = a.x + dx * t, pz = a.z + dz * t;
      const off = Math.hypot(cx - px, cz - pz);
      const along = Math.abs(Math.sin(Math.atan2(dx, dz) + at.heading * RAD));
      const half = Math.max(s.spec.B / 2, (s.spec.L / 2) * along);
      if (off > half) return false;
      const top = s.spec.D - s.spec.T + Math.min(32, s.spec.L * 0.09);
      return a.y + dy * t < top;
    };
    for (const s of session.traffic.ships) if (check(s)) return false;
    if (check(session.own)) return false;
    return true;
  }

  let sightCursor = 0;
  const lightOwners = [];
  const sightPoint = [0, 0, 0];
  function updateShipLights(frameDt) {
    const { vis } = session;
    const day = scene.dayMix ?? 0;
    const lit = vis.restricted ? 1 : 1 - smooth(0.3, 0.9, day);
    const fogFar = vis.fogFar;
    const all = lightOwners;
    all.length = 0;
    all.push(session.ownVisual);
    for (const v of visuals.values()) all.push(v);
    // Line-of-sight tests, a few dozen per frame round-robin.
    let total = 0;
    for (const v of all) total += v.lights.length;
    for (let k = 0; k < Math.min(28, total); k++) {
      let i = sightCursor++ % total;
      let owner = 0;
      while (i >= all[owner].lights.length) i -= all[owner++].lights.length;
      const v = all[owner], l = v.lights[i];
      l.sprite.getWorldPosition(tmp);
      sightPoint[0] = tmp.x; sightPoint[1] = tmp.y; sightPoint[2] = tmp.z;
      l.sight = lineOfSight(sightPoint, v.entity) ? 1 : 0;
    }
    const showShapes = day > 0.35;
    for (const v of all) {
      const hidden = v.isOwn && view === 'bridge';
      tmp.copy(camera.position);
      v.holder.worldToLocal(tmp);
      const bearing = bearingOfLocal(tmp.x, tmp.z);
      const d = camera.position.distanceTo(v.holder.position);
      const fog = 1 - smooth(fogFar * 0.6, fogFar * 1.25, d);
      for (const l of v.lights) {
        let o = 0;
        if (!hidden) {
          o = visibilityAt(l.def, bearing) * (1 - smooth(l.range * 1.05, l.range * 1.6, d)) * fog * lit * l.sight;
          if (l.def.flashing) o *= (session.time * 2) % 1 < 0.5 ? 1 : 0.05;
        }
        l.sprite.material.opacity = o;
        l.sprite.visible = o > 0.01;
        if (l.sprite.visible) l.sprite.scale.setScalar(Math.max(l.base, glowScale(d)));
      }
      if (v.shapes) v.shapes.visible = showShapes && !hidden;
    }
  }

  /* The nearest lit lights (vessels and aids) go to the water shader as
     reflections. A light under the horizon of fog is already at zero. */
  const reflections = [];
  const reflectPool = [];
  const lookDir = new THREE.Vector3();
  /* Moving hulls for the water shader's bow waves and wakes, in Three.js
     world space (x = −east, z = north), heading in radians, speed in knots,
     rate of turn in radians per second (+ = to starboard) and engine output
     (−1..1, astern < 0) for curved wakes and the astern wash. */
  const wakeShips = [];
  const wakePool = [];
  function updateWaterShips() {
    if (!scene.setWaterShips || !session) return;
    let n = 0;
    const take = (s, v) => {
      const kn = s.speed / KN;
      const engine = s.engine ?? 0;
      if (s.status === 'moored' || (kn < 0.5 && engine > -0.1)) return;
      const item = wakePool[n] ?? (wakePool[n] = { x: 0, z: 0, heading: 0, speed: 0, length: 0, beam: 0, rot: 0, engine: 0 });
      const at = poseOf(s);
      item.x = -at.e;
      item.z = at.n;
      item.heading = at.heading * RAD;
      item.speed = Math.max(0, kn);
      item.length = s.spec.L;
      item.beam = s.spec.B;
      item.rot = (v?.rot ?? 0) * RAD;
      item.engine = engine;
      n++;
    };
    take(session.own, session.ownVisual);
    for (const s of session.traffic.ships) if (s.alive !== false) take(s, visuals.get(s.id));
    wakeShips.length = n;
    for (let i = 0; i < n; i++) wakeShips[i] = wakePool[i];
    scene.setWaterShips(wakeShips);
  }

  function reflectLights() {
    if (!scene.setWaterLamps) return;
    // From the bridge your own lights are behind the eye or masked by the ship.
    const all = view === 'bridge' ? [...visuals.values()] : [session.ownVisual, ...visuals.values()];
    camera.getWorldDirection(lookDir);
    let n = 0;
    const take = (sprite) => {
      if (!sprite.visible || sprite.material.opacity < 0.05) return;
      sprite.getWorldPosition(tmp);
      if (tmp.y < 0.5) return;
      // Its reflection lies between us and the light: skip lights well behind.
      const ahead = (tmp.x - camera.position.x) * lookDir.x + (tmp.z - camera.position.z) * lookDir.z;
      if (ahead < -50) return;
      const r = reflectPool[n] ?? (reflectPool[n] = { x: 0, y: 0, z: 0, d: 0, level: 0, color: null });
      n++;
      r.x = tmp.x; r.y = tmp.y; r.z = tmp.z;
      r.d = tmp.distanceTo(camera.position);
      r.level = sprite.material.opacity;
      r.color = sprite.material.color;
    };
    for (const v of all) for (const l of v.lights) take(l.sprite);
    if (world?.beacons) for (const b of world.beacons) take(b.sprite);
    reflections.length = 0;
    for (let i = 0; i < n; i++) reflections.push(reflectPool[i]);
    reflections.sort((a, b) => a.d - b.d);
    scene.setWaterLamps(reflections.slice(0, scene.lite ? 4 : 8));
  }

  function updateTowLines() {
    const pos = towLines.geometry.attributes.position;
    let k = 0;
    for (const s of session.traffic.ships) {
      if (!s.tow || k >= 16) continue;
      const barge = session.traffic.byId(s.tow.barge);
      if (!barge) continue;
      const tug = poseOf(s), tow = poseOf(barge);
      const h = tug.heading * RAD, hb = tow.heading * RAD;
      const a = [-(tug.e - Math.sin(h) * s.spec.L * 0.47), 1.8, tug.n - Math.cos(h) * s.spec.L * 0.47];
      const b = [-(tow.e + Math.sin(hb) * barge.spec.L * 0.48), 1.2, tow.n + Math.cos(hb) * barge.spec.L * 0.48];
      const mid = [(a[0] + b[0]) / 2, -0.4, (a[2] + b[2]) / 2];
      pos.array.set([...a, ...mid], k * 6);
      pos.array.set([...mid, ...b], (k + 1) * 6);
      k += 2;
    }
    towLines.geometry.setDrawRange(0, k * 2);
    pos.needsUpdate = true;
  }

  function isDomainIntruded(own, ships, safe) {
    for (const s of ships) {
      if (s.towedBy || s.alive === false || s.status === 'moored') continue;
      if (domainRange(own, s, safe).r < 1) return true;
    }
    return false;
  }

  function updateDomainRing() {
    if (view !== 'overhead' || scene.lite) { domainRing.visible = false; return; }
    const safe = assessContext().safeDistance;
    const at = poseOf(session.own);
    const intruded = isDomainIntruded(session.own, session.traffic.ships, safe);
    domainRing.visible = true;
    domainRing.position.set(-at.e, 0.45 + session.sea.chop * 0.35, at.n);
    domainRing.rotation.y = -at.heading * RAD;
    domainRing.scale.set(safe, 1, safe);
    domainRing.material.color.setHex(intruded ? 0xe2a33e : 0x62cfe9);
    domainRing.material.opacity = intruded ? 0.85 : 0.42;
  }

  /* ── Frame ─────────────────────────────────────────────────────────── */

  let syncMark = 0;
  function syncVisuals(t, dt) {
    interpolatePoses();
    syncMark++;
    for (const s of session.traffic.ships) {
      let v = visuals.get(s.id);
      if (!v) { v = createVisual(s); visuals.set(s.id, v); }
      if (v.entryId !== s.entryId) setConfiguration(v, s.entryId);
      v.mark = syncMark;
      place(v, s, t, dt);
    }
    for (const [id, v] of visuals) if (v.mark !== syncMark) { disposeVisual(v); visuals.delete(id); }
    place(session.ownVisual, session.own, t, dt);
  }

  const unFrame = scene.onFrame((f) => {
    if (!active || !session) return;
    simulate(f.dt);
    // Simulated time this frame, for the drawn motion (which moves every frame).
    const simDt = session.paused || session.result ? 0 : f.dt * WARPS[session.warpIndex];
    materials.setDaylight(scene.dayMix ?? 0);
    syncVisuals(f.elapsed, simDt);
    updateCamera();
    updateShipLights(f.dt);
    updateTowLines();
    updateDomainRing();
    world?.update(session.time, {
      camera, dayMix: scene.dayMix ?? 0, fogFar: session.vis.fogFar, restricted: session.vis.restricted,
      chop: session.sea.chop, lineOfSight, glowScale, frameDt: f.dt, lite: !!scene.lite
    });
    reflectLights();
    updateWaterShips();
    updateMarker();
    session.hudClock += f.dt;
    if (session.hudClock > 0.1) { session.hudClock = 0; updateHud(); }
    session.radarClock += f.dt;
    if (session.radarClock > 1 / 15) { session.radarClock = 0; drawRadar(); }
    session.panelClock += f.dt;
    if (session.panelClock > 0.25) { session.panelClock = 0; updatePanel(); }
    session.warnClock += simDt;
    if (session.warnClock > 1) { session.warnClock = 0; scenarioWarnings(); }
  });

  function scenarioWarnings() {
    const list = session.scenario.warnings(session.own) ?? [];
    session.scenarioAlerts = list.map((w) => ({ id: `sc:${w.id}`, level: 1, rule: w.rule, text: w.text }));
    if (!session.completed && session.scenario.passedWaypoint?.(session.own)) {
      const off = Math.min(session.stats.waypointClosest, session.scenario.waypointDistance(session.own));
      session.scenarioAlerts.push({
        id: 'sc:waypoint', level: 2, guide: true, rule: 'Waypoint',
        text: `Passed the waypoint ${fmtNm(off)} nm off, outside the ${(IMAZU_ARRIVE / NM).toFixed(1)} nm arrival circle (the exercise's guide).`
      });
    }
    const keel = session.ukc;
    if (keel && keel.ukc < 1) {
      const squat = keel.squat >= 0.1 ? ` (squat ${keel.squat.toFixed(1)} m)` : '';
      session.scenarioAlerts.push({ id: 'ukc', level: 2, rule: 'Rule 6(a)(vi)', text: `Shallow water: ${Math.max(0, keel.ukc).toFixed(1)} m under the keel${squat} — slow down or stand off.` });
    }
  }

  /* ── HUD ───────────────────────────────────────────────────────────── */

  const hudText = (id, value) => {
    const el = $(id);
    if (el && el.textContent !== value) el.textContent = value;
  };

  const pad3 = (deg) => String(Math.round(norm360(deg)) % 360).padStart(3, '0');
  const setAttr = (el, name, value) => { if (el && el.getAttribute(name) !== value) el.setAttribute(name, value); };
  const setVar = (el, name, value) => { if (el && el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value); };
  const helmText = (a) => { const r = Math.round(a); return r === 0 ? 'Midships' : `${r > 0 ? 'Starboard' : 'Port'} ${Math.abs(r)}°`; };
  // Telegraph notches from the top of the lever: Full ahead (0) to Full astern (7).
  const NOTCHES = [...TELEGRAPH].reverse();
  const notchOf = (frac) => {
    for (let i = 0; i < NOTCHES.length - 1; i++) {
      const a = NOTCHES[i].frac, b = NOTCHES[i + 1].frac;
      if (frac <= a && frac >= b) return i + (a - frac) / (a - b || 1);
    }
    return frac > 0 ? 0 : NOTCHES.length - 1;
  };

  function updateHud() {
    const { own } = session;
    hudText('hdg', `${(norm360(own.heading)).toFixed(1).padStart(5, '0')}°`);
    const kn = own.speed / KN;
    hudText('spd', `${kn < 0 ? '−' : ''}${Math.abs(kn).toFixed(1)}`);
    const rot = own.rot * 60;
    hudText('rot', `${rot >= 0.5 ? 'S' : rot <= -0.5 ? 'P' : ''}${Math.abs(rot).toFixed(0)}`);
    const [cog, sog] = overGround(own);
    hudText('cog', sog < 0.05 * KN ? '—' : `${pad3(cog)}°`);
    hudText('sog', (sog / KN).toFixed(1));
    const keel = session.ukc;
    hudText('ukc', !keel ? '—' : keel.ukc > 99 ? '>99' : Math.max(0, keel.ukc).toFixed(1));
    setAttr($('ukc-cell'), 'data-warn', !keel ? 'false' : keel.ukc < 1 ? 'danger' : keel.ukc < 2.5 ? 'caution' : 'false');
    const env = own.env;
    hudText('wind', env?.windKn ? `${pad3(env.windFrom)}° ${env.windKn} kn` : 'Calm');
    const set = env?.current?.(own.e, own.n);
    const drift = set ? Math.hypot(set[0], set[1]) / KN : 0;
    hudText('set', drift < 0.05 ? 'Slack' : `${pad3(Math.atan2(set[0], set[1]) * 180 / Math.PI)}° ${drift.toFixed(1)} kn`);

    // Rudder angle indicator: the needle is the rudder, the rim marker the helm order.
    const helm = own.helm ?? own.rudder;
    const moving = Math.abs(helm - own.rudder) > 0.5;
    const actual = Math.round(own.rudder);
    hudText('rudder', moving ? `${helmText(helm)} · ${actual > 0 ? 'S' : actual < 0 ? 'P' : ''}${Math.abs(actual)}°` : helmText(helm));
    const helmBox = $('helm');
    setVar(helmBox, '--rudder', `${(own.rudder * 2).toFixed(2)}deg`);
    setVar(helmBox, '--helm', `${(helm * 2).toFixed(2)}deg`);
    setAttr(helmBox, 'data-moving', String(moving));
    const rai = $('rai');
    setAttr(rai, 'aria-valuenow', String(Math.round(helm)));
    setAttr(rai, 'aria-valuetext', helmText(helm));

    // Engine telegraph: the lever is the order, the pip beside it the engine.
    const tel = telegraphEntry(own.telegraph);
    const reversing = engineReversing(own);
    hudText('telegraph', tel.label);
    const engine = own.engine ?? tel.frac;
    hudText('engine', reversing ? (engine === 0 ? 'Engine reversing' : 'Engine stopping')
      : engine === 0 ? 'Engine stopped' : `Engine ${engine > 0 ? 'ahead' : 'astern'} ${Math.round(Math.abs(engine) * 100)} %`);
    const telEl = $('telegraph');
    if (telEl) telEl.dataset.order = String(own.telegraph);
    const telBox = $('tel');
    setAttr(telBox, 'data-order', String(own.telegraph));
    setAttr(telBox, 'data-reversing', String(reversing));
    setVar(telBox, '--lever', String(4 - own.telegraph));
    setVar(telBox, '--rpm', notchOf(own.engine ?? tel.frac).toFixed(3));
    for (const btn of telNotches) {
      const on = Number(btn.dataset.voyTel) === own.telegraph;
      setAttr(btn, 'aria-checked', String(on));
      btn.tabIndex = on ? 0 : -1;
    }

    // Bow thruster: loses its grip as she gathers way (none above 4 kn).
    const grip = Math.abs(kn) >= 4 ? 'none' : Math.abs(kn) >= 2 ? 'part' : 'full';
    setAttr($('thr'), 'data-grip', grip);
    for (const btn of thrButtons) {
      if (btn.dataset.voyThr === '0') continue;
      if (grip === 'none') setAttr(btn, 'aria-description', 'Ineffective above 4 knots');
      else if (btn.hasAttribute('aria-description')) btn.removeAttribute('aria-description');
    }
    setAttr($('thr'), 'data-on', String(!!own.thruster));
    for (const btn of thrButtons) {
      const on = Number(btn.dataset.voyThr) === own.thruster;
      setAttr(btn, 'aria-checked', String(on));
      btn.tabIndex = on ? 0 : -1;
    }
    hudText('thruster', !own.thruster ? 'Off' : `${own.thruster > 0 ? 'Stbd' : 'Port'}${grip === 'none' ? ' · no grip' : ''}`);
    hudText('clock', formatClock(session.time));
    hudText('warp', session.paused ? 'Paused' : `×${WARPS[session.warpIndex]}`);
    hud.dataset.paused = String(session.paused);
    const progress = $('progress');
    const p = clamp(session.scenario.progress(own), 0, 1);
    if (progress) progress.style.width = `${(p * 100).toFixed(1)}%`;
    hudText('progress-text', `${Math.round(p * 100)}%`);
  }

  function renderAlerts(alerts) {
    const box = $('alerts');
    if (!box) return;
    const top = alerts.slice(0, 3);
    const key = top.map((a) => a.id + a.text).join('|');
    if (box.dataset.key === key) return;
    box.dataset.key = key;
    box.replaceChildren(...top.map((a) => {
      const row = document.createElement('p');
      row.className = 'voy-alert';
      row.dataset.level = String(a.level);
      const tag = document.createElement('b');
      tag.textContent = a.rule;
      row.append(tag, ` ${a.text}`);
      return row;
    }));
  }

  /* ── Target marker (screen-space brackets on the selected vessel) ──── */

  function updateMarker() {
    const marker = $('marker');
    if (!marker) return;
    const s = selectedId != null ? session.traffic.byId(selectedId) : null;
    if (!s) { marker.hidden = true; return; }
    const at = poseOf(s);
    tmp.set(-at.e, s.spec.D + 4, at.n).project(camera);
    if (tmp.z > 1 || Math.abs(tmp.x) > 1.1 || Math.abs(tmp.y) > 1.1) { marker.hidden = true; return; }
    marker.hidden = false;
    const w = hud.clientWidth, h = hud.clientHeight;
    marker.style.transform = `translate(${((tmp.x + 1) / 2) * w}px, ${((1 - tmp.y) / 2) * h}px)`;
    const label = `${s.spec.name} · ${fmtNm(distance(session.own, s))} nm`;
    const text = $('marker-text');
    if (text && text.textContent !== label) text.textContent = label;
  }

  /* ── Radar ─────────────────────────────────────────────────────────── */

  const radar = $('radar');
  const radarCtx = radar?.getContext('2d');
  const landCache = { canvas: null, valid: false, e: 0, n: 0, range: 0, at: -10 };

  function buildLand(rangeM, size) {
    if (!landCache.canvas) {
      landCache.canvas = document.createElement('canvas');
    }
    const c = landCache.canvas;
    c.width = c.height = size;
    const g = c.getContext('2d');
    g.clearRect(0, 0, size, size);
    g.fillStyle = 'rgba(214, 190, 72, 0.78)';
    const R = size / 2;
    const cell = 3;
    const { own, scenario } = session;
    for (let py = 0; py < size; py += cell) {
      for (let px = 0; px < size; px += cell) {
        const dx = (px + cell / 2 - R) / R, dy = (py + cell / 2 - R) / R;
        if (dx * dx + dy * dy > 1) continue;
        if (scenario.isLand(own.e + dx * rangeM, own.n - dy * rangeM)) g.fillRect(px, py, cell, cell);
      }
    }
    Object.assign(landCache, { valid: true, e: own.e, n: own.n, range: rangeM, at: performance.now() });
  }

  function drawRadar() {
    if (!radarCtx) return;
    const size = radar.width;
    const pad = 8;
    const R = size / 2 - pad;
    const c = size / 2;
    const g = radarCtx;
    const { own, traffic } = session;
    const rangeM = RADAR_RANGES[radarIndex] * NM;
    const moved = Math.hypot(own.e - landCache.e, own.n - landCache.n);
    if (!landCache.valid || landCache.range !== rangeM || (moved > rangeM / 60 && performance.now() - landCache.at > 700)) buildLand(rangeM, Math.round(R * 2));
    const toScreen = (e, n) => [c + ((e - own.e) / rangeM) * R, c - ((n - own.n) / rangeM) * R];

    g.clearRect(0, 0, size, size);
    g.save();
    g.beginPath(); g.arc(c, c, R, 0, Math.PI * 2);
    g.fillStyle = '#04110c'; g.fill();
    g.clip();
    // Land returns, shifted by own movement since they were sampled.
    const [lx, ly] = toScreen(landCache.e, landCache.n);
    g.drawImage(landCache.canvas, lx - R, ly - R);
    // Range rings.
    g.strokeStyle = 'rgba(80, 220, 150, 0.22)';
    g.lineWidth = 1;
    for (let k = 1; k <= 3; k++) { g.beginPath(); g.arc(c, c, (R * k) / 3, 0, Math.PI * 2); g.stroke(); }
    // Sweep.
    const sweep = ((performance.now() / 1000) * (Math.PI * 2)) / 2.5;
    const grad = g.createConicGradient?.(sweep - Math.PI / 2 - 0.9, c, c);
    if (grad) {
      grad.addColorStop(0, 'rgba(80, 255, 170, 0)');
      grad.addColorStop(0.14, 'rgba(80, 255, 170, 0.16)');
      grad.addColorStop(0.15, 'rgba(80, 255, 170, 0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, size, size);
    }
    // Own ship's domain outline (dashed, rotated to own heading; warn colour while intruded).
    const h = own.heading * RAD;
    const sinH = Math.sin(h), cosH = Math.cos(h);
    const safe = assessContext().safeDistance;
    const domainIntruded = isDomainIntruded(own, traffic.ships, safe);
    const domainPts = domainOutline(safe);
    g.save();
    g.beginPath();
    for (let i = 0; i < domainPts.length; i++) {
      const [stbd, fwd] = domainPts[i];
      const de = fwd * sinH + stbd * cosH;
      const dn = fwd * cosH - stbd * sinH;
      const [x, y] = toScreen(own.e + de, own.n + dn);
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.closePath();
    if (domainIntruded) {
      g.fillStyle = 'rgba(226, 163, 62, 0.14)';
      g.fill();
    }
    g.setLineDash([4, 3]);
    g.lineWidth = domainIntruded ? 1.6 : 1.1;
    g.strokeStyle = domainIntruded ? 'rgba(226, 163, 62, 0.92)' : 'rgba(98, 207, 233, 0.48)';
    g.stroke();
    g.restore();
    // Aids to navigation.
    g.fillStyle = 'rgba(160, 230, 255, 0.85)';
    for (const aid of world?.aids ?? []) {
      if (aid.kind === 'lighthouse') continue;
      const [x, y] = toScreen(aid.e, aid.n);
      g.fillRect(x - 1.2, y - 1.2, 2.4, 2.4);
    }
    // Heading line and own vector.
    g.strokeStyle = 'rgba(235, 245, 240, 0.75)';
    g.beginPath(); g.moveTo(c, c); g.lineTo(c + sinH * R, c - cosH * R); g.stroke();
    const vecT = 360;     // six-minute true vectors
    // Targets.
    const danger = new Set((session.alerts ?? []).filter((a) => a.level >= 2).map((a) => a.id.split(':')[1]));
    for (const s of traffic.ships) {
      const [x, y] = toScreen(s.e, s.n);
      if ((x - c) ** 2 + (y - c) ** 2 > R * R) continue;
      const hot = danger.has(String(s.id));
      g.fillStyle = hot ? '#ff5d4d' : '#ffcf5a';
      const r = clamp(s.spec.L / 90, 1.4, 3.6);
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
      const [tve, tvn] = groundVelocity(s);
      if (Math.hypot(tve, tvn) > 0.3) {
        const k = (vecT / rangeM) * R;
        g.strokeStyle = hot ? 'rgba(255, 93, 77, 0.9)' : 'rgba(255, 207, 90, 0.75)';
        g.beginPath(); g.moveTo(x, y); g.lineTo(x + tve * k, y - tvn * k); g.stroke();
      }
      if (s.id === selectedId) {
        g.strokeStyle = '#7fe7ff';
        g.strokeRect(x - 7, y - 7, 14, 14);
      }
    }
    // Own ship.
    g.fillStyle = '#e9fff4';
    g.beginPath(); g.arc(c, c, 2.4, 0, Math.PI * 2); g.fill();
    // True vectors over the ground: sternway, set and leeway show as they are.
    const [ove, ovn] = groundVelocity(own);
    if (Math.hypot(ove, ovn) > 0.15) {
      const k = (vecT / rangeM) * R;
      g.strokeStyle = '#e9fff4';
      g.beginPath(); g.moveTo(c, c); g.lineTo(c + ove * k, c - ovn * k); g.stroke();
    }
    g.restore();
    // Bearing ring.
    g.strokeStyle = 'rgba(80, 220, 150, 0.55)';
    g.beginPath(); g.arc(c, c, R, 0, Math.PI * 2); g.stroke();
    g.fillStyle = 'rgba(150, 230, 190, 0.85)';
    g.font = '600 9px system-ui, sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    for (let b = 0; b < 360; b += 10) {
      const a = b * RAD;
      const r0 = R + (b % 30 ? 2 : 0), r1 = R + 5;
      g.beginPath();
      g.moveTo(c + Math.sin(a) * r0, c - Math.cos(a) * r0);
      g.lineTo(c + Math.sin(a) * r1, c - Math.cos(a) * r1);
      g.stroke();
      if (b % 90 === 0) g.fillText(String(b).padStart(3, '0'), c + Math.sin(a) * (R - 10), c - Math.cos(a) * (R - 10));
    }
    hudText('radar-range', `${RADAR_RANGES[radarIndex]} NM`);
    hudText('radar-rings', ` · rings ${(RADAR_RANGES[radarIndex] / 3).toFixed(2).replace(/\.?0+$/, '')}`);
  }

  /* ── Side panel ────────────────────────────────────────────────────── */

  const rowsBox = $('targets');
  const rowEls = [];
  function rowEl(i) {
    if (rowEls[i]) return rowEls[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'voy-target';
    for (const cls of ['role', 'name', 'brg', 'rng', 'cpa', 'tcpa']) {
      const span = document.createElement('span');
      span.className = `voy-target__${cls}`;
      btn.append(span);
    }
    btn.addEventListener('click', () => { selectedId = Number(btn.dataset.id); updatePanel(true); }, { signal: events.signal });
    rowsBox?.append(btn);
    rowEls[i] = btn;
    return btn;
  }

  let lastList = [];
  function updatePanel(force = false) {
    if (!session) return;
    const { list, narrow } = assessAll();
    lastList = list;
    const alerts = [...computeAlerts(list, narrow), ...(session.scenarioAlerts ?? [])].sort((p, q) => q.level - p.level);
    session.alerts = alerts;
    trackAlerts(alerts);
    renderAlerts(alerts);
    const shown = list.filter((t) => !t.ship.towedBy || t.range < 3 * NM).slice(0, 8);
    if (selectedId == null || !session.traffic.byId(selectedId)) selectedId = shown.find((t) => t.ship.status !== 'moored')?.ship.id ?? null;
    if (rowsBox) {
      shown.forEach((t, i) => {
        const btn = rowEl(i);
        btn.hidden = false;
        const badge = roleBadge(t.a);
        btn.dataset.id = String(t.ship.id);
        btn.dataset.role = badge.role;
        btn.setAttribute('aria-pressed', String(t.ship.id === selectedId));
        const set = (cls, value) => { const el = btn.querySelector(`.voy-target__${cls}`); if (el.textContent !== value) el.textContent = value; };
        set('role', badge.text);
        set('name', `${t.ship.spec.name} · ${TYPE_SHORT[t.ship.spec.type] ?? ''}`);
        set('brg', fmtDeg(t.a.trueBearing));
        set('rng', fmtNm(t.range));
        set('cpa', t.tcpa > 0 ? fmtNm(t.cpa) : '—');
        set('tcpa', fmtTcpa(t.tcpa));
      });
      for (let i = shown.length; i < rowEls.length; i++) rowEls[i].hidden = true;
      const empty = $('targets-empty');
      if (empty) empty.hidden = shown.length > 0;
    }
    updateDetail(list.find((t) => t.ship.id === selectedId), force);
    const sub = $('traffic-sub');
    if (sub) sub.textContent = `${list.length} vessels within 12 nm${session.vis.restricted ? ' · restricted visibility' : ''}`;
    renderLog();
  }

  function lampTags(items) {
    const box = document.createElement('span');
    box.className = 'lamp-list';
    for (const light of items) {
      const tag = document.createElement('span');
      tag.className = 'lamp-tag';
      const dot = document.createElement('i');
      dot.className = 'lamp';
      dot.dataset.colour = light.colour;
      dot.setAttribute('aria-hidden', 'true');
      tag.append(dot, light.label);
      box.append(tag);
    }
    return box;
  }

  let detailKey = '';
  function updateDetail(t, force) {
    const verdict = $('verdict');
    if (!t) {
      if (verdict) verdict.dataset.state = 'idle';
      hudText('rule', 'Rule —');
      hudText('situation', 'No vessel selected');
      return;
    }
    const { ship: s, a } = t;
    const v = visuals.get(s.id);
    // Lights the bridge would see: arcs from her bow, Rule 22 ranges and the visibility.
    const rel = norm360(Math.atan2(session.own.e - s.e, session.own.n - s.n) / RAD - s.heading);
    const seeLimit = session.vis.restricted ? session.vis.visual * 1.3 : Infinity;
    const seen = (v?.lights ?? []).filter((l) => visibilityAt(l.def, rel) > 0.5 && t.range < Math.min(l.range * 1.3, seeLimit))
      .map((l) => ({ colour: l.def.colour, label: l.def.label }));
    const shapes = (v?.entry?.dayShapes ?? []).map((d) => `${d.count > 1 ? `${d.count} ` : ''}${d.shape}${d.count > 1 ? 's' : ''}${d.arrangement && !/best seen/.test(d.arrangement) ? ` (${d.arrangement})` : ''}`);
    const key = [s.id, a.rule, a.situation, a.ownRole, a.targetRole, seen.map((l) => l.label).join(','), shapes.join(','), a.action].join('|');
    hudText('t-name', `${s.spec.name} — ${s.spec.label}, ${Math.round(s.spec.L)} m`);
    hudText('t-motion', `${fmtDeg(s.heading)} · ${(Math.max(0, s.speed) / KN).toFixed(1)} kn · bearing ${fmtDeg(a.trueBearing)} (${fmtDeg(a.relBearing)} rel)`);
    if (key === detailKey && !force) return;
    detailKey = key;
    if (verdict) verdict.dataset.state = a.rule === 'Rule 19' ? 'radar' : a.ownRole;
    hudText('rule', a.rule);
    hudText('situation', a.situation);
    hudText('t-status', STATUS_TEXT[s.status] ? STATUS_TEXT[s.status][0].toUpperCase() + STATUS_TEXT[s.status].slice(1) : s.status);
    hudText('t-roles', responsibilityText(a));
    const lights = $('t-lights');
    if (lights) {
      lights.replaceChildren();
      if (seen.length) lights.append(lampTags(seen));
      else lights.textContent = v?.entry ? (t.range > 6 * NM ? 'below the horizon of her lights' : 'none from this bearing') : 'none (alongside)';
    }
    hudText('t-shapes', shapes.length ? shapes.join('; ') : 'none');
    const advice = $('advice');
    if (advice) {
      advice.replaceChildren();
      const p = document.createElement('p');
      p.textContent = a.action;
      advice.append(p);
    }
  }

  function log(text, kind = 'info') {
    if (!session) return;
    session.log.unshift({ t: session.time, text, kind });
    session.log.length = Math.min(session.log.length, 30);
    session.logDirty = true;
  }

  function renderLog() {
    const box = $('log');
    if (!box || !session?.logDirty) return;
    session.logDirty = false;
    box.replaceChildren(...session.log.slice(0, 12).map((entry) => {
      const li = document.createElement('li');
      li.dataset.kind = entry.kind;
      const time = document.createElement('time');
      time.textContent = formatClock(entry.t);
      li.append(time, ` ${entry.text}`);
      return li;
    }));
  }

  /* ── Debrief ───────────────────────────────────────────────────────── */

  function showDebrief() {
    const box = $('debrief');
    if (!box || !session?.result) return;
    const { result, stats } = session;
    box.hidden = false;
    box.dataset.kind = result.kind;
    hudText('debrief-title', result.kind === 'success' ? 'Voyage complete'
      : result.kind === 'missed' ? 'Waypoint missed'
        : result.kind === 'collision' ? 'Collision' : 'Grounding');
    hudText('debrief-text', result.text);
    const dl = $('debrief-stats');
    if (dl) {
      const rows = [
        ['Scenario', session.label],
        ['Conditions', `${session.vis.label} · ${session.sea.label} sea · ${(scene.dayMix ?? 0) > 0.5 ? 'day' : 'night'}`],
        ['Time on passage', formatClock(session.time)],
        ['Distance run', `${fmtNm(stats.distance)} nm`],
        ['Closest approach', Number.isFinite(stats.closest) ? `${Math.round(stats.closest)} m (centres) — ${stats.closestName}` : '—'],
        ['Least under-keel clearance', Number.isFinite(stats.minUkc) ? `${Math.max(0, stats.minUkc).toFixed(1)} m` : '—'],
        ['Rule prompts', stats.alerts.size ? [...stats.alerts].map(([rule, n]) => `${rule} ×${n}`).join(', ') : 'none']
      ];
      dl.replaceChildren(...rows.map(([k, val]) => {
        const row = document.createElement('div');
        row.className = 'kv__row';
        const dt = document.createElement('dt'); dt.textContent = k;
        const dd = document.createElement('dd'); dd.textContent = val;
        row.append(dt, dd);
        return row;
      }));
    }
    renderEncounters(summariseEncounters(session.encounters));
    const resume = $('resume');
    if (resume) resume.hidden = result.kind !== 'success';
    (result.kind === 'success' ? resume : $('again'))?.focus({ preventScroll: true });
  }

  const ROLE_WORDS = { giveway: 'give-way', standon: 'stand-on', none: 'no set role', radar: 'radar only, no stand-on vessel' };
  const TIMING_WORDS = { early: 'early', timely: 'in time', late: 'late' };
  const OUTCOME_WORDS = { passed: 'Passed', open: 'Closest so far', lost: 'Track lost', collision: 'Collision' };
  const DEBRIEF_CARDS = 8;
  const minutes = (s) => `${(s / 60).toFixed(s < 600 ? 1 : 0)} min`;
  const swing = (turn, slow) => {
    const parts = [];
    if (Math.abs(turn) >= 1) parts.push(`${Math.abs(Math.round(turn))}° to ${turn > 0 ? 'starboard' : 'port'}`);
    if (slow >= 0.05) parts.push(`speed down ${Math.round(slow * 100)} %`);
    return parts.join(', ');
  };

  const scoreBand = (n) => (n >= 80 ? 'good' : n >= 50 ? 'fair' : 'poor');

  /* One card per encounter: risk, your order, the ship's answer and the passing distance. */
  function renderEncounters(rows) {
    const list = $('debrief-encounters');
    const none = $('debrief-none');
    const more = $('debrief-more');
    const scoreLine = $('debrief-score');
    const guideLine = $('debrief-guide');
    if (!list) return;
    const summary = scoreSummary(rows);
    if (scoreLine) {
      scoreLine.hidden = summary.count === 0;
      if (summary.count > 0) {
        scoreLine.textContent = `Mean score ${summary.mean} over ${summary.count} encounter${summary.count === 1 ? '' : 's'} · lowest ${summary.lowest}`;
        scoreLine.dataset.band = scoreBand(summary.mean);
      } else {
        delete scoreLine.dataset.band;
      }
    }
    if (guideLine) guideLine.hidden = summary.count === 0;
    if (none) none.hidden = rows.length > 0;
    if (more) {
      more.hidden = rows.length <= DEBRIEF_CARDS;
      more.textContent = `Showing the closest ${DEBRIEF_CARDS} of ${rows.length} encounters.`;
    }
    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };
    list.replaceChildren(...rows.slice(0, DEBRIEF_CARDS).map((r) => {
      const li = el('li', 'voy-enc');
      li.dataset.role = r.role;
      li.dataset.timing = r.timing;
      li.dataset.close = String(r.closePass);
      li.dataset.outcome = r.outcome;
      const head = el('div', 'voy-enc__head');
      const roleWord = /^Rule 14/.test(r.rule) ? 'both alter to starboard' : (ROLE_WORDS[r.role] ?? r.role);
      head.append(el('span', 'voy-enc__name', r.name), el('span', 'voy-enc__rule', `${r.rule} · ${roleWord}`));
      if (r.score && Number.isFinite(r.score.total)) {
        const band = scoreBand(r.score.total);
        const badge = el('span', 'voy-enc__score', `${r.score.total} / 100`);
        badge.dataset.band = band;
        badge.setAttribute('aria-label', `Score ${r.score.total} out of 100, ${band}`);
        head.append(badge);
      }
      const facts = el('dl', 'voy-enc__facts');
      const fact = (k, val) => {
        const row = el('div', 'voy-enc__fact');
        row.append(el('dt', null, k), el('dd', null, val));
        facts.append(row);
      };
      fact('Risk seen', r.unseen ? 'not tracked before the impact'
        : `${formatClock(r.firstRisk)} · CPA ${fmtNm(r.cpa0)} nm${Number.isFinite(r.tcpa0) && r.tcpa0 > 0 ? ` in ${minutes(r.tcpa0)}` : ''}`);
      const a = r.action;
      fact(a?.preRisk ? 'Order before risk' : 'Your order', a
        ? `${formatClock(a.time)} · ${a.text}${a.more ? ` (+${a.more} more)` : ''} · ${minutes(a.tcpa)} before CPA`
          + `${r.timing !== 'none' ? ` (${TIMING_WORDS[r.timing]})` : ''}${a.shared ? ` · also for ${a.shared} other${a.shared > 1 ? 's' : ''}` : ''}`
        : 'none');
      fact('Ship answered', r.response
        ? `${r.response.after != null && r.response.after >= 0 ? `${Math.round(r.response.after)} s after the order · ` : ''}${swing(r.response.turn, r.response.slow)}`
        : 'no clear change');
      fact('Largest change', swing(r.turned, r.slowed / 100) || 'under 1°');
      const pass = r.passing != null ? `${fmtNm(r.passing)} nm` : '—';
      fact(OUTCOME_WORDS[r.outcome] ?? 'Passed', r.outcome === 'collision'
        ? 'hulls touched'
        : `${pass}${r.clearance != null ? ` · ${Math.round(r.clearance)} m between hulls` : ''}`);
      // Predicted CPA at first risk against the distance actually achieved, on a shared scale.
      const scale = Math.max(NM, r.passing ?? 0, r.cpa0);
      const bar = el('div', 'voy-enc__cpa');
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', `CPA predicted ${fmtNm(r.cpa0)} nm, achieved ${r.passing != null ? fmtNm(r.passing) : 'unknown'} nm`);
      bar.style.setProperty('--pred', (r.cpa0 / scale).toFixed(3));
      bar.style.setProperty('--ach', ((r.passing ?? 0) / scale).toFixed(3));
      bar.append(el('span', 'voy-enc__pred'), el('span', 'voy-enc__ach'));
      li.append(head, el('p', 'voy-enc__situation', r.situation), facts, bar);
      if (r.score?.parts?.length) {
        const parts = el('ul', 'voy-enc__parts');
        parts.setAttribute('aria-label', 'Score breakdown');
        for (const p of r.score.parts) {
          const pct = Math.round(clamp(p.value, 0, 1) * 100);
          const wt = Math.round(p.weight * 100);
          const item = el('li', 'voy-enc__part');
          item.dataset.band = scoreBand(pct);
          const label = el('span', 'voy-enc__part-label', p.label);
          label.append(el('span', 'voy-enc__part-wt', ` (${wt}%)`));
          const track = el('span', 'voy-enc__part-bar');
          track.setAttribute('aria-hidden', 'true');
          const fill = el('i');
          fill.style.width = `${pct}%`;
          track.append(fill);
          item.append(label, track, el('span', 'voy-enc__part-val', `${pct}%`));
          parts.append(item);
        }
        li.append(parts);
      }
      if (r.notes.length) {
        const notes = el('ul', 'voy-enc__notes');
        notes.append(...r.notes.map((t) => el('li', null, t)));
        li.append(notes);
      }
      return li;
    }));
  }

  function hideDebrief() {
    const box = $('debrief');
    if (box) box.hidden = true;
  }

  /* ── Controls ──────────────────────────────────────────────────────── */

  const commands = {
    port: (big) => { session.own.helm = big ? -RUDDER_MAX : clamp(Math.round(session.own.helm ?? session.own.rudder) - 5, -RUDDER_MAX, RUDDER_MAX); },
    stbd: (big) => { session.own.helm = big ? RUDDER_MAX : clamp(Math.round(session.own.helm ?? session.own.rudder) + 5, -RUDDER_MAX, RUDDER_MAX); },
    mid: () => { session.own.helm = 0; },
    ahead: () => { session.own.telegraph = clamp(session.own.telegraph + 1, -3, 4); },
    astern: () => { session.own.telegraph = clamp(session.own.telegraph - 1, -3, 4); },
    stop: () => { session.own.telegraph = 0; },
    'thr-port': () => { session.own.thruster = clamp(session.own.thruster - 1, -1, 1); },
    'thr-stbd': () => { session.own.thruster = clamp(session.own.thruster + 1, -1, 1); },
    pause: () => { if (!session.result) session.paused = !session.paused; },
    slower: () => { session.warpIndex = Math.max(0, session.warpIndex - 1); },
    faster: () => { session.warpIndex = Math.min(WARPS.length - 1, session.warpIndex + 1); },
    view: () => { view = VIEWS[(VIEWS.indexOf(view) + 1) % VIEWS.length]; applyView(); },
    target: () => {
      const ids = lastList.filter((t) => t.ship.status !== 'moored' && !t.ship.towedBy).slice(0, 8).map((t) => t.ship.id);
      if (!ids.length) return;
      const i = ids.indexOf(selectedId);
      selectedId = ids[(i + 1) % ids.length];
      updatePanel(true);
    },
    'range-in': () => { radarIndex = Math.max(0, radarIndex - 1); },
    'range-out': () => { radarIndex = Math.min(RADAR_RANGES.length - 1, radarIndex + 1); },
    short: () => soundHorn(1),
    long: () => soundHorn(4.5),
    fullscreen: () => setImmersive(!immersive)
  };

  /* Full screen: the 3D view and its HUD fill the screen. The browser's own
     full screen is asked for where it exists (not on iPhone); the layout
     change alone works everywhere. */
  let immersive = false;
  let nativeFullscreen = false;
  function setImmersive(next) {
    next = !!next && active;
    if (next !== immersive) {
      immersive = next;
      document.documentElement.dataset.immersive = String(next);
      const btn = $('fullscreen');
      if (btn) {
        btn.setAttribute('aria-pressed', String(next));
        btn.setAttribute('aria-label', next ? 'Exit full screen' : 'Full screen');
        btn.title = next ? 'Exit full screen (F or Esc)' : 'Full screen (F)';
      }
    }
    const doc = document.documentElement;
    if (next && !document.fullscreenElement && doc.requestFullscreen) {
      doc.requestFullscreen({ navigationUI: 'hide' }).then(() => {
        nativeFullscreen = true;
        // Switched off again while the request was pending.
        if (!immersive) { nativeFullscreen = false; document.exitFullscreen?.().catch(() => {}); }
      }, () => {});
    } else if (!next && document.fullscreenElement && nativeFullscreen) {
      nativeFullscreen = false;
      document.exitFullscreen?.().catch(() => {});
    }
  }
  on(document, 'fullscreenchange', () => {
    // Leaving the browser's full screen (Esc, system gesture) leaves ours too.
    if (!document.fullscreenElement && nativeFullscreen) { nativeFullscreen = false; setImmersive(false); }
  });

  function run(name, big = false) {
    if (name === 'fullscreen') { setImmersive(!immersive); return true; }
    if (!session || !commands[name]) return false;
    commands[name](big);
    updateHud();
    return true;
  }

  const TYPING = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
  on(document, 'keydown', (ev) => {
    if (!active || !session) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (TYPING.has(ev.target?.tagName) || ev.target?.isContentEditable) return;
    if (ev.target?.closest?.('.modes__list, dialog')) return;
    if (ev.key === 'Escape' && immersive) { setImmersive(false); ev.preventDefault(); return; }
    if ((ev.key === 'f' || ev.key === 'F') && !ev.repeat) { setImmersive(!immersive); ev.preventDefault(); return; }
    const map = {
      ArrowLeft: 'port', ArrowRight: 'stbd', ArrowUp: 'ahead', ArrowDown: 'astern', x: 'mid', X: 'mid',
      q: 'thr-port', Q: 'thr-port', e: 'thr-stbd', E: 'thr-stbd', ' ': 'pause', '[': 'slower', ']': 'faster',
      c: 'view', C: 'view', t: 'target', T: 'target', '+': 'range-out', '=': 'range-out', '-': 'range-in', _: 'range-in',
      h: 'short', H: 'short', j: 'long', J: 'long'
    };
    const name = map[ev.key];
    if (!name) return;
    if (ev.target?.tagName === 'BUTTON' && (ev.key === ' ' || ev.key === 'Enter')) return;
    if (session.result && !['view', 'range-in', 'range-out', 'target'].includes(name)) return;
    if (ev.repeat && ['view', 'pause', 'target', 'short', 'long'].includes(name)) return;
    run(name, ev.shiftKey && (name === 'port' || name === 'stbd'));
    ev.preventDefault();
  });

  for (const btn of document.querySelectorAll('[data-voy-cmd]')) {
    on(btn, 'click', (ev) => run(btn.dataset.voyCmd, ev.shiftKey));
  }

  // Engine telegraph: click a notch, or drag the lever along the scale.
  const telNotches = [...document.querySelectorAll('[data-voy-tel]')];
  const telScale = $('tel-scale');
  const orderTelegraph = (order) => {
    if (!session || session.result) return;
    session.own.telegraph = clamp(order, -3, 4);
    updateHud();
  };
  const notchAt = (y) => {
    const box = telScale.getBoundingClientRect();
    if (!box.height) return session?.own.telegraph ?? 0;
    const i = clamp(Math.floor(((y - box.top) / box.height) * NOTCHES.length), 0, NOTCHES.length - 1);
    return NOTCHES[i].order;
  };
  let telDrag = null;
  const telBody = telScale?.parentElement;     // the notches and the lever slot
  if (telScale && telBody) {
    on(telBody, 'pointerdown', (ev) => {
      if (ev.button !== 0 || telDrag !== null) return;   // one finger at a time
      telDrag = ev.pointerId;
      telBody.setPointerCapture?.(ev.pointerId);
      orderTelegraph(notchAt(ev.clientY));
    });
    on(telBody, 'pointermove', (ev) => { if (telDrag === ev.pointerId) orderTelegraph(notchAt(ev.clientY)); });
    const endTel = (ev) => { if (telDrag === ev.pointerId) telDrag = null; };
    on(telBody, 'pointerup', endTel);
    on(telBody, 'pointercancel', endTel);
    on(telBody, 'lostpointercapture', endTel);
    // Keyboard on the radio group (clicks from Enter/Space arrive as detail 0).
    on(telScale, 'click', (ev) => {
      const btn = ev.target.closest('[data-voy-tel]');
      if (btn && ev.detail === 0) orderTelegraph(Number(btn.dataset.voyTel));
    });
  }

  // Helm: drag across the rudder angle indicator to give a helm order.
  const rai = $('rai');
  let helmDrag = null;
  const helmAt = (ev) => {
    const svg = rai.querySelector('svg').getBoundingClientRect();
    const px = svg.left + (svg.width * 80) / 160, py = svg.top + (svg.height * 84) / 92;
    // Below the hub the angle would flip to hard over: treat it as level with it.
    const deg = Math.atan2(ev.clientX - px, Math.max(1, py - ev.clientY)) * 180 / Math.PI / 2;
    return clamp(Math.round(deg), -RUDDER_MAX, RUDDER_MAX);
  };
  const dial = rai?.querySelector('svg');      // drags start on the dial only, not its readout
  if (rai && dial) {
    on(dial, 'pointerdown', (ev) => {
      if (ev.button !== 0 || helmDrag !== null || !session || session.result) return;
      helmDrag = ev.pointerId;
      dial.setPointerCapture?.(ev.pointerId);
      session.own.helm = helmAt(ev);
      updateHud();
    });
    on(dial, 'pointermove', (ev) => {
      if (helmDrag !== ev.pointerId || !session || session.result) return;
      session.own.helm = helmAt(ev);
      updateHud();
    });
    const endHelm = (ev) => { if (helmDrag === ev.pointerId) helmDrag = null; };
    on(dial, 'pointerup', endHelm);
    on(dial, 'pointercancel', endHelm);
    on(dial, 'lostpointercapture', endHelm);
    // The focused slider keeps every arrow to itself: ← ↓ to port, → ↑ to
    // starboard in 5° steps (Shift: hard over), PageUp/PageDown 1°, Home/End hard over.
    on(rai, 'keydown', (ev) => {
      const step = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, PageDown: -1, PageUp: 1, Home: -RUDDER_MAX, End: RUDDER_MAX }[ev.key];
      if (step === undefined || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      ev.stopPropagation();
      ev.preventDefault();
      if (!session || session.result) return;
      const now = Math.round(session.own.helm ?? session.own.rudder);
      const big = ev.shiftKey && Math.abs(step) === 5;
      session.own.helm = Math.abs(step) === RUDDER_MAX ? step
        : clamp(big ? Math.sign(step) * RUDDER_MAX : now + step, -RUDDER_MAX, RUDDER_MAX);
      updateHud();
    });
  }

  // Bow thruster: a three-way switch.
  const thrButtons = [...document.querySelectorAll('[data-voy-thr]')];
  for (const btn of thrButtons) {
    on(btn, 'click', () => {
      if (!session || session.result) return;
      session.own.thruster = Number(btn.dataset.voyThr);
      updateHud();
    });
  }
  // Arrow keys move along the radio groups; the global handler then ignores them.
  for (const group of [telScale, $('thr')]) {
    if (!group) continue;
    on(group, 'keydown', (ev) => {
      const btn = ev.target.closest('[role="radio"]');
      if (!btn || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
      const items = [...group.querySelectorAll('[role="radio"]')];
      const forward = group === telScale ? ev.key === 'ArrowDown' || ev.key === 'ArrowRight' : ev.key === 'ArrowRight' || ev.key === 'ArrowDown';
      const next = items[clamp(items.indexOf(btn) + (forward ? 1 : -1), 0, items.length - 1)];
      next.focus();
      next.click();
      if (group === telScale) orderTelegraph(Number(next.dataset.voyTel));
      ev.stopPropagation();
      ev.preventDefault();
    }, { capture: true });
  }

  // Whistle: a tap is a short blast; holding it 0.4 s or more a prolonged one.
  const horn = $('horn');
  let hornDown = 0;
  if (horn) {
    on(horn, 'pointerdown', (ev) => { if (ev.button === 0) hornDown = performance.now(); });
    on(horn, 'pointerleave', () => { hornDown = 0; });
    on(horn, 'click', (ev) => {
      const held = hornDown ? performance.now() - hornDown : 0;
      hornDown = 0;
      run(ev.shiftKey || held >= 400 ? 'long' : 'short');
    });
  }

  // Bridge view: drag to look around, wheel or pinch to zoom (binoculars).
  const canvas = renderer.domElement;
  let drag = null;
  on(canvas, 'pointerdown', (ev) => {
    if (!active || view !== 'bridge') return;
    drag = { x: ev.clientX, y: ev.clientY, id: ev.pointerId };
    canvas.setPointerCapture?.(ev.pointerId);
  });
  on(canvas, 'pointermove', (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const k = look.fov / 60;
    look.yaw = clamp(look.yaw - (ev.clientX - drag.x) * 0.22 * k, -175, 175);
    look.pitch = clamp(look.pitch + (ev.clientY - drag.y) * 0.16 * k, -40, 30);
    drag.x = ev.clientX; drag.y = ev.clientY;
  });
  const endDrag = (ev) => { if (drag && ev.pointerId === drag.id) drag = null; };
  on(canvas, 'pointerup', endDrag);
  on(canvas, 'pointercancel', endDrag);
  on(canvas, 'wheel', (ev) => {
    if (!active || view !== 'bridge') return;
    look.fov = clamp(look.fov * Math.exp(ev.deltaY * 0.0012), 10, 70);
    ev.preventDefault();
  }, { passive: false });
  on(canvas, 'dblclick', () => {
    if (!active || view !== 'bridge') return;
    look.yaw = 0; look.pitch = -1.5; look.fov = 48;
  });

  /* ── Setup panel ───────────────────────────────────────────────────── */

  const selects = { ship: $('ship'), density: $('density'), visibility: $('visibility'), sea: $('sea'), drill: $('drill') };
  const scenarioButtons = [...document.querySelectorAll('[data-voy-scenario]')];

  function persist() {
    if (prefs) prefs.voyage = { ...settings };
    savePrefs?.();
  }

  // The drill cases, labelled with what own ship meets in each.
  if (selects.drill && !selects.drill.options.length) {
    for (const n of IMAZU_CASE_NUMBERS) selects.drill.add(new Option(imazuLabel(n), String(n)));
  }

  function updateSetupUi() {
    for (const btn of scenarioButtons) btn.setAttribute('aria-checked', String(btn.dataset.voyScenario === settings.scenario));
    const drillField = $('drill-field');
    if (drillField) drillField.hidden = settings.scenario !== 'imazu';
    for (const [key, el] of Object.entries(selects)) if (el && el.value !== String(settings[key])) el.value = String(settings[key]);
    const sc = SCENARIOS[settings.scenario];
    hudText('brief', sc.brief);
    const drillPending = settings.scenario === 'imazu' && session?.drill !== settings.drill;
    const pending = session && (session.scenario.id !== settings.scenario || session.ownKey !== settings.ship
      || session.density !== settings.density || drillPending);
    if (startButton) startButton.textContent = !session ? 'Start voyage' : pending ? 'Start with these settings' : 'Restart voyage';
    hudText('objective', session ? session.scenario.objective : sc.objective);
  }

  for (const btn of scenarioButtons) {
    on(btn, 'click', () => {
      settings.scenario = btn.dataset.voyScenario;
      persist();
      updateSetupUi();
    });
  }
  for (const [key, el] of Object.entries(selects)) {
    on(el, 'change', () => {
      settings[key] = key === 'drill' ? imazuCaseNumber(el.value) : el.value;
      persist();
      if (key === 'visibility' || key === 'sea') {
        applyConditions();
        if (key === 'visibility' && session) log(`Visibility now ${VISIBILITY[settings.visibility].label.toLowerCase()}.`);
      }
      updateSetupUi();
    });
  }
  const restart = (seed) => {
    startSession(seed);
    document.activeElement?.blur?.();
  };
  on(startButton, 'click', () => restart());
  on($('again'), 'click', () => restart(session?.seed));
  on($('fresh'), 'click', () => restart());
  on($('resume'), 'click', () => {
    if (!session || session.result?.kind !== 'success') return;
    session.result = null;
    hideDebrief();
    document.activeElement?.blur?.();
  });

  /* ── Mode switching ────────────────────────────────────────────────── */

  function setActive(next) {
    if (next === active) return;
    active = next;
    root.visible = next;
    hud.hidden = !next;
    if (next) {
      savedTargetVisible = scene.targetAnchor.visible;
      scene.vesselAnchor.visible = false;
      scene.targetAnchor.visible = false;
      scene.setRangeProfile('voyage');
      if (!session) restart();
      else { applyConditions(); applyView(); }
    } else {
      drag = null;
      setImmersive(false);
      scene.vesselAnchor.visible = true;
      scene.targetAnchor.visible = savedTargetVisible;
      scene.setControlsDriven(true);
      scene.setRangeProfile('default');
      scene.setSeaState(1);
      camera.fov = DEFAULT_FOV;
      camera.updateProjectionMatrix();
      scene.resetCamera();
    }
  }

  on(bus, 'mode:change', (event) => setActive(event.detail.mode === 'voyage'));
  on(bus, 'camera:reset', () => {
    if (!active) return;
    look.yaw = 0; look.pitch = -1.5; look.fov = 48;
    applyView();
  });

  updateSetupUi();
  setActive(document.documentElement.dataset.mode === 'voyage');

  return {
    pending: false,
    get session() { return session; },
    get view() { return view; },
    get settings() { return { ...settings }; },
    start: (opts = {}) => {
      Object.assign(settings, sanitiseVoyagePrefs({ ...settings, ...opts }));
      restart(opts.seed);
      return session;
    },
    command: run,
    setView(name) { if (VIEWS.includes(name)) { view = name; applyView(); } },
    select(id) { selectedId = id; updatePanel(true); },
    assess: () => (session ? assessAll().list : []),
    /** Encounter debrief rows so far, closest passing first. */
    encounters: () => (session ? summariseEncounters(session.encounters) : []),
    /** The mean of the encounter scores so far. */
    score: () => scoreSummary(session ? summariseEncounters(session.encounters) : []),
    /** Advances the simulation by `seconds` at once (tests). */
    advance(seconds) {
      if (!session) return;
      for (let t = 0; t < seconds && !session.result; t += STEP) stepOnce(STEP);
    },
    dispose() {
      setActive(false);
      unFrame();
      events.abort();
      endSession();
      world?.dispose();
      root.removeFromParent();
      towLines.geometry.dispose(); towLines.material.dispose();
      domainRing.geometry.dispose(); domainRing.material.dispose();
      glowTexture.dispose(); wakeTexture.dispose(); wakeGeo.dispose();
      shapeMat.dispose(); Object.values(shapeGeo).forEach((g) => g.dispose());
      materials.dispose();
    }
  };
}
