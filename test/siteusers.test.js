import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated dev-mode sandbox — never touches /etc or /var, never creates Linux users.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonode-test-'));
process.env.AUTONODE_DEV = '1';
process.env.AUTONODE_CONFIG_DIR = path.join(tmp, 'etc');
process.env.AUTONODE_DATA_DIR = path.join(tmp, 'data');

const config = await import('../src/config.js');
const sites = await import('../src/sites.js');
const runner = await import('../src/runner.js');
const rust = await import('../src/rust.js');
const firewall = await import('../src/firewall.js');
const { siteUserName, siteHome } = await import('../src/siteusers.js');
const { SITE_NAME_RE } = await import('../src/util.js');

before(() => config.load());
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// What useradd accepts for a system user (shadow-utils' default check), and Linux's length limit.
const USER_RE = /^[a-z_][a-z0-9_-]*$/;

test('every website gets its own valid Linux user name', () => {
  assert.equal(siteUserName('blog'), 'autonode-blog');
  const longest = 'a'.repeat(23);
  assert.equal(siteUserName(longest), `autonode-${longest}`); // exactly 32
  const names = ['blog', 'shop', 'x', '9lives', longest, 'a'.repeat(24), 'a'.repeat(40), `${'a'.repeat(39)}b`, `${'b'.repeat(16)}-${'c'.repeat(23)}`];
  const users = names.map(siteUserName);
  for (const [i, u] of users.entries()) {
    assert.ok(SITE_NAME_RE.test(names[i]));
    assert.ok(u.length <= 32, `${u} is too long`);
    assert.ok(USER_RE.test(u), `${u} is not a valid user name`);
    assert.ok(u.startsWith('autonode-'));
  }
  assert.equal(new Set(users).size, users.length, 'two websites would share a user');
  // A shortened name has an underscore, which a site name can't have: never another site's full name.
  assert.ok(siteUserName('a'.repeat(40)).includes('_'));
  assert.ok(!SITE_NAME_RE.test(siteUserName('a'.repeat(40)).slice('autonode-'.length)));
  // Never the shared toolchain user.
  for (const u of users) assert.notEqual(u, config.SITE_USER);
});

test('the systemd unit runs the website as its own user and keeps user namespaces allowed', () => {
  const unit = runner.unitText({ name: 'shop', port: 3005, env: {} });
  assert.match(unit, /^User=autonode-shop$/m);
  assert.match(unit, /^Group=autonode-shop$/m);
  assert.doesNotMatch(unit, /^User=autonode$/m);
  // Workshop and similar websites build their own sandboxes with unprivileged user namespaces and mounts.
  for (const forbidden of ['RestrictNamespaces', 'PrivateUsers', 'SystemCallFilter', 'ProtectProc']) assert.ok(!unit.includes(forbidden), `${forbidden} would break sandboxing websites`);
  assert.match(unit, /^NoNewPrivileges=true$/m);
});

test('each website has its own home, caches and DATA_DIR, and runs the shared toolchain read-only', () => {
  const a = runner.siteEnv({ name: 'a', port: 3001, env: {} });
  const b = runner.siteEnv({ name: 'b', port: 3002, env: {} });
  assert.equal(a.HOME, siteHome('a'));
  assert.notEqual(a.HOME, b.HOME);
  assert.notEqual(a.HOME, config.paths.homeDir);
  assert.equal(a.CARGO_HOME, path.join(siteHome('a'), '.cargo'));
  assert.equal(a.RUSTUP_HOME, path.join(config.paths.homeDir, '.rustup'));
  assert.equal(a.RUSTUP_HOME, b.RUSTUP_HOME);
  assert.ok(a.PATH.includes(rust.cargoBinDir()));
  assert.equal(a.DATA_DIR, sites.siteDataDir('a'));
  assert.ok(!siteHome('a').startsWith(config.paths.homeDir + path.sep), 'site homes must not be inside the shared toolchain home');
});

test('creating a website makes its home; deleting it removes code, data and home', async () => {
  await sites.createSite({ name: 'homey' });
  for (const d of [sites.siteDir('homey'), sites.siteDataDir('homey'), siteHome('homey')]) assert.ok(fs.statSync(d).isDirectory(), d);
  fs.writeFileSync(path.join(siteHome('homey'), 'cache'), 'x');
  await sites.deleteSite('homey');
  for (const d of [sites.siteDir('homey'), sites.siteDataDir('homey'), siteHome('homey')]) assert.ok(!fs.existsSync(d), d);
});

test('the port rules let only root and the website itself connect to its port', () => {
  const text = firewall.ruleset([
    { port: 3001, uid: 990 },
    { port: 3002, uid: 991 },
    { port: 0, uid: 5 }, // ignored: no such port
    { port: 3003, uid: 0 }, // ignored: never a rule that singles out root
  ]);
  // Replaces the whole table atomically, even when it doesn't exist yet.
  assert.match(text, /^table inet autonode_sites\ndelete table inet autonode_sites\ntable inet autonode_sites \{/);
  assert.match(text, /type filter hook output priority 0; policy accept;/);
  assert.match(text, /oifname "lo" tcp dport 3001 tcp flags & \(syn \| ack\) == syn meta skuid \{ 0, 990 \} accept/);
  assert.match(text, /oifname "lo" tcp dport 3001 tcp flags & \(syn \| ack\) == syn counter reject with tcp reset/);
  assert.match(text, /tcp dport 3002 .* meta skuid \{ 0, 991 \} accept/);
  assert.ok(!/dport 0\b/.test(text) && !/dport 3003\b/.test(text));
  // Accept comes before reject for each port.
  assert.ok(text.indexOf('dport 3001 tcp flags & (syn | ack) == syn meta skuid') < text.indexOf('dport 3001 tcp flags & (syn | ack) == syn counter reject'));
  // No websites: an empty table, nothing blocked.
  assert.doesNotMatch(firewall.ruleset([]), /reject/);
});

test('firewall does nothing in dev mode', async () => {
  const s = await firewall.sync([{ name: 'a', port: 3001 }], async () => 1000);
  assert.equal(s.active, false);
});

test('a pinned Rust toolchain is read safely from rust-toolchain files', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'tc-'));
  assert.equal(rust.toolchainChannel(dir), null);
  fs.writeFileSync(path.join(dir, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.79.0"\ncomponents = ["clippy"]\n');
  assert.equal(rust.toolchainChannel(dir), '1.79.0');
  fs.writeFileSync(path.join(dir, 'rust-toolchain.toml'), '[toolchain]\nchannel = "nightly-2024-05-01"\n');
  assert.equal(rust.toolchainChannel(dir), 'nightly-2024-05-01');
  // Anything that isn't a plain channel name is ignored (it would reach rustup's command line).
  for (const bad of ['"--help"', '"stable; rm -rf /"', '"../x"', '"stable-x86_64-unknown-linux-gnu"', '"a b"']) {
    fs.writeFileSync(path.join(dir, 'rust-toolchain.toml'), `[toolchain]\nchannel = ${bad}\n`);
    assert.equal(rust.toolchainChannel(dir), null, bad);
  }
  // channel outside [toolchain] doesn't count
  fs.writeFileSync(path.join(dir, 'rust-toolchain.toml'), '[other]\nchannel = "beta"\n');
  assert.equal(rust.toolchainChannel(dir), null);
  fs.rmSync(path.join(dir, 'rust-toolchain.toml'));
  fs.writeFileSync(path.join(dir, 'rust-toolchain'), 'stable\n');
  assert.equal(rust.toolchainChannel(dir), 'stable');
  if (process.platform !== 'win32') {
    fs.rmSync(path.join(dir, 'rust-toolchain'));
    fs.writeFileSync(path.join(tmp, 'elsewhere'), 'beta\n');
    fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(dir, 'rust-toolchain'));
    assert.equal(rust.toolchainChannel(dir), null, 'followed a symlink');
  }
});
