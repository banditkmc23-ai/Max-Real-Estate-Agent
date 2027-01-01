// WebKit, iPhone profile. All external requests are mocked.
// Usage: node test/offline-banner.e2e.mjs
import assert from 'node:assert/strict';
import http from 'http'; import fs from 'fs'; import path from 'path'; import { createRequire } from 'module'; import { fileURLToPath } from 'url';
const pw = createRequire(process.env.PLAYWRIGHT_PKG || '/workspace/qa-tools/package.json')('playwright');
const root = process.env.ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.js':'text/javascript', '.html':'text/html', '.css':'text/css', '.json':'application/json', '.png':'image/png', '.webp':'image/webp', '.svg':'image/svg+xml' };
const srv = http.createServer((q,r) => { let p = decodeURIComponent(q.url.split('?')[0]); if (p === '/') p = '/index.html'; fs.readFile(path.join(root,p), (e,d) => { if (e) { r.writeHead(404); return r.end(); } r.setHeader('content-type', MIME[path.extname(p)] || 'application/octet-stream'); r.end(d); }); });
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + srv.address().port;
let health = 'ok', probes = 0;
const browser = await pw.webkit.launch();
try {
  const ctx = await browser.newContext({ ...pw.devices['iPhone 13'], serviceWorkers:'block' });
  await ctx.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === base) return route.continue();
    const headers = { 'access-control-allow-origin':'*' };
    if (url.pathname === '/health') {
      probes++;
      if (health === 'fail') return route.abort('failed');
      return route.fulfill({ status:200, contentType:'application/json', headers, body:'{"ok":true}' });
    }
    return route.fulfill({ status:200, contentType:'application/json', headers, body:'[]' });
  });
  await ctx.addInitScript(() => {
    window.__onLine = false;
    Object.defineProperty(Navigator.prototype, 'onLine', { configurable:true, get() { return window.__onLine; } });
    const realNow = Date.now.bind(Date); window.__skew = 0;
    Date.now = () => realNow() + window.__skew;
    window.__bannerShows = 0;
    document.addEventListener('DOMContentLoaded', () => {
      const b = document.getElementById('offlineBanner');
      new MutationObserver(ms => { for (const m of ms) { if (b.classList.contains('show') && !(m.oldValue || '').split(/\s+/).includes('show')) window.__bannerShows++; } }).observe(b, { attributes:true, attributeFilter:['class'], attributeOldValue:true });
    });
  });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.goto(base + '/index.html', { waitUntil:'load' });
  await page.waitForTimeout(800);
  const shown = () => page.evaluate(() => document.getElementById('offlineBanner').classList.contains('show'));
  const fire = async () => {
    await page.evaluate(async () => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pageshow'));
      window.dispatchEvent(new Event('offline'));
      await window.probeServerOnline?.();
    });
    await page.waitForTimeout(200);
  };
  const expire = () => page.evaluate(() => { window.__skew += 16000; });
  assert.equal(await page.evaluate(() => navigator.onLine), false);
  assert.equal(await shown(), false, 'initial banner hidden when /health is reachable');
  const initial = probes;
  await fire(); await expire(); await fire();
  assert.equal(await shown(), false, 'banner hidden after focus/visibility events');
  assert.equal(await page.evaluate(() => window.__bannerShows), 0, 'banner never flashed');
  const reachableProbes = probes;
  assert.ok(reachableProbes <= initial + 1, 'burst of events is throttled: ' + initial + ' -> ' + reachableProbes);

  health = 'fail'; await expire(); await fire();
  assert.equal(await shown(), true, 'banner shown when /health fails');
  await expire(); await fire();
  assert.equal(await shown(), true, 'banner stays shown while /health fails');

  health = 'ok'; await expire(); await fire();
  assert.equal(await shown(), false, 'banner hidden again when /health recovers');

  health = 'fail'; await expire(); await fire();
  assert.equal(await shown(), true);
  await page.evaluate(() => { window.__onLine = true; window.dispatchEvent(new Event('online')); });
  assert.equal(await shown(), false, 'online event hides banner');

  console.log(JSON.stringify({ version: await page.evaluate(() => APP_VERSION), initialProbes: initial, reachableProbes, totalProbes: probes, errors }));
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally { await browser.close(); srv.close(); }
