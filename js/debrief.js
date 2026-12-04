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
 * Pure module: no DOM and no Three.js, so it runs under node tests.
 */

import { assessTarget, hullClearance, distance, telegraphEntry, NM, KN } from './sim-core.js';
import { angleDelta } from './navigation.js';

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
/** Exercise guides: early and late action by minutes to CPA, and a readily apparent alteration. */
export const GUIDES = Object.freeze({
  earlyMin: 8, lateMin: 4, earlyMinNarrow: 4, lateMinNarrow: 2, apparentTurn: 30, apparentSlow: 0.5
});

export function createEncounterLog() {
  return { contacts: new Map(), list: [], orders: [], cursor: 0, overtaking: new Map(), last: null };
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
    cpa0: a.cpa, tcpa0: a.tcpa, heading0: own.heading, speed0: Math.max(0, own.speed), tgtHeading0: s.heading,
    tgtSpeed0: Math.max(0, s.speed ?? 0), cpaLog: [], track: null, action: null, orders: 0, response: null,
    maxTurn: 0, maxSlow: 0, maxGain: 0, sightAt: null, unseen: false,
    minRange: Infinity, minClear: Infinity, minClearAt: time, openSince: null, passedAt: null,
    lost: false, collided: false
  };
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
 * @param {{narrow?: boolean, visualRange?: number, riskCpa?: number}} ctx as for assessTarget
 */
export function trackEncounters(log, own, ships, time, ctx = {}) {
  const riskCpa = ctx.riskCpa ?? 926;
  flushOrders(log);
  const memo = overtakingView(log);
  const seen = new Set();
  for (const s of ships) {
    if (s.towedBy || s.alive === false || s.status === 'moored') continue;
    seen.add(s.id);
    let c = log.contacts.get(s.id);
    const range = distance(own, s);
    const ended = c && (c.passedAt != null || c.lost);
    const fresh = !c || ended;
    if (fresh && range > PICKUP && !log.overtaking.has(s.id)) continue;
    const a = assessTarget(own, s, { ...ctx, overtaking: memo });
    updateOvertaking(log, own, s, a, range, time);   // the memory is kept beyond pickup range
    if (fresh && range > PICKUP) continue;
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
    c.track = sample(a, s, time);
    c.cpaLog.push([time, a.cpa]);
    while (c.cpaLog.length && c.cpaLog[0][0] < time - TREND - 1) c.cpaLog.shift();

    const turn = angleDelta(c.heading0, own.heading);   // + = to starboard
    const slow = c.speed0 > 0.5 * KN ? 1 - Math.max(0, own.speed) / c.speed0 : 0;
    if (Math.abs(turn) > Math.abs(c.maxTurn)) c.maxTurn = turn;
    c.maxSlow = Math.max(c.maxSlow, slow);
    c.maxGain = Math.max(c.maxGain, (Math.max(0, own.speed) - c.speed0) / Math.max(c.speed0, KN));
    if (!c.response && (Math.abs(turn) >= ANSWER_TURN || slow >= ANSWER_SLOW)) c.response = { time, turn, slow };
    c.minRange = Math.min(c.minRange, range);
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
  c.passedAt = null;
}

const helmWords = (deg) => (deg === 0 ? 'Midships' : `${deg > 0 ? 'Starboard' : 'Port'} ${Math.abs(deg)}°`);
const orderWords = (o) => (o.kind === 'helm' ? helmWords(o.value) : telegraphEntry(o.value).label);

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
    if (action?.preRisk || c.unseen) {
      // Nothing to grade: the order came before the risk, or she was never a contact.
    } else if (role === 'radar') {
      if (!action) {
        if (c.cpa0 < c.riskCpa / 2) notes.push('Radar only and no avoiding action: Rule 19(d) asks for action in ample time when a close-quarters situation is developing.');
      } else {
        const rel = action.relBearing;
        const forward = rel < 90 || rel > 270;
        if (forward && dir < 0 && action.overtaking !== 'own') notes.push('Altered to port for a vessel forward of the beam detected by radar only (Rule 19(d)(i)).');
        if (!forward && ((rel < 180 && dir > 0) || (rel > 180 && dir < 0))) notes.push('Altered towards a vessel abeam or abaft the beam (Rule 19(d)(ii)).');
      }
    } else if (role === 'giveway') {
      if (!action) {
        notes.push('No helm or engine order while you were the give-way vessel (Rule 16).');
      } else {
        timing = action.tcpa >= early ? 'early' : action.tcpa >= late ? 'timely' : 'late';
        if (timing === 'late') notes.push(`Action came with under ${late / 60} minutes to the CPA, late by this exercise's guide (Rule 16: early and substantial action).`);
        if (!substantial) notes.push(`A small alteration is hard to see from the other ship (Rule 8(b)); this exercise looks for ${g.apparentTurn}° or more, or half speed.`);
      }
    } else if (role === 'standon') {
      if (!action) {
        notes.push(quiet ? 'Kept course and speed as the stand-on vessel (Rule 17(a)(i)).'
          : 'No order given, though your heading or speed still changed (set, wind or swing).');
      } else {
        const crossingFromPort = /^Crossing/.test(action.situation ?? '') && action.relBearing > 180;
        const closeQuarters = action.tcpa < 120 && action.cpa < c.riskCpa / 2;
        if (closeQuarters) {
          notes.push('Acted at close quarters as the stand-on vessel: Rule 17(b) requires the action that best aids avoiding collision.');
        } else if (crossingFromPort && dir < 0) {
          notes.push('Altered to port for a vessel on your port side: Rule 17(c) says avoid this if the circumstances allow.');
        } else if ((Math.abs(action.targetTurn) >= 10 || action.targetSlow >= 0.2)
          && action.cpa > c.cpa0 + 0.1 * NM && action.cpa >= action.cpaPeak - 1 && action.cpa >= c.riskCpa / 2) {
          notes.push('She was already acting and the CPA was opening when you acted; as the stand-on vessel keep course and speed (Rule 17(a)(i)).');
        } else if (Math.abs(action.targetTurn) >= 10 || action.targetSlow >= 0.2) {
          notes.push('She had altered course or speed but the CPA was not opening: Rule 17(a)(ii) allows you to act. If in doubt, give the Rule 34(d) signal.');
        } else {
          notes.push('You acted before she did: Rule 17(a)(ii) allows it once it is apparent she is not taking appropriate action. If in doubt, give the Rule 34(d) signal.');
        }
      }
    }
    if (action?.preRisk) notes.push('The order came before the risk showed, so it is shown but not counted as a response to her.');
    else if (action?.shared) notes.push(`The same order was also the first for ${action.shared} other contact${action.shared > 1 ? 's' : ''}.`);
    const outcome = c.collided ? 'collision' : c.lost ? 'lost' : c.passedAt != null ? 'passed' : 'open';
    const passing = Number.isFinite(c.minRange) ? c.minRange : null;
    const closePass = !c.collided && passing != null && passing < c.riskCpa / 2;
    if (closePass) notes.push(`Passed inside ${(c.riskCpa / 2 / NM).toFixed(2)} nm.`);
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
      outcome, passed: outcome === 'passed', closePass, notes
    };
  });
  return rows.sort((p, q) => (q.outcome === 'collision') - (p.outcome === 'collision')
    || (p.passing ?? Infinity) - (q.passing ?? Infinity));
}
