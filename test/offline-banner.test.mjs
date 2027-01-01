import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import vm from 'vm';
const read = f => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');

function setup(mode = 'ok') {
  const html = read('index.html'), sync = read('sync.js');
  const a = html.indexOf('// v9.68: shared by the banner');
  const b = html.indexOf("window.addEventListener('online', updateOnlineStatus);");
  assert.ok(a >= 0 && b > a);
  const sa = sync.indexOf('async function probeOnline()');
  const sb = sync.indexOf('async function sync(opts = {})');
  assert.ok(sa >= 0 && sb > sa);
  const classes = new Set();
  const banner = { classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) } };
  const env = { mode, calls: 0, now: 1000000, release: null };
  const ctx = {
    navigator: { onLine: false },
    document: { getElementById: id => id === 'offlineBanner' ? banner : null },
    Date: { now: () => env.now },
    AbortController,
    setTimeout: (fn, ms) => setTimeout(fn, ms >= 5000 ? 5 : ms),
    clearTimeout,
    fetch: (url, opts) => {
      env.calls++; env.url = url; env.opts = opts;
      if (env.mode === 'fail') return Promise.reject(new Error('network'));
      if (env.mode === 'hang') return new Promise(() => {});
      if (env.mode === 'wait') return new Promise(res => { env.release = () => res({ ok: true, status: 200 }); });
      return Promise.resolve({ ok: true, status: 200 });
    }
  };
  ctx.window = ctx; ctx.W = ctx;
  vm.createContext(ctx);
  vm.runInContext(html.slice(a, b) + '\n' + sync.slice(sa, sb), ctx);
  return { ctx, env, shown: () => classes.has('show') };
}

test('v9.68 / sw v107', () => {
  assert.match(read('index.html'), /const APP_VERSION = '9\.68'/);
  assert.match(read('index.html'), /sync\.js\?v=64/);
  assert.match(read('sw.js'), /const VERSION = 'v107'/);
});

test('false offline: banner stays hidden when /health answers, and burst events share one probe', async () => {
  const { ctx, env, shown } = setup('wait');
  const ps = [ctx.updateOnlineStatus(), ctx.updateOnlineStatus(), ctx.probeOnline()];
  assert.equal(shown(), false);
  assert.equal(env.calls, 1);
  assert.equal(env.url, 'https://max-agent-photos.max-agent-kmc.workers.dev/health');
  assert.equal(env.opts.cache, 'no-store');
  env.release();
  await Promise.all(ps);
  assert.equal(shown(), false);
  await ctx.updateOnlineStatus();
  assert.equal(env.calls, 1);
  assert.equal(shown(), false);
});

test('banner shows when /health fails or times out, and hides when it recovers', async () => {
  const { ctx, env, shown } = setup('fail');
  await ctx.updateOnlineStatus();
  assert.equal(shown(), true);
  assert.equal(await ctx.probeOnline(), false);
  assert.equal(env.calls, 1);

  env.mode = 'ok'; env.now += 10001;
  assert.equal(await ctx.probeOnline(), true);
  assert.equal(shown(), false);

  env.mode = 'hang'; env.now += 10001;
  await ctx.updateOnlineStatus();
  assert.equal(shown(), true);
  assert.equal(await ctx.probeOnline(), false);

  ctx.navigator.onLine = true;
  const before = env.calls;
  await ctx.updateOnlineStatus();
  assert.equal(shown(), false);
  assert.equal(env.calls, before);
});
