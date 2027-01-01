/* MAX Agent — private cloud sync (Supabase Auth + user_docs + user-photos bucket).
   Offline-first for rooms and settings. Photo deletions are explicit only:
   a photo missing from IndexedDB is never pushed as deleted:true.
   A photo restore is an explicit live write (deleted:false) of the same id.
   Photo pushes are ids written in this session only. An empty url never
   replaces a public room-photos url. Nothing runs until the user signs in. */
(function () {
'use strict';
if (!window.MAX_CF || !window.FX || !FX.sb) return;
const W = window, LS = localStorage;
const rawSet = Storage.prototype.setItem, rawRemove = Storage.prototype.removeItem;
const rawGet = k => { try { return LS.getItem(k); } catch (e) { return null; } };
const E = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const T = m => { try { FX.u.T(m); } catch (e) {} };
const tfetch = (url, opt = {}) => { const ac = new AbortController(), ms = /\/storage\/v1\/object\//.test(String(url)) ? 90000 : 30000; const t = setTimeout(() => ac.abort(), ms);
  if (opt.signal) opt.signal.addEventListener('abort', () => ac.abort());
  return fetch(url, { ...opt, signal: ac.signal }).finally(() => clearTimeout(t)); };
const sb = MAX_CF.createClient({ origin: 'https://max-agent-photos.max-agent-kmc.workers.dev', fetch: tfetch });
FX.sbc = sb;
const BUCKET = 'user-photos';
const R2_ORIGIN = (W.MAX_PHOTO_SAFETY && W.MAX_PHOTO_SAFETY.R2_ORIGIN) || 'https://max-agent-photos.max-agent-kmc.workers.dev';
const R2_PUB = R2_ORIGIN + '/r/';
const R2_PRIV = R2_ORIGIN + '/u/';

/* ---------- what syncs ---------- */
const ADP = [
  { kind: 'unit', key: 'staylow_units_v1', type: 'list' },
  { kind: 'cust', key: 'staylow_customers_v1', type: 'list' },
  { kind: 'appt', key: 'staylow_appointments_v1', type: 'list' },
  { kind: 'inv', key: 'staylow_invoices_v1', type: 'map2' },
  { kind: 'comm', key: 'max_commissions_v1', type: 'list' },
  { kind: 'occ', key: 'staylow_monthly_occupancy_v1', type: 'map1' },
  ...['staylow_post_cfg_v1', 'staylow_invoice_cfg_v1', 'staylow_avatar', 'staylow_hero_img', 'staylow_wm', 'max_share_opts', 'max_catalog'].map(key => ({ kind: 'kv', key, type: 'kv' }))
];
const TRACKED = new Set(ADP.map(a => a.key));
const adpFor = (kind, id) => kind === 'kv' ? ADP.find(a => a.kind === 'kv' && a.key === id) : ADP.find(a => a.kind === kind);
const J = (k, d) => { try { const s = rawGet(k); return s ? JSON.parse(s) : d; } catch (e) { return d; } };
function explode(a) {
  const m = new Map();
  if (a.type === 'kv') { const s = rawGet(a.key); if (s != null) m.set(a.key, JSON.stringify(s)); return m; }
  const v = J(a.key, a.type === 'list' ? [] : {});
  if (a.type === 'list') { if (Array.isArray(v)) v.forEach(x => { if (x && x.id != null) m.set(String(x.id), JSON.stringify(x)); }); }
  else if (v && typeof v === 'object' && !Array.isArray(v)) {
    Object.entries(v).forEach(([k1, v1]) => {
      if (a.type === 'map1') m.set(k1, JSON.stringify(v1));
      else if (v1 && typeof v1 === 'object') Object.entries(v1).forEach(([k2, v2]) => m.set(k1 + '|' + k2, JSON.stringify(v2)));
    });
  }
  return m;
}
const isQuota = e => STORE ? STORE.isQuota(e) : !!(e && (e.name === 'QuotaExceededError' || e.code === 22));
function lsWrite(key, val) {
  try { rawSet.call(LS, key, val); }
  catch (e) { if (isQuota(e)) { e.maxQuota = true; e.maxKey = key; } throw e; }
}
function applyTo(a, changes) { // changes: [{id, data|null}]
  if (a.type === 'kv') { for (const c of changes) { if (c.data == null) rawRemove.call(LS, a.key); else lsWrite(a.key, String(c.data)); } return; }
  if (a.type === 'list') {
    const arr = J(a.key, []); const list = Array.isArray(arr) ? arr : [];
    for (const c of changes) { const i = list.findIndex(x => x && String(x.id) === c.id); if (c.data == null) { if (i >= 0) list.splice(i, 1); } else if (i >= 0) list[i] = c.data; else list.push(c.data); }
    lsWrite(a.key, JSON.stringify(list)); return;
  }
  let o = J(a.key, {}); if (!o || typeof o !== 'object' || Array.isArray(o)) o = {};
  for (const c of changes) {
    if (a.type === 'map1') { if (c.data == null) delete o[c.id]; else o[c.id] = c.data; continue; }
    const p = c.id.indexOf('|'), k1 = c.id.slice(0, p), k2 = c.id.slice(p + 1);
    if (c.data == null) { if (o[k1]) { delete o[k1][k2]; if (!Object.keys(o[k1]).length) delete o[k1]; } }
    else { o[k1] = o[k1] && typeof o[k1] === 'object' ? o[k1] : {}; o[k1][k2] = c.data; }
  }
  lsWrite(a.key, JSON.stringify(o));
}
const hash = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36) + '.' + s.length; };

/* ---------- state ---------- */
const SK = 'max_sync_v1';
const fresh = uid => ({ uid, cursor: '1970-01-01T00:00:00Z', h: {}, dirty: {}, r: {}, up: {}, retry: {}, explicitDel: {}, restoreMeta: {}, cloudHash: {}, photoTry: {}, photoFail: {}, summary: {}, init: false, last: 0 });
/* v9.56: the full state lives in IndexedDB through store.js (it outgrew Safari's localStorage).
   The pending queue (dirty + explicit deletes + restore metadata) is small and is also mirrored
   synchronously to localStorage under QK, so an app kill before the IndexedDB write lands, or an
   IndexedDB problem, can never drop a pending push. On load the two are merged, higher rev wins;
   re-sending an already-acked rev is a no-op on the server (rev must be newer to overwrite). */
const QK = 'max_sync_q_v1';
const STORE = W.MAX_STORE || null;
const ST_MAPS = ['h', 'dirty', 'r', 'up', 'retry', 'explicitDel', 'restoreMeta', 'cloudHash', 'photoTry', 'photoFail', 'summary'];
let st = fresh(null), stLoaded = false, localFull = null;
function mergeQueue(into, q) {
  if (!q || typeof q !== 'object' || (q.uid && into.uid && q.uid !== into.uid)) return 0;
  let n = 0;
  for (const [k, d] of Object.entries(q.dirty || {})) {
    if (!d || typeof d !== 'object') continue;
    const cur = into.dirty[k];
    if (!cur || (Number(d.rev) || 0) > (Number(cur.rev) || 0)) { into.dirty[k] = d; n++; }
  }
  for (const [id, t] of Object.entries(q.explicitDel || {})) if (!(into.explicitDel[id] >= t)) into.explicitDel[id] = t;
  for (const [id, m] of Object.entries(q.restoreMeta || {})) if (!into.restoreMeta[id]) into.restoreMeta[id] = m;
  if (!into.uid && q.uid) into.uid = q.uid;
  return n;
}
function loadSt() {
  const pre = st;
  st = J(SK, null) || fresh(null);
  ST_MAPS.forEach(k => { st[k] = st[k] || {}; });
  const restored = mergeQueue(st, J(QK, null));
  if (restored) console.warn('sync: restored pending items from the queue mirror', restored);
  mergeQueue(st, { uid: pre.uid, dirty: pre.dirty, explicitDel: pre.explicitDel, restoreMeta: pre.restoreMeta }); // marks made before load
  stLoaded = true;
}
const saveSt = () => {
  if (!stLoaded) return; // never write a placeholder over the stored state
  try { rawSet.call(LS, QK, JSON.stringify({ uid: st.uid, dirty: st.dirty, explicitDel: st.explicitDel, restoreMeta: st.restoreMeta, at: Date.now() })); } catch (e) { console.warn('sync: queue mirror not saved', e); }
  try { rawSet.call(LS, SK, JSON.stringify(st)); } catch (e) { console.warn('sync: state not saved', e); }
};
if (!STORE || STORE.isReady()) loadSt();
const stReady = (STORE ? STORE.ready : Promise.resolve()).catch(() => {}).then(() => { if (!stLoaded) loadSt(); });
let filling = false, user = null, status = 'off', detail = '', running = false, again = false, timer = null, photoRestoreHold = false;
let sessionPulled = false, loginPull = false, draining = false;
const sessionEdits = {};
const sessionPhotoIds = Object.create(null);
let photoQ = { order: [], done: 0, total: 0, seen: {}, failed: {} };
const photoRows = {};

/* ---------- photos (IndexedDB 'staylow_photos') ---------- */
const P = () => (typeof db !== 'undefined' && db) ? db : null;
const idb = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const pstore = mode => P().transaction('photos', mode).objectStore('photos');
const pmeta = p => ({ unitId: p.unitId, ts: p.ts ?? null, order: p.order ?? null, cover: !!p.cover, url: p.url || '', fsz: p.full ? p.full.size : (p.fsz || 0), tsz: p.thumb ? p.thumb.size : 0 });
const path = (id, t) => `${user.id}/${encodeURIComponent(id)}${t ? '_t' : ''}.jpg`;
const ctype = b => /^image\/(jpeg|png|webp)$/.test(b && b.type) ? b.type : 'image/jpeg';
async function download(pth) { return await r2Download(R2_PRIV + pth); }
const r2Key = (id, t) => `u/${user.id}/${String(id).replace(/[^A-Za-z0-9._-]/g, '-')}${t ? '_t' : ''}.jpg`;
const r2Url = (id, t) => `${R2_ORIGIN}/${r2Key(id, t)}`;
async function r2Token() { const { data } = await sb.auth.getSession(); return (data && data.session && data.session.access_token) || ''; }
async function r2Put(key, blob) {
  const tok = await r2Token(); if (!tok) throw new Error('กรุณาเข้าสู่ระบบ');
  const r = await tfetch(`${R2_ORIGIN}/${key}`, { method: 'PUT', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': ctype(blob) }, body: blob });
  if (!r.ok) { const e = new Error('r2 upload ' + r.status); e.status = r.status; throw e; }
  return `${R2_ORIGIN}/${key}`;
}
async function r2Del(key) {
  try { const tok = await r2Token(); if (!tok) return; await tfetch(`${R2_ORIGIN}/${key}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } }); } catch (e) {}
}
async function r2Download(url) {
  const r = await tfetch(url, { mode: 'cors', credentials: 'omit' });
  if (!r.ok) { const e = new Error('r2 download ' + r.status); e.status = r.status; throw e; }
  return await r.blob();
}

/* ---------- local change detection ---------- */
const now = () => Date.now();
function markDirty(k, del, explicit) {
  const prev = (st.dirty[k] && st.dirty[k].rev) || 0;
  const rev = (explicit || st.init) ? Math.max(now(), prev + 1) : 1;
  st.dirty[k] = { rev, ...(del ? { del: true } : {}), ...(explicit ? { explicit: true } : {}) };
}
/* One photo id the user created or edited. Does not unlock every other row. */
function notePhotoEdited(id) {
  if (id == null || id === '') return;
  const sid = String(id);
  const k = 'photo|' + sid;
  const t = now();
  sessionPhotoIds[sid] = t;
  sessionEdits[k] = t;
  if (!(st.dirty[k] && (st.dirty[k].restore || (st.dirty[k].del && st.dirty[k].explicit)))) markDirty(k);
  saveSt();
  schedule(2500);
}
/* Called only from the photo-delete UI (and delete-room, with bulk:true). */
function notePhotoDeleted(ids, opts) {
  const list = [].concat(ids || []).map(id => String(id)).filter(Boolean);
  if (!list.length) return;
  st.explicitDel = st.explicitDel || {};
  if (opts && opts.bulk) st.bulkPhotoDeleteAt = now();
  for (const id of list) {
    st.explicitDel[id] = now();
    const k = 'photo|' + id;
    delete st.h[k];
    markDirty(k, true, true);
  }
  saveSt();
}
/* v9.63: called only from the room delete button, after the user confirmed. */
const UNIT_DEL_BULK_MAX = 3;
let bulkUnitDeleteConfirmed = false;
function noteUnitDeleted(id) {
  if (id == null || id === '') return;
  const k = 'unit|' + String(id);
  delete st.h[k];
  markDirty(k, true, true);
  saveSt();
}
function photoSafety() { return window.MAX_PHOTO_SAFETY || null; }
function contentHash(kind, jsonString) {
  if (jsonString == null) return '';
  const shape = window.UNIT_SHAPE;
  if (shape && shape.canonicalJson && (kind === 'unit' || kind === 'cust')) {
    try { return hash(shape.canonicalJson(kind, JSON.parse(jsonString))); }
    catch (e) { return hash(String(jsonString)); }
  }
  return hash(String(jsonString));
}
function localHashOf(kind, id) {
  const a = adpFor(kind, id); if (!a) return null;
  const s = explode(a).get(String(id));
  return s == null ? null : contentHash(kind, s);
}
function touchTracked(key, nextRaw) {
  const a = ADP.find(x => x.key === key); if (!a) return;
  const pre = a.kind + '|', t = now();
  if (a.type === 'kv') { sessionEdits[pre + a.key] = t; return; }
  let next; try { next = JSON.parse(nextRaw); } catch (e) { return; }
  const prev = explode(a), nowMap = new Map();
  if (a.type === 'list') { if (Array.isArray(next)) next.forEach(x => { if (x && x.id != null) nowMap.set(String(x.id), JSON.stringify(x)); }); }
  else if (next && typeof next === 'object' && !Array.isArray(next)) {
    Object.entries(next).forEach(([k1, v1]) => {
      if (a.type === 'map1') nowMap.set(k1, JSON.stringify(v1));
      else if (v1 && typeof v1 === 'object') Object.entries(v1).forEach(([k2, v2]) => nowMap.set(k1 + '|' + k2, JSON.stringify(v2)));
    });
  }
  for (const [id, s] of nowMap) {
    const prevS = prev.get(id);
    if (prevS == null || contentHash(a.kind, prevS) !== contentHash(a.kind, s)) sessionEdits[pre + id] = t;
  }
  for (const id of prev.keys()) if (!nowMap.has(id)) sessionEdits[pre + id] = t;
}
function stripInferredPhotoDeletes() {
  const S = photoSafety();
  if (!S) {
    let n = 0;
    for (const k of Object.keys(st.dirty)) if (k.startsWith('photo|') && st.dirty[k] && st.dirty[k].del) { delete st.dirty[k]; n++; }
    if (n) console.warn('sync: photo safety module missing; dropped photo tombstones', n);
    return;
  }
  const rec = S.reconcilePhotoAbsence({ localIds: [], hashes: st.h, dirty: st.dirty, explicitDel: st.explicitDel || {} });
  st.dirty = rec.dirty;
  if (rec.known) st.photoCount = rec.known;
  if (rec.blocked.length) console.warn('sync: refused to treat missing IndexedDB photos as deletions', rec.blocked.length);
}
function scanLS() {
  for (const a of ADP) {
    const m = explode(a), pre = a.kind + '|';
    for (const [id, s] of m) { const k = pre + id, h = contentHash(a.kind, s); if (st.h[k] !== h) { st.h[k] = h; markDirty(k); } }
    for (const k of Object.keys(st.h)) {
      if (!k.startsWith(pre)) continue; const id = k.slice(pre.length);
      if (a.kind === 'kv' && id !== a.key) continue;
      if (!m.has(id)) {
        // v9.63: a room missing from this device's list is not a delete. Only a room the user
        // deleted with the delete button (noteUnitDeleted) becomes a tombstone.
        if (a.kind === 'unit') {
          const d = st.dirty[k];
          if (d && d.del && d.explicit) continue;
          delete st.h[k];
          if (d && d.del) { delete st.dirty[k]; console.warn('sync: dropped a room deletion that was not made with the delete button'); }
          continue;
        }
        delete st.h[k]; markDirty(k, true);
      }
    }
  }
}
async function scanPhotos() {
  if (!P()) return;
  const all = await idb(pstore('readonly').getAll());
  const localIds = [];
  for (const p of all) {
    const id = String(p.id);
    const k = 'photo|' + id, h = hash(JSON.stringify(pmeta(p)));
    localIds.push(id);
    if (publicPhotoUrl(p.url)) rememberPub(id, p.url);
    // An explicit restore stays a live write. Do not replace it with a plain edit or a tombstone.
    if (st.dirty[k] && st.dirty[k].restore) continue;
    // Only an id created or edited this session. A different hash alone is stale local data.
    const edited = !!(sessionEdits[k] || sessionPhotoIds[id]);
    if (!edited) continue;
    if (st.h[k] !== h && !(st.dirty[k] && st.dirty[k].del && st.dirty[k].explicit)) {
      st.h[k] = h; sessionEdits[k] = sessionEdits[k] || sessionPhotoIds[id] || now(); markDirty(k);
    }
  }
  for (const k of Object.keys(st.dirty)) {
    if (!k.startsWith('photo|')) continue;
    const d = st.dirty[k];
    if (!d || d.del || d.restore || d.explicit) continue;
    if (!sessionEdits[k] && !sessionPhotoIds[k.slice(6)]) {
      // v9.66: a live photo write still pending from an earlier session (upload failed, app closed)
      // is kept while the photo still exists locally. push() checks the cloud row before sending it.
      if (localIds.includes(k.slice(6))) { d.carried = true; continue; }
      delete st.dirty[k];
    }
  }
  const S = photoSafety();
  if (!S) { stripInferredPhotoDeletes(); return; }
  const rec = S.reconcilePhotoAbsence({ localIds, hashes: st.h, dirty: st.dirty, explicitDel: st.explicitDel || {} });
  st.dirty = rec.dirty;
  st.photoCount = rec.known;
  if (rec.blocked.length) console.warn('sync: refused to treat missing IndexedDB photos as deletions', rec.blocked.length);
}

/* ---------- push ---------- */
const uploadedIds = new Set();   // v9.65: photo ids whose file this device uploaded during the current push
async function uploadPhoto(id) {
  const p = await idb(pstore('readonly').get(id)); if (!p) return null;
  const m = pmeta(p), sig = m.fsz + '/' + m.tsz;
  if (st.up[id] !== sig) {
    let fullUrl = '', thumbUrl = '';
    if (p.full) fullUrl = await r2Put(r2Key(id), p.full);
    // v9.66: a missing local full blob does not mean the user removed the file (a cloud photo keeps
    // only its thumb locally). The old code deleted the R2 full file here. Never delete it on a push.
    if (p.thumb) thumbUrl = await r2Put(r2Key(id, 1), p.thumb);
    if (fullUrl || thumbUrl) uploadedIds.add(String(id));
    if (!m.url && (fullUrl || thumbUrl)) m.url = fullUrl || thumbUrl;
    st.up[id] = sig; saveSt();
  }
  // v9.66: a photo uploaded earlier whose local record lost its url still points at its own R2 object.
  if (!m.url && st.up[id] && (p.full || p.thumb || p.cloud)) m.url = r2Url(id);
  if (!p.full && !m.fsz) {
    const known = knownFullSize(id, p);
    if (known) m.fsz = known;
  }
  return m;
}
/* v9.66: best known full-file size for a photo whose full blob is not stored locally. */
function knownFullSize(id, p) {
  if (p && p.fsz) return Number(p.fsz) || 0;
  const up = String((st.up || {})[id] || '');
  const n = Number(up.split('/')[0]) || 0;
  if (n) return n;
  const c = cloudPhotoMeta[id];
  return c && Number(c.fsz) ? Number(c.fsz) : 0;
}
/* Same R2 path and content type as uploadPhoto. Used by กู้รูป. */
async function uploadBlob(id, blob, thumb) {
  if (!user) throw new Error('กรุณาเข้าสู่ระบบ');
  if (blob) await r2Put(r2Key(id), blob);
  if (thumb) await r2Put(r2Key(id, 1), thumb);
  return true;
}
/* Explicit restore: remember a live row and push it through sync_push. Never a tombstone. */
async function restorePhoto(id, meta, rev) {
  if (!user) throw new Error('กรุณาเข้าสู่ระบบ');
  const k = 'photo|' + id;
  st.explicitDel = st.explicitDel || {};
  delete st.explicitDel[id];
  st.restoreMeta = st.restoreMeta || {};
  st.restoreMeta[id] = meta;
  st.dirty[k] = { rev, restore: true, explicit: true };
  st.h[k] = hash(JSON.stringify(meta));
  saveSt();
  const row = { kind: 'photo', id, rev, deleted: false, data: meta };
  await sendDocs([{ k, row }]);
  if (st.r[k] !== rev) throw new Error('บันทึกแถวรูปไม่สำเร็จ');
  delete st.restoreMeta[id];
  saveSt();
}
function photoDeletePlan() {
  const S = photoSafety();
  const bulkConfirmed = !!(st.bulkPhotoDeleteAt && S && (now() - st.bulkPhotoDeleteAt) < S.BULK_WINDOW_MS);
  if (!S) return { allow: [], blocked: [], refused: true, overThreshold: false, explicitCount: 0, known: st.photoCount || 0, limit: 0 };
  return S.planPhotoTombstones({ dirty: st.dirty, explicitDel: st.explicitDel || {}, knownPhotoCount: st.photoCount || 0, bulkConfirmed, now: now() });
}
async function push() {
  const plan = photoDeletePlan();
  const allowDel = new Set(plan.allow);
  for (const b of plan.blocked) {
    if (b.reason === 'bulk-photo-delete-guard') continue;
    delete st.dirty[b.key];
  }
  if (plan.refused) {
    const sig = plan.explicitCount + '/' + plan.known;
    if (st.photoDelGuardSig !== sig) {
      st.photoDelGuardSig = sig;
      console.warn('sync: refused photo deletion batch', { count: plan.explicitCount, known: plan.known, limit: plan.limit, reason: 'more than 20 or 10% of photos without a confirmed bulk delete' });
    }
  } else if (plan.overThreshold) {
    console.warn('sync: pushing explicit photo deletions over the soft threshold because the user confirmed them', { count: plan.explicitCount, known: plan.known, limit: plan.limit });
  } else if (st.photoDelGuardSig) delete st.photoDelGuardSig;
  const localPhotoIds = P() ? new Set((await idb(pstore('readonly').getAllKeys())).map(String)) : new Set();
  for (const k of Object.keys(st.dirty)) {
    if (!k.startsWith('photo|')) continue;
    const d = st.dirty[k];
    if (!d || d.del || d.restore || d.explicit) continue;
    if (!sessionEdits[k]) {
      if (d.carried && localPhotoIds.has(k.slice(6))) continue;   // v9.66: retried below, after the cloud check
      delete st.dirty[k];
    }
  }
  await findUnsyncedLocalPhotos();
  const keys = Object.keys(st.dirty); if (!keys.length) return;
  const docs = [], photoKeys = keys.filter(k => {
    if (!k.startsWith('photo|')) return false;
    const d = st.dirty[k];
    if (d && d.restore && photoRestoreHold) return false;
    return !(d && d.del && !allowDel.has(k));
  }), cache = {};
  for (const k of keys) {
    if (k.startsWith('photo|')) continue;
    const d = st.dirty[k], [kind] = k.split('|', 1), id = k.slice(kind.length + 1);
    const RS = W.ROOM_SUMMARY;
    if (RS && kind === 'unit' && st.summary && st.summary[id]) {
      const how = RS.pushDecision({ summary: true, deleted: !!d.del, sessionEdit: !!sessionEdits[k], explicit: !!(d && d.explicit) });
      if (how === 'skip') continue;
      if (how === 'delete') {
        if (!d.explicit) { delete st.dirty[k]; continue; }
        delete st.summary[id]; docs.push({ k, row: { kind, id, rev: d.rev, deleted: true } }); continue;
      }
    }
    if (d.del) {
      if (kind === 'unit' && !d.explicit) { delete st.dirty[k]; console.warn('sync: dropped a room deletion that was not made with the delete button'); continue; }
      docs.push({ k, row: { kind, id, rev: d.rev, deleted: true } }); continue;
    }
    const a = adpFor(kind, id); if (!a) { delete st.dirty[k]; continue; }
    const m = cache[a.key + a.kind] || (cache[a.key + a.kind] = explode(a)); const s = m.get(id);
    if (s == null) { delete st.dirty[k]; continue; }
    if (st.cloudHash[k] && contentHash(kind, s) === st.cloudHash[k]) { delete st.dirty[k]; st.h[k] = st.cloudHash[k]; continue; }
    docs.push({ k, row: { kind, id, rev: d.rev, data: JSON.parse(s) } });
  }
  const S = photoSafety();
  if (S && S.planUnitPushes) {
    const unitKeys = docs.filter(x => x.row.kind === 'unit' && !x.row.deleted).map(x => x.k);
    const known = explode(ADP.find(a => a.kind === 'unit')).size;
    const up = S.planUnitPushes({ keys: unitKeys, knownCount: known, bulkConfirmed: !!(st.bulkUnitPushAt && (now() - st.bulkUnitPushAt) < (S.BULK_WINDOW_MS || 120000)) });
    if (up.refused) {
      console.warn('sync: refused bulk unit push', { count: up.count, known: up.known, limit: up.limit, reason: up.reason });
      const block = new Set(up.blocked);
      for (let i = docs.length - 1; i >= 0; i--) if (block.has(docs[i].k)) docs.splice(i, 1);
      st.unitHold = up.count;
    } else if (unitKeys.length) st.unitHold = 0;
  }
  // v9.63: more than 3 room deletions in one push needs the user's confirmation.
  const unitDels = docs.filter(x => x.row.kind === 'unit' && x.row.deleted);
  if (unitDels.length > UNIT_DEL_BULK_MAX) {
    const ok = confirm(`แอปกำลังจะลบห้อง ${unitDels.length} ห้องออกจากคลาวด์ ถ้าคุณไม่ได้ตั้งใจลบ ให้กดยกเลิก`);
    if (ok) bulkUnitDeleteConfirmed = true;
    if (!ok) {
      const block = new Set(unitDels.map(x => x.k));
      for (let i = docs.length - 1; i >= 0; i--) if (block.has(docs[i].k)) docs.splice(i, 1);
      // keep them pending: they are asked again on the next sync, and never sent unconfirmed
      console.warn('sync: refused bulk room deletion', unitDels.length);
    }
  }
  try { await sendDocs(docs); } finally { bulkUnitDeleteConfirmed = false; }
  await dropCloudDeleted(photoKeys);
  await checkCarriedPhotos(photoKeys);
  uploadedIds.clear();   // v9.65: only uploads made during this push count as a replacement
  // photos: blobs first, then the doc (so a doc always points at uploaded files)
  let done = 0; const total = photoKeys.length;
  const work = photoKeys.slice();
  async function worker() {
    while (work.length) {
      const k = work.shift(), d = st.dirty[k]; if (!d) continue; const id = k.slice(6);
      try {
        let row;
        if (d.restore) {
          const meta = (st.restoreMeta || {})[id];
          if (!meta) { delete st.dirty[k]; continue; }
          row = { kind: 'photo', id, rev: d.rev, deleted: false, data: meta };
          await sendDocs([{ k, row }]);
          if (!st.dirty[k]) delete st.restoreMeta[id];
          done++; if (total > 3) setStatus('busy', `อัปโหลดรูป ${done}/${total}`);
          continue;
        }
        if (d.del) {
          if (!d.explicit || !allowDel.has(k)) { console.warn('sync: dropped photo tombstone without an explicit user delete', id); delete st.dirty[k]; continue; }
          await r2Del(r2Key(id)); await r2Del(r2Key(id, 1));
          delete st.up[id]; row = { kind: 'photo', id, rev: d.rev, deleted: true };
        }
        else {
          const m = await uploadPhoto(id); if (!m) { delete st.dirty[k]; continue; }
          const safe = await guardedPhotoMeta(id, m);
          if (!safe) { console.warn('sync: kept cloud photo url, local url empty', id); continue; }
          // v9.64: never push a Supabase URL over a cloud row that has an R2 URL.
          // v9.65: never push any URL that differs from the cloud row's R2 / Worker URL unless this
          // device uploaded a new file for this photo in this push (a real replacement). Reorders and
          // cover changes keep the same URL and pass unchanged. If the cloud URL cannot be read, hold.
          {
            let cloudUrl = null, cloudKnown = false;
            try { const g = await sb.db.getDoc('photo', id); if (g.error) throw g.error; cloudKnown = true; cloudUrl = (g.data && !g.data.deleted && g.data.data && typeof g.data.data.url === 'string') ? g.data.data.url : ''; if (g.data && !g.data.deleted && g.data.data) cloudPhotoMeta[id] = g.data.data; }
            catch (e) { if (cloudPhotoUrl[id] != null) { cloudKnown = true; cloudUrl = cloudPhotoUrl[id]; } }
            const outUrl = typeof safe.url === 'string' ? safe.url : '';
            if (!cloudKnown) {
              if (outUrl !== (cloudPhotoUrl[id] || '') ) { console.warn('sync: held photo push; cloud url unknown', id); continue; }
            } else if (isR2Url(cloudUrl) && outUrl !== cloudUrl) {
              const uploadedNow = uploadedIds.has(id);
              const freshOwn = uploadedNow && outUrl.startsWith(R2_PRIV) && outUrl.includes('/' + encodeURIComponent(id) ) ;
              if (!freshOwn) {
                safe.url = cloudUrl;
                try { const cur2 = await idb(pstore('readonly').get(id)); if (cur2) { cur2.url = cloudUrl; delete cur2.privMiss; await idb(pstore('readwrite').put(cur2)); } } catch (e) {}
                console.warn('sync: kept the cloud R2 photo url; this device did not change the photo file', id);
              }
            }
          }
          // v9.66: never write fsz 0 over a cloud row that records a full file, when this device
          // simply does not hold the full blob locally.
          if (!(Number(safe.fsz) > 0)) {
            const localP = await idb(pstore('readonly').get(id)).catch(() => null);
            const cm = cloudPhotoMeta[id];
            if (localP && !localP.full && cm && Number(cm.fsz) > 0) safe.fsz = Number(cm.fsz);
          }
          row = { kind: 'photo', id, rev: d.rev, data: safe };
        }
        await sendDocs([{ k, row }]);
      } catch (e) { console.warn('photo sync', id, e); }
      done++; if (total > 3) setStatus('busy', `อัปโหลดรูป ${done}/${total}`);
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
}
const cloudPhotoMeta = {};   // v9.66: last cloud photo data seen for each id (url, fsz, tsz)
/* v9.66: a live photo write carried over from an earlier session is sent only when the photo exists
   locally and the cloud has no row for it, or the cloud row is older than the pending write.
   Otherwise the pending write is dropped and the cloud row is applied, so an old local copy can
   never overwrite a newer cloud row. If the cloud cannot be read, the write stays pending. */
/* v9.66: photos added on this device whose upload never finished, and whose pending mark was
   already dropped by an earlier reload, are found again here: a local photo that still holds its
   full blob, has never been uploaded from this device (no st.up entry), and has no cloud row at all.
   Read-only cloud check. Photos that came from the cloud (cloud:true) are never picked up. */
let unsyncedCheckedAt = 0;
async function findUnsyncedLocalPhotos() {
  if (!P() || !user || !navigator.onLine) return;
  if (Date.now() - unsyncedCheckedAt < 60000) return;
  unsyncedCheckedAt = Date.now();
  let all = [];
  try { all = await idb(pstore('readonly').getAll()); } catch (e) { return; }
  const cand = all.filter(p => p && p.id != null && p.full && !p.cloud && !(st.dirty['photo|' + p.id]) && !(st.explicitDel || {})[p.id]);
  if (!cand.length) return;
  const ids = cand.map(p => String(p.id));
  const have = new Set();
  try {
    for (let i = 0; i < ids.length; i += 100) {
      const res = await sb.db.getDocsByIds('photo', ids.slice(i, i + 100));
      if (res.error) throw res.error;
      for (const r of res.data || []) have.add(String(r.id));
    }
  } catch (e) { console.warn('sync: could not check unsynced local photos', e); return; }
  let n = 0;
  for (const p of cand) {
    const id = String(p.id);
    if (have.has(id)) continue;
    const k = 'photo|' + id;
    st.dirty[k] = { rev: Math.max(now(), ((st.dirty[k] && st.dirty[k].rev) || 0) + 1), carried: true };
    n++;
  }
  if (n) { saveSt(); console.warn('sync: found local photos that never reached the cloud; uploading them', n); }
}
async function checkCarriedPhotos(photoKeys) {
  const carried = photoKeys.filter(k => { const d = st.dirty[k]; return d && d.carried && !d.del && !d.restore && !sessionEdits[k]; });
  if (!carried.length) return;
  for (let i = 0; i < carried.length; i += 100) {
    const chunk = carried.slice(i, i + 100), ids = chunk.map(k => k.slice(6));
    let rows = null;
    try { const res = await sb.db.getDocsByIds('photo', ids); if (res.error) throw res.error; rows = res.data || []; }
    catch (e) { console.warn('sync: could not check carried photo writes; keeping them pending', e); for (const k of chunk) { const ix = photoKeys.indexOf(k); if (ix >= 0) photoKeys.splice(ix, 1); } continue; }
    const byId = new Map(rows.map(r => [String(r.id), r]));
    for (const k of chunk) {
      const id = k.slice(6), d = st.dirty[k], c = byId.get(id);
      if (c && c.data && typeof c.data === 'object') cloudPhotoMeta[id] = c.data;
      if (c && typeof c.data?.url === 'string' && c.data.url) cloudPhotoUrl[id] = c.data.url;
      const local = await idb(pstore('readonly').get(id)).catch(() => null);
      if (!local) { delete st.dirty[k]; const ix = photoKeys.indexOf(k); if (ix >= 0) photoKeys.splice(ix, 1); continue; }
      if (!c) { console.warn('sync: retrying a photo that never reached the cloud', id); continue; }
      if (!c.deleted && (Number(c.rev) || 0) < (Number(d.rev) || 0)) continue;
      // cloud row is newer (or deleted): the cloud wins
      delete st.dirty[k];
      const ix = photoKeys.indexOf(k); if (ix >= 0) photoKeys.splice(ix, 1);
      try { await applyRows([c], true); } catch (e) { console.warn('sync: could not apply newer cloud photo', id, e); }
      console.warn('sync: dropped an earlier-session photo write; the cloud row is newer', id);
    }
  }
  saveSt();
}
/* v9.51: last-write-wins let a device that had not pulled a delete yet (reorder, set cover,
   share refresh, url repair) push the photo back as live with a newer rev. Before a plain photo
   write, read the cloud row; when it is a tombstone, apply the delete here and skip the push.
   Only an explicit restore (d.restore) may revive a deleted id. Read-only query. */
async function dropCloudDeleted(photoKeys) {
  const live = photoKeys.filter(k => { const d = st.dirty[k]; return d && !d.del && !d.restore; });
  if (!live.length) return;
  for (let i = 0; i < live.length; i += 100) {
    const chunk = live.slice(i, i + 100), ids = chunk.map(k => k.slice(6));
    let data = null;
    try { const res = await sb.db.getDocsByIds('photo', ids); if (res.error) throw res.error; data = res.data || []; }
    catch (e) { console.warn('sync: could not check photo tombstones; holding these photo pushes', e); for (const k of chunk) { const ix = photoKeys.indexOf(k); if (ix >= 0) photoKeys.splice(ix, 1); } continue; }
    const gone = data.filter(r => r.deleted);
    for (const r of gone) {
      const k = 'photo|' + r.id, d = st.dirty[k];
      if (d && d.restore) continue;
      const ix = photoKeys.indexOf(k); if (ix >= 0) photoKeys.splice(ix, 1);
      delete st.dirty[k]; delete st.h[k]; delete sessionEdits[k]; delete sessionPhotoIds[r.id];
      st.r[k] = Math.max(st.r[k] || 0, r.rev || 0);
      try { await idb(pstore('readwrite').delete(r.id)); } catch (e) {}
      try { W.photoGone && W.photoGone([r.id]); } catch (e) {}
      console.warn('sync: photo was deleted on another device; not pushing it back', r.id);
    }
    if (gone.length) { saveSt(); try { await W.refreshCounts(); } catch (e) {} queueAppRefresh(); }
  }
}
async function sendDocs(docs) {
  let batch = [], size = 0;
  const flush = async () => {
    if (!batch.length) return; const b = batch; batch = []; size = 0;
    const rowsOut = b.map(x => x.row);
    const sendBulkFlag = bulkUnitDeleteConfirmed && rowsOut.some(r => r.kind === 'unit' && r.deleted);
    const { data, error } = await sb.db.push(rowsOut, sendBulkFlag ? { confirmBulkUnitDelete: true } : undefined); if (error) throw error;
    const rejected = new Set((data || []).map(r => r.r_kind + '|' + r.r_id));
    for (const x of b) {
      const d = st.dirty[x.k]; if (d && d.rev === x.row.rev) delete st.dirty[x.k];
      if (!rejected.has(x.k)) {
        st.r[x.k] = x.row.rev;
        if (x.row && x.row.deleted && x.row.kind === 'photo' && st.explicitDel) delete st.explicitDel[x.row.id];
      }
    }
    saveSt();
    if (rejected.size) { for (const k of rejected) delete st.r[k]; await refetch([...rejected]); }
  };
  for (const x of docs) { const n = JSON.stringify(x.row).length; if (size + n > 1500000) await flush(); batch.push(x); size += n; }
  await flush();
}
async function refetch(keys) {
  for (const k of keys) { const [kind] = k.split('|', 1), id = k.slice(kind.length + 1); const { data } = await sb.db.getDoc(kind, id); if (data) { try { await applyRows([data], true); } catch (e) { if (!e || !e.maxQuota) throw e; localFull = e; console.warn('sync: cloud row not written locally, storage full', k, e); } } }
}

/* ---------- pull ---------- */
const EDIT_SHEETS = ['sheet', 'custSheet', 'cfgSheet', 'custNoteSheet'];
const uiBusy = () => EDIT_SHEETS.some(id => { const el = document.getElementById(id); return el && el.classList.contains('open'); }) || !!(typeof W.isInlineEditing === 'function' && W.isInlineEditing());
function yieldThread() {
  return new Promise(resolve => {
    const go = () => resolve();
    if (typeof requestIdleCallback === 'function') requestIdleCallback(go, { timeout: 48 });
    else setTimeout(go, 0);
  });
}
let appRefreshTimer = 0, appRefreshAt = 0;
function runAppRefresh() {
  try { if (typeof W.reloadFromStorage === 'function') W.reloadFromStorage({ keepMedia: true }); } catch (e) { console.warn(e); }
  try { FX.refresh && FX.refresh(); } catch (e) {}
}
function queueAppRefresh(force) {
  if (force) {
    if (appRefreshTimer) { clearTimeout(appRefreshTimer); appRefreshTimer = 0; }
    appRefreshAt = Date.now();
    runAppRefresh();
    return;
  }
  if (appRefreshTimer) return;
  const wait = appRefreshAt ? Math.max(0, 3000 - (Date.now() - appRefreshAt)) : 0;
  appRefreshTimer = setTimeout(() => { appRefreshTimer = 0; appRefreshAt = Date.now(); runAppRefresh(); }, wait);
}
async function pull(opts = {}) {
  const full = !!opts.full;
  const c0 = full ? '1970-01-01T00:00:00Z' : st.cursor;
  const t0 = Date.parse(String(c0).replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1').replace(/\+00$/, 'Z'));
  let since = isNaN(t0) ? '1970-01-01T00:00:00Z' : new Date(Math.max(0, t0 - 2 * 60000)).toISOString(), maxSeen = full ? since : st.cursor, got = 0, seen = 0;
  for (;;) {
    const { data, error } = await sb.db.pull(since, 400);
    if (error) throw error; if (!data.length) break;
    got += await applyRows(data, !!opts.full); seen += data.length;
    since = data[data.length - 1].server_at; if (since > maxSeen) maxSeen = since;
    if (data.length < 400) break;
    await yieldThread();
  }
  st.cursor = maxSeen; st.pulled = now(); st.seen = seen; saveSt();
  return got;
}
function queuePhotos(rows) {
  const S = photoSafety();
  const list = [];
  for (const r of rows) {
    const k = 'photo|' + r.id, d = st.dirty[k];
    if (d && d.del && d.explicit && d.rev >= r.rev) continue;
    if (d && d.restore && d.rev >= r.rev) continue;
    if (d && d.carried && !d.del && !r.deleted && d.rev > (r.rev || 0)) continue;   // v9.66: pending local write is newer
    if ((st.photoFail || {})[r.id]) continue;
    // v9.66: keep a pending write carried from an earlier session when it is newer than this cloud row.
    const carriedNewer = !!(d && !d.del && !d.restore && !r.deleted && d.rev > (r.rev || 0));
    if (!carriedNewer && !sessionEdits[k] && !(d && (d.explicit || d.restore))) delete st.dirty[k];
    st.r[k] = Math.max(st.r[k] || 0, r.rev || 0);
    photoRows[r.id] = r;
    list.push(r);
  }
  if (S && S.enqueuePhotos) photoQ = S.enqueuePhotos(photoQ, list);
}
async function applyRows(rows, force) {
  const groups = new Map(), photos = []; let n = 0;
  const S = photoSafety();
  const RS = W.ROOM_SUMMARY;
  for (const r0 of rows) {
    let r = r0;
    const k = r.kind + '|' + r.id, d = st.dirty[k];
    if (d && d.del && d.explicit && d.rev >= r.rev) continue;
    if (d && d.restore && d.rev >= r.rev) continue;
    if (r.kind === 'photo') { photos.push(r); continue; }
    const a = adpFor(r.kind, r.id); if (!a) continue;
    let forceApply = false, summaryCloudHash = null;
    if (r.kind === 'unit' && st.summary && st.summary[r.id] && RS) {
      const info = st.summary[r.id];
      let local = null;
      try { const raw = explode(a).get(String(r.id)); local = raw ? JSON.parse(raw) : null; } catch (e) { local = null; }
      if (!local && sessionEdits[k]) continue;
      const up = RS.upgrade(info.base, local, { deleted: !!r.deleted, data: r.data });
      if (up.action === 'keep') continue;
      if (!local) delete st.summary[r.id];
      if (up.action === 'apply') {
        if (up.edited) summaryCloudHash = r.deleted || r.data == null ? null : contentHash('unit', JSON.stringify(r.data));
        r = Object.assign({}, r, { data: up.data, deleted: up.data == null });
        delete st.summary[r.id];
        forceApply = true;
      }
    }
    const cloudJson = r.deleted || r.data == null ? null : JSON.stringify(r.data);
    const cloudHash = cloudJson == null ? null : contentHash(r.kind, cloudJson);
    const decision = forceApply ? { action: 'apply' } : (S && S.decideIncoming ? S.decideIncoming({
      deleted: !!r.deleted,
      localHash: localHashOf(r.kind, r.id),
      cloudHash: cloudHash,
      cloudRev: r.rev,
      ackedRev: st.r[k] || 0,
      sessionEditAt: sessionEdits[k] || 0
    }) : { action: 'apply' });
    if (decision.action === 'keep-local') continue;
    if (decision.action === 'equal') {
      delete st.dirty[k]; st.r[k] = r.rev;
      if (cloudHash != null) { st.cloudHash[k] = cloudHash; st.h[k] = cloudHash; }
      continue;
    }
    const g = groups.get(a) || [];
    g.push({ id: r.id, data: r.deleted ? null : r.data, k, rev: r.rev, hash: cloudHash, summaryCloudHash });
    groups.set(a, g);
  }
  for (const [a, g] of groups) {
    applyTo(a, g); const m = explode(a);
    for (const c of g) {
      delete st.dirty[c.k]; st.r[c.k] = c.rev;
      const s = m.get(c.id);
      if (s == null) { delete st.h[c.k]; delete st.cloudHash[c.k]; }
      else { const h = contentHash(a.kind, s); st.h[c.k] = h; st.cloudHash[c.k] = c.summaryCloudHash && c.summaryCloudHash !== h ? c.summaryCloudHash : h; }
      if (c.summaryCloudHash && c.summaryCloudHash !== st.h[c.k]) markDirty(c.k);
      n++;
    }
  }
  saveSt();
  if (n) queueAppRefresh(false);
  if (photos.length) queuePhotos(photos);
  return n;
}
function publicPhotoUrl(url) {
  const S = photoSafety();
  if (S && S.isPublicRoomPhoto(url)) return url;
  return (typeof url === 'string' && (url.includes('/storage/v1/object/public/room-photos/') || url.startsWith(R2_PUB))) ? url : '';
}
/* v9.64: URL kinds. A Supabase URL must never replace an R2 / Worker URL. */
const isSbUrl = u => typeof u === 'string' && u.includes('supabase.co');
const isR2Url = u => typeof u === 'string' && u.includes('max-agent-photos.max-agent-kmc.workers.dev/');
const cloudPhotoUrl = {};   // last URL pulled from the cloud for each photo id
function rememberPub(id, url) {
  const p = publicPhotoUrl(url);
  if (!p || id == null || id === '') return;
  st.pubUrl = st.pubUrl || {};
  st.pubUrl[String(id)] = p;
}
function roomPhotoBase() {
  return R2_ORIGIN + '/r';
}
function shareContext(unitId) {
  const units = J('staylow_units_v1', []);
  const u = (Array.isArray(units) ? units : []).find(x => x && String(x.id) === String(unitId));
  const share = u && u.share;
  const known = [];
  if (share && typeof share.cover === 'string') known.push(share.cover);
  if (share && Array.isArray(share.imgs)) known.push(...share.imgs);
  return { shareId: share && share.id ? String(share.id) : '', knownUrls: known };
}
async function publicObjectExists(url) {
  try {
    const head = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if (head.ok) return true;
    if (head.status !== 405 && head.status !== 501) return false;
    const got = await fetch(url, { method: 'GET', cache: 'no-store' });
    return !!got.ok;
  } catch (e) { return false; }
}
async function findPublicRoomPhoto(photoId, unitId, extraUrls) {
  const direct = [];
  (extraUrls || []).forEach(u => { const p = publicPhotoUrl(u); if (p) direct.push(p); });
  const remembered = publicPhotoUrl((st.pubUrl || {})[photoId]);
  if (remembered) return remembered;
  if (direct.length) return direct[0];
  const S = photoSafety();
  if (!S || !S.publicRoomPhotoCandidates) return '';
  const ctx = shareContext(unitId);
  const cands = S.publicRoomPhotoCandidates({ photoId, base: roomPhotoBase(), shareId: ctx.shareId, knownUrls: ctx.knownUrls });
  for (const url of cands) {
    if (await publicObjectExists(url)) { rememberPub(photoId, url); return url; }
  }
  return '';
}
/* Read-only. null = could not check, so the caller must not write a blank url. */
async function lookupExistingPublic(id, unitId) {
  const remembered = publicPhotoUrl((st.pubUrl || {})[id]);
  if (remembered) return remembered;
  const queued = photoRows[id] && photoRows[id].data && publicPhotoUrl(photoRows[id].data.url);
  if (queued) return queued;
  const probed = await findPublicRoomPhoto(id, unitId, []);
  if (probed) return probed;
  try {
    const { data, error } = await sb.db.getDoc('photo', id);
    if (error) return null;
    const url = data && data.data && publicPhotoUrl(data.data.url);
    if (url) { rememberPub(id, url); return url; }
    return '';
  } catch (e) { return null; }
}
async function guardedPhotoMeta(id, m) {
  const local = typeof m.url === 'string' ? m.url.trim() : '';
  const existing = local ? local : await lookupExistingPublic(id, m.unitId);
  const S = photoSafety();
  const resolved = S && S.resolvePhotoUrl ? S.resolvePhotoUrl({ incomingUrl: local, existingUrl: existing }) : { url: local, blocked: false };
  if (resolved.blocked) return null;
  const out = { ...m, url: resolved.url || '' };
  if (publicPhotoUrl(out.url)) rememberPub(id, out.url);
  return out;
}
async function applyPhotos(rows) {
  let n = 0, i = 0; const total = rows.length, work = rows.slice();
  async function one(r) {
    const k = 'photo|' + r.id;
    let repair = false;
    // v9.51: rows wait in photoQ between pull and drain. A delete or reorder the user made in that
    // window is newer than the queued row: keep it (and its pending push) instead of overwriting it.
    const ld = st.dirty[k], rrev = r.rev || 0;
    const localDel = !r.deleted && ((ld && ld.del && ld.explicit && ld.rev >= rrev) || (!ld && st.explicitDel && st.explicitDel[r.id] >= rrev));
    const localEdit = !r.deleted && ld && !ld.del && (sessionEdits[k] || sessionPhotoIds[r.id] || ld.restore || ld.rev > rrev) && ld.rev >= rrev;
    if (localDel || localEdit) {
      if (photoSafety() && photoSafety().notePhotoFinished) photoQ = photoSafety().notePhotoFinished(photoQ, r.id, false);
      return;
    }
    try {
      if (r.deleted) { await idb(pstore('readwrite').delete(r.id)); delete st.h[k]; if (st.explicitDel) delete st.explicitDel[r.id]; try { window.photoGone && photoGone([r.id]); } catch (e) {} }
      else {
        const m = r.data || {}, cur = await idb(pstore('readonly').get(r.id));
        if (typeof m.url === 'string' && m.url) cloudPhotoUrl[r.id] = m.url;
        if (m && typeof m === 'object') cloudPhotoMeta[r.id] = m;
        let pub = publicPhotoUrl(m.url) || publicPhotoUrl(cur && cur.url) || publicPhotoUrl((st.pubUrl || {})[r.id]);
        // v9.64: the cloud row has an R2 URL, so an older Supabase URL kept locally or remembered
        // from share data must not replace it (that used to be pushed back as a "url repair").
        if (isR2Url(m.url) && isSbUrl(pub)) pub = '';
        // v9.65: the cloud row already has an R2 / Worker URL (e.g. a repaired /u/.../rep270101_ file).
        // A /u/ URL is not a "public room photo", so pub used to fall back to the old /r/ URL cached
        // on this device or remembered from share data. Never do that: the cloud URL wins.
        const cloudR2 = isR2Url(m.url) ? m.url.trim() : '';
        if (cloudR2 && pub && pub !== cloudR2) pub = '';
        let rec;
        const sameFile = cur && pmeta(cur).fsz === m.fsz && pmeta(cur).tsz === m.tsz;
        const keepFallback = cur && cur.privMiss && pub && cur.url === pub && !cur.thumb && !cur.full;
        if (sameFile || keepFallback) rec = { ...cur, unitId: m.unitId, ts: m.ts, order: m.order, cover: m.cover, ...(pub ? { url: pub } : {}) };
        else {
          let thumb = null, privErr = null, found = pub;
          const needPriv = !!(m.tsz || m.fsz);
          if (needPriv && !found) {
            if (typeof m.url === 'string' && m.url.startsWith(R2_PRIV)) {
              const tUrl = (m.tsz && /\.jpg$/i.test(m.url) && !/_t\.jpg$/i.test(m.url)) ? m.url.replace(/\.jpg$/i, '_t.jpg') : '';
              if (tUrl) { try { thumb = await r2Download(tUrl); } catch (e) { privErr = e; } }
              if (!thumb) { try { thumb = await r2Download(m.url); privErr = null; } catch (e) { privErr = e; } }
            } else {
              if (m.tsz) { try { thumb = await download(path(r.id, 1)); } catch (e) { privErr = e; } }
              if (!thumb && m.fsz) { try { thumb = await download(path(r.id)); privErr = null; } catch (e) { privErr = e; } }
            }
            const missingNow = !thumb && privErr && photoSafety() && photoSafety().isStorageMissing && photoSafety().isStorageMissing(privErr);
            if (missingNow) found = await findPublicRoomPhoto(r.id, m.unitId, [m.url, cur && cur.url]);
          }
          const S = photoSafety();
          const meta = found ? { ...m, url: found } : m;
          const decision = S && S.recordAfterPrivateFetch
            ? S.recordAfterPrivateFetch({ meta, thumbOk: !!thumb, privateFailed: !!privErr || (needPriv && !thumb && !found) })
            : (thumb || found ? { ok: true, fallback: !thumb && !!found, url: found } : { ok: false });
          if (!decision.ok) throw privErr || new Error('photo file missing');
          if (decision.fallback) console.warn('photo pull: private file missing, using public room-photos url', r.id);
          rec = { id: r.id, unitId: m.unitId, ts: m.ts, order: m.order, cover: m.cover, ...(decision.url ? { url: decision.url } : {}), ...(thumb ? { thumb } : {}), cloud: true, fsz: m.fsz || 0 };
          // v9.66: keep the full blob this device already has for the same file.
          if (cur && cur.full && (!m.fsz || cur.full.size === m.fsz)) rec.full = cur.full;
          if (decision.fallback) rec.privMiss = true;
        }
        const resolved = (photoSafety() && photoSafety().resolvePhotoUrl)
          ? photoSafety().resolvePhotoUrl({ incomingUrl: rec.url || m.url || '', existingUrl: (cur && cur.url) || '' })
          : { url: rec.url || '' };
        if (resolved.url) rec.url = resolved.url;
        else delete rec.url;
        if (isR2Url(m.url) && !isR2Url(rec.url)) { rec.url = m.url; delete rec.privMiss; }
        // v9.65: when the cloud row is applied, its R2 URL wins even if the local copy holds another R2 URL.
        if (cloudR2 && rec.url !== cloudR2) { rec.url = cloudR2; delete rec.privMiss; }
        if (publicPhotoUrl(rec.url)) rememberPub(r.id, rec.url);
        // v9.65: no "url repair" push when the cloud row already has an R2 / Worker URL.
        if (!cloudR2 && publicPhotoUrl(rec.url) && !publicPhotoUrl(m.url) && !(isSbUrl(rec.url) && isR2Url(m.url))) repair = true;
        await idb(pstore('readwrite').put(rec));
        st.h[k] = hash(JSON.stringify(pmeta(rec))); st.up[r.id] = (m.fsz || 0) + '/' + (m.tsz || 0);
        if (st.explicitDel) delete st.explicitDel[r.id];
      }
      delete st.retry[k]; st.r[k] = r.rev; delete st.dirty[k]; n++;
      if (repair) notePhotoEdited(r.id);
      if (st.photoTry) delete st.photoTry[r.id];
      if (st.photoFail) delete st.photoFail[r.id];
    } catch (e) {
      const S = photoSafety();
      const missing = !!(S && S.isStorageMissing && S.isStorageMissing(e));
      let pub = publicPhotoUrl((r.data || {}).url);
      if (missing && !pub) pub = await findPublicRoomPhoto(r.id, (r.data || {}).unitId, [(r.data || {}).url]);
      const prevN = ((st.photoTry || {})[r.id] || {}).n || 0;
      const plan = S && S.photoAttemptPlan ? S.photoAttemptPlan({ missing, failed: !missing, hasPublicUrl: !!pub, attempts: prevN, now: now() }) : { action: 'failed', attempts: 3, tombstone: false };
      if (plan.action === 'fallback' && pub) {
        const m = r.data || {};
        // v9.65: the cloud row has its own R2 / Worker URL; keep it instead of a public fallback,
        // and never push the fallback back as a "url repair".
        const cloudR2b = isR2Url(m.url) ? String(m.url).trim() : '';
        const rec = { id: r.id, unitId: m.unitId, ts: m.ts, order: m.order, cover: m.cover, url: cloudR2b || pub, cloud: true, fsz: m.fsz || 0, privMiss: true };
        if (cloudR2b) delete rec.privMiss;
        try { await idb(pstore('readwrite').put(rec)); }
        catch (e2) { console.warn('photo pull: could not store fallback row', r.id, e2); st.photoTry[r.id] = { n: plan.attempts, nextAt: now() + 600000 }; return; }
        st.h[k] = hash(JSON.stringify(pmeta(rec))); st.r[k] = r.rev; delete st.dirty[k]; delete st.retry[k];
        rememberPub(r.id, cloudR2b || pub);
        if (st.photoTry) delete st.photoTry[r.id];
        if (!cloudR2b && !publicPhotoUrl((r.data || {}).url)) notePhotoEdited(r.id);
        console.warn('photo pull: private 400/404, using public url', r.id);
      } else if (plan.action === 'retry') {
        st.photoTry[r.id] = { n: plan.attempts, nextAt: plan.nextAt || 0 };
        console.warn('photo pull retry', r.id, plan.attempts);
        return;
      } else {
        st.photoFail[r.id] = { at: now(), status: missing ? 400 : 0 };
        st.photoTry[r.id] = { n: plan.attempts, nextAt: 0 };
        delete st.retry[k];
        console.warn('photo pull failed', r.id, e);
      }
    }
    if (photoSafety() && photoSafety().notePhotoFinished) photoQ = photoSafety().notePhotoFinished(photoQ, r.id, !!(st.photoFail && st.photoFail[r.id]));
    if ((photoQ.total || total) > 3) setStatus('busy', `ดาวน์โหลดรูป ${photoQ.done}/${photoQ.total || total}`);
  }
  while (work.length) {
    const batch = work.splice(0, 8);
    await Promise.all(batch.map(one));
    await yieldThread();
  }
  try { await W.refreshCounts(); } catch (e) {}
  return n;
}
function resetPhotoQueue() {
  st.photoFail = {}; st.photoTry = {};
  photoQ = { order: [], done: 0, total: 0, seen: {}, failed: {} };
  Object.keys(photoRows).forEach(id => delete photoRows[id]);
}
async function drainPhotos() {
  if (draining || !P() || !photoQ.order.length) return;
  const due = photoQ.order.filter(id => photoQ.seen[id] !== 'done' && photoRows[id] && !(((st.photoTry || {})[id] || {}).nextAt > now()));
  if (!due.length) return;
  draining = true;
  try { await applyPhotos(due.map(id => photoRows[id])); }
  finally { draining = false; saveSt(); }
}
function chipNow(busy, held) {
  const S = photoSafety();
  const waiting = Object.keys(st.photoTry || {}).filter(id => st.photoTry[id] && st.photoTry[id].nextAt > now() && !(st.photoFail || {})[id]).length;
  const failed = Object.keys(st.photoFail || {}).length;
  if (!S || !S.syncChipState) return { state: user ? (busy ? 'busy' : 'ok') : 'off', detail: '' };
  return S.syncChipState({ signedIn: !!user, online: navigator.onLine, busy: !!busy, held: !!held, dirty: Object.keys(st.dirty).length, failedPhotos: failed, waitingPhotos: waiting, unitConfirm: st.unitHold || 0, detail: '' });
}
// fetch full-size images of cloud photos in the background (and on demand)
async function fullBlob(p) {
  if (!user || !p || !p.cloud || !p.fsz || p.privMiss || p.url) return null;
  if ((st.photoFail || {})[p.id] || (st.photoTry || {})[p.id]) return null;
  const b = await download(path(p.id));
  try { const cur = await idb(pstore('readonly').get(p.id)); if (cur && !cur.full) { cur.full = b; await idb(pstore('readwrite').put(cur)); } } catch (e) {}
  return b;
}
async function markPrivateMissing(id, status) {
  st.photoFail = st.photoFail || {};
  st.photoTry = st.photoTry || {};
  st.photoFail[id] = { at: now(), status: status || 400 };
  st.photoTry[id] = { n: (photoSafety() && photoSafety().PHOTO_TRY_MAX) || 3, nextAt: 0 };
  saveSt();
}
async function adoptPublicPhoto(id, url) {
  const pub = publicPhotoUrl(url);
  if (!pub) return false;
  rememberPub(id, pub);
  try {
    const cur = await idb(pstore('readonly').get(id));
    if (cur) {
      const resolved = photoSafety() && photoSafety().resolvePhotoUrl
        ? photoSafety().resolvePhotoUrl({ incomingUrl: pub, existingUrl: cur.url || '' })
        : { url: pub };
      if (resolved.url && !(isSbUrl(resolved.url) && isR2Url(cur.url))) cur.url = resolved.url;
      cur.privMiss = true;
      await idb(pstore('readwrite').put(cur));
      st.h['photo|' + id] = hash(JSON.stringify(pmeta(cur)));
    }
  } catch (e) {}
  if (st.photoTry) delete st.photoTry[id];
  if (st.photoFail) delete st.photoFail[id];
  notePhotoEdited(id);
  saveSt();
  return true;
}
async function fillFulls() {
  if (!P() || !user) return;
  const all = await idb(pstore('readonly').getAll());
  const need = all.filter(p => p.cloud && !p.full && !p.url && p.fsz && !p.privMiss && !((st.photoFail || {})[p.id]) && !((st.photoTry || {})[p.id]));
  let i = 0, fail = 0; const work = need.slice();
  await Promise.all([0, 1, 2, 3, 4, 5].map(async () => {
    while (work.length && user && navigator.onLine && fail < 5) {
      const p = work.shift();
      try { await fullBlob(p); }
      catch (e) {
        const missing = !!(photoSafety() && photoSafety().isStorageMissing && photoSafety().isStorageMissing(e));
        if (missing) {
          const pub = await findPublicRoomPhoto(p.id, p.unitId, [p.url]);
          if (pub) await adoptPublicPhoto(p.id, pub);
          else await markPrivateMissing(p.id, 400);
        } else fail++;
      }
      i++;
      if (need.length > 3 && i % 5 === 0) setStatus(status, `ดาวน์โหลดรูปเต็ม ${i}/${need.length}`);
    }
  }));
}

/* ---------- room list preview (summary only; full rows replace it) ---------- */
const PREVIEW_PAGE = 60;
const PREVIEW_COLS = 'id,rev,project,building,room,floor,rent,sale_price,type,bath,size,view,status,station,station_dist,fav,created_at,last_posted,post_count,notes,source_url,owner,owner_phone,owner_line,start_date,end_date,cover_id,cover_url,cover_tsz,cover_fsz,photo_n';
let previewing = null, previewView = true;
function localUnitCount() {
  const v = J('staylow_units_v1', []);
  return Array.isArray(v) ? v.filter(x => x && x.id != null).length : 0;
}
function needsPreview() {
  if (!user || !navigator.onLine) return false;
  if (!localUnitCount()) return true;
  if (!st.init) return true;
  return false;
}
function applySummaries(rows) {
  const RS = W.ROOM_SUMMARY;
  const a = ADP.find(x => x.kind === 'unit');
  if (!RS || !a || !rows || !rows.length) return 0;
  const have = explode(a);
  const changes = [], priv = [];
  for (const row of rows) {
    const id = String(row.id);
    const k = 'unit|' + id;
    let existing = null;
    try { const raw = have.get(id); existing = raw ? JSON.parse(raw) : null; } catch (e) { existing = null; }
    const spec = RS.coverSpec(row);
    if (spec) RS.rememberCover(id, spec);
    const gate = RS.acceptSummary({
      existing: existing,
      tracked: !!(st.summary && st.summary[id]),
      sessionEdit: !!(sessionEdits[k] || (st.dirty && st.dirty[k])),
      incomingRev: row.rev || 0,
      haveRev: (st.summary && st.summary[id] && st.summary[id].rev) || 0
    });
    if (!gate.accept) continue;
    const unit = RS.toUnit(row);
    if (!unit) continue;
    changes.push({ id, data: unit, rev: row.rev || 0 });
    if (spec && spec.privateId) priv.push(spec);
  }
  if (priv.length) signCovers(priv);
  if (!changes.length) return 0;
  applyTo(a, changes);
  const m = explode(a);
  for (const c of changes) {
    const s = m.get(c.id);
    const k = 'unit|' + c.id;
    st.summary[c.id] = { rev: c.rev, base: RS.baseOf(c.data) };
    if (s != null) st.h[k] = contentHash('unit', s);
    delete st.r[k];
    delete st.cloudHash[k];
    delete st.dirty[k];
  }
  saveSt();
  return changes.length;
}
async function signCovers(specs) {
  const RS = W.ROOM_SUMMARY;
  if (!RS || !user || !specs.length) return;
  for (const spec of specs) {
    const thumb = r2Url(spec.privateId, spec.preferFull ? 0 : 1);
    const full = r2Url(spec.privateId, spec.preferFull ? 1 : 0);
    RS.rememberCover(spec.unitId, { thumb, full: full !== thumb ? full : '', n: spec.n, privateId: '' });
  }
  queueAppRefresh(false);
}
async function fetchPreviewPage(from) {
  if (previewView) {
    const q = await sb.db.unitListSummary(from, PREVIEW_PAGE);
    if (!q.error) return q.data || [];
    console.warn('room summary view', q.error.message || q.error);
    previewView = false;
    if (from) return [];
  }
  const q = await sb.db.listDocs('unit', { deleted: false, offset: from, limit: PREVIEW_PAGE });
  if (q.error) throw q.error;
  return q.data || [];
}
async function upgradeSummaries() {
  const ids = Object.keys(st.summary || {});
  if (!ids.length || !user) return 0;
  let n = 0;
  for (let i = 0; i < ids.length; i += 80) {
    const slice = ids.slice(i, i + 80);
    const { data, error } = await sb.db.getDocsByIds('unit', slice);
    if (error) throw error;
    if (data && data.length) n += await applyRows(data, true);
    await yieldThread();
  }
  return n;
}
async function prefetchRooms() {
  if (!W.ROOM_SUMMARY || !needsPreview()) return;
  let from = 0;
  for (;;) {
    if (!user) return;
    const data = await fetchPreviewPage(from);
    if (!data.length) break;
    const n = applySummaries(data);
    if (n) queueAppRefresh(true);
    if (data.length < PREVIEW_PAGE) break;
    from += data.length;
    await yieldThread();
  }
  const upgraded = await upgradeSummaries();
  if (upgraded) queueAppRefresh(true);
}
function startPreview() {
  if (previewing || !needsPreview()) return previewing;
  previewing = prefetchRooms().catch(e => console.warn('room summary', e)).finally(() => { previewing = null; });
  return previewing;
}

/* ---------- main loop ---------- */
let runStart = 0, gen = 0, wantFull = false;
/* v9.66: iOS can leave navigator.onLine false after the network is back (missed 'online' event).
   Before skipping a sync as offline, ask the server. A response of any status means online. */
let lastProbeAt = 0, lastProbeOk = false;
async function probeOnline() {
  if (navigator.onLine) return true;
  if (Date.now() - lastProbeAt < 15000) return lastProbeOk;
  lastProbeAt = Date.now();
  try {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 8000);
    await fetch(R2_ORIGIN + '/health', { method: 'GET', cache: 'no-store', mode: 'cors', credentials: 'omit', signal: ac.signal });
    clearTimeout(t);
    lastProbeOk = true;
    try { if (typeof W.updateOnlineStatus === 'function') { const b = document.getElementById('offlineBanner'); if (b) b.classList.remove('show'); } } catch (e) {}
  } catch (e) { lastProbeOk = false; }
  return lastProbeOk;
}
async function sync(opts = {}) {
  if (opts.full) wantFull = true;
  if (!user) return setStatus('off');
  if (!navigator.onLine && !(await probeOnline())) return setStatus('offline');
  if ((running || draining) && now() - runStart < 180000) { again = true; return; }
  const my = ++gen; running = true; runStart = now(); setStatus('busy', 'กำลังซิงก์...');
  let held = false, gotChanges = 0;
  localFull = null;
  try {
    await stReady;
    if (STORE && STORE.isDegraded()) throw new Error('ฐานข้อมูลในเครื่องยังไม่พร้อม ปิดแล้วเปิดแอปใหม่');
    try { if (typeof W.ensureDB === 'function') await W.ensureDB(); } catch (e) { console.warn('sync: IndexedDB not ready', e); }
    // A full pull runs only when the saved server_at cursor cannot be trusted
  // (new login, other account, never synced, or the last pull is stale).
  // Opening an updated app keeps the cursor and asks for rows newer than it.
    stripInferredPhotoDeletes();
    const S = photoSafety();
    if (needsPreview()) startPreview();
    const fullFirst = !!(opts.full || wantFull || (S && S.needsFullPullBeforePush(st, { uid: user.id, login: loginPull, sessionPulled, now: now() })));
    if (fullFirst) {
      loginPull = false; wantFull = false;
      if (!uiBusy() || !st.init) {
        // A full device storage must not stop pending items from going up. The server keeps the
        // newer rev, so pushing after a partial pull cannot overwrite a newer cloud copy.
        try { gotChanges += await pull({ full: true }); sessionPulled = true; st.init = true; saveSt(); }
        catch (e) { if (!e || !e.maxQuota) throw e; localFull = e; console.warn('sync: full pull could not be written locally; pushing anyway', e); }
      }
      else { held = true; again = true; }
    }
    if (held && fullFirst) {
      const chip = chipNow(false, true);
      setStatus(chip.state, chip.detail);
      return;
    }
    scanLS(); await scanPhotos(); saveSt();
    await push();
    if (!fullFirst && !uiBusy()) {
      try { gotChanges += await pull({ full: false }); sessionPulled = true; }
      catch (e) { if (!e || !e.maxQuota) throw e; localFull = e; console.warn('sync: pull could not be written locally', e); }
    }
    else if (!fullFirst && uiBusy()) { held = true; again = true; }
    if (my !== gen) return;
    await drainPhotos();
    if (my !== gen) return;
    st.lastPush = now();
    fullAt = localFull ? now() : 0;
    if (localFull) { saveSt(); setStatus('error', 'พื้นที่เก็บข้อมูลในเครื่องเต็ม: ส่งข้อมูลขึ้นคลาวด์แล้ว แต่ดึงข้อมูลลงเครื่องไม่ครบ'); return; }
    st.last = now(); saveSt();
    if (appRefreshTimer || gotChanges) queueAppRefresh(true);
    try { FX.injectTools && FX.injectTools(); } catch (e) {}
    const chip = chipNow(false, held);
    setStatus(chip.state, chip.detail);
    if (!filling) { filling = true; fillFulls().then(() => { const c = chipNow(false, false); setStatus(c.state, c.detail); }).catch(() => {}).finally(() => { filling = false; }); }
  } catch (e) { console.warn('sync failed', e); const m = String(e && e.message || e); const isAbort = (e && e.name === 'AbortError') || /aborted|timeout/i.test(m); setStatus(navigator.onLine ? 'error' : 'offline', isAbort ? 'เชื่อมต่อช้า ระบบจะลองใหม่อัตโนมัติ' : m); }
  finally { if (my === gen) { running = false; if (again) { again = false; schedule(3000); } } }
}
function schedule(ms) { if (!user) return; clearTimeout(timer); timer = setTimeout(sync, ms); }

/* ---------- hooks ---------- */
Storage.prototype.setItem = function (k, v) { if (this === LS && TRACKED.has(k)) { try { touchTracked(k, v); } catch (e) {} } const r = rawSet.call(this, k, v); if (this === LS && TRACKED.has(k)) schedule(1500); return r; };
Storage.prototype.removeItem = function (k) { const r = rawRemove.call(this, k); if (this === LS && TRACKED.has(k)) schedule(1500); return r; };
if (typeof W.tx === 'function') {
  const _tx = W.tx;
  W.tx = function (mode) {
    const store = _tx.apply(this, arguments);
    if (mode !== 'readwrite' || !store) return store;
    schedule(2500);
    if (store.__noted) return store;
    const put = store.put.bind(store), add = store.add.bind(store);
    store.put = function (v, key) { try { notePhotoEdited(v && v.id != null ? v.id : key); } catch (e) {} return put(v, key); };
    store.add = function (v, key) { try { notePhotoEdited(v && v.id != null ? v.id : key); } catch (e) {} return add(v, key); };
    store.__noted = true;
    return store;
  };
}
addEventListener('online', () => schedule(500));
addEventListener('offline', () => setStatus(user ? 'offline' : 'off'));
let lastWakeAt = 0;
const wake = () => { if (document.visibilityState === 'hidden') return; const t = now(); if (t - lastWakeAt < 1500) return; lastWakeAt = t; schedule(400); };
document.addEventListener('visibilitychange', wake);
addEventListener('focus', wake); addEventListener('pageshow', wake);
// iOS Home Screen apps sometimes resume without any event: a touch after >30s idle also triggers a pull
document.addEventListener('touchstart', () => { if (user && now() - (st.pulled || 0) > 30000) schedule(200); }, { passive: true });
// When device storage was full on the last run, the 30 s timer backs off to 10 min (edits still sync at once).
let fullAt = 0;
setInterval(() => { if (user && document.visibilityState !== 'hidden' && !(fullAt && now() - fullAt < 600000)) sync(); }, 30000);

sb.auth.onAuthStateChange((ev, session) => { stReady.then(() => onAuth(ev, session)); });
function onAuth(ev, session) {
  const u = session && session.user;
  if (u && (!user || user.id !== u.id)) {
    if (st.uid !== u.id) { st = fresh(u.id); saveSt(); }
    user = u; loginPull = true; sessionPulled = false; setStatus('pending', 'กำลังดึงข้อมูลก่อนส่ง'); if (needsPreview()) startPreview(); schedule(300);
  } else if (!u && user) { user = null; setStatus('off'); }
  else if (!u) setStatus('off');
  if (ev === 'PASSWORD_RECOVERY') setTimeout(() => open('setpw'), 300);
  try { window.PHOTO_RESTORE && PHOTO_RESTORE.syncOwner(u || null); } catch (e) {}
  render();
}

/* ---------- UI ---------- */
const LABEL = { off: ['off', 'ยังไม่ซิงก์'], offline: ['offline', 'ออฟไลน์'], busy: ['cloud', 'กำลังซิงก์'], ok: ['check', 'ซิงก์แล้ว'], pending: ['upload', 'รอซิงก์'], error: ['error', 'ซิงก์ไม่สำเร็จ'] };
const CHIP_SVG = {
  off: '<path d="m2 2 20 20"/><path d="M5.8 5.8A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.3-.2"/><path d="M21.5 16.5A4.5 4.5 0 0 0 18 10h-1.3A8 8 0 0 0 9.5 4"/>',
  offline: '<path d="M12 20h.01"/><path d="M8.5 16.4a5 5 0 0 1 7 0"/><path d="m2 2 20 20"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  upload: '<path d="M12 13V3"/><path d="m8 7 4-4 4 4"/><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  error: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>'
};
let progress = null, sheetPaintAt = 0;
function readFraction(text) {
  const m = String(text || '').match(/(\d+)\s*\/\s*(\d+)/);
  if (!m) return null;
  const label = String(text).replace(m[0], '').trim();
  return { done: Number(m[1]), total: Number(m[2]), label: label || 'กำลังซิงก์' };
}
function chipMarkup(kind) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (CHIP_SVG[kind] || CHIP_SVG.cloud) + '</svg>';
}
function paintChip() {
  const c = document.getElementById('syncChip');
  if (!c) return;
  const pair = LABEL[status] || LABEL.off;
  const icon = pair[0], label = pair[1];
  c.classList.toggle('sync-busy', status === 'busy');
  c.setAttribute('aria-label', label);
  if (c.dataset.state === status && c.dataset.icon === icon) return;
  c.dataset.state = status;
  c.dataset.icon = icon;
  c.innerHTML = chipMarkup(icon);
}
function paintProgress() {
  const box = document.getElementById('syncProgress');
  if (!box) return;
  const on = status === 'busy' && progress && progress.total > 0;
  box.classList.toggle('hidden', !on);
  if (!on) return;
  const pct = Math.max(0, Math.min(100, Math.round(progress.done / progress.total * 100)));
  const fill = document.getElementById('syncProgressFill');
  const lab = document.getElementById('syncProgressLabel');
  const num = document.getElementById('syncProgressPct');
  if (fill) fill.style.width = pct + '%';
  if (lab) lab.textContent = progress.label || 'กำลังซิงก์';
  if (num) num.textContent = pct + '%';
}
function setStatus(s, d) {
  const prev = status;
  status = s;
  if (d !== undefined) detail = d;
  else if (s !== 'busy') detail = '';
  if (s === 'busy') progress = readFraction(detail);
  else progress = null;
  paintChip();
  const sheet = document.getElementById('syncPanel');
  if (!sheet) return;
  const t = Date.now();
  if (s !== prev || !document.getElementById('syncProgress')) { render(); sheetPaintAt = s === 'busy' ? 0 : t; return; }
  if (t - sheetPaintAt < 2000) return;
  sheetPaintAt = t;
  paintProgress();
}
let view = 'login';
function render() {
  const el = document.getElementById('syncPanel');
  if (el) el.innerHTML = body();
  paintProgress();
  try {
    const panel = document.getElementById('syncPanel');
    if (window.lucide && panel && lucide.createIcons) lucide.createIcons({ root: panel });
  } catch (e) {
    try { lucide.createIcons(); } catch (e2) {}
  }
}
const inp = 'w-full rounded-xl border border-slate-700 bg-white px-3 py-2.5 text-sm mt-1';
const btn = 'w-full py-3 rounded-full bg-brick-500 text-white text-sm font-semibold mt-3 active:scale-[0.98]';
const btn2 = 'w-full py-2.5 rounded-full bg-slate-100 text-slate-600 text-xs font-semibold mt-2';
function body() {
  if (user) {
    const pair = LABEL[status] || LABEL.off;
    const tx = pair[1];
    const pend = Object.keys(st.dirty).length;
    const quiet = (status === 'busy' && progress) ? '' : detail;
    if (view === 'setpw') return `<label class="block text-xs text-slate-500">ตั้งรหัสผ่านใหม่ (อย่างน้อย 8 ตัว)<input id="syPw2" type="password" autocomplete="new-password" class="${inp}"></label><button onclick="SYNC.setPw()" class="${btn}">บันทึกรหัสผ่าน</button><button onclick="SYNC.view('')" class="${btn2}">ยกเลิก</button>`;
    return `<div class="bg-white border border-slate-700 rounded-2xl p-3"><p class="text-[11px] text-slate-500">บัญชี</p><p class="text-sm font-semibold break-all">${E(user.email)}</p>
      <div class="flex items-center gap-2 mt-2 text-xs"><i data-lucide="cloud" class="w-4 h-4 text-brick-600"></i><b>${tx}</b><span class="text-slate-400">${E(quiet)}</span></div>
      <div id="syncProgress" class="mt-3${status === 'busy' && progress && progress.total ? '' : ' hidden'}"><div class="flex justify-between text-[10px] text-slate-400 mb-1"><span id="syncProgressLabel">${E(progress && progress.label || 'กำลังซิงก์')}</span><span id="syncProgressPct">0%</span></div><div class="bar-track"><div id="syncProgressFill" class="bar-fill" style="width:0%"></div></div></div>
      <p class="text-[10px] text-slate-400 mt-1">ซิงก์ล่าสุด ${st.last ? new Date(st.last).toLocaleString('th-TH') : '-'} · ดึงข้อมูลล่าสุด ${st.pulled ? new Date(st.pulled).toLocaleTimeString('th-TH') : '-'}${pend ? ` · รอส่ง ${pend} รายการ` : ''}</p></div>
      <p class="text-[11px] text-slate-500 mt-3 leading-relaxed">ซิงก์: ห้อง/ประกาศ (รวมสัญญา) · ลูกค้า · นัดหมาย · ค่าคอม · การตั้งค่า · รูปห้อง · รูปโปรไฟล์ — เก็บแบบส่วนตัว เห็นได้เฉพาะบัญชีนี้</p>
      ${st.unitHold ? `<button onclick="SYNC.confirmUnits()" class="${btn}">ยืนยันส่ง ${st.unitHold} ห้องที่ต่างจากคลาวด์</button>` : `<button onclick="SYNC.full()" class="${btn}">ซิงก์ตอนนี้ (ดึงข้อมูลทั้งหมด)</button>`}
      <button onclick="SYNC.logout()" class="${btn2}">ออกจากระบบ (ข้อมูลในเครื่องยังอยู่)</button>`;
  }
  const em = E(rawGet('max_sync_email') || 'bandit.kmc23@gmail.com');
  if (view === 'firstpw') return `<p class="text-xs text-slate-700 leading-relaxed font-medium">ตั้งรหัสผ่านใหม่สำหรับระบบคลาวด์ใหม่ (อย่างน้อย 8 ตัวอักษร)</p>
      <p class="text-[11px] text-slate-500 mt-1">บัญชี: <b>${em}</b> · ตั้งครั้งเดียวแล้วใช้เข้าสู่ระบบได้ทุกเครื่อง</p>
      <label class="block text-xs text-slate-500 mt-3">รหัสผ่านใหม่ (อย่างน้อย 8 ตัวอักษร)<input id="syFirstPw" type="password" autocomplete="new-password" class="${inp}"></label>
      <label class="block text-xs text-slate-500 mt-2">ยืนยันรหัสผ่านอีกครั้ง<input id="syFirstPw2" type="password" autocomplete="new-password" class="${inp}"></label>
      <button onclick="SYNC.setFirstPw()" class="${btn}">ตั้งรหัสผ่านและเข้าสู่ระบบ</button>
      <button onclick="SYNC.view('login')" class="${btn2}">กลับ</button>
      <p id="syMsg" class="text-xs text-rose-600 mt-2"></p>`;
  return `<p class="text-xs text-slate-600 leading-relaxed">เข้าสู่ระบบคลาวด์ Cloudflare เพื่อซิงก์ข้อมูลส่วนตัวทุกเครื่อง · หากเข้าสู่ระบบครั้งแรกบนคลาวด์ใหม่ กดเข้าสู่ระบบแล้วตั้งรหัสผ่านได้เลย</p>
    <label class="block text-xs text-slate-500 mt-3">อีเมล<input id="syEmail" type="email" autocomplete="username" class="${inp}" value="${em}" placeholder="you@email.com"></label>
    <label class="block text-xs text-slate-500 mt-2">รหัสผ่าน (อย่างน้อย 8 ตัว)<input id="syPw" type="password" autocomplete="current-password" class="${inp}"></label>
    <button onclick="SYNC.login()" class="${btn}">เข้าสู่ระบบ</button>
    <button onclick="SYNC.startFirstPw()" class="${btn2}">เข้าสู่ระบบครั้งแรก? ตั้งรหัสผ่านใหม่</button>
    <p id="syMsg" class="text-xs text-rose-600 mt-2"></p>`;
}
const $ = id => document.getElementById(id);
const msg = (t, ok) => { const m = $('syMsg'); if (m) { m.className = 'text-xs mt-2 ' + (ok ? 'text-emerald-600' : 'text-rose-600'); m.textContent = t; } };
const thErr = e => { const s = String(e && e.message || e); if (/invalid email or password|Invalid login/i.test(s)) return 'อีเมลหรือรหัสผ่านไม่ถูกต้อง'; if (/already set|already registered/i.test(s)) return 'บัญชีนี้ตั้งรหัสผ่านแล้ว กรุณากด "เข้าสู่ระบบ"'; if (/registration closed/i.test(s)) return 'ไม่พบบัญชีนี้ในระบบ'; if (/at least 8|Password should/i.test(s)) return 'รหัสผ่านสั้นเกินไป (อย่างน้อย 8 ตัวอักษร)'; if (/fetch|network/i.test(s)) return 'เชื่อมต่อไม่ได้ ตรวจอินเทอร์เน็ต'; return s; };
const creds = () => { const email = ($('syEmail') && $('syEmail').value || rawGet('max_sync_email') || '').trim().toLowerCase(), password = $('syPw') ? $('syPw').value : ''; if (email) rawSet.call(LS, 'max_sync_email', email); return { email, password }; };
function open(v) { view = v || (user ? '' : 'login'); FX.open(FX.sheetHead('บัญชี & ซิงก์คลาวด์', 'Cloudflare D1 + R2 · ซิงก์อัตโนมัติ') + '<div id="syncPanel"></div>'); render(); }
W.SYNC = {
  open, view: v => { view = v; render(); }, now: () => sync(), full: () => { resetPhotoQueue(); sync({ full: true }); }, chip: () => { open(); if (user) schedule(400); },
  confirmUnits() { st.bulkUnitPushAt = now(); st.unitHold = 0; saveSt(); sync(); },
  fullBlob, notePhotoDeleted, notePhotoEdited, uploadBlob, restorePhoto,
  holdRestores: v => { photoRestoreHold = !!v; },
  rememberUpload(id, sig) { st.up[id] = sig; saveSt(); },
  forgetUpload(id) { delete st.up[id]; saveSt(); },
  photoPath: id => user ? path(id) : '',
  status: () => status, state: () => st, client: sb, user: () => user,
  async login() {
    const c = creds();
    if (!c.email) return msg('กรอกอีเมลก่อน');
    msg('กำลังตรวจสอบ...', true);
    const stInfo = await sb.auth.status(c.email);
    if (stInfo && stInfo.needs_password) {
      if (c.password && c.password.length >= 8) {
        const { error } = await sb.auth.setPassword(c);
        if (error) return msg(thErr(error));
        T('ตั้งรหัสผ่านและเข้าสู่ระบบแล้ว · เริ่มซิงก์'); view = ''; render(); return;
      }
      view = 'firstpw'; render();
      msg('ตั้งรหัสผ่านใหม่สำหรับระบบคลาวด์ใหม่ (อย่างน้อย 8 ตัวอักษร)', true);
      return;
    }
    if (!c.password) return msg('กรอกรหัสผ่าน');
    msg('กำลังเข้าสู่ระบบ...', true);
    const { error } = await sb.auth.signInWithPassword(c);
    if (error && error.code === 'password_not_set') {
      view = 'firstpw'; render();
      msg('ตั้งรหัสผ่านใหม่สำหรับระบบคลาวด์ใหม่ (อย่างน้อย 8 ตัวอักษร)', true);
      return;
    }
    if (error) return msg(thErr(error));
    T('เข้าสู่ระบบแล้ว · เริ่มซิงก์'); view = ''; render();
  },
  async startFirstPw() {
    const c = creds();
    if (!c.email) return msg('กรอกอีเมลก่อน');
    msg('กำลังตรวจสอบบัญชี...', true);
    const stInfo = await sb.auth.status(c.email);
    if (!stInfo || !stInfo.exists) return msg('ไม่พบบัญชีนี้ในระบบ');
    if (!stInfo.needs_password) return msg('บัญชีนี้ตั้งรหัสผ่านแล้ว กรุณากรอกรหัสผ่านแล้วกดเข้าสู่ระบบ');
    view = 'firstpw'; render();
  },
  async setFirstPw() {
    const email = (rawGet('max_sync_email') || 'bandit.kmc23@gmail.com').trim().toLowerCase();
    const p1 = $('syFirstPw') ? $('syFirstPw').value : '';
    const p2 = $('syFirstPw2') ? $('syFirstPw2').value : '';
    if (p1.length < 8) return msg('รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร');
    if (p1 !== p2) return msg('รหัสผ่านทั้งสองช่องไม่ตรงกัน');
    msg('กำลังตั้งรหัสผ่านและเข้าสู่ระบบ...', true);
    const { error } = await sb.auth.setPassword({ email, password: p1 });
    if (error) return msg(thErr(error));
    T('ตั้งรหัสผ่านและเข้าสู่ระบบแล้ว · เริ่มซิงก์'); view = ''; render();
  },
  async signup() { return W.SYNC.startFirstPw(); },
  noteUnitDeleted(id) { stReady.then(() => { noteUnitDeleted(id); schedule(1500); }); },
  async logout() { if (!confirm('ออกจากระบบ? ข้อมูลในเครื่องยังอยู่ครบ แต่จะไม่ซิงก์จนกว่าจะเข้าสู่ระบบใหม่')) return; await sb.auth.signOut(); st = fresh(null); saveSt(); view = 'login'; render(); }
};
try { FX.addTool({ label: 'บัญชี & ซิงก์', icon: 'cloud', action: 'SYNC.open()' }); FX.injectTools && FX.injectTools(); } catch (e) {}
setStatus('off');
})();
