/**
 * Websites can't connect to each other's ports.
 *
 * Every website listens on 127.0.0.1:<port>, and loopback is open to every process on the
 * server. An nftables table (`inet autonode_sites`) lets a new connection to a website's
 * port through only from root (the public proxy and health checks) and from that website's
 * own user. Everything else on the server is untouched: websites still reach the internet,
 * databases on localhost and their own ports.
 *
 * Best effort: without nftables (no `nft` program, or a kernel/container that doesn't allow
 * it) AutoNode works as before and logs why ports aren't separated. The table is replaced
 * atomically on every change, so it never drifts from the list of websites.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as config from './config.js';
import { run, which, forgetWhich, isLinux } from './util.js';

export const TABLE = 'autonode_sites';

/**
 * The ruleset for `nft -f -`. `sites` is [{ port, uid }]. Only initial SYNs are matched: a
 * connection that is refused never starts, and packets of existing connections (or the
 * kernel's own replies, which have no socket owner) are never touched.
 */
export function ruleset(sites) {
  const lines = [];
  for (const { port, uid } of sites) {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(uid) || uid <= 0) continue;
    const match = `oifname "lo" tcp dport ${port} tcp flags & (syn | ack) == syn`;
    lines.push(`    ${match} meta skuid { 0, ${uid} } accept`, `    ${match} counter reject with tcp reset`);
  }
  return [
    `table inet ${TABLE}`,
    `delete table inet ${TABLE}`,
    `table inet ${TABLE} {`,
    '  chain output {',
    '    type filter hook output priority 0; policy accept;',
    ...lines,
    '  }',
    '}',
    '',
  ].join('\n');
}

let state = { active: false, reason: 'not checked yet' };
/** Whether ports are separated right now, and if not, why (shown in logs and Settings). */
export const status = () => ({ ...state });

let warned = '';
let queued = Promise.resolve(); // runs one at a time, in order

/** Replace the rules with the current websites. `sites` is [{ name, port }]; `uidOf(name)` gives the site user's uid. */
export function sync(sites, uidOf) {
  if (config.DEV || !isLinux) {
    state = { active: false, reason: 'dev mode' };
    return Promise.resolve(state);
  }
  // One nft run at a time, in order, so the last list always wins.
  const next = queued.then(() => apply(sites, uidOf)).catch(() => state);
  queued = next;
  return next;
}

async function apply(sites, uidOf) {
  if (!which('nft')) return fail('the nftables program (nft) is not installed');
  const list = [];
  for (const s of sites) {
    const uid = await uidOf(s.name);
    if (uid) list.push({ port: s.port, uid });
  }
  const r = await run('nft', ['-f', '-'], { input: ruleset(list), quiet: true, timeout: 30_000 });
  if (r.code !== 0) return fail(`nft refused the rules (${(r.stderr || '').trim().split('\n').pop() || `exit code ${r.code}`})`);
  state = { active: true, reason: '' };
  warned = '';
  return state;
}

function fail(reason) {
  state = { active: false, reason };
  if (warned !== reason) console.error(`[firewall] Websites can still connect to each other's ports: ${reason}. Everything else works as usual.`);
  warned = reason;
  return state;
}

/**
 * Install the nft program once if it is missing (it is small and most systems already have
 * it), with the system's package manager. Never fails: without it, ports just aren't separated.
 */
export async function ensureNft() {
  if (config.DEV || !isLinux || which('nft')) return;
  const tried = path.join(config.paths.dataDir, '.nft-install-tried');
  if (fs.existsSync(tried)) return;
  try {
    fs.writeFileSync(tried, '');
  } catch {}
  const pm = [
    ['apt-get', ['-o', 'DPkg::Lock::Timeout=120', 'install', '-y', '-qq', 'nftables']],
    ['dnf', ['install', '-y', '-q', 'nftables']],
    ['pacman', ['-S', '--noconfirm', '--needed', 'nftables']],
    ['zypper', ['--non-interactive', 'install', 'nftables']],
  ].find(([cmd]) => which(cmd));
  if (!pm) return;
  console.log('[firewall] Installing nftables so websites cannot connect to each other’s ports…');
  const opts = { env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' }, quiet: true, timeout: 10 * 60_000 };
  let r = await run(pm[0], pm[1], opts);
  if (r.code !== 0 && pm[0] === 'apt-get') {
    // Old package lists: refresh them once and try again.
    await run('apt-get', ['-o', 'DPkg::Lock::Timeout=120', 'update', '-qq'], opts);
    r = await run(pm[0], pm[1], opts);
  }
  if (r.code !== 0) console.error(`[firewall] Couldn't install nftables (exit code ${r.code}).`);
  forgetWhich('nft');
}

/** Remove the table (AutoNode uninstalled). */
export async function clear() {
  if (config.DEV || !isLinux || !which('nft')) return;
  await run('nft', ['delete', 'table', 'inet', TABLE], { quiet: true });
}
