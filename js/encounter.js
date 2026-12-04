import { ARCS, ARC_CENTRES, norm360, angleDelta, visibilityAt } from './navigation.js';

/* ── Tunables ──────────────────────────────────────────────────────────── */

const OWN_SPEED_KN = 12;
const KN_TO_MS = 0.514444;

/** Rule 14: "reciprocal or nearly reciprocal courses" and "ahead or nearly
 *  ahead". Inside the tight band it is head-on; between tight and doubt it is
 *  reported as head-on by virtue of Rule 14(c). */
const HEADON = { tight: 6, doubt: 13 };

/** Rule 13(c) doubt band, in degrees inside the sternlight arc boundary. */
const OVERTAKING_DOUBT = 5;

/** Risk of collision (Rule 7) — a CPA inside this, closing, with time to run. */
const CPA_RISK_M = 120;

/* ── Pure classification (exported so it can be tested without a scene) ─── */

/**
 * @param {object} s
 * @param {number} s.relBearing   relative bearing of the target from own bow
 * @param {number} s.targetHeading true heading of the target
 * @param {number} s.range         metres
 * @param {number} s.targetSpeed   knots
 * @param {number} [s.ownHeading]  true heading of own vessel (default 000)
 * @param {number} [s.ownSpeed]    knots (default 12)
 */
export function classifyEncounter(s) {
  for (const key of ['relBearing', 'targetHeading', 'range', 'targetSpeed']) {
    if (!Number.isFinite(s?.[key])) throw new TypeError(`${key} must be finite`);
  }
  for (const key of ['ownHeading', 'ownSpeed']) {
    if (s[key] !== undefined && !Number.isFinite(s[key])) throw new TypeError(`${key} must be finite`);
  }
  if (s.range <= 0 || s.targetSpeed < 0 || (s.ownSpeed ?? 12) < 0)
    throw new RangeError('Range must be positive and speeds non-negative');
  const ownHeading = s.ownHeading ?? 0;
  const ownSpeed = s.ownSpeed ?? OWN_SPEED_KN;
  const relBearing = norm360(s.relBearing);
  const targetHeading = norm360(s.targetHeading);

  /* True bearing of the target from us, and of us from the target. */
  const bearingToTarget = norm360(ownHeading + relBearing);
  const bearingToOwn = norm360(bearingToTarget + 180);

  /* Where we lie in HER frame — this is the aspect that Rule 13(b) turns on. */
  const aspectFromTarget = norm360(bearingToOwn - targetHeading);

  const headingDiff = Math.abs(angleDelta(ownHeading, targetHeading));

  /* Positions and velocities in the XZ plane: x = east, z = north. */
  const rad = (d) => (d * Math.PI) / 180;
  const pos = { x: Math.sin(rad(bearingToTarget)) * s.range, z: Math.cos(rad(bearingToTarget)) * s.range };
  // Velocities over the ground, when given ([east, north] in m/s), drive the
  // CPA and closing rate; headings still decide aspect and lights.
  const vec = (v) => (Array.isArray(v) && v.length === 2 && v.every(Number.isFinite) ? { x: v[0], z: v[1] } : null);
  const ownVel = vec(s.ownVelocity) ?? { x: Math.sin(rad(ownHeading)) * ownSpeed * KN_TO_MS, z: Math.cos(rad(ownHeading)) * ownSpeed * KN_TO_MS };
  const tgtVel = vec(s.targetVelocity) ?? { x: Math.sin(rad(targetHeading)) * s.targetSpeed * KN_TO_MS, z: Math.cos(rad(targetHeading)) * s.targetSpeed * KN_TO_MS };
  const relVel = { x: tgtVel.x - ownVel.x, z: tgtVel.z - ownVel.z };

  const relSpeed2 = relVel.x ** 2 + relVel.z ** 2;
  const dot = pos.x * relVel.x + pos.z * relVel.z;

  // TCPA is where the relative track passes closest; negative means it already has.
  const tcpa = relSpeed2 > 1e-9 ? -dot / relSpeed2 : Infinity;
  const cpa = relSpeed2 > 1e-9
    ? Math.hypot(pos.x + relVel.x * Math.max(tcpa, 0), pos.z + relVel.z * Math.max(tcpa, 0))
    : s.range;

  const rangeRate = s.range > 1e-6 ? dot / s.range : 0;   // m/s, negative = closing
  const closing = rangeRate < -0.05;

  const riskOfCollision = closing && tcpa > 0 && cpa < CPA_RISK_M;

  /* Which of her lights bear on us, and which of ours bear on her. */
  const sternHalf = ARCS.STERNLIGHT / 2;              // 67.5°
  const sideArc = ARCS.SIDELIGHT;                     // 112.5°

  const weAreInHerSternArc =
    Math.abs(angleDelta(ARC_CENTRES.STERNLIGHT, aspectFromTarget)) < sternHalf - 1e-9;
  const sheIsInOurSternArc =
    Math.abs(angleDelta(ARC_CENTRES.STERNLIGHT, relBearing)) < sternHalf - 1e-9;

  /* Doubt bands: just outside the sternlight arc, Rule 13(c) says assume it. */
  const weAreNearlyInHerSternArc =
    Math.abs(angleDelta(ARC_CENTRES.STERNLIGHT, aspectFromTarget)) <= sternHalf + OVERTAKING_DOUBT;
  const sheIsNearlyInOurSternArc =
    Math.abs(angleDelta(ARC_CENTRES.STERNLIGHT, relBearing)) <= sternHalf + OVERTAKING_DOUBT;

  const base = {
    relBearing, targetHeading, aspectFromTarget, headingDiff,
    range: s.range, cpa, tcpa, rangeRate, closing, riskOfCollision,
    visibleLights: lightsBearingOnUs(aspectFromTarget)
  };

  /* Nothing to decide if the two are opening. Rule 7 still applies. */
  if (!closing) {
    return {
      ...base,
      rule: 'Rule 7',
      situation: rangeRate > 0.05 ? 'Range opening' : 'Range steady',
      ownRole: 'none', targetRole: 'none',
      action: 'The range is not closing in this snapshot. Continue a proper lookout and use every available means to assess collision risk (Rule 7).',
      doubt: false
    };
  }

  /* ── Rule 13 — Overtaking (checked first; Rule 13(a) overrides Part B) ── */

  // We can only be overtaking her if we are actually catching her up.
  // Closing range already establishes coming up. Scalar speed comparisons
  // fail when courses differ: a slower vessel can still converge from astern.
  const comingUpWithHer = closing;
  const sheIsComingUpWithUs = closing;

  if (weAreInHerSternArc && comingUpWithHer) {
    return {
      ...base,
      rule: 'Rule 13(a)',
      situation: 'Overtaking — you are the overtaking vessel',
      ownRole: 'giveway', targetRole: 'standon',
      action: 'Keep out of the way of the vessel being overtaken (Rule 13(a)). ' +
              'You remain the give-way vessel until you are finally past and clear (Rule 13(d)).',
      doubt: false
    };
  }

  if (sheIsInOurSternArc && sheIsComingUpWithUs) {
    return {
      ...base,
      rule: 'Rule 13(a)',
      situation: 'Overtaking — you are being overtaken',
      ownRole: 'standon', targetRole: 'giveway',
      action: 'You are the stand-on vessel: keep your course and speed (Rule 17(a)(i)). ' +
              'She must keep out of your way until finally past and clear.',
      doubt: false
    };
  }

  // Rule 13(c): in any doubt, assume you are overtaking.
  if (weAreNearlyInHerSternArc && comingUpWithHer) {
    return {
      ...base,
      rule: 'Rule 13(c)',
      situation: 'Overtaking assumed (in doubt)',
      ownRole: 'giveway', targetRole: 'standon',
      action: 'You are close to the 22.5°-abaft-the-beam boundary. Rule 13(c) requires that ' +
              'when in any doubt as to whether you are overtaking, you assume that you are ' +
              'and act accordingly — keep out of her way.',
      doubt: true
    };
  }

  if (sheIsNearlyInOurSternArc && sheIsComingUpWithUs) {
    return { ...base, rule: 'Rule 13(c)', situation: 'Target overtaking assumed (in doubt)',
      ownRole: 'standon', targetRole: 'giveway', doubt: true,
      action: 'The target is near your stern-sector boundary. She should assume she is overtaking if in doubt; continue monitoring and be ready to act under Rule 17.' };
  }

  /* ── Rule 14 — Head-on ─────────────────────────────────────────────── */

  const nearlyReciprocal = headingDiff >= 180 - HEADON.doubt;
  const aheadOrNearlyAhead = Math.abs(angleDelta(0, relBearing)) <= HEADON.doubt;

  if (nearlyReciprocal && aheadOrNearlyAhead) {
    const tight = headingDiff >= 180 - HEADON.tight &&
                  Math.abs(angleDelta(0, relBearing)) <= HEADON.tight;
    return {
      ...base,
      rule: tight ? 'Rule 14(a)' : 'Rule 14(c)',
      situation: tight ? 'Head-on' : 'Head-on assumed (in doubt)',
      ownRole: 'giveway', targetRole: 'giveway',
      action: tight
        ? 'Each vessel shall alter course to starboard so that each shall pass on the port side of the other (Rule 14(a)). Neither is the stand-on vessel.'
        : 'The courses are close to reciprocal. Rule 14(c) requires that when in doubt you assume a head-on situation exists — alter course to starboard.',
      doubt: !tight
    };
  }

  /* ── Rule 15 — Crossing ────────────────────────────────────────────── */

  // Is she within our starboard sidelight arc, i.e. on our own starboard side?
  const onOurStarboard =
    Math.abs(angleDelta(ARC_CENTRES.SIDELIGHT_STBD, relBearing)) <= sideArc / 2;

  if (onOurStarboard) {
    return {
      ...base,
      rule: 'Rule 15',
      situation: 'Crossing — she is on your starboard side',
      ownRole: 'giveway', targetRole: 'standon',
      action: 'You have her on your own starboard side, so you shall keep out of the way ' +
              '(Rule 15) and, if the circumstances admit, avoid crossing ahead of her. ' +
              'Rule 16 requires early and substantial action.',
      doubt: false
    };
  }

  return {
    ...base,
    rule: 'Rule 15 / Rule 17',
    situation: 'Crossing — she is on your port side',
    ownRole: 'standon', targetRole: 'giveway',
    action: 'She has you on her starboard side, so she is the give-way vessel. ' +
            'Keep your course and speed (Rule 17(a)(i)), but Rule 17(a)(ii) permits you ' +
            'to act once it becomes apparent she is not taking appropriate action, and ' +
            'Rule 17(b) requires it when collision cannot be avoided by her action alone.',
    doubt: false
  };
}

/** Which of the target's lights bear on own vessel, given our aspect on her. */
function lightsBearingOnUs(aspectFromTarget) {
  const defs = [
    { id: 'masthead', label: 'masthead light(s)', colour: 'white', arc: ARCS.MASTHEAD, centre: ARC_CENTRES.MASTHEAD },
    { id: 'stbd', label: 'green sidelight', colour: 'green', arc: ARCS.SIDELIGHT, centre: ARC_CENTRES.SIDELIGHT_STBD },
    { id: 'port', label: 'red sidelight', colour: 'red', arc: ARCS.SIDELIGHT, centre: ARC_CENTRES.SIDELIGHT_PORT },
    { id: 'stern', label: 'sternlight', colour: 'white', arc: ARCS.STERNLIGHT, centre: ARC_CENTRES.STERNLIGHT }
  ];
  return defs.filter((d) => visibilityAt(d, aspectFromTarget) > 0.5);
}

/* ── Presets: these only move the sliders; the verdict is still derived ─── */

export const PRESETS = {
  headon: { bearing: 0, heading: 180, range: 420, speed: 12 },
  crossing: { bearing: 55, heading: 300, range: 420, speed: 12 },
  overtaking: { bearing: 8, heading: 5, range: 420, speed: 6 }
};

