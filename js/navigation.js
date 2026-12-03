/* ── Arcs of visibility — Rule 21 ──────────────────────────────────────── */

/**
 * Prescribed arcs, in degrees, measured on the horizontal.
 * COLREG 1972 as amended, Rule 21 — Definitions.
 */
export const ARCS = Object.freeze({
  /** Rule 21(a): masthead light — 225°, centred dead ahead, i.e. from right
   *  ahead to 22.5° abaft the beam on either side. */
  MASTHEAD: 225,

  /** Rule 21(b): sidelights — 112.5° each, from right ahead to 22.5° abaft
   *  the beam on their own side. Green to starboard, red to port. */
  SIDELIGHT: 112.5,

  /** Rule 21(c): sternlight — 135°, centred right aft, i.e. 67.5° from right
   *  aft on each side. Note 135 + 2 × 112.5 = 360: the sidelights and the
   *  sternlight exactly tile the horizon, with no gap and no overlap. */
  STERNLIGHT: 135,

  /** Rule 21(d): towing light — yellow, same characteristics as the
   *  sternlight of Rule 21(c). Rule 24(a)(iv) places it above that light. */
  TOWING: 135,

  /** Rule 21(e): all-round light — unbroken over 360°. */
  ALL_ROUND: 360
});

/**
 * Arc centres as relative bearings from the bow (000° = right ahead,
 * increasing to starboard).
 */
export const ARC_CENTRES = Object.freeze({
  MASTHEAD: 0,
  SIDELIGHT_STBD: ARCS.SIDELIGHT / 2,        // 056.25°
  SIDELIGHT_PORT: 360 - ARCS.SIDELIGHT / 2,  // 303.75°
  STERNLIGHT: 180,
  TOWING: 180,
  ALL_ROUND: 0
});

/**
 * Annex I §9(a)(i): intensity "shall decrease to reach practical cut-off
 * between 1 degree and 3 degrees outside the prescribed sectors". A real
 * light therefore does not vanish at a knife edge, and neither does this one.
 * 2° sits in the middle of the permitted band.
 */
export const CUT_OFF_DEG = 2;

/* ── Pure geometry helpers (exported so the quiz can reuse them) ────────── */

export const norm360 = (deg) => ((deg % 360) + 360) % 360;

/* ── Scene frame ───────────────────────────────────────────────────────────
   Three.js is right-handed with +Y up. Facing a vessel's bow (+Z) with +Y up,
   the right hand points along −X, so STARBOARD IS −X. Mapping starboard to +X
   would render every vessel as its mirror image: seen from astern, the green
   sidelight would appear on the left. All scene code goes through these two
   helpers instead of writing atan2/sin/cos by hand. */
export const STARBOARD_X = -1;

/** Relative bearing (deg, clockwise from the bow) of a point in a vessel frame. */
export function bearingOfLocal(x, z) {
  return norm360((Math.atan2(-x, z) * 180) / Math.PI);
}

/** Local x/z of the point on a relative bearing at a given range. */
export function localAtBearing(bearingDeg, range = 1) {
  const r = (bearingDeg * Math.PI) / 180;
  return { x: -Math.sin(r) * range, z: Math.cos(r) * range };
}

/** Smallest signed difference a → b, in (-180, 180]. */
export function angleDelta(a, b) {
  let d = norm360(b) - norm360(a);
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

/**
 * How brightly a light shows to an observer on a given relative bearing.
 *
 * @param {{arc:number, centre:number}} light
 * @param {number} observerBearing relative bearing of the observer from the bow
 * @returns {number} 1 inside the prescribed sector, ramping to 0 across the
 *                   Annex I §9(a)(i) cut-off band just outside it
 */
export function visibilityAt(light, observerBearing) {
  if (light.arc >= 360) return 1;

  const half = light.arc / 2;
  const off = Math.abs(angleDelta(light.centre, observerBearing));

  if (off <= half) return 1;
  if (off >= half + CUT_OFF_DEG) return 0;
  return 1 - (off - half) / CUT_OFF_DEG;
}

/** Resolve a database light with the same defaults in every consumer. */
export function resolveLight(light) {
  const arc = typeof light.arc === 'number' ? light.arc : ARCS[light.arc];
  let centre = light.arcCentre ?? light.centre;
  if (typeof centre !== 'number') centre = ARC_CENTRES[centre];
  if (centre === undefined) {
    centre = arc >= 360 ? 0 : light.id?.includes('stbd') ? ARC_CENTRES.SIDELIGHT_STBD
      : light.id?.includes('port') ? ARC_CENTRES.SIDELIGHT_PORT
      : /stern|towing/.test(light.id) ? 180 : 0;
  }
  return { ...light, arc, centre };
}

/** Prescribed sector only; the practical cut-off band is a rendering detail. */
export function inSector(light, bearing) {
  const resolved = resolveLight(light);
  return resolved.arc >= 360 || Math.abs(angleDelta(resolved.centre, bearing)) <= resolved.arc / 2;
}
