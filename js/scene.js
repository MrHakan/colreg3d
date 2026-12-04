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

const PALETTE = {
  night: {
    zenith: 0x030711, horizon: 0x0a1c2e, deep: 0x020509,
    fog: 0x060d18, sun: 0xaec6e8, sunIntensity: 0.22, ambient: 0.17, stars: 1, shallow: 0x0b2a2e
  },
  day: {
    zenith: 0x2f7fc4, horizon: 0xa9cbe4, deep: 0x0d3550,
    fog: 0x9dc0dc, sun: 0xfff3dd, sunIntensity: 1.55, ambient: 0.55, stars: 0, shallow: 0x2f8f8a
  }
};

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

    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

/* Fragment uniform vector budget (<= 60 for older mobile GPUs):
   16 scalar/vec uniforms (uTime, uDeep, uHorizon, uFogColor, uSunColor, uSunDir,
     uFogNear, uFogFar, uSpecular, uDayMix, uChop, uShallow, uSeabedBox,
     uLampCount, uWaterLite, uShipCount)
   + 32 array vectors (uLamp[8] + uLampCol[8] + uShipA[8] + uShipB[8])
   +  1 active Three.js built-in (cameraPosition; fog:false, no tonemap uniform)
   = 49 active uniform vectors (+1 sampler uSeabed; 54 even if counting unused
     built-ins viewMatrix + isOrthographic). */
const WATER_FRAG = /* glsl */`
  precision highp float;

  uniform float uTime;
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

  varying vec3  vWorld;
  varying vec3  vNormal;
  varying float vDist;
  varying float vCrest;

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
  // Analytic value-noise gradient (df/dx, df/dy) from a single 4-tap lattice lookup.
  vec2 vnoiseGrad(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    vec2 du = 6.0 * f * (1.0 - f);
    float a = hash12(i);
    float b = hash12(i + vec2(1.0, 0.0));
    float c = hash12(i + vec2(0.0, 1.0));
    float d = hash12(i + vec2(1.0, 1.0));
    float k1 = b - a, k2 = c - a, k3 = a - b - c + d;
    return vec2(du.x * (k1 + k3 * u.y), du.y * (k2 + k3 * u.x));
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

  /* Ripples far too small to tessellate — a 12.5 m grid quad would smear the
     moon path into one blown-out streak. Perturbing the normal per pixel puts
     the glitter back for the cost of a few instructions and no triangles.
     Detail fades out with distance so it cannot alias near the horizon.
     Perf: precomputed k = 2*pi/len and w = sqrt(G*k) save 3 div + 3 sqrt (~12 ALU)
     per close pixel; Lite FX skips the 2.2 m octave (saves 1 cos + 5 ALU). */
  void addDetail(vec2 p, float t, bool isLite, inout float dhdx, inout float dhdz) {
    float c0 = 0.032707 * cos(0.860710 * dot(vec2( 0.86,  0.51), p) + t * 2.905782);
    dhdx += c0 *  0.86; dhdz += c0 *  0.51;
    float c1 = 0.035247 * cos(1.532484 * dot(vec2(-0.42,  0.91), p) + t * 3.877328);
    dhdx += c1 * -0.42; dhdz += c1 *  0.91;
    if (!isLite) {
      float c2 = 0.037128 * cos(2.855993 * dot(vec2( 0.31, -0.95), p) + t * 5.293137);
      dhdx += c2 *  0.31; dhdz += c2 * -0.95;
    }
  }

  void main() {
    bool isLite = uWaterLite > 0.5;
    // Lite FX shortens ripple fade (50..280 m vs 70..420 m), skipping addDetail on mid-range pixels (~20 ALU).
    float fade = isLite ? (1.0 - smoothstep(50.0, 280.0, vDist))
                        : (1.0 - smoothstep(70.0, 420.0, vDist));

    float dx = 0.0;
    float dz = 0.0;
    if (fade > 0.001) addDetail(vWorld.xz, uTime, isLite, dx, dz);

    // Daytime fine wind-ripple normal perturbation: two crossed scrolling noise
    // octaves (~1/28 m and ~1/11 m; one octave + 950 m range cap in Lite FX,
    // saving 1–2 vnoiseGrad / ~32–64 ALU on mid/far daytime pixels).
    vec2 windN = vec2(0.0);
    float windFar = isLite ? (1.0 - smoothstep(180.0, 950.0, vDist))
                           : (1.0 - smoothstep(260.0, 1450.0, vDist));
    float windDay = smoothstep(0.08, 0.65, uDayMix);
    if (windFar > 0.001 && windDay > 0.001) {
      float windAmp = windDay * (0.045 + 0.095 * clamp(uChop, 0.0, 2.5));
      vec2 d1 = vec2(0.82, 0.57), p1 = vec2(-0.57, 0.82);
      vec2 uv1 = vec2(dot(vWorld.xz, d1), dot(vWorld.xz, p1) * 0.78) * (1.0 / 28.0)
               + vec2(uTime * 0.055, uTime * 0.012);
      vec2 g1 = vnoiseGrad(uv1);
      windN += (g1.x * d1 + g1.y * p1 * 0.78) * windFar * 0.65;
      if (!isLite) {
        float windNear = 1.0 - smoothstep(90.0, 560.0, vDist);
        if (windNear > 0.001) {
          vec2 d2 = vec2(-0.48, 0.88), p2 = vec2(-0.88, -0.48);
          vec2 uv2 = vec2(dot(vWorld.xz, d2), dot(vWorld.xz, p2) * 0.82) * (1.0 / 11.0)
                   + vec2(uTime * 0.11, -uTime * 0.025);
          vec2 g2 = vnoiseGrad(uv2);
          windN += (g2.x * d2 + g2.y * p2 * 0.82) * windNear * 0.55;
        }
      }
      windN *= windAmp;
    }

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

    vec3 N = normalize(vec3(vNormal.x - dx * fade - windN.x - wakeSlope.x,
                            vNormal.y,
                            vNormal.z - dz * fade - windN.y - wakeSlope.y));
    vec3 V = normalize(cameraPosition - vWorld);
    vec3 L = normalize(uSunDir);

    // Schlick-style fresnel: two multiplies replace pow(..., 4.0) (~3 ALU saved/px).
    float f1 = 1.0 - clamp(dot(N, V), 0.0, 1.0);
    float f2 = f1 * f1;
    float fres = mix(0.04, 1.0, f2 * f2);

    /* Shoaling water turns from deep blue to a lighter green-blue over the
       last ~12 m of depth, mostly where we look down into it; a breaking
       band of foam marks the last metre or two before the beach. */
    float shoal = (1.0 - smoothstep(1.0, 12.0, depth)) * (1.0 - fres);
    vec3 deep = mix(uDeep, uShallow, shoal * mix(0.25, 0.7, uDayMix));

    vec3 col = mix(deep, uHorizon, fres);

    // Sun/moon glitter path.
    vec3  H    = normalize(L + V);
    float spec = pow(max(dot(N, H), 0.0), mix(420.0, 150.0, uDayMix));
    col += uSunColor * spec * uSpecular;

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
    col += uHorizon * lambert * 0.06 * uDayMix;

    // Surf along the shore, white horses in a rough sea, and vessel bow waves / wakes.
    vec3 foamCol = mix(vec3(0.07, 0.09, 0.12), vec3(0.92, 0.95, 0.96), uDayMix);
    vec3 aeroCol = mix(uShallow, foamCol, 0.55);
    float foam = 0.0;
    float near = isLite ? (1.0 - smoothstep(150.0, 850.0, vDist))
                        : (1.0 - smoothstep(250.0, 1400.0, vDist));
    bool wantSurf = depth < 2.8;
    bool wantCrest = uChop > 0.7 && vCrest > 0.72;
    // Perf: gating on wantSurf || wantCrest skips 1–2 vnoise + sin (~30–55 ALU) on ~85% of open-sea pixels;
    // Lite FX also skips the 2nd white-horse noise octave (saves 1 vnoise / ~24 ALU per crest pixel).
    if (near > 0.001 && (wantSurf || wantCrest)) {
      float grain = vnoise(vWorld.xz * 0.35 + vec2(uTime * 0.21, -uTime * 0.13));
      float surf = wantSurf
        ? (1.0 - smoothstep(0.2, 2.6, depth)) * smoothstep(0.35, 0.75,
          grain * 0.6 + 0.4 * (0.5 + 0.5 * sin(uTime * 1.3 - depth * 2.4)))
        : 0.0;
      float crest = 0.0;
      if (wantCrest) {
        float cNoise = isLite ? grain : (vnoise(vWorld.xz * 0.12 + uTime * 0.05) * 0.5 + grain * 0.5);
        crest = smoothstep(0.72, 0.97, vCrest) * smoothstep(0.7, 2.0, uChop) * smoothstep(0.55, 0.8, cNoise);
      }
      foam = max(surf * 0.85, crest * 0.75) * near;
    }
    if (wakeAero > 0.001) col = mix(col, aeroCol, clamp(wakeAero, 0.0, 0.78));
    foam = max(foam, wakeWhite);
    if (foam > 0.001) col = mix(col, foamCol, clamp(foam, 0.0, 1.0));

    float fog = smoothstep(uFogNear, uFogFar, vDist);
    col = mix(col, uFogColor, fog);

    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
  }
`;

const SKY_VERT = /* glsl */`
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/* Cloud layer shared by the sky dome and the stars (so clouds hide them):
   fair-weather cumulus on a plane above the eye, thinning to the horizon.
   Returns (cover, density). */
const CLOUD_GLSL = /* glsl */`
  uniform float uTime;
  uniform float uCloud;    // 0 clear … 1 overcast
  uniform float uOctaves;  // cloud noise octaves: 5, or 3 in Lite FX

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
  float fbm(vec2 p) {
    float s = 0.0, a = 0.5;
    for (int i = 0; i < 5; i++) {
      if (float(i) >= uOctaves) break;
      s += a * vnoise(p); p = p * 2.03 + vec2(17.1, 9.2); a *= 0.5;
    }
    return s;
  }
  vec2 clouds(vec3 dir) {
    if (dir.y <= 0.0 || uCloud <= 0.0) return vec2(0.0);
    vec2 uv = dir.xz / (dir.y + 0.1) * 1.15 + vec2(uTime * 0.006, uTime * 0.002);
    float n = fbm(uv);
    return vec2(smoothstep(0.62 - uCloud * 0.3, 0.86 - uCloud * 0.2, n) * smoothstep(0.0, 0.18, dir.y), n);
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
  ${CLOUD_GLSL}

  void main() {
    vec3 dir = normalize(vDir);
    vec3 L = normalize(uSunDir);
    float h = clamp(dir.y * 1.6 + 0.08, 0.0, 1.0);
    vec3 col = mix(uHorizon, uZenith, pow(h, 0.7));

    /* While day and night blend, the horizon on the sun's side warms
       through orange: the toggle passes through a dusk instead of a fade. */
    float dusk = smoothstep(0.04, 0.35, uDayMix) * (1.0 - smoothstep(0.45, 0.92, uDayMix));
    float side = length(dir.xz) > 1e-3 && length(L.xz) > 1e-3
      ? pow(max(dot(normalize(dir.xz), normalize(L.xz)), 0.0), 2.0) : 0.0;
    col = mix(col, vec3(0.98, 0.46, 0.2), dusk * (0.35 + 0.65 * side) * (1.0 - smoothstep(-0.02, 0.32, dir.y)) * 0.8);

    float d = max(dot(dir, L), 0.0);

    vec2 cl = clouds(dir);
    float cover = cl.x;
    if (cover > 0.0) {
      float n = cl.y;
      vec3 lit = mix(vec3(0.075, 0.09, 0.125), vec3(0.97, 0.97, 0.96), uDayMix);
      lit = mix(lit, vec3(1.0, 0.66, 0.46), dusk * 0.65);
      float under = smoothstep(0.66, 1.0, n);            // darker cloud bases
      vec3 cloud = lit * (1.0 - 0.32 * under) + uSunColor * pow(d, 6.0) * 0.35;
      col = mix(col, cloud, cover * 0.92);
    }

    /* The sea fades to fog colour at its far edge, so the sky has to meet it
       in the same colour or a hard band appears along the horizon. */
    col = mix(uFogColor, col, smoothstep(-0.02, 0.16, dir.y));

    // Glow around the sun/moon, tighter at night, and the disc itself.
    col += uSunColor * pow(d, mix(160.0, 24.0, uDayMix)) * mix(0.5, 0.9, uDayMix) * (1.0 - cover * 0.6);
    float r0 = mix(0.99993, 0.99990, uDayMix), r1 = mix(0.99997, 0.99994, uDayMix);
    col += uSunColor * smoothstep(r0, r1, d) * mix(1.4, 5.0, uDayMix) * (1.0 - cover * 0.85);

    col = mix(col, uFogColor, uHaze);
    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
  }
`;

const STAR_VERT = /* glsl */`
  uniform float uSize;
  uniform float uOpacity;
  varying float vAlpha;
  ${CLOUD_GLSL}
  void main() {
    // Stars sit behind the clouds: fade each one by the cover in its direction.
    vAlpha = uOpacity * (1.0 - clouds(normalize(position)).x);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = uSize;
  }
`;

const STAR_FRAG = /* glsl */`
  precision mediump float;
  uniform vec3 uColor;
  varying float vAlpha;
  void main() {
    gl_FragColor = vec4(uColor, vAlpha);
    #include <colorspace_fragment>
  }
`;

/* ── Helpers ───────────────────────────────────────────────────────────── */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smoothstep01 = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;
const norm360 = (deg) => ((deg % 360) + 360) % 360;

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
    uOctaves: { value: lite ? 3 : 5 }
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
  const starUniforms = {
    uTime: skyUniforms.uTime, uCloud: skyUniforms.uCloud, uOctaves: skyUniforms.uOctaves,
    uSize: { value: 2.3 * renderer.getPixelRatio() },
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
    uShipCount: { value: 0 }
  };
  // A 1×1 "deep everywhere" stand-in until a world supplies its seabed.
  const noSeabed = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  noSeabed.needsUpdate = true;
  waterUniforms.uSeabed.value = noSeabed;

  let waterGeo = makeWaterGeometry(THREE, lite ? SEA_SEGMENTS.lite : SEA_SEGMENTS.full);
  const waterMat = new THREE.ShaderMaterial({
    uniforms: waterUniforms,
    vertexShader: WATER_VERT,
    fragmentShader: WATER_FRAG,
    fog: false
  });
  const water = new THREE.Mesh(waterGeo, waterMat);
  scene.add(water);

  /* Flat water from the grid's edge to the horizon, with a square hole that
     the grid fills exactly. Both move together, snapped to whole grid cells. */
  const farWater = new THREE.Mesh(makeFarWaterGeometry(THREE), waterMat);
  farWater.frustumCulled = false;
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
  let dayMix = prefs?.daylight === 'day' ? 1 : 0;
  let dayTarget = dayMix;
  const cNight = {
    zenith: new THREE.Color(PALETTE.night.zenith),
    horizon: new THREE.Color(PALETTE.night.horizon),
    deep: new THREE.Color(PALETTE.night.deep),
    fog: new THREE.Color(PALETTE.night.fog),
    sun: new THREE.Color(PALETTE.night.sun),
    shallow: new THREE.Color(PALETTE.night.shallow)
  };
  const cDay = {
    zenith: new THREE.Color(PALETTE.day.zenith),
    horizon: new THREE.Color(PALETTE.day.horizon),
    deep: new THREE.Color(PALETTE.day.deep),
    fog: new THREE.Color(PALETTE.day.fog),
    sun: new THREE.Color(PALETTE.day.sun),
    shallow: new THREE.Color(PALETTE.day.shallow)
  };
  let haze = 0;

  function applyDayMix(t) {
    skyUniforms.uZenith.value.copy(cNight.zenith).lerp(cDay.zenith, t);
    skyUniforms.uHorizon.value.copy(cNight.horizon).lerp(cDay.horizon, t);
    skyUniforms.uSunColor.value.copy(cNight.sun).lerp(cDay.sun, t);
    skyUniforms.uFogColor.value.copy(cNight.fog).lerp(cDay.fog, t);
    skyUniforms.uDayMix.value = t;

    waterUniforms.uDeep.value.copy(cNight.deep).lerp(cDay.deep, t);
    waterUniforms.uHorizon.value.copy(cNight.horizon).lerp(cDay.horizon, t);
    waterUniforms.uSunColor.value.copy(cNight.sun).lerp(cDay.sun, t);
    waterUniforms.uFogColor.value.copy(cNight.fog).lerp(cDay.fog, t);
    waterUniforms.uShallow.value.copy(cNight.shallow).lerp(cDay.shallow, t);
    waterUniforms.uSpecular.value = lerp(0.95, 0.45, t) * (1 - haze * 0.85);
    waterUniforms.uDayMix.value = t;

    scene.fog.color.copy(cNight.fog).lerp(cDay.fog, t);
    renderer.setClearColor(scene.fog.color, 1);

    sun.intensity = lerp(PALETTE.night.sunIntensity, PALETTE.day.sunIntensity, t);
    hemi.intensity = lerp(PALETTE.night.ambient, PALETTE.day.ambient, t);
    // Stars are lost in haze long before the horizon is, and gone in fog.
    starUniforms.uOpacity.value = (1 - t) * (1 - smoothstep01(0.05, 0.6, haze));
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
  function resize() {
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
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

    fpsFrames++;
    fpsAccum += dt;
    if (fpsAccum >= 0.5) {
      fps = fpsFrames / fpsAccum;
      fpsFrames = 0;
      fpsAccum = 0;
    }
  });

  /* ── External controls (driven by main.js via the bus) ── */

  function setDaylight(mode) { dayTarget = mode === 'day' ? 1 : 0; }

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
  function setClouds(c) { skyUniforms.uCloud.value = clamp(c, 0, 1); }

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
    skyUniforms.uOctaves.value = isLite ? 3 : 5;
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
    renderer.dispose();
    renderer.forceContextLoss?.();
    renderer.domElement.remove();
  }

  return {
    pending: false,
    THREE, renderer, scene, camera, controls,
    vesselAnchor, targetAnchor,
    onFrame, resetCamera, lookFromBearing, frameArea, getBearing, getRange,
    setDaylight, setPerf, setControlsDriven, setRangeProfile, setFog, setSeaState, setHaze, setClouds, setSeabed, setWaterLamps, setWaterShips, dispose,
    get haze() { return haze; },
    get waterLamps() { return waterUniforms.uLampCount.value; },
    get waterShips() { return waterUniforms.uShipCount.value; },
    get starOpacity() { return stars.visible ? starUniforms.uOpacity.value : 0; },
    get fps() { return fps; },
    /** 0 = night … 1 = day, including the transition. */
    get dayMix() { return dayMix; },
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
