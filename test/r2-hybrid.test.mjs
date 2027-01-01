import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const S = require('../photo-safety.js');
const C = require('../catalog-covers.js');
const RS = require('../room-summary.js');

const SB_PUB = 'https://ekpavjlebbclapjdupwf.supabase.co/storage/v1/object/public/room-photos/abcd12/p-p1_0.jpg';
const R2_PUB = 'https://max-agent-photos.max-agent-kmc.workers.dev/r/abcd12/p-p1_0.jpg';
const R2_PRIV = 'https://max-agent-photos.max-agent-kmc.workers.dev/u/051c9fdb-a563-4b3c-8a33-2e3661d7b4cc/p1_0.jpg';

test('photo-safety recognizes both Supabase room-photos and R2 public r/ URLs', () => {
  assert.equal(S.isPublicRoomPhoto(SB_PUB), true);
  assert.equal(S.isPublicRoomPhoto(R2_PUB), true);
  assert.equal(S.isPublicRoomPhoto(R2_PRIV), false);
  assert.equal(S.isPublicRoomPhoto('https://evil.example/r/abcd12/p-p1_0.jpg'), false);
  assert.equal(S.isPublicRoomPhoto(''), false);
  assert.equal(S.isR2Photo(R2_PUB), true);
  assert.equal(S.isR2Photo(R2_PRIV), true);
  assert.equal(S.isR2Photo(SB_PUB), false);
});

test('catalog-covers parses both Supabase and R2 public covers', () => {
  const sb = C.parseCover(SB_PUB);
  assert.equal(sb.id, 'abcd12');
  assert.equal(sb.isR2, false);
  assert.equal(sb.thumb, SB_PUB.replace('.jpg', '-t.jpg'));

  const r2 = C.parseCover(R2_PUB);
  assert.equal(r2.id, 'abcd12');
  assert.equal(r2.isR2, true);
  assert.equal(r2.thumb, R2_PUB.replace('.jpg', '-t.jpg'));

  assert.equal(C.parseCover('https://evil.example/r/abcd12/p-p1_0.jpg'), null);
});

test('room-summary supports Supabase public, R2 public, and R2 private covers', () => {
  const r2Pub = RS.coverSpec({ id: 'u1', cover_url: R2_PUB, photo_n: 5 });
  assert.equal(r2Pub.thumb, R2_PUB.replace('.jpg', '-t.jpg'));
  assert.equal(r2Pub.full, R2_PUB);
  assert.equal(r2Pub.privateId, '');

  const r2Priv = RS.coverSpec({ id: 'u2', cover_url: R2_PRIV, cover_tsz: 15000, photo_n: 3 });
  assert.equal(r2Priv.thumb, R2_PRIV.replace('.jpg', '_t.jpg'));
  assert.equal(r2Priv.full, R2_PRIV);
  assert.equal(r2Priv.privateId, '');
});

test('geo.js renders cards for both Supabase and R2 covers and rejects unknown hosts', () => {
  const sandbox = { window: {}, document: { documentElement: {}, addEventListener: () => {}, createElement: () => ({}), head: { appendChild: () => {} } }, location: { search: '' }, localStorage: { getItem: () => null }, URLSearchParams };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('catalog-covers.js'), sandbox);
  vm.runInContext(read('geo.js'), sandbox);
  const okR2 = sandbox.MAXGEO.card({ p: 'Kawa Haus', cover: R2_PUB, rent: 20000, n: 4, t: '1 Bed', sz: 34 }, 'r/abcd12/', 'rent');
  const okSb = sandbox.MAXGEO.card({ p: 'Kawa Haus', cover: SB_PUB, rent: 20000, n: 4, t: '1 Bed', sz: 34 }, 'r/abcd12/', 'rent');
  const bad = sandbox.MAXGEO.card({ p: 'Kawa Haus', cover: 'https://evil.example/r/abcd12/a.jpg', rent: 20000, n: 4, t: '1 Bed', sz: 34 }, 'r/abcd12/', 'rent');
  assert.match(okR2, /max-agent-photos\.max-agent-kmc\.workers\.dev\/r\/abcd12\/p-p1_0-t\.jpg/);
  assert.match(okSb, /max-agent-photos\.max-agent-kmc\.workers\.dev\/r\/abcd12\/p-p1_0-t\.jpg/); // v9.63: legacy Supabase cover loads from R2
  assert.doesNotMatch(bad, /evil\.example/);
});

test('CSP on room.html and agent.html allows the R2 Worker origin', () => {
  for (const page of ['room.html', 'agent.html']) {
    const html = read(page);
    const imgSrc = (html.match(/img-src [^;"]+/) || [''])[0];
    const connSrc = (html.match(/connect-src [^;"]+/) || [''])[0];
    assert.match(imgSrc, /https:\/\/max-agent-photos\.max-agent-kmc\.workers\.dev/);
    assert.match(connSrc, /https:\/\/max-agent-photos\.max-agent-kmc\.workers\.dev/);
  }
});

test('version 9.65 and sw v104 are consistent and share-room allows R2 URLs', () => {
  assert.match(read('index.html'), /const APP_VERSION = '9\.65'/);
  assert.match(read('sw.js'), /const VERSION = 'v104'/);
  const sr = read('supabase/functions/share-room/index.ts');
  assert.match(sr, /https:\/\/max-agent-photos\.max-agent-kmc\.workers\.dev\/r\//);
  assert.match(sr, /body\.storage === "r2"/);
});
