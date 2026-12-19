// Regression tests for the 2026-11 hardening and performance pass.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonode-hard-'));
process.env.AUTONODE_DEV = '1';
process.env.AUTONODE_CONFIG_DIR = path.join(tmp, 'etc');
process.env.AUTONODE_DATA_DIR = path.join(tmp, 'data');

const config = await import('../src/config.js');
const auth = await import('../src/auth.js');
const sites = await import('../src/sites.js');
const proxy = await import('../src/proxy.js');
const deploy = await import('../src/deploy.js');
const traffic = await import('../src/traffic.js');
const backup = await import('../src/backup.js');
const activity = await import('../src/activity.js');
const { LineBuffer } = await import('../src/util.js');

before(async () => {
  config.load();
  await sites.createSite({ name: 'web', template: 'empty' });
  await sites.createSite({ name: 'shop', template: 'empty' });
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('signing out revokes that session for good; other sessions keep working', async () => {
  await auth.setPassword('correct horse');
  const a = auth.createSessionCookie(false).split(';')[0];
  const b = auth.createSessionCookie(false).split(';')[0];
  assert.equal(auth.isAuthenticated({ headers: { cookie: a } }), true);
  assert.equal(auth.revokeSession({ headers: { cookie: a } }), true);
  assert.equal(auth.isAuthenticated({ headers: { cookie: a } }), false, 'a copied cookie stops working too');
  assert.equal(auth.isAuthenticated({ headers: { cookie: b } }), true);
  assert.equal(auth.revokeSession({ headers: { cookie: 'autonode_session=forged.123.abc' } }), false);
  // "Sign out everywhere" rotates the secret and forgets the list.
  auth.revokeAllSessions();
  assert.equal(auth.isAuthenticated({ headers: { cookie: b } }), false);
  assert.deepEqual(config.get().auth.revoked, []);
});

test('backups never contain the password hash or the session secret', () => {
  const m = backup.buildManifest();
  assert.equal(m.config.sessionSecret, undefined);
  assert.equal(m.config.auth, undefined);
  assert.ok(config.get().sessionSecret, 'the live config still has it');
});

test('proxy: only path request targets; spoofed client headers and Connection-named headers are dropped', () => {
  assert.equal(proxy.originForm('/a?b=1'), true);
  assert.equal(proxy.originForm('http://other.example/'), false);
  assert.equal(proxy.originForm('*'), false);
  const req = {
    socket: { remoteAddress: '203.0.113.9' },
    headers: { host: 'a.com', connection: 'keep-alive, x-secret-hop', 'x-secret-hop': '1', 'x-forwarded-port': '1', 'x-client-ip': '6.6.6.6', 'x-original-url': '/admin', 'true-client-ip': '6.6.6.6', accept: '*/*' },
  };
  const h = proxy.forwardHeaders(req, true);
  for (const k of ['connection', 'x-secret-hop', 'x-forwarded-port', 'x-client-ip', 'x-original-url', 'true-client-ip']) assert.equal(h[k], undefined, k);
  assert.equal(h.accept, '*/*');
  assert.equal(h['x-real-ip'], '203.0.113.9');
  assert.equal(h['x-forwarded-proto'], 'https');
});

test('proxy host table follows config changes (www twins, redirects, removals)', async () => {
  await sites.addHostname('web', 'example.com');
  assert.equal(traffic.resolveHost('example.com').site.name, 'web');
  assert.equal(traffic.resolveHost('www.example.com'), null);
  config.update((c) => (c.sites.web.www = 'to-apex'));
  assert.deepEqual({ ...traffic.resolveHost('www.example.com'), site: undefined }, { site: undefined, redirectHost: 'example.com' });
  config.update((c) => (c.sites.web.www = 'to-www'));
  assert.equal(traffic.resolveHost('example.com').redirectHost, 'www.example.com');
  assert.equal(traffic.resolveHost('www.example.com').site.name, 'web');
  assert.equal(traffic.resolveHost('www.example.com').redirectHost, undefined);
  sites.removeHostname('web', 'example.com');
  assert.equal(traffic.resolveHost('example.com'), null);
});

function fakeHook(headers, body = '') {
  const req = Readable.from([Buffer.from(body)]);
  Object.assign(req, { method: 'POST', url: '/.autonode/deploy/shop', headers, socket: { remoteAddress: '198.51.100.7' } });
  const res = { status: 0, writeHead(s) { this.status = s; }, setHeader() {}, end() {} };
  return { req, res };
}

test('webhook: an address that keeps sending wrong signatures is paused', async () => {
  deploy.resetHookLimits();
  config.update((c) => (c.sites.shop.git = { repo: 'https://github.com/a/b.git', branch: 'main', webhookSecret: 'right-secret' }));
  for (let i = 0; i < 19; i++) {
    const { req, res } = fakeHook({ 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }, '{}');
    await deploy.handleHook(req, res);
    assert.equal(res.status, 401, `try ${i}`);
  }
  const last = fakeHook({ 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }, '{}');
  await deploy.handleHook(last.req, last.res);
  assert.equal(last.res.status, 401);
  const paused = fakeHook({ 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }, '{}');
  await deploy.handleHook(paused.req, paused.res);
  assert.equal(paused.res.status, 429, 'no more body reads for this address');
  deploy.resetHookLimits();
});

test('git: the access token only goes to the repository server, and only https remotes are allowed', () => {
  const env = deploy.gitEnv({ name: 'blog', git: { repo: 'https://github.com/a/b.git', token: 'tok' } });
  // git runs in the website's own home, never a home other websites share.
  assert.equal(env.HOME, path.join(config.paths.homesDir, 'blog'));
  const pairs = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
  assert.equal(pairs['http.extraHeader'], undefined, 'never a header for every server');
  assert.match(pairs['http.https://github.com/.extraHeader'], /^Authorization: Basic /);
  assert.equal(pairs['protocol.allow'], 'never');
  assert.equal(pairs['protocol.https.allow'], 'always');
});

test('deploy log: readers fetch only what is new', () => {
  const b = new LineBuffer(5);
  b.push('a\nb\nc');
  let d = b.since(0);
  assert.deepEqual([d.reset, d.lines, d.partial, d.end], [false, ['a', 'b'], 'c', 2]);
  b.push('\n\nd\n');
  d = b.since(2);
  assert.deepEqual([d.reset, d.lines, d.partial, d.end], [false, ['c', '', 'd'], '', 5]);
  b.push('e\nf\ng\n'); // 8 lines, 3 dropped
  d = b.since(2);
  assert.equal(d.reset, true, 'lines the reader never saw were dropped');
  assert.deepEqual(d.lines, ['', 'd', 'e', 'f', 'g']);
  assert.equal(b.since(8).lines.length, 0);
  assert.equal(b.since('junk').reset, true);
});

test('activity log is read newest first across file pieces and the rotated file', () => {
  const file = config.paths.activityFile;
  const at = (i) => new Date(Date.now() - (5000 - i) * 1000).toISOString();
  const line = (i) => JSON.stringify({ at: at(i), action: `entry ${i} ${'é'.repeat(30)}`, site: i % 2 ? 'web' : null, ok: true, by: 'you' });
  fs.writeFileSync(file + '.1', Array.from({ length: 1500 }, (_, i) => line(i)).join('\n') + '\n');
  fs.writeFileSync(file, Array.from({ length: 1500 }, (_, i) => line(i + 1500)).join('\n') + '\n');
  const newest = activity.list({ limit: 3 });
  assert.deepEqual(newest.map((e) => e.action.split(' ')[1]), ['2999', '2998', '2997']);
  const all = activity.list({ limit: 5000 });
  assert.equal(all.length, 3000);
  assert.ok(all.every((e, i) => i === 0 || e.at <= all[i - 1].at), 'newest first');
  assert.ok(all.every((e) => e.action.endsWith('é'.repeat(30))), 'UTF-8 split across pieces stays intact');
  assert.equal(activity.list({ limit: 5000, site: 'web' }).length, 1500);
  // Nothing older than 30 days: the hourly prune doesn't touch the files.
  const before = fs.statSync(file).mtimeMs;
  assert.equal(activity.prune(), 0);
  assert.equal(fs.statSync(file).mtimeMs, before);
});
