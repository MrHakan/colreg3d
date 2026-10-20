/* ==========================================================================
   COLREG 3D — Rule database loader
   Invalid documents are rejected before they reach the catalogue or quiz.

   Keeping fetch + validation here (rather than inline in main.js) means the
   quiz and the simulator consume one already-checked structure, and a
   malformed edit to the JSON fails loudly at boot instead of silently
   producing wrong questions.
   ========================================================================== */

const DATA_URL = './data/colreg-rules.json';

/*
  Names the data file is allowed to use. Kept in sync with js/lights.js by the
  validator below, which fails loudly rather than silently drawing a light on
  a made-up arc.
*/
import { ARCS, ARC_CENTRES } from './navigation.js';
const ARC_NAMES = new Set(Object.keys(ARCS));
const CENTRE_NAMES = new Set(Object.keys(ARC_CENTRES));
const COLOURS = new Set(['white', 'red', 'green', 'yellow', 'blue']);
const SHAPES = new Set(['ball', 'cone', 'diamond', 'cylinder', 'flag-a']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && value.trim().length > 0;

/**
 * Structural and referential check over the whole document.
 * A malformed edit here would otherwise surface as a wrong quiz answer, which
 * is the worst possible failure mode for a training aid — so it is caught at
 * boot instead.
 *
 * @param {any} doc
 * @returns {string[]} human-readable problems, empty when valid
 */
export function validate(doc) {
  const problems = [];
  if (!object(doc)) return ['document is not an object'];
  if (doc.schemaVersion !== 1) problems.push('unsupported schemaVersion (expected 1)');
  if (!Array.isArray(doc.entries)) return [...problems, 'missing "entries" array'];
  if (!doc.entries.length) problems.push('entries must not be empty');
  const ids = new Set(doc.entries.filter(object).map((entry) => entry.id).filter(text));
  const seen = new Set();
  doc.entries.forEach((entry, i) => {
    const where = `entries[${i}]`;
    const fail = (message) => problems.push(`${where}: ${message}`);
    if (!object(entry)) { fail('entry is not an object'); return; }
    if (!text(entry.id)) fail('missing string id');
    else if (seen.has(entry.id)) fail(`duplicate id ${entry.id}`);
    else seen.add(entry.id);
    if (!text(entry.name)) fail('missing string name');
    for (const key of ['summary', 'category', 'status'])
      if (entry[key] !== undefined && typeof entry[key] !== 'string') fail(`${key} must be a string`);
    if (!text(entry.rule?.citation)) fail('missing rule.citation');
    if (!/^(2[3-9]|30|31)$/.test(String(entry.rule?.number))) fail('invalid rule.number');
    if (!Array.isArray(entry.lights) || !entry.lights.length) fail('missing non-empty lights array');
    else {
      const lightIds = new Set();
      entry.lights.forEach((light, j) => {
        if (!object(light)) { fail(`lights[${j}] is not an object`); return; }
        const label = `lights[${j}]`;
        for (const key of ['label', 'position'])
          if (light[key] !== undefined && typeof light[key] !== 'string') fail(`${label}: ${key} must be a string`);
        if (!text(light.id) || lightIds.has(light.id)) fail(`${label}: missing or duplicate id`);
        lightIds.add(light.id);
        if (!COLOURS.has(light.colour)) fail(`${label}: unknown colour`);
        if (!(ARC_NAMES.has(light.arc) || (Number.isFinite(light.arc) && light.arc > 0 && light.arc <= 360)))
          fail(`${label}: invalid arc`);
        if (light.arcCentre !== undefined && !(CENTRE_NAMES.has(light.arcCentre) || Number.isFinite(light.arcCentre)))
          fail(`${label}: invalid arcCentre`);
        if (light.flashing !== undefined && typeof light.flashing !== 'boolean') fail(`${label}: flashing must be boolean`);
        if (!text(light.rule)) fail(`${label}: missing rule citation`);
      });
    }
    if (!Array.isArray(entry.dayShapes)) fail('missing dayShapes array');
    else entry.dayShapes.forEach((shape, j) => {
      if (!object(shape)) { fail(`dayShapes[${j}] is not an object`); return; }
      if (shape.arrangement !== undefined && typeof shape.arrangement !== 'string') fail(`dayShapes[${j}]: arrangement must be a string`);
      if (!SHAPES.has(shape.shape)) fail(`dayShapes[${j}]: unknown shape`);
      if (!Number.isInteger(shape.count) || shape.count < 1 || shape.count > 3) fail(`dayShapes[${j}]: invalid count`);
      if (!text(shape.rule)) fail(`dayShapes[${j}]: missing rule citation`);
    });
    if (entry.quizHints !== undefined && !object(entry.quizHints)) fail('quizHints must be an object');
    const refs = entry.quizHints?.commonConfusions;
    if (refs !== undefined && !Array.isArray(refs)) fail('commonConfusions must be an array');
    else for (const ref of refs ?? []) {
      if (!ids.has(ref)) fail(`commonConfusions: unknown id ${ref}`);
    }
  });
  return problems;
}

/**
 * @returns {Promise<{pending: boolean, schemaVersion: number, entries: object[],
 *                    byRule: Map<string, object[]>, problems: string[]}>}
 */
export async function loadColregData() {
  let doc;

  try {
    const res = await fetch(DATA_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    doc = await res.json();
  } catch (err) {
    console.error('[colreg-data] load failed', err);
    return { pending: true, schemaVersion: 0, entries: [], byRule: new Map(), problems: [String(err)] };
  }

  const problems = validate(doc);
  if (problems.length) {
    console.error('[colreg-data] validation:', problems);
    return { pending: true, schemaVersion: doc.schemaVersion ?? 0, entries: [], byRule: new Map(), problems };
  }

  const byRule = new Map();
  for (const entry of doc.entries || []) {
    const key = String(entry.rule?.number ?? entry.rule ?? 'unknown');
    if (!byRule.has(key)) byRule.set(key, []);
    byRule.get(key).push(entry);
  }

  return {
    pending: (doc.entries || []).length === 0,
    schemaVersion: doc.schemaVersion ?? 0,
    entries: doc.entries || [],
    byRule,
    problems
  };
}
