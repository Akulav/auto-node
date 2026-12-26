/**
 * Full export / import of AutoNode.
 *
 * - Settings export: one JSON file with every setting, website definition,
 *   environment variable, Cloudflare token and certificate (+ private key).
 * - Full export: a .tar.gz with that JSON plus every website's files
 *   (node_modules is skipped — it is reinstalled on import).
 *
 * Import restores into the current machine: websites with the same name are
 * replaced, others are kept. The dashboard password on this machine is kept.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import * as config from './config.js';
import * as certs from './certs.js';
import { runner } from './runner.js';
import { siteDir, siteDataDir, siteKind, fixOwnership, prepareSite, syncFirewall, allSites, startSite, reservedPorts } from './sites.js';
import { deploy, normalizeRepo, BRANCH_RE } from './deploy.js';
import { HttpError, SITE_NAME_RE, HOSTNAME_RE, ENV_KEY_RE, which } from './util.js';

const FORMAT = 'autonode-backup';
const JSON_NAME = 'autonode-backup.json';

export function buildManifest() {
  const c = structuredClone(config.get());
  // Restoring never uses these, and with the session secret anyone holding the file could sign
  // in to this dashboard without the password. Backups still hold tokens and keys: keep them private.
  delete c.sessionSecret;
  delete c.auth;
  const certList = [];
  for (const info of certs.list()) {
    try {
      certList.push({
        id: info.id,
        cert: fs.readFileSync(path.join(config.paths.certsDir, `${info.id}.crt`), 'utf8'),
        key: fs.readFileSync(path.join(config.paths.certsDir, `${info.id}.key`), 'utf8'),
      });
    } catch {}
  }
  return {
    format: FORMAT,
    formatVersion: 1,
    autonodeVersion: config.pkg.version,
    createdAt: new Date().toISOString(),
    hostname: os.hostname(),
    config: c,
    certs: certList,
  };
}

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

export function exportFilename(withFiles) {
  return `autonode-backup-${stamp()}.${withFiles ? 'tar.gz' : 'json'}`;
}

/** Passes everything through, telling `onBytes` how much went by. */
const counter = (onBytes) =>
  new Transform({
    transform(chunk, enc, cb) {
      onBytes(chunk.length);
      cb(null, chunk);
    },
  });

const gzip = promisify(zlib.gzip);
const GZIP_PIECE = 1024 * 1024;
// Two cores at most: websites need the others.
const GZIP_CORES = Math.min(2, os.cpus().length || 1);

/**
 * gzip on two cores: the stream is cut into pieces that are compressed side by side and written in
 * order. A .gz made of several pieces is standard gzip, so tar and every other tool opens it as usual.
 */
export async function* gzipParallel(source) {
  const working = [];
  let piece = [];
  let size = 0;
  const compress = () => {
    const p = gzip(Buffer.concat(piece, size));
    p.catch(() => {}); // reported when its turn comes; this keeps an abandoned backup from crashing AutoNode
    working.push(p);
    piece = [];
    size = 0;
  };
  for await (const chunk of source) {
    piece.push(chunk);
    size += chunk.length;
    if (size < GZIP_PIECE) continue;
    compress();
    if (working.length >= GZIP_CORES) yield await working.shift();
  }
  if (size) compress();
  while (working.length) yield await working.shift();
}

/** Stop writing and wait until the file is really closed: one still being opened would appear after it was removed. */
async function closeFile(stream) {
  if (!stream || stream.closed) return;
  const closed = new Promise((r) => stream.once('close', r));
  stream.destroy();
  await closed;
}

/** About how many bytes tar will write for the website files (same exclusions as streamFullExport). */
export async function measureExport({ signal } = {}) {
  const rustTargets = new Set(allSites().filter((s) => siteKind(s) === 'rust').map((s) => path.join(siteDir(s.name), 'target')));
  let total = 0;
  const walk = async (dir) => {
    signal?.throwIfAborted();
    const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
    const files = [];
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.name === 'node_modules' || rustTargets.has(full) || /\.autonode-(upload|tmp)$/.test(e.name)) continue;
      total += 512; // every entry has a header block
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) files.push(full);
    }
    for (let i = 0; i < files.length; i += 16) {
      const sizes = await Promise.all(files.slice(i, i + 16).map((f) => fs.promises.lstat(f).then((st) => st.size, () => 0)));
      for (const size of sizes) total += Math.ceil(size / 512) * 512;
    }
  };
  for (const root of [config.paths.sitesDir, config.paths.siteDataRoot]) await walk(root);
  return total;
}

/**
 * Stream a .tar.gz containing the manifest and all website files. Compressed here rather than by tar,
 * so `onBytes` can follow how much of the files has been read.
 */
export async function streamFullExport(out, { onBytes = () => {}, signal } = {}) {
  if (!which('tar')) throw new HttpError(500, 'The "tar" program is missing.');
  const tmp = fs.mkdtempSync(path.join(config.paths.tmpDir, 'export-'));
  fs.writeFileSync(path.join(tmp, JSON_NAME), JSON.stringify(buildManifest(), null, 2), { mode: 0o600 });
  // Rust build output is rebuilt on restore like node_modules is reinstalled.
  const rustTargets = allSites()
    .filter((s) => siteKind(s) === 'rust')
    .map((s) => `--exclude=sites/${s.name}/target`);
  const args = ['-cf', '-', '--exclude=node_modules', ...rustTargets, '--exclude=*.autonode-upload', '--exclude=*.autonode-tmp', '-C', tmp, JSON_NAME];
  if (fs.existsSync(config.paths.sitesDir)) args.push('-C', config.paths.dataDir, 'sites');
  if (fs.existsSync(config.paths.siteDataRoot)) args.push('-C', config.paths.dataDir, path.basename(config.paths.siteDataRoot)); // each site's DATA_DIR
  const child = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  try {
    await pipeline(child.stdout, counter(onBytes), gzipParallel, out, { signal });
    const code = await new Promise((r) => (child.exitCode != null ? r(child.exitCode) : child.on('close', r)));
    if (code > 1) throw new Error(err.trim() || `tar exited with ${code}`);
  } finally {
    if (child.exitCode == null) child.kill(); // cancelled, or the other end went away
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function validateManifest(m) {
  if (!m || m.format !== FORMAT || !m.config || typeof m.config !== 'object') throw new HttpError(400, "That file isn't an AutoNode backup.");
  const sites = m.config.sites;
  if (sites != null && (typeof sites !== 'object' || Array.isArray(sites))) throw new HttpError(400, "That file isn't an AutoNode backup.");
  // restore() uses s.name for folder paths (deleted and replaced as root), so it must match the validated key.
  for (const [name, s] of Object.entries(sites || {})) {
    if (!SITE_NAME_RE.test(name) || !s || s.name !== name) throw new HttpError(400, `Backup contains an invalid website name: ${name}`);
    if (!Number.isInteger(s.port) || s.port < 1024 || s.port > 65535) throw new HttpError(400, `Backup has an invalid port for ${name}.`);
    // The same rules the dashboard applies when you type these in: a backup file is just as untrusted.
    if (s.hostnames != null && (!Array.isArray(s.hostnames) || s.hostnames.some((h) => typeof h !== 'string' || !HOSTNAME_RE.test(h) || h.startsWith('*.'))))
      throw new HttpError(400, `Backup has invalid domains for ${name}.`);
    if (s.env != null && (typeof s.env !== 'object' || Array.isArray(s.env) || Object.keys(s.env).some((k) => !ENV_KEY_RE.test(k))))
      throw new HttpError(400, `Backup has invalid environment variables for ${name}.`);
    for (const k of ['startCommand', 'installCommand', 'buildCommand']) {
      if (s[k] != null && (typeof s[k] !== 'string' || /[\r\n]/.test(s[k]))) throw new HttpError(400, `Backup has an invalid ${k.replace('Command', '')} command for ${name}.`);
    }
    // The branch and address go to git as arguments: hold them to the rules of the Deploys tab.
    if (s.git != null) {
      let repoOk = false;
      try {
        // Dev mode and tests deploy from local folders; a real server only ever saves https addresses.
        repoOk = typeof s.git === 'object' && typeof s.git.repo === 'string' && !s.git.repo.startsWith('-') && (config.DEV || normalizeRepo(s.git.repo) === s.git.repo);
      } catch {}
      if (!repoOk || typeof s.git.branch !== 'string' || !BRANCH_RE.test(s.git.branch)) throw new HttpError(400, `Backup has an invalid GitHub connection for ${name}.`);
    }
  }
  return m;
}

/** Inspect a backup file without applying it. */
export async function inspect(file) {
  const { manifest, cleanup } = await open(file);
  cleanup();
  return summary(manifest);
}

function summary(m) {
  return {
    createdAt: m.createdAt,
    autonodeVersion: m.autonodeVersion,
    hostname: m.hostname,
    sites: Object.values(m.config.sites || {}).map((s) => ({ name: s.name, title: s.title, hostnames: s.hostnames })),
    certificates: m.certs?.length || 0,
    cloudflare: !!m.config.cloudflare?.apiToken,
  };
}

/** Extract with the archive on stdin (tar would read a "host:path" file name as a remote archive). */
function untar(file, args) {
  return new Promise((resolve) => {
    const child = spawn('tar', args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30 * 60_000);
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => (clearTimeout(timer), resolve({ code: 127, stderr: err.message })));
    child.on('close', (code) => (clearTimeout(timer), resolve({ code: code ?? 1, stderr })));
    pipeline(fs.createReadStream(file), child.stdin).catch(() => {});
  });
}

async function open(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(2);
  fs.readSync(fd, head, 0, 2, 0);
  fs.closeSync(fd);
  if (head[0] === 0x1f && head[1] === 0x8b) {
    if (!which('tar')) throw new HttpError(500, 'The "tar" program is missing.');
    const dir = fs.mkdtempSync(path.join(config.paths.tmpDir, 'import-'));
    // We run as root: don't recreate the archive's owners; fixOwnership() hands files to the site user.
    // --no-same-permissions: no setuid/setgid bits or odd modes from the archive. The archive comes in on stdin.
    const r = await untar(file, ['--no-same-owner', '--no-same-permissions', '-xzf', '-', '-C', dir]);
    if (r.code !== 0) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new HttpError(400, `Couldn't open the backup: ${r.stderr.trim()}`);
    }
    let manifest;
    try {
      manifest = validateManifest(JSON.parse(fs.readFileSync(path.join(dir, JSON_NAME), 'utf8')));
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err instanceof HttpError ? err : new HttpError(400, "That file isn't an AutoNode backup.");
    }
    return { manifest, filesDir: path.join(dir, 'sites'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new HttpError(400, "That file isn't an AutoNode backup.");
  }
  return { manifest: validateManifest(manifest), filesDir: null, cleanup: () => {} };
}

/* ------------------------------------------------------ scheduled backups */

const STORED_RE = /^autonode-backup-[0-9-]+(?:-auto|-manual)?\.tar\.gz$/;

export function storedFile(name) {
  if (!STORED_RE.test(String(name))) throw new HttpError(400, 'Invalid backup name.');
  const file = path.join(config.paths.backupsDir, name);
  if (!fs.existsSync(file)) throw new HttpError(404, 'That backup no longer exists.');
  return file;
}

export function listStored() {
  let names = [];
  try {
    names = fs.readdirSync(config.paths.backupsDir).filter((n) => STORED_RE.test(n));
  } catch {}
  return names
    .map((name) => {
      const st = fs.statSync(path.join(config.paths.backupsDir, name));
      return { name, size: st.size, at: st.mtime.toISOString(), kind: name.includes('-manual') ? 'manual' : 'scheduled' };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** The most backups that can be kept; the number itself is a setting. */
export const MAX_BACKUPS = 30;
const DEFAULT_BACKUPS = 2;
const keepCount = () => Math.max(1, Math.min(MAX_BACKUPS, Number(config.get().backups.keep) || DEFAULT_BACKUPS));

export function scheduleSettings() {
  const b = config.get().backups;
  return { enabled: b.enabled, time: b.time, keep: keepCount(), maxKeep: MAX_BACKUPS, copyTo: b.copyTo, lastRun: b.lastRun, lastOk: b.lastOk, lastError: b.lastError, lastFile: b.lastFile, folder: config.paths.backupsDir };
}

export function setSchedule(patch = {}) {
  const next = { ...config.get().backups };
  if (patch.enabled != null) next.enabled = !!patch.enabled;
  if (patch.time != null) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(patch.time))) throw new HttpError(400, 'Use a time like 03:00.');
    next.time = patch.time;
  }
  if (patch.keep != null) {
    const k = Number(patch.keep);
    if (!Number.isInteger(k) || k < 1 || k > MAX_BACKUPS) throw new HttpError(400, `Keep between 1 and ${MAX_BACKUPS} backups.`);
    next.keep = k;
  }
  if (patch.copyTo != null) {
    const dir = String(patch.copyTo).trim();
    if (dir) {
      if (!path.isAbsolute(dir)) throw new HttpError(400, 'Use a full folder path, like /mnt/backup-disk/autonode.');
      let st;
      try {
        st = fs.statSync(dir);
      } catch {
        throw new HttpError(400, `The folder ${dir} doesn't exist. Create it (or mount the disk) first.`);
      }
      if (!st.isDirectory()) throw new HttpError(400, `${dir} is not a folder.`);
      if (path.resolve(dir).startsWith(path.resolve(config.paths.sitesDir))) throw new HttpError(400, "Don't put backups inside a website folder: the website could read them.");
    }
    next.copyTo = dir;
  }
  config.update((c) => {
    c.backups = next;
  });
  return scheduleSettings();
}

let running = null;
let stopper = null; // aborts the running backup

// The backup being made, or the last one since AutoNode started: what the progress bar shows.
let job = null;
const STEPS = {
  measure: ['Checking size and free space', 'Check', 3],
  pack: ['Saving your websites', 'Save', 97],
  copy: ['Copying to the other folder', 'Copy', 25],
};

function beginStep(id, total = null) {
  for (const s of job.steps) if (s.state === 'active') s.state = 'done';
  job.steps.find((s) => s.id === id).state = 'active';
  Object.assign(job, { stepAt: Date.now(), done: 0, total });
}

const MB = 1048576;
const sizeText = (n) => (n >= 1024 * MB ? `${(n / (1024 * MB)).toFixed(1)} GB` : `${Math.max(1, Math.round(n / MB))} MB`);

/**
 * About how big the finished backup will be. Files shrink by about as much as last time; before that
 * is known, the newest stored backup is the guide, and for a first backup the files' full size.
 */
export function estimateSize(total) {
  const ratio = Number(config.get().backups.lastRatio);
  if (ratio > 0) return Math.min(total * 1.01, total * ratio * 1.15);
  const newest = listStored()[0];
  return newest ? Math.min(total * 1.01, newest.size * 1.25) : total * 1.01;
}

/** Free space left over after a backup, so websites on the same disk can keep writing. */
const SPARE = 200 * MB;

/** Refuse a backup that won't fit, before anything is written. */
export async function checkSpace(total, copyTo, statfs = fs.promises.statfs) {
  const need = estimateSize(total);
  const places = [{ dir: config.paths.backupsDir, need, where: 'on this computer' }];
  // A copy folder that is missing is reported by the copy step: the backup here is still worth making.
  const copyDev = copyTo && (await fs.promises.stat(copyTo).catch(() => null))?.dev;
  if (copyDev != null && copyDev === (await fs.promises.stat(config.paths.backupsDir)).dev) places[0].need *= 2; // both on one disk
  else if (copyDev != null) places.push({ dir: copyTo, need, where: `in the copy folder ${copyTo}` });
  for (const p of places) {
    const st = await statfs(p.dir).catch(() => null);
    if (!st) continue; // some network folders can't tell
    const free = st.bavail * st.bsize;
    if (free < p.need + SPARE)
      throw new HttpError(507, `Not enough free space ${p.where}: this backup needs about ${sizeText(p.need + SPARE)} and ${sizeText(free)} is free. Delete an old backup or free up some space, then try again.`);
  }
}

/** Same shape as a deploy's progress, plus the bytes `done` of `total` in the active step. */
export function progress() {
  if (!job) return null;
  const { id, running: on, ok, error, cancelled, done, total } = job;
  return {
    id,
    running: on,
    ok,
    error,
    cancelled,
    done,
    total,
    stepMs: Date.now() - job.stepAt,
    steps: job.steps.map((s) => ({
      id: s.id,
      label: STEPS[s.id][0],
      short: STEPS[s.id][1],
      weight: STEPS[s.id][2],
      state: s.state,
      // Files can grow while they are saved: never past the end.
      ...(s.state === 'active' && total ? { progress: Math.min(1, done / total) } : {}),
    })),
  };
}

/** Make a full backup into the backups folder (and the extra copy folder), then prune old ones. */
export function runNow({ kind = 'manual' } = {}) {
  if (running) return running;
  const copyTo = config.get().backups.copyTo;
  job = { id: `${Date.now().toString(36)}b`, running: true, ok: null, error: null, cancelled: false, steps: ['measure', 'pack', ...(copyTo ? ['copy'] : [])].map((id) => ({ id, state: 'todo' })) };
  beginStep('measure');
  const onBytes = (n) => (job.done += n);
  stopper = new AbortController();
  const { signal } = stopper;
  running = (async () => {
    const name = `autonode-backup-${stamp()}-${new Date().getSeconds().toString().padStart(2, '0')}-${kind === 'manual' ? 'manual' : 'auto'}.tar.gz`;
    const file = path.join(config.paths.backupsDir, name);
    const started = Date.now();
    let saved = false;
    let out = null;
    try {
      // Written down so that, if AutoNode is stopped halfway, the next start knows what to clear away.
      config.update((c) => {
        c.backups.current = { name, kind, copyTo: copyTo || null };
      });
      fs.mkdirSync(config.paths.backupsDir, { recursive: true, mode: 0o700 });
      const total = await measureExport({ signal });
      await checkSpace(total, copyTo);
      signal.throwIfAborted();
      beginStep('pack', total);
      out = fs.createWriteStream(file + '.part', { mode: 0o600 });
      await streamFullExport(out, { onBytes, signal });
      fs.renameSync(file + '.part', file);
      saved = true;
      const size = fs.statSync(file).size;
      let copied = null;
      if (copyTo) {
        beginStep('copy', size);
        copied = path.join(copyTo, name);
        // In pieces, so the dashboard and websites keep answering during a big copy.
        const copy = fs.createWriteStream(copied + '.part', { mode: 0o600 });
        try {
          await pipeline(fs.createReadStream(file, { highWaterMark: 1024 * 1024 }), counter(onBytes), copy, { signal });
          fs.renameSync(copied + '.part', copied);
        } catch (err) {
          await closeFile(copy);
          fs.rmSync(copied + '.part', { force: true });
          throw err;
        }
      }
      // Keep only the newest backups, manual and scheduled together.
      const keep = keepCount();
      for (const old of listStored().slice(keep)) fs.rmSync(path.join(config.paths.backupsDir, old.name), { force: true });
      if (copyTo) {
        try {
          const extra = fs.readdirSync(copyTo).filter((n) => STORED_RE.test(n)).sort().reverse();
          for (const old of extra.slice(keep)) fs.rmSync(path.join(copyTo, old), { force: true });
        } catch {}
      }
      config.update((c) => {
        c.backups.lastRun = new Date().toISOString();
        if (kind !== 'manual') c.backups.lastScheduled = c.backups.lastRun;
        c.backups.lastOk = true;
        c.backups.lastError = null;
        c.backups.lastFile = name;
        c.backups.lastRatio = size / Math.max(1, total);
      });
      const { record } = await import('./activity.js');
      record({ action: kind === 'manual' ? 'Made a backup' : 'Scheduled backup', detail: `${name} (${Math.round(size / 1048576)} MB${copied ? `, copied to ${copyTo}` : ''}, ${Math.round((Date.now() - started) / 1000)} s)`, by: kind === 'manual' ? 'you' : 'schedule' });
      for (const s of job.steps) s.state = 'done';
      job.ok = true;
      return { name, size, copied };
    } catch (err) {
      await closeFile(out);
      if (signal.aborted) {
        // You stopped it: not a failure, and nothing of it stays (also when only the copy was left to do).
        fs.rmSync(file + '.part', { force: true });
        if (saved) fs.rmSync(file, { force: true }); // only ever this run's own file
        Object.assign(job, { ok: false, cancelled: true });
        if (kind !== 'manual') config.update((c) => (c.backups.lastScheduled = new Date().toISOString())); // not again until tomorrow
        throw new HttpError(409, 'The backup was cancelled.');
      }
      if (err.code === 'ENOSPC') err.message = 'The disk filled up while the backup was being saved, so it was stopped. Delete an old backup or free up some space, then try again.';
      for (const s of job.steps) if (s.state === 'active') s.state = 'failed';
      Object.assign(job, { ok: false, error: err.message });
      fs.rmSync(file + '.part', { force: true });
      config.update((c) => {
        c.backups.lastRun = new Date().toISOString();
        if (kind !== 'manual') c.backups.lastScheduled = c.backups.lastRun; // don't retry every minute; try again tomorrow
        c.backups.lastOk = false;
        c.backups.lastError = err.message;
      });
      const { record } = await import('./activity.js');
      record({ action: 'Backup failed', detail: err.message, ok: false, by: kind === 'manual' ? 'you' : 'schedule' });
      throw err;
    } finally {
      try {
        config.update((c) => {
          c.backups.current = null;
        });
      } catch {} // a full disk: the next start clears it
      job.running = false;
      running = null;
    }
  })();
  return running;
}

export const isBackupRunning = () => !!running;

/** Stop the running backup and remove what it wrote. Resolves once it is gone. */
export async function cancel() {
  if (!running) throw new HttpError(409, 'No backup is running any more.');
  const ending = running;
  stopper.abort();
  await ending.catch(() => {});
  if (job.ok) throw new HttpError(409, 'The backup had just finished, so it was kept.');
}

/**
 * Called once when the server starts, before any backup can run: a backup that was being made when
 * AutoNode stopped (an update, a restart, a power cut) can't continue, so its half-written file goes
 * and the Backups tab says what happened. A scheduled one is made again by the scheduler, as it's still due.
 */
export async function clearInterrupted() {
  let names = [];
  try {
    names = fs.readdirSync(config.paths.backupsDir).filter((n) => n.endsWith('.part'));
  } catch {}
  const drop = (file) => {
    try {
      fs.rmSync(file, { force: true });
    } catch (err) {
      console.error(`[backup] Could not remove ${file}: ${err.message}`);
    }
  };
  for (const n of names) drop(path.join(config.paths.backupsDir, n));
  const cur = config.get().backups.current;
  // Only our own file in the copy folder: another computer may be saving its backups there too.
  if (cur?.copyTo && STORED_RE.test(cur.name)) drop(path.join(cur.copyTo, `${cur.name}.part`));
  if (!cur && !names.length) return false;
  const again = cur?.kind === 'scheduled' && config.get().backups.enabled;
  const why = `AutoNode restarted while the backup was being made, so it was stopped and the unfinished file was removed. ${again ? 'It will be made again shortly.' : 'Press Back Up Now to make a new one.'}`;
  config.update((c) => {
    Object.assign(c.backups, { current: null, lastRun: new Date().toISOString(), lastOk: false, lastError: why });
  });
  const { record } = await import('./activity.js');
  record({ action: 'Backup interrupted', detail: why, ok: false, by: 'system' });
  return true;
}

let timer = null;
export function startScheduler() {
  if (timer) return;
  timer = setInterval(() => {
    const b = config.get().backups;
    if (!b.enabled || running) return;
    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const lastDay = b.lastScheduled ? new Date(b.lastScheduled).toDateString() : null;
    // Run once a day, at or after the chosen time (also catches up if the machine was off at that time).
    if (hhmm >= b.time && lastDay !== now.toDateString()) runNow({ kind: 'scheduled' }).catch((err) => console.error('[backup]', err.message));
  }, 60_000);
  timer.unref();
}

/** Save an uploaded backup to a temp file. */
export async function receive(req) {
  const file = path.join(config.paths.tmpDir, `upload-${Date.now()}.bin`);
  await pipeline(req, fs.createWriteStream(file, { mode: 0o600 }));
  return file;
}

/**
 * Apply a backup. Options:
 *   settings: restore Cloudflare/proxy/update settings (default true)
 */
export async function restore(file, { settings = true, startSites = true } = {}) {
  const { manifest: m, filesDir, cleanup } = await open(file);
  const report = { sites: [], certificates: 0, filesRestored: !!filesDir, warnings: [] };
  try {
    // 1) Certificates
    for (const c of m.certs || []) {
      try {
        certs.add(c.cert, c.key);
        report.certificates++;
      } catch (err) {
        report.warnings.push(`Certificate ${c.id}: ${err.message}`);
      }
    }

    // 2) Websites
    const incoming = Object.values(m.config.sites || {});
    for (const s of incoming) {
      // Stop the existing site with this name before replacing it.
      if (config.get().sites[s.name]) await runner().stop({ name: s.name }).catch(() => {});

      // Resolve port and hostname clashes with websites that stay.
      const others = allSites().filter((x) => x.name !== s.name);
      const site = { ...s, hostnames: [...(s.hostnames || [])], env: { ...(s.env || {}) } };
      const reserved = reservedPorts();
      if (others.some((o) => o.port === site.port) || reserved.has(site.port)) {
        const used = new Set([...others.map((o) => o.port), ...incoming.map((i) => i.port), ...reserved]);
        let p = 3001;
        while (used.has(p)) p++;
        report.warnings.push(`${site.name}: port ${site.port} was taken, now uses ${p}.`);
        site.port = p;
      }
      site.hostnames = site.hostnames.filter((h) => {
        const owner = others.find((o) => o.hostnames.includes(h));
        if (owner) report.warnings.push(`${h} stays with "${owner.name}" (already connected there).`);
        return !owner;
      });

      // Files
      const dest = siteDir(site.name);
      const src = filesDir && path.join(filesDir, site.name);
      if (src && fs.existsSync(src)) {
        fs.rmSync(dest, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.cpSync(src, dest, { recursive: true });
      } else fs.mkdirSync(dest, { recursive: true });
      await prepareSite(site.name);
      await fixOwnership(site.name, dest);
      // The site's DATA_DIR (databases, uploads), when the backup has it.
      const dataSrc = filesDir && path.join(path.dirname(filesDir), path.basename(config.paths.siteDataRoot), site.name);
      if (dataSrc && fs.existsSync(dataSrc)) {
        const dataDest = siteDataDir(site.name);
        fs.rmSync(dataDest, { recursive: true, force: true });
        fs.cpSync(dataSrc, dataDest, { recursive: true });
        await fixOwnership(site.name, dataDest);
      }
      await prepareSite(site.name); // the copies keep the backup's folder modes: private again

      config.update((c) => {
        c.sites[site.name] = site;
      });
      report.sites.push(site.name);
    }
    if (report.sites.length) await syncFirewall();

    // 3) Global settings (keep this machine's password and session secret)
    if (settings) {
      config.update((c) => {
        const src = m.config;
        if (src.cloudflare) c.cloudflare = { ...c.cloudflare, ...src.cloudflare, lastIp: null };
        if (src.proxy) c.proxy = { ...c.proxy, redirectHttps: src.proxy.redirectHttps ?? c.proxy.redirectHttps };
        if (src.selfUpdate) c.selfUpdate = { ...c.selfUpdate, auto: !!src.selfUpdate.auto };
      });
    }
  } finally {
    cleanup();
    fs.rmSync(file, { force: true });
  }

  // 4) Bring websites back up (reinstall packages when files came from a full backup).
  if (startSites) {
    for (const name of report.sites) {
      const s = config.get().sites[name];
      if (!s?.enabled) continue;
      const dir = siteDir(name);
      const rustSite = siteKind(s) === 'rust';
      const hasCode = fs.existsSync(path.join(dir, rustSite ? 'Cargo.toml' : 'package.json'));
      const needsBuild = !fs.existsSync(path.join(dir, rustSite ? path.join('target', 'release') : 'node_modules'));
      if (s.git && !hasCode) deploy(name, { reason: 'restored from backup', by: 'system' });
      else if (hasCode && needsBuild) deploy(name, { reason: 'restored from backup', pull: false, by: 'system' });
      else await startSite(name).catch((err) => report.warnings.push(`${name}: ${err.message}`));
    }
  }
  report.summary = summary(m);
  return report;
}
