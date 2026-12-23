/* ==========================================================================
   COLREG 3D — 3D scene & render engine
   --------------------------------------------------------------------------
   Three.js r185 (three@0.185.1). See the import map in index.html.

   Owns: renderer, camera, OrbitControls, sky, stars, the shader water plane,
   the day/night rig, and the camera→vessel relative-bearing calculation that
   drives the Aspect Angle Meter.

   COORDINATE CONVENTION (used by every other module)
     +Z = the vessel's bow          → relative bearing 000°
     −X = starboard                 → relative bearing 090°
     +Y = up; the sea surface is y = 0
   Three.js is right-handed, so facing +Z with +Y up puts starboard on −X.
   Relative bearing is therefore atan2(−x, z), normalised to [0, 360); see
   bearingOfLocal()/localAtBearing() in navigation.js.

   TRIANGLE BUDGET (~60k total)
     water 128×128 grid ......... 32 768   (64×64 = 8 192 in Lite FX)
     sky dome 24×16 ..............   768
     stars ...................... points, no triangles
     vessel + light cones ....... ~12 000
     leaves headroom for the simulator's second vessel.

   Three.js is imported DYNAMICALLY so that a missing asset or unsupported GPU degrades to
   "3D unavailable" instead of taking the whole application down with it —
   the catalogue, the rule text and the quiz still work without WebGL.
   ========================================================================== */

import { bearingOfLocal, localAtBearing } from './navigation.js';

let threePromise = null;

/** Memoised dynamic import, shared with lights.js and simulator.js. */
export function loadThree() {
  threePromise ??= (async () => {
    const THREE = await import('three');
    const { OrbitControls } = await import('three/addons/controls/OrbitControls.js');
    return { THREE, OrbitControls };
  })();
  return threePromise;
}

/* ── Tunables ──────────────────────────────────────────────────────────── */

const SEA_SIZE = 2400;              // metres across
const SEA_SEGMENTS = { full: 128, lite: 64 };
const SEA_FAR = 32000;              // flat far-water ring radius
const WAVE_FADE = 1050;             // swell gone by here; < SEA_SIZE/2 − one cell
const FOG_NEAR = 200;
const FOG_FAR = 1500;

const CAMERA = {
  fov: 42,
  near: 0.5,
  far: 4000,
  minDistance: 18,
  maxDistance: 900,
  /* Pitch lock: the eye may never reach or pass the sea surface plane.
     0.46π ≈ 82.8°, leaving a margin so the horizon stays visible. */
  maxPolarAngle: Math.PI * 0.46,
  minPolarAngle: Math.PI * 0.06,
  home: { radius: 95, polarDeg: 74, bearingDeg: 40 },
  targetHeight: 6                   // look at the superstructure, not the keel
};

/**
 * Range profiles. The trainer frames one vessel within a kilometre; the
 * voyage simulator needs coastlines and lights out to the horizon.
 */
const PROFILES = {
  default: { near: CAMERA.near, far: CAMERA.far, sky: 1, fogNear: FOG_NEAR, fogFar: FOG_FAR,
    minDistance: CAMERA.minDistance, maxDistance: CAMERA.maxDistance },
  voyage: { near: 1, far: SEA_FAR, sky: 11, fogNear: 1500, fogFar: 14000, minDistance: 6, maxDistance: 9000 }
};

/**
 * The sea and the sky are the dearest things to draw and stand behind the rest: the solid things are drawn first
 * (0), so that not a pixel of sea is worked out for a hull, a wheelhouse or a house to cover. The land (2) comes after
 * the sea, which hides most of its bed (sim-world.js), and the sky last.
 */
const ORDER = { water: 1, sky: 3 };

const PALETTE = {
  night: {
    zenith: 0x030711, horizon: 0x0a1c2e, deep: 0x020509,
    fog: 0x060d18, sun: 0xaec6e8, sunIntensity: 0.22, ambient: 0.17, stars: 1, shallow: 0x0b2a2e
  },
  // The sun on the horizon: half-way (DUSK_MIX) between the other two.
  dusk: {
    zenith: 0x2a4877, horizon: 0x958fa0, deep: 0x0a1e2f,
    fog: 0x878294, sun: 0xff9448, sunIntensity: 1.05, ambient: 0.36, stars: 0, shallow: 0x225a5c
  },
  day: {
    zenith: 0x2f7fc4, horizon: 0xa9cbe4, deep: 0x0d3550,
    fog: 0x9dc0dc, sun: 0xfff3dd, sunIntensity: 1.55, ambient: 0.55, stars: 0, shallow: 0x2f8f8a
  }
};

/** Day (1) and night (0) blend through dusk here. */
export const DUSK_MIX = 0.5;
/** The colour of the air towards the sun at dusk (linear), for a view with haze of its own. */
export const DUSK_GLOW = Object.freeze([0.96, 0.4, 0.15]);

/* ── Shaders ───────────────────────────────────────────────────────────── */

/* Four superposed directional waves. Deep-water dispersion (ω = √(g·k)) ties
   each wave's speed to its own length, which is what stops the surface from
   looking like a sliding texture. Normals are analytic — no derivative
   lookups, no extra passes. */
const WATER_VERT = /* glsl */`
  uniform float uTime;
  uniform float uChop;
  uniform vec4  uWaves[4];   // xy = direction, z = amplitude, w = wavelength
  uniform float uWaveFade;   // horizontal range at which the swell has died out
  uniform float uWaterLite;  // 1.0 in Lite FX, 0.0 in Full FX

  varying vec3  vWorld;
  varying vec3  vNormal;
  varying float vDist;
  varying float vCrest;      // 0 in a trough … 1 on the highest crest
  varying vec2  vWind;       // where the longest swell, and so the wind, comes from

  const float G = 9.81;

  void main() {
    /* Waves are evaluated in WORLD space: the grid follows the eye, and
       local-space phases would make the whole sea slide along with it. The
       swell fades out before the grid's edge so it meets the flat far-water
       ring without a seam. */
    vec4 world = modelMatrix * vec4(position, 1.0);
    float fadeAmp = 1.0 - smoothstep(uWaveFade * 0.62, uWaveFade, length(world.xz - cameraPosition.xz));
    float h = 0.0;
    float dhdx = 0.0;
    float dhdz = 0.0;
    float total = 0.0;

    // Perf: skip the wave loop entirely on far-water vertices (fadeAmp == 0), and
    // run 2 primary swells in Lite FX (waves 2–3 alias below the 37.5 m Lite cell
    // size anyway), saving 2 sin + 2 cos + 2 sqrt + 2 normalize (~24 ALU) per vertex.
    if (fadeAmp > 0.001) {
      bool isLite = uWaterLite > 0.5;
      for (int i = 0; i < 4; i++) {
        if (isLite && i >= 2) break;
        vec2  dir = normalize(uWaves[i].xy);
        float amp = uWaves[i].z * uChop * fadeAmp;
        float len = uWaves[i].w;
        float k   = 6.2831853 / len;
        float w   = sqrt(G * k);
        float phase = k * dot(dir, world.xz) + uTime * w;

        h    += amp * sin(phase);
        total += amp;
        float c = amp * k * cos(phase);
        dhdx += c * dir.x;
        dhdz += c * dir.y;
      }
    }

    world.y += h;
    vCrest  = total > 0.001 ? clamp(0.5 + 0.5 * h / total, 0.0, 1.0) : 0.0;
    vWorld  = world.xyz;
    vNormal = normalize(vec3(-dhdx, 1.0, -dhdz));
    vDist   = length(world.xyz - cameraPosition);
    vWind   = normalize(uWaves[0].xy);

    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

/* Clouds, shared by the sky dome, the stars they hide and the sea that mirrors them and lies in their shade: heaps
   with a flat base at CLOUD_BASE on a tile CLOUD_TILE across (makeClouds), as high as the tile says, under a thin
   veil of ice cloud. They keep their place over the eye and drift with the wind. */
export const CLOUD_GLSL = /* glsl */`
  uniform float uTime;
  uniform float uCloud;        // 0 clear … 1 overcast
  uniform sampler2D uClouds;   // R height of the heaps, G their billows, B ice cloud, A where the weather gathers
  uniform vec2 uHeaps;         // the tile's level a heap begins at, and how steeply it grows from there (setClouds)
  const float CLOUD_BASE = 900.0;
  const float CLOUD_TILE = 13000.0;

  /* The heap over a point of the cloud plane (in tiles), 0 or less none … 1 as high as they grow. */
  float heapFrom(vec4 a, float billow) {
    return (a.r + (billow - 0.5) * 0.24 + (a.a - 0.5) * (0.55 - 0.33 * uCloud) - uHeaps.x) * uHeaps.y;
  }
  vec2 cloudDrift() { return vec2(uTime * 0.0011, uTime * 0.0004); }
`;

/* For what lies under them: fragment shaders only, for the texture's level of detail. */
export const CLOUD_SHADE_GLSL = /* glsl */`
  ${CLOUD_GLSL}
  /* How much of the sun a cloud keeps from a point, given from the eye: 0 none … 1. Nothing of it under an
     overcast, where the whole day is dull (applyDayMix), nor with the sun low. */
  float cloudShade(vec3 fromEye, vec3 L) {
    vec2 at = (fromEye.xz + L.xz / max(L.y, 0.15) * (CLOUD_BASE - fromEye.y)) / CLOUD_TILE + cloudDrift();
    return smoothstep(-0.05, 0.40, heapFrom(texture2D(uClouds, at, 1.0), 0.6)) * smoothstep(0.06, 0.25, L.y)
      * (1.0 - smoothstep(0.65, 1.0, uCloud)) * step(0.001, uCloud);
  }
`;

/* The sky without its clouds and its sun: one gradient for the dome and for the sea that mirrors it. */
const SKY_GRADIENT_GLSL = /* glsl */`
  /* How much of dusk's colour there is: none by day and by night, little under an overcast. */
  float duskOf(float dayMix) {
    return smoothstep(0.04, 0.35, dayMix) * (1.0 - smoothstep(0.55, 0.95, dayMix)) * (1.0 - 0.85 * smoothstep(0.55, 1.0, uCloud));
  }
  /* How bright its colours burn: they sink with the sun. */
  float ember(float dayMix) { return mix(0.10, 1.0, smoothstep(0.02, 0.50, dayMix)); }
  /* 1 towards the sun … 0 a right angle off and behind. */
  float sunSide(vec3 dir, vec3 L) {
    return length(dir.xz) > 1e-3 && length(L.xz) > 1e-3 ? pow(max(dot(normalize(dir.xz), normalize(L.xz)), 0.0), 2.0) : 0.0;
  }
  /* The air at the horizon, which the sea fades into and the sky rises from: at dusk it glows on the sun's side.
     In fog there are no sides. */
  vec3 airTowards(vec3 air, vec3 dir, vec3 L, float dusk, float thick) {
    return mix(air, vec3(${DUSK_GLOW.map((c) => c.toFixed(2)).join(', ')}) * ember(uDayMix), dusk * (0.05 + 0.77 * sunSide(dir, L)) * (1.0 - smoothstep(0.1, 0.6, thick)));
  }
  vec3 skyGradient(vec3 dir, vec3 L, vec3 zenith, vec3 horizon, float dayMix, out float dusk) {
    float h = clamp(dir.y * 1.6 + 0.08, 0.0, 1.0);
    vec3 col = mix(horizon, zenith, pow(h, 0.7));
    // By day the air is brightest towards the sun and palest under it, and deepest blue a right angle off.
    float c = dot(dir, L);
    float low = 1.0 - smoothstep(0.0, 0.45, dir.y);
    col *= 1.0 + dayMix * (0.30 * c * c - 0.16) * (1.0 - low * 0.75);
    col = mix(col, vec3(0.90, 0.92, 0.92), dayMix * pow(max(c, 0.0), 3.0) * (0.10 + 0.26 * low));

    /* As the sun goes down the horizon on its side burns orange, a rose band stands over it, and the light goes
       out of the sky opposite first. */
    dusk = duskOf(dayMix);
    float side = sunSide(dir, L);
    col *= 1.0 - dusk * 0.28 * (1.0 - side) * (1.0 - low * 0.6);
    float burn = ember(dayMix), up = mix(0.45, 1.0, smoothstep(0.06, 0.45, dayMix));
    col = mix(col, vec3(0.80, 0.34, 0.35) * burn, dusk * (0.10 + 0.45 * side) * smoothstep(0.02, 0.14 * up, dir.y) * (1.0 - smoothstep(0.16 * up, 0.55 * up, dir.y)));
    return mix(col, vec3(1.00, 0.42, 0.14) * burn, dusk * (0.06 + 0.86 * side) * (1.0 - smoothstep(-0.02, 0.26 * up, dir.y)));
  }
`;

/* Fragment uniform vector budget (<= 60 for older mobile GPUs):
   20 scalar/vec uniforms (uTime, uDeep, uHorizon, uFogColor, uSunColor, uSunDir,
     uFogNear, uFogFar, uSpecular, uDayMix, uChop, uShallow, uSeabedBox,
     uLampCount, uWaterLite, uShipCount, uZenith, uCloud, uHeaps, uHaze)
   + 32 array vectors (uLamp[8] + uLampCol[8] + uShipA[8] + uShipB[8])
   +  1 active Three.js built-in (cameraPosition; fog:false, no tonemap uniform)
   = 53 active uniform vectors (+3 samplers uSeabed, uRipple, uClouds; 58 even if counting unused
     built-ins viewMatrix + isOrthographic). */
const WATER_FRAG = /* glsl */`
  precision highp float;

  uniform vec3  uDeep;
  uniform vec3  uHorizon;
  uniform vec3  uFogColor;
  uniform vec3  uSunColor;
  uniform vec3  uSunDir;
  uniform float uFogNear;
  uniform float uFogFar;
  uniform float uSpecular;
  uniform float uDayMix;
  uniform float uChop;
  uniform vec3  uShallow;
  uniform sampler2D uSeabed;  // R: (height + 30 m) / 40 m over uSeabedBox
  uniform vec4  uSeabedBox;   // x0, z0, x1, z1 in world metres; x0 > x1 means none
  uniform vec4  uLamp[8];     // nearest visible lights: xyz, w = brightness
  uniform vec3  uLampCol[8];
  uniform int   uLampCount;
  uniform float uWaterLite;   // 1.0 in Lite FX, 0.0 in Full FX
  uniform vec4  uShipA[8];    // xy = world (x, z), z = heading (rad), w = rot (rad/s, +stbd)
  uniform vec4  uShipB[8];    // x = length (m), y = beam (m), z = speed (kn), w = engine (-1..1)
  uniform int   uShipCount;
  uniform vec3  uZenith;      // the sky's own (the same uniforms as the dome's)
  uniform float uHaze;
  uniform sampler2D uRipple;  // makeRipples: RG slopes, B froth, A gusts

  varying vec3  vWorld;
  varying vec3  vNormal;
  varying float vDist;
  varying float vCrest;
  varying vec2  vWind;

  ${CLOUD_SHADE_GLSL}
  ${SKY_GRADIENT_GLSL}

  float hash12(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
               mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  /* Vessel wakes: bow cushion & normal-mapped bow shoulders, hull-side foam,
     curved aerated stern wake (3–6 L), normal-mapped Kelvin divergent arms
     (Full FX), and animated astern prop wash when engine < -0.1.
     Perf savings vs original shipWakeFoam:
     - Cheap AABB/wedge early-out runs before heading sin/cos or any noise (~95% sea pixels: 0 noise).
     - World noise computed lazily once outside the per-ship loop (saves 1–2 vnoise / ~24–48 ALU per extra overlapping ship).
     - along-coordinate branching skips bow+side+wHull math in the stern trail (~40 ALU + pow + exp per stern pixel)
       and skips stern math alongside the hull (~35 ALU per hull pixel).
     - sqrt replaces pow(bowU, 0.55) and pow(tWake, 0.75) (saves 2 pow / ~8 ALU per wake pixel).
     - Lite FX skips Kelvin, bow/Kelvin normal slopes, 2nd noise octave, astern noise sample, and uses 3 ships max. */
  void evalShipWakes(vec2 xz, float t, bool isLite, out float wakeWhite, out float wakeAero, out vec2 wakeSlope) {
    wakeWhite = 0.0;
    wakeAero = 0.0;
    wakeSlope = vec2(0.0);

    bool haveNoise = false;
    float n1 = 0.0;
    float n2 = 0.0;
    float foamN = 0.0;

    for (int i = 0; i < 8; i++) {
      if (i >= uShipCount) break;
      float L = max(1.0, uShipB[i].x);
      float B = max(1.0, uShipB[i].y);
      float spd = uShipB[i].z;
      float eng = uShipB[i].w;
      bool hasFwd = spd >= 0.5;
      bool hasAstern = eng < -0.1;
      if (!hasFwd && !hasAstern) continue;

      float wakeLen = hasFwd ? L * clamp(3.0 + (spd - 1.0) * 0.2, 3.0, 6.0) : 0.0;
      float rot = uShipA[i].w;
      vec2 d = xz - uShipA[i].xy;
      float maxR = hasFwd
        ? (0.55 * L + wakeLen * (abs(rot) > 0.0005 ? 1.15 : 1.0))
        : (0.65 * L + max(10.0, B * 1.2));
      if (abs(d.x) > maxR || abs(d.y) > maxR) continue;

      // Unpack bow unit vector only after AABB pass.
      float h = uShipA[i].z;
      vec2 fwd = vec2(-sin(h), cos(h));
      vec2 stbd = vec2(-fwd.y, fwd.x);
      float halfL = 0.5 * L;
      float halfB = 0.5 * B;
      float along = dot(d, fwd);
      float bowPad = max(8.0, B * 0.8);
      float aftLimit = hasFwd ? (halfL + wakeLen) : (halfL + max(12.0, B * 1.4));
      if (along > halfL + bowPad || along < -aftLimit) continue;

      float latSigned = dot(d, stbd);
      float lat = abs(latSigned);
      float aftBow = max(0.0, halfL - along);
      float behind = -halfL - along;
      float sternPad = max(1.5, L * 0.03);

      // Curved stern-wake centreline in a turn: a point distance s astern lies on the
      // circular arc the stern has travelled, offset by s^2 * rot / (2 * speed_ms) in
      // +stbd for rot > 0 (starboard turn). Smoothly saturated at low speed / tight turns.
      float bend = 0.0;
      float bendSlope = 0.0;
      if (hasFwd && behind > 0.0 && abs(rot) > 0.0005) {
        float speedMs = max(1.5, spd * 0.514444);
        float rawBend = 0.5 * behind * behind * rot / speedMs;
        float maxBend = wakeLen * 0.55;
        float denom = 1.0 + abs(rawBend) / maxBend;
        bend = rawBend / denom;
        bendSlope = (behind * rot / speedMs) / (denom * denom);
      }

      float wedgeLim = halfB + aftBow * 0.42 + max(10.0, B * 0.6);
      float wakeLim = halfB * 2.5 + max(10.0, B * 0.6);
      bool inWedge = lat <= wedgeLim;
      bool inCurved = hasFwd && behind > -sternPad && abs(latSigned - bend) <= wakeLim;
      if (!inWedge && !inCurved) continue;

      // Lazy world-space foam turbulence: evaluated at most once per pixel across all ships.
      if (!haveNoise) {
        n1 = vnoise(xz * 0.14 + vec2(t * 0.11, -t * 0.08));
        n2 = isLite ? n1 : vnoise(xz * 0.42 - vec2(t * 0.16, t * 0.12));
        foamN = isLite ? n1 : (n1 * 0.55 + n2 * 0.45);
        haveNoise = true;
      }

      float spdOn = hasFwd ? smoothstep(0.5, 4.5, spd) : 0.0;
      float spdFast = hasFwd ? smoothstep(0.5, 14.0, spd) : 0.0;
      float latSign = latSigned >= 0.0 ? 1.0 : -1.0;

      // 1 & 2 & 5. Hull-region terms (bow wave, side foam, astern wash); skipped in stern trail.
      float hullBack = max(5.5, B * 0.5);
      if (along > -halfL - hullBack && inWedge) {
        // Approximate waterline half-breadth along the hull (sqrt replaces pow 0.55).
        float bowU = clamp((halfL - along) / max(1.0, 0.22 * L), 0.0, 1.0);
        float sternU = clamp((along + halfL) / max(1.0, 0.16 * L), 0.0, 1.0);
        float wHull = halfB * mix(0.68, 1.0, sternU) * sqrt(bowU);

        // 1. Bow-wave cushion at stem + normal-mapped bow shoulders (Full FX).
        if (hasFwd && along > halfL - 0.30 * L) {
          vec2 stemRel = vec2((along - halfL) / max(1.8, B * 0.24), lat / max(1.6, B * 0.28));
          float bowTip = (1.0 - smoothstep(0.3, 1.35, length(stemRel))) * (0.65 + 0.35 * n2);
          float shW = max(1.8, B * 0.24);
          float shU = (lat - (wHull + aftBow * 0.15)) / shW;
          float shEnv = smoothstep(-1.5, max(1.5, 0.03 * L), aftBow)
                      * (1.0 - smoothstep(0.08 * L, 0.28 * L, aftBow));
          float shExp = abs(shU) < 3.0 ? exp(-shU * shU) : 0.0;
          float bowGain = (0.55 + 0.45 * spdFast) * spdOn;
          if (!isLite && shExp > 0.001) {
            // Analytic crest slope catches sun/sky specular instead of flat white paint.
            float shSlope = -2.0 * shU * shExp * shEnv * (0.18 + 0.20 * spdFast) * spdOn;
            wakeSlope += shSlope * (latSign * stbd + 0.18 * fwd);
          }
          // Full FX keeps only light breaking foam on the bow shoulder crest; Lite relies on foam.
          float shFoam = shExp * (isLite ? 0.62 : shExp * 0.34) * shEnv * (0.52 + 0.48 * foamN);
          wakeWhite = max(wakeWhite, max(bowTip * 0.86, shFoam) * bowGain);
        }

        // 2. Foam ribbon along both hull sides, fading aft toward the stern.
        if (hasFwd && along > -halfL - 2.0 && along < halfL + 2.0) {
          float hullMask = smoothstep(-halfL - 2.0, -halfL + 3.0, along)
                         * (1.0 - smoothstep(halfL - 1.0, halfL + 2.0, along));
          float sideOut = lat - wHull;
          float sideW = max(1.6, B * 0.24) * (0.75 + 0.55 * clamp(0.5 - along / L, 0.0, 1.0))
                      * (0.5 + 0.5 * spdFast);
          if (sideOut < sideW && sideOut > -max(1.0, halfB * 0.22)) {
            float sideBand = smoothstep(-max(1.0, halfB * 0.22), 0.25, sideOut)
                           * (1.0 - smoothstep(0.0, sideW, sideOut));
            float sideFade = mix(0.45, 0.95, smoothstep(-halfL, halfL * 0.65, along));
            float sideFoam = hullMask * sideBand * sideFade
                           * smoothstep(0.22, 0.74, foamN + 0.24 * (1.0 - clamp(sideOut / sideW, 0.0, 1.0)))
                           * spdOn;
            wakeWhite = max(wakeWhite, sideFoam * 0.68);
            wakeAero = max(wakeAero, hullMask * sideBand * sideFade * 0.45 * spdOn);
          }
        }

        // 5. Astern prop wash: turbulent wash moving forward from stern along aft hull sides.
        if (hasAstern && along < halfL) {
          float astPower = smoothstep(0.1, 0.55, -eng);
          float washFwd = along + halfL;
          float washLen = max(8.0, L * mix(0.28, 0.52, astPower));
          if (washFwd < washLen) {
            float astEnv = smoothstep(-max(5.0, B * 0.45), max(1.5, B * 0.15), washFwd)
                         * (1.0 - smoothstep(washLen * 0.18, washLen, washFwd));
            float washW = max(2.2, B * (0.28 + 0.24 * astPower)) + max(0.0, washFwd) * 0.14;
            float astBand;
            if (washFwd > 0.0) {
              float sOut = lat - wHull * 0.92;
              astBand = smoothstep(-max(1.2, halfB * 0.25), 0.3, sOut)
                      * (1.0 - smoothstep(0.0, washW, sOut + (n1 - 0.5) * washW * 0.45));
            } else {
              astBand = 1.0 - smoothstep(halfB * 0.45, halfB * 1.15 + washW * 0.4, lat + (n1 - 0.5) * washW * 0.35);
            }
            if (astEnv * astBand > 0.005) {
              float washSpeed = mix(2.5, 5.5, astPower);
              float advPhase = washFwd - t * washSpeed;
              float astN = isLite
                ? (0.5 + 0.5 * sin(advPhase * 0.55 + n1 * 4.0))
                : vnoise(vec2(advPhase * 0.22, lat * 0.35));
              float astTurb = smoothstep(0.18, 0.78, astN * 0.62 + foamN * 0.38
                            + 0.22 * (1.0 - clamp(washFwd / washLen, 0.0, 1.0)));
              float astStr = astEnv * astBand * astTurb * astPower;
              wakeWhite = max(wakeWhite, astStr * 0.78);
              wakeAero = max(wakeAero, astStr * 0.88);
            }
          }
        }
      }

      // 3. Curved turbulent stern wake: white prop-churn near stern, aerated turquoise mid/far.
      if (inCurved) {
        float sAst = max(0.0, behind);
        float tWake = clamp(sAst / wakeLen, 0.0, 1.0);
        // sqrt(sqW) * sqW == tWake^0.75 exactly, replacing pow() with 1 sqrt + 1 mul.
        float sqW = sqrt(tWake);
        float wakeHalfW = halfB * (0.88 + 1.45 * sqrt(sqW) * sqW);
        float latWake = abs(latSigned - bend);
        if (!isLite && abs(bendSlope) > 0.01) latWake *= inversesqrt(1.0 + bendSlope * bendSlope);
        float crossN = latWake / max(1.0, wakeHalfW);
        if (crossN < 1.38) {
          // Multi-scale lateral breakup kills the straight ribbon edge near the stern.
          float edgeWarp = isLite
            ? (n1 - 0.5) * 0.58
            : ((n1 - 0.5) * 0.46 + (n2 - 0.5) * 0.32);
          float wakeEdge = 1.0 - smoothstep(0.30, 1.04, crossN + edgeWarp);
          float propCore = 0.64 + 0.36 * (1.0 - smoothstep(0.0, 0.50, crossN));
          float edgeU = (crossN - 0.64 + (n1 - 0.5) * 0.22) * 4.2;
          float edgeRibbon = abs(edgeU) < 2.6 ? 0.17 * exp(-edgeU * edgeU) * (0.45 + 0.55 * n2) * (1.0 - tWake) : 0.0;
          float rem = max(0.0, 1.0 - tWake);
          float wakeEnv = smoothstep(-sternPad, sternPad, behind) * rem * sqrt(rem);
          float spdFac = (0.55 + 0.45 * spdFast) * spdOn;
          float baseWake = wakeEnv * wakeEdge * (propCore + edgeRibbon) * spdFac;

          // Aerated turquoise plume carries through mid/far wake.
          float aeroTurb = smoothstep(0.14 + 0.36 * tWake, 0.72 + 0.14 * tWake, foamN + 0.28 * (1.0 - tWake));
          wakeAero = max(wakeAero, baseWake * aeroTurb * mix(0.86, 0.50, sqW));

          // Crisp white aerated foam only close astern, lacy rather than chalky.
          float closeWhite = 1.0 - smoothstep(0.0, 0.46, sqW);
          if (closeWhite > 0.001) {
            float whiteTurb = smoothstep(0.32 + 0.28 * sqW, 0.84, foamN + 0.22 * (1.0 - sqW));
            wakeWhite = max(wakeWhite, baseWake * whiteTurb * closeWhite * 0.72);
          }
        }
      }

      // 4. Normal-mapped Kelvin-angle (19.47 deg) echelon arms for faster ships (Full FX only).
      if (!isLite && hasFwd && aftBow > 0.0 && inWedge) {
        float kelvinGain = smoothstep(6.5, 13.0, spd);
        if (kelvinGain > 0.001) {
          float armLat = halfB * 0.26 + aftBow * 0.353553;
          float armW = max(2.4, B * 0.24) + aftBow * 0.036;
          float armU = (lat - armLat) / armW;
          if (abs(armU) < 2.8) {
            float armEnv = smoothstep(0.02 * L, 0.16 * L, aftBow)
                         * (1.0 - smoothstep(0.18 * wakeLen, 0.72 * wakeLen, aftBow));
            float kWave = exp(-armU * armU);
            // Deep-water Kelvin wavelength lambda = 2*pi*V^2/g ~ 0.17 * kn^2.
            float kLen = max(14.0, 0.17 * spd * spd);
            float kPhi = armU * 2.5 - aftBow * (3.14159 / kLen);
            float cPhi = cos(kPhi);
            float sPhi = sin(kPhi);
            float dArm = (-2.0 * armU * cPhi - 2.5 * sPhi) * kWave;
            float dAft = (0.36 * sPhi) * kWave;
            float kAmp = kelvinGain * armEnv * 0.095;
            wakeSlope += kAmp * (dArm * (latSign * stbd * 0.943 + fwd * 0.333) - dAft * fwd);
            // Only faint breaking froth on the highest echelon crests.
            float crest = max(0.0, cPhi) * kWave;
            wakeWhite = max(wakeWhite, kelvinGain * armEnv * crest * crest * smoothstep(0.45, 0.85, n1) * 0.14);
          }
        }
      }
    }
  }

  /* Water depth under this point, from the scenario's terrain. Open water
     (or no terrain at all) reads as deep. */
  float depthAt(vec2 xz) {
    if (uSeabedBox.x > uSeabedBox.z) return 60.0;
    vec2 uv = (xz - uSeabedBox.xy) / (uSeabedBox.zw - uSeabedBox.xy);
    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return 60.0;
    return 30.0 - texture2D(uSeabed, uv).r * 40.0;
  }

  /* The sea too small to tessellate: a tile of small waves (makeRipples), laid over itself at sizes that
     share no factor, each running downwind at its own waves' speed. Its mipmaps average it out where it is
     smaller than a pixel, so it neither aliases nor shimmers towards the horizon; what the average loses is
     given back as roughness (main). The gusts push the smaller ones about, so that no tile is seen repeated. */
  vec4 ripple(vec2 p, float tile, float speed) {
    return texture2D(uRipple, vec2((p.x + uTime * speed) / tile, p.y / tile));
  }

  void main() {
    bool isLite = uWaterLite > 0.5;
    float sea = clamp(uChop, 0.0, 2.5);

    // Along and across the wind (the ripples are laid along it).
    vec2 across = vec2(-vWind.y, vWind.x);
    vec2 w = vec2(dot(vWorld.xz, vWind), dot(vWorld.xz, across));
    vec4 r0 = ripple(w, 433.0, 6.0);
    vec2 s0 = r0.rg * 2.0 - 1.0;
    float gust = r0.a;                                  // cat's paws: darker, rougher patches of wind
    float steep = (0.045 + 0.075 * sea) * (0.6 + 0.8 * gust);
    vec2 w1 = vec2(0.97, 0.24) * w.x + vec2(-0.24, 0.97) * w.y + vec2(11.0, -8.0) * gust;
    vec4 r1 = ripple(w1, 71.0, 2.8);
    vec2 s1 = r1.rg * 2.0 - 1.0;
    vec2 slope = s0 * 0.45 + s1 * 0.95 * (1.0 - smoothstep(500.0, 2200.0, vDist));
    float froth = r1.b;
    if (!isLite) {
      // The finest, for the water near her: Lite FX goes without.
      vec4 r2 = ripple(vec2(0.88, -0.47) * w.x + vec2(0.47, 0.88) * w.y + vec2(-5.0, 7.0) * gust, 17.3, 1.2);
      vec2 s2 = r2.rg * 2.0 - 1.0;
      slope += vec2(0.88 * s2.x + 0.47 * s2.y, -0.47 * s2.x + 0.88 * s2.y) * 0.9 * (1.0 - smoothstep(60.0, 330.0, vDist));
      froth = froth * 0.55 + r2.b * 0.45;
    }
    slope *= steep;
    vec2 tilt = slope.x * vWind + slope.y * across;

    float depth = depthAt(vWorld.xz);
    float wakeNear = isLite ? (1.0 - smoothstep(400.0, 1400.0, vDist))
                            : (1.0 - smoothstep(700.0, 2600.0, vDist));
    float wakeWhite = 0.0;
    float wakeAero = 0.0;
    vec2 wakeSlope = vec2(0.0);
    if (uShipCount > 0 && wakeNear > 0.001 && depth > 0.01) {
      evalShipWakes(vWorld.xz, uTime, isLite, wakeWhite, wakeAero, wakeSlope);
      float depthMask = smoothstep(0.0, 0.8, depth) * wakeNear;
      wakeSlope *= depthMask;
      // Dimmer at night so wakes never grey out navigation light reflections.
      float wakeVis = depthMask * mix(0.32, 1.0, uDayMix);
      wakeWhite *= wakeVis;
      wakeAero *= wakeVis;
    }

    vec3 N = normalize(vec3(vNormal.x - tilt.x - wakeSlope.x,
                            vNormal.y,
                            vNormal.z - tilt.y - wakeSlope.y));
    vec3 V = normalize(cameraPosition - vWorld);
    vec3 L = normalize(uSunDir);

    // How rough the sea is within this pixel: nothing close by, where the waves are drawn, all of it far off.
    float rough = steep * 1.6 * smoothstep(60.0, 1600.0, vDist);

    // Schlick's fresnel. A rough sea never lies flat to the eye: towards the horizon it is the wavelets'
    // near faces that are seen, so it mirrors less of the sky, and a higher part of it, than still water.
    float f1 = 1.0 - clamp(dot(N, V), 0.0, 1.0);
    float f2 = f1 * f1;
    float fres = 0.02 + 0.98 * f2 * f2 * f1 / (1.0 + 3.2 * rough + 1.1 * steep);

    /* Shoaling water turns from deep blue to a lighter green-blue over the
       last ~12 m of depth, mostly where we look down into it; a breaking
       band of foam marks the last metre or two before the beach. */
    float shoal = (1.0 - smoothstep(1.0, 12.0, depth)) * (1.0 - fres);
    vec3 deep = mix(uDeep, uShallow, shoal * mix(0.25, 0.7, uDayMix));

    // The clouds' shade, on the light that comes up out of the water and on the sun's path. Lite FX goes without.
    float sunlit = 1.0;
    if (!isLite) sunlit -= uDayMix * cloudShade(vWorld - cameraPosition, L);
    deep *= 0.62 + 0.38 * sunlit;

    // Less light comes up out of the troughs; more through the backs of the waves, green, against the sun.
    deep *= 1.0 + (vCrest - 0.5) * 0.5 * min(sea, 1.6);
    float through = max(dot(-V.xz, normalize(L.xz + 1e-4)), 0.0);
    deep += uShallow * uDayMix * through * smoothstep(0.55, 1.0, vCrest) * min(sea, 1.5) * 0.10;

    // The sky the wavelet faces: its gradient, and the wide glow round the sun.
    vec3 R = reflect(-V, N);
    R.y = abs(R.y) + rough;
    R = normalize(R);
    float dusk;
    vec3 sky = skyGradient(R, L, uZenith, uHorizon, uDayMix, dusk);
    // A rippled sea shows a cloud only as a paler patch, and in Lite FX only how much of the sky they fill.
    float over = uCloud * 0.35;
    if (!isLite && uCloud > 0.0) over = 0.6 * smoothstep(-0.15, 0.45, heapFrom(textureLod(uClouds, R.xz / max(R.y, 0.08) * CLOUD_BASE / CLOUD_TILE + cloudDrift(), 3.0 + rough * 3.0), 0.6));
    vec3 pale = mix(mix(vec3(0.03, 0.04, 0.06), vec3(0.52, 0.65, 0.80) * (1.0 - 0.18 * uCloud), uDayMix), vec3(0.74, 0.47, 0.38) * ember(uDayMix), dusk * 0.6);
    sky = mix(sky, pale, over * smoothstep(0.0, 0.3, R.y));
    sky = mix(airTowards(uFogColor, R, L, dusk, uHaze), sky, smoothstep(-0.02, 0.16, R.y));
    float toSun = max(dot(R, L), 0.0);
    sky += uSunColor * pow(toSun, mix(60.0, 14.0, uDayMix)) * mix(0.10, 0.16, uDayMix) * (1.0 - uCloud * 0.5);
    sky = mix(sky, airTowards(uFogColor, R, L, dusk, uHaze), uHaze);

    vec3 col = mix(deep, sky, fres);

    // Sun/moon glitter path: sharp sparks close by, spread into a broad sheen where the wavelets are lost.
    vec3  H     = normalize(L + V);
    float shine = mix(420.0, 220.0, uDayMix) / (1.0 + 26.0 * rough);
    float spec  = pow(max(dot(N, H), 0.0), shine);
    col += uSunColor * spec * uSpecular * (0.15 + 0.85 * sunlit) * (0.35 + 0.65 / (1.0 + 26.0 * rough)) * mix(1.0, 1.7, uDayMix);

    /* Navigation lights and beacons laid on the water: the same glossy
       reflection as the moon's path, so the wavelets stretch each into a
       wavering column towards the eye, in the light's own colour. */
    vec3 glow = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      if (i >= uLampCount) break;
      vec3 toLamp = uLamp[i].xyz - vWorld;
      float dLamp = length(toLamp);
      vec3 Lp = toLamp / max(0.001, dLamp);
      float ndh = dot(N, normalize(Lp + V));
      // 0.85^220 < 3e-16: skip pow() on >90% of pixels outside the glitter column.
      if (ndh > 0.85) {
        float s = pow(ndh, 220.0);
        // Dimmer with distance from the light, so far lights leave a thread, not a beam.
        glow += uLampCol[i] * s * uLamp[i].w / (1.0 + dLamp / 400.0);
      }
    }
    // Soft cap: stacked lights must not wash out to white and lose their colour.
    col += glow / (1.0 + max(max(glow.r, glow.g), glow.b)) * (1.0 - uDayMix * 0.8);

    // Subtle sub-surface lift on wave backs, daytime only.
    float lambert = max(dot(N, L), 0.0);
    col += uHorizon * lambert * 0.06 * uDayMix * sunlit;

    // Surf along the shore, white horses in a rough sea, and vessel bow waves / wakes.
    vec3 foamCol = mix(vec3(0.07, 0.09, 0.12), vec3(0.92, 0.95, 0.96), uDayMix);
    vec3 aeroCol = mix(uShallow, foamCol, 0.55);
    float foam = 0.0;
    float near = isLite ? (1.0 - smoothstep(150.0, 850.0, vDist))
                        : (1.0 - smoothstep(250.0, 1400.0, vDist));
    bool wantSurf = depth < 2.8;
    bool wantCrest = uChop > 0.95 && vCrest > 0.55;
    if (near > 0.001 && (wantSurf || wantCrest)) {
      // Lite FX has no fine tile to take its froth from.
      if (isLite) froth = vnoise(w * vec2(0.22, 0.6) + vec2(uTime * 0.25, 0.0));
      float grain = froth;
      float surf = wantSurf
        ? (1.0 - smoothstep(0.2, 2.6, depth)) * smoothstep(0.35, 0.75,
          grain * 0.6 + 0.4 * (0.5 + 0.5 * sin(uTime * 1.3 - depth * 2.4)))
        : 0.0;
      float crest = 0.0;
      if (wantCrest) {
        // White horses: on the crests, where the gusts are, torn into streaks downwind.
        crest = smoothstep(0.58, 0.88, vCrest + (gust - 0.5) * 0.3) * smoothstep(0.95, 2.0, uChop) * smoothstep(0.50, 0.70, froth);
      }
      foam = max(surf * 0.85, crest * 0.75) * near;
    }
    if (wakeAero > 0.001) col = mix(col, aeroCol, clamp(wakeAero, 0.0, 0.78));
    foam = max(foam, wakeWhite);
    if (foam > 0.001) col = mix(col, foamCol, clamp(foam, 0.0, 1.0));

    float fog = smoothstep(uFogNear, uFogFar, vDist);
    col = mix(col, airTowards(uFogColor, -V, L, dusk, uHaze), fog);

    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
  }
`;

const SKY_VERT = /* glsl */`
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    // Drawn last and as far as can be, so behind whatever is farther than the dome.
    gl_Position = (projectionMatrix * modelViewMatrix * vec4(position, 1.0)).xyww;
  }
`;

const SKY_FRAG = /* glsl */`
  precision highp float;
  uniform vec3  uZenith;
  uniform vec3  uHorizon;
  uniform vec3  uFogColor;
  uniform vec3  uSunColor;
  uniform vec3  uSunDir;
  uniform float uDayMix;
  uniform float uHaze;     // 0 clear air … 1 the sky is lost in fog
  varying vec3  vDir;
  uniform float uFull;     // 1 the heaps have sides, or 0, Lite FX, a base alone
  ${CLOUD_GLSL}
  ${SKY_GRADIENT_GLSL}

  /* Up through the heaps from their base: how much of the sky they hide (x), how high the light that reaches the
     eye left them (y), and how thick they stand there (z); at is where, on the cloud plane. */
  vec3 heaps(vec3 dir, out vec2 at, out vec4 fine) {
    // The level of detail, taken before any branch: a derivative inside one is not to be relied on.
    vec2 along = dir.xz / max(dir.y, 0.015) / CLOUD_TILE;
    at = along * CLOUD_BASE + cloudDrift();
    vec2 dx = dFdx(at), dy = dFdy(at);
    float lod = 0.25 * log2(max(1e-20, dot(dx, dx) * dot(dy, dy))) + 7.7;
    fine = vec4(0.0);
    if (dir.y < 0.015 || uCloud <= 0.0) return vec3(0.0);
    if (uFull < 0.5) {
      fine = textureLod(uClouds, at * 5.0, lod + 2.3);
      float h = heapFrom(textureLod(uClouds, at, lod), fine.g);
      return vec3(clamp(h * 5.0, 0.0, 1.0), 0.0, clamp(h, 0.0, 1.0));
    }
    // Low down the ray runs far through the layer: it goes less high there, and sees no more of a heap than its steps do.
    float rise = min(1.0, 0.12 + 2.6 * dir.y);
    vec2 stride = along * 300.0 * rise;
    fine = textureLod(uClouds, at * 5.0, lod + 2.3);
    float billow = fine.g;
    lod = max(lod, 0.5 * log2(dot(stride, stride)) + 7.4);
    // Its base first, the thinner the clearer; then its side, if the ray meets one farther up. What lies between two
    // samples is taken as straight, so that no step shows.
    float below = heapFrom(textureLod(uClouds, at, lod), billow);
    float solid = clamp(below * 5.0, 0.0, 1.0);
    float clear = 1.0 - solid, height = 0.0, thick = solid * min(below, 1.0);
    vec2 p = at, seen = solid * at;
    if (clear > 0.05) {
      for (int i = 1; i < 3; i++) {
        p += stride;
        float up = float(i) * rise / 3.0;
        float h = heapFrom(textureLod(uClouds, p, lod), billow), now = h - up;
        solid = clamp((max(below, now) + 0.02) / (abs(now - below) + 0.16), 0.0, 1.0) * clear;
        height += solid * up; thick += solid * clamp(h, 0.0, 1.0); seen += solid * p;
        clear -= solid;
        below = now;
      }
    }
    float hid = 1.0 - clear;
    if (hid > 0.001) { height /= hid; thick /= hid; at = seen / hid; }
    return vec3(hid, height, thick);
  }

  void main() {
    vec3 dir = normalize(vDir);
    vec3 L = normalize(uSunDir);
    float dusk;
    vec3 col = skyGradient(dir, L, uZenith, uHorizon, uDayMix, dusk);

    float d = max(dot(dir, L), 0.0);

    vec2 at;
    vec4 fine;
    vec3 heap = heaps(dir, at, fine);

    // The veil of ice cloud, high up: thin, drawn out, whitest towards the sun.
    float d2 = d * d, d8 = d2 * d2 * d2 * d2;
    float veil = smoothstep(0.45, 1.05, fine.b * 0.8 + fine.a * 0.4) * smoothstep(0.03, 0.30, dir.y) * min(1.0, uCloud * 2.5) * 0.5;
    vec3 ice = mix(vec3(0.05, 0.062, 0.09), vec3(0.93, 0.95, 0.97), uDayMix) + uSunColor * d8 * 0.22;
    float burn = ember(uDayMix), side = sunSide(dir, L);
    col = mix(col, mix(ice, mix(vec3(0.62, 0.50, 0.56), vec3(1.0, 0.58, 0.38), side) * burn, dusk * 0.85), veil);
    float cover = veil * 0.5;

    if (heap.x > 0.0) {
      // Sunlit where the heap falls away towards the sun, in its own shade where it rises; flat bases grey, the
      // greyer the thicker they stand, and the edges thin enough for the sun to come through.
      vec2 toSun = normalize(L.xz + 1e-4) * 0.018;
      float rise = 0.0;
      if (uFull > 0.5) rise = clamp(heapFrom(textureLod(uClouds, at + toSun, 1.0), 0.6), 0.0, 1.0) - heap.z;
      float lit = smoothstep(0.0, 1.0, 0.66 + heap.y * 1.4 - heap.z * 0.80 - rise * 0.7 + (fine.g - 0.6) * 0.7);
      vec3 shade = mix(vec3(0.030, 0.037, 0.055), vec3(0.44, 0.51, 0.60), uDayMix);
      vec3 light = mix(vec3(0.095, 0.112, 0.150), vec3(1.0, 0.985, 0.96), uDayMix);
      // At dusk lit from the side, orange towards the sun and rose away from it, and slate where it does not reach.
      light = mix(light, mix(vec3(0.80, 0.52, 0.50), vec3(1.0, 0.54, 0.32), side) * burn, dusk * 0.9);
      shade = mix(shade, vec3(0.27, 0.22, 0.31) * burn, dusk * 0.85);
      vec3 cloud = mix(shade, light, lit);
      // Overcast, less light comes through: a darker ceiling.
      cloud *= 1.0 - 0.24 * smoothstep(0.6, 1.0, uCloud);
      cloud += uSunColor * d8 * (1.0 - heap.z) * 0.45;
      // The farther off, the more air stands before them.
      float air = 0.045 / (dir.y + 0.045);
      cloud = mix(cloud, airTowards(mix(uHorizon, uFogColor, 0.4), dir, L, dusk, 0.0), air);
      float hid = heap.x * smoothstep(0.015, 0.07, dir.y);
      col = mix(col, cloud, hid);
      cover = max(cover, hid);
    }

    /* The sea fades to fog colour at its far edge, so the sky has to meet it
       in the same colour or a hard band appears along the horizon. */
    col = mix(airTowards(uFogColor, dir, L, dusk, uHaze), col, smoothstep(-0.02, 0.16, dir.y));

    // Glow around the sun/moon, tighter at night, and the disc itself.
    col += uSunColor * pow(d, mix(160.0, 24.0, uDayMix)) * mix(0.5, 0.9, uDayMix) * (1.0 - cover * 0.6);
    float r0 = mix(0.99993, 0.99990, uDayMix), r1 = mix(0.99997, 0.99994, uDayMix);
    col += uSunColor * smoothstep(r0, r1, d) * mix(1.4, 5.0, uDayMix) * (1.0 - cover) * (1.0 - smoothstep(0.8, 1.0, uCloud)) * (1.0 - smoothstep(0.2, 0.8, uHaze));

    col = mix(col, airTowards(uFogColor, dir, L, dusk, uHaze), uHaze);
    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
  }
`;

const STAR_VERT = /* glsl */`
  uniform float uSize;
  uniform float uOpacity;
  attribute float aBright;   // 1 the brightest … 0
  varying float vAlpha;
  varying float vWarm;
  ${CLOUD_GLSL}
  void main() {
    vec3 dir = normalize(position);
    // Stars sit behind the clouds, and near the horizon behind more air.
    vec2 along = dir.xz / max(dir.y, 0.02) * CLOUD_BASE / CLOUD_TILE, at = along + cloudDrift();
    float heap = 0.0;
    if (uCloud > 0.0) {
      // Behind a heap's base, or its side half-way up.
      float billow = textureLod(uClouds, at * 5.0, 1.0).g, half_ = 0.5 * min(1.0, 0.12 + 2.6 * dir.y);
      heap = max(heapFrom(textureLod(uClouds, at, 1.0), billow), heapFrom(textureLod(uClouds, at + along * half_, 1.0), billow) - half_);
      heap = smoothstep(0.0, 0.2, heap);
    }
    vAlpha = uOpacity * (1.0 - heap) * (0.22 + 0.78 * aBright) * mix(0.55, 1.0, smoothstep(0.0, 0.35, dir.y));
    vWarm = fract(aBright * 37.0 + position.x * 0.013);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = uSize * (0.75 + 0.9 * aBright);
  }
`;

const STAR_FRAG = /* glsl */`
  precision mediump float;
  uniform vec3 uColor;
  varying float vAlpha;
  varying float vWarm;
  void main() {
    // A round point with a soft edge, bluish or yellowish as stars are.
    float a = 1.0 - smoothstep(0.35, 1.0, length(gl_PointCoord * 2.0 - 1.0));
    gl_FragColor = vec4(uColor * mix(vec3(0.86, 0.94, 1.0), vec3(1.0, 0.92, 0.80), vWarm * vWarm), vAlpha * a);
    #include <colorspace_fragment>
  }
`;

/* ── Helpers ───────────────────────────────────────────────────────────── */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smoothstep01 = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;
const norm360 = (deg) => ((deg % 360) + 360) % 360;

/** Texels along the ripple tile's side. */
const RIPPLE_SIZE = 256;

/**
 * A tile of small waves for the water's shader, RGBA: R, G the slopes along and across the wind (0.5 = level),
 * B the froth's grain, drawn out along the wind, A the gusts' patches. Every wave has a whole number of
 * crests along each side, so the tile repeats without a seam. The same tile every time.
 */
export function makeRipples(size = RIPPLE_SIZE) {
  let seed = 0x5ea;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const cosine = new Float32Array(size);
  for (let i = 0; i < size; i++) cosine[i] = Math.cos(2 * Math.PI * i / size);
  const turn = (i) => ((i % size) + size) % size;
  const quarter = size / 4, n = size * size;
  const data = new Uint8Array(n * 4);
  /**
   * One or two channels from every wave of up to `top` crests a side: `power(k, along)` is a wave's strength by
   * its crests a side and the cosine of its angle to the wind, `share` what each channel takes of it. A row's
   * waves are first added up by their crests along the row, so each texel sums `top` terms, not every wave.
   */
  const lay = (channels, top, power, share) => {
    const waves = [];
    for (let kx = 0; kx <= top; kx++) {
      for (let ky = kx ? -top : 1; ky <= top; ky++) {
        const k = Math.hypot(kx, ky), a = k <= top ? power(k, kx / k, kx, ky) * (0.4 + 1.2 * rnd()) : 0;
        if (a > 1e-4) waves.push({ kx, ky, phase: Math.floor(rnd() * size), a: share.map((s) => a * s(kx / k, ky / k)) });
      }
    }
    channels.forEach((channel, c) => {
      const field = new Float32Array(n), re = new Float32Array(top + 1), im = new Float32Array(top + 1);
      let sum = 0;
      for (let y = 0; y < size; y++) {
        re.fill(0); im.fill(0);
        for (const w of waves) {
          const p = turn(w.ky * y + w.phase);
          re[w.kx] += w.a[c] * cosine[p]; im[w.kx] += w.a[c] * cosine[turn(p - quarter)];
        }
        for (let kx = 0; kx <= top; kx++) {
          const p = re[kx], q = im[kx];
          if (!p && !q) continue;
          for (let x = 0, i = y * size, u = 0; x < size; x++, i++) {
            field[i] += p * cosine[u] - q * cosine[u >= quarter ? u - quarter : u - quarter + size];
            u += kx; if (u >= size) u -= size;
          }
        }
      }
      for (let i = 0; i < n; i++) sum += field[i] * field[i];
      // Three standard deviations to the full range: the slopes' own scale is the shader's.
      const scale = 127.5 / (3 * Math.sqrt(sum / n));
      for (let i = 0; i < n; i++) data[i * 4 + channel] = Math.max(0, Math.min(255, Math.round(127.5 + field[i] * scale)));
    });
  };
  // Every octave of the ripples as steep as the next, as in a wind sea, most of them running near the wind.
  lay([0, 1], 34, (k, along) => (k < 3 ? 0 : along ** 1.5 / k * Math.exp(-((k / 24) ** 4))), [(x) => x, (x, y) => y]);
  lay([2], 36, (k, along, kx, ky) => { const m = Math.hypot(kx * 2.4, ky); return m < 5 || m > 34 ? 0 : 1 / Math.sqrt(m); }, [() => 1]);
  lay([3], 6, (k) => 1 / k, [() => 1]);
  return data;
}

/** The tile's level at which the heaps begin, by the amount of cloud: a tenth of the sky at 0.2, a quarter at 0.45, all but gaps at 1. */
const HEAP_LEVEL = [[0, 1.2], [0.2, 0.86], [0.45, 0.72], [0.8, 0.53], [0.9, 0.43], [1, 0.24]];
export function heapLevel(cloud) {
  const i = Math.max(1, HEAP_LEVEL.findIndex(([c]) => c >= cloud)), [c0, a] = HEAP_LEVEL[i - 1], [c1, b] = HEAP_LEVEL[i];
  return lerp(a, b, (cloud - c0) / (c1 - c0));
}

/** Texels along the cloud tile's side. */
const CLOUD_SIZE = 256;

/**
 * A tile of cloud for the sky's shader, RGBA: R how high the heaps stand, G the billows on them, B ice cloud drawn
 * out along the wind, A where the weather gathers. It repeats without a seam. The same tile every time.
 */
export function makeClouds(size = CLOUD_SIZE) {
  let seed = 0xc10d;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const n = size * size, data = new Uint8Array(n * 4);
  /** Adds `gain` × smooth noise of cx by cy cells to `field`. */
  const smooth = (field, cx, cy, gain) => {
    const grid = Float32Array.from({ length: cx * cy }, rnd);
    for (let y = 0, i = 0; y < size; y++) {
      const v = y * cy / size, y0 = Math.floor(v), fy = v - y0, wy = fy * fy * (3 - 2 * fy), a = y0 * cx, b = ((y0 + 1) % cy) * cx;
      for (let x = 0; x < size; x++, i++) {
        const u = x * cx / size, x0 = Math.floor(u), fx = u - x0, wx = fx * fx * (3 - 2 * fx), x1 = (x0 + 1) % cx;
        const p = grid[a + x0] + (grid[a + x1] - grid[a + x0]) * wx, q = grid[b + x0] + (grid[b + x1] - grid[b + x0]) * wx;
        field[i] += gain * (p + (q - p) * wy);
      }
    }
  };
  /** Adds `gain` × round heads, one to each of c by c cells: 1 at a head's middle, 0 between them. */
  const heads = (field, c, gain) => {
    const px = Float32Array.from({ length: c * c }, rnd), py = Float32Array.from({ length: c * c }, rnd);
    for (let y = 0, i = 0; y < size; y++) {
      const v = y * c / size, y0 = Math.floor(v);
      for (let x = 0; x < size; x++, i++) {
        const u = x * c / size, x0 = Math.floor(u);
        let near = 9;
        for (let j = -1; j < 2; j++) {
          const row = ((y0 + j + c) % c) * c;
          for (let k = -1; k < 2; k++) {
            const cell = row + (x0 + k + c) % c, dx = x0 + k + px[cell] - u, dy = y0 + j + py[cell] - v, dd = dx * dx + dy * dy;
            if (dd < near) near = dd;
          }
        }
        field[i] += gain * Math.max(0, 1 - near);
      }
    }
  };
  /** Stretches `field` over the channel's whole range. */
  const store = (field, channel) => {
    let lo = Infinity, hi = -Infinity;
    for (const v of field) { if (v < lo) lo = v; if (v > hi) hi = v; }
    for (let i = 0; i < n; i++) data[i * 4 + channel] = Math.round((field[i] - lo) / (hi - lo) * 255);
  };
  const heap = new Float32Array(n);
  smooth(heap, 7, 7, 0.8); smooth(heap, 15, 15, 0.5);
  heads(heap, 11, 0.36); heads(heap, 25, 0.22); heads(heap, 57, 0.12); smooth(heap, 40, 40, 0.14);
  store(heap, 0);
  const billow = new Float32Array(n);
  smooth(billow, 5, 5, 0.55); smooth(billow, 11, 11, 0.4); heads(billow, 9, 0.32); heads(billow, 23, 0.26); heads(billow, 51, 0.18); smooth(billow, 60, 60, 0.12);
  store(billow, 1);
  const ice = new Float32Array(n);
  smooth(ice, 3, 7, 0.5); smooth(ice, 7, 17, 0.42); smooth(ice, 15, 38, 0.32); smooth(ice, 34, 80, 0.22);
  store(ice, 2);
  const weather = new Float32Array(n);
  smooth(weather, 3, 3, 1); smooth(weather, 6, 6, 0.5);
  store(weather, 3);
  return data;
}

/* ── Entry point ───────────────────────────────────────────────────────── */

/**
 * @param {{host: HTMLElement|null, bus: EventTarget, prefs: object}} ctx
 */
export async function initScene(ctx) {
  const { host, bus, prefs } = ctx;
  if (!host) return { pending: true, dispose() {} };

  const lite = prefs?.perf === 'lite';
  let THREE, OrbitControls, renderer;
  try {
    ({ THREE, OrbitControls } = await loadThree());
    renderer = new THREE.WebGLRenderer({ antialias: !lite, powerPreference: 'high-performance', stencil: false });
  } catch (err) {
    console.warn('[scene] 3D unavailable', err);
    host.innerHTML = '<div class="placeholder" style="padding:2rem;max-width:400px">' +
      '<p><strong>3D view unavailable</strong></p><p>Your browser could not initialise WebGL. ' +
      'The vessel catalogue and text quiz modes remain available.</p></div>';
    return { pending: true, failed: true, dispose() { host.replaceChildren(); } };
  }
  host.replaceChildren(renderer.domElement);
  renderer.setPixelRatio(lite ? 1 : Math.min(devicePixelRatio, 2));
  renderer.setSize(host.clientWidth || 1, host.clientHeight || 1, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;

  /* ── Scene graph ── */
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(PALETTE.night.fog, FOG_NEAR, FOG_FAR);

  const camera = new THREE.PerspectiveCamera(CAMERA.fov, 1, CAMERA.near, CAMERA.far);

  /** Vessel origin. STEP 3 fills this; bow points +Z. */
  const vesselAnchor = new THREE.Group();
  scene.add(vesselAnchor);

  /** Second vessel for the encounter simulator. */
  const targetAnchor = new THREE.Group();
  targetAnchor.visible = false;
  scene.add(targetAnchor);

  /* ── Lighting rig ── */
  const sunDir = new THREE.Vector3(-0.45, 0.42, -0.78).normalize();

  const sun = new THREE.DirectionalLight(0xffffff, PALETTE.night.sunIntensity);
  sun.position.copy(sunDir).multiplyScalar(600);
  scene.add(sun);

  const hemi = new THREE.HemisphereLight(0x9fc4e8, 0x0a1622, PALETTE.night.ambient);
  scene.add(hemi);

  /* ── Sky dome ── */
  const cloudTile = new THREE.DataTexture(makeClouds(CLOUD_SIZE), CLOUD_SIZE, CLOUD_SIZE, THREE.RGBAFormat);
  cloudTile.wrapS = cloudTile.wrapT = THREE.RepeatWrapping;
  cloudTile.magFilter = THREE.LinearFilter;
  cloudTile.minFilter = THREE.LinearMipmapLinearFilter;
  cloudTile.generateMipmaps = true;
  cloudTile.needsUpdate = true;
  const skyUniforms = {
    uZenith: { value: new THREE.Color(PALETTE.night.zenith) },
    uHorizon: { value: new THREE.Color(PALETTE.night.horizon) },
    uFogColor: { value: new THREE.Color(PALETTE.night.fog) },
    uSunColor: { value: new THREE.Color(PALETTE.night.sun) },
    uSunDir: { value: sunDir.clone() },
    uDayMix: { value: 0 },
    uTime: { value: 0 },
    uCloud: { value: 0 },
    uHaze: { value: 0 },
    uClouds: { value: cloudTile },
    uHeaps: { value: new THREE.Vector2(2, 1) },
    uFull: { value: lite ? 0 : 1 }
  };
  const skyGeo = new THREE.SphereGeometry(2600, 24, 16);
  const skyMat = new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false
  });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  sky.renderOrder = ORDER.sky;
  scene.add(sky);

  /* ── Stars ── */
  const STAR_COUNT = 900;
  const starPos = new Float32Array(STAR_COUNT * 3);
  for (let i = 0; i < STAR_COUNT; i++) {
    // Upper hemisphere only, biased away from the horizon.
    const theta = Math.random() * Math.PI * 2;
    const y = Math.pow(Math.random(), 1.35);
    const r = Math.sqrt(1 - y * y);
    starPos[i * 3] = Math.cos(theta) * r * 2200;
    starPos[i * 3 + 1] = y * 2200;
    starPos[i * 3 + 2] = Math.sin(theta) * r * 2200;
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
  // The brightest first, and ever more of them the fainter they are.
  starGeo.setAttribute('aBright', new THREE.BufferAttribute(Float32Array.from({ length: STAR_COUNT }, (_, i) => Math.min(1, ((i + 1) / 40) ** -0.6)), 1));
  const starUniforms = {
    uTime: skyUniforms.uTime, uCloud: skyUniforms.uCloud, uClouds: skyUniforms.uClouds, uHeaps: skyUniforms.uHeaps,
    uSize: { value: 2.6 * renderer.getPixelRatio() },
    uOpacity: { value: 1 },
    uColor: { value: new THREE.Color(0xdfe9ff) }
  };
  const starMat = new THREE.ShaderMaterial({
    uniforms: starUniforms, vertexShader: STAR_VERT, fragmentShader: STAR_FRAG,
    transparent: true, depthWrite: false, fog: false
  });
  const stars = new THREE.Points(starGeo, starMat);
  scene.add(stars);

  /* ── Water ── */
  const waterUniforms = {
    uTime: { value: 0 },
    uChop: { value: 1 },
    uWaves: {
      value: [
        // direction.xy, amplitude (m), wavelength (m)
        new THREE.Vector4(1.0, 0.25, 0.62, 118),
        new THREE.Vector4(0.7, -0.7, 0.34, 67),
        new THREE.Vector4(-0.35, 0.9, 0.19, 41),
        new THREE.Vector4(0.15, 1.0, 0.09, 23)
      ]
    },
    uDeep: { value: new THREE.Color(PALETTE.night.deep) },
    uHorizon: { value: new THREE.Color(PALETTE.night.horizon) },
    uFogColor: { value: new THREE.Color(PALETTE.night.fog) },
    uSunColor: { value: new THREE.Color(PALETTE.night.sun) },
    uSunDir: { value: sunDir.clone() },
    uFogNear: { value: FOG_NEAR },
    uFogFar: { value: FOG_FAR },
    uSpecular: { value: 0.95 },
    uDayMix: { value: 0 },
    uWaveFade: { value: WAVE_FADE },
    uShallow: { value: new THREE.Color(PALETTE.night.shallow) },
    uSeabed: { value: null },
    uSeabedBox: { value: new THREE.Vector4(1, 0, 0, 0) },
    uLamp: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) },
    uLampCol: { value: Array.from({ length: 8 }, () => new THREE.Color()) },
    uLampCount: { value: 0 },
    uWaterLite: { value: lite ? 1 : 0 },
    uShipA: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) },
    uShipB: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) },
    uShipCount: { value: 0 },
    uZenith: skyUniforms.uZenith,
    uCloud: skyUniforms.uCloud, uClouds: skyUniforms.uClouds, uHeaps: skyUniforms.uHeaps,
    uHaze: skyUniforms.uHaze,
    uRipple: { value: null }
  };
  // A 1×1 "deep everywhere" stand-in until a world supplies its seabed.
  const noSeabed = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  noSeabed.needsUpdate = true;
  waterUniforms.uSeabed.value = noSeabed;
  const ripples = new THREE.DataTexture(makeRipples(RIPPLE_SIZE), RIPPLE_SIZE, RIPPLE_SIZE, THREE.RGBAFormat);
  ripples.wrapS = ripples.wrapT = THREE.RepeatWrapping;
  ripples.magFilter = THREE.LinearFilter;
  ripples.minFilter = THREE.LinearMipmapLinearFilter;
  ripples.generateMipmaps = true;
  ripples.anisotropy = Math.min(lite ? 1 : 2, renderer.capabilities.getMaxAnisotropy());
  ripples.needsUpdate = true;
  waterUniforms.uRipple.value = ripples;

  let waterGeo = makeWaterGeometry(THREE, lite ? SEA_SEGMENTS.lite : SEA_SEGMENTS.full);
  const waterMat = new THREE.ShaderMaterial({
    uniforms: waterUniforms,
    vertexShader: WATER_VERT,
    fragmentShader: WATER_FRAG,
    fog: false
  });
  const water = new THREE.Mesh(waterGeo, waterMat);
  water.renderOrder = ORDER.water;
  scene.add(water);

  /* Flat water from the grid's edge to the horizon, with a square hole that
     the grid fills exactly. Both move together, snapped to whole grid cells. */
  const farWater = new THREE.Mesh(makeFarWaterGeometry(THREE), waterMat);
  farWater.frustumCulled = false;
  farWater.renderOrder = ORDER.water;
  scene.add(farWater);
  let seaCell = SEA_SIZE / (lite ? SEA_SEGMENTS.lite : SEA_SEGMENTS.full);

  /* ── Controls ── */
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.rotateSpeed = 0.65;
  controls.zoomSpeed = 0.9;
  controls.panSpeed = 0.5;
  controls.enablePan = false;            // keeps the vessel centred as the subject
  controls.minDistance = CAMERA.minDistance;
  controls.maxDistance = CAMERA.maxDistance;
  controls.minPolarAngle = CAMERA.minPolarAngle;
  controls.maxPolarAngle = CAMERA.maxPolarAngle;   // pitch lock — never below the sea
  controls.target.set(0, CAMERA.targetHeight, 0);

  // Tablet: one finger orbits, two fingers pinch-zoom.
  controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
  controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };

  resetCamera();

  /* ── Day / night blending ── */
  const mixOf = (mode) => (typeof mode === 'number' ? clamp(mode, 0, 1) : mode === 'day' ? 1 : mode === 'dusk' ? DUSK_MIX : 0);
  let dayMix = mixOf(prefs?.daylight);
  let dayTarget = dayMix;
  const inks = (p) => Object.fromEntries(['zenith', 'horizon', 'deep', 'fog', 'sun', 'shallow'].map((k) => [k, new THREE.Color(p[k])]));
  const cNight = inks(PALETTE.night), cDusk = inks(PALETTE.dusk), cDay = inks(PALETTE.day);
  /** `out` = night's, dusk's or day's `key`, or between two of them; a view may bring its own night and day. */
  function light(out, key, night = cNight, day = cDay, t = dayMix) {
    return t < DUSK_MIX ? out.copy(night[key]).lerp(cDusk[key], t / DUSK_MIX) : out.copy(cDusk[key]).lerp(day[key], (t - DUSK_MIX) / (1 - DUSK_MIX));
  }
  const level = (key, t) => (t < DUSK_MIX ? lerp(PALETTE.night[key], PALETTE.dusk[key], t / DUSK_MIX) : lerp(PALETTE.dusk[key], PALETTE.day[key], (t - DUSK_MIX) / (1 - DUSK_MIX)));
  const cHemi = new THREE.Color(0x9fc4e8), cHemiDusk = new THREE.Color(0xb7a3c0), cWhite = new THREE.Color(0xffffff);
  const cGrey = new THREE.Color(0x9fabb4), cGreyNow = new THREE.Color();
  let haze = 0;
  // How much of the sun (or, by night, the moon) there is over the horizon to light the sea and all on it: setSun.
  let sunUp = 1;
  let duskNow = 0, emberNow = 0;

  // Under an overcast the day is duller: greyer air, less sun and no glitter, the light from all round.
  let dull = 0;
  /** Greys a colour of the air by day as the clouds close over, for a view that sets its own. */
  function overcast(color) { return color.lerp(cGreyNow.copy(cGrey).multiplyScalar(dayMix), dull * 0.6 * smoothstep01(0, 0.6, dayMix)); }

  function applyDayMix(t) {
    light(skyUniforms.uZenith.value, 'zenith', cNight, cDay, t);
    light(skyUniforms.uHorizon.value, 'horizon', cNight, cDay, t);
    light(skyUniforms.uSunColor.value, 'sun', cNight, cDay, t);
    light(skyUniforms.uFogColor.value, 'fog', cNight, cDay, t);
    skyUniforms.uDayMix.value = t;

    light(waterUniforms.uDeep.value, 'deep', cNight, cDay, t);
    waterUniforms.uHorizon.value.copy(skyUniforms.uHorizon.value);
    waterUniforms.uFogColor.value.copy(skyUniforms.uFogColor.value);
    light(waterUniforms.uShallow.value, 'shallow', cNight, cDay, t);
    waterUniforms.uSpecular.value = lerp(0.95, 0.45, t) * (1 - haze * 0.85);
    waterUniforms.uDayMix.value = t;

    scene.fog.color.copy(skyUniforms.uFogColor.value);

    overcast(skyUniforms.uFogColor.value); overcast(waterUniforms.uFogColor.value);
    overcast(skyUniforms.uHorizon.value); overcast(waterUniforms.uHorizon.value); overcast(scene.fog.color);
    sun.color.copy(skyUniforms.uSunColor.value);
    skyUniforms.uSunColor.value.multiplyScalar((1 - dull * 0.7) * sunUp);
    waterUniforms.uSunColor.value.copy(skyUniforms.uSunColor.value);
    renderer.setClearColor(scene.fog.color, 1);

    // (As duskOf and ember have them in the shaders.)
    const dusk = smoothstep01(0.04, 0.35, t) * (1 - smoothstep01(0.55, 0.95, t));
    duskNow = dusk * (1 - 0.85 * smoothstep01(0.55, 1, skyUniforms.uCloud.value));
    emberNow = lerp(0.1, 1, smoothstep01(0.02, 0.5, t));
    // (The light itself is white by day, as the materials were made for.)
    sun.color.lerp(cWhite, 1 - dusk);
    sun.intensity = level('sunIntensity', t) * (1 - dull * 0.6) * sunUp;
    hemi.color.copy(cHemi).lerp(cHemiDusk, dusk);
    hemi.intensity = level('ambient', t) * (1 + dull * 0.25);
    // Stars are lost in haze long before the horizon is, and gone in fog.
    starUniforms.uOpacity.value = (1 - smoothstep01(0, 0.3, t)) * (1 - smoothstep01(0.05, 0.6, haze));
    stars.visible = starUniforms.uOpacity.value > 0.02;
  }
  applyDayMix(dayMix);

  /* ── Camera helpers ── */

  /** Eye offset for a bearing (clockwise, starboard = −X) and polar angle. */
  function sphericalOffset(radius, polarDeg, bearingDeg) {
    const phi = THREE.MathUtils.degToRad(clamp(polarDeg, 8, 82));
    const r = clamp(radius, CAMERA.minDistance, CAMERA.maxDistance);
    const flat = localAtBearing(norm360(bearingDeg), r * Math.sin(phi));
    return new THREE.Vector3(flat.x, r * Math.cos(phi), flat.z);
  }

  function resetCamera() {
    lookFromBearing(CAMERA.home.bearingDeg, CAMERA.home.radius, CAMERA.home.polarDeg);
  }

  /**
   * Places the eye at a given relative bearing — used by the quiz to pose a
   * random aspect, and by the debug overlay to verify arc boundaries.
   */
  function lookFromBearing(bearingDeg, radius = CAMERA.home.radius, polarDeg = CAMERA.home.polarDeg) {
    const offset = sphericalOffset(radius, polarDeg, bearingDeg);
    camera.position.copy(vesselAnchor.position).add(offset);
    camera.position.y += CAMERA.targetHeight;
    controls.target.copy(vesselAnchor.position).setY(CAMERA.targetHeight);
    controls.update();
  }

  /**
   * Frames an arbitrary patch of sea — used by the encounter simulator, which
   * has to hold two vessels up to 900 m apart in one view.
   * @param {THREE.Vector3} centre
   * @param {number} radius eye distance from the centre
   */
  function frameArea(centre, radius, bearingDeg = 205, polarDeg = 62) {
    const offset = sphericalOffset(radius, polarDeg, bearingDeg);
    controls.target.copy(centre);
    camera.position.copy(centre).add(offset);
    controls.update();
  }

  const _local = new THREE.Vector3();

  /**
   * Relative bearing of the EYE as seen from the vessel: 000° dead ahead,
   * 090° starboard beam. Computed in the vessel's local frame, so it stays
   * correct when the simulator turns her.
   */
  function getBearing() {
    _local.copy(camera.position);
    vesselAnchor.worldToLocal(_local);
    return bearingOfLocal(_local.x, _local.z);
  }

  function getRange() {
    return camera.position.distanceTo(vesselAnchor.getWorldPosition(_local));
  }

  /* ── Resize ── */
  let drawn = false;
  function resize() {
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    // A new size clears the canvas, and this runs after the frame's own drawing: without
    // drawing again here the view is black for one frame.
    if (drawn) renderer.render(scene, camera);
  }
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();

  /* ── Frame subscribers ── */
  const frameCbs = new Set();
  const onFrame = (cb) => { frameCbs.add(cb); return () => frameCbs.delete(cb); };

  /* ── Render loop ── */
  const clock = new THREE.Clock();
  let fpsFrames = 0;
  let fpsAccum = 0;
  let fps = 0;
  let running = true;

  // Reused each frame — no per-frame allocation in the hot path.
  const frameInfo = { dt: 0, elapsed: 0, bearing: 0, range: 0, fps: 0 };

  const events = new AbortController();
  renderer.setAnimationLoop(() => {
    if (!running || document.hidden) { clock.getDelta(); return; }

    const dt = Math.min(clock.getDelta(), 0.1);
    const elapsed = clock.elapsedTime;

    waterUniforms.uTime.value = elapsed;
    skyUniforms.uTime.value = elapsed;

    if (dayMix !== dayTarget) {
      const step = dt / 1.1;
      dayMix = dayTarget > dayMix ? Math.min(dayTarget, dayMix + step)
                                  : Math.max(dayTarget, dayMix - step);
      applyDayMix(dayMix);
    }

    if (controlsDriven) controls.update();

    frameInfo.dt = dt;
    frameInfo.elapsed = elapsed;
    frameInfo.bearing = getBearing();
    frameInfo.range = getRange();
    frameInfo.fps = fps;
    for (const cb of frameCbs) cb(frameInfo);

    // Belt-and-braces pitch lock: damping can overshoot maxPolarAngle by a
    // fraction of a degree, and the eye dipping under the sea reads as a bug.
    if (camera.position.y < 1.5) camera.position.y = 1.5;

    // Keep the sea, sky and stars centred on the eye so their edges are never
    // reached. The sea moves in whole grid cells so its vertices never swim.
    water.position.x = farWater.position.x = Math.round(camera.position.x / seaCell) * seaCell;
    water.position.z = farWater.position.z = Math.round(camera.position.z / seaCell) * seaCell;
    sky.position.copy(camera.position);
    stars.position.copy(camera.position);

    renderer.render(scene, camera);
    drawn = true;

    fpsFrames++;
    fpsAccum += dt;
    if (fpsAccum >= 0.5) {
      fps = fpsFrames / fpsAccum;
      fpsFrames = 0;
      fpsAccum = 0;
    }
  });

  /* ── External controls (driven by main.js via the bus) ── */

  /** 'day', 'dusk' or 'night', or as far between them as a number from 1 to 0 says; in a second, or `now`. */
  function setDaylight(mode, now = false) {
    dayTarget = mixOf(mode);
    if (now && dayMix !== dayTarget) { dayMix = dayTarget; applyDayMix(dayMix); }
  }
  /** Where the sun stands (a unit vector), and how much of its light comes over the horizon (0 … 1). */
  function setSun(dir, up = 1) {
    skyUniforms.uSunDir.value.copy(dir);
    waterUniforms.uSunDir.value.copy(dir);
    sun.position.copy(dir).multiplyScalar(600);
    if (up !== sunUp) { sunUp = up; applyDayMix(dayMix); }
  }

  /* ── Voyage hooks ── */

  let controlsDriven = true;
  /** false hands the camera to the caller (bridge view); OrbitControls idle. */
  function setControlsDriven(on) {
    controlsDriven = on;
    controls.enabled = on;
  }

  let profile = PROFILES.default;
  function setRangeProfile(name) {
    profile = PROFILES[name] ?? PROFILES.default;
    camera.near = profile.near;
    camera.far = profile.far;
    camera.updateProjectionMatrix();
    sky.scale.setScalar(profile.sky);
    stars.scale.setScalar(profile.sky);
    controls.minDistance = profile.minDistance;
    controls.maxDistance = profile.maxDistance;
    setFog(profile.fogNear, profile.fogFar);
    if (profile === PROFILES.default) { setHaze(0); setClouds(0); setSeabed(null); setWaterLamps([]); setWaterShips([]); }
  }

  /** 0 = clear air … 1 = thick fog: hides stars and clouds, greys the sky. */
  function setHaze(h) {
    haze = clamp(h, 0, 1);
    skyUniforms.uHaze.value = haze * 0.92;
    applyDayMix(dayMix);
  }

  /**
   * Lights to reflect in the water this frame, nearest first (max 8):
   * [{x, y, z, color: THREE.Color, level: 0…1}].
   */
  function setWaterLamps(list) {
    const n = Math.min(8, list.length);
    for (let i = 0; i < n; i++) {
      const l = list[i];
      waterUniforms.uLamp.value[i].set(l.x, l.y, l.z, l.level);
      waterUniforms.uLampCol.value[i].copy(l.color);
    }
    waterUniforms.uLampCount.value = n;
  }

  /**
   * Moving or backing vessels whose bow waves, side foam, curved stern wakes,
   * Kelvin arms and astern prop wash are drawn in the water shader (max 8 Full FX,
   * 3 Lite FX). Vessels with speed < 0.5 kn are ignored unless engine < -0.1
   * (astern prop wash). Nearest vessels to the camera take priority.
   *
   * Item format (matches voyage.js place() and sim-world.js X()):
   *   x, z            world metres (+Z = north, -X = east; x = -e, z = n)
   *   heading         true compass heading in radians clockwise from north;
   *                   bow points along (-sin(heading), 0, cos(heading))
   *   speed           forward speed through water in knots (may be <= 0 when backing)
   *   length, beam    hull overall length and beam in metres (must be > 0)
   *   rot             optional rate of turn in rad/s (+ = turning starboard; default 0)
   *   engine          optional engine output in [-1, 1] (< -0.1 = astern wash; default 0)
   *
   * Packed into uShipA[i] = (x, z, heading, rot) and uShipB[i] = (length, beam, speed, engine).
   *
   * @param {Array<{x:number, z:number, heading:number, speed:number, length:number, beam:number, rot?:number, engine?:number}>} list
   */
  const shipPool = [];
  const shipActive = [];
  function setWaterShips(list) {
    const cap = waterUniforms.uWaterLite.value > 0.5 ? 3 : 8;
    let count = 0;
    if (list?.length) {
      const cx = camera.position.x, cz = camera.position.z;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || !(s.length > 0) || !(s.beam > 0)) continue;
        if (!Number.isFinite(s.x + s.z + s.heading + s.speed + s.length + s.beam)) continue;
        const engine = Number.isFinite(s.engine) ? clamp(s.engine, -1, 1) : 0;
        if (!(s.speed >= 0.5) && !(engine < -0.1)) continue;
        const rot = Number.isFinite(s.rot) ? s.rot : 0;
        const dx = s.x - cx, dz = s.z - cz;
        const slot = shipPool[count] ?? (shipPool[count] = { s: null, d2: 0, rot: 0, engine: 0 });
        slot.s = s;
        slot.d2 = dx * dx + dz * dz;
        slot.rot = rot;
        slot.engine = engine;
        count++;
      }
    }
    shipActive.length = count;
    for (let i = 0; i < count; i++) shipActive[i] = shipPool[i];
    if (count > cap) shipActive.sort((a, b) => a.d2 - b.d2);
    const n = Math.min(cap, count);
    for (let i = 0; i < n; i++) {
      const entry = shipActive[i];
      const s = entry.s;
      waterUniforms.uShipA.value[i].set(s.x, s.z, s.heading, entry.rot);
      waterUniforms.uShipB.value[i].set(s.length, s.beam, s.speed, entry.engine);
    }
    waterUniforms.uShipCount.value = n;
  }

  /** Cloud cover for the sky dome, 0 … 1. */
  function setClouds(c) {
    const cloud = clamp(c, 0, 1);
    if (cloud === skyUniforms.uCloud.value) return;
    skyUniforms.uCloud.value = cloud;
    dull = smoothstep01(0.55, 1, cloud);
    skyUniforms.uHeaps.value.set(heapLevel(cloud), lerp(2.7, 1.5, cloud));
    applyDayMix(dayMix);
  }

  /**
   * Depth under the sea for shoal colour and surf: an R8 texture of
   * (height + 30) / 40 over a world-space box {x0, z0, x1, z1}, or null.
   */
  function setSeabed(seabed) {
    if (!seabed) {
      waterUniforms.uSeabed.value = noSeabed;
      waterUniforms.uSeabedBox.value.set(1, 0, 0, 0);
      return;
    }
    waterUniforms.uSeabed.value = seabed.texture;
    waterUniforms.uSeabedBox.value.set(seabed.x0, seabed.z0, seabed.x1, seabed.z1);
  }

  /** Linear fog for objects and sea alike (metres). */
  function setFog(near, far) {
    scene.fog.near = near;
    scene.fog.far = far;
    waterUniforms.uFogNear.value = near;
    waterUniforms.uFogFar.value = far;
  }

  /** 0 = flat calm … 1 = the trainer's default swell … ~2.5 = rough. */
  function setSeaState(chop) { waterUniforms.uChop.value = clamp(chop, 0, 3); }

  function setPerf(mode) {
    const isLite = mode === 'lite';
    renderer.setPixelRatio(isLite ? 1 : Math.min(devicePixelRatio, 2));
    skyUniforms.uFull.value = isLite ? 0 : 1;
    waterUniforms.uWaterLite.value = isLite ? 1 : 0;
    if (isLite && waterUniforms.uShipCount.value > 3) waterUniforms.uShipCount.value = 3;
    starUniforms.uSize.value = 2.3 * renderer.getPixelRatio();

    const segments = isLite ? SEA_SEGMENTS.lite : SEA_SEGMENTS.full;
    seaCell = SEA_SIZE / segments;
    if (waterGeo.parameters?.widthSegments !== segments) {
      const next = makeWaterGeometry(THREE, segments);
      water.geometry = next;
      waterGeo.dispose();          // release the old grid, don't leak it
      waterGeo = next;
    }
    resize();
  }

  bus?.addEventListener('scene:daylight', (e) => setDaylight(e.detail.daylight), { signal: events.signal });
  bus?.addEventListener('scene:perf', (e) => setPerf(e.detail.perf), { signal: events.signal });
  bus?.addEventListener('camera:reset', () => resetCamera(), { signal: events.signal });

  /* ── Teardown ── */
  function dispose() {
    running = false;
    events.abort();
    renderer.setAnimationLoop(null);
    ro.disconnect();
    controls.dispose();
    frameCbs.clear();

    scene.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (!m) continue;
        for (const key of Object.keys(m)) {
          const v = m[key];
          if (v && v.isTexture) v.dispose();
        }
        m.dispose();
      }
    });

    noSeabed.dispose();
    ripples.dispose();
    cloudTile.dispose();
    renderer.dispose();
    renderer.forceContextLoss?.();
    renderer.domElement.remove();
  }

  return {
    pending: false,
    THREE, renderer, scene, camera, controls,
    vesselAnchor, targetAnchor,
    onFrame, resetCamera, lookFromBearing, frameArea, getBearing, getRange,
    setDaylight, setSun, light, setPerf, setControlsDriven, setRangeProfile, setFog, setSeaState, setHaze, setClouds, setSeabed, setWaterLamps, setWaterShips, overcast, dispose,
    /** What CLOUD_SHADE_GLSL asks for, for whatever else lies in the clouds' shade. */
    clouds: { uTime: skyUniforms.uTime, uCloud: skyUniforms.uCloud, uClouds: skyUniforms.uClouds, uHeaps: skyUniforms.uHeaps },
    get haze() { return haze; },
    get waterLamps() { return waterUniforms.uLampCount.value; },
    get waterShips() { return waterUniforms.uShipCount.value; },
    get starOpacity() { return stars.visible ? starUniforms.uOpacity.value : 0; },
    get fps() { return fps; },
    /** 0 = night … 1 = day, including the transition. */
    get dayMix() { return dayMix; },
    /** How much of dusk's colour stands on the sun's side of the horizon (0 … 1), and how bright it burns. */
    get dusk() { return duskNow; },
    get ember() { return emberNow; },
    get lite() { return renderer.getPixelRatio() === 1 && waterGeo.parameters?.widthSegments === SEA_SEGMENTS.lite; }
  };
}

/** Disc out to the horizon with a square hole the sea grid fills. */
function makeFarWaterGeometry(THREE) {
  const shape = new THREE.Shape();
  shape.absarc(0, 0, SEA_FAR, 0, Math.PI * 2, false);
  const h = SEA_SIZE / 2;
  const hole = new THREE.Path();
  hole.moveTo(-h, -h); hole.lineTo(-h, h); hole.lineTo(h, h); hole.lineTo(h, -h); hole.lineTo(-h, -h);
  shape.holes.push(hole);
  const geo = new THREE.ShapeGeometry(shape, 48);
  geo.rotateX(-Math.PI / 2);
  return geo;
}

/** Flat XZ grid, pre-rotated so the shader can use position.xz directly. */
function makeWaterGeometry(THREE, segments) {
  const geo = new THREE.PlaneGeometry(SEA_SIZE, SEA_SIZE, segments, segments);
  geo.rotateX(-Math.PI / 2);
  geo.parameters = { widthSegments: segments };
  return geo;
}
