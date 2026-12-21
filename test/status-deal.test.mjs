import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const SD = require('../status-deal.js');
const read = n => fs.readFileSync(new URL('../' + n, import.meta.url), 'utf8');

test('end date = start + term minus one day, month ends clamped', () => {
  assert.equal(SD.endDateFor('2026-12-15', 12), '2027-12-14');
  assert.equal(SD.endDateFor('2027-01-01', 12), '2027-12-31');
  assert.equal(SD.endDateFor('2026-12-15', 6), '2027-06-14');
  assert.equal(SD.endDateFor('2026-08-31', 6), '2027-02-27');
  assert.equal(SD.endDateFor('2026-12-15', 24), '2028-12-14');
  assert.equal(SD.endDateFor('', 12), '');
});

test('status chips open the picker; popup has skip and commission; reserved writes reservedAt + start, never end', () => {
  const js = read('status-deal.js');
  assert.match(js, /window\.cycleStatus = function \(id\) \{ openPicker\(id\); \}/);
  assert.match(js, /window\.dvCycleStatus = function/);
  for (const s of ['ว่าง', 'จอง', 'รอตรวจ', 'มีผู้เช่า', 'วันที่จอง', 'วันที่จะเข้าอยู่', 'เริ่มสัญญา', 'สิ้นสุด', '6 เดือน', '1 ปี', '2 ปี', 'ฉันปิดเอง', 'คนอื่นปิด (co-agent)', 'ข้ามไปก่อน', 'จำนวนค่าคอม']) assert.ok(js.includes(s), s);
  const res = js.slice(js.indexOf("if (s === 'RESERVED') {\n      var b"), js.indexOf("} else if (s === 'OCCUPIED') {\n      var a"));
  assert.match(res, /u\.reservedAt = b/);
  assert.match(res, /u\.start = mi/);
  assert.equal(res.includes('u.end'), false);
  assert.match(js, /localStorage\.setItem\(COMM_KEY/);
  assert.match(js, /font-size:17px !important/);
  const html = read('index.html');
  assert.match(html, /status-deal\.js\?v=1/);
  assert.match(html, /features\.js\?v=58/);
  assert.match(read('sw.js'), /'status-deal\.js'/);
  assert.match(read('features.js'), /if \(window\.__sdSkipComm\) \{ snap\[u\.id\] = u\.status; return; \}/);
});
