import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('MAX_IMG_GUARD short-circuits legacy Supabase after 3 failures, never blocks R2/blob, and resets on online', () => {
  const html = read('index.html');
  const start = html.indexOf('const MAX_IMG_GUARD = (function () {');
  const end = html.indexOf('window.MAX_IMG_GUARD = MAX_IMG_GUARD;');
  assert.ok(start > 0 && end > start, 'MAX_IMG_GUARD block present');
  const listeners = {};
  const sandbox = {
    window: {},
    document: { createElement: () => ({ className: '', innerHTML: '' }) },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(html.slice(start, end + 'window.MAX_IMG_GUARD = MAX_IMG_GUARD;'.length), sandbox);
  const G = sandbox.MAX_IMG_GUARD;

  const sb1 = 'https://ekpavjlebbclapjdupwf.supabase.co/storage/v1/object/public/room-photos/a/1.jpg';
  const sb2 = 'https://ekpavjlebbclapjdupwf.supabase.co/storage/v1/object/public/room-photos/a/2.jpg';
  const sb3 = 'https://ekpavjlebbclapjdupwf.supabase.co/storage/v1/object/public/room-photos/a/3.jpg';
  const sb4 = 'https://ekpavjlebbclapjdupwf.supabase.co/storage/v1/object/public/room-photos/a/4.jpg';
  const r2 = 'https://max-agent-photos.max-agent-kmc.workers.dev/u/owner/p1.jpg';
  const blob = 'blob:https://banditkmc23-ai.github.io/1234';

  assert.equal(G.isLegacyBlocked(sb1), false);
  G.noteFailed(sb1);
  G.noteFailed(sb2);
  G.noteFailed(sb3);
  assert.equal(G.isLegacyBlocked(sb4), true, 'circuit-breaker blocks further legacy Supabase URLs');
  assert.equal(G.isLegacyBlocked(r2), false, 'R2 URLs are never blocked');
  assert.equal(G.isLegacyBlocked(blob), false, 'local blob URLs are never blocked');

  listeners.online();
  assert.equal(G.isLegacyBlocked(sb4), false, 'resets cleanly on online event');
});

test('v9.62 dashboard stability wiring: lazy IntersectionObserver, blob revocation, price debounce, sync wake dedup', () => {
  const html = read('index.html');
  assert.ok(html.includes("const APP_VERSION = '9.62'"));
  assert.ok(html.includes('function observeMiniCardPhotos(list)'));
  assert.ok(html.includes('function clearMiniPhotoCache()'));
  assert.ok(html.includes('function clearDvBlobUrls()'));
  assert.ok(html.includes('loading="lazy" decoding="async"'));
  assert.ok(html.includes('priceDebounce = setTimeout'));

  const sync = read('sync.js');
  assert.ok(sync.includes('let lastWakeAt = 0;'));
  assert.ok(sync.includes('เชื่อมต่อช้า ระบบจะลองใหม่อัตโนมัติ'));

  const cf = read('cf-client.js');
  assert.ok(cf.includes('navigator.onLine === false'));

  const sw = read('sw.js');
  assert.ok(sw.includes("const VERSION = 'v101'"));
});
