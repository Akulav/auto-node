/**
 * Real per-website users and port rules, on a real Linux system as root.
 * Skipped unless AUTONODE_ROOT_TESTS=1 (CI runs it with sudo): it creates and removes
 * Linux users named autonode-rt-* and an nftables table.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const enabled = process.env.AUTONODE_ROOT_TESTS === '1' && process.platform === 'linux' && process.getuid?.() === 0;
const skip = enabled ? false : 'needs AUTONODE_ROOT_TESTS=1, Linux and root';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonode-root-test-'));
fs.chmodSync(tmp, 0o755);
delete process.env.AUTONODE_DEV; // the real thing: users, chown, nft
process.env.AUTONODE_CONFIG_DIR = path.join(tmp, 'etc');
process.env.AUTONODE_DATA_DIR = path.join(tmp, 'data');

const config = await import('../src/config.js');
const sites = await import('../src/sites.js');
const firewall = await import('../src/firewall.js');
const users = await import('../src/siteusers.js');

const NAMES = ['rt-a', 'rt-b'];
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...opts });

before(() => {
  if (!enabled) return;
  config.load();
});
after(async () => {
  if (enabled) {
    for (const n of NAMES) await sites.deleteSite(n).catch(() => {});
    sh('userdel', ['autonode-rt-c']);
    await firewall.clear();
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('each website gets its own user, and its folders are private to it', { skip }, async () => {
  for (const n of NAMES) await sites.createSite({ name: n });
  const a = await users.siteUser('rt-a');
  const b = await users.siteUser('rt-b');
  assert.ok(a && b && a.uid > 0 && b.uid > 0 && a.uid !== b.uid);
  assert.match(sh('getent', ['passwd', 'autonode-rt-a']).stdout, /nologin|false/);
  for (const [n, u] of [['rt-a', a], ['rt-b', b]]) {
    for (const d of [sites.siteDir(n), sites.siteDataDir(n), users.siteHome(n)]) {
      const st = fs.statSync(d);
      assert.equal(st.uid, u.uid, d);
      assert.equal(st.mode & 0o777, 0o700, d);
    }
  }
  // Parents: root's, pass-through only.
  for (const d of [config.paths.sitesDir, config.paths.siteDataRoot, config.paths.homesDir]) {
    const st = fs.statSync(d);
    assert.equal(st.uid, 0);
    assert.equal(st.mode & 0o777, 0o711);
  }
  // Website A can't list, read or write website B.
  const asA = { uid: a.uid, gid: a.gid };
  assert.notEqual(sh('ls', [sites.siteDir('rt-b')], asA).status, 0);
  assert.notEqual(sh('cat', [path.join(sites.siteDir('rt-b'), 'server.js')], asA).status, 0);
  assert.notEqual(sh('touch', [path.join(sites.siteDataDir('rt-b'), 'x')], asA).status, 0);
  assert.notEqual(sh('ls', [config.paths.sitesDir], asA).status, 0, 'listed the other websites');
  assert.equal(sh('cat', [path.join(sites.siteDir('rt-a'), 'server.js')], asA).status, 0);
});

test('commands run as the website user, with its own home', { skip }, async () => {
  let out = '';
  await sites.runInSite('rt-a', 'id -un; echo "$HOME"; touch "$DATA_DIR/ok"', (d) => (out += d));
  assert.match(out, /autonode-rt-a/);
  assert.ok(out.includes(users.siteHome('rt-a')));
  assert.equal(fs.statSync(path.join(sites.siteDataDir('rt-a'), 'ok')).uid, (await users.siteUser('rt-a')).uid);
});

test('a website moved over from the shared user gets its files back', { skip }, async () => {
  const f = path.join(sites.siteDir('rt-a'), 'old.txt');
  fs.writeFileSync(f, 'x');
  fs.chownSync(sites.siteDir('rt-a'), 0, 0);
  fs.chmodSync(sites.siteDir('rt-a'), 0o755);
  await sites.prepareSite('rt-a');
  const u = await users.siteUser('rt-a');
  assert.equal(fs.statSync(f).uid, u.uid);
  assert.equal(fs.statSync(sites.siteDir('rt-a')).mode & 0o777, 0o700);
});

test("never adopts a user AutoNode didn't make", { skip }, async () => {
  sh('useradd', ['--system', '--no-create-home', 'autonode-rt-c']);
  await assert.rejects(users.ensureSiteUser('rt-c'), /wasn't made by AutoNode/);
  assert.equal(await users.siteUser('rt-c'), null);
  await users.removeSiteUser('rt-c');
  assert.equal(sh('id', ['-u', 'autonode-rt-c']).status, 0, 'removed a user it did not make');
});

function listen(port, ids) {
  const code = `require('net').createServer((s) => s.end('hi')).listen(${port}, '127.0.0.1', () => console.log('up'))`;
  const p = spawn(process.execPath, ['-e', code], { uid: ids.uid, gid: ids.gid, stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve) => p.stdout.once('data', () => resolve(p)));
}

function connectAs(port, ids) {
  const code = `const s=require('net').connect(${port},'127.0.0.1');s.on('connect',()=>{console.log('open');s.destroy()});s.on('error',(e)=>console.log(e.code))`;
  return sh(process.execPath, ['-e', code], ids ? { uid: ids.uid, gid: ids.gid } : {}).stdout.trim();
}

const hasNft = enabled && sh('nft', ['--version']).status === 0;

test('websites cannot connect to each other’s ports', { skip: skip || (!hasNft && 'nft is not installed') }, async () => {
  const s = await sites.syncFirewall();
  assert.equal(s.active, true, s.reason);
  const a = sites.getSite('rt-a');
  const ua = await users.siteUser('rt-a');
  const ub = await users.siteUser('rt-b');
  const server = await listen(a.port, ua);
  try {
    assert.equal(connectAs(a.port, ub), 'ECONNREFUSED', 'website B reached website A');
    assert.equal(connectAs(a.port, ua), 'open', 'website A could not reach itself');
    assert.equal(connectAs(a.port, null), 'open', 'root (the proxy) could not reach website A');
  } finally {
    server.kill();
  }
  // Rules follow the list of websites: none left after both are gone.
  for (const n of NAMES) await sites.deleteSite(n);
  assert.doesNotMatch(sh('nft', ['list', 'table', 'inet', firewall.TABLE]).stdout, /reject/);
  assert.notEqual(sh('id', ['-u', 'autonode-rt-a']).status, 0, 'deleting the website left its user');
});
