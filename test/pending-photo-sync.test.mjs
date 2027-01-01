import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
const read = f => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('v9.68 / sw v107', () => {
  assert.match(read('index.html'), /const APP_VERSION = '9\.68'/);
  assert.match(read('sw.js'), /const VERSION = 'v107'/);
  assert.match(read('index.html'), /sync\.js\?v=64/);
});

test('pending photo writes from an earlier session are kept and checked against the cloud', () => {
  const s = read('sync.js');
  assert.match(s, /if \(localIds\.includes\(k\.slice\(6\)\)\) \{ d\.carried = true; continue; \}/);
  assert.match(s, /async function checkCarriedPhotos/);
  assert.match(s, /if \(!c\) \{ console\.warn\('sync: retrying a photo that never reached the cloud'/);
  assert.match(s, /if \(!c\.deleted && \(Number\(c\.rev\) \|\| 0\) < \(Number\(d\.rev\) \|\| 0\)\) continue;/);
  assert.match(s, /async function findUnsyncedLocalPhotos/);
  assert.match(s, /p\.full && !p\.cloud/);
});

test('a push never deletes the cloud full file and never zeroes a known fsz', () => {
  const s = read('sync.js');
  assert.doesNotMatch(s, /await r2Del\(r2Key\(id\)\); \}\n    if \(p\.thumb\)/);
  assert.match(s, /if \(localP && !localP\.full && cm && Number\(cm\.fsz\) > 0\) safe\.fsz = Number\(cm\.fsz\);/);
});

test('offline banner is re-checked and a false offline does not stop sync when the server answers', () => {
  assert.match(read('sync.js'), /if \(!navigator\.onLine && !\(await probeOnline\(\)\)\) return setStatus\('offline'\);/);
  assert.match(read('index.html'), /visibilitychange', \(\) => \{ if \(document\.visibilityState !== 'hidden'\) updateOnlineStatus\(\); \}/);
});
