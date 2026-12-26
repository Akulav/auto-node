import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import * as config from './config.js';
import { runner, siteEnv } from './runner.js';
import * as rust from './rust.js';
import { staticSite, serveCommand, NODE_ENTRIES } from './static.js';
import * as firewall from './firewall.js';
import { siteUser, ensureSiteUser, removeSiteUser, chownToSite, prepareFolders, siteHome } from './siteusers.js';
import { run, HttpError, SITE_NAME_RE, HOSTNAME_RE, ENV_KEY_RE, normalizeHostname, isLinux } from './util.js';

export const siteDir = (name) => path.join(config.paths.sitesDir, name);
export const siteDataDir = (name) => path.join(config.paths.siteDataRoot, name);

/**
 * Make sure the website has its own Linux user and that its folders (code, DATA_DIR, home)
 * belong to that user and are private to it. Moves a website over from the shared user of
 * older versions (or repairs folders left owned by root) on the way. Quick when all is well.
 */
export async function prepareSite(name) {
  await ensureSiteUser(name);
  await prepareFolders(name, [siteDir(name), siteDataDir(name), siteHome(name)]);
}

/** Create the website's DATA_DIR (and its user and other folders if needed). */
export async function ensureDataDir(name) {
  await prepareSite(name);
  return siteDataDir(name);
}

/**
 * Websites shared one home folder (npm and cargo download caches) before each had its own user.
 * Those caches could have been changed by any website, so they are dropped once; the shared
 * home keeps only the Rust toolchain.
 */
export function dropSharedCaches() {
  if (config.DEV || !isLinux) return;
  const done = path.join(config.paths.homeDir, '.autonode-caches-dropped');
  if (fs.existsSync(done)) return;
  for (const d of ['.npm', '.cache', path.join('.cargo', 'registry'), path.join('.cargo', 'git')]) fs.rmSync(path.join(config.paths.homeDir, d), { recursive: true, force: true });
  try {
    fs.writeFileSync(done, '');
  } catch {}
}

/** Separate the websites' ports again (after a website was added, removed or moved to another port). */
export function syncFirewall() {
  return firewall.sync(allSites(), async (name) => (await siteUser(name))?.uid);
}

export function getSite(name) {
  // hasOwn: names like "__proto__" or "constructor" must not resolve to Object internals.
  const all = config.get().sites;
  if (!Object.hasOwn(all, name)) throw new HttpError(404, 'That website does not exist.');
  return all[name];
}

export function allSites() {
  return Object.values(config.get().sites).sort((a, b) => a.name.localeCompare(b.name));
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

/**
 * Ports a website must never use. The public proxy forwards internet traffic to a
 * site's port from 127.0.0.1, so a site on the dashboard port would put the
 * LAN-only dashboard on the internet (and on the proxy's own ports, a loop).
 */
export function reservedPorts() {
  const c = config.get();
  return new Set([c.dashboard.port, c.proxy.httpPort, c.proxy.httpsPort]);
}

async function nextPort() {
  const used = new Set([...allSites().map((s) => s.port), ...reservedPorts()]);
  for (let p = 3001; p < 3999; p++) if (!used.has(p) && (await portFree(p))) return p;
  throw new HttpError(500, 'No free port available.');
}

/** Hand files (recursively) to the website's own user. */
export async function fixOwnership(name, target) {
  if (config.DEV || !isLinux) return;
  await chownToSite(name, target);
}

/**
 * What kind of website a folder holds: 'rust' (a Cargo.toml without a package.json), 'static' (plain
 * HTML without a server or start command: AutoNode serves the files) or 'node' (everything else).
 */
export function siteKind(site) {
  const dir = siteDir(site.name);
  if (rust.kindOf(dir) === 'rust') return 'rust';
  return !site.startCommand?.trim() && staticSite(dir) ? 'static' : 'node';
}

/**
 * Whether deploys must make sure Rust is installed: a Rust site, or any site whose own
 * commands call cargo (a Node.js project with a Rust server next to its package.json, say).
 */
export const needsRust = (site) => siteKind(site) === 'rust' || [site.startCommand, site.installCommand, site.buildCommand].some(rust.usesCargo);

/** One argument for /bin/sh, quoted only when it needs to be. */
export const shellWord = (s) => (/^[\w./@+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/** Figure out how to start a site when the user didn't specify. '' means: couldn't tell. */
export function detectStartCommand(site) {
  if (site.startCommand?.trim()) return site.startCommand.trim();
  const dir = siteDir(site.name);
  if (rust.kindOf(dir) === 'rust') return rust.startCommand(dir);
  const plain = staticSite(dir);
  if (plain) return serveCommand(plain);
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.scripts?.start) return 'npm start';
    // "main" comes from the repository and ends up in a shell script: plain names as they are,
    // anything else in single quotes so the shell expands nothing in it ($(…), `…`).
    if (typeof pkg.main === 'string' && pkg.main && fs.existsSync(path.join(dir, pkg.main))) return `node ${shellWord(pkg.main)}`;
  } catch {}
  for (const f of NODE_ENTRIES) {
    if (fs.existsSync(path.join(dir, f))) return `node ${f}`;
  }
  return 'npm start';
}

export async function withStatus(sites) {
  const status = await runner().statusAll(sites.map((s) => s.name));
  return sites.map((s) => publicSite(s, status[s.name]));
}

/** Strip secrets before sending to the browser. */
export function publicSite(s, status) {
  return {
    ...s,
    git: s.git ? { ...s.git, token: s.git.token ? '••••••••' : null, hasToken: !!s.git.token } : null,
    detectedCommand: detectStartCommand(s),
    kind: siteKind(s),
    dataDir: siteDataDir(s.name),
    access: s.access ? { enabled: !!s.access.enabled, username: s.access.username || '' } : { enabled: false, username: '' }, // never the password hash
    status: status || { state: 'stopped' },
  };
}

export async function createSite({ name, title, template = 'starter' }) {
  name = String(name || '').trim().toLowerCase();
  if (!SITE_NAME_RE.test(name)) throw new HttpError(400, 'Use lowercase letters, numbers and dashes (e.g. "my-blog").');
  if (Object.hasOwn(config.get().sites, name)) throw new HttpError(409, 'A website with that name already exists.');
  const dir = siteDir(name);
  fs.mkdirSync(dir, { recursive: true });
  const site = {
    name,
    title: String(title || name).slice(0, 80),
    port: await nextPort(),
    hostnames: [],
    startCommand: '',
    installCommand: '',
    buildCommand: '',
    env: {},
    enabled: false,
    createdAt: new Date().toISOString(),
    git: null,
  };
  if (template === 'starter' && fs.readdirSync(dir).length === 0) writeStarter(dir, site);
  config.update((c) => {
    c.sites[name] = site;
  });
  await prepareSite(name);
  await syncFirewall();
  return site;
}

function writeStarter(dir, site) {
  // The title is user text going into HTML inside a JS template literal: escape for both.
  const title = site.title
    .replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
    .replace(/[\\`$]/g, (ch) => `\\${ch}`);
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: site.name, version: '1.0.0', private: true, type: 'module', scripts: { start: 'node server.js' } }, null, 2) + '\n',
  );
  fs.writeFileSync(
    path.join(dir, 'server.js'),
    `import http from 'node:http';

const port = process.env.PORT || 3000;

http
  .createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(\`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:17px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;background:#f5f5f7;color:#1d1d1f}
@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}}h1{font-size:48px;letter-spacing:-.02em;margin:0}p{color:#86868b}</style>
<main style="text-align:center"><h1>${title}</h1><p>Your website is live. Edit <b>server.js</b> in AutoNode to change this page.</p></main>\`);
  })
  .listen(port, () => console.log(\`Listening on port \${port}\`));
`,
  );
}

export async function updateSite(name, patch) {
  const site = getSite(name);
  const next = { ...site };
  if (patch.title != null) next.title = String(patch.title).slice(0, 80);
  for (const k of ['startCommand', 'installCommand', 'buildCommand']) {
    if (patch[k] != null) {
      const v = String(patch[k]).trim();
      if (/[\n\r]/.test(v)) throw new HttpError(400, 'Commands must be a single line.');
      next[k] = v.slice(0, 500);
    }
  }
  if (patch.port != null) {
    const p = Number(patch.port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new HttpError(400, 'Port must be between 1024 and 65535.');
    if (reservedPorts().has(p)) throw new HttpError(400, `Port ${p} is used by AutoNode itself. Pick another one.`);
    if (allSites().some((s) => s.name !== name && s.port === p)) throw new HttpError(409, 'Another website already uses that port.');
    next.port = p;
  }
  if (patch.memoryLimitMB !== undefined) {
    const mb = patch.memoryLimitMB === null || patch.memoryLimitMB === '' ? null : Number(patch.memoryLimitMB);
    if (mb !== null && (!Number.isInteger(mb) || mb < 64 || mb > 1048576)) throw new HttpError(400, 'Memory limit must be at least 64 MB (or empty for no limit).');
    next.memoryLimitMB = mb;
  }
  if (patch.health !== undefined) {
    const { normalize } = await import('./health.js');
    next.health = normalize(patch.health);
  }
  if (patch.env != null) {
    const env = {};
    for (const [k, v] of Object.entries(patch.env)) {
      if (!ENV_KEY_RE.test(k)) throw new HttpError(400, `"${k}" is not a valid variable name.`);
      if (k === 'PORT') continue;
      env[k] = String(v);
    }
    next.env = env;
  }
  config.update((c) => {
    c.sites[name] = next;
  });
  if (next.port !== site.port) await syncFirewall();
  return next;
}

export async function addHostname(name, hostname) {
  const h = normalizeHostname(hostname);
  if (!HOSTNAME_RE.test(h) || h.startsWith('*.')) throw new HttpError(400, 'Enter a domain like akulav.com or blog.akulav.com.');
  const owner = allSites().find((s) => s.hostnames.includes(h));
  if (owner) throw new HttpError(409, `${h} is already connected to "${owner.name}".`);
  getSite(name);
  config.update((c) => {
    c.sites[name].hostnames.push(h);
  });
  return h;
}

export function removeHostname(name, hostname) {
  config.update((c) => {
    const s = c.sites[name];
    if (s) s.hostnames = s.hostnames.filter((x) => x !== hostname);
  });
}

export async function startSite(name) {
  const site = getSite(name);
  await ensureDataDir(name);
  const command = detectStartCommand(site);
  if (!command) throw new HttpError(400, "AutoNode couldn't tell from Cargo.toml which program to start. Add a [package] name, or set the Start command in Settings (for example ./target/release/my-app).");
  // Otherwise npm would fail and be restarted every few seconds.
  if (command === 'npm start' && !site.startCommand?.trim() && !fs.existsSync(path.join(siteDir(name), 'package.json')))
    throw new HttpError(400, "AutoNode found nothing to start: there is no index.html, package.json or server.js in this website's folder. Add your files, or set the Start command in Settings.");
  // Otherwise systemd would restart "cargo: not found" every few seconds.
  if (rust.usesCargo(command) && !rust.findCargo())
    throw new HttpError(400, `The start command uses cargo, but Rust isn't installed on this server yet. Press Install & Rebuild on the Overview tab: AutoNode installs Rust, builds the website and starts it.`);
  await runner().start(site, command);
  config.update((c) => {
    c.sites[name].enabled = true;
  });
}

export async function stopSite(name) {
  const site = getSite(name);
  await runner().stop(site);
  config.update((c) => {
    c.sites[name].enabled = false;
  });
}

export async function restartSite(name) {
  return startSite(name);
}

export async function deleteSite(name) {
  getSite(name);
  await runner().remove(name);
  fs.rmSync(siteDir(name), { recursive: true, force: true });
  fs.rmSync(siteDataDir(name), { recursive: true, force: true });
  fs.rmSync(siteHome(name), { recursive: true, force: true });
  for (const d of [config.paths.snapshotsDir, config.paths.rescuedDir, config.paths.historyDir]) fs.rmSync(path.join(d, name), { recursive: true, force: true });
  for (const f of [path.join(config.paths.historyDir, `${name}.json`), path.join(config.paths.visitorsDir, `${name}.json`)]) fs.rmSync(f, { force: true });
  config.update((c) => {
    delete c.sites[name];
  });
  // After the files: nothing may be left owned by a uid that a future user could get.
  await removeSiteUser(name);
  await syncFirewall();
}

/** Run a shell command inside a site folder as the website's own user, streaming output. */
export async function runInSite(name, command, onData, { timeoutMs = 30 * 60_000 } = {}) {
  const site = getSite(name);
  await prepareSite(name);
  const ids = await siteUser(name);
  if (!ids && !config.DEV && isLinux) throw new Error(`The website "${name}" has no Linux user of its own, so AutoNode won't run its commands. Restart AutoNode to create it.`);
  // Don't hand the root daemon's own environment to website build commands.
  const base = config.DEV ? process.env : { LANG: process.env.LANG || 'C.UTF-8' };
  // Builds need devDependencies.
  const env = { ...base, ...siteEnv(site), NODE_ENV: 'development', npm_config_cache: path.join(siteHome(name), '.npm') };
  if (config.DEV) env.PATH = process.env.PATH;
  onData?.(`$ ${command}\n`);
  const r = await run(command, [], { cwd: siteDir(name), env, shell: config.DEV ? true : '/bin/sh', uid: ids?.uid, gid: ids?.gid, onData, timeout: timeoutMs });
  if (r.code !== 0) throw new Error(`"${command}" failed (exit code ${r.code}).`);
}

export function newSecret() {
  return crypto.randomBytes(24).toString('base64url');
}
