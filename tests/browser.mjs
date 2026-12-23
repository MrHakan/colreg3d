/** Run with a local Playwright install: npm ci; npx playwright install chromium. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const root = resolve(new URL('..', import.meta.url).pathname);
// The version sw.js ships with, and a later one the update test serves in its place.
const SHIPPED = /APP_VERSION = '([^']+)'/.exec(await readFile(new URL('../sw.js', import.meta.url), 'utf8'))[1];
let revision = SHIPPED;
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/^\/colreg3d/, '') || '/';
    const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!path.startsWith(`${root}/`)) { response.writeHead(403).end(); return; }
    let content = await readFile(path);
    if (path.endsWith('/sw.js')) content = Buffer.from(content.toString().replace(`APP_VERSION = '${SHIPPED}'`, `APP_VERSION = '${revision}'`));
    response.setHeader('Content-Type', ({ '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' })[extname(path)] || 'application/octet-stream');
    response.setHeader('Cache-Control', 'no-store'); response.end(content);
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;
const base = `${origin}/colreg3d/`;
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined,
  headless: true, args: ['--no-sandbox', '--mute-audio', '--disable-audio-output', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [], external = [];
const ready = async (page) => {
  await page.waitForFunction(() => window.__COLREG__?.simulator && document.getElementById('boot').classList.contains('is-gone'));
};
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Reloads boot straight back into the simulation, which has taken up to ~40 s on 2-vCPU CI
  // runners with software WebGL; give every navigation more than the 30 s default.
  context.setDefaultNavigationTimeout(90_000);
  context.on('request', (request) => { if (!request.url().startsWith(origin)) external.push(request.url()); });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    if (localStorage.getItem('browser-seeded')) return;
    localStorage.setItem('browser-seeded', '1');
    localStorage.setItem('colreg3d:prefs', JSON.stringify({ mode: 'learn', shapes: true, arcs: true, selectedEntry: 'mine-clearance' }));
  });
  await page.goto(base); await ready(page);
  assert.equal(await page.locator('.catalogue__item').count(), 33);
  assert.equal(await page.evaluate(() => __COLREG__.scene.pending), false);
  assert.equal(await page.evaluate(() => __COLREG__.lights.config.id), 'mine-clearance');
  assert.equal(await page.locator('#btn-shapes').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => __COLREG__.scene.vesselAnchor.children.filter((child) => child.children.some((node) => node.geometry?.type === 'SphereGeometry') && child.visible).length > 0), true);
  await page.waitForFunction(() => document.getElementById('stat-sw').textContent === 'offline ready');
  console.log('PASS: project-path startup, saved selection and overlays, 33 configurations, offline readiness');

  await page.locator('.catalogue__item').first().focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('.catalogue__item[aria-selected="true"]').getAttribute('data-entry-id'), 'power-under-50m');
  await page.locator('#catalogue-search').fill('mine clearance');
  assert.ok(await page.locator('.catalogue__item').count() < 33);
  assert.equal(await page.locator('[data-entry-id="mine-clearance"]').count(), 1);
  await page.locator('#catalogue-search').fill('');
  await page.evaluate(() => __COLREG__.lights.setConfiguration(__COLREG__.data.entries.find((entry) => entry.id === 'air-cushion')));
  await page.evaluate(() => {
    const definition = __COLREG__.lights.config.lights.find((light) => light.flashing);
    const rig = __COLREG__.scene.vesselAnchor.children.find((group) => group.position.y === definition.pos[1] && group.children.some((child) => child.isSprite));
    window.flashSprite = rig.children.find((child) => child.isSprite);
  });
  await page.waitForFunction(() => flashSprite.visible);
  await page.waitForFunction(() => !flashSprite.visible);
  await page.waitForFunction(() => flashSprite.visible);
  console.log('PASS: catalogue keyboard navigation, search, flashing signals');

  await page.click('#tab-quiz');
  assert.equal(await page.locator('#quiz-answers .answer').count(), 4);
  const answer = await page.evaluate(() => __COLREG__.quiz.current.options.findIndex((option) => option.id === __COLREG__.quiz.current.correctId));
  await page.locator(`#quiz-answers .answer[data-index="${answer}"]`).click();
  await page.click('#btn-quiz-submit');
  assert.equal(await page.evaluate(() => __COLREG__.quiz.score), 100);
  const questionId = await page.evaluate(() => __COLREG__.quiz.current.entry.id);
  await page.click('#tab-simulator');
  assert.equal(await page.evaluate(() => __COLREG__.lights.config.id), 'power-50m-and-over');
  await page.click('[data-sim-preset="headon"]');
  assert.equal(await page.locator('#sim-rule').textContent(), 'Rule 14(a)');
  await page.click('#tab-quiz');
  assert.equal(await page.evaluate(() => __COLREG__.lights.config.id), questionId);
  assert.ok(await page.evaluate(() => __COLREG__.scene.getRange()) < 350);
  await page.click('[data-quiz-mode="C"]');
  await page.click('#btn-help');
  const index = await page.locator('#quiz-index').textContent();
  await page.keyboard.press('n'); assert.equal(await page.locator('#quiz-index').textContent(), index);
  await page.keyboard.press('Escape');
  await page.reload(); await ready(page);
  assert.equal(await page.evaluate(() => __COLREG__.quiz.mode), 'C');
  assert.equal(await page.evaluate(() => __COLREG__.quiz.progress.answered), 1);
  console.log('PASS: quiz scoring and persistence, vessel/camera restoration, presets, modal keyboard isolation');

  // Simulation mode: a live session with traffic, the bridge controls, rules and radar.
  await page.click('#tab-voyage');
  await page.waitForFunction(() => __COLREG__.voyage.session && !document.getElementById('voy-hud').hidden);
  assert.equal(await page.evaluate(() => __COLREG__.scene.vesselAnchor.visible), false);
  assert.ok(await page.evaluate(() => __COLREG__.voyage.session.traffic.ships.length) > 5);
  await page.evaluate(() => __COLREG__.voyage.start({ scenario: 'open', ship: 'coaster', visibility: 'clear', seed: 3 }));
  await page.waitForFunction(() => document.querySelectorAll('#voy-targets .voy-target').length > 0);
  const heading = await page.evaluate(() => __COLREG__.voyage.session.own.heading);
  await page.click('[data-voy-cmd="stbd"]'); await page.click('[data-voy-cmd="stbd"]');
  await page.keyboard.press('ArrowUp');
  // The buttons give helm orders; the steering gear then moves the rudder.
  assert.deepEqual(await page.evaluate(() => [__COLREG__.voyage.session.own.helm, __COLREG__.voyage.session.own.telegraph]), [10, 4]);
  assert.ok(await page.evaluate(() => __COLREG__.voyage.session.own.rudder) < 10, 'the rudder lags the helm order');
  await page.evaluate(() => __COLREG__.voyage.advance(60));
  assert.equal(await page.evaluate(() => __COLREG__.voyage.session.own.rudder), 10);
  assert.ok(await page.evaluate((h) => __COLREG__.voyage.session.own.heading - h, heading) > 5);
  await page.waitForFunction(() => document.getElementById('voy-rudder').textContent.includes('10'));
  // The console: telegraph notches, the thruster switch, readouts over the ground, full screen.
  await page.click('[data-voy-tel="-1"]');
  assert.equal(await page.evaluate(() => __COLREG__.voyage.session.own.telegraph), -1);
  assert.equal(await page.locator('[data-voy-tel="-1"]').getAttribute('aria-checked'), 'true');
  await page.waitForFunction(() => /reversing|stopping/.test(document.getElementById('voy-engine').textContent));
  await page.click('[data-voy-tel="4"]');
  await page.click('[data-voy-thr="1"]');
  assert.equal(await page.evaluate(() => __COLREG__.voyage.session.own.thruster), 1);
  await page.click('[data-voy-thr="0"]');
  await page.waitForFunction(() => /^\d{3}°$/.test(document.getElementById('voy-cog').textContent) && /^\d/.test(document.getElementById('voy-ukc').textContent));
  // Drag the telegraph lever itself (the slot, not a notch) from Full ahead down to Half astern.
  const slot = await page.locator('.voy-tel__slot').boundingBox();
  const notchY = async (order) => { const b = await page.locator(`[data-voy-tel="${order}"]`).boundingBox(); return b.y + b.height / 2; };
  await page.mouse.move(slot.x + slot.width / 2, await notchY(4));
  await page.mouse.down();
  await page.mouse.move(slot.x + slot.width / 2, await notchY(1), { steps: 4 });
  assert.equal(await page.evaluate(() => __COLREG__.voyage.session.own.telegraph), 1, 'dragging the lever moves the order');
  await page.mouse.move(slot.x + slot.width / 2, await notchY(-2), { steps: 4 });
  await page.mouse.up();
  assert.equal(await page.evaluate(() => __COLREG__.voyage.session.own.telegraph), -2);
  await page.click('[data-voy-tel="4"]');
  // Rudder dial: tapping the readout under it gives no order; arrows on the focused slider steer, not the engine.
  await page.evaluate(() => { __COLREG__.voyage.session.own.helm = 0; });
  await page.click('#voy-rudder');
  assert.equal(await page.evaluate(() => __COLREG__.voyage.session.own.helm), 0, 'the readout is not part of the dial');
  await page.focus('#voy-rai');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(() => __COLREG__.voyage.session.own.helm), 10);
  assert.equal(await page.evaluate(() => __COLREG__.voyage.session.own.telegraph), 4, 'arrows on the dial leave the telegraph alone');
  await page.waitForFunction(() => document.getElementById('voy-rai').getAttribute('aria-valuenow') === '10');
  await page.keyboard.press('Shift+ArrowLeft');
  assert.equal(await page.evaluate(() => __COLREG__.voyage.session.own.helm), -35, 'Shift puts the helm hard over');
  await page.evaluate(() => { __COLREG__.voyage.session.own.helm = 0; document.activeElement.blur(); });

  await page.keyboard.press('f');
  await page.waitForFunction(() => document.documentElement.dataset.immersive === 'true' && getComputedStyle(document.querySelector('.topbar')).display === 'none');
  assert.ok(await page.evaluate(() => Math.abs(document.getElementById('viewport').getBoundingClientRect().height - innerHeight) < 2), 'the view fills the screen');
  await page.click('#voy-fullscreen');
  await page.waitForFunction(() => document.documentElement.dataset.immersive === 'false' && getComputedStyle(document.querySelector('.topbar')).display !== 'none');
  // Browser full screen, stubbed: a grant that arrives after the user switched
  // off again is handed back, and leaving it natively (Esc) leaves ours too.
  const fs = await page.evaluate(async () => {
    const root = document.documentElement;
    const log = { exits: 0 };
    let element = null, grant = null;
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => element });
    root.requestFullscreen = () => new Promise((resolve) => { grant = () => { element = root; resolve(); }; });
    document.exitFullscreen = () => { log.exits++; element = null; return Promise.resolve(); };
    const press = (key) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    press('f'); press('f');                       // on, then off before the grant
    grant(); await new Promise((r) => setTimeout(r, 0));
    log.lateGrant = { immersive: root.dataset.immersive, native: !!document.fullscreenElement };
    press('f'); grant(); await new Promise((r) => setTimeout(r, 0));
    log.entered = root.dataset.immersive;
    element = null; document.dispatchEvent(new Event('fullscreenchange'));   // the browser's own Esc
    log.nativeExit = root.dataset.immersive;
    delete document.fullscreenElement; delete root.requestFullscreen; delete document.exitFullscreen;
    return log;
  });
  assert.deepEqual(fs.lateGrant, { immersive: 'false', native: false }, 'a late grant is handed back');
  assert.equal(fs.entered, 'true');
  assert.equal(fs.nativeExit, 'false', 'leaving browser full screen leaves the layout too');
  assert.equal(await page.evaluate(() => __COLREG__.voyage.assess().every((t) => /^Rule \d/.test(t.a.rule))), true);
  await page.locator('#voy-targets .voy-target').first().click();
  await page.waitForFunction(() => document.getElementById('voy-rule').textContent.startsWith('Rule'));
  for (const view of ['chase', 'overhead', 'bridge']) {
    await page.keyboard.press('c');
    assert.equal(await page.evaluate(() => __COLREG__.voyage.view), view);
    if (view !== 'chase') continue;
    // Smooth motion: the simulation steps four times a second, but the ship
    // and the camera following her move on every frame in between.
    const motion = await page.evaluate(() => new Promise((done) => {
      const cam = __COLREG__.scene.camera, s = __COLREG__.voyage.session;
      let x = cam.position.x, z = cam.position.z, time = s.time, between = 0, still = 0, n = 0;
      const tick = () => {
        const moved = Math.hypot(cam.position.x - x, cam.position.z - z) > 1e-6;
        if (s.time === time) { if (moved) between++; else still++; }
        x = cam.position.x; z = cam.position.z; time = s.time;
        if (++n < 40) requestAnimationFrame(tick); else done({ between, still, speed: s.own.speed });
      };
      requestAnimationFrame(tick);
    }));
    assert.ok(motion.speed > 1, `under way (${motion.speed.toFixed(1)} m/s)`);
    assert.ok(motion.between >= 3 && motion.still <= 2, `the view moves between simulation steps ${JSON.stringify(motion)}`);
  }
  assert.ok(await page.evaluate(() => {
    const canvas = document.getElementById('voy-radar');
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let lit = 0;
    for (let i = 1; i < pixels.length; i += 4) if (pixels[i] > 60) lit++;
    return lit;
  }) > 500, 'radar draws');
  // Encounter debrief: one card per contact that posed a risk of collision.
  // Put a ship on a collision course (she reaches the same point in 5 minutes),
  // let the risk register, then let them touch: her card leads the debrief.
  const debrief = await page.evaluate(() => {
    const v = __COLREG__.voyage, s = v.session, own = s.own;
    const other = s.traffic.ships.find((ship) => ship.alive !== false && !ship.towedBy && ship.status === 'underway');
    const h = own.heading * Math.PI / 180, T = 300;
    const meet = [own.e + Math.sin(h) * Math.max(own.speed, 3) * T, own.n + Math.cos(h) * Math.max(own.speed, 3) * T];
    const run = Math.max(other.speed, 3) * T;
    Object.assign(other, { e: meet[0] + Math.cos(h) * run, n: meet[1] - Math.sin(h) * run, heading: (own.heading + 270) % 360 });
    v.advance(3);
    const before = v.encounters().map((row) => row.name);
    Object.assign(own, { e: other.e, n: other.n });
    v.advance(1);
    const box = document.getElementById('voy-debrief');
    const first = document.querySelector('#voy-debrief-encounters .voy-enc');
    return {
      result: s.result?.kind ?? null, shown: !box.hidden, name: other.spec.name, before, rows: v.encounters(),
      cards: document.querySelectorAll('#voy-debrief-encounters .voy-enc').length,
      none: document.getElementById('voy-debrief-none').hidden,
      outcome: first?.dataset.outcome ?? null,
      facts: [...(first?.querySelectorAll('.voy-enc__fact dt') ?? [])].map((dt) => dt.textContent),
      score: first?.querySelector('.voy-enc__head .voy-enc__score')?.textContent ?? null,
      band: first?.querySelector('.voy-enc__score')?.dataset.band ?? null,
      parts: [...(first?.querySelectorAll('.voy-enc__parts .voy-enc__part') ?? [])].length,
      scoreLine: document.getElementById('voy-debrief-score').hidden ? null : document.getElementById('voy-debrief-score').textContent,
      guide: !document.getElementById('voy-debrief-guide').hidden
    };
  });
  assert.equal(debrief.result, 'collision');
  assert.ok(debrief.shown, 'debrief shown');
  assert.ok(debrief.before.includes(debrief.name), `risk registered before the collision ${JSON.stringify(debrief.before)}`);
  assert.equal(debrief.rows[0].name, debrief.name);
  assert.equal(debrief.rows[0].outcome, 'collision');
  assert.equal(debrief.rows[0].clearance, 0);
  assert.equal(debrief.cards, Math.min(8, debrief.rows.length));
  assert.equal(debrief.none, true);
  assert.equal(debrief.outcome, 'collision');
  assert.deepEqual(debrief.facts, ['Risk seen', 'Your order', 'Ship answered', 'Largest change', 'Collision']);
  // The card shows her score out of 100 and its parts; the dialog the mean and the guide line.
  assert.equal(debrief.rows[0].score.total, 0);
  assert.equal(debrief.score, '0 / 100');
  assert.equal(debrief.band, 'poor');
  assert.equal(debrief.parts, debrief.rows[0].score.parts.length);
  assert.ok(debrief.parts > 0);
  assert.match(debrief.scoreLine ?? '', /^Mean score \d+ over \d+ encounters? · lowest 0$/);
  assert.equal(debrief.guide, true);
  await page.evaluate(() => __COLREG__.voyage.start({ scenario: 'strait', ship: 'container', visibility: 'fog', seed: 5 }));
  assert.equal(await page.evaluate(() => __COLREG__.voyage.settings.visibility), 'fog');
  await page.waitForFunction(() => [...document.querySelectorAll('.voy-alert')].some((alert) => /Rule (6|19)/.test(alert.textContent)));
  // Fog hides the stars and greys out the sky.
  assert.deepEqual(await page.evaluate(() => [__COLREG__.scene.haze, __COLREG__.scene.starOpacity]), [1, 0]);
  // At night in the harbour, lit lights are laid on the water as reflections.
  await page.evaluate(() => __COLREG__.voyage.start({ scenario: 'harbour', ship: 'container', visibility: 'clear', seed: 2 }));
  const daylight = await page.evaluate(() => document.documentElement.dataset.daylight);
  if (daylight === 'day') await page.click('#btn-daylight');
  await page.waitForFunction(() => __COLREG__.scene.dayMix < 0.05 && __COLREG__.scene.waterLamps > 0, null, { timeout: 15000 });
  assert.equal(await page.evaluate(() => __COLREG__.scene.haze), 0);
  if (daylight === 'day') await page.click('#btn-daylight');
  // Dusk, for a view that asks for it: half-way between night and day, its glow on, no stars yet; the sun under, no light of its own.
  assert.deepEqual(await page.evaluate(async () => {
    const s = __COLREG__.scene, was = s.dayMix, { THREE } = s, lamp = s.scene.children.find((o) => o.isDirectionalLight);
    s.setDaylight('dusk', true);
    const dir = lamp.position.clone().normalize(), up = lamp.intensity, seen = [s.dayMix, s.dusk > 0.9, s.starOpacity];
    s.setSun(new THREE.Vector3(0.9, -0.05, 0.43).normalize(), 0);
    seen.push(up > 0.5, lamp.intensity, lamp.position.y < 0);
    s.setSun(dir, 1);
    s.setDaylight(was, true);
    return [...seen, s.dayMix === was];
  }), [0.5, true, 0, true, 0, true, true]);
  // Imazu drill: the case list, one case's ships, and a score on her debrief row.
  const drillUi = await page.evaluate(() => {
    document.querySelector('[data-voy-scenario="imazu"]').click();
    const field = document.getElementById('voy-drill-field'), select = document.getElementById('voy-drill');
    select.value = '13'; select.dispatchEvent(new Event('change'));
    return { hidden: field.hidden, options: select.options.length, label: select.options[12].textContent, setting: __COLREG__.voyage.settings.drill };
  });
  assert.deepEqual(drillUi, { hidden: false, options: 22, label: 'Case 13 · 3 ships: head-on, crossing from port ×2', setting: 13 });
  const drill = await page.evaluate(() => {
    const v = __COLREG__.voyage;
    const s = v.start({ scenario: 'imazu', drill: 2, ship: 'container', visibility: 'clear', seed: 4 });
    const ships = s.traffic.ships.length;
    v.advance(600);
    s.own.helm = 20;
    for (let i = 0; i < 300 && s.own.heading < 50; i++) v.advance(1);
    s.own.helm = 0;
    v.advance(1500);
    return {
      ships, label: s.label, result: s.result?.kind ?? null, mean: v.score().mean,
      rows: v.encounters().map((r) => ({ basis: r.score.basis, total: r.score.total, close: r.closePass }))
    };
  });
  assert.equal(drill.ships, 1);
  assert.match(drill.label, /^Imazu drill · case 2 · /);
  assert.notEqual(drill.result, 'collision');
  assert.equal(drill.rows.length, 1);
  assert.deepEqual(drill.rows[0], { basis: 'giveway', total: 100, close: false });
  assert.equal(drill.mean, 100);
  await page.evaluate(() => document.querySelector('[data-voy-scenario="strait"]').click());   // saved setup back to the strait
  await page.evaluate(() => __COLREG__.voyage.start({ scenario: 'strait', ship: 'container', visibility: 'fog', seed: 5 }));
  await page.reload(); await ready(page);
  assert.equal(await page.evaluate(() => [document.documentElement.dataset.mode, __COLREG__.voyage.settings.scenario]).then((v) => v.join()), 'voyage,strait');
  await page.waitForFunction(() => __COLREG__.voyage.session && !document.getElementById('voy-hud').hidden);
  await page.click('#tab-learn');
  assert.equal(await page.evaluate(() => [__COLREG__.scene.vesselAnchor.visible, document.getElementById('voy-hud').hidden].join()), 'true,true');
  console.log('PASS: simulation session, conning controls, steering gear lag, rule assessment, views, radar, fog alerts and haze, night reflections, persistence');

  // A view that changes size is drawn again in that same frame, not black until the next one.
  const lit = await page.evaluate(() => new Promise((done) => {
    const canvas = [...document.querySelectorAll('canvas')].find((c) => c.getContext('webgl2')), host = canvas.parentElement;
    let calls = 0;
    const seen = new ResizeObserver(() => {
      if (!calls++) { requestAnimationFrame(() => { host.style.width = `${host.clientWidth - 40}px`; }); return; }
      const copy = Object.assign(document.createElement('canvas'), { width: 40, height: 40 }).getContext('2d');
      copy.drawImage(canvas, 0, 0, 40, 40);
      seen.disconnect();
      host.style.width = '';
      done(copy.getImageData(0, 0, 40, 40).data.filter((v, i) => i % 4 < 3 && v > 8).length);
    });
    seen.observe(host);
  }));
  assert.ok(lit > 400, `the resized view is blank in its first frame (${lit} lit values)`);
  console.log('PASS: a resized view has no black frame');

  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const mode of ['learn', 'quiz', 'simulator', 'voyage']) {
      await page.click(`#tab-${mode}`);
      const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
      if (!fits) {
        console.log(await page.evaluate(() => [...document.querySelectorAll('body *')].map((element) => ({
          tag: element.tagName, id: element.id, class: element.className, right: element.getBoundingClientRect().right
        })).filter((element) => element.right > innerWidth + 1).slice(0, 15)));
        await mkdir(resolve(root, 'test-results'), { recursive: true });
        await page.screenshot({ path: resolve(root, 'test-results/overflow.png'), fullPage: true });
      }
      assert.ok(fits, `${mode} overflows at ${width}`);
      assert.ok(await page.evaluate(() => {
        const header = document.querySelector('.topbar').getBoundingClientRect();
        return [...document.querySelector('.topbar').children].every((child) => {
          const bounds = child.getBoundingClientRect();
          return bounds.top >= header.top && bounds.bottom <= header.bottom;
        });
      }), `header controls are clipped at ${width}`);
    }
  }
  await mkdir(resolve(root, 'test-results'), { recursive: true });
  await page.screenshot({ path: resolve(root, 'test-results/mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: resolve(root, 'test-results/desktop.png'), fullPage: true });
  console.log('PASS: all modes at 1440, 768, and 390 pixels');

  // The running worker must serve its installed snapshot even after a new install.
  revision = `${SHIPPED}-next`;
  await page.evaluate(async () => { const reg = await navigator.serviceWorker.getRegistration(); await reg.update(); });
  await page.waitForFunction(async () => Boolean((await navigator.serviceWorker.getRegistration()).waiting));
  await page.waitForFunction(() => [...document.querySelectorAll('.toast__action')].some((button) => button.textContent === 'Reload'));
  assert.equal(await page.evaluate(async () => {
    const channel = new MessageChannel();
    const status = new Promise((done) => { channel.port1.onmessage = (event) => done(event.data.appVersion); });
    navigator.serviceWorker.controller.postMessage({ type: 'GET_STATUS' }, [channel.port2]); return status;
  }), SHIPPED);
  // The click waits for the reload it starts, so it gets the navigation timeout too.
  await Promise.all([
    page.waitForEvent('load', { timeout: 90_000 }),
    page.getByRole('button', { name: 'Reload', exact: true }).click({ timeout: 90_000 })
  ]);
  await ready(page);
  assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).waiting), null);
  console.log('PASS: real service-worker update waits for explicit Reload');

  await context.setOffline(true);
  await page.goto(`${base}?mode=quiz`); await ready(page);
  assert.equal(await page.locator('#quiz-answers .answer').count(), 4);
  assert.equal(await page.evaluate(() => __COLREG__.scene.pending), false);
  await page.click('#tab-simulator'); await page.click('[data-sim-preset="overtaking"]');
  assert.equal(await page.locator('#sim-rule').textContent(), 'Rule 13(a)');
  console.log('PASS: fully offline reload, 3D, quiz, and encounters');
  await context.close();

  const fallback = await browser.newContext();
  const fallbackPage = await fallback.newPage();
  fallbackPage.on('pageerror', (error) => errors.push(error.message));
  await fallbackPage.addInitScript(() => {
    localStorage.setItem('colreg3d:prefs', '{"mode":"broken","shapes":"false"}');
    localStorage.setItem('colreg3d:quiz', '{"perRule":null,"best":"broken"}');
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type.startsWith('webgl') ? null : original.call(this, type, ...args);
    };
  });
  await fallbackPage.goto(base); await ready(fallbackPage);
  assert.equal(await fallbackPage.evaluate(() => __COLREG__.scene.failed), true);
  assert.equal(await fallbackPage.locator('.catalogue__item').count(), 33);
  await fallbackPage.click('#tab-quiz');
  assert.equal(await fallbackPage.evaluate(() => __COLREG__.quiz.mode), 'B');
  assert.equal(await fallbackPage.locator('[data-quiz-mode="A"]').isDisabled(), true);
  await fallbackPage.click('#tab-simulator'); await fallbackPage.click('[data-sim-preset="headon"]');
  assert.equal(await fallbackPage.locator('#sim-rule').textContent(), 'Rule 14(a)');
  await fallbackPage.click('#tab-voyage');
  assert.equal(await fallbackPage.locator('#voy-start').isDisabled(), true);
  assert.match(await fallbackPage.locator('#voy-brief').textContent(), /needs the 3D view/);
  console.log('PASS: WebGL failure and corrupted persistence preserve catalogue, text quizzes, and simulator');
  await fallback.close();
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  console.log('Browser checks passed: zero uncaught errors or third-party requests.');
} finally {
  await browser.close(); await new Promise((done) => server.close(done));
}
