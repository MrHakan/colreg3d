/**
 * Encounter debrief. For every vessel that posed a risk of collision it
 * records, on simulation time: when the risk first showed, the CPA and TCPA
 * predicted then, the first helm or engine order given while she was a
 * contact (with your role, her bearing and the CPA/TCPA last seen before
 * it), when the ship actually answered, and the passing distance and least
 * hull clearance achieved. It also keeps the Rule 13(d) memory: an
 * overtaking stays an overtaking until the two are finally past and clear.
 *
 * The summary describes what happened. It cannot know what an order was
 * meant for: an order given before the risk showed, or while several
 * contacts were open, is shown as observed, not as a proven response. The
 * timing and size thresholds are this exercise's guides, not COLREG numbers.
 *
 * Each card also carries a score out of 100, after the rubric of
 * captv89/autonomous-vessel-navigation (src/evaluation/colregs.py, MIT; see
 * THIRD_PARTY_NOTICES): early and readily apparent action as the give-way
 * vessel, a turn to starboard head-on, course and speed held as the stand-on
 * vessel, no turn to port for a radar-only contact forward of the beam, and
 * the passing distance judged against own ship's domain (domain.js). The
 * weights are this exercise's guides too.
 * Pure module: no DOM and no Three.js, so it runs under node tests.
 */

import { assessTarget, hullClearance, distance, telegraphEntry, NM, KN } from './sim-core.js';
import { angleDelta, norm360 } from './navigation.js';
import { safeDistance, domainRange, domainWhere, DOMAIN_SHAPE } from './domain.js';

const RAD = Math.PI / 180;
/** Orders this long before the risk first showed are shown, as given before risk (s). */
const LEAD = 30;
/** Further orders within this time of the first are counted with it (s). */
const BURST = 10;
/** Contacts are picked up within this range (m). */
const PICKUP = 6 * NM;
/** The range must keep opening this long before a contact counts as passed (s). */
const OPEN_HOLD = 60;
/** A turn this large, or this much speed lost, is the ship answering (deg, fraction). */
const ANSWER_TURN = 10, ANSWER_SLOW = 0.2;
/** A swing off the base course begins at this many degrees (deg). */
const SWING_START = 1;
/** A helm order this long before a swing began is taken as the order that started it (s). */
const SWING_ORDER = 60;
/** Exercise guides: early and late action by minutes to CPA, and a readily apparent alteration. */
export const GUIDES = Object.freeze({
  earlyMin: 8, lateMin: 4, earlyMinNarrow: 4, lateMinNarrow: 2, apparentTurn: 30, apparentSlow: 0.5,
  /** The smallest alteration of course the score counts (deg). */
  minTurn: 10,
  /** This many small alterations before a real one is nibbling. */
  nibbles: 2,
  /** A stand-on vessel's passage counts as safe while she stays this far out in the domain. */
  standOnSafe: 0.8,
  /** A stand-on vessel with no order still holds on while her speed changes by less than this fraction. */
  heldSpeed: 0.2
});

/** Score weights by role: this exercise's guides, after the captv89 rubric. */
export const SCORE_WEIGHTS = Object.freeze({
  giveway: Object.freeze({ early: 0.3, alteration: 0.3, domain: 0.4 }),
  headon: Object.freeze({ alteration: 0.5, domain: 0.5 }),
  overtaking: Object.freeze({ domain: 1 }),
  standon: Object.freeze({ held: 0.4, domain: 0.6 }),
  radar: Object.freeze({ early: 0.3, avoid: 0.3, domain: 0.4 }),
  other: Object.freeze({ domain: 1 })
});

/* An alteration is under way while the rate of turn is at least TURNING (deg/s); a pause of
   TURN_GAP (s) ends it, and one under TURN_MIN (deg) is steering, not an alteration. */
const TURNING = 0.05, TURN_GAP = 20, TURN_MIN = 2;

export function createEncounterLog() {
  return {
    contacts: new Map(), list: [], orders: [], cursor: 0, overtaking: new Map(), last: null,
    turns: [], turn: null, heading: null
  };
}

function closeTurn(log) {
  const t = log.turn;
  log.turn = null;
  const delta = angleDelta(t.from, t.to);
  if (Math.abs(delta) >= TURN_MIN) log.turns.push({ start: t.start, end: t.end, delta });
}

/* Own ship's alterations of course, from her rate of turn. */
function noteTurns(log, own, time) {
  const rot = own.rot ?? 0;
  const t = log.turn;
  if (Math.abs(rot) >= TURNING) {
    const dir = Math.sign(rot);
    if (t && t.dir === dir) { t.end = time; t.to = own.heading; }
    else {
      if (t) closeTurn(log);
      log.turn = { dir, start: time, end: time, from: log.heading ?? own.heading, to: own.heading };
    }
  } else if (t && time - t.end > TURN_GAP) {
    t.to = own.heading;   // the swing carries on while the turn dies away
    closeTurn(log);
  }
  log.heading = own.heading;
}

/**
 * Records helm and telegraph orders. Call once per simulation step, before
 * the step, with the time the order took effect.
 */
export function noteOrders(log, own, time) {
  const helm = Math.round(own.helm ?? 0), telegraph = own.telegraph;
  const last = log.last;
  log.last = { helm, telegraph };
  if (!last) return;
  if (helm !== last.helm) log.orders.push({ index: log.orders.length, time, kind: 'helm', value: helm, from: last.helm });
  if (telegraph !== last.telegraph) log.orders.push({ index: log.orders.length, time, kind: 'engine', value: telegraph, from: last.telegraph });
}

/** Rule 19 contacts have no stand-on vessel: their role is 'radar'. */
const roleOf = (a) => (a.rule === 'Rule 19' ? 'radar' : a.ownRole);

/** The overtaking memory as assessTarget reads it: id -> 'own' | 'target'. */
export function overtakingView(log) {
  return { get: (id) => log.overtaking.get(id)?.who };
}

/* Rule 13(d) memory: who is overtaking whom, until finally past and clear. */
function updateOvertaking(log, own, ship, a, range, time) {
  const memo = log.overtaking.get(ship.id);
  const startsNow = a.rule === 'Rule 13(a)' || a.rule === 'Rule 13(c)' || (a.rule === 'Rule 19' && a.overtaking);
  if (startsNow && !memo) {
    const who = a.rule === 'Rule 19' ? a.overtaking : a.ownRole === 'giveway' ? 'own' : a.ownRole === 'standon' ? 'target' : null;
    if (who) log.overtaking.set(ship.id, { who, openSince: null });
    return;
  }
  if (!memo) return;
  // Finally past and clear: the overtaking vessel has drawn ahead of the
  // other along the overtaken vessel's heading, with sea room between them,
  // and the range has kept opening; or they are far apart and opening.
  const [ahead, behind] = memo.who === 'own' ? [own, ship] : [ship, own];
  const h = behind.heading * RAD;
  const along = (ahead.e - behind.e) * Math.sin(h) + (ahead.n - behind.n) * Math.cos(h);
  const opening = !a.closing && a.tcpa <= 0;
  memo.openSince = opening ? memo.openSince ?? time : null;
  const held = memo.openSince != null && time - memo.openSince >= OPEN_HOLD / 2;
  const room = 2 * (own.spec.L + ship.spec.L);
  if (held && ((along > (own.spec.L + ship.spec.L) / 2 && range > room) || range > 3 * NM)) log.overtaking.delete(ship.id);
}

function newContact(s, a, own, time, ctx, riskCpa) {
  return {
    id: s.id, name: s.spec.name, firstRisk: time, narrow: !!ctx.narrow, riskCpa,
    rule: a.rule, situation: a.situation, role: roleOf(a), relBearing: a.relBearing,
    cpa0: a.cpa, tcpa0: a.tcpa, heading0: own.heading, lastHeading: own.heading, turnSum: 0, speed0: Math.max(0, own.speed), tgtHeading0: s.heading,
    tgtSpeed0: Math.max(0, s.speed ?? 0), cpaLog: [], track: null, action: null, orders: 0, response: null,
    maxTurn: 0, maxStbd: 0, maxPort: 0, maxSlow: 0, maxGain: 0, sightAt: null, unseen: false,
    minRange: Infinity, minClear: Infinity, minClearAt: time, openSince: null, passedAt: null,
    lost: false, collided: false, firstTurn: null, portAt: null, radarWrong: null, swing: null, minDomain: Infinity, domainAt: null
  };
}

/* The deepest she came into own ship's domain. */
function noteDomain(c, own, s, safe, time) {
  const d = domainRange(own, s, safe);
  if (d.r < c.minDomain) {
    c.minDomain = d.r;
    c.domainAt = { time, r: d.r, ahead: d.ahead, starboard: d.starboard, safe };
  }
}

function sample(a, s, time) {
  return {
    time, cpa: a.cpa, tcpa: a.tcpa, rel: a.relBearing, role: roleOf(a), rule: a.rule, situation: a.situation,
    tgtHeading: s.heading, tgtSpeed: Math.max(0, s.speed ?? 0),
    overtaking: a.rule === 'Rule 19' ? a.overtaking ?? null : null
  };
}

/** How far back the CPA trend is read when an order is given (s). */
const TREND = 90;

/* The first order a contact saw, with what was known just before it. */
function creditOrder(c, o, preRisk) {
  c.orders++;
  if (c.action) return;
  const t = c.track;
  // The widest CPA predicted over the last TREND seconds: it is only opening if not below that
  // (1 m allows for roundoff in a steady CPA) and her action has already taken it clear of a
  // close-quarters pass.
  let cpaPeak = t.cpa;
  for (const [at, cpa] of c.cpaLog) if (at >= o.time - TREND) cpaPeak = Math.max(cpaPeak, cpa);
  c.action = {
    index: o.index, time: o.time, kind: o.kind, value: o.value, preRisk,
    tcpa: Math.max(0, t.tcpa - (o.time - t.time)), cpa: t.cpa, role: t.role, relBearing: t.rel,
    rule: t.rule, situation: t.situation, targetTurn: angleDelta(c.tgtHeading0, t.tgtHeading),
    targetSlow: c.tgtSpeed0 > 0.5 * KN ? 1 - t.tgtSpeed / c.tgtSpeed0 : 0,
    overtaking: t.overtaking, inSight: t.role !== 'radar', cpaPeak
  };
}

/* Orders since the last update go to the contacts that were open before them. */
function flushOrders(log) {
  for (; log.cursor < log.orders.length; log.cursor++) {
    const o = log.orders[log.cursor];
    for (const c of log.contacts.values()) if (c.passedAt == null && !c.lost && !c.collided) creditOrder(c, o, false);
  }
}

/**
 * Updates the contacts. Call about once a simulated second.
 * @param {{narrow?: boolean, visualRange?: number, riskCpa?: number, safeDistance?: number}} ctx
 *   as for assessTarget; `safeDistance` sizes own ship's domain (m), else domain.js picks it
 */
export function trackEncounters(log, own, ships, time, ctx = {}) {
  const riskCpa = ctx.riskCpa ?? 926;
  const pickup = ctx.pickup ?? PICKUP;   // the drill sees her targets from the start
  const safe = ctx.safeDistance ?? safeDistance(own.spec, { narrow: !!ctx.narrow });
  flushOrders(log);
  noteTurns(log, own, time);
  const memo = overtakingView(log);
  const seen = new Set();
  for (const s of ships) {
    if (s.towedBy || s.alive === false || s.status === 'moored') continue;
    seen.add(s.id);
    let c = log.contacts.get(s.id);
    const range = distance(own, s);
    const ended = c && (c.passedAt != null || c.lost);
    const fresh = !c || ended;
    if (fresh && range > pickup && !log.overtaking.has(s.id)) continue;
    const a = assessTarget(own, s, { ...ctx, overtaking: memo });
    updateOvertaking(log, own, s, a, range, time);   // the memory is kept beyond pickup range
    if (fresh && range > pickup) continue;
    const risk = a.closing && a.tcpa > 0 && a.cpa < riskCpa;
    if (ended) {
      if (!risk) continue;
      c = null;   // closing into risk again after passing: a new encounter
    }
    if (!c) {
      if (!risk) continue;
      c = newContact(s, a, own, time, ctx, riskCpa);
      log.contacts.set(s.id, c);
      log.list.push(c);
      c.track = sample(a, s, time);
      // The first order shortly before the risk showed is shown, flagged as such.
      let first = -1;
      for (let i = log.orders.length - 1; i >= 0 && log.orders[i].time >= time - LEAD; i--) first = i;
      if (first >= 0) {
        creditOrder(c, log.orders[first], log.orders[first].time < time - 1);
        c.orders = log.orders.length - first;
        c.action.tcpa = Math.max(0, a.tcpa + (time - c.action.time));
      }
    }
    const role = roleOf(a);
    if (c.role === 'radar' && role !== 'radar') {
      // First in sight. The sight rules take over from Rule 19 only while
      // there is still time to act on them; sighted at close quarters, the
      // encounter stays graded as the radar-only one it was.
      c.sightAt ??= time;
      const late = (c.narrow ? GUIDES.lateMinNarrow : GUIDES.lateMin) * 60;
      if (a.tcpa >= late) { c.role = role; c.rule = a.rule; c.situation = a.situation; }
    } else if (role === 'giveway' && c.role !== 'giveway' && c.role !== 'radar') {
      c.role = 'giveway'; c.rule = a.rule; c.situation = a.situation;
    }
    // Minutes left to the CPA had nobody acted, read just before this sample.
    const left = Math.max(0, c.track.tcpa - (time - c.track.time));
    c.track = sample(a, s, time);
    c.cpaLog.push([time, a.cpa]);
    while (c.cpaLog.length && c.cpaLog[0][0] < time - TREND - 1) c.cpaLog.shift();

    // Heading change from the base course, + = to starboard, summed tick by tick so a round turn
    // past 180° still reads as the side she turned to.
    c.turnSum += angleDelta(c.lastHeading, own.heading);
    // A full round turn is back on the base course: a turn the other way after it reads as that side.
    if (Math.abs(c.turnSum) >= 360) c.turnSum -= 360 * Math.sign(c.turnSum);
    c.lastHeading = own.heading;
    const turn = c.turnSum;
    const slow = c.speed0 > 0.5 * KN ? 1 - Math.max(0, own.speed) / c.speed0 : 0;
    if (Math.abs(turn) > Math.abs(c.maxTurn)) c.maxTurn = turn;
    c.maxStbd = Math.max(c.maxStbd, turn);
    c.maxPort = Math.max(c.maxPort, -turn);
    c.maxSlow = Math.max(c.maxSlow, slow);
    c.maxGain = Math.max(c.maxGain, (Math.max(0, own.speed) - c.speed0) / Math.max(c.speed0, KN));
    if (!c.response && (Math.abs(turn) >= ANSWER_TURN || slow >= ANSWER_SLOW)) c.response = { time, turn, slow, tcpa: left };
    if (!c.firstTurn && Math.abs(turn) >= GUIDES.minTurn) c.firstTurn = { time, dir: Math.sign(turn), tcpa: left, rel: c.track.rel };
    // The first time she went to port of the base course by minTurn: later creep does not move it.
    if (-turn >= GUIDES.minTurn) c.portAt ??= { time, heading: own.heading };
    // Rule 19(d): each swing off the base course is judged once, when it reaches minTurn, on the
    // target's bearing from the base course and whether she was radar only and closing when the
    // swing began: at the helm order that started it, if one came shortly before, else at its first
    // degree. Later ticks of the same swing are not re-tested.
    const side = turn <= -SWING_START ? -1 : turn >= SWING_START ? 1 : 0;
    if (side !== (c.swing?.dir ?? 0)) {
      c.swing = null;
      if (side) {
        // Look back from the start of the turn that carries her this way (unwinding a swing the
        // other way first can take longer than SWING_ORDER), else from now.
        let at = time;
        const from = log.turn?.dir === side ? Math.min(log.turn.start, time) : time;
        // The first order of the run of helm orders this way (easing or adding helm does not move
        // it), back to an order the other way. While the helm is still over that holds however long
        // ago it came (a big ship slow ahead can take over a minute to swing 1°); once the run went
        // through midships, only within SWING_ORDER of the turn's start.
        let run = Math.sign(log.last?.helm ?? 0) === side;
        for (let i = log.orders.length - 1; i >= 0; i--) {
          const o = log.orders[i];
          if (o.kind !== 'helm') continue;
          const way = Math.sign(o.value);
          if (way === -side) break;
          if (way === 0) run = false;
          if (!run && o.time < from - SWING_ORDER) break;
          if (way === side) at = o.time;
        }
        const radar = role === 'radar' || (c.sightAt != null && at < c.sightAt);
        // In sight the assessment drops the overtaking field; Rule 13(d)'s memory still has it.
        c.swing = { dir: side, judged: false, radar: radar && a.closing && a.tcpa > 0, rel: norm360(a.trueBearing - c.heading0), overtaking: a.overtaking ?? memo.get(s.id) ?? null };
      }
    }
    if (c.swing && !c.swing.judged && Math.abs(turn) >= GUIDES.minTurn) {
      c.swing.judged = true;
      const { rel, radar, overtaking } = c.swing;
      const forward = rel < 90 || rel > 270;
      if (radar && side < 0 && forward && overtaking !== 'own') {
        c.radarWrong ??= 'port-forward';
      } else if (radar && !forward && ((rel < 180 && side > 0) || (rel > 180 && side < 0))) {
        c.radarWrong ??= 'towards-abaft';
      }
    }
    c.minRange = Math.min(c.minRange, range);
    noteDomain(c, own, s, safe, time);
    const clear = hullClearance(own, s);
    if (clear < c.minClear) { c.minClear = clear; c.minClearAt = time; }
    // Passed once the range has kept opening and the hulls are well apart.
    if (!a.closing && a.tcpa <= 0 && !log.overtaking.has(s.id)) {
      c.openSince ??= time;
      if (time - c.openSince >= OPEN_HOLD && clear > c.riskCpa / 2) c.passedAt = time;
    } else {
      c.openSince = null;
    }
  }
  for (const c of log.contacts.values()) {
    if (c.passedAt == null && !c.collided && !seen.has(c.id)) c.lost = true;
  }
}

/** A collision ends the voyage: record it on her card, opening one if she had none. */
export function recordCollision(log, own, other, time, ctx = {}) {
  flushOrders(log);   // an order given since the last update still counts
  let c = log.contacts.get(other.id);
  if (!c || c.passedAt != null || c.lost) {
    const a = assessTarget(own, other, { ...ctx, overtaking: overtakingView(log) });
    c = newContact(other, a, own, time, ctx, ctx.riskCpa ?? 926);
    c.track = sample(a, other, time);
    c.unseen = true;   // never a contact before the impact
    log.contacts.set(other.id, c);
    log.list.push(c);
  }
  c.collided = true;
  c.minClear = 0;
  c.minClearAt = time;
  c.minRange = Math.min(c.minRange, distance(own, other));
  noteDomain(c, own, other, ctx.safeDistance ?? safeDistance(own.spec, { narrow: !!ctx.narrow }), time);
  c.passedAt = null;
}

const helmWords = (deg) => (deg === 0 ? 'Midships' : `${deg > 0 ? 'Starboard' : 'Port'} ${Math.abs(deg)}°`);
const orderWords = (o) => (o.kind === 'helm' ? helmWords(o.value) : telegraphEntry(o.value).label);
const deg3 = (d) => `${String(Math.round(norm360(d)) % 360).padStart(3, '0')}°`;
function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const times = (k) => `${k}×`;

/** Plain words for the domain: the guide behind a "too close" note. */
export function domainGuide(safe) {
  const d = DOMAIN_SHAPE;
  return `${(safe / NM).toFixed(2)} nm safe distance, reaching ${times(d.fore)} ahead, ${times(d.starboard)} to starboard, `
    + `${times(d.port)} to port and ${times(d.aft)} astern`;
}

export const SCORE_LABELS = Object.freeze({
  early: 'Early action',
  alteration: 'Readily apparent alteration',
  held: 'Course and speed held',
  avoid: 'No turn the wrong way',
  domain: 'Clear of the ship domain'
});

/** Which part of the rubric a card is scored under. */
function scoreBasis(role, rule) {
  if (role === 'radar') return 'radar';
  if (role === 'standon') return 'standon';
  if (role !== 'giveway') return 'other';
  if (/^Rule 14/.test(rule)) return 'headon';
  if (/^Rule 13/.test(rule)) return 'overtaking';
  if (/^Rule 1[58]/.test(rule)) return 'giveway';
  return 'other';
}

/* Own ship's alterations while she was a contact, the one still under way included. */
function turnsFor(log, c) {
  const from = c.firstRisk - LEAD, to = c.passedAt ?? Infinity;
  const open = log.turn && { start: log.turn.start, end: log.turn.end, delta: angleDelta(log.turn.from, log.heading ?? log.turn.to) };
  const all = open ? [...log.turns, open] : log.turns;
  return all.filter((t) => t.start >= from && t.start <= to && Math.abs(t.delta) >= TURN_MIN);
}

/**
 * The card's score out of 100 with its parts, each 0–1. A collision scores 0.
 * @param {object} c the contact
 * @param {object} k what the summary worked out: role, rule, graded order, turn direction
 */
function scoreCard(c, k, log) {
  const g = GUIDES;
  const basis = scoreBasis(k.role, k.rule);
  const weights = SCORE_WEIGHTS[basis];
  const early = (c.narrow ? g.earlyMinNarrow : g.earlyMin) * 60, late = (c.narrow ? g.lateMinNarrow : g.lateMin) * 60;
  const domain = c.domainAt ? clamp01(c.minDomain) : null;
  // Nibbling: small alterations before the first one of the counted size.
  const turns = turnsFor(log, c);
  const big = turns.findIndex((t) => Math.abs(t.delta) >= g.minTurn);
  const nibbles = (big < 0 ? turns : turns.slice(0, big)).length;
  const nibbling = nibbles >= g.nibbles;
  const parts = {};
  if ('early' in weights) {
    // When the ship answered: by the order if she answered it within three minutes, else by the answer.
    const g0 = k.graded;
    const left = g0 && c.response && c.response.time - g0.time <= 180 ? g0.tcpa : c.response?.tcpa;
    parts.early = left == null ? 0 : left >= early ? 1 : left >= late ? 0.5 : 0;
  }
  if ('alteration' in weights) {
    // Rule 14 wants starboard, and so does this exercise in a Rule 15 crossing; keeping out of the
    // way under Rules 13 and 18 may go either side. Graded on how far she swung from her heading at
    // the risk on each side, so a turn one way cannot be credited with a larger swing the other way.
    const starboardOnly = /^Rule 1[45]/.test(k.rule);
    const swing = starboardOnly ? (c.maxPort >= g.minTurn ? 0 : c.maxStbd) : Math.max(c.maxStbd, c.maxPort);
    let v = swing >= g.apparentTurn ? 1 : swing >= g.minTurn ? 0.5 : 0;
    if (!v && basis === 'giveway' && !(starboardOnly && c.maxPort >= g.minTurn)) {
      v = c.maxSlow >= g.apparentSlow ? 1 : c.maxSlow >= ANSWER_SLOW ? 0.5 : 0;
    }
    parts.alteration = nibbling ? Math.max(0, v - 0.5) : v;
  }
  // The same reading as the Rule 19(d) note: the alteration the ship made against her bearing at the time.
  if ('avoid' in weights) parts.avoid = k.wrongWay ? 0 : 1;
  if ('held' in weights) parts.held = k.held;
  parts.domain = domain ?? 1;
  let total = 0;
  let used = weights;
  // A stand-on vessel that was not kept clear may act as she must: only the passing counts.
  if (basis === 'standon' && domain != null && domain < g.standOnSafe) used = { domain: 1 };
  for (const [key, w] of Object.entries(used)) total += w * parts[key];
  if (c.collided) total = 0;
  return {
    total: Math.round(total * 100), basis, nibbles, nibbling, clearTurn: big >= 0,
    parts: Object.entries(used).map(([key, weight]) => ({ key, label: SCORE_LABELS[key], weight, value: parts[key] }))
  };
}

/** Mean score over the cards that have one. */
export function scoreSummary(rows) {
  const scored = rows.filter((r) => r.score && Number.isFinite(r.score.total));
  if (!scored.length) return { count: 0, mean: null, lowest: null };
  const totals = scored.map((r) => r.score.total);
  return { count: scored.length, mean: Math.round(totals.reduce((a, b) => a + b, 0) / totals.length), lowest: Math.min(...totals) };
}

/**
 * One row per encounter, a collision first, then the closest passing first,
 * with plain-language notes. `timing` is 'early' | 'timely' | 'late' for an
 * order given as the give-way vessel, else 'none'; `outcome` is 'passed' |
 * 'open' | 'lost' | 'collision'.
 */
export function summariseEncounters(log) {
  const g = GUIDES;
  const sharedBy = new Map();
  for (const c of log.list) if (c.action) sharedBy.set(c.action.index, (sharedBy.get(c.action.index) ?? 0) + 1);
  const rows = log.list.map((c) => {
    const early = (c.narrow ? g.earlyMinNarrow : g.earlyMin) * 60, late = (c.narrow ? g.lateMinNarrow : g.lateMin) * 60;
    const notes = [];
    let action = null;
    if (c.action) {
      let more = 0;
      for (let i = c.action.index + 1; i < log.orders.length && log.orders[i].time <= c.action.time + BURST; i++) more++;
      action = { ...c.action, text: orderWords(c.action), more, shared: (sharedBy.get(c.action.index) ?? 1) - 1 };
    }
    // Turn direction of the order: the helm order itself, else the ship's swing.
    const dir = action?.kind === 'helm' && action.value !== 0 ? Math.sign(action.value)
      : c.response ? Math.sign(c.response.turn) : 0;
    // The card is graded in the phase the order was given in (radar only, or in sight).
    const graded = action && !action.preRisk ? action : null;
    const role = graded ? graded.role : c.role;
    const rule = graded ? graded.rule : c.rule, situation = graded ? graded.situation : c.situation;
    const substantial = Math.abs(c.maxTurn) >= g.apparentTurn || c.maxSlow >= g.apparentSlow;
    const quiet = Math.abs(c.maxTurn) < 5 && c.maxSlow < 0.1 && c.maxGain < 0.1;
    let timing = 'none';
    let held = 1, wrongWay = false;
    if (action?.preRisk || c.unseen) {
      // Nothing to grade: the order came before the risk, or she was never a contact.
      if (c.collided && role === 'standon' && !c.unseen) {
        notes.push('The ships collided: once the give-way vessel alone could no longer avoid a collision, Rule 17(b) required the action that best aids to avoid it.');
      }
    } else if (role === 'radar') {
      if (!action && !c.radarWrong) {
        if (c.cpa0 < c.riskCpa / 2) notes.push('Radar only and no avoiding action: Rule 19(d) asks for action in ample time when a close-quarters situation is developing.');
      } else if (c.maxStbd >= g.minTurn || c.maxPort >= g.minTurn) {
        // Judge the alteration the ship actually made, not only the first order.
        if (c.radarWrong === 'port-forward') {
          wrongWay = true;
          notes.push('Altered to port for a vessel forward of the beam detected by radar only (Rule 19(d)(i)).');
        } else if (c.radarWrong === 'towards-abaft') {
          wrongWay = true;
          notes.push('Altered towards a vessel abeam or abaft the beam (Rule 19(d)(ii)).');
        }
      } else if (action) {
        // No counted alteration of minTurn or more: read the small swing she made, else the helm order.
        const smallDir = Math.abs(c.maxTurn) >= 0.5 ? Math.sign(c.maxTurn) : dir;
        const rel = action.relBearing;
        const forward = rel < 90 || rel > 270;
        if (forward && smallDir < 0 && action.overtaking !== 'own') {
          wrongWay = true;
          notes.push('Altered to port for a vessel forward of the beam detected by radar only (Rule 19(d)(i)).');
        }
        if (!forward && ((rel < 180 && smallDir > 0) || (rel > 180 && smallDir < 0))) {
          wrongWay = true;
          notes.push('Altered towards a vessel abeam or abaft the beam (Rule 19(d)(ii)).');
        }
      }
    } else if (role === 'giveway') {
      if (!action) {
        notes.push('No helm or engine order while you were the give-way vessel (Rule 16).');
      } else {
        timing = action.tcpa >= early ? 'early' : action.tcpa >= late ? 'timely' : 'late';
        if (timing === 'late') notes.push(`Action came with under ${late / 60} minutes to the CPA, late by this exercise's guide (Rule 16: early and substantial action).`);
        if (!substantial) notes.push(`A small alteration is hard to see from the other ship (Rule 8(b)); this exercise looks for ${g.apparentTurn}° or more, or half speed.`);
      }
      if (/^Rule 14/.test(rule) && c.maxPort >= g.minTurn) {
        if (c.firstTurn?.dir > 0 && c.maxStbd >= g.minTurn && c.portAt) {
          notes.push(`At ${clock(c.portAt.time)} you came back to ${deg3(c.portAt.heading)}, port of the original ${deg3(c.heading0)}, before the other vessel was past and clear (Rule 14(a) has each vessel alter course to starboard).`);
        } else {
          notes.push('Altered to port in a head-on situation: Rule 14(a) has each vessel alter course to starboard.');
        }
      }
      if (/^Rule 15/.test(rule) && c.maxPort >= g.minTurn) {
        notes.push('Altered to port as the give-way vessel in a crossing. Rule 15 names no side, only that you avoid crossing ahead of her; '
          + 'this exercise looks for a turn to starboard, which takes you under her stern.');
      }
    } else if (role === 'standon') {
      if (!action) {
        // No order, but she is judged on what she did: a swing or speed change of the exercise's size is not holding on.
        const drifted = Math.abs(c.maxTurn) >= g.minTurn || c.maxSlow >= g.heldSpeed || c.maxGain >= g.heldSpeed;
        if (drifted) held = 0.5;
        if (c.collided) {
          held = 0;
          notes.push('Held course and speed into a collision: Rule 17(b) required action that best aids to avoid collision once the give-way vessel alone could no longer avoid it.');
        } else {
          notes.push(quiet ? 'Kept course and speed as the stand-on vessel (Rule 17(a)(i)).'
            : drifted ? `No order given, but your heading or speed changed by ${g.minTurn}° or ${Math.round(g.heldSpeed * 100)}% or more, `
              + 'more than holding course and speed by this exercise\'s guide (Rule 17(a)(i)).'
              : 'No order given, though your heading or speed still changed (set, wind or swing).');
        }
      } else {
        const crossingFromPort = /^Crossing/.test(action.situation ?? '') && action.relBearing > 180;
        const closeQuarters = action.tcpa < 120 && action.cpa < c.riskCpa / 2;
        if (closeQuarters) {
          notes.push('Acted at close quarters as the stand-on vessel: Rule 17(b) requires the action that best aids avoiding collision.');
        } else if (crossingFromPort && dir < 0) {
          held = 0;
          notes.push('Altered to port for a vessel on your port side: Rule 17(c) says avoid this if the circumstances allow.');
        } else if ((Math.abs(action.targetTurn) >= 10 || action.targetSlow >= 0.2)
          && action.cpa > c.cpa0 + 0.1 * NM && action.cpa >= action.cpaPeak - 1 && action.cpa >= c.riskCpa / 2) {
          held = 0.4;
          notes.push('She was already acting and the CPA was opening when you acted; as the stand-on vessel keep course and speed (Rule 17(a)(i)).');
        } else if (Math.abs(action.targetTurn) >= 10 || action.targetSlow >= 0.2) {
          notes.push('She had altered course or speed but the CPA was not opening: Rule 17(a)(ii) allows you to act. If in doubt, give the Rule 34(d) signal.');
        } else {
          notes.push('You acted before she did: Rule 17(a)(ii) allows it once it is apparent she is not taking appropriate action. If in doubt, give the Rule 34(d) signal.');
          if (action.tcpa >= early) {
            held = 0.4;
            notes.push(`With ${early / 60} minutes or more to the CPA that was not yet apparent, by this exercise's guide.`);
          }
        }
        // A collision after an order: Rule 17(b) still applied, unless the close-quarters note cites it.
        if (c.collided && !closeQuarters) {
          notes.push('The ships collided: once the give-way vessel alone could no longer avoid a collision, Rule 17(b) required the action that best aids to avoid it.');
        }
      }
    }
    if (action?.preRisk) notes.push('The order came before the risk showed, so it is shown but not counted as a response to her.');
    else if (action?.shared) notes.push(`The same order was also the first for ${action.shared} other contact${action.shared > 1 ? 's' : ''}.`);
    const outcome = c.collided ? 'collision' : c.lost ? 'lost' : c.passedAt != null ? 'passed' : 'open';
    const passing = Number.isFinite(c.minRange) ? c.minRange : null;
    const score = scoreCard(c, { role, rule, graded, held, wrongWay }, log);
    if (score.nibbling && !c.unseen && ['giveway', 'headon', 'radar'].includes(score.basis)) {
      // One note for small alterations: this one says more than the general one.
      const general = notes.findIndex((n) => n.startsWith('A small alteration is hard to see'));
      if (general >= 0) notes.splice(general, 1);
      notes.push(`${score.nibbles} small alterations of under ${g.minTurn}° each${score.clearTurn ? ' came before a clear one' : ', and no clear one'}: `
        + `one early, substantial alteration shows the other ship what you are doing (Rule 8(b)). This exercise counts ${g.minTurn}° or more, and looks for ${g.apparentTurn}°.`);
    }
    const closePass = !c.collided && c.domainAt != null && c.minDomain < 1;
    if (closePass) {
      notes.push(`She came inside your ship domain, ${domainWhere(c.domainAt)} (${c.minDomain.toFixed(2)} of the way out to its edge). This exercise's guide: ${domainGuide(c.domainAt.safe)}.`);
    }
    if (c.lost) notes.push('Track lost before she was past and clear.');
    if (c.sightAt != null && c.role === 'radar') {
      notes.push(graded?.inSight ? 'She came into sight only at close quarters; your order was given in sight.'
        : 'She came into sight only at close quarters.');
    }
    if (c.unseen) notes.push('She was not a tracked contact before the collision.');
    return {
      id: c.id, name: c.name, rule, situation, role, sightAt: c.sightAt, unseen: c.unseen,
      firstRisk: c.firstRisk, cpa0: c.cpa0, tcpa0: c.tcpa0,
      action, timing, response: c.response ? { ...c.response, after: action ? c.response.time - action.time : null } : null,
      turned: Math.round(c.maxTurn), slowed: Math.round(c.maxSlow * 100), substantial,
      passing, clearance: Number.isFinite(c.minClear) ? c.minClear : null,
      outcome, passed: outcome === 'passed', closePass, notes,
      domain: c.domainAt ? { ...c.domainAt } : null, score
    };
  });
  return rows.sort((p, q) => (q.outcome === 'collision') - (p.outcome === 'collision')
    || (p.passing ?? Infinity) - (q.passing ?? Infinity));
}
