import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate, loadColregData } from '../js/colreg-data.js';
import { loadPreferences, loadProgress, readStored, writeStored, PROGRESS_KEY } from '../js/storage.js';
import { ARCS, ARC_CENTRES, inSector, resolveLight } from '../js/navigation.js';
import { classifyEncounter } from '../js/encounter.js';
import { createQuestion, lightSignature, describeShapes, isParentRule, rulesOverlap } from '../js/quiz-core.js';
import { toSceneConfig, dayShapeLayout, buildDayShape, STARBOARD_X } from '../js/lights.js';
import { formatTime, roleLabels } from '../js/simulator.js';
import { heapLevel, makeClouds, makeRipples } from '../js/scene.js';
import { buildWorld } from '../js/sim-world.js';
import * as THREE from '../vendor/three/three.module.min.js';
const doc = JSON.parse(readFileSync(new URL('../data/colreg-rules.json', import.meta.url)));
const memory = (value) => ({ getItem: () => JSON.stringify(value), setItem() {} });
const encounter = (values) => classifyEncounter({ range: 600, relBearing: 0, targetHeading: 180, targetSpeed: 12, ...values });

test('validation reports arbitrary malformed documents without throwing', () => {
  for (const value of [null, [], {}, { entries: null }, { entries: [null, [], 7, 'bad'] }])
    assert.ok(validate(value).length);
  assert.deepEqual(validate(doc), []);
  for (const mutate of [
    (entry) => { entry.lights = [null]; },
    (entry) => { entry.dayShapes = {}; },
    (entry) => { entry.lights[0].label = 123; },
    (entry) => { entry.quizHints = []; },
    (entry) => { entry.dayShapes = [{ shape: 'ball', count: 1, rule: 'Rule 30', arrangement: 42 }]; },
    (entry) => { entry.dayShapes = [null]; },
    (entry) => { entry.lights[0].arc = -1; },
    (entry) => { entry.lights[0].arc = Infinity; },
    (entry) => { entry.lights[0].arcCentre = NaN; },
    (entry) => { entry.lights.push(entry.lights[0]); },
    (entry) => { entry.quizHints.commonConfusions = {}; },
    (entry) => { entry.quizHints.commonConfusions = ['missing']; },
    (entry) => { entry.dayShapes = [{ shape: 'ball', count: 0 }]; }
  ]) {
    const copy = structuredClone(doc); mutate(copy.entries[0]);
    assert.ok(validate(copy).length);
  }
});

test('the loader rejects invalid data rather than handing it to a quiz', async () => {
  const fetch = globalThis.fetch;
  const error = console.error;
  try {
    console.error = () => {};
    globalThis.fetch = async () => new Response(JSON.stringify({ schemaVersion: 1, entries: [null] }));
    const result = await loadColregData();
    assert.equal(result.pending, true); assert.deepEqual(result.entries, []);
  } finally { globalThis.fetch = fetch; console.error = error; }
});

test('preferences and progress recover from corrupt, blocked, and incompatible storage', () => {
  for (const value of [null, [], 1, 'bad', { perRule: null }, { perRule: [null] }]) {
    assert.equal(loadPreferences(memory(value)).mode, 'learn');
    assert.ok(loadProgress(memory(value)).perRule);
  }
  const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.deepEqual(readStored('x', blocked), {});
  assert.equal(writeStored('x', {}, blocked), false);
  assert.equal(loadPreferences(blocked).daylight, 'night');
  const bad = memory({ mode: 'broken', shapes: 'false', answered: -2, correct: 999,
    best: '1000', perRule: { 27: { seen: 5, missed: 100 }, bad: null } });
  assert.equal(loadPreferences(bad).shapes, false);
  assert.equal(loadProgress(bad).correct, 0);
  assert.deepEqual(loadProgress(bad).perRule, { 27: { seen: 5, missed: 5 } });
  assert.equal(PROGRESS_KEY, 'colreg3d:quiz'); // retain existing learner progress
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('SecurityError'); } });
    assert.equal(loadPreferences().mode, 'learn'); assert.equal(writeStored('x', {}), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor); else delete globalThis.localStorage;
  }
});

test('every configuration uses the same arc resolver in renderer and quiz', () => {
  for (const entry of doc.entries) {
    const config = toSceneConfig(entry);
    entry.lights.forEach((light, index) => {
      const resolved = resolveLight(light);
      assert.equal(config.lights[index].arc, resolved.arc);
      assert.equal(config.lights[index].centre, resolved.centre);
      assert.equal(config.lights[index].flashing, light.flashing === true);
      for (let bearing = 0; bearing < 360; bearing += 0.5)
        assert.equal(inSector(light, bearing), inSector(config.lights[index], bearing));
    });
  }
  assert.equal(ARCS.SIDELIGHT, 112.5); assert.equal(ARC_CENTRES.SIDELIGHT_STBD, 56.25);
});

test('6,000 seeded questions have one answer, unique labels, and distinguishable night signals', () => {
  let seed = 123456;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (const mode of ['A', 'B', 'C']) for (let i = 0; i < 2000; i++) {
    const question = createQuestion(mode, doc.entries, { random });
    assert.equal(question.options.length, 4);
    assert.equal(question.options.filter((option) => option.id === question.correctId).length, 1);
    assert.equal(new Set(question.options.map((option) => option.text)).size, 4);
    if (mode === 'A') {
      const correct = lightSignature(question.entry, question.bearing);
      for (const option of question.options.filter((option) => option.id !== question.correctId))
        assert.notEqual(lightSignature(option.entry, question.bearing), correct);
    }
    if (mode === 'C') {
      for (let a = 0; a < question.options.length; a++) {
        for (let b = a + 1; b < question.options.length; b++) {
          assert.equal(rulesOverlap(question.options[a].text, question.options[b].text), false,
            `overlapping rule options: ${question.options[a].text} vs ${question.options[b].text}`);
        }
      }
    }
  }
});

test('encounter geometry is rotation-invariant and rejects impossible inputs', () => {
  for (const values of [{ range: 0 }, { targetSpeed: -1 }, { ownSpeed: NaN }, { relBearing: Infinity }])
    assert.throws(() => encounter(values));
  const baseline = encounter({ relBearing: 55, targetHeading: 300 });
  for (let rotation = 0; rotation < 360; rotation += 5) {
    const rotated = encounter({ relBearing: 55, ownHeading: rotation, targetHeading: 300 + rotation });
    assert.equal(rotated.rule, baseline.rule);
    assert.ok(Math.abs(rotated.cpa - baseline.cpa) < 1e-9);
    assert.ok(Math.abs(rotated.tcpa - baseline.tcpa) < 1e-9);
  }
  assert.equal(encounter({ targetHeading: 0 }).situation, 'Range steady');
});

test('overtaking follows relative motion, including equal-speed converging courses', () => {
  const result = encounter({ relBearing: 0, targetHeading: 30, targetSpeed: 12 });
  assert.equal(result.rule, 'Rule 13(a)'); assert.equal(result.ownRole, 'giveway');
  const boundary = encounter({ relBearing: 0, targetHeading: 67.5, targetSpeed: 6 });
  assert.equal(boundary.rule, 'Rule 13(c)');
  assert.equal(encounter({ relBearing: 180, targetHeading: 180 }).rule, 'Rule 7');
});

test('day-shape geometry faces and mounts the prescribed signals', () => {
  const pair = dayShapeLayout({ shape: 'cone', count: 2, arrangement: 'apexes-together' });
  assert.equal(pair[0].rotation, Math.PI); assert.equal(pair[1].rotation, 0);
  assert.ok(Math.abs(pair[0].position[1] - pair[1].position[1] - 2.2) < 1e-9);
  assert.equal(dayShapeLayout({ shape: 'cone', count: 1, arrangement: 'apex downwards' })[0].rotation, Math.PI);
  const mine = doc.entries.find((entry) => entry.id === 'mine-clearance');
  const layout = dayShapeLayout(mine.dayShapes[0]);
  assert.ok(layout[1].position[0] > 0 && layout[2].position[0] < 0);
  assert.equal(layout[1].position[1], layout[2].position[1]);
  const diamond = buildDayShape(THREE, { shape: 'diamond', count: 1 }, 1);
  const bounds = new THREE.Box3().setFromObject(diamond);
  assert.ok(Math.abs(bounds.getCenter(new THREE.Vector3()).y - dayShapeLayout({ count: 1 }, 1)[0].position[1]) < 1e-5);
  const diving = doc.entries.find((entry) => entry.rule.citation === 'Rule 27(e)');
  assert.equal(diving.dayShapes[0].shape, 'flag-a');
  assert.equal(buildDayShape(THREE, diving.dayShapes[0], 0).children[0].children.length, 2);
});

test('TCPA display rounds minutes without printing 60 seconds', () => {
  assert.equal(formatTime(59.6), '1m 00s'); assert.equal(formatTime(119.6), '2m 00s');
  assert.equal(formatTime(Infinity), '—');
});

test('Rule 27(d) dredger includes obstruction balls and safe-pass diamonds in data, 3D layout and quiz', () => {
  const dredger = doc.entries.find((entry) => entry.id === 'ram-dredging');
  const ram = doc.entries.find((entry) => entry.id === 'ram');
  const obstruction = dredger.dayShapes.find((s) => s.arrangement?.includes('obstruction side'));
  const safepass = dredger.dayShapes.find((s) => s.arrangement?.includes('safe-pass side'));
  assert.equal(obstruction?.shape, 'ball');
  assert.equal(obstruction?.count, 2);
  assert.equal(obstruction?.rule, 'Rule 27(d)(i)');
  assert.equal(safepass?.shape, 'diamond');
  assert.equal(safepass?.count, 2);
  assert.equal(safepass?.rule, 'Rule 27(d)(ii)');
  assert.notEqual(describeShapes(dredger), describeShapes(ram));
  assert.match(describeShapes(dredger), /2 balls.*obstruction side/);
  assert.match(describeShapes(dredger), /2 diamonds.*safe-pass side/);
  const obsLayout = dayShapeLayout(obstruction, 3);
  const safeLayout = dayShapeLayout(safepass, 5);
  assert.equal(obsLayout.length, 2);
  assert.equal(safeLayout.length, 2);
  assert.equal(Math.sign(obsLayout[0].position[0]), -Math.sign(STARBOARD_X), 'obstruction balls on port side matching red lights');
  assert.equal(Math.sign(safeLayout[0].position[0]), Math.sign(STARBOARD_X), 'safe-pass diamonds on starboard side matching green lights');
  assert.ok(obsLayout[0].position[1] > obsLayout[1].position[1], 'obstruction balls in a vertical line');
  assert.ok(safeLayout[0].position[1] > safeLayout[1].position[1], 'safe-pass diamonds in a vertical line');
  assert.equal(buildDayShape(THREE, obstruction, 3).children.length, 2);
  assert.equal(buildDayShape(THREE, safepass, 5).children.length, 2);
});

test('rule citation parent/sub-paragraph detection prevents ambiguous Rule quiz options', () => {
  assert.equal(isParentRule('Rule 27(a)', 'Rule 27(a)(iii)'), true);
  assert.equal(isParentRule('Rule 29(a)', 'Rule 29(a)(iii)'), true);
  assert.equal(isParentRule('Rule 27(b)', 'Rule 27(b)(iii)'), true);
  assert.equal(isParentRule('Rule 26(c)', 'Rule 26(c)(ii)'), true);
  assert.equal(isParentRule('Rule 27(a)', 'Rule 27(b)'), false);
  assert.equal(isParentRule('Rule 27(a)', 'Rule 27(a)'), false);
  assert.equal(isParentRule('Rule 2', 'Rule 27(a)'), false);
  assert.equal(rulesOverlap('Rule 27(a)', 'Rule 27(a)(iii)'), true);
  assert.equal(rulesOverlap('Rule 27(a)(iii)', 'Rule 27(a)'), true);
});

test('Encounters role labels show both altering to starboard for head-on', () => {
  const headOn = roleLabels(encounter({ relBearing: 0, targetHeading: 180 }));
  assert.equal(headOn.own, 'Both alter to starboard (Rule 14(a))');
  assert.equal(headOn.target, 'Both alter to starboard (Rule 14(a))');
  const crossing = roleLabels(encounter({ relBearing: 55, targetHeading: 300 }));
  assert.match(crossing.own, /^Give-way/);
  assert.match(crossing.target, /^Stand-on/);
});

test('the ripple tile repeats without a seam, lies level on the whole and runs with the wind', () => {
  const size = 64, d = makeRipples(size), at = (x, y, c) => d[((y % size) * size + (x % size)) * 4 + c];
  assert.equal(d.length, size * size * 4);
  assert.deepEqual(makeRipples(size), d, 'the same tile every time');
  for (let c = 0; c < 4; c++) {
    let sum = 0, inside = 0, seam = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        sum += at(x, y, c);
        const step = (at(x + 1, y, c) - at(x, y, c)) ** 2 + (at(x, y + 1, c) - at(x, y, c)) ** 2;
        if (x === size - 1 || y === size - 1) seam += step / (2 * size - 1); else inside += step / (size - 1) ** 2;
      }
    }
    assert.ok(Math.abs(sum / (size * size) - 127.5) < 3, `channel ${c} is level: ${sum / (size * size)}`);
    assert.ok(seam < inside * 1.6, `channel ${c} has no seam: ${seam.toFixed(0)} against ${inside.toFixed(0)}`);
  }
  // The crests lie across the wind: the slope along it (R) changes faster along the wind than across it.
  let along = 0, across = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { along += Math.abs(at(x + 1, y, 0) - at(x, y, 0)); across += Math.abs(at(x, y + 1, 0) - at(x, y, 0)); }
  assert.ok(along > across * 1.15, `${along} against ${across}`);
});

test('the cloud tile repeats without a seam, is the same every time, and the sky fills as the weather asks', () => {
  const size = 128, d = makeClouds(size), at = (x, y, c) => d[((y % size) * size + (x % size)) * 4 + c];
  assert.equal(d.length, size * size * 4);
  assert.deepEqual(makeClouds(size), d, 'the same tile every time');
  for (let c = 0; c < 4; c++) {
    let lo = 255, hi = 0, inside = 0, seam = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        lo = Math.min(lo, at(x, y, c)); hi = Math.max(hi, at(x, y, c));
        const step = (at(x + 1, y, c) - at(x, y, c)) ** 2 + (at(x, y + 1, c) - at(x, y, c)) ** 2;
        if (x === size - 1 || y === size - 1) seam += step / (2 * size - 1); else inside += step / (size - 1) ** 2;
      }
    }
    assert.deepEqual([lo, hi], [0, 255], `channel ${c} uses its whole range`);
    assert.ok(seam < inside * 1.6, `channel ${c} has no seam: ${seam.toFixed(0)} against ${inside.toFixed(0)}`);
  }
  // As the shader has it (heapFrom), with the billows level: how much of the sky a heap stands over.
  const filled = (cloud) => {
    let n = 0;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (at(x, y, 0) / 255 + (at(x, y, 3) / 255 - 0.5) * (0.55 - 0.33 * cloud) > heapLevel(cloud)) n++;
    return n / (size * size);
  };
  assert.equal(filled(0), 0, 'a clear sky');
  const amounts = [0.2, 0.45, 0.8, 1].map(filled);
  for (const [i, [lo, hi]] of [[0.04, 0.2], [0.18, 0.42], [0.5, 0.75], [0.9, 1]].entries()) assert.ok(amounts[i] >= lo && amounts[i] <= hi, `the sky filled: ${amounts}`);
});

test('the finer ground near a shore finds what the coarse grid misses and leaves no crack', () => {
  // A straight coast on the west, and off it an islet that falls between the coarse grid's lines.
  const heightAt = (e, n) => Math.max(-20, Math.min(60, (-600 - e) * 0.05), 12 - Math.hypot(e - 340, n - 360) / 6);
  const scenario = { id: 'shore', heightAt, terrain: { e0: -2000, e1: 2000, n0: -2000, n1: 2000, step: 250 }, aids: () => [] };
  const world = (terrain, lite = false) => buildWorld(THREE, { ...scenario, terrain }, { lite, glowTexture: new THREE.Texture(), materials: {} });
  const coarse = world(scenario.terrain), fine = world({ ...scenario.terrain, fine: 50 });
  const islet = [340, 360];
  assert.ok(coarse.groundAt(...islet) < 0, 'the coarse grid has no islet');
  // Its top is 12 m, and lies between the 50 m lines.
  assert.ok(fine.groundAt(...islet) > 7, `the finer one has it: ${fine.groundAt(...islet)}`);
  const count = (w) => w.group.getObjectByName('terrain').geometry.index.count / 3;
  assert.ok(count(fine) > count(coarse));
  assert.equal(count(world({ ...scenario.terrain, fine: 50 }, true)), count(world(scenario.terrain, true)), 'Lite FX keeps the coarse grid');
  // Every edge above the sea's floor joins two triangles, unless it lies on the box's own side.
  const { index, attributes: { position: p } } = fine.group.getObjectByName('terrain').geometry;
  const edges = new Map();
  for (let i = 0; i < index.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => index.getX(i + k));
    assert.ok((p.getX(b) - p.getX(a)) * (p.getZ(c) - p.getZ(a)) - (p.getZ(b) - p.getZ(a)) * (p.getX(c) - p.getX(a)) < 0, 'faces up');
    for (const [u, v] of [[a, b], [b, c], [c, a]]) { const key = u < v ? `${u},${v}` : `${v},${u}`; edges.set(key, (edges.get(key) ?? 0) + 1); }
  }
  const rim = (i) => Math.abs(p.getX(i)) > 1999 || Math.abs(p.getZ(i)) > 1999;
  for (const [key, uses] of edges) {
    const [a, b] = key.split(',').map(Number);
    if (uses !== 2) assert.ok(uses === 1 && ((rim(a) && rim(b)) || Math.max(p.getY(a), p.getY(b)) < -4.9), `${key} is used ${uses} times`);
  }
});
