# COLREG 3D — Navigational Lights & Shapes Trainer

An offline, client-side trainer with 33 vessel configurations, three quiz modes,
and a two-vessel encounter explorer. Three.js is vendored; the application makes
no third-party requests and works on GitHub Pages project paths.

**Live:** https://mrhakan.github.io/colreg3d/ · **Version:** 1.3.0

## Run

```sh
python3 -m http.server 8080
# Open http://localhost:8080/
```

No application build or dependency installation is required. Use HTTP: ES
modules and service workers cannot run from a `file:` URL.

| Mode | Behavior |
| --- | --- |
| Learn | Search and filter configurations from Rules 23–31; inspect lights, sectors, and day signals. Selection and overlay preferences survive reloads. |
| Quiz | Identify a night aspect, match a named vessel's night/day signals, or choose its rule citation. Progress, high scores, and per-rule misses are stored locally. |
| Encounters | Set target bearing, heading, range, and speed; inspect relative motion, CPA/TCPA, light aspect, and Rules 13–15 geometry. |

If WebGL initialization fails, the catalogue, text quiz modes, and encounter
readout remain usable. Aspect questions require a working 3D view.

## Architecture

Native ES modules separate the training model from optional rendering and DOM
controllers. Pure modules can be tested in Node without a browser or WebGL.

| Module | Responsibility |
| --- | --- |
| `js/navigation.js` | Rule 21 arc constants, angle math, light resolution, and sector visibility |
| `js/encounter.js` | Input validation, relative motion, CPA/TCPA, encounter classification |
| `js/quiz-core.js` | Seedable question generation and signal descriptions |
| `js/storage.js` | Validated preferences/progress and best-effort persistence |
| `js/colreg-data.js` | Load and validate the complete rule document before use |
| `js/catalogue.js` | Search, filtering, selection, keyboard navigation, and vessel details |
| `js/quiz.js` | Quiz interaction, scoring, explanations, and progress display |
| `js/simulator.js` | Encounter controls and text readout, including without WebGL |
| `js/encounter-view.js` | Optional target vessel, bearing line, vectors, and role tint |
| `js/lights.js` | Vessel/light/day-shape construction and animated visibility |
| `js/scene.js` | Renderer, ocean, lighting, camera, and frame lifecycle |
| `js/main.js` | Boot orchestration, mode switching, preferences, PWA, and shell UI |

Controllers receive dependencies explicitly. The shell passes an `EventTarget`
bus for changes such as `mode:change`, `scene:arcs`, `quiz:mode`, and
`sim:classified`; modules do not import the shell's state. Renderer, lights, and
encounter-view resources have disposal APIs. Rendering skips hidden documents.

Coordinates: `+Z` is the bow/north, `+X` is starboard/east, `+Y` is up, and the
sea is `y = 0`. Bearings increase clockwise: `atan2(x, z)`.

## Verification

Node 22 or newer:

```sh
npm run check
```

This syntax-checks all modules, verifies data/arc/encounter/offline invariants,
and runs Node regression tests. Checks discover every application module, so
adding a file without precaching it fails verification. The release version
must agree between `package.json`, the shell, and the service worker.

Regression coverage includes malformed documents, corrupt/blocked storage,
shared light resolution, 6,000 seeded quiz questions, rotational invariance,
overtaking boundaries and relative motion, day-shape geometry, TCPA rounding,
worker activation, cache isolation, and missing cached assets.

Real-browser suite (also required by CI before deployment):

```sh
npm ci
npx playwright install chromium
npm run test:browser
```

The suite starts its own HTTP server and tests the `/colreg3d/` project path,
WebGL startup, saved preferences, catalogue keyboard/search interaction,
flashing lights, quiz scoring/persistence, mode restoration, presets, modal
keyboard isolation, all modes at desktop/tablet/phone widths, a real waiting
worker update, offline reloads, and graceful WebGL failure. Screenshots are
written to the ignored `test-results/` directory. Set
`BROWSER_EXECUTABLE_PATH` for an existing Chromium installation or
`PLAYWRIGHT_MODULE_PATH` for a separately installed Playwright module.

## Offline behavior and updates

Load once and wait for **CACHE: offline ready**, then reload with airplane mode
on. All modes and the vendored renderer work from the installed snapshot.

- Each release precaches the full shell. Missing local files fail installation.
- Navigation and known modules use that release's immutable cache snapshot.
  Background refresh cannot mix old and new modules during a quiz.
- New workers wait. The **Reload** action activates the update and reloads the
  page; first installation activates normally.
- Vendor assets use a separate cache keyed by Three.js version. Cache names
  include the project path, so another installation on the same origin is not
  deleted during activation.
- Unknown assets are not cached. Cache status checks every required URL rather
  than assuming that the number of cache entries proves completeness.

Every application change must increment `APP_VERSION` in `js/main.js` and
`sw.js`, plus `version` in `package.json`. Without a new version, an already
installed immutable snapshot will intentionally keep serving its old assets.

## Training model

Rule 21 arcs have one shared definition: masthead 225°, each sidelight 112.5°,
stern/towing 135°, all-round 360°. The renderer uses a 2° practical cut-off band
outside sectors; quiz descriptions use the prescribed sector boundaries.

Aspect questions exclude distractors with the same visible colour/flash counts
at the question's initial bearing. Text questions include the vessel's stated
status to avoid forcing a unique interpretation of a shared light display.
Feedback highlights cannot illuminate a light outside its visible sector.

Day signals include centred base-to-base diamonds, apex-to-apex fishing cones,
the cone pointing down for a sailing vessel under power, mine-clearance yardarm
signals, and a white/blue rigid Code flag A replica. Flashing lights retain their
flash metadata through the data-to-scene adapter.

The encounter explorer is a **stateless, constant-course teaching model for two
power-driven vessels in sight of each other**. Overtaking is tested before
head-on/crossing, with closing range rather than scalar speed alone establishing
coming up. A stored encounter history is needed to enforce Rule 13(d) after a
vessel moves out of the original overtaking sector; this explorer does not track
that history. Head-on/doubt angular bands (6°/13° and 5°) and the 120 m CPA flag
are illustrative model settings, not numerical limits prescribed by COLREG.
Roles describe the encounter geometry; the separate CPA flag does not determine
whether a real navigation situation is safe. It does not implement Rule 19,
traffic separation, restricted channels, or every vessel interaction under Rule
18. Rule 31 is the seaplane exception, not the source of day-shape requirements.

The dataset summarizes the rules; it does not replace the official publication.
Primary reference: [USCG Navigation Rules, International and Inland](https://www.navcen.uscg.gov/navigation-rules-amalgamated).
Lights, shapes, and a common hull are exaggerated for legibility; this is not a
photometric or vessel-size simulator. Do not use it for navigation.

## Deployment and dependencies

Pushes to `main` run `.github/workflows/deploy.yml`. The verification gate must
pass before the repository is published to GitHub Pages; no application build is
required. Keep paths relative and `.nojekyll` in place.

Three.js **0.185.1** is committed under `vendor/three/`, with its MIT license.
To update it, replace both `three.module.min.js` and `three.core.min.js`,
`addons/controls/OrbitControls.js`, `LICENSE`, and `VERSION`; update
`THREE_VERSION` in `sw.js` and run all checks. No CDN import is permitted.

## Controls

`1`/`2`/`3`: modes · `D`: day/night · `P`: performance · `R`: reset camera ·
`S`: shapes · `A`: sectors · `G`: arc verification · `?`: help.

Quiz: arrows move between answers, Enter selects/submits, `N` advances after
submission. Catalogue: Up/Down/Home/End select configurations. Touch: one finger
orbits; pinch zooms. Reduced-motion and high-contrast CSS preferences are
supported; Lite FX reduces ocean geometry and renderer resolution.
