import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const source = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const scope = 'https://example.test/colreg3d/';

function worker() {
  const handlers = {};
  const stores = new Map();
  let skips = 0, fetches = 0;
  const url = (request) => new URL(typeof request === 'string' ? request : request.url, scope).href;
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const data = stores.get(name);
      return {
        async addAll(paths) { for (const path of paths) data.set(url(path), new Response(`cached ${path}`)); },
        async match(request) { return data.get(url(request))?.clone(); },
        async put(request, response) { data.set(url(request), response.clone()); }
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); }
  };
  runInNewContext(source, {
    URL, Response, AbortController, setTimeout, clearTimeout, caches,
    fetch: async () => { fetches++; return new Response('network'); },
    self: { registration: { scope }, location: { origin: 'https://example.test' },
      clients: { async claim() {} }, async skipWaiting() { skips++; },
      addEventListener(type, handler) { handlers[type] = handler; } }
  });
  const dispatch = async (type, extra = {}) => {
    const pending = [];
    let response;
    handlers[type]({ waitUntil: (task) => pending.push(task), respondWith: (task) => { response = task; }, ...extra });
    await Promise.all(pending);
    return response;
  };
  return { dispatch, stores, get skips() { return skips; }, get fetches() { return fetches; } };
}

test('worker preserves the active session until Reload explicitly activates an update', async () => {
  const app = worker();
  await app.dispatch('install'); assert.equal(app.skips, 0);
  await app.dispatch('message', { data: { type: 'SKIP_WAITING' } }); assert.equal(app.skips, 1);
});

test('version snapshot serves navigation and modules without background mutation', async () => {
  const app = worker(); await app.dispatch('install');
  const index = await app.dispatch('fetch', { request: { method: 'GET', mode: 'navigate', url: `${scope}?mode=quiz` } });
  assert.match(await index.text(), /cached/);
  const module = await app.dispatch('fetch', { request: { method: 'GET', url: `${scope}js/navigation.js` } });
  assert.match(await module.text(), /cached/); assert.equal(app.fetches, 0);
  assert.equal(await app.dispatch('fetch', { request: { method: 'GET', url: `${scope}unrelated.bin` } }), undefined);
});

test('activation cleans only this project and status checks actual required URLs', async () => {
  const app = worker(); await app.dispatch('install');
  const shell = [...app.stores.keys()].find((name) => name.includes('shell-'));
  const prefix = shell.slice(0, shell.indexOf('shell-'));
  app.stores.set(`${prefix}shell-old`, new Map());
  app.stores.set('colreg3d-other-project-shell-old', new Map());
  await app.dispatch('activate');
  assert.equal(app.stores.has(`${prefix}shell-old`), false);
  assert.equal(app.stores.has('colreg3d-other-project-shell-old'), true);
  let status;
  const report = async () => app.dispatch('message', { data: { type: 'GET_STATUS' }, ports: [{ postMessage(value) { status = value; } }] });
  await report(); assert.equal(status.complete, true);
  const data = app.stores.get(shell);
  data.delete(`${scope}js/navigation.js`); data.set(`${scope}unexpected.js`, new Response('unrelated'));
  await report(); assert.equal(status.complete, false);
  assert.equal(status.shellCached, status.shellExpected - 1);
  await app.dispatch('install'); await report(); assert.equal(status.complete, true);
});
