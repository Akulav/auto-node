/**
 * Snapshots: a compressed copy of a website's folder (code + .git, without
 * node_modules or a Rust site's target/), taken automatically before every GitHub deploy and on demand.
 * Restoring one puts the files back, keeps locked files as they are now, leaves
 * DATA_DIR alone, then reinstalls, rebuilds and restarts.
 *
 * Stored root-only in /var/lib/autonode/snapshots/<site>/<id>.tar.gz + <id>.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import * as config from './config.js';
import { getSite, siteDir, siteKind, fixOwnership } from './sites.js';
import { siteUser } from './siteusers.js';
import { lockedFiles } from './locks.js';
import { HttpError, which, writeFileAtomic } from './util.js';

const ID_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-z]{4}$/;
const dirFor = (name) => path.join(config.paths.snapshotsDir, name);

function newId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
}

/**
 * Ids only have one-second resolution (the suffix is random), so they can't order
 * snapshots taken in the same second. Each snapshot also stores a strictly increasing
 * `seq`; older snapshots without one fall back to their timestamp.
 */
let lastSeq = 0;
const nextSeq = () => (lastSeq = Math.max(Date.now(), lastSeq + 1));
const order = (s) => (Number.isFinite(s.seq) ? s.seq : Date.parse(s.at) || 0);

function checkId(id) {
  if (!ID_RE.test(String(id))) throw new HttpError(400, 'Invalid snapshot.');
  return id;
}

/**
 * Run tar with the archive on stdin or stdout ("-f -"), never as a path argument: tar reads
 * "host:path" names as a remote archive, and the archive file stays opened by root either way.
 */
function tar(args, { uid, gid, stdin, stdout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', args, { uid, gid, stdio: [stdin ? 'pipe' : 'ignore', stdout ? 'pipe' : 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    if (stdin) pipeline(stdin, child.stdin).catch(() => {});
    const written = stdout ? pipeline(child.stdout, stdout) : Promise.resolve();
    // GNU tar exits 1 for "file changed as we read it": still a usable snapshot.
    child.on('close', (code) => {
      if (code > 1) return reject(new Error(err.trim().split('\n').pop() || `tar exited with ${code}`));
      written.then(resolve, reject);
    });
  });
}

export function list(name) {
  getSite(name);
  let files = [];
  try {
    files = fs.readdirSync(dirFor(name)).filter((f) => f.endsWith('.json'));
  } catch {}
  const out = [];
  for (const f of files) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dirFor(name), f), 'utf8'));
      if (fs.existsSync(path.join(dirFor(name), `${meta.id}.tar.gz`))) out.push(meta);
    } catch {}
  }
  return out.sort((a, b) => order(b) - order(a) || b.id.localeCompare(a.id)); // newest first
}

/** At most this many snapshots per website, whatever older settings asked for. */
export const MAX_KEEP = 2;

/** Keep the newest ones. `protect`: a snapshot that must survive (the one being restored). */
function prune(name, protect = null) {
  const keep = Math.max(1, Math.min(MAX_KEEP, Number(config.get().snapshots?.keep) || MAX_KEEP));
  for (const s of list(name).slice(keep)) if (s.id !== protect) remove(name, s.id);
}

/** Take a snapshot. Returns its metadata (or null if the folder is empty). */
export async function create(name, { reason = 'manual', commit = null, protect = null } = {}) {
  getSite(name);
  if (!which('tar')) throw new HttpError(500, 'The "tar" program is missing.');
  const src = siteDir(name);
  if (!fs.existsSync(src) || !fs.readdirSync(src).length) return null;
  const dir = dirFor(name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = newId();
  const file = path.join(dir, `${id}.tar.gz`);
  // Read as root (tar stores symlinks, it doesn't follow them); written to a root-only folder.
  try {
    // A Rust site's build output (target/) is rebuilt by cargo, like node_modules is reinstalled.
    // Only the top-level target/ of Rust sites: listing the other entries keeps every "src/target"
    // (tar's --exclude can't be anchored the same way by GNU tar and bsdtar). "./" stops a name
    // starting with "-" from being read as an option.
    const members = siteKind(getSite(name)) === 'rust' ? fs.readdirSync(src).filter((e) => e !== 'target').map((e) => `./${e}`) : ['.'];
    await tar(['-czf', '-', '--exclude=node_modules', '--exclude=*.autonode-upload', '--exclude=*.autonode-tmp', '-C', src, ...members], { stdout: fs.createWriteStream(file + '.part', { mode: 0o600 }) });
    fs.renameSync(file + '.part', file);
  } catch (err) {
    fs.rmSync(file + '.part', { force: true }); // a failed snapshot must not fill the disk
    throw err;
  }
  fs.chmodSync(file, 0o600);
  const meta = { id, at: new Date().toISOString(), seq: nextSeq(), reason, commit, size: fs.statSync(file).size };
  writeFileAtomic(path.join(dir, `${id}.json`), JSON.stringify(meta));
  prune(name, protect);
  return meta;
}

export function remove(name, id) {
  checkId(id);
  for (const ext of ['.tar.gz', '.json']) fs.rmSync(path.join(dirFor(name), id + ext), { force: true });
}

/**
 * Put a snapshot back. Locked files keep their current version; DATA_DIR is untouched.
 * Returns { restored, safety } — the caller then reinstalls/rebuilds/restarts.
 */
export async function restore(name, id) {
  const site = getSite(name);
  checkId(id);
  const file = path.join(dirFor(name), `${id}.tar.gz`);
  if (!fs.existsSync(file)) throw new HttpError(404, 'That snapshot no longer exists.');
  const { plainFile, copyNoFollow, prepareTarget } = await import('./deploy.js');

  // 1) Safety net: a snapshot of right now, so the restore itself can be undone. Its pruning must
  //    not delete the snapshot we are about to extract (restoring the oldest one) after the folder is emptied.
  const safety = await create(name, { reason: `before restoring ${id}`, protect: id });
  if (!fs.existsSync(file)) throw new HttpError(404, 'That snapshot no longer exists.');

  // 2) Set locked files aside (they must survive with their current content).
  const keep = lockedFiles(name, site.locks || []).filter((p) => plainFile(site, p));
  const aside = fs.mkdtempSync(path.join(config.paths.tmpDir, 'restore-'));
  try {
    for (const p of keep) {
      const target = path.join(aside, p);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      copyNoFollow(path.join(siteDir(name), p), target);
    }

    // 3) Empty the website folder (rm never follows symlinks) and extract as the site user.
    const dir = siteDir(name);
    for (const e of fs.readdirSync(dir)) fs.rmSync(path.join(dir, e), { recursive: true, force: true });
    const ids = await siteUser(name);
    if (!ids && !config.DEV) throw new HttpError(500, `The website "${name}" has no Linux user of its own yet. Restart AutoNode to create it.`);
    // The snapshot is root-only, so root streams it to a tar that runs as the site user and can only write the site.
    await tar(['-xzf', '-', '-C', dir], { uid: ids?.uid, gid: ids?.gid, stdin: fs.createReadStream(file) });

    // 4) Locked files back.
    for (const p of keep) copyNoFollow(path.join(aside, p), prepareTarget(site, p));
    await fixOwnership(name, dir);
  } finally {
    fs.rmSync(aside, { recursive: true, force: true });
  }
  return { restored: id, safety: safety?.id || null, keptLocked: keep };
}
