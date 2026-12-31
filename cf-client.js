/* MAX Agent — Cloudflare D1 + R2 Auth & Data API client (zero external deps).
   Session stored in localStorage under 'max_cf_auth' with automatic JWT refresh. */
(function (root) {
'use strict';

var API_ORIGIN = 'https://max-agent-photos.max-agent-kmc.workers.dev';
var STORAGE_KEY = 'max_cf_auth';
var REFRESH_SKEW_SEC = 300; // refresh 5 min before access_token expiry

function createClient(opts) {
  opts = opts || {};
  var origin = (opts.origin || API_ORIGIN).replace(/\/$/, '');
  var storage = opts.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  var fetchFn = opts.fetch || (typeof fetch !== 'undefined' ? fetch.bind(root) : null);
  var listeners = [];
  var refreshInFlight = null;
  var refreshTimer = null;

  function loadSession() {
    if (!storage) return null;
    try {
      var raw = storage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || !s.access_token || !s.user || !s.user.id) return null;
      return s;
    } catch (e) { return null; }
  }

  function saveSession(s) {
    if (!storage) return;
    try {
      if (!s) storage.removeItem(STORAGE_KEY);
      else storage.setItem(STORAGE_KEY, JSON.stringify(s));
    } catch (e) {}
  }

  function notify(ev, session) {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](ev, session); } catch (e) { console.warn('cf-auth listener:', e); }
    }
  }

  async function reqJson(path, init) {
    init = init || {};
    var ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var ms = init.timeoutMs || 30000;
    var t = ac ? setTimeout(function () { ac.abort(); }, ms) : null;
    try {
      var res = await fetchFn(origin + path, {
        method: init.method || 'GET',
        headers: init.headers || {},
        body: init.body,
        signal: ac ? ac.signal : undefined,
      });
      var data = await res.json().catch(function () { return null; });
      return { ok: res.ok, status: res.status, data: data };
    } catch (e) {
      return { ok: false, status: 0, data: { error: e && e.message ? e.message : 'network error' } };
    } finally {
      if (t) clearTimeout(t);
    }
  }

  function isExpiring(s) {
    if (!s || !s.expires_at) return false;
    var nowSec = Math.floor(Date.now() / 1000);
    return Number(s.expires_at) - nowSec <= REFRESH_SKEW_SEC;
  }

  async function refreshSession() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async function () {
      var cur = loadSession();
      if (!cur || !cur.refresh_token) return null;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return cur;
      var r = await reqJson('/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: cur.refresh_token }),
      });
      if (!r.ok || !r.data || !r.data.access_token) {
        if (r.status === 401 || r.status === 403) {
          saveSession(null);
          notify('SIGNED_OUT', null);
          return null;
        }
        return cur; // transient network error: keep existing session
      }
      var next = {
        access_token: r.data.access_token,
        refresh_token: r.data.refresh_token || cur.refresh_token,
        expires_at: r.data.expires_at,
        user: r.data.user || cur.user,
      };
      saveSession(next);
      notify('TOKEN_REFRESHED', next);
      return next;
    })().finally(function () { refreshInFlight = null; });
    return refreshInFlight;
  }

  async function getSession() {
    var s = loadSession();
    if (!s) return { data: { session: null }, error: null };
    if (isExpiring(s) && s.refresh_token) {
      s = await refreshSession();
    }
    return { data: { session: s }, error: null };
  }

  async function getAccessToken() {
    var r = await getSession();
    return (r.data && r.data.session && r.data.session.access_token) || '';
  }

  function armRefreshTimer() {
    if (refreshTimer || typeof setInterval === 'undefined') return;
    refreshTimer = setInterval(function () {
      var s = loadSession();
      if (s && isExpiring(s) && s.refresh_token) refreshSession();
    }, 15 * 60 * 1000);
    if (refreshTimer && refreshTimer.unref) refreshTimer.unref();
  }

  async function authHeaders() {
    var tok = await getAccessToken();
    if (!tok) return null;
    return { Authorization: 'Bearer ' + tok };
  }

  async function authedReq(path, init) {
    init = init || {};
    var h = await authHeaders();
    if (!h) return { ok: false, status: 401, data: { error: 'not signed in' } };
    var merged = Object.assign({}, init.headers || {}, h);
    var r = await reqJson(path, Object.assign({}, init, { headers: merged }));
    if (r.status === 401) {
      var refreshed = await refreshSession();
      if (refreshed && refreshed.access_token) {
        merged.Authorization = 'Bearer ' + refreshed.access_token;
        r = await reqJson(path, Object.assign({}, init, { headers: merged }));
      }
    }
    return r;
  }

  var auth = {
    async status(email) {
      var r = await reqJson('/auth/status?email=' + encodeURIComponent(String(email || '').trim().toLowerCase()));
      if (!r.ok) return { exists: false, needs_password: false, error: r.data && r.data.error };
      return r.data || { exists: false, needs_password: false };
    },
    async setPassword(creds) {
      var r = await reqJson('/auth/set-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: creds.email, password: creds.password }),
      });
      if (!r.ok || !r.data || !r.data.access_token) {
        return { data: { session: null, user: null }, error: { message: (r.data && r.data.error) || 'ตั้งรหัสผ่านไม่สำเร็จ', code: r.data && r.data.code, status: r.status } };
      }
      var s = { access_token: r.data.access_token, refresh_token: r.data.refresh_token, expires_at: r.data.expires_at, user: r.data.user };
      saveSession(s);
      armRefreshTimer();
      notify('SIGNED_IN', s);
      return { data: { session: s, user: s.user }, error: null };
    },
    async signInWithPassword(creds) {
      var r = await reqJson('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: creds.email, password: creds.password }),
      });
      if (!r.ok || !r.data || !r.data.access_token) {
        return { data: { session: null, user: null }, error: { message: (r.data && r.data.error) || 'เข้าสู่ระบบไม่สำเร็จ', code: r.data && r.data.code, status: r.status } };
      }
      var s = { access_token: r.data.access_token, refresh_token: r.data.refresh_token, expires_at: r.data.expires_at, user: r.data.user };
      saveSession(s);
      armRefreshTimer();
      notify('SIGNED_IN', s);
      return { data: { session: s, user: s.user }, error: null };
    },
    async signUp(creds) {
      return auth.setPassword(creds);
    },
    async signOut() {
      try {
        var h = await authHeaders();
        if (h) await reqJson('/auth/logout', { method: 'POST', headers: h });
      } catch (e) {}
      saveSession(null);
      notify('SIGNED_OUT', null);
      return { error: null };
    },
    getSession: getSession,
    getAccessToken: getAccessToken,
    refreshSession: refreshSession,
    onAuthStateChange: function (cb) {
      listeners.push(cb);
      armRefreshTimer();
      getSession().then(function (r) {
        try { cb('INITIAL_SESSION', r.data.session); } catch (e) { console.warn(e); }
      });
      return { data: { subscription: { unsubscribe: function () { var i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); } } } };
    },
  };

  var db = {
    async pull(since, limit) {
      var q = '/api/user_docs?since=' + encodeURIComponent(since || '1970-01-01T00:00:00Z') + '&limit=' + (limit || 400);
      var r = await authedReq(q);
      if (!r.ok) return { data: null, error: new Error((r.data && r.data.error) || ('pull HTTP ' + r.status)) };
      return { data: (r.data && r.data.rows) || [], error: null };
    },
    async push(rows, opts) {
      var r = await authedReq('/api/sync/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts && opts.confirmBulkUnitDelete === true ? { rows: rows, confirmBulkUnitDelete: true } : { rows: rows }),
      });
      if (!r.ok) return { data: null, error: new Error((r.data && r.data.error) || ('push HTTP ' + r.status)) };
      return { data: (r.data && r.data.conflicts) || [], error: null };
    },
    async getDoc(kind, id) {
      var r = await authedReq('/api/user_docs?kind=' + encodeURIComponent(kind) + '&id=' + encodeURIComponent(id));
      if (!r.ok) return { data: null, error: new Error((r.data && r.data.error) || ('getDoc HTTP ' + r.status)) };
      return { data: (r.data && r.data.row) || null, error: null };
    },
    async getDocsByIds(kind, ids) {
      if (!ids || !ids.length) return { data: [], error: null };
      var r = await authedReq('/api/user_docs?kind=' + encodeURIComponent(kind) + '&ids=' + encodeURIComponent(ids.join(',')));
      if (!r.ok) return { data: null, error: new Error((r.data && r.data.error) || ('getDocsByIds HTTP ' + r.status)) };
      return { data: (r.data && r.data.rows) || [], error: null };
    },
    async listDocs(kind, opts) {
      opts = opts || {};
      var q = '/api/user_docs?kind=' + encodeURIComponent(kind);
      if (opts.deleted === false) q += '&deleted=false';
      else if (opts.deleted === true) q += '&deleted=true';
      if (opts.limit) q += '&limit=' + opts.limit;
      if (opts.offset) q += '&offset=' + opts.offset;
      var r = await authedReq(q);
      if (!r.ok) return { data: null, error: new Error((r.data && r.data.error) || ('listDocs HTTP ' + r.status)) };
      return { data: (r.data && r.data.rows) || [], error: null };
    },
    async unitListSummary(offset, limit) {
      var q = '/api/unit_list_summary?offset=' + (offset || 0) + '&limit=' + (limit || 1000);
      var r = await authedReq(q);
      if (!r.ok) return { data: null, error: new Error((r.data && r.data.error) || ('summary HTTP ' + r.status)) };
      return { data: (r.data && r.data.rows) || [], error: null };
    },
  };

  return { origin: origin, auth: auth, db: db, isCloudflare: true };
}

var api = {
  API_ORIGIN: API_ORIGIN,
  STORAGE_KEY: STORAGE_KEY,
  createClient: createClient,
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (root) root.MAX_CF = api;
})(typeof window !== 'undefined' ? window : globalThis);
