// Vessels that hold their course and speed (an instructor's targets, holdsCourse) among the AI traffic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KN, NM, SCENARIOS, STRAIT, mulberry32, makeShipSpec, createOwnShip, createTraffic, entity, distance, hullClearance
} from '../js/sim-core.js';

const RAD = Math.PI / 180;
const dAng = (a, b) => ((b - a + 540) % 360) - 180;

/** Open-sea traffic with nothing in it but what a test adds. */
function emptySea() {
  const spec = makeShipSpec('container', mulberry32(1), { L: 220 });
  const traffic = createTraffic(SCENARIOS.imazu, { seed: 1, own: createOwnShip(spec, SCENARIOS.imazu.start(spec)) });
  for (const s of [...traffic.ships]) traffic.remove(s.id);
  return traffic;
}

/** A vessel on a straight course that holds it, as bridge3d's instructor places one. */
function held(type, seed, { e, n, course, kn, L }) {
  const s = entity(type, mulberry32(seed), {
    mode: 'route', loop: 'once', speedKn: kn, heading: course, L,
    route: [[e, n], [e + Math.sin(course * RAD) * 60000, n + Math.cos(course * RAD) * 60000]]
  });
  s.speed = s.targetSpeed;
  s.holdsCourse = true;
  return s;
}

const ai = (seed, { e, n, course, kn, L }) => entity('container', mulberry32(seed), {
  mode: 'route', speedKn: kn, L,
  route: [[e, n], [e + Math.sin(course * RAD) * 60000, n + Math.cos(course * RAD) * 60000]]
});

test('traffic: a vessel that holds her course keeps her course and speed, and the traffic keeps clear by the rules', () => {
  // She crosses from the AI ship's starboard (the AI gives way, Rule 15), then from her port side
  // (she is the give-way vessel and does nothing: the AI stand-on acts, Rule 17(a)(ii)).
  for (const [from, course] of [[3000, 270], [-3000, 90]]) {
    const traffic = emptySea();
    const other = traffic.add(ai(5, { e: 0, n: -4200, course: 0, kn: 14, L: 200 }));
    const her = traffic.add(held('tanker', 3, { e: from, n: 0, course, kn: 10, L: 180 }));
    let least = Infinity;
    for (let t = 0; t < 1500; t += 0.5) {
      traffic.step(0.5, null);
      assert.ok(Math.abs(dAng(course, her.heading)) < 1e-9, `she held ${course}°, not ${her.heading.toFixed(2)}°`);
      assert.ok(Math.abs(her.speed - 10 * KN) < 1e-9, `she held 10 kn, not ${(her.speed / KN).toFixed(2)} kn`);
      least = Math.min(least, hullClearance(other, her));
    }
    // The guide: the AI vessel passes her a ship length (200 m) clear, hull to hull.
    assert.ok(least > 200, `crossing from ${from > 0 ? 'starboard' : 'port'}: ${Math.round(least)} m hull to hull`);
  }
});

test('traffic: a stopped vessel that holds her course is passed clear and never swung', () => {
  // Open sea: a 288 m ship at 14 kn bound straight for a stopped 235 m tanker, lying any way.
  // The guide (from a seeded probe: least 0.41 nm): 0.3 nm centre to centre, and no stopping.
  for (const off of [-200, 0, 200]) {
    for (const heading of [0, 45, 90]) {
      const traffic = emptySea();
      const other = traffic.add(ai(5, { e: off, n: -6000, course: 0, kn: 14, L: 288 }));
      const her = traffic.add(held('tanker', 3, { e: 0, n: 0, course: heading, kn: 0, L: 235 }));
      let least = Infinity, slowest = Infinity;
      for (let t = 0; t < 1500; t += 0.5) {
        traffic.step(0.5, null);
        least = Math.min(least, distance(other, her));
        slowest = Math.min(slowest, other.speed);
      }
      assert.ok(least > 0.3 * NM, `offset ${off} m, she lies ${heading}°: ${Math.round(least)} m centre to centre`);
      assert.ok(slowest > 5 * KN, `offset ${off} m, she lies ${heading}°: the AI slowed to ${(slowest / KN).toFixed(1)} kn`);
      assert.equal(her.heading, heading);
      assert.deepEqual([her.e, her.n, her.speed], [0, 0, 0]);
    }
  }
  // The strait in heavy traffic: a stopped 235 m tanker lying across the northbound lane.
  // The guides (seeded probe, 24 seeds: least 234 m; waits mostly under 7 minutes): every AI ship
  // 150 m clear, hull to hull, and none kept waiting 10 minutes for the gap beside her (seeds 4 and 5
  // locked for 35 minutes before the vessels took turns).
  for (const seed of [1, 2, 4, 5]) {
    const scenario = SCENARIOS.strait;
    const spec = makeShipSpec('container', mulberry32(seed), { L: 220 });
    const own = createOwnShip(spec, scenario.start(spec));
    Object.assign(own, { speed: 0, telegraph: 0, e: STRAIT.centre(-2000) + 4000, n: -2000 });   // ashore, out of it
    const traffic = createTraffic(scenario, { seed, density: 'heavy', own });
    const n0 = 1500, e0 = STRAIT.centre(n0) + 0.4 * STRAIT.laneHalf(n0);
    const her = traffic.add(held('tanker', seed + 70, { e: e0, n: n0, course: 90, kn: 0, L: 235 }));
    const placedBy = new Set(traffic.ships.filter((s) => s !== her && distance(s, her) < 1500).map((s) => s.id));
    let least = Infinity, passed = 0;
    const stopped = new Map();
    for (let t = 0; t < 2400; t += 0.5) {
      traffic.step(0.5, own);
      for (const s of traffic.ships) {
        if (s === her || placedBy.has(s.id) || s.mode !== 'route' || s.towedBy || distance(s, her) > 1500) continue;
        least = Math.min(least, hullClearance(s, her));
        passed++;
        if (s.speed < 0.5 * KN && !s.ferry && distance(s, her) < 1000) stopped.set(s.id, (stopped.get(s.id) ?? 0) + 0.5);
      }
    }
    assert.ok(passed > 0, 'traffic came by');
    assert.ok(least > 150, `seed ${seed}: ${Math.round(least)} m hull to hull`);
    const longest = Math.max(0, ...stopped.values());
    assert.ok(longest < 600, `seed ${seed}: an AI ship waited ${longest} s`);
    assert.equal(her.heading, 90, 'she was not swung');
    assert.deepEqual([her.e, her.n], [e0, n0], 'she was not moved');
  }
});

test('traffic: a vessel that holds her course, slow or stopped, turns by gathering way', () => {
  // A 235 m tanker lying stopped, ordered from 000 to 180: she kicks ahead and comes round on a
  // turning circle instead of pivoting on the spot, then settles back to her ordered 0 kn.
  const turn = (kn, flag) => {
    const traffic = emptySea();
    const her = traffic.add(held('tanker', 3, { e: 0, n: 0, course: 0, kn, L: 235 }));
    her.holdsCourse = flag;
    her.route = [[0, 0], [0, -60000]];
    her.wp = 1;
    let t = 0;
    for (; t < 3600 && Math.abs(dAng(her.heading, 180)) > 1; t += 0.5) traffic.step(0.5, null);
    return { traffic, her, t };
  };
  const { traffic, her, t } = turn(0, true);
  assert.ok(t < 1800, `round in ${t} s`);
  assert.ok(Math.hypot(her.e, her.n) > 235, `she made ${Math.round(Math.hypot(her.e, her.n))} m, more than her length`);
  for (let k = 0; k < 3600; k += 0.5) traffic.step(0.5, null);
  assert.ok(her.speed < 0.05 * KN, `back to her ordered 0 kn, not ${(her.speed / KN).toFixed(2)} kn`);
  assert.ok(Math.abs(dAng(her.heading, 180)) < 1);
  // At service speed she turns as the rest of the traffic does.
  assert.ok(Math.abs(turn(12, true).t - turn(12, false).t) <= 1);
});
