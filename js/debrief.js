/**
 * Encounter debrief. For every vessel that posed a risk of collision it
 * records, on simulation time: when the risk first showed, the CPA and TCPA
 * predicted then, your first helm or engine order and how much time it left,
 * when the ship actually answered, and the passing distance and least hull
 * clearance achieved. It also keeps the Rule 13(d) memory: an overtaking
 * stays an overtaking until the two are finally past and clear.
 *
 * The summary describes what happened; it does not score every prompt as a
 * fault. Pure module: no DOM and no Three.js, so it runs under node tests.
 */

import { assessTarget, hullClearance, distance, telegraphEntry, NM, KN } from './sim-core.js';
import { angleDelta } from './navigation.js';

/** Orders this long before the risk first showed still count as the response to it (s). */
const LEAD = 30;
/** Orders within this time of the first one are read as one order (s). */
const BURST = 10;
/** Contacts are picked up within this range (m). */
const PICKUP = 6 * NM;

export function createEncounterLog() {
  return { contacts: new Map(), orders: [], overtaking: new Map(), last: null };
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
  if (helm !== last.helm) log.orders.push({ time, kind: 'helm', value: helm, from: last.helm });
  if (telegraph !== last.telegraph) log.orders.push({ time, kind: 'engine', value: telegraph, from: last.telegraph });
}

/* Rule 13(d) memory: who is overtaking whom, until finally past and clear. */
function updateOvertaking(log, own, ship, a, range) {
  const memo = log.overtaking.get(ship.id);
  if (a.rule === 'Rule 13(a)' || a.rule === 'Rule 13(c)') {
    if (a.ownRole === 'giveway') log.overtaking.set(ship.id, 'own');
    else if (a.ownRole === 'standon') log.overtaking.set(ship.id, 'target');
    return;
  }
  if (!memo) return;
  // Finally past and clear: the range is opening, the CPA is behind both
  // ships, the overtaker has drawn ahead of the other's beam and there is
  // sea room between the hulls.
  const room = 2 * (own.spec.L + ship.spec.L);
  const rel = a.relBearing;   // of her from us
  const herAbaftOurBeam = rel > 90 && rel < 270;
  const ahead = memo === 'own' ? herAbaftOurBeam : !herAbaftOurBeam;
  if ((!a.closing && a.tcpa <= 0 && ahead && range > room) || range > 3 * NM) log.overtaking.delete(ship.id);
}

/**
 * Updates the contacts. Call about once a simulated second.
 * @param {{narrow?: boolean, visualRange?: number, riskCpa?: number}} ctx as for assessTarget
 */
export function trackEncounters(log, own, ships, time, ctx = {}) {
  const riskCpa = ctx.riskCpa ?? 926;
  for (const s of ships) {
    if (s.towedBy || s.alive === false || s.status === 'moored') continue;
    let c = log.contacts.get(s.id);
    const range = distance(own, s);
    if (!c && range > PICKUP) { log.overtaking.delete(s.id); continue; }
    const a = assessTarget(own, s, { ...ctx, overtaking: log.overtaking });
    updateOvertaking(log, own, s, a, range);
    if (!c) {
      if (!(a.closing && a.tcpa > 0 && a.cpa < riskCpa)) continue;
      c = {
        id: s.id, name: s.spec.name, firstRisk: time, narrow: !!ctx.narrow, riskCpa,
        rule: a.rule, situation: a.situation, role: a.ownRole, relBearing: a.relBearing,
        cpa0: a.cpa, tcpa0: a.tcpa, heading0: own.heading, speed0: Math.max(0, own.speed),
        action: null, response: null, maxTurn: 0, maxSlow: 0,
        minRange: range, minClear: Infinity, minClearAt: time, passedAt: null
      };
      log.contacts.set(s.id, c);
    }
    if (c.passedAt != null) continue;

    // Give-way can arise later in the encounter (a crossing that becomes
    // close quarters, or an overtaking remembered under Rule 13(d)).
    if (c.role !== 'giveway' && a.ownRole === 'giveway') { c.role = 'giveway'; c.rule = a.rule; c.situation = a.situation; }

    if (!c.action) {
      const first = log.orders.find((o) => o.time >= c.firstRisk - LEAD);
      if (first) {
        c.action = { time: first.time, tcpa: Math.max(0, a.tcpa + (time - first.time)), cpa: a.cpa };
      }
    }
    const turn = angleDelta(c.heading0, own.heading);   // + = to starboard
    if (Math.abs(turn) > Math.abs(c.maxTurn)) c.maxTurn = turn;
    if (c.speed0 > 0.5 * KN) c.maxSlow = Math.max(c.maxSlow, 1 - Math.max(0, own.speed) / c.speed0);
    if (!c.response && (Math.abs(turn) >= 10 || (c.speed0 > 0.5 * KN && own.speed <= 0.8 * c.speed0))) {
      c.response = { time, turn, slow: c.maxSlow };
    }
    c.minRange = Math.min(c.minRange, range);
    const clear = hullClearance(own, s);
    if (clear < c.minClear) { c.minClear = clear; c.minClearAt = time; }
    if (!a.closing && a.tcpa <= 0 && !log.overtaking.has(s.id)) c.passedAt = time;
  }
}

const helmWords = (deg) => (deg === 0 ? 'Midships' : `${deg > 0 ? 'Starboard' : 'Port'} ${Math.abs(deg)}°`);

/** The orders given in one burst from the first, as text ("Starboard 20° · Slow ahead"). */
function orderText(orders, from) {
  const burst = orders.filter((o) => o.time >= from && o.time <= from + BURST);
  const helm = burst.filter((o) => o.kind === 'helm').at(-1);
  const engine = burst.filter((o) => o.kind === 'engine').at(-1);
  return [helm && helmWords(helm.value), engine && telegraphEntry(engine.value).label].filter(Boolean).join(' · ');
}

/**
 * One line per contact, closest passing first, with plain-language notes.
 * `timing` is 'early' | 'timely' | 'late' | 'none' for the give-way vessel.
 */
export function summariseEncounters(log) {
  const rows = [];
  for (const c of log.contacts.values()) {
    const early = c.narrow ? 4 * 60 : 8 * 60, late = c.narrow ? 2 * 60 : 4 * 60;
    const notes = [];
    const action = c.action ? { ...c.action, text: orderText(log.orders, c.action.time) } : null;
    const turnedDeg = Math.round(c.maxTurn);
    const slowedPct = Math.round(c.maxSlow * 100);
    const substantial = Math.abs(c.maxTurn) >= 30 || c.maxSlow >= 0.5;
    let timing = 'none';
    if (c.role === 'giveway') {
      if (!action) {
        notes.push('No helm or engine order while you were the give-way vessel (Rule 16).');
      } else {
        timing = action.tcpa >= early ? 'early' : action.tcpa >= late ? 'timely' : 'late';
        if (timing === 'late') notes.push('Action came late: with under ' + Math.round(late / 60) + ' minutes to the CPA there is little room left (Rule 16).');
        if (!substantial) notes.push('A small alteration is hard to see from the other ship; make it large enough to be readily apparent (Rule 8(b)).');
      }
    } else if (c.role === 'standon') {
      const portSide = c.relBearing > 180;
      if (c.situation?.startsWith('Crossing') && portSide && c.maxTurn <= -10) {
        notes.push('Altered to port for a vessel on your port side: Rule 17(c) says avoid this if the circumstances allow.');
      } else if (!action) {
        notes.push('Kept course and speed as the stand-on vessel (Rule 17(a)(i)).');
      } else if (action.tcpa >= late) {
        notes.push('You acted as the stand-on vessel before close quarters; Rule 17(a)(ii) allows it once it is apparent she is not taking appropriate action.');
      }
    } else if (c.rule === 'Rule 19') {
      const forward = c.relBearing < 90 || c.relBearing > 270;
      if (forward && c.maxTurn <= -10) notes.push('Altered to port for a vessel forward of the beam detected by radar only (Rule 19(d)(i)).');
    }
    const closePass = c.minRange < c.riskCpa / 2;
    if (closePass) notes.push(`Passed inside ${(c.riskCpa / 2 / NM).toFixed(2)} nm.`);
    rows.push({
      id: c.id, name: c.name, rule: c.rule, situation: c.situation, role: c.role,
      firstRisk: c.firstRisk, cpa0: c.cpa0, tcpa0: c.tcpa0,
      action, timing, response: c.response ? { ...c.response, after: action ? c.response.time - action.time : null } : null,
      turned: turnedDeg, slowed: slowedPct, substantial,
      passing: c.minRange, clearance: Number.isFinite(c.minClear) ? c.minClear : null,
      passed: c.passedAt != null, closePass, notes
    });
  }
  return rows.sort((p, q) => p.passing - q.passing);
}
