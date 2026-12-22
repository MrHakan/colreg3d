import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from '../vendor/three/three.module.min.js';
import { STARBOARD_X } from '../js/navigation.js';
import {
  KN, SHIP_TYPES, OWN_SHIPS, STATUSES, SCENARIOS, SCENARIO_IDS, mulberry32, makeShipSpec, colregEntryId,
  mountLights, lightRangeNm, parseCharacter, characterOn, createOwnShip, stepOwnShip, assessTarget,
  rudderRate, PIVOT_AHEAD, handlingOf, engineReversing, underKeel, overGround, LEEWAY, SQUAT_K, NM, STRAIT,
  createTraffic, entity, shipsCollide, groundingPoints, closestApproach, distance, bankProximity, hullClearance,
  BANK_SUCTION, BANK_SHEER, imazuTelegraph, telegraphEntry, uniqueShipName
} from '../js/sim-core.js';
import {
  createEncounterLog, noteOrders, trackEncounters, summariseEncounters, recordCollision, overtakingView,
  scoreSummary, SCORE_WEIGHTS
} from '../js/debrief.js';
import { DOMAIN_SHAPE, safeDistance, domainRange, domainOutline, domainWhere } from '../js/domain.js';
import { IMAZU_TABLE, IMAZU_CASE_COUNT, IMAZU_SAFE, IMAZU_ARRIVE, IMAZU_PAST, imazuLayout, imazuSituations, imazuLabel } from '../js/imazu.js';
import { buildShip, createShipMaterials, DESIGN_TYPES } from '../js/ship-models.js';
import { buildWorld } from '../js/sim-world.js';
import { sanitiseVoyagePrefs, formatClock, VOYAGE_DEFAULTS, VISIBILITY, responsibilityText, roleBadge } from '../js/voyage.js';
import { VOYAGE_CHOICES, loadPreferences } from '../js/storage.js';

const doc = JSON.parse(readFileSync(new URL('../data/colreg-rules.json', import.meta.url)));
const entries = new Map(doc.entries.map((entry) => [entry.id, entry]));
const materials = createShipMaterials(THREE);

/** Statuses each kind of vessel is given by the traffic generator. */
const STATUSES_FOR = {
  container: ['underway', 'anchored', 'moored', 'ram', 'nuc'], tanker: ['underway', 'cbd', 'anchored', 'nuc'],
  bulk: ['underway', 'anchored'], lng: ['underway', 'cbd'], coaster: ['underway', 'anchored', 'moored'],
  cruise: ['underway', 'anchored'], ferry: ['underway', 'moored'], tug: ['underway', 'towing'], barge: ['towed'],
  trawler: ['trawling', 'fishing', 'underway'], sailboat: ['sailing'], motorboat: ['underway'], pilot: ['pilot']
};

test('every vessel type has a 3D design, and every status maps to a rule-database entry', () => {
  assert.deepEqual([...DESIGN_TYPES].sort(), Object.keys(SHIP_TYPES).sort());
  const rng = mulberry32(3);
  for (const [type, statuses] of Object.entries(STATUSES_FOR)) {
    for (const L of SHIP_TYPES[type].L) {
      const spec = makeShipSpec(type, rng, { L });
      for (const status of statuses) {
        assert.ok(STATUSES[status], status);
        const id = colregEntryId(spec, status);
        if (status === 'moored') { assert.equal(id, null); continue; }
        assert.ok(entries.has(id), `${type} ${L} m ${status} → ${id}`);
      }
    }
  }
  assert.equal(colregEntryId(makeShipSpec('motorboat', rng, { L: 10 }), 'underway'), 'power-under-12m');
  assert.equal(colregEntryId(makeShipSpec('container', rng, { L: 200 }), 'anchored'), 'anchored-50m-and-over');
});

test('lights land on Annex I positions for every design, size and status', () => {
  const rng = mulberry32(7);
  for (const type of DESIGN_TYPES) {
    for (const L of SHIP_TYPES[type].L) {
      const spec = makeShipSpec(type, rng, { L });
      const ship = buildShip(THREE, spec, materials);
      ship.group.traverse((node) => {
        if (node.isMesh) assert.ok(node.geometry.attributes.position.array.every(Number.isFinite), `${type} geometry`);
      });
      const fb = spec.D - spec.T;
      for (const status of STATUSES_FOR[type]) {
        const entry = entries.get(colregEntryId(spec, status));
        if (!entry) continue;
        const where = `${type} ${L} m ${status}`;
        const lights = mountLights(entry, ship.mounts);
        assert.equal(lights.length, entry.lights.length, where);
        for (const light of lights) assert.ok(light.pos.length === 3 && light.pos.every(Number.isFinite), `${where} ${light.id}`);
        const get = (id) => lights.find((light) => light.id === id);
        const fwd = get('masthead-fwd'), aft = get('masthead-aft'), stbd = get('sidelight-stbd'), port = get('sidelight-port');
        if (stbd) {
          assert.equal(Math.sign(stbd.pos[0]), Math.sign(STARBOARD_X), `${where}: green sidelight on the starboard side`);
          assert.equal(Math.sign(port.pos[0]), -Math.sign(STARBOARD_X), `${where}: red sidelight on the port side`);
        }
        if (fwd && aft && L >= 50) {
          assert.ok(aft.pos[1] - fwd.pos[1] >= 4.5, `${where}: aft masthead 4.5 m above the forward one (Annex I 2(a)(ii))`);
          assert.ok(fwd.pos[2] - aft.pos[2] >= Math.min(L / 2, 100) - 0.5, `${where}: masthead separation (Annex I 3(a))`);
          assert.ok(L / 2 - fwd.pos[2] <= L / 4 + 0.5, `${where}: forward masthead in the forward quarter (Annex I 3(a))`);
        }
        if (fwd && L >= 20) {
          assert.ok(fwd.pos[1] - fb >= Math.min(Math.max(spec.B, 6), 12) - 0.3, `${where}: masthead height (Annex I 2(a)(i))`);
        }
        if (fwd && stbd) {
          assert.ok(stbd.pos[1] - fb <= 0.75 * (fwd.pos[1] - fb) + 0.05, `${where}: sidelights below ¾ of the masthead (Annex I 2(g))`);
        }
        const stack = lights.filter((light) => light.arc >= 360 && !/anchor/.test(light.id));
        for (let i = 1; i < stack.length; i++) assert.ok(stack[i].pos[1] < stack[i - 1].pos[1], `${where}: all-round lights stack top-down`);
        const stern = get('sternlight');
        if (stern) assert.ok(stern.pos[2] < 0, `${where}: sternlight aft`);
      }
      ship.dispose();
    }
  }
});

test('large ships keep the SOLAS V/22 view of the sea ahead clear of cargo', () => {
  const rng = mulberry32(11);
  for (const type of ['container', 'tanker', 'bulk', 'lng', 'cruise', 'ferry']) {
    for (const L of SHIP_TYPES[type].L) {
      const spec = makeShipSpec(type, rng, { L });
      const ship = buildShip(THREE, spec, materials);
      ship.group.updateMatrixWorld(true);
      const eye = new THREE.Vector3().fromArray(ship.mounts.eye);
      const ahead = spec.L / 2 + Math.min(2 * spec.L, 500);
      let blocked = 0;
      for (let k = -8; k <= 8; k++) {
        const target = new THREE.Vector3(Math.tan((k * 1.25 * Math.PI) / 180) * (ahead - eye.z), 0, ahead);
        const direction = target.clone().sub(eye);
        const far = direction.length();
        const ray = new THREE.Raycaster(eye, direction.normalize(), 0.3, far - 1);
        if (ray.intersectObjects(ship.group.children, false).some((hit) => hit.object.userData.bucket !== 'glass')) blocked++;
      }
      // Masts and cargo cranes may hide narrow blind sectors (V/22.1.3 allows
      // up to 10° each); a tier of containers or a tank dome would hide the
      // whole 20° sector.
      assert.ok(blocked <= 4, `${type} ${L} m: ${blocked} of 17 sightlines blocked`);
      ship.dispose();
    }
  }
});

test('Rule 22 ranges and chart light characters', () => {
  assert.equal(lightRangeNm('masthead-fwd', 200), 6);
  assert.equal(lightRangeNm('sidelight-stbd', 200), 3);
  assert.equal(lightRangeNm('masthead-fwd', 30), 5);
  assert.equal(lightRangeNm('sidelight-port', 30), 2);
  assert.equal(lightRangeNm('masthead-fwd', 15), 3);
  assert.equal(lightRangeNm('masthead-fwd', 10), 2);
  assert.equal(lightRangeNm('sidelight-stbd', 10), 1);
  assert.equal(lightRangeNm('sternlight', 10), 2);
  assert.equal(lightRangeNm('all-round-1', 100), 3);

  const fl2 = parseCharacter('Fl(2) W 10s');
  assert.equal(fl2.colour, 'white'); assert.equal(fl2.period, 10);
  assert.deepEqual([0.2, 0.8, 1.7, 2.2, 6].map((t) => characterOn(fl2, t)), [true, false, true, false, false]);
  assert.equal(characterOn(fl2, 10.2), true);
  const iso = parseCharacter('Iso G 4s');
  assert.equal(iso.colour, 'green');
  assert.deepEqual([0.5, 1.9, 2.1, 3.9].map((t) => characterOn(iso, t)), [true, true, false, false]);
  const oc = parseCharacter('Oc R 6s');
  assert.deepEqual([1, 4.4, 4.6, 5.9].map((t) => characterOn(oc, t)), [true, true, false, false]);
  const fixed = parseCharacter('F R');
  assert.ok([0, 3.3, 1e6].every((t) => characterOn(fixed, t)));
  assert.equal(parseCharacter('LFl W 10s').period, 10);
  assert.equal(parseCharacter('Q').period, 1);
  assert.equal(parseCharacter('VQ(3) 5s').period, 5);
  assert.throws(() => parseCharacter('Mo(A) 8s'), SyntaxError);
});

test('own-ship model: big ships carry their way, rudder needs flow, thrusters work at rest', () => {
  const spec = makeShipSpec('container', mulberry32(1), { L: 220 });
  const own = createOwnShip(spec, { e: 0, n: 0, heading: 0, telegraph: 0 });
  own.telegraph = 4;
  for (let t = 0; t < 120; t += 0.25) stepOwnShip(own, 0.25);
  const after2min = own.speed / KN;
  assert.ok(after2min > 3 && after2min < spec.maxSpeedKn * 0.9, `accelerates gradually (${after2min.toFixed(1)} kn)`);
  for (let t = 0; t < 900; t += 0.25) stepOwnShip(own, 0.25);
  assert.ok(Math.abs(own.speed / KN - spec.maxSpeedKn) < 0.5);
  assert.ok(Math.abs(own.heading) < 1e-6 || Math.abs(own.heading - 360) < 1e-6, 'holds her head with the rudder amidships');

  own.rudder = 35;
  for (let t = 0; t < 30; t += 0.25) stepOwnShip(own, 0.25);
  assert.ok(own.heading > 10 && own.heading < 180, `starboard rudder turns her to starboard (${own.heading.toFixed(0)}°)`);
  own.rudder = 0; own.telegraph = 0;
  const n0 = own.n;
  for (let t = 0; t < 300; t += 0.25) stepOwnShip(own, 0.25);
  assert.ok(own.speed > 0.5 * KN, 'still carrying way five minutes after stopping engines');
  assert.ok(Math.hypot(own.e, own.n - n0) > 500);

  const tug = createOwnShip(makeShipSpec('tug', mulberry32(2), { L: 32 }), { e: 0, n: 0, heading: 90, telegraph: 0 });
  tug.rudder = 35;
  for (let t = 0; t < 20; t += 0.25) stepOwnShip(tug, 0.25);
  assert.ok(Math.abs(tug.heading - 90) < 0.5, 'no steerage way, no turn');
  tug.thruster = -1;
  for (let t = 0; t < 20; t += 0.25) stepOwnShip(tug, 0.25);
  assert.ok(tug.heading < 85, 'bow thruster to port swings her head to port at rest');
});

test('own-ship model: the steering gear slews to the helm order within the SOLAS time', () => {
  for (const [type, L] of [['container', 220], ['ferry', 140], ['coaster', 90], ['tug', 32]]) {
    const own = createOwnShip(makeShipSpec(type, mulberry32(3), { L }), { e: 0, n: 0, heading: 0, telegraph: 3 });
    own.helm = 35;
    for (let t = 0; t < 2; t += 0.25) stepOwnShip(own, 0.25);
    assert.ok(own.rudder > 0 && own.rudder < 35, `${type}: the rudder is still moving after 2 s (${own.rudder.toFixed(1)}°)`);
    assert.ok(Math.abs(own.rudder - rudderRate(L) * 2) < 1e-9, `${type}: moves at the gear's slew rate`);
    for (let t = 0; t < 30; t += 0.25) stepOwnShip(own, 0.25);
    assert.equal(own.rudder, 35, `${type}: reaches hard over and stops there`);
    own.helm = -30;
    let t = 0;
    while (own.rudder > -30 && t < 60) { stepOwnShip(own, 0.25); t += 0.25; }
    assert.ok(t <= 28, `${type}: 35° to 30° the other side in ${t} s (SOLAS: 28 s)`);
  }
  // Without a helm order, the rudder angle is set directly (tests, AI).
  const free = createOwnShip(makeShipSpec('container', mulberry32(1), { L: 220 }), { e: 0, n: 0, heading: 0, telegraph: 4 });
  free.rudder = 20;
  stepOwnShip(free, 0.25);
  assert.equal(free.rudder, 20);
});

test('own-ship model: a turning ship pivots forward of amidships and her stern swings out', () => {
  const RAD = Math.PI / 180;
  const spec = makeShipSpec('container', mulberry32(1), { L: 220 });
  const own = createOwnShip(spec, { e: 0, n: 0, heading: 0, telegraph: 4 });
  own.speed = spec.maxSpeedKn * KN;
  own.helm = 35;
  for (let t = 0; t < 60; t += 0.25) stepOwnShip(own, 0.25);
  assert.ok(own.rot > 0.3, `established in a starboard turn (${own.rot.toFixed(2)}°/s)`);
  // Transverse velocity (to starboard) of points along the centreline.
  const at = (s, x) => {
    const h = s.heading * RAD;
    return [s.e + Math.sin(h) * x, s.n + Math.cos(h) * x];
  };
  const transverse = (x) => {
    const a = { ...own };
    const p0 = at(a, x);
    stepOwnShip(a, 0.25);
    const p1 = at(a, x);
    const h = ((own.heading + a.heading) / 2) * RAD;
    return ((p1[0] - p0[0]) * Math.cos(h) - (p1[1] - p0[1]) * Math.sin(h)) / 0.25;
  };
  const pivot = transverse(PIVOT_AHEAD * spec.L);
  const stern = transverse(-0.46 * spec.L);
  const bow = transverse(0.46 * spec.L);
  assert.ok(Math.abs(pivot) < 0.05, `the pivot point barely moves sideways (${pivot.toFixed(3)} m/s)`);
  assert.ok(stern < -1, `the stern swings to port in a starboard turn (${stern.toFixed(2)} m/s)`);
  assert.ok(bow > 0 && bow < -stern, 'the bow swings in, less than the stern swings out');

  // Going astern the pivot moves aft; stopped, a thruster turn has no sway.
  const tug = createOwnShip(makeShipSpec('tug', mulberry32(2), { L: 32 }), { e: 0, n: 0, heading: 90, telegraph: 0 });
  tug.thruster = 1;
  for (let t = 0; t < 10; t += 0.25) stepOwnShip(tug, 0.25);
  tug.thruster = 0;
  const e0 = tug.e, n0 = tug.n;
  stepOwnShip(tug, 0.25);
  assert.ok(Math.hypot(tug.e - e0, tug.n - n0) < 1e-6, 'no sway without way on');
});

/** Own ship of a type as the simulator builds her, running at full sea speed. */
const atFullSpeed = (type, L, heading = 0) => {
  const spec = makeShipSpec(type, mulberry32(1), { L });
  const own = createOwnShip(spec, { e: 0, n: 0, heading, telegraph: 4 });
  own.speed = spec.maxSpeedKn * KN;
  return own;
};
const run = (own, seconds, dt = 0.25) => { for (let t = 0; t < seconds; t += dt) stepOwnShip(own, dt); return own; };

test('own-ship model: crash stops, engine reversal and prop walk match trial figures', () => {
  const trials = { container: [220, 8, 20], ferry: [140, 5, 6], coaster: [95, 6, 10], tug: [32, 3, 3] };
  for (const [type, [L, stopL, reversal]] of Object.entries(trials)) {
    const own = atFullSpeed(type, L);
    assert.equal(own.handling.reversal, reversal);
    own.telegraph = -3;
    let t = 0, firstAstern = null, firstIdle = null, reach = 0;
    while (own.speed > 0 && t < 3600) {
      const e0 = own.e, n0 = own.n;
      stepOwnShip(own, 0.25); t += 0.25;
      reach += Math.hypot(own.e - e0, own.n - n0);
      if (firstIdle === null && own.engine === 0) firstIdle = t;
      if (firstAstern === null && own.engine < 0) firstAstern = t;
      if (firstAstern === null) assert.ok(engineReversing(own), `${type}: shows the engine reversing until it runs astern`);
    }
    assert.ok(own.speed <= 0 && t < 3600, `${type}: comes to a stop in the water`);
    // The engine idles for the reversal time once it has run down, then goes astern.
    const idle = firstAstern - firstIdle;
    assert.ok(idle >= reversal && idle <= reversal + 0.5, `${type}: idles ${idle} s before astern (model ${reversal} s)`);
    const crash = reach / L;    // track reach to the first zero speed through the water
    assert.ok(Math.abs(crash - stopL) <= stopL * 0.2, `${type}: crash stop in ${crash.toFixed(1)} L (model ${stopL} L)`);
    const swing = own.heading > 180 ? own.heading - 360 : own.heading;
    if (own.handling.twin) assert.ok(Math.abs(swing) < 0.5, `${type}: twin screws stop straight (${swing.toFixed(1)}°)`);
    else assert.ok(swing > 1 && swing < 90, `${type}: a right-hand screw cants the bow to starboard going astern (${swing.toFixed(1)}°)`);

    // Stopping the engine instead carries her much further.
    const free = atFullSpeed(type, L);
    free.telegraph = 0;
    t = 0;
    while (free.speed > 0.5 * KN && t < 7200) { stepOwnShip(free, 0.25); t += 0.25; }
    assert.ok(Math.hypot(free.e, free.n) / L > crash * 1.5, `${type}: STOP carries her further than a crash stop`);
    assert.ok(t < 7200, `${type}: a free stop also ends`);
  }

  // Back to ahead after a stop needs no reversal: the engine was never turned.
  const own = atFullSpeed('container', 220);
  own.telegraph = 0; run(own, 30);
  assert.equal(own.engine, 0);
  own.telegraph = 2; run(own, 2);
  assert.ok(own.engine > 0, 'restarts ahead at once');
  // A ship long stopped can go astern at once too.
  own.telegraph = 0; run(own, 60);
  own.telegraph = -1; run(own, 2);
  assert.ok(own.engine < 0, 'starts astern at once after a long stop');
});

test('own-ship model: turning circles and speed loss match trial figures', () => {
  const trials = { container: [220, 4.3], ferry: [140, 3.6], coaster: [95, 3.8], tug: [32, 2.6] };
  for (const [type, [L, tacticalL]] of Object.entries(trials)) {
    const turn = (side) => {
      const own = atFullSpeed(type, L);
      const v0 = own.speed;
      own.helm = 35 * side;
      let t = 0, tactical = null, slowest = Infinity;
      while (t < 3600 && tactical === null) {
        stepOwnShip(own, 0.25); t += 0.25;
        const turned = side > 0 ? own.heading : 360 - own.heading;
        if (turned > 90 && turned < 270) slowest = Math.min(slowest, own.speed);
        if (turned >= 180 && turned < 270) tactical = Math.abs(own.e) / L;
      }
      return { tactical, loss: slowest / v0 };
    };
    const stbd = turn(1), port = turn(-1);
    assert.ok(Math.abs(stbd.tactical - tacticalL) <= tacticalL * 0.15, `${type}: tactical diameter ${stbd.tactical.toFixed(2)} L (model ${tacticalL} L)`);
    assert.ok(Math.abs(stbd.tactical - port.tactical) <= stbd.tactical * 0.15, `${type}: turns alike to port and starboard`);
    assert.ok(stbd.loss > 0.65 && stbd.loss < 0.8, `${type}: keeps ${(stbd.loss * 100).toFixed(0)} % of her speed in a hard turn`);
  }

  // Advance and transfer at 90°: hard over from 80 % of sea speed, both ways.
  const at90 = { container: [220, 3.6, 1.8], ferry: [140, 3.0, 1.5], coaster: [95, 3.2, 1.6], tug: [32, 2.2, 1.1] };
  for (const [type, [L, advanceL, transferL]] of Object.entries(at90)) {
    for (const side of [1, -1]) {
      const own = atFullSpeed(type, L);
      own.speed *= 0.8;
      own.helm = 35 * side;
      let t = 0;
      const turned = () => (side > 0 ? own.heading : (360 - own.heading) % 360);
      while (t < 1800 && !(turned() >= 90 && turned() < 270)) { stepOwnShip(own, 0.25); t += 0.25; }
      const advance = own.n / L, transfer = (own.e * side) / L;
      const where = `${type} to ${side > 0 ? 'starboard' : 'port'}`;
      assert.ok(Math.abs(advance - advanceL) <= advanceL * 0.15, `${where}: advance ${advance.toFixed(2)} L (model ${advanceL} L)`);
      assert.ok(Math.abs(transfer - transferL) <= transferL * 0.15, `${where}: transfer ${transfer.toFixed(2)} L (model ${transferL} L)`);
    }
  }
});

test('own-ship model: the screw race steers from rest but not against sternway', () => {
  const ship = () => {
    const own = atFullSpeed('coaster', 95);
    own.helm = 35; own.rudder = 35;
    own.telegraph = 1; own.engine = 0.2; own.engineDir = 1;
    return own;
  };
  // A kick ahead from rest: the race over the rudder swings the bow to starboard.
  const kick = ship();
  kick.speed = 0;
  run(kick, 2);
  assert.ok(kick.rot > 0, `kick ahead at rest turns her to starboard (${kick.rot.toFixed(3)}°/s)`);
  // Backing at 3 kn, the same weak ahead power is beaten by the water from astern.
  const backing = ship();
  backing.speed = -3 * KN;
  run(backing, 2);
  assert.ok(backing.rot < 0, `with sternway starboard helm still swings her to port (${backing.rot.toFixed(3)}°/s)`);
});

test('assessment uses motion over the ground: a ship set onto a stopped vessel is closing', () => {
  const spec = makeShipSpec('container', mulberry32(1), { L: 220 });
  const own = createOwnShip(spec, { e: 0, n: 0, heading: 0, telegraph: 0 });
  own.speed = 0;
  own.drift = [0.5, 0];                            // set east at 0.5 m/s, no way on
  const target = { e: 180, n: 0, heading: 0, speed: 0, status: 'underway', spec };
  const a = assessTarget(own, target);
  assert.equal(a.closing, true, `closing, not "${a.situation}"`);
  assert.ok(a.cpa < 1, `CPA ${a.cpa.toFixed(1)} m`);
  assert.ok(Math.abs(a.tcpa - 360) < 1, `TCPA ${a.tcpa.toFixed(0)} s`);
  const ca = closestApproach(own, target);
  assert.ok(Math.abs(ca.cpa - a.cpa) < 1 && Math.abs(ca.tcpa - a.tcpa) < 1, 'assessment and CPA agree');
  // Going astern towards her: sternway closes the range too.
  own.drift = [0, 0]; own.heading = 270; own.speed = -1;
  const astern = assessTarget(own, target);
  assert.equal(astern.closing, true);
  assert.ok(Math.abs(astern.tcpa - 180) < 1, `TCPA with sternway ${astern.tcpa.toFixed(0)} s`);
});

test('harbour soundings: dredged basin and channel, shelving natural bottom', () => {
  const depth = (e, n) => -SCENARIOS.harbour.seabedAt(e, n);
  assert.equal(depth(-700, 405), 16, 'alongside the berth');
  assert.equal(depth(0, -600), 16, 'in the basin inside the heads');
  assert.equal(depth(0, -800), 18, 'dredged channel just outside the heads');
  assert.ok(depth(600, -800) < 14.5, `outside the channel off the heads ${depth(600, -800).toFixed(1)} m`);
  assert.ok(depth(265, -800) < 18 && depth(265, -800) > depth(600, -800), 'shoaling across the channel edge');
  assert.ok(Math.abs(depth(0, -3600) - 32) < 1.5, `at the fairway buoy ${depth(0, -3600).toFixed(1)} m`);
  assert.ok(depth(0, -6000) <= 40, 'deep water beyond');
  // Along the buoyed channel the soundings never drop below the dredged depth.
  for (let n = -700; n >= -3600; n -= 100) assert.ok(depth(0, n) >= 18 - 1e-9, `channel at n ${n}`);
});

test('own-ship model: current sets her, wind gives leeway, shallow water squats her', () => {
  // Stopped mid-stream in the strait she drifts half a mile south in 30 minutes.
  const spec = makeShipSpec('container', mulberry32(1), { L: 220 });
  const own = createOwnShip(spec, { e: STRAIT.centre(-2000), n: -2000, heading: 0, telegraph: 0 });
  own.speed = 0;
  own.env = { current: SCENARIOS.strait.current };
  run(own, 1800);
  const drift = Math.hypot(own.e - STRAIT.centre(-2000), own.n + 2000) / NM;
  assert.ok(Math.abs(drift - 0.5) < 0.05, `drifts ${drift.toFixed(2)} NM in 30 min`);
  const [set] = overGround(own);
  assert.ok(set > 135 && set < 225, `the current sets her south (${set.toFixed(0)}°)`);
  assert.deepEqual(SCENARIOS.strait.current(STRAIT.centre(0) + STRAIT.halfWidth(0) + 50, 0), [0, 0], 'no current on land');

  // A beam wind of 25 kn makes about half a knot of leeway once she settles.
  const ship = atFullSpeed('container', 220);
  ship.env = { windFrom: 270, windKn: 25 };
  run(ship, 120);
  assert.ok(Math.abs(ship.drift[0] / KN - LEEWAY * 25) < LEEWAY * 25 * 0.15, `leeway ${(ship.drift[0] / KN).toFixed(2)} kn to leeward`);
  const [cog] = overGround(ship);
  assert.ok(cog > 0.5 && cog < 5, `she makes good a course to leeward of her heading (${cog.toFixed(1)}°)`);

  // The CPA follows her over the ground: drifting onto a buoy-like target.
  const drifting = createOwnShip(spec, { e: 0, n: 0, heading: 0, telegraph: 0 });
  drifting.speed = 0; drifting.drift = [1, 0];
  const { cpa, tcpa } = closestApproach(drifting, { e: 1000, n: 0, heading: 90, speed: 0 });
  assert.ok(cpa < 1 && Math.abs(tcpa - 1000) < 1, 'CPA uses the drift');

  // Squat and under-keel clearance over a flat 12 m bottom.
  const flat = (depth) => () => -depth;
  const box = atFullSpeed('container', 220);
  box.speed = 10 * KN;
  const shallow = underKeel(box, flat(12));
  assert.ok(Math.abs(shallow.squat - SQUAT_K * 100) < 1e-9, `squat ${shallow.squat.toFixed(2)} m at 10 kn`);
  assert.ok(shallow.ukc < 1 && shallow.ukc > 0, `UKC ${shallow.ukc.toFixed(2)} m: warn, not yet aground`);
  box.speed = 0;
  assert.ok(underKeel(box, flat(12)).ukc > 2, 'stopped, no squat');
  box.speed = 10 * KN;
  assert.ok(underKeel(box, flat(60)).squat < 1e-9, 'no squat in deep water');
});

test('target assessment applies Rules 13–19 and the Rule 18 hierarchy', () => {
  const spec = makeShipSpec('container', mulberry32(1), { L: 200 });
  const own = { e: 0, n: 0, heading: 0, speed: 12 * KN, spec };
  const at = (bearing, range, heading, kn, status = 'underway') => ({
    e: range * Math.sin((bearing * Math.PI) / 180), n: range * Math.cos((bearing * Math.PI) / 180),
    heading, speed: kn * KN, status, spec
  });
  const crossing = assessTarget(own, at(45, 3000, 270, 12));
  assert.ok(crossing.rule.startsWith('Rule 15')); assert.equal(crossing.ownRole, 'giveway');
  const fromPort = assessTarget(own, at(315, 3000, 90, 12));
  assert.equal(fromPort.ownRole, 'standon');
  const nuc = assessTarget(own, at(315, 3000, 90, 6, 'nuc'));
  assert.equal(nuc.rule, 'Rule 18(a)'); assert.equal(nuc.ownRole, 'giveway');
  const overtakingNuc = assessTarget(own, at(0, 1500, 0, 3, 'nuc'));
  assert.equal(overtakingNuc.rule, 'Rule 13(a)'); assert.equal(overtakingNuc.ownRole, 'giveway');
  const cbd = assessTarget(own, at(315, 3000, 90, 10, 'cbd'));
  assert.equal(cbd.rule, 'Rule 18(d)');
  const anchored = assessTarget(own, at(10, 2000, 200, 0, 'anchored'));
  assert.equal(anchored.rule, 'Rule 30 / Rule 8'); assert.equal(anchored.targetRole, 'none');
  const headOn = assessTarget(own, at(0, 4000, 180, 12));
  assert.equal(headOn.rule, 'Rule 14(a)');

  const fog = { visualRange: VISIBILITY.fog.visual, riskCpa: 926 };
  const unseen = assessTarget(own, at(315, 3000, 90, 12), fog);
  assert.equal(unseen.rule, 'Rule 19'); assert.equal(unseen.ownRole, 'giveway');
  assert.match(unseen.action, /avoid an alteration of course to port/);
  const astern = assessTarget(own, at(160, 3000, 340, 18), fog);
  assert.equal(astern.rule, 'Rule 19'); assert.match(astern.action, /towards her/);
  const opening = assessTarget(own, at(90, 3000, 90, 12), fog);
  assert.equal(opening.ownRole, 'none');
  assert.notEqual(assessTarget(own, at(315, 400, 90, 12), fog).rule, 'Rule 19', 'in sight inside the visual range');
});

test('scenarios start own ship afloat with room around her', () => {
  for (const id of SCENARIO_IDS) {
    const scenario = SCENARIOS[id];
    for (const [key, choice] of Object.entries(OWN_SHIPS)) {
      const spec = makeShipSpec(choice.type, mulberry32(5), { L: choice.L });
      const own = createOwnShip(spec, scenario.start(spec));
      assert.deepEqual(groundingPoints(own, scenario.isLand), [], `${id}/${key} starts afloat`);
      const depthAt = (e, n) => (scenario.seabedAt ?? scenario.heightAt).call(scenario, e, n);
      assert.ok(underKeel(own, depthAt).ukc > 2, `${id}/${key} starts with water under her keel`);
      assert.equal(scenario.done(own), false);
      assert.ok(scenario.progress(own) < 0.05);
      const traffic = createTraffic(scenario, { seed: 4, density: 'heavy', own });
      for (const ship of traffic.ships) {
        assert.equal(shipsCollide(own, ship), false, `${id}/${key}: ${ship.spec.name} placed on top of own ship`);
      }
    }
  }
});

test('traffic keeps clear of itself and the land, and gives way to own ship', () => {
  for (const id of SCENARIO_IDS) {
    const scenario = SCENARIOS[id];
    for (const seed of [1, 2]) {
      const spec = makeShipSpec('container', mulberry32(seed), { L: 220 });
      const own = createOwnShip(spec, scenario.start(spec));
      own.speed = 0; own.telegraph = 0;          // a stationary own ship tests only the traffic
      own.e += 20000;                            // …and keeps her out of its way
      const traffic = createTraffic(scenario, { seed, density: 'heavy', own });
      for (let t = 0; t < 900; t += 0.5) {
        traffic.step(0.5, own);
        const ships = traffic.ships.filter((ship) => ship.mode !== 'moored');
        for (const ship of ships) {
          assert.ok(Number.isFinite(ship.e) && Number.isFinite(ship.n) && Number.isFinite(ship.heading), `${id}/${seed} ${ship.spec.name} NaN`);
          if (ship.mode === 'route' && ship.speed > 0.5) {
            assert.deepEqual(groundingPoints(ship, scenario.isLand), [], `${id}/${seed} ${ship.spec.name} aground at ${t} s`);
          }
        }
        for (let i = 0; i < ships.length; i++) {
          for (let j = i + 1; j < ships.length; j++) {
            const a = ships[i], b = ships[j];
            if (a.towedBy === b.id || b.towedBy === a.id || a.tow?.barge === b.id || b.tow?.barge === a.id) continue;
            assert.equal(shipsCollide(a, b), false, `${id}/${seed}: ${a.spec.name} and ${b.spec.name} collide at ${t} s`);
          }
        }
      }
    }
  }

  // Own ship on a steady course in open water: vessels crossing from her port
  // side must keep out of her way (Rule 15) rather than wait for the last moment.
  const scenario = SCENARIOS.open;
  const closest = [];
  for (let seed = 1; seed <= 8; seed++) {
    const spec = makeShipSpec('container', mulberry32(seed), { L: 220 });
    const own = createOwnShip(spec, scenario.start(spec));
    const traffic = createTraffic(scenario, { seed, density: 'moderate', own });
    const seen = new Map();
    for (let t = 0; t < 1800; t += 0.5) {
      stepOwnShip(own, 0.5); traffic.step(0.5, own);
      for (const ship of traffic.ships) {
        if (ship.mode !== 'route' || ship.towedBy || ship.tow) continue;
        let record = seen.get(ship.id);
        if (!record) { record = { min: Infinity, rule: null }; seen.set(ship.id, record); }
        const { cpa, tcpa } = closestApproach(own, ship);
        if (!record.rule && tcpa > 0 && tcpa < 900 && cpa < 1500) {
          const verdict = assessTarget(own, ship);
          record.rule = verdict.ownRole === 'standon' && verdict.rule.startsWith('Rule 15') ? 'crossing' : 'other';
        }
        record.min = Math.min(record.min, distance(own, ship));
      }
    }
    for (const record of seen.values()) if (record.rule === 'crossing') closest.push(record.min);
  }
  assert.ok(closest.length >= 5, `only ${closest.length} crossing encounters`);
  assert.ok(Math.min(...closest) > 400, `give-way vessels passed own ship at ${Math.round(Math.min(...closest))} m`);
});

test('a helmed vessel: the traffic gives way to her by the rules, as to own ship', () => {
  // No own ship in the step (an instructor's world): another trainee's ship, helmed from outside, steers
  // 000° at sea, and the traffic is kept up around her.
  const scenario = SCENARIOS.open;
  const closest = [];
  for (let seed = 1; seed <= 8; seed++) {
    const spec = makeShipSpec('container', mulberry32(seed), { L: 220 });
    const own = createOwnShip(spec, scenario.start(spec));
    const traffic = createTraffic(scenario, { seed, density: 'moderate', own });
    // Added as a caller would: no `alive` of her own.
    const helmed = Object.assign(createOwnShip(makeShipSpec('container', mulberry32(seed + 50), { L: 220 }), scenario.start(spec)),
      { mode: 'helmed', status: 'underway' });
    helmed.spec.name = 'Trainee Two';
    traffic.add(helmed);
    assert.equal(helmed.spec.name, 'Trainee Two', 'she keeps the name she was given');
    assert.equal(traffic.byId(helmed.id), helmed);
    const seen = new Map();
    for (let t = 0; t < 1800; t += 0.5) {
      stepOwnShip(helmed, 0.5);
      const before = [helmed.e, helmed.n, helmed.heading, helmed.speed, helmed.rudder, helmed.telegraph];
      traffic.step(0.5, null);
      assert.deepEqual([helmed.e, helmed.n, helmed.heading, helmed.speed, helmed.rudder, helmed.telegraph], before, 'the traffic does not move her');
      assert.ok(traffic.ships.includes(helmed), `she is never retired (${t} s)`);
      for (const ship of traffic.ships) {
        if (ship === helmed || ship.mode !== 'route' || ship.towedBy || ship.tow) continue;
        let record = seen.get(ship.id);
        if (!record) { record = { min: Infinity, rule: null }; seen.set(ship.id, record); }
        const { cpa, tcpa } = closestApproach(helmed, ship);
        if (!record.rule && tcpa > 0 && tcpa < 900 && cpa < 1500) {
          const verdict = assessTarget(helmed, ship);
          record.rule = verdict.ownRole === 'standon' && verdict.rule.startsWith('Rule 15') ? 'crossing' : 'other';
        }
        record.min = Math.min(record.min, distance(helmed, ship));
      }
    }
    for (const record of seen.values()) if (record.rule === 'crossing') closest.push(record.min);
  }
  assert.ok(closest.length >= 5, `only ${closest.length} crossing encounters`);
  assert.ok(Math.min(...closest) > 400, `give-way vessels passed the helmed vessel at ${Math.round(Math.min(...closest))} m`);
});

test('a ferry on her timetable stays on her crossing, however far off or past; other traffic is retired', () => {
  const scenario = SCENARIOS.strait;
  const spec = makeShipSpec('container', mulberry32(3), { L: 220 });
  const own = createOwnShip(spec, scenario.start(spec));
  const traffic = createTraffic(scenario, { seed: 3, density: 'heavy', own });
  const ferries = traffic.ships.filter((s) => s.scheduled);
  assert.equal(ferries.length, scenario.ferryCrossings.length);
  assert.ok(ferries.every((s) => s.ferry && s.loop === 'pingpong'));
  const crossed = new Map(ferries.map((s) => [s.id, new Set()]));
  // Own ship 40 km off, then back where she was.
  const home = own.n, others = traffic.ships.filter((s) => s.mode === 'route' && !s.scheduled).map((s) => s.id);
  own.n -= 40000;
  traffic.step(0.5, own);
  assert.ok(others.length > 5 && others.every((id) => !traffic.byId(id)), 'the rest of the traffic is done with her');
  for (let t = 0; t < 1800; t += 0.5) {
    traffic.step(0.5, own);
    for (const s of ferries) if (s.speed > 1) crossed.get(s.id).add(Math.sign(Math.sin(s.heading * Math.PI / 180)));
  }
  for (const s of ferries) {
    assert.equal(traffic.byId(s.id), s, `${s.spec.name} is still there`);
    assert.equal(crossed.get(s.id).size, 2, `${s.spec.name} went over and back`);
  }
  own.n = home;
  traffic.step(0.5, own);
  assert.ok(ferries.every((s) => traffic.ships.includes(s)));
});

test('a ferry comes to her terminal at a crawl, swings there and leaves with her bow on the crossing', () => {
  const scenario = SCENARIOS.strait;
  const spec = makeShipSpec('container', mulberry32(3), { L: 220 });
  const own = createOwnShip(spec, scenario.start(spec));
  const traffic = createTraffic(scenario, { seed: 3, density: 'heavy', own });
  const ferries = traffic.ships.filter((s) => s.scheduled);
  const last = new Map(ferries.map((s) => [s.id, { route: s.route, committed: s.committed }]));
  let turns = 0, starts = 0;
  for (let t = 0; t < 2400; t += 0.5) {
    traffic.step(0.5, own);
    for (const s of ferries) {
      const was = last.get(s.id);
      if (s.route !== was.route) { turns++; assert.ok(s.speed < 3 * KN, `at her terminal with ${(s.speed / KN).toFixed(1)} kn`); }
      if (s.committed && !was.committed && turns) {
        starts++;
        const [e, n] = s.route[s.wp];
        const off = Math.abs(((Math.atan2(e - s.e, n - s.n) * 180 / Math.PI - s.heading + 540) % 360) - 180);
        assert.ok(off < 10, `leaves ${off.toFixed(0)}° off the crossing`);
      }
      if (scenario.isLand) assert.ok(!scenario.isLand(s.e, s.n), 'afloat');
      last.set(s.id, { route: s.route, committed: s.committed });
    }
  }
  assert.ok(turns >= 4 && starts >= 3, `${turns} arrivals, ${starts} departures`);
});

test('a helmed vessel keeps the traffic around her; removed, she is gone and it carries on', () => {
  const scenario = SCENARIOS.open;
  const spec = makeShipSpec('container', mulberry32(3), { L: 220 });
  const own = createOwnShip(spec, scenario.start(spec));
  const traffic = createTraffic(scenario, { seed: 3, density: 'moderate', own });
  const helmed = Object.assign(createOwnShip(makeShipSpec('container', mulberry32(9), { L: 220 }), { ...scenario.start(spec), e: 3000 }),
    { mode: 'helmed', status: 'underway' });
  traffic.add(helmed);
  // Own ship leaves at once (40 km off): the vessels around the helmed one stay.
  const home = own.e;
  own.e += 40000;
  const near = traffic.ships.filter((s) => s !== helmed && s.mode === 'route' && distance(s, helmed) < 8000).map((s) => s.id);
  assert.ok(near.length >= 1, 'some traffic starts near her');
  for (let t = 0; t < 30; t += 0.5) traffic.step(0.5, own);
  for (const id of near) assert.ok(traffic.byId(id), `vessel ${id} near her is kept`);
  // Own ship back; the helmed vessel goes while a vessel is giving way to her.
  own.e = home;
  let giving = null;
  for (let t = 0; t < 1800 && !giving; t += 0.5) {
    stepOwnShip(own, 0.5); stepOwnShip(helmed, 0.5); traffic.step(0.5, own);
    giving = traffic.ships.find((s) => s.avoid?.of === helmed.id && s.avoid.until > traffic.time) ?? null;
  }
  assert.ok(giving, 'a vessel gives way to her');
  assert.equal(traffic.remove(helmed.id), true);
  assert.equal(traffic.remove(helmed.id), false);
  assert.equal(traffic.byId(helmed.id), undefined);
  assert.ok(!traffic.ships.includes(helmed));
  assert.equal(giving.avoid, null, 'her manoeuvre for the removed vessel ends');
  for (let t = 0; t < 30; t += 0.5) { stepOwnShip(own, 0.5); traffic.step(0.5, own); }
  assert.ok(traffic.ships.length > 0 && traffic.ships.every((s) => Number.isFinite(s.e) && Number.isFinite(s.n)));
});

test('a tow goes with her tug, and a tug whose tow is removed is under way again', () => {
  const scenario = SCENARIOS.strait;
  const start = (seed) => {
    const spec = makeShipSpec('container', mulberry32(seed), { L: 220 });
    const own = createOwnShip(spec, scenario.start(spec));
    const traffic = createTraffic(scenario, { seed, density: 'heavy', own });
    const tug = traffic.ships.find((s) => s.tow);
    assert.ok(tug, `strait seed ${seed} starts with a tow`);
    return { own, traffic, tug, barge: traffic.byId(tug.tow.barge) };
  };
  const a = start(1);
  assert.equal(a.traffic.remove(a.tug.id), true);
  assert.equal(a.traffic.byId(a.barge.id), undefined, 'the tow goes with her tug');
  assert.ok(!a.traffic.ships.includes(a.barge));
  const b = start(1);
  assert.equal(b.traffic.remove(b.barge.id), true);
  assert.equal(b.tug.tow, null);
  assert.equal(b.tug.status, 'underway');
  for (const { own, traffic } of [a, b]) {
    for (let t = 0; t < 60; t += 0.5) { stepOwnShip(own, 0.5); traffic.step(0.5, own); }
    assert.ok(traffic.ships.every((s) => !s.towedBy || traffic.byId(s.towedBy)));
  }
});

test('a helmed vessel at anchor is passed clear, not given way to across her bow', () => {
  // An empty sea (Imazu with its vessels removed); a vessel at 14 kn bound past her at −250…250 m, her heading all round.
  let least = Infinity, lastMoment = 0;
  for (const off of [-250, -150, -60, 0, 60, 150, 250]) {
    for (let hdg = 0; hdg < 360; hdg += 30) {
      const spec = makeShipSpec('container', mulberry32(1), { L: 220 });
      const traffic = createTraffic(SCENARIOS.imazu, { seed: 1, own: createOwnShip(spec, SCENARIOS.imazu.start(spec)) });
      for (const s of [...traffic.ships]) traffic.remove(s.id);
      const ai = traffic.add(entity('container', mulberry32(5), { mode: 'route', route: [[off, -6000], [off, 60000]], speedKn: 14 }));
      const her = traffic.add(Object.assign(createOwnShip(makeShipSpec('container', mulberry32(3), { L: 220 }), { e: 0, n: 0, heading: hdg }),
        { mode: 'helmed', status: 'anchored', speed: 0 }));
      for (let t = 0; t < 1500; t += 0.5) {
        traffic.step(0.5, null);
        least = Math.min(least, distance(ai, her) - (ai.spec.L + her.spec.L) / 2);
        if (ai.avoid?.level === 2 && ai.avoid.until > traffic.time) lastMoment++;
      }
    }
  }
  assert.equal(lastMoment, 0, 'no vessel is left to act at the last moment');
  assert.ok(least > 100, `a vessel passed the anchored helmed vessel ${Math.round(least)} m off`);
});

test('a vessel overtaking a helmed vessel stays the overtaking vessel until past and clear (Rule 13(d))', () => {
  // Up her wake at 15–20 kn while she makes 6–10 kn: once past her beam, it must not come back across her bow.
  const rng = mulberry32(13);
  let close = 0;
  for (let i = 0; i < 60; i++) {
    const g = { aiKn: 15 + rng() * 5, v: (6 + rng() * 4) * 0.514444, off: (rng() - 0.5) * 500, hdg: (360 + (rng() - 0.5) * 30) % 360 };
    const spec = makeShipSpec('container', mulberry32(1), { L: 220 });
    const traffic = createTraffic(SCENARIOS.imazu, { seed: 1, own: createOwnShip(spec, SCENARIOS.imazu.start(spec)) });
    for (const s of [...traffic.ships]) traffic.remove(s.id);
    const ai = traffic.add(entity('container', mulberry32(5), { mode: 'route', route: [[0, -3500], [0, 60000]], speedKn: g.aiKn }));
    const her = traffic.add(Object.assign(createOwnShip(makeShipSpec('container', mulberry32(3), { L: 220 }), { e: g.off, n: 0, heading: g.hdg }),
      { mode: 'helmed', status: 'underway', speed: g.v }));
    let prevLat = null, bow = Infinity;
    for (let t = 0; t < 1500; t += 0.5) {
      her.e += Math.sin(her.heading * Math.PI / 180) * her.speed * 0.5;
      her.n += Math.cos(her.heading * Math.PI / 180) * her.speed * 0.5;
      traffic.step(0.5, null);
      const h = her.heading * Math.PI / 180, de = ai.e - her.e, dn = ai.n - her.n;
      const ahead = de * Math.sin(h) + dn * Math.cos(h), lat = de * Math.cos(h) - dn * Math.sin(h);
      if (prevLat !== null && Math.sign(lat) !== Math.sign(prevLat) && ahead > 0) bow = Math.min(bow, ahead);
      prevLat = lat;
    }
    if (bow < 300) close++;
  }
  assert.equal(close, 0, `${close} of 60 overtaking vessels crossed her bow inside 300 m`);
});

test('new vessels join out of sight of a helmed vessel, as of own ship', () => {
  let least = Infinity;
  const lanes = {};
  for (let seed = 1; seed <= 3; seed++) {
    const scenario = SCENARIOS.strait;
    const spec = makeShipSpec('container', mulberry32(seed), { L: 220 });
    const own = createOwnShip(spec, scenario.start(spec));
    const traffic = createTraffic(scenario, { seed, density: 'heavy', own });
    const h = own.heading * Math.PI / 180;
    const her = traffic.add(Object.assign(createOwnShip(makeShipSpec('container', mulberry32(seed + 9), { L: 220 }),
      { e: own.e + Math.sin(h) * 8500, n: own.n + Math.cos(h) * 8500, heading: own.heading, telegraph: own.telegraph }), { mode: 'helmed', status: 'underway' }));
    const known = new Set(traffic.ships.map((s) => s.id));
    for (let t = 0; t < 3600; t += 0.5) {
      stepOwnShip(own, 0.5); stepOwnShip(her, 0.5); traffic.step(0.5, own);
      for (const s of traffic.ships) {
        if (known.has(s.id)) continue;
        known.add(s.id);
        if (s.towedBy) continue;
        least = Math.min(least, distance(s, her));
        if (s.routeKey) lanes[s.routeKey] = (lanes[s.routeKey] ?? 0) + 1;
      }
    }
  }
  assert.ok(least > 2000, `a vessel joined ${Math.round(least)} m from her`);
  // Her holding the point where one lane's traffic would join must not close that lane.
  assert.ok(lanes.lane1 >= 5 && lanes['lane-1'] >= 25, `joins by lane: ${JSON.stringify(lanes)}`);
});

test('a helmed vessel far off changes nothing in the traffic around own ship', () => {
  const run = (withHelmed) => {
    const scenario = SCENARIOS.strait;
    const spec = makeShipSpec('container', mulberry32(2), { L: 220 });
    const own = createOwnShip(spec, scenario.start(spec));
    const traffic = createTraffic(scenario, { seed: 2, density: 'heavy', own });
    if (withHelmed) {
      traffic.add(Object.assign(createOwnShip(makeShipSpec('tug', mulberry32(4), {}), { e: 500000, n: 500000, heading: 90 }),
        { mode: 'helmed', status: 'underway', alive: true }));
    }
    for (let t = 0; t < 900; t += 0.5) { stepOwnShip(own, 0.5); traffic.step(0.5, own); }
    // Geometry only: her id and name come before the later vessels' ids and names.
    return traffic.ships.filter((s) => s.mode !== 'helmed').map((s) => [s.e, s.n, s.heading, s.speed]);
  };
  assert.deepEqual(run(true), run(false));
});

test('3D worlds build headless with terrain that matches the scenario chart', () => {
  for (const id of SCENARIO_IDS) {
    const scenario = SCENARIOS[id];
    const world = buildWorld(THREE, scenario, { lite: true, glowTexture: null, materials });
    let meshes = 0;
    world.group.traverse((node) => {
      if (!node.isMesh) return;
      meshes++;
      assert.ok(node.geometry.attributes.position.array.every(Number.isFinite), `${id}: finite geometry`);
    });
    const spec = makeShipSpec('container', mulberry32(1), { L: 220 });
    const start = scenario.start(spec);
    assert.ok(world.groundAt(start.e, start.n) < 0, `${id}: own ship starts over water`);
    if (!scenario.terrain) {
      // Open sea with nothing charted: no land anywhere, and no scenery to build.
      assert.equal(world.seabed, null, `${id}: no seabed texture without a chart`);
      world.dispose();
      continue;
    }
    assert.ok(meshes > 0);
    const rng = mulberry32(9);
    const { e0, e1, n0, n1 } = scenario.terrain;
    let agree = 0, samples = 0;
    for (let i = 0; i < 400; i++) {
      const e = e0 + (e1 - e0) * rng(), n = n0 + (n1 - n0) * rng();
      const land = scenario.isLand(e, n);
      const h = world.groundAt(e, n);
      if (Math.abs(h) < 6) continue;          // the mesh is coarser than the chart right at the shore
      samples++;
      if (land === h > 0) agree++;
    }
    assert.ok(agree / samples > 0.95, `${id}: terrain agrees with the chart at ${agree}/${samples} points`);
    for (const beacon of world.beacons) assert.ok(beacon.character?.period >= 0, `${id}: beacon character`);
    world.dispose();
  }
});

test('simulation preferences survive corrupt storage', () => {
  assert.deepEqual(sanitiseVoyagePrefs(null), { ...VOYAGE_DEFAULTS });
  assert.deepEqual(sanitiseVoyagePrefs({ scenario: 'harbour', ship: 'tug', density: 'x', visibility: 'fog', sea: 9 }),
    { ...VOYAGE_DEFAULTS, scenario: 'harbour', ship: 'tug', visibility: 'fog' });
  for (const [key, list] of Object.entries(VOYAGE_CHOICES)) assert.equal(list[0], VOYAGE_DEFAULTS[key], `${key} default`);
  assert.deepEqual(VOYAGE_CHOICES.scenario, [...SCENARIO_IDS]);
  assert.deepEqual([...VOYAGE_CHOICES.ship].sort(), Object.keys(OWN_SHIPS).sort());
  const prefs = loadPreferences({ getItem: () => JSON.stringify({ mode: 'voyage', voyage: { scenario: 'open', ship: 'yacht' } }), setItem() {} });
  assert.equal(prefs.mode, 'voyage');
  assert.deepEqual(prefs.voyage, { ...VOYAGE_DEFAULTS, scenario: 'open' });
  assert.equal(formatClock(3725.9), '01:02:05');
  assert.equal(formatClock(-4), '00:00:00');
});

/* ── Bank effect, Rule 13(d) memory and the encounter debrief ─────────── */

const bigShip = (kn, depthAt) => {
  const spec = makeShipSpec('container', mulberry32(3), { L: 300 });
  const st = createOwnShip(spec, { e: 0, n: 0, heading: 0, telegraph: 3 });
  st.speed = kn * KN;
  st.helm = 0;
  st.env = depthAt ? { depthAt, windKn: 0 } : null;
  return st;
};

test('bank effect draws the stern to the near bank and sheers the bow away', () => {
  assert.ok(BANK_SUCTION > 0 && BANK_SHEER > 0);
  const B = bigShip(0).spec.B;
  const stbdBank = (e) => (e > B / 2 + 20 ? -4 : -40);
  const portBank = (e) => (e < -(B / 2 + 20) ? -4 : -40);
  const run = (kn, depthAt) => {
    const st = bigShip(kn, depthAt);
    for (let i = 0; i < 240; i++) stepOwnShip(st, 0.25);
    return st;
  };
  const near = bankProximity(bigShip(10), stbdBank);
  assert.ok(near.stbd > 0.6 && near.port === 0, JSON.stringify(near));
  assert.deepEqual(bankProximity(bigShip(10), () => -40), { port: 0, stbd: 0 });

  const s10 = run(10, stbdBank), p10 = run(10, portBank), s5 = run(5, stbdBank);
  assert.ok(s10.bank > 0.6 && p10.bank < -0.6);
  // Stern drawn to starboard, bow sheering to port; mirrored for a port bank.
  assert.ok(s10.e > 1 && s10.heading > 350 && s10.heading < 359.5, `e ${s10.e} hdg ${s10.heading}`);
  assert.ok(p10.e < -1 && p10.heading > 0.5 && p10.heading < 10, `e ${p10.e} hdg ${p10.heading}`);
  // Grows with the square of the speed.
  assert.ok(angleDiff(s10.heading) > 2.5 * angleDiff(s5.heading));
  // Centred between two banks it cancels; deep water does nothing.
  const both = run(10, (e) => (Math.abs(e) > B / 2 + 20 ? -4 : -40));
  assert.ok(Math.abs(both.e) < 1e-6 && Math.abs(angleDiff(both.heading)) < 1e-6);
  const deep = run(10, () => -40);
  assert.equal(deep.heading, 0);
  // No headway, no bank effect.
  const stopped = bigShip(0, stbdBank);
  stopped.telegraph = 0;
  stepOwnShip(stopped, 0.25);
  assert.equal(stopped.bank, 0);
  // Solid structures count through isLand even over deep water (a breakwater head).
  const head = bankProximity(bigShip(10), () => -40, (e) => e > B / 2 + 5);
  assert.ok(head.stbd > 0.9 && head.port === 0, JSON.stringify(head));
  // Alongside in a basin no deeper than 1.2 draughts the floor is not a bank, the quay wall is.
  const basin = bankProximity(bigShip(10), () => -16, (e) => e > B / 2 + 10);
  assert.ok(basin.stbd > 0.8 && basin.port === 0, JSON.stringify(basin));
  // The fade reaches zero at two beams without a jump at the last search step.
  const at = (beams) => bankProximity(bigShip(10), (e) => (e > B / 2 + beams * B ? -4 : -40)).stbd;
  assert.ok(Math.abs(at(1.49) - at(1.51)) < 0.03 && at(1.51) > 0.2 && at(2.05) === 0, `${at(1.49)} ${at(1.51)} ${at(2.05)}`);

  function angleDiff(h) { return Math.abs(((h + 540) % 360) - 180); }
});

test('Rule 13(d): an overtaking stays an overtaking until finally past and clear', () => {
  const own = bigShip(16);
  const spec = makeShipSpec('bulk', mulberry32(9), { L: 200 });
  // Coming up from 30° abaft her starboard beam: we are overtaking.
  const tgt = { id: 4, spec, status: 'underway', e: -400, n: 1200, heading: 330, speed: 10 * KN, drift: [0, 0] };
  const first = assessTarget(own, tgt, {});
  assert.equal(first.rule, 'Rule 13(a)');
  assert.equal(first.ownRole, 'giveway');
  // Later the bearing broadens forward of her beam; without the memory this
  // reads as a crossing, with it we stay the give-way overtaking vessel.
  const later = { ...tgt, heading: 255 };
  const fresh = assessTarget(own, later, {});
  assert.notEqual(fresh.rule, 'Rule 13(a)');
  const memo = new Map([[tgt.id, 'own']]);
  const kept = assessTarget(own, later, { overtaking: memo });
  assert.equal(kept.rule, 'Rule 13(d)');
  assert.equal(kept.ownRole, 'giveway');
  assert.equal(kept.targetRole, 'standon');
  // And when she is the one that came up from astern, she stays give-way.
  const theirs = assessTarget(own, later, { overtaking: new Map([[tgt.id, 'target']]) });
  assert.equal(theirs.ownRole, 'standon');
  // Restricted visibility: Rule 19 still governs vessels not in sight.
  assert.equal(assessTarget(own, later, { overtaking: memo, visualRange: 500 }).rule, 'Rule 19');
});

/** Steps own ship and straight-running targets, logging orders and encounters. */
function runEncounter(own, targets, seconds, ctx, orders = () => {}) {
  const log = createEncounterLog();
  let time = 0, clock = 0;
  for (let i = 0; i < seconds * 4; i++) {
    orders(time, own, log);
    noteOrders(log, own, time);
    stepOwnShip(own, 0.25);
    for (const t of targets) {
      t.e += Math.sin(t.heading * Math.PI / 180) * t.speed * 0.25;
      t.n += Math.cos(t.heading * Math.PI / 180) * t.speed * 0.25;
    }
    time += 0.25;
    clock += 0.25;
    if (clock >= 1) { clock = 0; trackEncounters(log, own, targets, time, ctx); }
  }
  return log;
}

const settled = (kn) => {
  const own = bigShip(kn);
  for (let i = 0; i < 400; i++) stepOwnShip(own, 0.25);
  return Object.assign(own, { e: 0, n: 0, heading: 0, rot: 0 });
};
const target = (id, e, n, heading, kn) => ({
  id, spec: makeShipSpec('bulk', mulberry32(id), { L: 200 }), status: 'underway', e, n, heading, speed: kn * KN, drift: [0, 0]
});

/** Own ship crossing a give-way situation; turns to starboard at `actAt` seconds. */
function crossingVoyage(actAt) {
  const own = bigShip(12);
  for (let i = 0; i < 400; i++) stepOwnShip(own, 0.25);
  Object.assign(own, { e: 0, n: 0, heading: 0, rot: 0 });
  const V1 = own.speed, V2 = 14 * KN, T0 = 900;
  const spec = makeShipSpec('bulk', mulberry32(9), { L: 200 });
  const tgt = { id: 7, spec, status: 'underway', e: V2 * T0, n: V1 * T0, heading: 270, speed: V2, drift: [0, 0] };
  const log = createEncounterLog();
  let time = 0, clock = 0, done = false;
  for (let i = 0; i < 4 * 1500; i++) {
    if (time >= actAt && !done && own.helm === 0) own.helm = 20;
    if (own.helm === 20 && own.heading > 40 && own.heading < 180) { own.helm = 0; done = true; }
    noteOrders(log, own, time);
    stepOwnShip(own, 0.25);
    tgt.e -= V2 * 0.25;
    time += 0.25;
    clock += 0.25;
    if (clock >= 1) { clock = 0; trackEncounters(log, own, [tgt], time, { riskCpa: 926 }); }
  }
  return summariseEncounters(log);
}

test('encounter debrief records risk, the order, the ship answering and the passing distance', () => {
  const early = crossingVoyage(60), late = crossingVoyage(720);
  assert.equal(early.length, 1);
  const [e] = early, [l] = late;
  for (const r of [e, l]) {
    assert.equal(r.rule, 'Rule 15');
    assert.equal(r.role, 'giveway');
    assert.ok(r.cpa0 < 100 && r.tcpa0 > 600, `cpa0 ${r.cpa0} tcpa0 ${r.tcpa0}`);
    assert.equal(r.action.text, 'Starboard 20°');
    assert.ok(r.turned >= 30, `turned ${r.turned}`);
    assert.ok(r.response && r.response.after > 0 && r.response.after < 120, JSON.stringify(r.response));
    assert.ok(r.passed);
  }
  assert.equal(e.timing, 'early');
  assert.deepEqual(e.notes, []);
  assert.ok(e.passing > 1 * NM && e.clearance > 0.9 * NM);
  assert.equal(l.timing, 'late');
  assert.ok(l.passing < e.passing / 4);
  assert.ok(l.notes.some((n) => n.includes('Rule 16')));
  // Doing nothing as the give-way vessel is reported as such.
  const idle = crossingVoyage(Infinity)[0];
  assert.equal(idle.action, null);
  assert.equal(idle.timing, 'none');
  assert.ok(idle.notes.some((n) => n.startsWith('No helm or engine order')));
  // hullClearance is centreline distance less the half beams, never negative.
  const a = bigShip(0), b = { ...bigShip(0), e: a.spec.B + 10 };
  assert.ok(Math.abs(hullClearance(a, b) - 10) < 1e-9);
  assert.equal(hullClearance(a, a), 0);
});

test('debrief: radar-only contacts are graded under Rule 19, not as give-way', () => {
  // Fog, 100 m visual range: a vessel forward of the starboard beam closing to ~350 m.
  const fog = { riskCpa: 926, visualRange: 100 };
  const idleOwn = settled(12), V = idleOwn.speed;
  const idle = summariseEncounters(runEncounter(idleOwn, [target(3, 14 * KN * 900, V * 900 + 450, 270, 14)], 1500, fog))[0];
  assert.equal(idle.rule, 'Rule 19');
  assert.equal(idle.role, 'radar');
  assert.ok(idle.notes.some((n) => n.includes('Rule 19(d)')), idle.notes.join(' | '));
  assert.ok(!idle.notes.some((n) => n.includes('give-way vessel (Rule 16)')));
  // A port turn for her is reported under Rule 19(d)(i).
  const own = settled(12);
  const port = summariseEncounters(runEncounter(own, [target(3, 14 * KN * 900, own.speed * 900 + 450, 270, 14)], 1500, fog,
    (time, s) => { if (time === 60) s.helm = -20; if (s.helm === -20 && s.heading < 330 && s.heading > 180) s.helm = 0; }))[0];
  assert.equal(port.role, 'radar');
  assert.equal(port.action.role, 'radar');
  assert.ok(port.notes.some((n) => n.includes('Rule 19(d)(i)')), port.notes.join(' | '));
  assert.ok(!port.notes.some((n) => n.includes('Rule 16')));
  // Sighted at close quarters it stays a Rule 19 encounter; sighted in time, the sight rules take over.
  const near = settled(12);
  const late = summariseEncounters(runEncounter(near, [target(3, 14 * KN * 900, near.speed * 900 + 300, 270, 14)], 1500, fog))[0];
  assert.ok(late.sightAt > 0 && late.rule === 'Rule 19' && late.role === 'radar', JSON.stringify([late.sightAt, late.rule]));
  assert.ok(late.notes.includes('She came into sight only at close quarters.'));
  const far = settled(12);
  const early = summariseEncounters(runEncounter(far, [target(3, 14 * KN * 900, far.speed * 900, 270, 14)], 1500, { riskCpa: 926, visualRange: 4000 }))[0];
  assert.ok(early.sightAt > 0 && early.rule === 'Rule 15' && early.role === 'giveway', JSON.stringify([early.sightAt, early.rule]));
});

test('debrief: one order for two contacts is shared, and the first order is the one shown', () => {
  const own = settled(12), V = own.speed;
  const a = target(5, 14 * KN * 900, V * 900, 270, 14);
  const b = target(6, 12 * KN * 1000, V * 1000 + 150, 270, 12);
  const rows = summariseEncounters(runEncounter(own, [a, b], 1600, { riskCpa: 926 }, (time, s) => {
    if (time === 60) s.helm = 20;
    if (time === 65) s.helm = 0;   // midships a few seconds later: the first order still shows
  }));
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.action.text, 'Starboard 20°');
    assert.equal(r.action.more, 1);
    assert.equal(r.action.shared, 1);
    assert.ok(r.notes.some((n) => n.includes('also the first for 1 other contact')));
  }
});

test('debrief: Rule 13(d) memory holds from overtaking until finally past and clear', () => {
  const own = settled(16);
  const slow = target(8, 120, 1500, 0, 7);
  const log = createEncounterLog();
  let time = 0, seenAbeam = false, released = null;
  for (let i = 0; i < 4 * 1800; i++) {
    stepOwnShip(own, 0.25);
    slow.n += slow.speed * 0.25;
    time += 0.25;
    if (i % 4 !== 3) continue;
    trackEncounters(log, own, [slow], time, { riskCpa: 926 });
    const memo = log.overtaking.get(slow.id)?.who;
    if (Math.abs(own.n - slow.n) < 50) {
      seenAbeam = true;
      assert.equal(memo, 'own');
      assert.equal(assessTarget(own, slow, { overtaking: overtakingView(log) }).ownRole, 'giveway');
    }
    if (seenAbeam && !memo && released == null) released = { ahead: own.n - slow.n, range: distance(own, slow) };
  }
  assert.ok(seenAbeam);
  assert.ok(released && released.ahead > 250 && released.range > 1000, JSON.stringify(released));
  const [row] = summariseEncounters(log);
  assert.equal(row.rule, 'Rule 13(a)');
  assert.equal(row.outcome, 'passed');
});

test('debrief: a collision is recorded on her card with no clearance', () => {
  const own = settled(12), V = own.speed;
  const other = target(9, 14 * KN * 600, V * 600, 270, 14);
  const log = runEncounter(own, [other], 300, { riskCpa: 926 });
  recordCollision(log, own, other, 300, { riskCpa: 926 });
  const quiet = target(10, 5000, -5000, 90, 5);
  recordCollision(log, own, quiet, 300, { riskCpa: 926 });   // never a contact: a card is opened
  const rows = summariseEncounters(log);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.outcome === 'collision' && r.clearance === 0));
  assert.ok(rows.find((r) => r.id === 10).unseen);
  // An order given since the last update still reaches the card at impact.
  const own2 = settled(12);
  const other2 = target(11, 14 * KN * 600, own2.speed * 600, 270, 14);
  const log2 = runEncounter(own2, [other2], 300, { riskCpa: 926 });
  own2.helm = 20;
  noteOrders(log2, own2, 300.25);
  recordCollision(log2, own2, other2, 300.5, { riskCpa: 926 });
  const [hit] = summariseEncounters(log2);
  assert.equal(hit.action?.text, 'Starboard 20°');
  assert.ok(!hit.notes.some((n) => n.startsWith('No helm or engine order')));
});

test('debrief: Rule 19 keeps a remembered overtaking, and orders before the risk are not graded', () => {
  const own = settled(12);
  const abeam = target(12, 600, 100, 0, 6);
  const memo = { get: (id) => (id === 12 ? 'own' : undefined) };
  const a = assessTarget(own, abeam, { visualRange: 100, overtaking: memo });
  assert.equal(a.rule, 'Rule 19');
  assert.equal(a.overtaking, 'own');
  assert.equal(assessTarget(own, abeam, { visualRange: 100 }).overtaking, null);
  // A turn shortly before she is picked up as a risk is reported, not graded as late or early.
  const own2 = settled(12), V = own2.speed;
  const far = target(13, 14 * KN * 1600, V * 1600, 270, 14);
  let picked = null;
  const log = runEncounter(own2, [far], 600, { riskCpa: 926 }, (time, s) => {
    if (picked == null && distance(s, far) < 6 * NM + 150) picked = time;   // ~15 s before pickup
    if (picked != null && time === picked) s.helm = 5;
    if (picked != null && time === picked + 1) s.helm = 0;
  });
  const rows = summariseEncounters(log);
  assert.ok(picked != null && rows[0].firstRisk - picked > 1, JSON.stringify([picked, rows[0].firstRisk]));
  assert.equal(rows[0].action.preRisk, true);
  assert.equal(rows[0].timing, 'none');
  assert.ok(!rows[0].notes.some((n) => n.includes('late by')));
});

test('debrief: stand-on notes read her action by its effect, and own speed gained is a change', () => {
  // She is the give-way vessel coming from port, crossing ahead (CPA ~570 m); she slows to
  // three-quarter speed, which closes the CPA to ~300 m rather than opening it.
  const own = settled(12), V = own.speed;
  const her = target(14, -14 * KN * 780, V * 900, 90, 14);
  const log = runEncounter(own, [her], 1200, { riskCpa: 926 }, (time, s) => {
    if (time === 200) her.speed = 10.5 * KN;
    if (time === 400) s.helm = 20;
    if (time === 410) s.helm = 0;
  });
  const [row] = summariseEncounters(log);
  assert.equal(row.role, 'standon');
  assert.ok(row.action.targetSlow >= 0.2 && row.action.cpa < row.cpa0, JSON.stringify([row.cpa0, row.action.cpa]));
  assert.ok(!row.notes.some((n) => n.includes('keep course and speed (Rule 17(a)(i))')), row.notes.join(' | '));
  assert.ok(row.notes.some((n) => n.includes('CPA was not opening')), row.notes.join(' | '));
  // Two-stage: she slows (CPA opens), then picks up again (CPA closes): opening is read
  // from the recent trend, not from the first risk.
  const own3 = settled(12);
  const her3 = target(16, -14 * KN * 900, own3.speed * 900, 90, 14);
  const log3 = runEncounter(own3, [her3], 600, { riskCpa: 926 }, (time, s) => {
    if (time === 100) her3.speed = 9 * KN;
    if (time === 150) her3.speed = 11 * KN;
    if (time === 200) s.helm = 20;
    if (time === 210) s.helm = 0;
  });
  const [row3] = summariseEncounters(log3);
  assert.ok(row3.action.targetSlow >= 0.2 && row3.action.cpa < row3.action.cpaPeak, JSON.stringify(row3.action));
  assert.ok(row3.notes.some((n) => n.includes('CPA was not opening')), row3.notes.join(' | '));
  // She turns 10° and the CPA opens, but not past half the risk distance: not read as clear.
  const own4 = settled(12);
  const her4 = target(17, -14 * KN * 900, own4.speed * 900, 90, 14);
  const wide = { riskCpa: 2000 };
  const [row4] = summariseEncounters(runEncounter(own4, [her4], 500, wide, (time, s) => {
    if (time === 100) her4.heading = 100;
    if (time === 200) s.helm = 20;
    if (time === 210) s.helm = 0;
  }));
  assert.ok(row4.action.cpa === row4.action.cpaPeak && row4.action.cpa < 1000 && row4.action.cpa > 700, JSON.stringify(row4.action));
  assert.ok(!row4.notes.some((n) => n.includes('keep course and speed (Rule 17(a)(i))')), row4.notes.join(' | '));
  // She turns 14° and then holds: a steady, wide CPA reads as opening despite roundoff
  // (modelled by a peak a nanometre above the CPA at the order).
  const own5 = settled(12);
  const her5 = target(18, -14 * KN * 900, own5.speed * 900, 90, 14);
  const [row5] = summariseEncounters(runEncounter(own5, [her5], 500, { riskCpa: 926 }, (time, s, log) => {
    if (time === 60) her5.heading = 104;
    if (time === 100) {
      const c = log.contacts.get(18);
      c.cpaLog.push([time - 0.5, c.track.cpa + 1e-9]);
      s.helm = 20;
    }
    if (time === 110) s.helm = 0;
  }));
  assert.ok(row5.notes.some((n) => n.includes('CPA was opening')), JSON.stringify([row5.action.cpa - row5.action.cpaPeak, row5.notes]));
  // Speeding up from near rest is not "kept course and speed".
  const slowOwn = settled(12);
  slowOwn.speed = 0.2;
  const log2 = createEncounterLog();
  const her2 = target(15, -14 * KN * 900, 0, 90, 14);
  trackEncounters(log2, slowOwn, [her2], 1, { riskCpa: 926 });
  slowOwn.speed = 7;
  trackEncounters(log2, slowOwn, [her2], 2, { riskCpa: 926 });
  const [row2] = summariseEncounters(log2);
  assert.ok(!row2.notes.includes('Kept course and speed as the stand-on vessel (Rule 17(a)(i)).'), row2.notes.join(' | '));
});

test('Imazu table: 22 cases of one to three ships, all on collision courses for the same moment', () => {
  assert.equal(IMAZU_CASE_COUNT, 22);
  const sizes = IMAZU_TABLE.map((c) => c.length);
  assert.deepEqual([1, 2, 3].map((k) => sizes.filter((n) => n === k).length), [4, 8, 10]);
  assert.deepEqual(IMAZU_TABLE[7], IMAZU_TABLE[4], 'case 8 repeats case 5, as printed');
  assert.deepEqual(IMAZU_TABLE[21], IMAZU_TABLE[14], 'case 22 repeats case 15, as printed');
  const speed = 12 * KN;
  for (let n = 1; n <= 22; n++) {
    const layout = imazuLayout(n, speed);
    assert.ok(Math.abs(layout.meetIn - 1800) < 1, 'own ship meets them in 30 minutes at 12 knots');
    for (const t of layout.targets) {
      // Heading for the meeting point, and there when own ship is.
      const toOrigin = (Math.atan2(-t.e, -t.n) * 180 / Math.PI + 360) % 360;
      assert.ok(Math.abs(((t.heading - toOrigin + 540) % 360) - 180) < 0.2, `case ${n}: course ${t.heading} for the meeting point`);
      assert.ok(Math.abs(t.range / t.speed - layout.meetIn) < 1e-6);
      const own = { e: layout.own.e, n: layout.own.n, heading: 0, speed };
      const { cpa, tcpa } = closestApproach(own, { e: t.e, n: t.n, heading: t.heading, speed: t.speed });
      assert.ok(cpa < 15 && Math.abs(tcpa - layout.meetIn) < 1, `case ${n}: CPA ${cpa.toFixed(0)} m at ${tcpa.toFixed(0)} s`);
    }
  }
  // Paper frame (Sawada et al. 2021, Fig. 8): X north, Y east, ψ clockwise from X. Spot checks
  // against Table 4, in this app's frame.
  const at = (n, i) => imazuLayout(n, speed).targets[i];
  assert.deepEqual([at(1, 0).e, at(1, 0).n / NM, at(1, 0).heading], [0, 6, 180], 'case 1: right ahead, heading 180');
  assert.deepEqual([at(2, 0).e / NM, at(2, 0).n, at(2, 0).heading], [6, 0, 270], 'case 2: from starboard, heading 270');
  assert.deepEqual([at(3, 0).e, at(3, 0).n / NM, at(3, 0).heading], [0, -4.2, 0], 'case 3: ahead of own ship, same course');
  assert.equal(at(4, 0).heading, 45, 'case 4: from the port quarter, heading 045');
  assert.equal(at(11, 0).heading, 90, 'case 11: from port, heading 090');
  assert.equal(at(18, 0).heading, 225, 'case 18: ψ −135 is 225');
  assert.ok(Math.abs(at(16, 0).range / NM - 4.2) < 0.001 && at(16, 0).speed < at(16, 1).speed, 'case 16: the near ship is slower');
});

test('Imazu drill: the situations, and targets that hold course and speed', () => {
  const scenario = SCENARIOS.imazu;
  const spec = makeShipSpec('container', mulberry32(1), { L: 220 });
  // Every own ship gets the drill order nearest the paper's 12 knots.
  for (const def of Object.values(OWN_SHIPS)) {
    const s = makeShipSpec(def.type, mulberry32(1), { L: def.L });
    assert.ok(Math.abs(telegraphEntry(imazuTelegraph(s)).frac * s.maxSpeedKn - 12) < 2, `${def.type} drill speed`);
  }
  const roles = (n) => {
    const own = createOwnShip(spec, scenario.start(spec));
    const traffic = createTraffic(scenario, { seed: 4, own, drillCase: n });
    return traffic.ships.map((s) => { const a = assessTarget(own, s); return `${a.rule.split(' ').slice(0, 2).join(' ')}:${a.ownRole}`; });
  };
  assert.deepEqual(roles(1), ['Rule 14(a):giveway']);
  assert.deepEqual(roles(2), ['Rule 15:giveway']);
  assert.deepEqual(roles(3), ['Rule 13(a):giveway']);
  assert.deepEqual(roles(4), ['Rule 15:standon']);
  assert.deepEqual(roles(11), ['Rule 15:standon', 'Rule 15:giveway']);
  // The case list's labels agree with the simulator's own assessment in every case.
  const situation = (a) => (/^Rule 14/.test(a.rule) ? 'head-on' : /^Rule 13/.test(a.rule) ? (a.ownRole === 'giveway' ? 'overtaking' : 'overtaken')
    : a.ownRole === 'giveway' ? 'crossing from starboard' : 'crossing from port');
  for (let n = 1; n <= IMAZU_CASE_COUNT; n++) {
    const own = createOwnShip(spec, scenario.start(spec));
    const traffic = createTraffic(scenario, { seed: n, own, drillCase: n });
    assert.deepEqual(traffic.ships.map((s) => situation(assessTarget(own, s))), imazuSituations(n), `case ${n}`);
  }
  assert.equal(imazuLabel(13), 'Case 13 · 3 ships: head-on, crossing from port ×2');

  // Own ship carries on and does nothing: the target holds on to the collision.
  const own = createOwnShip(spec, scenario.start(spec));
  const traffic = createTraffic(scenario, { seed: 4, own, drillCase: 2 });
  const [ship] = traffic.ships;
  const h0 = ship.heading, v0 = ship.speed;
  let hit = null;
  for (let t = 0; t < 2400 && !hit; t += 0.5) {
    stepOwnShip(own, 0.5); traffic.step(0.5, own);
    assert.ok(Math.abs(ship.heading - h0) < 1e-9 && Math.abs(ship.speed - v0) < 1e-9, `she held on at ${t} s`);
    if (shipsCollide(own, ship)) hit = t;
  }
  assert.ok(hit > 1500 && hit < 1800, `collision at ${hit} s`);
  assert.equal(scenario.done(own), false);

  // Clear of own ship, every target of every case holds course and speed, through the others
  // if need be as in the paper, and is at the meeting point when own ship would have been.
  const drillSpeed = telegraphEntry(imazuTelegraph(spec)).frac * spec.maxSpeedKn * KN;
  for (let n = 1; n <= IMAZU_CASE_COUNT; n++) {
    const { meetIn } = imazuLayout(n, drillSpeed);
    // Own ship stopped 1.8 nm from the meeting point, off every target's track and near enough
    // that none is dropped as past and opening before she gets there.
    const away = createOwnShip(spec, scenario.start(spec));
    away.speed = 0; away.telegraph = 0; away.e = -3000; away.n = -1300;
    const tr = createTraffic(scenario, { seed: n, own: away, drillCase: n });
    const start = tr.ships.map((s) => ({ heading: s.heading, speed: s.speed, closest: Infinity, at: null }));
    for (let t = 0.5; t <= 2400; t += 0.5) {
      tr.step(0.5, away);
      tr.ships.forEach((s, i) => {
        assert.ok(Math.abs(s.heading - start[i].heading) < 1e-9 && Math.abs(s.speed - start[i].speed) < 1e-9, `case ${n}: ship ${i + 1} held on at ${t} s`);
        const d = Math.hypot(s.e, s.n);
        if (d < start[i].closest) Object.assign(start[i], { closest: d, at: t });
      });
    }
    start.forEach((s, i) => {
      assert.ok(s.closest < 5, `case ${n}: ship ${i + 1} passes ${s.closest.toFixed(1)} m from the meeting point`);
      assert.ok(Math.abs(s.at - meetIn) <= 1, `case ${n}: ship ${i + 1} there at ${s.at} s, own ship at ${meetIn.toFixed(0)} s`);
    });
  }
  // Arrival is at the waypoint, not anywhere on its latitude.
  assert.equal(scenario.done({ e: 2 * NM, n: 6 * NM }), false);
  assert.equal(scenario.done({ e: 0.2 * NM, n: 5.7 * NM }), true);
  // The drill case is a stored preference like the rest.
  assert.equal(sanitiseVoyagePrefs({ scenario: 'imazu', drill: 17 }).drill, 17);
  assert.equal(sanitiseVoyagePrefs({ scenario: 'imazu', drill: 23 }).drill, VOYAGE_DEFAULTS.drill);
  assert.equal(sanitiseVoyagePrefs({ drill: '5' }).drill, VOYAGE_DEFAULTS.drill);
});

test('ship domain: four quarter-ellipses, scaled by ship and by narrow water', () => {
  assert.deepEqual({ ...DOMAIN_SHAPE }, { fore: 1.5, aft: 0.5, starboard: 1.2, port: 0.8 });
  const own = { e: 100, n: -50, heading: 90 };
  const safe = 500;
  // Her edge in each direction, with own ship heading east.
  const edge = (ahead, stbd) => domainRange(own, { e: own.e + ahead, n: own.n - stbd }, safe).r;
  assert.ok(Math.abs(edge(750, 0) - 1) < 1e-9, 'fore 1.5');
  assert.ok(Math.abs(edge(-250, 0) - 1) < 1e-9, 'aft 0.5');
  assert.ok(Math.abs(edge(0, 600) - 1) < 1e-9, 'starboard 1.2');
  assert.ok(Math.abs(edge(0, -400) - 1) < 1e-9, 'port 0.8');
  assert.ok(Math.abs(edge(375, 300) - Math.SQRT1_2 * 1) < 1e-9, 'inside the starboard bow quadrant');
  assert.ok(edge(0, 500) < 1 && edge(0, -500) > 1, 'wider to starboard than to port');
  for (const [x, y] of domainOutline(safe)) {
    // Outline points sit on the boundary (outline is [starboard, ahead]).
    const r = domainRange({ e: 0, n: 0, heading: 0 }, { e: x, n: y }, safe).r;
    assert.ok(Math.abs(r - 1) < 1e-9);
  }
  assert.equal(domainWhere({ ahead: 0.2 * NM, starboard: 0.2 * NM }), '0.28 nm on the starboard bow');
  assert.equal(domainWhere({ ahead: -0.1 * NM, starboard: -0.001 }), '0.10 nm right astern');
  // Bigger ships keep more room; the narrow strait allows less; the drill fixes the paper's 0.5 nm.
  const sd = (type, narrow) => safeDistance(makeShipSpec(type, mulberry32(1), { L: OWN_SHIPS[type].L }), { narrow });
  assert.ok(sd('container', false) > sd('coaster', false) && sd('coaster', false) >= sd('tug', false));
  for (const type of Object.keys(OWN_SHIPS)) assert.ok(sd(type, true) < sd(type, false) / 2, `${type}: narrow`);
  assert.equal(safeDistance({ L: 32 }, { fixed: IMAZU_SAFE }), 0.5 * NM);
  // Leaving the harbour it eases out to open water instead of jumping at the limit.
  const container = makeShipSpec('container', mulberry32(1), { L: OWN_SHIPS.container.L });
  const harbour = SCENARIOS.harbour;
  const at = (n) => safeDistance(container, { narrow: harbour.narrowness(0, n) });
  assert.equal(at(-3000), sd('container', true));
  assert.ok(Math.abs(at(-3299) - at(-3301)) < 2, 'no step at the harbour limit');
  assert.ok(at(-3600) > at(-3300) && at(-3600) < sd('container', false), 'still easing at the fairway buoy');
  assert.equal(at(-5000), sd('container', false));
});

/** Imazu drill with debrief, own ship driven by `orders(time, own)`. */
function drill(caseNo, orders = () => {}, { seconds = 2600, visualRange = 0 } = {}) {
  const scenario = SCENARIOS.imazu;
  const spec = makeShipSpec('container', mulberry32(3), { L: 220 });
  const own = createOwnShip(spec, scenario.start(spec));
  const traffic = createTraffic(scenario, { seed: 2, own, drillCase: caseNo });
  const log = createEncounterLog();
  const ctx = { riskCpa: 926, safeDistance: scenario.safeDistance, pickup: scenario.pickup, visualRange };
  let time = 0, clock = 0, hit = null;
  for (let i = 0; i < seconds * 4 && !hit; i++) {
    orders(time, own);
    noteOrders(log, own, time);
    stepOwnShip(own, 0.25);
    traffic.step(0.25, own, overtakingView(log));
    time += 0.25; clock += 0.25;
    if (clock >= 1) { clock = 0; trackEncounters(log, own, traffic.ships, time, ctx); }
    for (const s of traffic.ships) if (shipsCollide(own, s)) { recordCollision(log, own, s, time, ctx); hit = s; break; }
  }
  return { rows: summariseEncounters(log), hit };
}

/** Helm `side` 20° at `at` seconds until the head passes `until`, then midships. */
const alter = (at, side, until) => (time, s) => {
  if (time === at) s.helm = 20 * side;
  const past = side > 0 ? s.heading > until && s.heading < 180 : s.heading < until && s.heading > 180;
  if (s.helm === 20 * side && past) s.helm = 0;
};
const part = (row, key) => row.score.parts.find((p) => p.key === key)?.value;

test('debrief score: give-way early and bold, late, idle and nibbling (Imazu case 2)', () => {
  const bold = drill(2, alter(600, 1, 50)).rows[0];
  assert.equal(bold.score.basis, 'giveway');
  assert.equal(bold.score.total, 100);
  assert.equal(bold.closePass, false);
  assert.ok(bold.domain.r > 1);

  const late = drill(2, alter(1450, 1, 50)).rows[0];
  assert.equal(part(late, 'early'), 0);
  assert.equal(part(late, 'alteration'), 1);
  assert.ok(late.closePass && late.domain.r < 1, 'she came inside the domain');
  assert.ok(late.score.total < 70);
  assert.ok(late.notes.some((n) => /inside your ship domain, 0\.\d\d nm on the port bow/.test(n) && n.includes("exercise's guide")), late.notes.join(' | '));

  const idle = drill(2);
  assert.ok(idle.hit, 'no action ends in collision: the target holds on');
  assert.equal(idle.rows[0].score.total, 0);

  // Three small alterations a hundred seconds apart, none of 10°.
  const nibbles = drill(2, (time, s) => {
    for (const at of [600, 700, 800]) {
      if (time === at) s.helm = 10;
      if (time === at + 30) s.helm = 0;
    }
  }).rows[0];
  assert.equal(nibbles.score.nibbling, true);
  assert.ok(nibbles.score.nibbles >= 2);
  assert.equal(part(nibbles, 'alteration'), 0);
  assert.ok(nibbles.notes.some((n) => /small alterations of under 10° each, and no clear one/.test(n)), nibbles.notes.join(' | '));
  assert.ok(!nibbles.notes.some((n) => n.startsWith('A small alteration is hard to see')), 'one note for small alterations');
  assert.deepEqual(Object.keys(SCORE_WEIGHTS.giveway), ['early', 'alteration', 'domain']);
});

test('debrief score: head-on, stand-on, overtaking and restricted visibility (Imazu cases 1, 3 and 4)', () => {
  const starboard = drill(1, alter(900, 1, 30)).rows[0];
  const port = drill(1, alter(900, -1, 330)).rows[0];
  assert.equal(starboard.score.basis, 'headon');
  assert.equal(starboard.score.total, 100);
  assert.equal(part(port, 'alteration'), 0);
  assert.ok(port.score.total <= 50);
  assert.ok(port.notes.some((n) => n.includes('Rule 14(a)')));

  // Stand-on: altering with 27 minutes to go is not yet 17(a)(ii); waiting until it is apparent is.
  const tooSoon = drill(4, alter(300, 1, 60)).rows[0];
  const apparent = drill(4, alter(1300, 1, 60)).rows[0];
  assert.equal(tooSoon.score.basis, 'standon');
  assert.equal(part(tooSoon, 'held'), 0.4);
  assert.ok(tooSoon.notes.some((n) => n.includes("not yet apparent, by this exercise's guide")));
  assert.equal(part(apparent, 'held'), 1);
  assert.ok(apparent.score.total > tooSoon.score.total);

  const overtaking = drill(3, alter(300, 1, 25)).rows[0];
  assert.equal(overtaking.score.basis, 'overtaking');
  assert.equal(overtaking.score.total, 100);

  // Fog: she is forward of the beam on radar only, and own ship turns to port.
  const fog = drill(2, alter(600, -1, 320), { visualRange: 560 }).rows[0];
  assert.equal(fog.score.basis, 'radar');
  assert.equal(part(fog, 'avoid'), 0);
  assert.ok(fog.notes.some((n) => n.includes('Rule 19(d)(i)')));
  const fogStarboard = drill(2, alter(600, 1, 50), { visualRange: 560 }).rows[0];
  assert.equal(part(fogStarboard, 'avoid'), 1);

  const summary = scoreSummary([starboard, port, fog]);
  assert.equal(summary.count, 3);
  assert.equal(summary.lowest, Math.min(starboard.score.total, port.score.total, fog.score.total));
});

test('debrief score: early action seen from the start, the swing each way, a small wrong turn on radar, drift as stand-on', () => {
  // The drill's head-on target starts 12 nm off: a turn at five minutes still makes a card.
  const early = drill(1, alter(300, 1, 30)).rows;
  assert.equal(early.length, 1);
  assert.equal(early[0].score.basis, 'headon');
  assert.equal(early[0].score.total, 100);

  // Head-on: 11° to starboard, then 40° to port. The starboard turn does not earn the port swing.
  const back = drill(1, (time, s) => {
    if (time === 900) s.helm = 20;
    if (s.helm === 20 && s.heading > 11 && s.heading < 180) s.helm = 0;
    if (time === 1000) s.helm = -20;
    if (s.helm === -20 && s.heading < 331 && s.heading > 180) s.helm = 0;
  }).rows[0];
  assert.equal(part(back, 'alteration'), 0);
  assert.ok(back.notes.some((n) => n.includes('Rule 14(a)')));

  // Crossing: a turn to port is marked down by this exercise's guide, not as a Rule 15 requirement.
  const crossingPort = drill(2, alter(600, -1, 310)).rows[0];
  assert.equal(part(crossingPort, 'alteration'), 0);
  assert.ok(crossingPort.notes.some((n) => n.includes('Rule 15 names no side') && n.includes('this exercise looks for a turn to starboard')));

  // Fog: a short port order for a target ahead, too small to count as an alteration, is still the wrong way.
  const nudge = drill(2, (time, s) => {
    if (time === 600) s.helm = -10;
    if (time === 610) s.helm = 0;
  }, { visualRange: 560 }).rows[0];
  assert.equal(nudge.score.basis, 'radar');
  assert.ok(nudge.notes.some((n) => n.includes('Rule 19(d)(i)')));
  assert.equal(part(nudge, 'avoid'), 0);

  // Stand-on with no order: a swing she did not check is not holding course.
  const drift = drill(4, (time, s) => { if (time === 300) s.heading = 15; }).rows[0];
  assert.equal(drift.score.basis, 'standon');
  assert.equal(drift.action, null);
  assert.equal(part(drift, 'held'), 0.5);
  assert.ok(drift.notes.some((n) => n.includes("more than holding course and speed by this exercise's guide")), drift.notes.join(' | '));
  const steady = drill(4, () => {}, { seconds: 1200 }).rows[0];
  assert.equal(part(steady, 'held'), 1);
});

test('debrief: restricted visibility grades the actual alteration, not only the first order', () => {
  // Slow ahead first, then a large turn to port for a vessel dead ahead on radar: must flag Rule 19(d)(i).
  const slowThenPort = drill(1, (time, s) => {
    if (time === 120) s.telegraph = 2;
    if (time === 600) s.helm = -35;
    if (s.helm === -35 && s.heading < 315 && s.heading > 180) s.helm = 0;
  }, { visualRange: 560 }).rows[0];
  assert.equal(slowThenPort.score.basis, 'radar');
  assert.equal(part(slowThenPort, 'avoid'), 0);
  assert.ok(slowThenPort.notes.some((n) => n.includes('Rule 19(d)(i)')), slowThenPort.notes.join(' | '));

  // A brief starboard tap, then a large turn to port: must flag Rule 19(d)(i).
  const stbdTapThenPort = drill(1, (time, s) => {
    if (time === 120) s.helm = 5;
    if (time === 125) s.helm = 0;
    if (time === 600) s.helm = -35;
    if (s.helm === -35 && s.heading < 315 && s.heading > 180) s.helm = 0;
  }, { visualRange: 560 }).rows[0];
  assert.equal(stbdTapThenPort.score.basis, 'radar');
  assert.equal(part(stbdTapThenPort, 'avoid'), 0);
  assert.ok(stbdTapThenPort.notes.some((n) => n.includes('Rule 19(d)(i)')), stbdTapThenPort.notes.join(' | '));

  // A brief port tap, then a large starboard alteration: must NOT be flagged as port.
  const portTapThenStbd = drill(1, (time, s) => {
    if (time === 120) s.helm = -5;
    if (time === 125) s.helm = 0;
    if (time === 600) s.helm = 25;
    if (s.helm === 25 && s.heading > 45 && s.heading < 180) s.helm = 0;
  }, { visualRange: 560 }).rows[0];
  assert.equal(portTapThenStbd.score.basis, 'radar');
  assert.equal(part(portTapThenStbd, 'avoid'), 1);
  assert.ok(!portTapThenStbd.notes.some((n) => n.includes('Rule 19(d)(i)')), portTapThenStbd.notes.join(' | '));
});

test('debrief: Rule 19(d) judges each swing once, on her bearing and visibility when it began', () => {
  const RAD = Math.PI / 180;
  const fog = { riskCpa: 926, visualRange: 100 };
  // A vessel abaft the starboard beam on a collision course: a port alteration is away from her, and
  // stays right when she later draws past the beam of the old heading.
  const own = settled(12), V = own.speed, R = 3 * NM, b = 100 * RAD, close = 4;
  const ve = -close * Math.sin(b), vn = V - close * Math.cos(b);
  const abaft = target(5, R * Math.sin(b), R * Math.cos(b), (Math.atan2(ve, vn) / RAD + 360) % 360, Math.hypot(ve, vn) / KN);
  const away = summariseEncounters(runEncounter(own, [abaft], 1500, fog, (time, s) => {
    if (time === 600) s.helm = -20;
    if (s.helm === -20 && s.heading < 340 && s.heading > 180) s.helm = 0;
  }))[0];
  assert.equal(away.role, 'radar');
  assert.ok(!away.notes.some((n) => /Rule 19\(d\)\((i|ii)\)/.test(n)), away.notes.join(' | '));

  // Haze, head-on: a hard port order given while she is radar only, the swing growing after she
  // comes into sight, is still a port alteration for a vessel ahead on radar.
  const port = drill(1, (time, s) => {
    if (time === 1355) s.helm = -35;
    if (time === 1378) s.helm = 0;
  }, { visualRange: 3700, seconds: 1700 }).rows[0];
  assert.ok(port.notes.some((n) => n.includes('Rule 19(d)(i)')), port.notes.join(' | '));
  // The order just before she comes into sight (the swing's first degree comes after): still radar.
  const justBefore = drill(1, (time, s) => {
    if (time === 1382) s.helm = -35;
    if (time === 1405) s.helm = 0;
  }, { visualRange: 3700, seconds: 1700 }).rows[0];
  assert.ok(justBefore.notes.some((n) => n.includes('Rule 19(d)(i)')), justBefore.notes.join(' | '));
  // Just after: graded in sight, head-on.
  const justAfter = drill(1, (time, s) => {
    if (time === 1384) s.helm = -35;
    if (time === 1407) s.helm = 0;
  }, { visualRange: 3700, seconds: 1700 }).rows[0];
  assert.ok(!justAfter.notes.some((n) => /Rule 19\(d\)/.test(n)), justAfter.notes.join(' | '));
  assert.ok(justAfter.notes.some((n) => n.includes('Rule 14(a)')), justAfter.notes.join(' | '));

  // Starboard first, then a port order on radar that takes over 60 s to unwind the swing: the port
  // swing is still judged at that order.
  const reversed = drill(1, (time, s) => {
    if (time === 1200) s.helm = 20;
    if (s.helm === 20 && s.heading > 28 && s.heading < 180) s.helm = 0;
    if (time === 1330) s.helm = -35;
    if (s.helm === -35 && s.heading < 320 && s.heading > 180) s.helm = 0;
  }, { visualRange: 3700, seconds: 1800 }).rows[0];
  assert.ok(reversed.notes.some((n) => n.includes('Rule 19(d)(i)')), reversed.notes.join(' | '));

  // Overtaking her on radar: a port order just before she comes into sight keeps Rule 13's exemption.
  for (const at of [800, 830]) {
    const me = settled(12), ahead = target(6, 0, 3 * NM, 0, me.speed / KN - 4 / KN);
    const row = summariseEncounters(runEncounter(me, [ahead], 1500, { riskCpa: 926, visualRange: 2000 }, (time, s) => {
      if (time === at) s.helm = -20;
      if (s.helm === -20 && s.heading < 330 && s.heading > 180) s.helm = 0;
    }))[0];
    assert.ok(!row.notes.some((n) => n.includes('Rule 19(d)(i)')), `port at ${at}: ${row.notes.join(' | ')}`);
  }

  // A round turn to starboard past 180° is still a starboard turn, not a port one.
  const round = drill(1, (time, s) => {
    if (time === 600) s.helm = 35;
    if (time === 1020) s.helm = 0;
  }, { visualRange: 100, seconds: 2200 }).rows[0];
  assert.ok(!round.notes.some((n) => n.includes('Rule 19(d)(i)')), round.notes.join(' | '));
  // A full round turn to starboard, then on round to port of the base course: that is to port.
  let swung = 0, last = null;
  const roundThenPort = drill(1, (time, s) => {
    if (last != null) swung += ((s.heading - last + 540) % 360) - 180;
    last = s.heading;
    if (time === 600) s.helm = 35;
    if (s.helm === 35 && swung >= 360) s.helm = -35;
    if (s.helm === -35 && swung <= 279) s.helm = 0;
  }, { visualRange: 100, seconds: 2200 }).rows[0];
  assert.ok(roundThenPort.notes.some((n) => n.includes('Rule 19(d)(i)')), roundThenPort.notes.join(' | '));

  // Easing the helm after she comes into sight does not move the order that began the swing.
  const eased = drill(1, (time, s) => {
    if (time === 1378) s.helm = -35;
    if (time === 1385) s.helm = -30;
    if (time === 1405) s.helm = 0;
  }, { visualRange: 3700, seconds: 1700 }).rows[0];
  assert.ok(eased.notes.some((n) => n.includes('Rule 19(d)(i)')), eased.notes.join(' | '));
});

test('debrief: stand-on collision cites Rule 17(b), and head-on return to port names time and heading', () => {
  // Stand-on holding course into a collision must cite Rule 17(b), not only approve Rule 17(a)(i).
  const standOnHit = drill(4);
  assert.ok(standOnHit.hit, 'Imazu case 4 with no orders ends in collision');
  const [hitRow] = standOnHit.rows;
  assert.equal(hitRow.score.total, 0);
  assert.ok(hitRow.notes.some((n) => n.includes('Rule 17(b)')), hitRow.notes.join(' | '));
  assert.ok(!hitRow.notes.includes('Kept course and speed as the stand-on vessel (Rule 17(a)(i)).'));
  // An early small order, then holding on into the collision, still cites Rule 17(b).
  const tapped = drill(4, (time, s) => {
    if (time === 100) s.helm = 5;
    if (time === 104) s.helm = 0;
  });
  assert.ok(tapped.hit, 'still a collision after a small tap');
  assert.ok(tapped.rows[0].notes.some((n) => n.includes('Rule 17(b)')), tapped.rows[0].notes.join(' | '));
  // A tap before she is even picked up is not counted as a response, and the collision still cites 17(b).
  {
    const own = settled(12), V = own.speed, b = 300 * Math.PI / 180, close = 16 * KN, R = 6.05 * NM;
    const ve = -close * Math.sin(b), vn = V - close * Math.cos(b);
    const tgt = target(5, R * Math.sin(b), R * Math.cos(b), (Math.atan2(ve, vn) * 180 / Math.PI + 360) % 360, Math.hypot(ve, vn) / KN);
    const log = createEncounterLog(), ctx = { riskCpa: 926 };
    let time = 0, clock = 0, hit = false;
    for (let i = 0; i < 4000 * 4 && !hit; i++) {
      if (time === 0) own.helm = 5;
      if (time === 3) own.helm = 0;
      noteOrders(log, own, time);
      stepOwnShip(own, 0.25);
      tgt.e += Math.sin(tgt.heading * Math.PI / 180) * tgt.speed * 0.25;
      tgt.n += Math.cos(tgt.heading * Math.PI / 180) * tgt.speed * 0.25;
      time += 0.25; clock += 0.25;
      if (clock >= 1) {
        clock = 0;
        // She keeps re-aiming at own ship, so only own ship's action could avoid her.
        const dx = own.e - tgt.e, dy = own.n - tgt.n, h = own.heading * Math.PI / 180;
        const ox = own.speed * Math.sin(h), oy = own.speed * Math.cos(h);
        const A = ox * ox + oy * oy - tgt.speed ** 2, B2 = 2 * (dx * ox + dy * oy), C = dx * dx + dy * dy, disc = B2 * B2 - 4 * A * C;
        if (disc >= 0) {
          const t = [(-B2 - Math.sqrt(disc)) / (2 * A), (-B2 + Math.sqrt(disc)) / (2 * A)].filter((x) => x > 0).sort((p, q) => p - q)[0];
          if (t) tgt.heading = (Math.atan2(dx + ox * t, dy + oy * t) * 180 / Math.PI + 360) % 360;
        }
        trackEncounters(log, own, [tgt], time, ctx);
      }
      if (shipsCollide(own, tgt)) { recordCollision(log, own, tgt, time, ctx); hit = true; }
    }
    const [row] = summariseEncounters(log);
    assert.ok(hit, `the re-aimed crossing vessel hits her (t ${time}, ${Math.hypot(own.e - tgt.e, own.n - tgt.n).toFixed(0)} m, own ${own.heading.toFixed(0)}° ${(own.speed / KN).toFixed(1)} kn, her ${tgt.heading.toFixed(0)}° ${(tgt.speed / KN).toFixed(1)} kn)`);
    assert.equal(row.action?.preRisk, true);
    assert.ok(row.notes.some((n) => n.includes('Rule 17(b)')), row.notes.join(' | '));
  }

  // Head-on: starboard alteration, then resuming to port of 000° before past and clear.
  const returned = drill(1, (time, s) => {
    if (time === 500) s.helm = 25;
    if (s.helm === 25 && s.heading > 45 && s.heading < 180) s.helm = 0;
    if (time === 950) s.helm = -25;
    if (s.helm === -25 && s.heading < 348 && s.heading > 180) s.helm = 0;
  }).rows[0];
  assert.equal(part(returned, 'alteration'), 0);
  assert.ok(
    returned.notes.some((n) => /At \d{2}:\d{2}:\d{2} you came back to \d{3}°, port of the original 000°, before the other vessel was past and clear/.test(n) && n.includes('Rule 14(a)')),
    returned.notes.join(' | ')
  );
});

test('target panel responsibility labels and badges for Rule 19 and Rule 14', () => {
  const spec = makeShipSpec('container', mulberry32(1), { L: 200 });
  const own = { e: 0, n: 0, heading: 0, speed: 12 * KN, spec };
  const targetAhead = { e: 0, n: 4000, heading: 180, speed: 12 * KN, status: 'underway', spec };
  const radar = assessTarget(own, targetAhead, { visualRange: VISIBILITY.fog.visual, riskCpa: 926 });
  assert.equal(responsibilityText(radar), 'Rule 19: no stand-on vessel');
  assert.equal(roleBadge(radar).role, 'radar');
  assert.notEqual(roleBadge(radar).text, 'GW');

  const headOn = assessTarget(own, targetAhead);
  assert.equal(responsibilityText(headOn), 'Both alter to starboard (Rule 14(a))');

  const crossing = assessTarget(own, { e: 3000, n: 3000, heading: 270, speed: 12 * KN, status: 'underway', spec });
  assert.equal(roleBadge(crossing).text, 'GW');
  assert.equal(responsibilityText(crossing), 'You: Give-way · She: Stand-on');
});

test('Imazu drill detects passing and missing the waypoint outside the arrival circle', () => {
  const imazu = SCENARIOS.imazu;
  assert.equal(imazu.passedWaypoint({ e: 0.87 * NM, n: 6 * NM }), true);
  assert.equal(imazu.missed({ e: 0.87 * NM, n: 6 * NM }), false);
  assert.equal(imazu.missed({ e: 0.87 * NM, n: 6 * NM + IMAZU_PAST }), true);
  assert.equal(imazu.passedWaypoint({ e: 0.2 * NM, n: 6 * NM }), false);
  assert.equal(imazu.missed({ e: 0.2 * NM, n: 6 * NM }), false);
  assert.equal(IMAZU_ARRIVE, 0.5 * NM);
  // Steering away from it: off the drill once further than at the start (12 nm) by IMAZU_PAST.
  assert.equal(imazu.strayed({ e: 4.9 * NM, n: -6 * NM }), false);
  assert.equal(imazu.strayed({ e: 5.1 * NM, n: -6 * NM }), true);
  assert.equal(imazu.strayed({ e: 0, n: 6 * NM }), false);
});

test('no duplicate ship names in any scenario, with numbered fallback when the list runs out', () => {
  for (const id of SCENARIO_IDS) {
    const scenario = SCENARIOS[id];
    for (const seed of [1, 2, 3, 4, 5]) {
      const spec = makeShipSpec('container', mulberry32(seed), { L: 220 });
      const own = createOwnShip(spec, scenario.start(spec));
      const traffic = createTraffic(scenario, { seed, density: 'heavy', own });
      const names = traffic.ships.map((s) => s.spec.name);
      assert.equal(new Set(names).size, names.length, `${id} seed ${seed}: duplicate name in ${JSON.stringify(names)}`);
    }
  }
  const rng = mulberry32(7);
  const used = new Set();
  for (let i = 0; i < 40; i++) {
    const name = uniqueShipName('container', rng, used);
    assert.equal(used.has(name), false, `duplicate generated name: ${name}`);
    used.add(name);
  }
  assert.equal(used.size, 40);
  assert.ok([...used].some((name) => /\s\d+$/.test(name)), 'falls back to numbered names once the pool is exhausted');
});

test('twin screws: the cruise ship, the pilot boat and the motor yacht have them, the bulk carrier one', () => {
  for (const [type, twin] of [['cruise', true], ['pilot', true], ['motorboat', true], ['ferry', true], ['bulk', false], ['tanker', false], ['trawler', false]]) {
    assert.equal(handlingOf({ type, L: 100, maxSpeedKn: 15 }).twin, twin, type);
  }
});
