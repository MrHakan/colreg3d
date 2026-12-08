/**
 * The Imazu problem: 22 encounter situations with one to three target ships
 * on collision courses, the standard exam for collision-avoidance studies.
 * The cases are H. Imazu's (1987, PhD thesis, University of Tokyo); the
 * coordinates are Table 4 of Sawada, Sato and Majima (2021), J. Mar. Sci.
 * Technol. 26:509–524, doi:10.1007/s00773-020-00755-0 (CC BY 4.0).
 *
 * Frame. The paper's space-fixed frame (its Fig. 8) has X pointing up and Y
 * to the right, with the heading ψ measured from X towards Y: X is north, Y
 * is east and ψ is already a nautical course, so the table converts to this
 * app's frame (east e, north n, course clockwise from north) with
 * n = X, e = Y, course = ψ mod 360. Reading the same numbers as a maths
 * frame (0° = +x, counter-clockwise) mirrors every case: the vessel crossing
 * from starboard in case 2 would come from port. The paper's Fig. 10 draws
 * case 2 with the target to starboard of own ship.
 *
 * Own ship starts 6 nm south of the meeting point heading 000° for a
 * waypoint 6 nm north of it. Every target heads straight for the meeting
 * point at a speed that brings her there with own ship (the paper's TCPA of
 * 30 minutes at 12 knots). Pure module: no DOM and no Three.js.
 */

const NM = 1852;
const DEG = 180 / Math.PI;

export const IMAZU_SOURCE = Object.freeze({
  table: 'Sawada, Sato & Majima (2021), J. Mar. Sci. Technol. 26:509–524, Table 4',
  doi: '10.1007/s00773-020-00755-0',
  cases: 'H. Imazu (1987), PhD thesis, University of Tokyo'
});

/** Own ship's run to the meeting point, and on to the waypoint (nm). */
export const IMAZU_RUN = 6;
/** The paper's safe passing distance for ships up to about 300 m (m). */
export const IMAZU_SAFE = 0.5 * NM;
/** Own ship has arrived within this of the waypoint (m): this exercise's guide. */
export const IMAZU_ARRIVE = 0.5 * NM;
/** Distance past the waypoint at which the drill ends as missed (m): this exercise's guide, not a COLREG number. */
export const IMAZU_PAST = 1 * NM;

/**
 * Table 4 as printed: per case, each target's [X, Y, ψ] with X north and
 * Y east of the meeting point in nautical miles and ψ in degrees. Case 8
 * repeats case 5 and case 22 repeats case 15, as printed in the paper and
 * in the captv89 transcription.
 */
export const IMAZU_TABLE = Object.freeze([
  [[6, 0, 180]],
  [[0, 6, -90]],
  [[-4.2, 0, 0]],
  [[-4.243, -4.243, 45]],
  [[6, 0, 180], [0, 6, -90]],
  [[-5.909, 1.042, -10], [-4.243, 4.243, -45]],
  [[-4.2, 0, 0], [-4.243, 4.243, -45]],
  [[6, 0, 180], [0, 6, -90]],
  [[-5.196, 3, -30], [0, 6, -90]],
  [[0, 6, -90], [-5.796, -1.553, 15]],
  [[0, -6, 90], [-5.196, 3, -30]],
  [[-4.243, 4.243, -45], [-5.909, 1.042, -10]],
  [[6, 0, 180], [-5.909, -1.042, 10], [-4.243, -4.243, 45]],
  [[-5.909, 1.042, -10], [-4.243, 4.243, -45], [0, 6, -90]],
  [[-4.2, 0, 0], [-4.243, 4.243, -45], [0, 6, -90]],
  [[-2.97, -2.97, 45], [0, -6, 90], [0, 6, -90]],
  [[-4.2, 0, 0], [-5.909, -1.042, 10], [-4.243, 4.243, -45]],
  [[4.243, 4.243, -135], [-5.796, 1.553, -15], [-5.196, 3, -30]],
  [[-5.796, -1.553, 15], [-5.796, 1.553, -15], [4.243, 4.243, -135]],
  [[-4.2, 0, 0], [-5.796, 1.553, -15], [0, 6, -90]],
  [[-5.796, 1.553, -15], [-5.796, -1.553, 15], [0, 6, -90]],
  [[-4.2, 0, 0], [-4.243, 4.243, -45], [0, 6, -90]]
].map((targets) => Object.freeze(targets.map((t) => Object.freeze(t)))));

export const IMAZU_CASE_COUNT = IMAZU_TABLE.length;
export const IMAZU_CASE_NUMBERS = Object.freeze(Array.from({ length: IMAZU_CASE_COUNT }, (_, i) => i + 1));

const norm360 = (d) => ((d % 360) + 360) % 360;

/** A case number from 1 to 22, or 1. */
export const imazuCaseNumber = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= IMAZU_CASE_COUNT ? n : 1;
};

/**
 * One case laid out in this app's frame, with the meeting point at the
 * origin. Positions in metres, courses in degrees true, speeds in m/s.
 * @param {number} number case number, 1–22
 * @param {number} ownSpeed own ship's speed through the water (m/s)
 */
export function imazuLayout(number, ownSpeed) {
  const row = IMAZU_TABLE[imazuCaseNumber(number) - 1];
  const meetIn = (IMAZU_RUN * NM) / Math.max(ownSpeed, 0.1);
  return {
    number: imazuCaseNumber(number),
    own: { e: 0, n: -IMAZU_RUN * NM, heading: 0 },
    waypoint: { e: 0, n: IMAZU_RUN * NM },
    meetIn,
    targets: row.map(([X, Y, psi]) => {
      const range = Math.hypot(X, Y) * NM;
      return { e: Y * NM, n: X * NM, heading: norm360(psi), speed: range / meetIn, range };
    })
  };
}

/** Each target's situation as own ship first sees it, for the case list. */
export function imazuSituations(number) {
  const { own, targets } = imazuLayout(number, 6);
  return targets.map((t) => {
    // Where she bears from own ship (heading 000), and where own ship bears from her bow.
    const rel = norm360(Math.atan2(t.e - own.e, t.n - own.n) * DEG);
    const back = norm360(Math.atan2(own.e - t.e, own.n - t.n) * DEG - t.heading);
    if ((rel <= 6 || rel >= 354) && Math.abs(t.heading - 180) <= 6) return 'head-on';
    if (rel > 112.5 && rel < 247.5) return 'overtaken';
    if (back > 112.5 && back < 247.5) return 'overtaking';
    return rel < 180 ? 'crossing from starboard' : 'crossing from port';
  });
}

/** "Case 14 · 3 ships: crossing from starboard ×3". */
export function imazuLabel(number) {
  const list = imazuSituations(number);
  const counts = new Map();
  for (const s of list) counts.set(s, (counts.get(s) ?? 0) + 1);
  const parts = [...counts].map(([s, k]) => (k > 1 ? `${s} ×${k}` : s));
  return `Case ${imazuCaseNumber(number)} · ${list.length === 1 ? '1 ship' : `${list.length} ships`}: ${parts.join(', ')}`;
}
