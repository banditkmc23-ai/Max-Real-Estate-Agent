/* MAX Agent v9.58 — status picker + deal popup (option 5 with commission).
   Tapping a room's status chip opens a picker (ว่าง / จอง / รอตรวจ / มีผู้เช่า) instead of cycling.
   จอง asks วันที่จอง + วันที่จะเข้าอยู่; มีผู้เช่า asks เริ่ม/สิ้นสุดสัญญา with 6 เดือน / 1 ปี / 2 ปี chips.
   Both ask ใครปิดดีล and the commission amount in the same popup, saved like the old commission prompt.
   ข้ามไปก่อน / closing the popup keeps the new status and saves nothing else. */
(function () {
  'use strict';
  var COMM_KEY = 'max_commissions_v1';
  var ORDER = ['AVAILABLE', 'RESERVED', 'PENDING', 'OCCUPIED'];
  var LABEL = { AVAILABLE: 'ว่าง', RESERVED: 'จอง', PENDING: 'รอตรวจ', OCCUPIED: 'มีผู้เช่า' };
  var DOT = { AVAILABLE: '#b85c38', RESERVED: '#0ea5e9', PENDING: '#a8a29e', OCCUPIED: '#f43f5e' };

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function isoOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function todayIso() { return isoOf(new Date()); }
  function parseIso(s) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '')); return m ? { y: +m[1], m: +m[2], d: +m[3] } : null; }
  /* start + months, minus one day (15 ธ.ค. + 1 ปี = 14 ธ.ค. ปีถัดไป). Month-end days are clamped. */
  function endDateFor(startIso, months) {
    var p = parseIso(startIso); months = Number(months) || 0;
    if (!p || months <= 0) return '';
    var total = (p.m - 1) + months, y = p.y + Math.floor(total / 12), m = total % 12;
    var last = new Date(y, m + 1, 0).getDate();
    var d = new Date(y, m, Math.min(p.d, last));
    d.setDate(d.getDate() - 1);
    return isoOf(d);
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function baht(n) { return '฿' + (Number(n) || 0).toLocaleString('en-US'); }
  function ymNow() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1); }

  var api = { endDateFor: endDateFor, todayIso: todayIso, ORDER: ORDER, LABEL: LABEL };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  window.MAX_STATUS_DEAL = api;

  var st = { id: null, from: '', to: '', term: 12, closer: '', mode: '' };

  function unitsList() { try { return typeof units !== 'undefined' ? units : []; } catch (e) { return []; } }
  function findUnit(id) { return unitsList().find(function (x) { return x && x.id === id; }); }
  function say(msg) { try { toast(msg); } catch (e) {} }
  function refreshUi(id) {
    try { render(); } catch (e) {}
    try { if (typeof detailUnitId !== 'undefined' && detailUnitId === id) { renderDetailView(); setTimeout(function () { try { loadDetailCover(id); } catch (e) {} }, 50); } } catch (e) {}
  }
  function roomName(u) { return (u.project || '') + (u.room ? ' · ห้อง ' + u.room : ''); }

  function ensureDom() {
    if (document.getElementById('sdOverlay')) return;
    var css = document.createElement('style');
    css.textContent = [
      '#sdOverlay{position:fixed;inset:0;background:rgba(28,25,23,.5);z-index:95;opacity:0;transition:opacity .2s;pointer-events:none}',
      '#sdOverlay.show{opacity:1;pointer-events:auto}',
      '#sdSheet{position:fixed;left:0;right:0;bottom:0;margin:0 auto;width:100%;max-width:560px;background:#fff;border-radius:26px 26px 0 0;z-index:96;padding:10px 18px max(22px,env(safe-area-inset-bottom));max-height:92vh;overflow-y:auto;-webkit-overflow-scrolling:touch;transform:translateY(105%);transition:transform .26s cubic-bezier(.2,.8,.2,1);box-shadow:0 -10px 40px rgba(0,0,0,.25)}',
      '#sdSheet.show{transform:translateY(0)}',
      '@media (min-width:1024px){#sdSheet{top:50%;bottom:auto;transform:translateY(-46%) scale(.98);opacity:0;border-radius:26px;max-width:460px}#sdSheet.show{transform:translateY(-50%) scale(1);opacity:1}}',
      '#sdSheet .sd-grab{width:40px;height:5px;border-radius:9px;background:#d6d3d1;margin:0 auto 14px}',
      '#sdSheet .sd-badge{display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:12px;padding:4px 10px;border-radius:99px;margin-bottom:8px}',
      '#sdSheet .sd-t{font-size:18px;font-weight:700;line-height:1.3;color:#1c1917}',
      '#sdSheet .sd-s{font-size:13px;color:#78716c;margin-top:3px}',
      '#sdSheet label.sd-f{display:block;font-size:12px;color:#78716c;margin-top:14px;min-width:0}',
      '#sdSheet .sd-in{display:block;margin-top:5px;width:100%;height:50px;border:1.5px solid #e7e2dc;border-radius:14px;background:#faf8f6;padding:0 14px;font-size:17px !important;color:#1c1917;outline:0;-webkit-appearance:none;appearance:none}',
      '#sdSheet .sd-in:focus{border-color:#c2552d;background:#fff;box-shadow:0 0 0 4px rgba(194,85,45,.12)}',
      '#sdSheet .sd-two{display:flex;gap:10px}#sdSheet .sd-two>label{flex:1}',
      '#sdSheet .sd-chips{display:flex;gap:8px;margin-top:6px}',
      '#sdSheet .sd-chip{flex:1;height:42px;border-radius:14px;background:#f5f1ed;color:#57534e;font-size:15px;font-weight:600;border:1.5px solid transparent}',
      '#sdSheet .sd-chip.on{background:#fff1ea;color:#b85c38;border-color:#c2552d}',
      '#sdSheet .sd-sum{background:#faf8f6;border-radius:14px;padding:10px 12px;margin-top:10px;font-size:13px;color:#57534e;display:flex;justify-content:space-between}',
      '#sdSheet .sd-hint{font-size:12.5px;color:#78716c;margin-top:8px}',
      '#sdSheet .sd-sec{margin-top:18px;padding-top:14px;border-top:1px solid #f0ebe6;font-size:13px;font-weight:700;color:#1c1917}',
      '#sdSheet .sd-opt{width:100%;display:flex;align-items:center;gap:12px;border:1.5px solid #e7e2dc;border-radius:16px;padding:10px 12px;margin-top:8px;text-align:left;background:#fff}',
      '#sdSheet .sd-opt.on{border-color:#c2552d;background:#fff8f4}',
      '#sdSheet .sd-opt .ic{width:36px;height:36px;border-radius:12px;background:#fff1ea;display:flex;align-items:center;justify-content:center;font-size:17px;flex:none}',
      '#sdSheet .sd-opt p{font-size:15px;font-weight:600;color:#1c1917}#sdSheet .sd-opt span{font-size:12px;color:#78716c}',
      '#sdSheet .sd-opt .r{margin-left:auto;font-weight:700;color:#78716c;font-size:14px}#sdSheet .sd-opt.on .r{color:#b85c38}',
      '#sdSheet .sd-btn{margin-top:18px;width:100%;height:52px;border-radius:99px;background:#b85c38;color:#fff;font-size:16px;font-weight:700;box-shadow:0 6px 16px rgba(184,92,56,.27)}',
      '#sdSheet .sd-btn.sky{background:#0284c7;box-shadow:0 6px 16px rgba(2,132,199,.27)}',
      '#sdSheet .sd-skip{display:block;margin-top:10px;width:100%;text-align:center;font-size:14px;color:#a8a29e;font-weight:600;padding:6px}',
      '#sdSheet .sd-pick{width:100%;display:flex;align-items:center;gap:12px;border:1.5px solid #e7e2dc;border-radius:16px;padding:13px 14px;margin-top:8px;text-align:left;background:#fff;font-size:16px;font-weight:600;color:#1c1917}',
      '#sdSheet .sd-pick.on{border-color:#c2552d;background:#fff8f4}',
      '#sdSheet .sd-pick .d{width:10px;height:10px;border-radius:50%;flex:none}',
      '#sdSheet .sd-pick .cur{margin-left:auto;font-size:12px;color:#a8a29e;font-weight:500}',
      '#sdSheet .sd-x{position:absolute;top:14px;right:16px;width:32px;height:32px;border-radius:50%;background:#f5f1ed;color:#78716c;font-size:18px;line-height:32px;text-align:center}'
    ].join('\n');
    document.head.appendChild(css);
    document.body.insertAdjacentHTML('beforeend', '<div id="sdOverlay" onclick="MAX_STATUS_DEAL.close()"></div><div id="sdSheet" role="dialog" aria-modal="true" onclick="event.stopPropagation()"></div>');
  }
  function show(html) {
    ensureDom();
    document.getElementById('sdSheet').innerHTML = '<div class="sd-grab"></div><button type="button" class="sd-x" aria-label="ปิด" onclick="MAX_STATUS_DEAL.close()">×</button>' + html;
    document.getElementById('sdOverlay').classList.add('show');
    requestAnimationFrame(function () { document.getElementById('sdSheet').classList.add('show'); });
    document.body.style.overflow = 'hidden';
  }
  function hide() {
    var s = document.getElementById('sdSheet'), o = document.getElementById('sdOverlay');
    if (!s) return;
    s.classList.remove('show'); o.classList.remove('show');
    var other = document.querySelector('.sheet.open') || (typeof detailUnitId !== 'undefined' && detailUnitId);
    if (!other) document.body.style.overflow = '';
  }
  api.close = function () { hide(); st.id = null; };

  /* ---------- picker ---------- */
  function openPicker(id) {
    var u = findUnit(id); if (!u) return;
    st.id = id;
    var rows = ORDER.map(function (s) {
      var cur = u.status === s;
      return '<button type="button" class="sd-pick' + (cur ? ' on' : '') + '" data-status="' + s + '" onclick="MAX_STATUS_DEAL.pick(\'' + s + '\')"><span class="d" style="background:' + DOT[s] + '"></span>' + LABEL[s] + (cur ? '<span class="cur">สถานะปัจจุบัน</span>' : '') + '</button>';
    }).join('');
    show('<div class="sd-t">เปลี่ยนสถานะห้อง</div><div class="sd-s">' + esc(roomName(u)) + '</div><div style="margin-top:6px">' + rows + '</div><button type="button" class="sd-skip" onclick="MAX_STATUS_DEAL.close()">ยกเลิก</button>');
  }

  function setStatus(u, s) {
    u.status = s;
    if (s === 'OCCUPIED') u.expiredNotified = false;
    try { persist(); } catch (e) {}
    refreshUi(u.id);
  }

  api.pick = function (s) {
    var u = findUnit(st.id); if (!u || ORDER.indexOf(s) < 0) return;
    if (u.status === s) { api.close(); return; }
    st.from = u.status; st.to = s;
    if (s === 'RESERVED' || s === 'OCCUPIED') {
      window.__sdSkipComm = true;
      setStatus(u, s);
      window.__sdSkipComm = false;
      openDeal(u, s);
    } else {
      setStatus(u, s);
      api.close();
      say('เปลี่ยนสถานะเป็น "' + LABEL[s] + '"');
    }
  };

  /* ---------- deal popup ---------- */
  function commSection(u) {
    var rent = Number(u.rent) || 0;
    return '<div class="sd-sec">💰 ค่าคอมมิชชั่น</div>' +
      '<button type="button" class="sd-opt" data-closer="self" onclick="MAX_STATUS_DEAL.closer(\'self\')"><span class="ic">👤</span><span><p>ฉันปิดเอง</p><span>ค่าคอม 1 เดือน</span></span><span class="r">' + baht(rent) + '</span></button>' +
      '<button type="button" class="sd-opt" data-closer="co" onclick="MAX_STATUS_DEAL.closer(\'co\')"><span class="ic">🤝</span><span><p>คนอื่นปิด (co-agent)</p><span>แบ่ง 50%</span></span><span class="r">' + baht(Math.round(rent / 2)) + '</span></button>' +
      '<button type="button" class="sd-opt" data-closer="none" onclick="MAX_STATUS_DEAL.closer(\'none\')"><span class="ic">—</span><span><p>ไม่มีค่าคอม</p></span></button>' +
      '<div id="sdCommAmtWrap" style="display:none"><label class="sd-f">จำนวนค่าคอม (บาท)<input id="sdCommAmt" type="number" inputmode="numeric" class="sd-in" value="0"></label>' +
      '<label class="sd-f">นับเป็นรายได้เดือน<input id="sdCommYm" type="month" class="sd-in" value="' + ymNow() + '"></label></div>';
  }
  api.closer = function (c) {
    var u = findUnit(st.id); if (!u) return;
    st.closer = c;
    var rent = Number(u.rent) || 0;
    document.querySelectorAll('#sdSheet .sd-opt').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-closer') === c); });
    var w = document.getElementById('sdCommAmtWrap');
    if (c === 'self' || c === 'co') { w.style.display = ''; document.getElementById('sdCommAmt').value = c === 'self' ? rent : Math.round(rent / 2); }
    else w.style.display = 'none';
  };

  function openDeal(u, s) {
    st.closer = ''; st.term = 12;
    var rent = Number(u.rent) || 0;
    if (s === 'RESERVED') {
      var booked = u.reservedAt || todayIso();
      var moveIn = u.start || '';
      show('<div class="sd-badge" style="background:#e0f2fe;color:#0284c7">🔖 จอง</div><div class="sd-t">รายละเอียดการจอง</div><div class="sd-s">ตั้งเป็น "จอง" · ' + esc(roomName(u)) + '</div>' +
        '<label class="sd-f">วันที่จอง<input id="sdBooked" type="date" class="sd-in" value="' + esc(booked) + '"></label>' +
        '<label class="sd-f">วันที่จะเข้าอยู่<input id="sdMoveIn" type="date" class="sd-in" value="' + esc(moveIn) + '"></label>' +
        commSection(u) +
        '<button type="button" class="sd-btn sky" onclick="MAX_STATUS_DEAL.save()">บันทึกการจอง</button><button type="button" class="sd-skip" onclick="MAX_STATUS_DEAL.skip()">ข้ามไปก่อน</button>');
    } else {
      var start = u.start || todayIso();
      var end = endDateFor(start, 12);
      show('<div class="sd-badge" style="background:#fff1ea;color:#b85c38">✅ มีผู้เช่า</div><div class="sd-t">สัญญาเช่า</div><div class="sd-s">ตั้งเป็น "มีผู้เช่า" · ' + esc(roomName(u)) + (rent ? ' · ค่าเช่า ' + baht(rent) : '') + '</div>' +
        '<div class="sd-two"><label class="sd-f">เริ่มสัญญา<input id="sdStart" type="date" class="sd-in" value="' + esc(start) + '" onchange="MAX_STATUS_DEAL.recalc()"></label>' +
        '<label class="sd-f">สิ้นสุด<input id="sdEnd" type="date" class="sd-in" value="' + esc(end) + '" onchange="MAX_STATUS_DEAL.term(0)"></label></div>' +
        '<div class="sd-chips"><button type="button" class="sd-chip" data-term="6" onclick="MAX_STATUS_DEAL.term(6)">6 เดือน</button><button type="button" class="sd-chip on" data-term="12" onclick="MAX_STATUS_DEAL.term(12)">1 ปี</button><button type="button" class="sd-chip" data-term="24" onclick="MAX_STATUS_DEAL.term(24)">2 ปี</button></div>' +
        (u.start ? '<div class="sd-hint">↪ ดึงวันเริ่ม / วันเข้าอยู่ที่มีอยู่มาใส่ให้แล้ว</div>' : '') +
        commSection(u) +
        '<button type="button" class="sd-btn" onclick="MAX_STATUS_DEAL.save()">บันทึก</button><button type="button" class="sd-skip" onclick="MAX_STATUS_DEAL.skip()">ข้ามไปก่อน</button>');
    }
  }

  api.term = function (m) {
    st.term = Number(m) || 0;
    document.querySelectorAll('#sdSheet .sd-chip').forEach(function (b) { b.classList.toggle('on', Number(b.getAttribute('data-term')) === st.term); });
    if (st.term) api.recalc();
  };
  api.recalc = function () {
    if (!st.term) return;
    var s = document.getElementById('sdStart'), e = document.getElementById('sdEnd');
    if (s && e && s.value) e.value = endDateFor(s.value, st.term);
  };

  function saveCommission(u, status) {
    if (st.closer !== 'self' && st.closer !== 'co') return false;
    var list = [];
    try { list = JSON.parse(localStorage.getItem(COMM_KEY) || '[]'); } catch (e) { list = []; }
    if (!Array.isArray(list)) list = [];
    var rent = Number(u.rent) || 0;
    var amtEl = document.getElementById('sdCommAmt'), ymEl = document.getElementById('sdCommYm');
    var amount = Math.max(0, Number(amtEl && amtEl.value) || 0);
    var ym = (ymEl && ymEl.value) || ymNow();
    var half = Math.round(rent / 2);
    var mode = st.closer === 'self' ? (amount === rent ? 'full' : 'custom') : (amount === half ? 'half' : 'custom');
    var name = (u.project || '') + (u.room ? ' ' + u.room : '');
    list.push({ id: 'c' + Date.now() + Math.random().toString(36).slice(2, 5), unitId: u.id, unitName: name.trim(), rent: rent, status: status, closer: st.closer, mode: mode, amount: amount, ym: ym, note: '', createdAt: Date.now() });
    try { localStorage.setItem(COMM_KEY, JSON.stringify(list)); } catch (e) {}
    try { (window.FX && FX.reloaders || []).forEach(function (f) { f(); }); } catch (e) {}
    try { window.FX && FX.refresh && FX.refresh(); } catch (e) {}
    return true;
  }

  api.save = function () {
    var u = findUnit(st.id); if (!u) { api.close(); return; }
    var s = st.to, v = function (id) { var el = document.getElementById(id); return el ? el.value : ''; };
    if (s === 'RESERVED') {
      var b = v('sdBooked'), mi = v('sdMoveIn');
      if (b) u.reservedAt = b;
      if (mi) u.start = mi;
    } else if (s === 'OCCUPIED') {
      var a = v('sdStart'), e = v('sdEnd');
      if (a && e && e < a) { say('วันสิ้นสุดต้องอยู่หลังวันเริ่มสัญญา'); return; }
      if (a) u.start = a;
      if (e) u.end = e;
    }
    var gotComm = saveCommission(u, s);
    try { persist(); } catch (err) {}
    refreshUi(u.id);
    api.close();
    say('บันทึกสถานะ "' + LABEL[s] + '" แล้ว' + (gotComm ? ' · บันทึกค่าคอมแล้ว' : ''));
  };
  api.skip = function () {
    var s = st.to;
    api.close();
    say('เปลี่ยนสถานะเป็น "' + LABEL[s] + '"');
  };

  /* The status chips call cycleStatus (list) and dvCycleStatus (room page). Open the picker instead. */
  window.cycleStatus = function (id) { openPicker(id); };
  window.dvCycleStatus = function () { if (typeof detailUnitId !== 'undefined' && detailUnitId) openPicker(detailUnitId); };
  api.openPicker = openPicker;
})();
