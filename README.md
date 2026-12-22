# COLREG 3D — Navigational Lights & Shapes Trainer

An offline, client-side trainer with 33 vessel configurations, three quiz modes,
a two-vessel encounter explorer and a ship-handling simulation with random
traffic. Three.js is vendored; the application makes no third-party requests and
works on GitHub Pages project paths.

**Live:** https://mrhakan.github.io/colreg3d/ · **Version:** 1.12.2

![Night passage in the ship-handling simulation: a container ship under way at half ahead with the conning panel and radar](docs/night-passage.jpg)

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
| Simulation | Take command of a container ship, ferry, coaster or tug in a strait transit, a harbour departure or an open-sea passage. Random traffic of thirteen vessel types shows the lights and shapes of its status and keeps the rules itself; the bridge shows a radar, a target list with the applicable rule and live Rule 6–19 prompts. |

If WebGL initialization fails, the catalogue, text quiz modes, and encounter
readout remain usable. Aspect questions and the simulation require a working 3D
view.

### Simulation mode

| Scenario | Setting |
| --- | --- |
| Strait transit | Northbound through a winding strait with a traffic separation scheme (Rule 10), crossing ferries, fishing boats and yachts, a lit suspension bridge, lighthouses and IALA-A buoyage. Clear the northern entrance to complete. |
| Harbour departure | Let go from the container quay, turn in the basin with the bow thruster, leave between the breakwater heads and follow the buoyed channel past pilot, tug and anchored traffic to the fairway buoy. |
| Open sea | Deep water with an islet and its lighthouse; traffic arrives from every quarter on head-on, crossing and overtaking courses. Make good 000° for 8 NM. |

Set traffic density, visibility (clear, haze, fog) and sea state before
starting; each start draws new random traffic, and the debrief can replay the
same traffic or draw new. In haze and fog a target beyond the visual range is
not in sight: its assessment switches to Rule 19 and the radar becomes the
primary sensor. Arrival, a collision or a grounding ends the run with a debrief
(time, distance run, closest approach, rule prompts) and one card per vessel
that posed a risk of collision: when the risk showed, the CPA and TCPA then,
your first helm or engine order and the time it left, when the ship answered,
and the passing distance. Its early/late and size guides are the exercise's,
not COLREG numbers. The simulation remembers an overtaking until the two are
finally past and clear (Rule 13(d)), for the own ship and the traffic alike.

Traffic vessels follow lanes, channels and ferry routes, keep out of each
other's way under Rules 13–18 (including the own ship, which they treat as a
power-driven vessel underway), take avoiding action early and in ample time
(Rule 8) and fall back on Rule 17(b) action at close quarters. A vessel added to
the traffic with `mode: 'helmed'` (another trainee's ship, steered from outside,
as in a multiplayer bridge) is treated like the own ship: given way to by the
rules, never retired, and the traffic around her is kept. A route vessel added
with `holdsCourse: true` (an instructor's target) keeps her ordered course and
speed: the traffic never steers, slows or swings her and keeps clear of her by
the rules, the stand-on vessel acting under Rule 17(a)(ii) when she is the one to
give way. Stopped or barely making way she is passed clear like a vessel at
anchor (0.27 nm beyond both half lengths in open water, 250 m in a channel, where
a vessel waits for one already in the gap; after four minutes' wait it is her
turn and the vessels coming the other way stop short of it). She turns like a ship: her rate of
turn goes with her speed, and from rest she kicks ahead to gather steerage way
instead of pivoting on the spot. The vessels' lights come
straight from the rule database: each status maps to a configuration (for
example `constrained-by-draught`, `fishing-trawling`, `towing-under-200m`) whose
lights are placed on the hull per Annex I and shown to their Rule 22 ranges.

Ship models are procedural: hull lines, superstructures, cargo, masts and
lamps are built from the vessel's length and a seed, so no two ships look the
same. Large-ship designs keep the SOLAS V/22 bridge view: container stacks and
LNG domes stay below the sightline to the sea surface two ship lengths (at most
500 m) ahead.

The ship is conned from a bridge console. The engine order telegraph is a lever
with eight notches (click or drag it); a marker beside it shows what the engine
is actually giving. From full ahead to full astern the engine first runs down,
idles while it is reversed (20 s on the container ship, a few seconds on the
ferry and the tug) and only then builds up astern. The rudder angle indicator's
needle is the rudder and its rim marker the helm order (drag the dial to
steer): the steering gear swings the rudder at its slew rate (35° to 30° the
other side within the SOLAS 28 s). The bow thruster is a three-way switch that
loses grip with headway, and the whistle gives a short blast on a tap and a
prolonged one when held. The conning display adds course and speed over the
ground, under-keel clearance (with squat) and the wind and set. Full screen
(button or `F`) gives the view and its instruments the whole screen.

Each hull has her own handling, tuned to typical figures for her type (model
targets, not one ship's sea trials): crash-stop reach from about 8 ship lengths
(container ship) down to 3 (tug), advance and transfer in a hard-over turn, a
single right-hand propeller that walks the stern to port when going astern, a
turning circle that bleeds off speed, leeway in the wind and squat in shallow
water. Close to a bank or quay wall, under way, the stern is drawn towards it
and the bow sheers away (bank effect), growing with the square of the speed.
A turning ship pivots about a point a quarter of her length forward of
amidships when making headway (aft of it with sternway), so her stern swings
out of the turn — mind the quay when you let go. The strait runs a south-going
current, strongest in mid-channel, and outside the harbour breakwater a weak
set runs to the west: watch COG against heading.

The world is drawn for the watch, not for show: a sky brightest towards the sun,
heaped cloud and a veil of ice cloud by sea state, a grey day under an overcast,
stars of different brightness and a dusk that burns on the sun's side of the
horizon while day turns to night; water
that mirrors that sky, lies in the clouds' shade (Full FX), ripples downwind with patches of stronger wind on it,
shoals to green-blue over the banks, and has surf on the beaches and white
horses in a rough sea; pine-covered hills; ribbed and seamed container stacks;
moving ships throwing a bow wave, a stern wake and faint Kelvin arms on the
water shader; quays with a marked concrete apron; and, at night, every lit
light and beacon laid on the water as a reflection in its own colour. Fog greys out the sky, hides the stars and fades shore lights
with distance instead of tinting them.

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
| `js/ship-models.js` | Procedural hulls and superstructures for 13 vessel types plus the trainer vessel, with Annex I light mounts |
| `js/sim-core.js` | Pure simulation: ship specs and statuses, light mounting, light characters, own-ship manoeuvring, target assessment (Rules 13–19), scenarios, AI traffic |
| `js/imazu.js` | The 22 Imazu encounter cases (Sawada et al. 2021, Table 4) and their layout in this app's frame |
| `js/domain.js` | Own ship's four-quadrant ship domain and the safe distance it is scaled from |
| `js/debrief.js` | Encounter log, debrief notes and the per-encounter score |
| `js/sim-world.js` | Strait, harbour and open-sea terrain, towns, the bridge, port, lighthouses and buoys |
| `js/voyage.js` | Simulation mode: ships, lights, wakes, cameras, radar, HUD, alerts and debrief |
| `js/main.js` | Boot orchestration, mode switching, preferences, PWA, and shell UI |

Controllers receive dependencies explicitly. The shell passes an `EventTarget`
bus for changes such as `mode:change`, `scene:arcs`, `quiz:mode`, and
`sim:classified`; modules do not import the shell's state. Renderer, lights, and
encounter-view resources have disposal APIs. Rendering skips hidden documents.

Coordinates: `+Z` is the bow/north, `+Y` is up and the sea is `y = 0`. Three.js
is right-handed, so with the bow ahead and `+Y` up, **starboard is `−X`**
(`STARBOARD_X` in `navigation.js`); mapping starboard to `+X` mirrors every
vessel. Bearings increase clockwise: `bearingOfLocal(x, z) = atan2(−x, z)`. The
simulation keeps nautical east/north (`e`, `n`) and maps them to `x = −e`,
`z = n`, `rotation.y = −heading`.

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
worker activation, cache isolation, and missing cached assets. Simulation tests
check Annex I light positions on every ship design, the SOLAS bridge sightline,
Rule 22 ranges, chart light characters, own-ship dynamics, Rules 13–19
assessment, that traffic neither collides nor grounds, that give-way vessels
keep clear of the own ship, and that the 3D terrain matches each scenario.

Real-browser suite (also required by CI before deployment):

```sh
npm ci
npx playwright install chromium
npm run test:browser
```

The suite starts its own HTTP server and tests the `/colreg3d/` project path,
WebGL startup, saved preferences, catalogue keyboard/search interaction,
flashing lights, quiz scoring/persistence, mode restoration, presets, modal
keyboard isolation, a simulation session (controls, views, radar, fog alerts,
persistence), all modes at desktop/tablet/phone widths, a real waiting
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

The simulation is a training aid with simplified ship dynamics and an
autonomous traffic model; it is not a type-approved bridge simulator.

**Imazu drill.** The fourth scenario runs one of the 22 Imazu encounter
situations (H. Imazu, 1987, PhD thesis, University of Tokyo), one to three
ships each, with the coordinates of Table 4 in Sawada, Sato and Majima (2021),
*J. Mar. Sci. Technol.* 26:509–524,
[doi:10.1007/s00773-020-00755-0](https://doi.org/10.1007/s00773-020-00755-0).
The paper's frame (its Fig. 8) has X north, Y east and ψ clockwise from X, so
its numbers are already nautical: north = X, east = Y, course = ψ mod 360.
Own ship starts 6 nm south of the meeting point at the ahead order nearest
12 knots and is done within half a mile of the waypoint 6 nm north of it. Every
target heads for the meeting point at the speed that brings her there with own
ship and holds course and speed whatever own ship does; as in the paper, the
targets also ignore one another, so with own ship clear they cross the meeting
point together. Wind sets no leeway on own ship in the drill, so the geometry
stays the paper's. As printed, case 8 repeats case 5 and case 22 repeats case 15.

**Debrief score.** Each risk vessel's card is scored out of 100 after the
rubric in captv89/autonomous-vessel-navigation (`src/evaluation/colregs.py`):
early and readily apparent action as the give-way vessel, with a string of
small alterations (nibbling) marked down; an alteration to starboard head-on;
course and speed held as the stand-on vessel until Rule 17(a)(ii) or 17(b)
applies; no alteration to port for a radar-only contact forward of the beam;
and the passing distance judged against own ship's domain. The domain is four
quarter-ellipses reaching 1.5× a safe distance ahead, 0.5× astern, 1.2× to
starboard and 0.8× to port; the safe distance grows with own ship's length and
shrinks in the narrow strait (the drill uses the paper's 0.5 nm). The weights,
the 10° smallest counted alteration and every distance are this exercise's
guides, not COLREG numbers.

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

## License

colreg3d is free software under the GNU General Public License, version 3
(see `LICENSE`). Third-party material and its notices are listed in
`THIRD_PARTY_NOTICES`: Three.js (MIT, `vendor/three/LICENSE`) and the Imazu
case data, domain shape and scoring rubric adapted from
captv89/autonomous-vessel-navigation (MIT).

## Deployment and dependencies

Pushes to `main` run `.github/workflows/deploy.yml`. The verification gate must
pass before the repository is published to GitHub Pages; no application build is
required. Keep paths relative and `.nojekyll` in place.

Three.js **0.185.1** is committed under `vendor/three/`, with its MIT license.
To update it, replace both `three.module.min.js` and `three.core.min.js`,
`addons/controls/OrbitControls.js`, `LICENSE`, and `VERSION`; update
`THREE_VERSION` in `sw.js` and run all checks. No CDN import is permitted.

## Controls

`1`/`2`/`3`/`4`: modes · `D`: day/night · `P`: performance · `R`: reset camera ·
`S`: shapes · `A`: sectors · `G`: arc verification · `?`: help.

Quiz: arrows move between answers, Enter selects/submits, `N` advances after
submission. Catalogue: Up/Down/Home/End select configurations. Touch: one finger
orbits; pinch zooms. Reduced-motion and high-contrast CSS preferences are
supported; Lite FX reduces ocean geometry, renderer resolution and water
shader detail (no Kelvin arms or wake normals). Wakes bend through a turn and
an engine going astern throws wash forward along the hull. The ship
model steps four times a second; ships and the camera are drawn between steps,
so motion stays smooth at the display's own frame rate.

Simulation: `←`/`→` rudder 5° (`Shift` hard over), `X` midships, `↑`/`↓`
telegraph, `Q`/`E` bow thruster, `H` short blast, `J` prolonged blast, `C` view
(bridge, chase, overhead), `T` next target, `+`/`−` radar range, `[`/`]` time
warp, `Space` pause, `F` full screen (`Esc` leaves). On the bridge, drag to look around, scroll to zoom and
double-click to look ahead.
