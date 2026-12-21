import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MAX_CF = require('../cf-client.js');
const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

function memStorage() {
  const m = new Map();
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: k => { m.delete(k); },
    _map: m,
  };
}

function jsonResp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test('MAX_CF auth: first-time status, password_not_set, setPassword, and signOut', async () => {
  const storage = memStorage();
  const calls = [];
  const events = [];
  const now = Math.floor(Date.now() / 1000);
  const fetchMock = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null, headers: init.headers || {} });
    if (url.endsWith('/auth/status?email=bandit.kmc23%40gmail.com')) {
      return jsonResp(200, { exists: true, needs_password: true });
    }
    if (url.endsWith('/auth/login')) {
      return jsonResp(403, { error: 'password not set yet', code: 'password_not_set' });
    }
    if (url.endsWith('/auth/set-password')) {
      return jsonResp(200, {
        user: { id: '051c9fdb-a563-4b3c-8a33-2e3661d7b4cc', email: 'bandit.kmc23@gmail.com', role: 'owner' },
        access_token: 'tok-1',
        refresh_token: 'ref-1',
        expires_at: now + 3600,
      });
    }
    if (url.endsWith('/auth/logout')) return jsonResp(200, { ok: true });
    return jsonResp(404, { error: 'not found' });
  };

  const client = MAX_CF.createClient({ origin: 'https://api.test', storage, fetch: fetchMock });
  client.auth.onAuthStateChange((ev, s) => events.push({ ev, uid: s && s.user && s.user.id }));

  const st = await client.auth.status('bandit.kmc23@gmail.com');
  assert.equal(st.exists, true);
  assert.equal(st.needs_password, true);

  const loginRes = await client.auth.signInWithPassword({ email: 'bandit.kmc23@gmail.com', password: 'password123' });
  assert.equal(loginRes.error.code, 'password_not_set');

  const setRes = await client.auth.setPassword({ email: 'bandit.kmc23@gmail.com', password: 'password123' });
  assert.equal(setRes.error, null);
  assert.equal(setRes.data.user.id, '051c9fdb-a563-4b3c-8a33-2e3661d7b4cc');
  assert.ok(storage.getItem('max_cf_auth'));

  await client.auth.signOut();
  assert.equal(storage.getItem('max_cf_auth'), null);
  assert.ok(events.some(e => e.ev === 'SIGNED_IN' && e.uid === '051c9fdb-a563-4b3c-8a33-2e3661d7b4cc'));
  assert.ok(events.some(e => e.ev === 'SIGNED_OUT' && e.uid === null));
});

test('MAX_CF auth auto-refreshes expiring JWT and retries 401 on db calls', async () => {
  const storage = memStorage();
  const now = Math.floor(Date.now() / 1000);
  storage.setItem('max_cf_auth', JSON.stringify({
    access_token: 'old-tok',
    refresh_token: 'ref-1',
    expires_at: now + 60, // within 5 min skew -> triggers proactive refresh
    user: { id: 'owner-1', email: 'bandit.kmc23@gmail.com', role: 'owner' },
  }));

  let refreshCount = 0;
  let pullAuthHeader = '';
  const fetchMock = async (url, init = {}) => {
    if (url.endsWith('/auth/refresh')) {
      refreshCount++;
      return jsonResp(200, {
        access_token: 'fresh-tok',
        refresh_token: 'ref-2',
        expires_at: now + 7200,
        user: { id: 'owner-1', email: 'bandit.kmc23@gmail.com', role: 'owner' },
      });
    }
    if (url.includes('/api/user_docs?since=')) {
      pullAuthHeader = init.headers.Authorization;
      return jsonResp(200, { rows: [{ kind: 'unit', id: 'u1', data: { project: 'Hasu Haus' }, rev: 10, deleted: false, server_at: '2026-12-19T00:00:00Z' }] });
    }
    if (url.endsWith('/api/sync/push')) {
      const body = JSON.parse(init.body);
      assert.equal(body.rows.length, 1);
      return jsonResp(200, { conflicts: [{ r_kind: 'unit', r_id: 'u1' }], server_at: '2026-12-19T00:01:00Z' });
    }
    return jsonResp(404, { error: 'not found' });
  };

  const client = MAX_CF.createClient({ origin: 'https://api.test', storage, fetch: fetchMock });
  const pulled = await client.db.pull('2026-12-18T00:00:00Z', 400);
  assert.equal(refreshCount, 1);
  assert.equal(pullAuthHeader, 'Bearer fresh-tok');
  assert.equal(pulled.error, null);
  assert.equal(pulled.data.length, 1);
  assert.equal(pulled.data[0].data.project, 'Hasu Haus');

  const pushed = await client.db.push([{ kind: 'unit', id: 'u1', data: { project: 'Hasu Haus' }, rev: 9, deleted: false }]);
  assert.equal(pushed.error, null);
  assert.deepEqual(pushed.data, [{ r_kind: 'unit', r_id: 'u1' }]);
});

test('v9.61 wiring: Cloudflare Worker endpoints, sw v100, CSP keeps legacy Supabase img-src', () => {
  const html = read('index.html');
  assert.ok(html.includes("const APP_VERSION = '9.61'"));
  assert.ok(html.includes('<script src="cf-client.js?v=1"></script>'));
  assert.ok(!html.includes('vendor/supabase.js'));
  assert.ok(html.indexOf('cf-client.js?v=1') < html.indexOf('sync.js?v=58'));

  const sw = read('sw.js');
  assert.ok(sw.includes("const VERSION = 'v100'"));
  assert.ok(sw.includes("'cf-client.js'"));
  assert.ok(!sw.includes('vendor/supabase.js'));

  const sync = read('sync.js');
  assert.ok(!sync.includes('sb.from('));
  assert.ok(!sync.includes('sb.rpc('));
  assert.ok(!sync.includes('sb.storage'));
  assert.ok(sync.includes('ตั้งรหัสผ่านใหม่สำหรับระบบคลาวด์ใหม่'));

  const geo = read('geo.js');
  assert.ok(geo.includes('https://max-agent-photos.max-agent-kmc.workers.dev'));
  assert.ok(geo.includes('/api/projects'));

  for (const page of ['room.html', 'agent.html']) {
    const p = read(page);
    assert.ok(p.includes('https://max-agent-photos.max-agent-kmc.workers.dev'));
    assert.ok(p.includes('/api/share-room'));
    const imgSrc = (p.match(/img-src [^;"]+/) || [''])[0];
    assert.ok(imgSrc.includes('https://max-agent-photos.max-agent-kmc.workers.dev'));
    assert.ok(imgSrc.includes('https://ekpavjlebbclapjdupwf.supabase.co'));
  }
});

test('v9.61 share upload hardening: fullBlobOf CORS cache-bust retry & toJpeg Image fallback', () => {
  const html = read('index.html');
  assert.ok(html.includes("_c=1") && html.includes("cache: 'reload'"), 'fullBlobOf must retry with cache-bust on CORS cache poison');
  const feat = read('features.js');
  assert.ok(feat.includes('new Image()') && feat.includes('URL.createObjectURL'), 'toJpeg must have Image fallback for iOS Safari');
  assert.ok(feat.includes("src.type === 'image/jpeg'"), 'upload job must fall back to valid small JPEG blob');
});
