import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const C = require('../photo-copy.js');
const root = new URL('..', import.meta.url);
const read = name => fs.readFileSync(new URL(name, root), 'utf8');

function photo(id, extra) {
  return Object.assign({ id: id, cover: false }, extra);
}

test('cover moves first and the other photos keep their order', () => {
  const input = [photo('a'), photo('b', { cover: true }), photo('c'), photo('d', { cover: true })];
  const ordered = C.orderPhotos(input);
  assert.deepEqual(ordered.map(p => p.id), ['b', 'd', 'a', 'c']);
  assert.deepEqual(input.map(p => p.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(C.orderPhotos([photo('a'), photo('b')]).map(p => p.id), ['a', 'b']);
  assert.deepEqual(C.orderPhotos([]), []);
  assert.deepEqual(C.orderPhotos(null), []);
});

test('description text is the trimmed room notes', () => {
  assert.equal(C.descriptionText({ notes: '  ใกล้ BTS  ' }), 'ใกล้ BTS');
  assert.equal(C.descriptionText({ notes: '   ' }), '');
  assert.equal(C.descriptionText({}), '');
  assert.equal(C.descriptionText(null), '');
});

test('share of every file is photos only, even when notes exist and canShare would accept text', () => {
  const described = { count: 8, canShareFiles: true, canShareWithText: true, description: 'รายละเอียดห้อง ใกล้ BTS', sharePhase: 'untried', roomId: 'u1' };
  const withNotes = C.selectPhotoCopy(described);
  assert.deepEqual(withNotes, { action: 'share', includeText: false, text: '' });
  assert.equal(JSON.stringify(withNotes).includes('รายละเอียด'), false);
  assert.equal(JSON.stringify(withNotes).includes('BTS'), false);
  const filesOnly = C.selectPhotoCopy({ count: 8, canShareFiles: true, canShareWithText: false, description: 'รายละเอียด', sharePhase: 'untried', roomId: 'u1' });
  assert.deepEqual(filesOnly, { action: 'share', includeText: false, text: '' });
  const noNotes = C.selectPhotoCopy({ count: 3, canShareFiles: true, canShareWithText: true, description: '', sharePhase: 'untried', roomId: 'u1' });
  assert.deepEqual(noNotes, { action: 'share', includeText: false, text: '' });
});

test('the copy button only shares: a failed or missing share never downloads, and cancel says ยกเลิก', () => {
  const base = { count: 8, description: 'โน้ต รายละเอียดห้อง' };
  const missing = C.selectPhotoCopy(Object.assign({}, base, { canShareFiles: false, sharePhase: 'untried' }));
  assert.equal(missing.action, 'unsupported');
  assert.equal(missing.includeText, false);
  assert.equal(missing.text, '');
  assert.equal(missing.toast, 'เครื่องนี้แชร์รูปไม่ได้');
  assert.equal(JSON.stringify(missing).includes('โน้ต'), false);
  const failed = C.selectPhotoCopy(Object.assign({}, base, { canShareFiles: true, sharePhase: 'failed' }));
  assert.equal(failed.action, 'retry');
  assert.equal(failed.toast, 'แชร์รูปไม่สำเร็จ ลองกดอีกครั้ง');
  assert.equal(C.selectPhotoCopy(Object.assign({}, base, { canShareFiles: true, sharePhase: 'in-progress' })).action, 'none');
  const denied = C.selectPhotoCopy(Object.assign({}, base, { canShareFiles: true, sharePhase: 'not-allowed' }));
  assert.equal(denied.action, 'retry');
  assert.equal(denied.toast, C.PRESS_AGAIN_TOAST);
  assert.equal(JSON.stringify(denied).includes('โน้ต'), false);
  const cancel = C.selectPhotoCopy(Object.assign({}, base, { canShareFiles: true, sharePhase: 'abort' }));
  assert.equal(cancel.action, 'cancel');
  assert.equal(cancel.toast, 'ยกเลิก');
  assert.equal(C.selectPhotoCopy({ count: 0, canShareFiles: true }).action, 'none');
});

test('an AbortError that comes back at once is a failed share, a slow one is a real cancel', () => {
  assert.equal(C.classifyShareError('AbortError', 80), 'failed');
  assert.equal(C.classifyShareError('AbortError', C.QUICK_ABORT_MS - 1), 'failed');
  assert.equal(C.classifyShareError('AbortError', C.QUICK_ABORT_MS), 'abort');
  assert.equal(C.classifyShareError('AbortError', 4000), 'abort');
  assert.equal(C.classifyShareError('NotAllowedError', 50), 'not-allowed');
  assert.equal(C.classifyShareError('InvalidStateError', 50), 'in-progress');
  assert.equal(C.classifyShareError('TypeError', 50), 'failed');
  assert.equal(C.classifyShareError(undefined, 50), 'failed');
  assert.equal(C.selectPhotoCopy({ count: 8, canShareFiles: true, sharePhase: C.classifyShareError('AbortError', 3000) }).toast, 'ยกเลิก');
  assert.equal(C.selectPhotoCopy({ count: 8, canShareFiles: true, sharePhase: C.classifyShareError('AbortError', 100) }).action, 'retry');
  assert.equal(C.selectPhotoCopy({ count: 8, canShareFiles: true, sharePhase: C.classifyShareError('AbortError', 100) }).toast, 'แชร์รูปไม่สำเร็จ ลองกดอีกครั้ง');
});

test('large share copies are shrunk to a 1600px long edge, small ones are left alone', () => {
  assert.equal(C.SHARE_MAX_EDGE, 1600);
  assert.equal(C.SHARE_JPEG_QUALITY, 0.85);
  assert.equal(C.needsShareShrink(1200, 900, 300000), false);
  assert.equal(C.needsShareShrink(4032, 3024, 3000000), true);
  assert.equal(C.needsShareShrink(1500, 1000, C.SHARE_MAX_BYTES + 1), true);
  assert.deepEqual(C.shareShrinkSize(4032, 3024), { width: 1600, height: 1200 });
  assert.deepEqual(C.shareShrinkSize(3024, 4032), { width: 1200, height: 1600 });
  assert.deepEqual(C.shareShrinkSize(1500, 1000), { width: 1500, height: 1000 });
});

test('file name, extension and MIME type agree with the real image type', () => {
  assert.equal(C.shareFileType('image/webp'), 'image/webp');
  assert.equal(C.shareFileType('image/png'), 'image/png');
  assert.equal(C.shareFileType(''), 'image/jpeg');
  assert.equal(C.shareFileType('application/octet-stream'), 'image/jpeg');
  assert.equal(C.photoFileName('Nia', '304', 0, 'image/webp'), 'Nia_304_1.webp');
  assert.equal(C.photoFileName('Nia', '304', 1, 'image/png'), 'Nia_304_2.png');
  assert.equal(C.photoFileName('Nia', '304', 2, 'image/jpeg'), 'Nia_304_3.jpg');
  assert.equal(C.photoFileName('Nia', '304', 3), 'Nia_304_4.jpg');
});

test('photo file names are sanitized jpeg names in storage order', () => {
  assert.equal(C.photoFileName('Ideo Q', '12A', 0), 'Ideo_Q_12A_1.jpg');
  assert.equal(C.photoFileName('a/b', 'c\\d', 2), 'ab_cd_3.jpg');
  assert.equal(C.photoFileName('', '', 0), 'photo_1.jpg');
  const input = [photo('a', { order: 3 }), photo('b', { order: 1 }), photo('c', { order: 2 })];
  assert.deepEqual(C.sortByOrder(input).map(p => p.id), ['b', 'c', 'a']);
  assert.deepEqual(input.map(p => p.id), ['a', 'b', 'c']);
});

test('the click shares prepared files without awaiting a network fetch', () => {
  const html = read('index.html');
  const fn = html.slice(html.indexOf('function copyAndSharePhotos'), html.indexOf('function copy('));
  assert.equal(fn.includes('await'), false);
  assert.equal(fn.includes('getUnitPhotos'), false);
  assert.equal(fn.includes('fullBlobOf'), false);
  assert.match(fn, /const files = preparedShareFiles\(unitId\)/);
  assert.match(fn, /sharePreparedNow\(files\)/);
  const share = html.slice(html.indexOf('function sharePreparedNow'), html.indexOf('function copyAndSharePhotos'));
  assert.equal(share.includes('await'), false);
  assert.equal(share.includes('getUnitPhotos'), false);
  assert.equal(share.includes('fullBlobOf'), false);
  assert.match(share, /navigator\.canShare && navigator\.canShare\(\{ files: files \}\)/);
  assert.match(share, /navigator\.share\(\{ files: files \}\)/);
  assert.equal(share.includes('text:'), false);
  assert.equal(share.includes('title:'), false);
  assert.match(share, /แชร์รูปแล้ว/);
  assert.match(share, /PC\.classifyShareError\(e && e\.name, Date\.now\(\) - startedAt\)/);
  assert.match(share, /next\.action === 'none'\) return/);
  assert.equal(share.includes('downloadAllPhotos'), false);
  assert.equal(share.includes('download'), false);
  assert.match(share, /plan\.action === 'unsupported'/);
  const prep = html.slice(html.indexOf('async function shrinkShareBlob'), html.indexOf('async function filesForPhotos'));
  assert.match(prep, /createImageBitmap\(blob\)/);
  assert.match(prep, /canvas\.toBlob\(res, 'image\/jpeg', PC\.SHARE_JPEG_QUALITY\)/);
  const files = html.slice(html.indexOf('async function filesForPhotos'), html.indexOf('function downloadAllPhotos'));
  assert.match(files, /const out = await shrinkShareBlob\(blob\)/);
  assert.equal(fs.readFileSync(new URL('photo-copy.js', root), 'utf8').includes("action: 'download'"), false);
  assert.match(share, /PC\.photoFileName|classifyShareError/);
  assert.match(fn, /กดคัดลอกรูปภาพอีกครั้ง/);
  const download = html.slice(html.indexOf('function downloadAllPhotos'), html.indexOf('function dropRoomShare'));
  assert.match(download, /a\.download = files\[i\]\.name/);
  assert.match(download, /a\.click\(\)/);
  assert.match(download, /URL\.revokeObjectURL/);
  assert.match(download, /pagehide/);
  assert.equal(download.includes('setTimeout'), false);
  assert.match(html, /const allLocal = photos\.length && photos\.every/);
  assert.match(html, /PC\.shareFileType\(out\.type\)/);
  assert.match(html, /mode: 'cors', credentials: 'omit'/);
  const open = html.slice(html.indexOf('function openDetailView'), html.indexOf('function closeDetailView'));
  assert.match(open, /prepareRoomShareFiles\(unitId\)/);
  assert.match(html, /onpointerdown="prepareRoomShareFiles/);
  const quick = html.slice(html.indexOf('function quickCopy'), html.indexOf('const roomShareReady'));
  assert.match(quick, /คัดลอกรายละเอียดแล้ว/);
  assert.match(quick, /copy\(text\)/);
  assert.match(html, />คัดข้อความ</);
  assert.match(html, /คัดลอกรูปภาพ \(\$\{pic\}\)/);
  assert.match(html, /class="dv-btn bg-brick-50 text-brick-700"/);
  assert.match(html, /#c2552d/);
  assert.match(html, /photo-copy\.js\?v=7/);
  assert.match(html, /const APP_VERSION = '9\.57'/);
  assert.match(read('sw.js'), /photo-copy\.js/);
  assert.match(read('sw.js'), /const VERSION = 'v97'/);
  const features = read('features.js');
  assert.match(features, /v9\.28: cloudLink's sig does not match/);
  assert.match(features, /async function bgShareUpdate/);
});

test('the main script parses, so photo prefetch cannot blank the home screen', () => {
  const html = read('index.html');
  const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  const main = blocks.find(src => src.includes('function render('));
  assert.ok(main, 'main app script');
  new Function(main);
  new Function(read('photo-copy.js'));
  const prep = main.slice(main.indexOf('function prepareRoomShareFiles'), main.indexOf('async function copyAndSharePhotos'));
  assert.equal((prep.match(/const hit =/g) || []).length, 1);
  assert.equal(main.includes('photoCopyCursor'), false);
  assert.equal(main.includes('clipboard.write(['), false);
});

test('service worker keeps the last good copy when Pages answers 200 with an empty body', () => {
  const sw = read('sw.js');
  assert.ok(sw.includes("res.headers.get('content-length') === '0'"));
  const guard = sw.slice(sw.indexOf("content-length') === '0'"), sw.indexOf("if (res.ok && !url.pathname.includes('/restore/'))"));
  assert.ok(guard.includes('caches.match(req, { ignoreSearch: true })'));
  assert.equal(guard.includes('.put('), false);
});
