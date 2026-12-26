import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { Readable, Writable } from 'node:stream';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonode-feat-'));
process.env.AUTONODE_DEV = '1';
process.env.AUTONODE_CONFIG_DIR = path.join(tmp, 'etc');
process.env.AUTONODE_DATA_DIR = path.join(tmp, 'data');

const config = await import('../src/config.js');
const sites = await import('../src/sites.js');
const traffic = await import('../src/traffic.js');
const visitors = await import('../src/visitors.js');
const activity = await import('../src/activity.js');
const snapshots = await import('../src/snapshots.js');
const health = await import('../src/health.js');
const features = await import('../src/features.js');
const backup = await import('../src/backup.js');
const locks = await import('../src/locks.js');
const { siteEnv } = await import('../src/runner.js');
const { which } = await import('../src/util.js');

before(async () => {
  config.load();
  await sites.createSite({ name: 'shop', template: 'starter' });
  await sites.createSite({ name: 'blog', template: 'empty' });
  await sites.addHostname('shop', 'shop.com');
  await sites.addHostname('blog', 'blog.example.org');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/* ------------------------------------------------------------ data folder */

test('every site gets a DATA_DIR outside its code folder', () => {
  const env = siteEnv(sites.getSite('shop'));
  assert.equal(env.DATA_DIR, sites.siteDataDir('shop'));
  assert.ok(!env.DATA_DIR.startsWith(sites.siteDir('shop')));
  assert.ok(fs.existsSync(env.DATA_DIR));
});

/* --------------------------------------------------------------- traffic */

test('www handling and redirects', async () => {
  assert.equal(traffic.resolveHost('www.shop.com'), null, 'off by default');
  config.update((c) => (c.sites.shop.www = 'to-apex'));
  assert.equal(traffic.resolveHost('www.shop.com').redirectHost, 'shop.com');
  assert.equal(traffic.resolveHost('shop.com').redirectHost, undefined);
  config.update((c) => (c.sites.shop.www = 'to-www'));
  assert.equal(traffic.resolveHost('shop.com').redirectHost, 'www.shop.com');
  assert.equal(traffic.resolveHost('www.shop.com').site.name, 'shop');
  assert.deepEqual(traffic.publicHostnames(sites.getSite('shop')).sort(), ['shop.com', 'www.shop.com']);
  // Subdomains never get a www twin.
  config.update((c) => (c.sites.blog.www = 'to-apex'));
  assert.deepEqual(traffic.publicHostnames(sites.getSite('blog')), ['blog.example.org']);

  const s = { redirects: [{ from: '/old', to: '/new', code: 301 }, { from: '/blog/*', to: '/news/*', code: 302 }, { from: '/out', to: 'https://example.com/x', code: 301 }] };
  assert.deepEqual(traffic.matchRedirect(s, '/old', '?a=1'), { location: '/new?a=1', code: 301 });
  assert.deepEqual(traffic.matchRedirect(s, '/blog/2024/post', ''), { location: '/news/2024/post', code: 302 });
  assert.equal(traffic.matchRedirect(s, '/older', ''), null);
  assert.equal(traffic.matchRedirect(s, '/out', '').location, 'https://example.com/x');

  await assert.rejects(traffic.normalize({ redirects: [{ from: 'old', to: '/new' }] }, {}), /starting with \//);
  await assert.rejects(traffic.normalize({ redirects: [{ from: '/a*b', to: '/new' }] }, {}), /single \*/);
  await assert.rejects(traffic.normalize({ redirects: [{ from: '/a', to: 'javascript:alert(1)' }] }, {}), /must be a path/);
  await assert.rejects(traffic.normalize({ www: 'sideways' }, {}), /www/);
});

test('maintenance page escapes the site title and message', () => {
  const html = traffic.maintenancePage({ name: 'x', title: '<b>Shop</b>', maintenance: { message: '<script>alert(1)</script>' } });
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('&#60;b&#62;Shop'));
});

test('password protection: right, wrong, cache and lockout', async () => {
  const changes = await traffic.normalize({ access: { enabled: true, username: 'guest', password: 'secret-pw' } }, {});
  const site = { name: 'shop', ...changes };
  const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
  assert.equal(await traffic.checkAccess(site, basic('guest', 'secret-pw'), '1.1.1.1'), true);
  assert.equal(await traffic.checkAccess(site, basic('guest', 'secret-pw'), '1.1.1.1'), true); // cached path
  assert.equal(await traffic.checkAccess(site, basic('guest', 'nope'), '2.2.2.2'), false);
  assert.equal(await traffic.checkAccess(site, undefined, '2.2.2.2'), false);
  for (let i = 0; i < 10; i++) await traffic.checkAccess(site, basic('x', String(i)), '3.3.3.3');
  assert.equal(await traffic.checkAccess(site, basic('guest', 'secret-pw'), '3.3.3.3'), 'locked');
  // Turning it off keeps the hash for later but lets everyone in.
  const off = await traffic.normalize({ access: { enabled: false } }, site);
  assert.equal(await traffic.checkAccess({ ...site, ...off }, undefined, '9.9.9.9'), true);
  await assert.rejects(traffic.normalize({ access: { enabled: true, username: 'a', password: '123' } }, {}), /at least 6/);
});

/* -------------------------------------------------------------- visitors */

test('visitor stats: unique visitors, bots, pages and errors', () => {
  const ua = 'Mozilla/5.0 (Macintosh) Safari/605';
  visitors.record('blog', { status: 200, bytes: 1000, path: '/', ip: '10.0.0.1', ua });
  visitors.record('blog', { status: 200, bytes: 500, path: '/about?x=1', ip: '10.0.0.1', ua });
  visitors.record('blog', { status: 200, bytes: 100, path: '/app.js', ip: '10.0.0.1', ua });
  visitors.record('blog', { status: 200, bytes: 100, path: '/', ip: '10.0.0.2', ua });
  visitors.record('blog', { status: 500, bytes: 10, path: '/crash', ip: '10.0.0.3', ua });
  visitors.record('blog', { status: 200, bytes: 10, path: '/', ip: '66.249.0.1', ua: 'Googlebot/2.1' });
  const s = visitors.summary('blog', 7);
  assert.equal(s.today.requests, 6);
  assert.equal(s.today.visitors, 3);
  assert.equal(s.today.bots, 1);
  assert.equal(s.totals.s5, 1);
  assert.equal(s.totals.bytes, 1720);
  assert.deepEqual(s.pages.map((p) => [p.path, p.views]), [['/', 2], ['/about', 1]]); // no assets, no errors, no bots
  assert.equal(s.days.length, 7);
  visitors.flush();
  const saved = fs.readFileSync(path.join(config.paths.visitorsDir, 'blog.json'), 'utf8');
  assert.ok(!saved.includes('10.0.0.1'), 'no IP addresses are stored');
});

/* -------------------------------------------------------------- activity */

test('activity log records dashboard actions without secrets', () => {
  activity.fromRequest({ method: 'POST', pattern: '/api/sites/:name/start', params: { name: 'shop' }, body: {}, ok: true, ip: '::ffff:192.168.1.5' });
  activity.fromRequest({ method: 'PATCH', pattern: '/api/sites/:name/traffic', params: { name: 'shop' }, body: { access: { password: 'TOPSECRET' } }, ok: true, ip: '192.168.1.5' });
  activity.fromRequest({ method: 'PUT', pattern: '/api/chunk', params: {}, body: {}, ok: true });
  activity.record({ action: 'Scheduled backup', by: 'schedule' });
  const list = activity.list({ limit: 10 });
  assert.equal(list[0].action, 'Scheduled backup');
  assert.equal(list[2].action, 'Started website');
  assert.equal(list[2].ip, '192.168.1.5');
  const shop = activity.list({ site: 'shop' }).map((e) => e.action);
  assert.ok(shop.includes('Started website') && shop.includes('Changed redirects / access settings'));
  assert.ok(activity.list({ site: 'blog' }).every((e) => e.site === 'blog'));
  assert.ok(!fs.readFileSync(config.paths.activityFile, 'utf8').includes('TOPSECRET'));
});

/* ------------------------------------------------------------- snapshots */

test('snapshots: restore puts code back, keeps locked files and DATA_DIR', { skip: !which('tar') && 'tar not installed' }, async () => {
  const dir = sites.siteDir('blog');
  fs.writeFileSync(path.join(dir, 'index.js'), 'v1');
  fs.writeFileSync(path.join(dir, 'db.sqlite'), 'old data');
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'big.js'), 'x');
  const snap = await snapshots.create('blog', { reason: 'test' });
  assert.ok(snap?.id);

  // Things change after the snapshot…
  fs.writeFileSync(path.join(dir, 'index.js'), 'v2 broken');
  fs.writeFileSync(path.join(dir, 'new-file.js'), 'added later');
  fs.writeFileSync(path.join(dir, 'db.sqlite'), 'NEW data');
  fs.writeFileSync(path.join(sites.siteDataDir('blog'), 'uploads.txt'), 'kept');
  locks.addLocks('blog', 'db.sqlite');

  const r = await snapshots.restore('blog', snap.id);
  assert.equal(fs.readFileSync(path.join(dir, 'index.js'), 'utf8'), 'v1');
  assert.equal(fs.existsSync(path.join(dir, 'new-file.js')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'db.sqlite'), 'utf8'), 'NEW data', 'locked file keeps its current version');
  assert.equal(fs.readFileSync(path.join(sites.siteDataDir('blog'), 'uploads.txt'), 'utf8'), 'kept', 'DATA_DIR untouched');
  assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false, 'packages are not in snapshots');
  assert.ok(r.safety, 'a safety snapshot of "before restore" was taken');
  assert.equal(snapshots.list('blog').length, 2);
  await assert.rejects(snapshots.restore('blog', '../../etc'), /Invalid snapshot/);

  config.update((c) => (c.snapshots.keep = 1));
  await snapshots.create('blog', { reason: 'prune test' });
  assert.equal(snapshots.list('blog').length, 1, 'only the newest are kept');
});

/* ---------------------------------------------------------------- health */

test('health probe: healthy, server error and down', async () => {
  const srv = http.createServer((req, res) => {
    res.statusCode = req.url === '/broken' ? 503 : 200;
    res.end('ok');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  assert.equal((await health.probe(port, '/')).ok, true);
  const bad = await health.probe(port, '/broken');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /503/);
  srv.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await health.probe(port, '/')).ok, false);
  assert.throws(() => health.normalize({ path: 'health' }), /start with/);
  assert.deepEqual(health.normalize({ enabled: true, interval: 1, failures: 99 }), { enabled: true, path: '/', interval: 10, failures: 20 });
});

/* ----------------------------------------------------- usage and backups */

test('disk usage separates code, packages and data', async () => {
  const dir = sites.siteDir('shop');
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(5000));
  fs.writeFileSync(path.join(sites.siteDataDir('shop'), 'app.db'), 'y'.repeat(3000));
  const u = await features.usage('shop', { fresh: true });
  assert.equal(u.nodeModules, 5000);
  assert.equal(u.data, 3000);
  assert.ok(u.code > 0);
  assert.equal(u.total, u.code + u.nodeModules + u.git + u.data + u.snapshots);
});

test('two-core gzip: pieces in order, opened by any gzip reader', async () => {
  const data = Buffer.concat(Array.from({ length: 5 }, (_, i) => Buffer.from(`piece ${i} `.repeat(90_000))));
  const out = [];
  for await (const c of backup.gzipParallel(Readable.from([data.subarray(0, 10), data.subarray(10, 3_000_000), data.subarray(3_000_000)]))) out.push(c);
  assert.ok(out.length > 1);
  assert.ok(zlib.gunzipSync(Buffer.concat(out)).equals(data));
});

test('scheduled backups: run, include DATA_DIR, prune and validate settings', { skip: !which('tar') && 'tar not installed' }, async (t) => {
  assert.throws(() => backup.setSchedule({ time: '25:00' }), /03:00/);
  assert.throws(() => backup.setSchedule({ copyTo: 'relative/path' }), /full folder path/);
  assert.throws(() => backup.setSchedule({ copyTo: sites.siteDir('shop') }), /inside a website folder/);
  const extra = fs.mkdtempSync(path.join(tmp, 'nas-'));
  backup.setSchedule({ enabled: true, keep: 1, copyTo: extra });
  const making = backup.runNow({ kind: 'scheduled' });
  assert.equal(backup.progress().running, true);
  assert.deepEqual(backup.progress().steps.map((s) => s.id), ['measure', 'pack', 'copy']);
  const selfupdate = await import('../src/selfupdate.js');
  await assert.rejects(selfupdate.apply(), /A backup is being made/, 'an update waits for the backup');
  const a = await making;
  const p = backup.progress();
  assert.equal(p.running, false);
  assert.equal(p.ok, true);
  assert.ok(p.steps.every((s) => s.state === 'done'));
  assert.ok(!fs.readdirSync(extra).some((n) => n.endsWith('.part')));
  // The measured size is what the bar counts towards: close to what tar really writes.
  const expected = await backup.measureExport();
  let written = 0;
  await backup.streamFullExport(new Writable({ write: (c, e, cb) => cb() }), { onBytes: (n) => (written += n) });
  assert.ok(Math.abs(written - expected) < 40_000, `measured ${expected}, tar wrote ${written}`);
  await new Promise((r) => setTimeout(r, 1100)); // distinct file names
  const b = await backup.runNow({ kind: 'scheduled' });
  assert.ok(fs.existsSync(path.join(extra, b.name)));
  assert.deepEqual(backup.listStored().map((x) => x.name), [b.name], 'only the newest is kept');
  assert.ok(!fs.existsSync(path.join(config.paths.backupsDir, a.name)));

  // The backup carries the data folder: wipe it, restore, and it's back.
  fs.rmSync(sites.siteDataDir('shop'), { recursive: true, force: true });
  const copy = path.join(tmp, 'restore.tar.gz');
  fs.copyFileSync(backup.storedFile(b.name), copy);
  await backup.restore(copy, { startSites: false });
  assert.equal(fs.readFileSync(path.join(sites.siteDataDir('shop'), 'app.db'), 'utf8'), 'y'.repeat(3000));
  assert.throws(() => backup.storedFile('../../etc/passwd'), /Invalid backup/);

  // Cancelled: nothing of it stays, finished backups do, and it doesn't count as a failure.
  await assert.rejects(backup.cancel(), /No backup is running/);
  // A slow disk opens the file late: cancelling must wait for that, or the file appears after the clean-up.
  const realOpen = fs.open;
  t.after(() => (fs.open = realOpen));
  for (const [step, slow] of [['measure', false], ['pack', false], ['pack', true], ['copy', true]]) {
    fs.open = slow ? (file, ...a) => (String(file).endsWith('.part') ? setTimeout(() => realOpen(file, ...a), 60) : realOpen(file, ...a)) : realOpen;
    await new Promise((r) => setTimeout(r, 1100)); // distinct file names
    const stopped = assert.rejects(backup.runNow({ kind: 'scheduled' }), /was cancelled/);
    while (backup.progress().steps.find((s) => s.state === 'active')?.id !== step) await new Promise((r) => setImmediate(r));
    await backup.cancel();
    await stopped;
    assert.equal(backup.isBackupRunning(), false);
    assert.equal(backup.progress().cancelled, true);
    await new Promise((r) => setTimeout(r, slow ? 120 : 0));
    assert.deepEqual(fs.readdirSync(config.paths.backupsDir), [b.name]);
    assert.deepEqual(fs.readdirSync(extra), [b.name]);
    assert.equal(backup.scheduleSettings().lastOk, true);
    assert.equal(config.get().backups.current, null);
  }
  fs.open = realOpen;

  // How many to keep is a setting, within limits.
  assert.throws(() => backup.setSchedule({ keep: 0 }), /between 1 and 30/);
  assert.throws(() => backup.setSchedule({ keep: 31 }), /between 1 and 30/);
  assert.equal(backup.setSchedule({ keep: 5 }).keep, 5);

  // The space check: estimated from how much the last backup shrank, and refused in plain words.
  const GB = 1024 ** 3;
  config.update((c) => (c.backups.lastRatio = 0.5));
  assert.ok(Math.abs(backup.estimateSize(10 * GB) - 5.75 * GB) < 1000);
  const disk = (free) => async () => ({ bavail: free / 4096, bsize: 4096 });
  await assert.rejects(backup.checkSpace(10 * GB, '', disk(3 * GB)), /needs about 5\.9 GB and 3\.0 GB is free/);
  await backup.checkSpace(10 * GB, '', disk(7 * GB));
  await assert.rejects(backup.checkSpace(10 * GB, extra, disk(7 * GB)), /Not enough free space/, 'the copy is on the same disk');

  // Stopped halfway (AutoNode was updated): the next start removes the unfinished files and says so.
  const half = 'autonode-backup-2026-01-01-03-00-00-manual.tar.gz';
  const theirs = path.join(extra, 'autonode-backup-2026-01-01-04-00-00-auto.tar.gz.part'); // another computer's
  const parts = [path.join(config.paths.backupsDir, `${half}.part`), path.join(extra, `${half}.part`)];
  for (const f of [...parts, theirs]) fs.writeFileSync(f, 'half');
  assert.equal(config.get().backups.current, null, 'cleared after a finished backup');
  config.update((c) => (c.backups.current = { name: half, kind: 'manual', copyTo: extra }));
  assert.equal(await backup.clearInterrupted(), true);
  for (const f of parts) assert.ok(!fs.existsSync(f));
  assert.ok(fs.existsSync(theirs));
  assert.deepEqual(backup.listStored().map((x) => x.name), [b.name], 'finished backups stay');
  assert.match(backup.scheduleSettings().lastError, /restarted while the backup was being made/);
  assert.equal(await backup.clearInterrupted(), false, 'nothing left to do');

  // A copy folder that went away: the bar says which step failed.
  fs.rmSync(extra, { recursive: true, force: true });
  await assert.rejects(backup.runNow());
  assert.equal(backup.progress().ok, false);
  assert.equal(backup.progress().steps.at(-1).state, 'failed');
  backup.setSchedule({ enabled: false, copyTo: '' });
});

/* ------------------------------------------------------ cloudflare checks */

test('the Domains page never waits for the internet; the check fills it in', async () => {
  const cf = await import('../src/cloudflare.js');
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('cdn-cgi/trace')) return new Response('ip=203.0.113.7\n');
    if (String(url).includes('/settings/ssl')) return Response.json({ success: true, result: { value: 'strict' } });
    if (String(url).includes('/zones?')) return Response.json({ success: true, result: [{ id: 'z1', name: 'shop.com', status: 'active' }] });
    throw new Error('timed out');
  };
  try {
    config.update((c) => (c.cloudflare.apiToken = 'test-token'));
    assert.deepEqual(cf.lastKnown(['shop.com']), { publicIp: null, reach: null });
    assert.equal(calls.length, 0, 'nothing asked over the internet');

    const [a, b] = await Promise.all([cf.check(['shop.com'], { canReach: true }), cf.checkReach(['shop.com'])]);
    assert.equal(a.publicIp, '203.0.113.7');
    assert.equal(a.zones[0].ssl, 'strict');
    assert.equal(a.reach.ok, false);
    assert.equal(a.reach, b, 'two visits share one check');
    assert.equal(calls.filter((u) => u.includes('/.autonode/reach')).length, 2, 'https and http, once each');

    const before = calls.length;
    const known = cf.lastKnown(['shop.com']);
    assert.equal(known.publicIp, '203.0.113.7');
    assert.equal(known.zones[0].name, 'shop.com');
    assert.equal(known.reach, a.reach);
    assert.equal(cf.lastKnown(['other.com']).reach, null, 'a result for other domains is not reused');
    assert.equal(calls.length, before);

    cf.disconnect();
    assert.equal(cf.lastKnown(['shop.com']).zones, undefined, 'forgotten after disconnecting');
  } finally {
    globalThis.fetch = realFetch;
    config.update((c) => (c.cloudflare.apiToken = null));
  }
});
