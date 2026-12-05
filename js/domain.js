/**
 * Ship domain: the water a ship keeps clear around herself, after Fujii and
 * Goodwin. Four quarter-ellipses joined at the beam and the centreline,
 * larger ahead than astern and wider to starboard than to port, each a
 * multiple of one safe distance. A contact's normalised range is
 * hypot(ahead / a, starboard / b), with a and b the semi-axes on her side of
 * own ship: 1 is the boundary, below 1 is an intrusion, above 1 is clear.
 *
 * The shape and the safe distances are this exercise's guides, not COLREG
 * numbers: the Rules give no passing distance. The multipliers follow the
 * v2 defaults of captv89/autonomous-vessel-navigation (MIT; see
 * THIRD_PARTY_NOTICES). Pure module: no DOM and no Three.js.
 */

const NM = 1852;
const RAD = Math.PI / 180;

/** Domain semi-axes as multiples of the safe distance (exercise guide). */
export const DOMAIN_SHAPE = Object.freeze({ fore: 1.5, aft: 0.5, starboard: 1.2, port: 0.8 });

/**
 * Safe distance by setting, scaled by own ship's length so that a big ship
 * keeps more room than a small one (exercise guides, metres). Open water
 * runs from a quarter to half a mile; the narrow strait and the harbour
 * approaches allow much less, as the lanes and the channel do.
 */
export const SAFE_DISTANCE = Object.freeze({
  open: Object.freeze({ perLength: 4, min: 0.25 * NM, max: 0.5 * NM }),
  narrow: Object.freeze({ perLength: 1.2, min: 100, max: 250 })
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * The safe distance own ship should keep, in metres.
 * @param {{L: number}} spec own ship's particulars
 * @param {{narrow?: boolean|number, fixed?: number}} [where] narrow waters
 *   (true, or 0–1 to taper between open and narrow at the edge of a fairway),
 *   or a scenario's fixed figure (the Imazu drill uses the paper's 0.5 nm)
 */
export function safeDistance(spec, { narrow = false, fixed } = {}) {
  if (Number.isFinite(fixed) && fixed > 0) return fixed;
  const of = (g) => clamp(g.perLength * (spec?.L ?? 0), g.min, g.max);
  const t = clamp(Number(narrow) || 0, 0, 1);
  return of(SAFE_DISTANCE.open) + (of(SAFE_DISTANCE.narrow) - of(SAFE_DISTANCE.open)) * t;
}

/**
 * Where `other` lies in own ship's domain.
 * @returns {{r: number, ahead: number, starboard: number, a: number, b: number}}
 *   r the normalised range; ahead and starboard her position in own ship's
 *   frame (m); a and b the semi-axes on her side (m)
 */
export function domainRange(own, other, safe, shape = DOMAIN_SHAPE) {
  const h = own.heading * RAD;
  const de = other.e - own.e, dn = other.n - own.n;
  const ahead = de * Math.sin(h) + dn * Math.cos(h);
  const starboard = de * Math.cos(h) - dn * Math.sin(h);
  const a = safe * (ahead >= 0 ? shape.fore : shape.aft);
  const b = safe * (starboard >= 0 ? shape.starboard : shape.port);
  return { r: Math.hypot(ahead / a, starboard / b), ahead, starboard, a, b };
}

/**
 * The domain boundary as points in own ship's frame, [starboard, ahead] in
 * metres, clockwise from right ahead, closed (the last point repeats the
 * first). For overlays.
 */
export function domainOutline(safe, shape = DOMAIN_SHAPE, segments = 64) {
  const pts = [];
  for (let i = 0; i <= segments; i++) {
    const t = (i / segments) * 2 * Math.PI;
    const x = Math.sin(t), y = Math.cos(t);
    pts.push([x * safe * (x >= 0 ? shape.starboard : shape.port), y * safe * (y >= 0 ? shape.fore : shape.aft)]);
  }
  return pts;
}

/** Plain words for where she was: "0.31 nm on the starboard bow". */
export function domainWhere({ ahead, starboard }) {
  const range = Math.hypot(ahead, starboard);
  const rel = (Math.atan2(starboard, ahead) / RAD + 360) % 360;
  const side = rel < 180 ? 'starboard' : 'port';
  const off = rel < 180 ? rel : 360 - rel;
  const sector = off < 10 ? 'right ahead'
    : off < 67.5 ? `${side} bow` : off < 112.5 ? `${side} beam` : off < 170 ? `${side} quarter` : 'right astern';
  const where = sector.startsWith('right') ? sector : `on the ${sector}`;
  return `${(range / NM).toFixed(2)} nm ${where}`;
}
