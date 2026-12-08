import { inSector } from './navigation.js';

/* ── Day-shape phrasing, shared by modes B and the explanations ────────── */

export function describeShapes(entry) {
  const shapes = entry.dayShapes || [];
  if (!shapes.length) return 'No day shapes required';

  return shapes.map((s) => {
    const n = s.count > 1 ? `${s.count} ` : 'a ';
    const plural = s.count > 1 ? 's' : '';
    const name = s.shape === 'flag-a' ? 'a rigid Code flag A replica' : `${n}${s.shape}${plural}`;
    return s.arrangement ? `${name} (${s.arrangement})` : name;
  }).join(', ');
}

/* Most labels already name their colour ("All-round red (upper)"), so only
   prefix it when they don't — otherwise the prompt reads "red all-round red". */
export function phraseLight(l) {
  const label = (l.label ?? l.id).toLowerCase();
  return label.includes(l.colour) ? label : `${l.colour} ${label}`;
}

export function describeLights(entry) {
  return (entry.lights || []).map(phraseLight).join(', ');
}


/** Conservative observable signature: never offer the same visible colour counts twice. */
export function lightSignature(entry, bearing) {
  return entry.lights.filter((light) => inSector(light, bearing))
    .map((light) => `${light.colour}:${light.flashing === true ? 'flashing' : 'steady'}`).sort().join('|');
}

/** True when `parent` is a broader rule citation encompassing `child` (e.g. Rule 27(a) and Rule 27(a)(iii)). */
export function isParentRule(parent, child) {
  const p = String(parent ?? '').trim();
  const c = String(child ?? '').trim();
  if (!p || !c || p === c) return false;
  return c.startsWith(p) && c[p.length] === '(';
}

/** True when two rule citations are equal or one is a sub-paragraph of the other. */
export function rulesOverlap(a, b) {
  const x = String(a ?? '').trim();
  const y = String(b ?? '').trim();
  return x === y || isParentRule(x, y) || isParentRule(y, x);
}

export function createQuestion(mode, entries, { random = Math.random } = {}) {
  if (!entries?.length) throw new Error('Cannot create a question without validated entries');
  const rnd = (n) => Math.floor(random() * n);
  const pick = (arr) => arr[rnd(arr.length)];

  function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = rnd(i + 1);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }


  /**
   * Chooses distractors: confusable configurations first, then random padding.
   * @returns {object[]} `count` entries, excluding `correct`
   */
  function distractorsFor(correct, count, pool = entries) {
    const out = [];
    const seen = new Set([correct.id]);

    for (const id of correct.quizHints?.commonConfusions ?? []) {
      if (out.length >= count) break;
      const e = pool.find((x) => x.id === id);
      if (e && !seen.has(e.id)) { out.push(e); seen.add(e.id); }
    }

    const rest = shuffle(pool.filter((e) => !seen.has(e.id)));
    while (out.length < count && rest.length) {
      const e = rest.pop();
      out.push(e); seen.add(e.id);
    }
    return out;
  }

  /** Mode A — identify her from a random aspect. */
  function buildModeA() {
    const correct = pick(entries);
    const bearing = rnd(360);
    const range = 70 + rnd(140);

    const signature = lightSignature(correct, bearing);
    const pool = entries.filter((entry) => lightSignature(entry, bearing) !== signature);
    const options = shuffle([correct, ...distractorsFor(correct, 3, pool)]);

    return {
      mode: 'A',
      entry: correct,
      bearing,
      range,
      prompt: 'You are viewing this vessel from the bearing shown on the aspect meter. ' +
              'What is she, and what is her status?',
      options: options.map((e) => ({ id: e.id, text: e.name, entry: e })),
      correctId: correct.id,

      highlight: () => (correct.lights || []).map((l) => l.id)
    };
  }

  /** Mode B — night display in, daytime shapes out. */
  function buildModeB() {
    // Only ask about configurations whose day signal is distinctive.
    const withShapes = entries.filter((e) => (e.dayShapes || []).length);
    const correct = pick(withShapes.length ? withShapes : entries);

    const pool = distractorsFor(correct, 3);
    const texts = new Set([describeShapes(correct)]);
    const options = [{ id: correct.id, text: describeShapes(correct), entry: correct }];

    for (const e of pool) {
      const t = describeShapes(e);
      if (texts.has(t)) continue;        // never offer two identical answers
      texts.add(t);
      options.push({ id: e.id, text: t, entry: e });
    }

    // If confusables shared a day signal, pad from anywhere that differs.
    for (const e of shuffle(entries)) {
      if (options.length >= 4) break;
      const t = describeShapes(e);
      if (texts.has(t)) continue;
      texts.add(t);
      options.push({ id: e.id, text: t, entry: e });
    }

    return {
      mode: 'B',
      entry: correct,
      bearing: 20 + rnd(320),
      range: 80 + rnd(90),
      prompt: `${correct.name}. She is showing: ${describeLights(correct)}. ` +
              'By day, what shapes would she exhibit?',
      options: shuffle(options),
      correctId: correct.id,

      highlight: () => []
    };
  }

  /** Mode C — scenario in, Rule number out. */
  function buildModeC() {
    const correct = pick(entries);

    const correctRule = correct.rule.citation;
    const options = [{ id: correct.id, text: correctRule, entry: correct }];

    for (const e of [...distractorsFor(correct, 6), ...shuffle(entries)]) {
      if (options.length >= 4) break;
      if (options.some((o) => rulesOverlap(o.text, e.rule.citation))) continue;
      options.push({ id: e.id, text: e.rule.citation, entry: e });
    }

    return {
      mode: 'C',
      entry: correct,
      bearing: rnd(360),
      range: 80 + rnd(120),
      prompt: `${correct.name}. At night you observe: ${describeLights(correct)}. ` +
              'Which Rule prescribes this display?',
      options: shuffle(options),
      correctId: correct.id,

      highlight: () => (correct.lights || []).map((l) => l.id)
    };
  }


  const builder = { A: buildModeA, B: buildModeB, C: buildModeC }[mode];
  if (!builder) throw new Error(`Unknown quiz mode: ${mode}`);
  return builder();
}
