/**
 * Rust websites: a folder with a Cargo.toml (and no package.json) is built with
 * cargo and started from target/release/<binary>.
 *
 * Cargo.toml comes from the repository, so it is untrusted: we read only the
 * few keys we need with a tiny line-based reader (no dependencies), and the
 * binary name must match BIN_NAME_RE before it can reach a start command that
 * the root daemon writes into the site's start script.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as config from './config.js';
import { run, which } from './util.js';

export const BIN_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

/** Folders where a system-wide cargo (e.g. `apt install cargo`) lives; these are on every site's PATH. */
const SYSTEM_BIN_DIRS = ['/usr/local/bin', '/usr/bin', '/bin'];

/**
 * rustup installs once into ~/.cargo/bin of the shared `autonode` user (HOME is config.paths.homeDir),
 * the toolchains into ~/.rustup. Websites run it from there, read-only.
 */
export const cargoBinDir = () => path.join(config.paths.homeDir, '.cargo', 'bin');
export const rustupHome = () => path.join(config.paths.homeDir, '.rustup');

/**
 * Environment that lets a website's own user run the shared toolchain: rustup finds the
 * toolchains in the shared RUSTUP_HOME, while cargo keeps its downloads (crates, git checkouts)
 * in the website's own home, so websites never share or tamper with each other's caches.
 */
export const toolchainEnv = (name) => ({ RUSTUP_HOME: rustupHome(), CARGO_HOME: path.join(config.paths.homesDir, name, '.cargo') });

/** 'node' (package.json, or nothing to go on) or 'rust' (a Cargo.toml without a package.json). */
export function kindOf(dir) {
  if (fs.existsSync(path.join(dir, 'package.json'))) return 'node';
  if (fs.existsSync(path.join(dir, 'Cargo.toml'))) return 'rust';
  return 'node';
}

/** Read a TOML basic or literal string at the start of `s` ("…" or '…'). */
function tomlString(s) {
  const m = /^"((?:[^"\\]|\\.)*)"/.exec(s) || /^'([^']*)'/.exec(s);
  if (!m) return null;
  return s[0] === '"' ? m[1].replace(/\\(.)/g, '$1') : m[1];
}

/**
 * The parts of Cargo.toml that decide which program to start:
 * `[package] name` / `default-run`, the `[[bin]]` names, and whether it is a workspace.
 */
export function parseCargoToml(text) {
  const out = { packageName: null, defaultRun: null, bins: [], workspace: false };
  let table = null;
  for (let line of String(text).split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[\[\s*([A-Za-z0-9_.-]+)\s*\]\]/.exec(line) || /^\[\s*([A-Za-z0-9_.-]+)\s*\]/.exec(line);
    if (header) {
      table = line.startsWith('[[') ? `[[${header[1]}]]` : header[1];
      if (table === '[[bin]]') out.bins.push(null);
      if (table === 'workspace') out.workspace = true;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+|"[^"]*")\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].replace(/^"|"$/g, '');
    const value = tomlString(kv[2]);
    if (value == null) continue;
    if (table === 'package' && key === 'name') out.packageName = value;
    else if (table === 'package' && key === 'default-run') out.defaultRun = value;
    else if (table === '[[bin]]' && key === 'name') out.bins[out.bins.length - 1] = value;
  }
  out.bins = out.bins.filter(Boolean);
  return out;
}

/**
 * The binary `cargo build --release` produces that should be started, or null.
 * Order: default-run, a [[bin]] named like the package, the first [[bin]], the package name.
 * Anything that isn't a plain name (letters, digits, - and _) is refused.
 */
export function binaryName(cargo) {
  const pick = cargo.defaultRun || (cargo.bins.includes(cargo.packageName) ? cargo.packageName : cargo.bins[0]) || cargo.packageName;
  return pick && BIN_NAME_RE.test(pick) ? pick : null;
}

/** Read Cargo.toml in a site folder (a regular file only, never through a symlink). */
export function readCargo(dir) {
  try {
    const file = path.join(dir, 'Cargo.toml');
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 256 * 1024) return null;
    return parseCargoToml(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Start command for a Rust site, or '' when Cargo.toml doesn't say which program to run. */
export function startCommand(dir) {
  const cargo = readCargo(dir);
  const bin = cargo && binaryName(cargo);
  return bin ? `./target/release/${bin}` : '';
}

/** True when a shell command runs cargo (e.g. a custom "cargo run --release" start command). */
export const usesCargo = (command) => /(^|[\s;&|()])cargo(\s|$)/.test(String(command || ''));

export function buildCommand(dir) {
  return fs.existsSync(path.join(dir, 'Cargo.lock')) ? 'cargo build --release --locked' : 'cargo build --release';
}

/** A real folder: not a link to one (the repository decides what is in a site folder). */
function isRealDir(p) {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Bytes in a file or folder, without following links; files in `skip` (dev:ino, hard links to kept files) count 0. */
async function treeSize(p, skip) {
  let st;
  try {
    st = await fs.promises.lstat(p);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return skip.has(`${st.dev}:${st.ino}`) ? 0 : st.size;
  let n = 0;
  for (const e of await fs.promises.readdir(p).catch(() => [])) n += await treeSize(path.join(p, e), skip);
  return n;
}

/**
 * What stays in target/release after a build is trimmed: the program Cargo.toml names, other
 * finished programs (regular, executable files) and shared libraries. Not dependency info (.d)
 * or Rust libraries (.rlib).
 */
function keepInRelease(name, st, bin) {
  if (!st.isFile()) return false;
  if (name === bin) return true;
  if (name.startsWith('.')) return false;
  if (/\.so(\.\d+)*$/.test(name)) return true;
  return (st.mode & 0o111) !== 0 && !/\.(d|rlib|rmeta)$/.test(name);
}

/**
 * After a successful `cargo build --release`, delete everything cargo left in target/ except
 * the finished programs at the top of target/release, so the website can still restart.
 * Gone: deps/, build/, incremental/, .fingerprint/, examples/, debug builds and the rest.
 * The programs at the top of target/release are hard links, so they survive deps/ going away.
 * The next build starts from scratch: only done when tidyTarget() can't keep the libraries. Never follows links: a target/ that is a link is left alone.
 * Returns the bytes freed.
 */
export async function trimTarget(dir) {
  const target = path.join(dir, 'target');
  if (!isRealDir(target)) return 0;
  const release = path.join(target, 'release');
  const cargo = readCargo(dir);
  const bin = cargo && binaryName(cargo);
  // Decide what stays first, so the hard links to it in deps/ are not counted as freed space.
  const kept = new Set();
  const dropInRelease = [];
  if (isRealDir(release)) {
    for (const name of await fs.promises.readdir(release)) {
      const st = await fs.promises.lstat(path.join(release, name)).catch(() => null);
      if (!st) continue;
      if (keepInRelease(name, st, bin)) kept.add(`${st.dev}:${st.ino}`);
      else dropInRelease.push(path.join(release, name));
    }
  }
  let freed = 0;
  const drop = async (p) => {
    freed += await treeSize(p, kept);
    await fs.promises.rm(p, { recursive: true, force: true }); // rm never follows symlinks
  };
  for (const e of await fs.promises.readdir(target, { withFileTypes: true })) {
    if (e.name === 'release' && e.isDirectory()) continue;
    await drop(path.join(target, e.name));
  }
  for (const p of dropInRelease) await drop(p);
  return freed;
}

/** The most a site's target/ may hold between builds; old library versions pile up in it. */
const KEEP_MOST = 5e9;
/** With less free disk space than this, nothing is kept. */
const KEEP_FREE = 10e9;

function freeSpace(dir) {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return 0;
  }
}

/**
 * After a successful `cargo build --release`: the compiled libraries stay in target/, so the next
 * build compiles only the website's own code. When they take too much room, or the disk is getting
 * full, only the finished programs stay (trimTarget). Returns { freed, kept } in bytes.
 */
export async function tidyTarget(dir, { most = KEEP_MOST, free = freeSpace(dir) } = {}) {
  const target = path.join(dir, 'target');
  if (!isRealDir(target)) return { freed: 0, kept: 0 };
  const size = await treeSize(target, new Set());
  if (size > most || free < KEEP_FREE) return { freed: await trimTarget(dir), kept: 0 };
  return { freed: 0, kept: size };
}

/** The packages in Cargo.lock that are the website's own code (no `source`: not downloaded), or [] when unknown. */
export function ownPackages(dir) {
  let text;
  try {
    const file = path.join(dir, 'Cargo.lock');
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 16 * 1024 * 1024) return [];
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const own = [];
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const name = /^name = "([A-Za-z0-9_][A-Za-z0-9_-]*)"\s*$/m.exec(block)?.[1];
    if (name && !/^source = /m.test(block)) own.push(name);
  }
  return own;
}

/**
 * Before a build: make cargo compile the website's own code again, keeping the libraries. Cargo
 * notices changes by file dates, and an unzipped or moved file can be older than the last build,
 * so it could keep running the old code. Without a usable Cargo.lock everything is built again.
 */
export async function forgetOwnCode(dir) {
  const release = path.join(dir, 'target', 'release');
  if (!isRealDir(path.join(dir, 'target')) || !isRealDir(release)) return;
  const own = new Set(ownPackages(dir));
  if (!own.size) {
    await trimTarget(dir);
    return;
  }
  const drop = async (folder, isOwn) => {
    const at = path.join(release, folder);
    if (!isRealDir(at)) return;
    for (const name of await fs.promises.readdir(at)) if (isOwn(name)) await fs.promises.rm(path.join(at, name), { recursive: true, force: true });
  };
  // Newer cargo has a folder per package in build/; older ones "<package>-<hash>" in .fingerprint/.
  await drop('build', (name) => own.has(name));
  await drop('.fingerprint', (name) => own.has(name.replace(/-[0-9a-f]{16}$/, '')));
}

const isExec = (p) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * Where the site user finds cargo, or null. Checks the autonode user's ~/.cargo/bin
 * and the system folders on the site PATH (not root's PATH: root's own rustup
 * install in /root/.cargo isn't usable by the site user). Not cached, so
 * installing Rust takes effect right away.
 */
export function findCargo() {
  if (config.DEV || process.platform === 'win32') {
    // Dev builds run with the developer's own PATH.
    const exts = process.platform === 'win32' ? ['.exe', ''] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter)) for (const e of exts) if (d && isExec(path.join(d, 'cargo' + e))) return path.join(d, 'cargo' + e);
    return null;
  }
  for (const d of [cargoBinDir(), ...SYSTEM_BIN_DIRS]) if (isExec(path.join(d, 'cargo'))) return path.join(d, 'cargo');
  return null;
}

const manualInstall = () => `sudo -u ${config.SITE_USER} env HOME=${config.paths.homeDir} CARGO_HOME=${config.paths.homeDir}/.cargo RUSTUP_HOME=${rustupHome()} sh -c "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal"`;

/** Shown where AutoNode can't install Rust itself (dev mode, or not Linux). */
export function missingCargoMessage() {
  return `Rust isn't installed on this server, so this website can't be built. Install it once on the server with: ${manualInstall()} — then press Install & Rebuild again.`;
}

/* ------------------------------------------------- automatic installation */

/**
 * Which rustup-init to download (https://static.rust-lang.org/rustup/dist/<triple>/rustup-init),
 * or null for a processor rustup has no installer for.
 */
export function rustupTriple(arch = process.arch, { armVersion = process.config?.variables?.arm_version, musl = isMusl() } = {}) {
  const libc = musl ? 'musl' : 'gnu';
  if (arch === 'x64') return `x86_64-unknown-linux-${libc}`;
  if (arch === 'arm64') return `aarch64-unknown-linux-${libc}`;
  if (musl) return null;
  if (arch === 'arm') return String(armVersion) === '6' ? 'arm-unknown-linux-gnueabihf' : 'armv7-unknown-linux-gnueabihf';
  if (arch === 'ia32') return 'i686-unknown-linux-gnu';
  if (arch === 'riscv64') return 'riscv64gc-unknown-linux-gnu';
  if (arch === 'ppc64') return os.endianness() === 'LE' ? 'powerpc64le-unknown-linux-gnu' : null;
  if (arch === 's390x') return 's390x-unknown-linux-gnu';
  if (arch === 'loong64') return 'loongarch64-unknown-linux-gnu';
  return null;
}

function isMusl() {
  try {
    return process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
  } catch {
    return false;
  }
}

/**
 * What Rust builds need besides cargo: a C compiler and linker (every build links with `cc`),
 * make, pkg-config and the OpenSSL headers (the most common native dependency of web crates).
 * Returns { cmd, args, update? } for the system's package manager, or null if it isn't one we know.
 */
export function systemPackages(pm) {
  if (pm === 'apt-get') return { cmd: 'apt-get', args: ['-o', 'DPkg::Lock::Timeout=120', 'install', '-y', '-qq', 'build-essential', 'pkg-config', 'libssl-dev', 'ca-certificates'], update: ['-o', 'DPkg::Lock::Timeout=120', 'update', '-qq'] };
  if (pm === 'dnf') return { cmd: 'dnf', args: ['install', '-y', '-q', 'gcc', 'gcc-c++', 'make', 'pkgconf-pkg-config', 'openssl-devel', 'ca-certificates'] };
  if (pm === 'pacman') return { cmd: 'pacman', args: ['-Sy', '--noconfirm', '--needed', 'base-devel', 'pkgconf', 'openssl', 'ca-certificates'] };
  if (pm === 'zypper') return { cmd: 'zypper', args: ['--non-interactive', 'install', 'gcc', 'gcc-c++', 'make', 'pkg-config', 'libopenssl-devel', 'ca-certificates'] };
  return null;
}

/** A status line in the deploy log (command output is passed through as it is). */
const note = (say, text) => say(`\n[${new Date().toLocaleTimeString()}] ${text}`);

const onSitePath = (bin) => SYSTEM_BIN_DIRS.some((d) => isExec(path.join(d, bin)));

/** The build tools that are missing, in plain words (empty when everything is there). */
async function missingBuildTools() {
  const missing = [];
  if (!onSitePath('cc') && !onSitePath('gcc')) missing.push('a C compiler');
  if (!onSitePath('make')) missing.push('make');
  if (!onSitePath('pkg-config')) missing.push('pkg-config');
  else if ((await run('pkg-config', ['--exists', 'openssl'], { quiet: true })).code !== 0) missing.push('the OpenSSL headers');
  return missing;
}

async function installBuildTools(say) {
  let missing = await missingBuildTools();
  if (!missing.length) return;
  const pm = ['apt-get', 'dnf', 'pacman', 'zypper'].find((p) => which(p));
  const pkgs = systemPackages(pm);
  if (pkgs) {
    note(say, `Installing build tools Rust needs (${missing.join(', ')})…\n`);
    const env = { ...process.env, DEBIAN_FRONTEND: 'noninteractive' };
    const opts = { env, onData: say, quiet: true, timeout: 15 * 60_000 };
    if (pkgs.update) await run(pkgs.cmd, pkgs.update, opts);
    const r = await run(pkgs.cmd, pkgs.args, opts);
    missing = await missingBuildTools();
    if (r.code !== 0 && missing.length) note(say, `⚠ The package manager reported a problem (exit code ${r.code}).\n`);
  }
  if (!missing.length) return;
  // Without a C compiler nothing links; the rest only matters to some crates, so carry on.
  if (missing.includes('a C compiler')) {
    throw new Error(`AutoNode couldn't install the build tools Rust needs (${missing.join(', ')}). Install them on the server (on Ubuntu or Debian: sudo apt-get install build-essential pkg-config libssl-dev), then press Install & Rebuild again.`);
  }
  note(say, `⚠ Couldn't install ${missing.join(', ')}. Most websites build without ${missing.length === 1 ? 'it' : 'them'}; if this build fails, install ${missing.length === 1 ? 'it' : 'them'} on the server.\n`);
}

/** Environment for rustup run as the toolchain's owner (the shared `autonode` user). */
const toolEnv = () => ({
  HOME: config.paths.homeDir,
  CARGO_HOME: path.join(config.paths.homeDir, '.cargo'),
  RUSTUP_HOME: rustupHome(),
  PATH: `${cargoBinDir()}:${SYSTEM_BIN_DIRS.join(':')}`,
  LANG: process.env.LANG || 'C.UTF-8',
});

async function installRustup(say, ids) {
  const triple = rustupTriple();
  if (!triple) throw new Error(`rustup has no installer for this kind of processor (${process.arch})`);
  const url = `https://static.rust-lang.org/rustup/dist/${triple}/rustup-init`;
  note(say, 'Installing Rust (downloading rustup, this happens once and all websites share it)…\n');
  const get = async (u) => {
    const res = await fetch(u, { signal: AbortSignal.timeout(5 * 60_000) });
    if (!res.ok) throw new Error(`the download from static.rust-lang.org failed (HTTP ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  };
  let bin, sum;
  try {
    [bin, sum] = await Promise.all([get(url), get(`${url}.sha256`)]);
  } catch (err) {
    throw new Error(/HTTP \d+/.test(err.message) ? err.message : `the download from static.rust-lang.org failed (${err.cause?.code || err.cause?.message || err.message})`);
  }
  const expected = sum.toString('utf8').trim().split(/\s+/)[0].toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected) || crypto.createHash('sha256').update(bin).digest('hex') !== expected) throw new Error('the downloaded installer was damaged on the way (checksum mismatch)');
  // The home folder belongs to the site user: a random name opened with O_EXCL never follows a planted link.
  // The name must start with "rustup-init": rustup decides from its own file name whether it is the installer.
  const file = path.join(config.paths.homeDir, `rustup-init-${crypto.randomBytes(8).toString('hex')}`);
  try {
    fs.writeFileSync(file, bin, { flag: 'wx', mode: 0o755 });
    const r = await run(file, ['-y', '--profile', 'minimal', '--default-toolchain', 'stable', '--no-modify-path'], { cwd: config.paths.homeDir, env: toolEnv(), uid: ids?.uid, gid: ids?.gid, onData: say, quiet: true, timeout: 20 * 60_000 });
    if (r.code !== 0) {
      const why = (r.stderr || r.stdout).trim().split('\n').pop()?.trim().slice(0, 300);
      throw new Error(`the Rust installer stopped with exit code ${r.code}${why ? ` (${why})` : ''}`);
    }
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** A rustup that lost its toolchain (interrupted install, cleaned ~/.rustup) gets the stable one back. */
async function repairToolchain(say, ids) {
  const rustup = path.join(cargoBinDir(), 'rustup');
  if (findCargo() !== path.join(cargoBinDir(), 'cargo') || !isExec(rustup)) return;
  const opts = { cwd: config.paths.homeDir, env: toolEnv(), uid: ids?.uid, gid: ids?.gid, quiet: true, timeout: 20 * 60_000 };
  if ((await run(path.join(cargoBinDir(), 'cargo'), ['--version'], opts)).code === 0) return;
  note(say, 'Rust is installed but has no working toolchain; installing the stable one…\n');
  await run(rustup, ['set', 'profile', 'minimal'], opts);
  const r = await run(rustup, ['default', 'stable'], { ...opts, onData: say });
  if (r.code !== 0) throw new Error(`rustup couldn't install the stable toolchain (exit code ${r.code})`);
}

/** Toolchain names a rust-toolchain file may ask for: a channel or version, optionally dated. */
export const CHANNEL_RE = /^(stable|beta|nightly|\d{1,3}\.\d{1,3}(\.\d{1,3})?)(-\d{4}-\d{2}-\d{2})?$/;

/**
 * The toolchain a project pins with rust-toolchain.toml (`[toolchain] channel = "…"`) or the
 * older one-line rust-toolchain file, or null. Untrusted: only names matching CHANNEL_RE count,
 * and the file is opened without following links.
 */
export function toolchainChannel(dir) {
  for (const name of ['rust-toolchain.toml', 'rust-toolchain']) {
    let text;
    try {
      const fd = fs.openSync(path.join(dir, name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > 64 * 1024) continue;
        text = fs.readFileSync(fd, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      continue;
    }
    let channel = null;
    if (/^\s*\[/m.test(text) || /=/.test(text)) {
      let table = null;
      for (let line of text.split(/\r?\n/)) {
        line = line.trim();
        const header = /^\[\s*([A-Za-z0-9_.-]+)\s*\]/.exec(line);
        if (header) table = header[1];
        const kv = /^channel\s*=\s*(.*)$/.exec(line);
        if (kv && table === 'toolchain') channel = tomlString(kv[1]);
      }
    } else channel = text.trim();
    return channel && CHANNEL_RE.test(channel) ? channel : null;
  }
  return null;
}

/**
 * Install the toolchain a project pins, as the toolchain's owner: websites can't write to the
 * shared toolchain, so rustup's own on-demand install would fail inside the build.
 */
async function ensureChannel(channel, say, ids) {
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(rustupHome(), 'toolchains'), { withFileTypes: true });
  } catch {}
  const have = entries.some((e) => e.isDirectory() && e.name.startsWith(`${channel}-`));
  if (have) return;
  note(say, `This project asks for the Rust ${channel} toolchain; installing it (once, shared by all websites)…\n`);
  const r = await run(path.join(cargoBinDir(), 'rustup'), ['toolchain', 'install', channel, '--profile', 'minimal', '--no-self-update'], { cwd: config.paths.homeDir, env: toolEnv(), uid: ids?.uid, gid: ids?.gid, onData: say, quiet: true, timeout: 20 * 60_000 });
  if (r.code !== 0) throw new Error(`rustup couldn't install the ${channel} toolchain that rust-toolchain.toml asks for (exit code ${r.code})`);
}

let installing = null;

/**
 * Make sure a Rust website can be built: the system build tools (installed by root
 * with the package manager) and cargo for the site user (rustup, in its home folder).
 * Quick when everything is already there. Two deploys at once share one installation.
 * `ids` is the toolchain owner's { uid, gid } (the shared `autonode` user, never a website's).
 * `dir`: the website's folder, to install a toolchain its rust-toolchain file pins.
 */
export function ensureToolchain({ say = () => {}, ids = null, dir = null } = {}) {
  if (config.DEV || process.platform !== 'linux') {
    // Never install anything on a developer's computer.
    return findCargo() ? Promise.resolve() : Promise.reject(new Error(missingCargoMessage()));
  }
  installing ||= (async () => {
    try {
      await installBuildTools(say);
      try {
        if (!findCargo()) {
          await installRustup(say, ids);
          if (!findCargo()) throw new Error('cargo is still missing after the installation');
          note(say, 'Rust is installed.\n');
        }
        await repairToolchain(say, ids);
      } catch (err) {
        throw new Error(`AutoNode couldn't install Rust by itself: ${err.message}. Check that the server is connected to the internet and has free disk space, then press Install & Rebuild again. To install it by hand, run on the server: ${manualInstall()}`);
      }
    } finally {
      installing = null;
    }
  })();
  // A pinned toolchain is per project, so it is checked after the shared installation.
  const channel = dir && toolchainChannel(dir);
  if (!channel) return installing;
  return installing.then(async () => {
    if (findCargo() !== path.join(cargoBinDir(), 'cargo')) return; // a system cargo without rustup: nothing to pin
    try {
      await ensureChannel(channel, say, ids);
    } catch (err) {
      throw new Error(`${err.message}. Check that the server is connected to the internet and has free disk space, then press Install & Rebuild again.`);
    }
  });
}
