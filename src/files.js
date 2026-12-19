/** Safe file management inside a website folder. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { siteDir, siteDataDir, ensureDataDir, fixOwnership, getSite } from './sites.js';
import * as config from './config.js';
import { HttpError, run, which, isLinux } from './util.js';

const isDev = () => config.DEV;

const MAX_EDIT = 2 * 1024 * 1024;
const HIDDEN_HEAVY = new Set(['node_modules', '.git']);

/**
 * Which folder file operations work in: the website's code folder, or its DATA_DIR.
 * Site names can't contain "@", so "blog@data" can never collide with a real site.
 */
export const scope = (name, area) => (area === 'data' ? `${name}@data` : name);

function rootOf(scoped) {
  const [name, area] = String(scoped).split('@');
  getSite(name);
  const dir = area === 'data' ? siteDataDir(name) : siteDir(name);
  // We run as root: a folder created here must be handed to the website's user, or the website can't write to it.
  if (fs.mkdirSync(dir, { recursive: true })) (area === 'data' ? ensureDataDir(name) : fixOwnership(name, dir)).catch(() => {});
  return dir;
}

/** Resolve a user-supplied path, refusing anything that escapes the site folder. */
export function resolveInSite(name, rel = '/') {
  const root = fs.realpathSync(rootOf(name));
  const clean = path.posix.normalize('/' + String(rel).replace(/\\/g, '/'));
  const full = path.resolve(root, '.' + clean); // resolve() drops trailing slashes, so "/" === root
  if (full !== root && !full.startsWith(root + path.sep)) throw new HttpError(400, 'Invalid path');
  // Check the nearest existing ancestor isn't a symlink pointing outside.
  let probe = full;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  if (real !== root && !real.startsWith(root + path.sep)) throw new HttpError(400, 'Invalid path');
  return { root, full, rel: clean };
}

const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

/**
 * The website's own code (running as the site user) can change its folder at any moment,
 * e.g. swap a file for a symlink right after resolveInSite() checked it. AutoNode runs as
 * root, so after opening we ask the kernel where the file really is and refuse if it's outside.
 */
function assertOpenedInside(root, fd) {
  if (!isLinux) return;
  let real;
  try {
    real = fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return; // no /proc (unusual container): the checks in resolveInSite() still apply
  }
  if (real !== root && !real.startsWith(root + path.sep)) {
    fs.closeSync(fd);
    throw new HttpError(400, 'Invalid path');
  }
}

/** Open an existing file for reading without following a symlink in its place. */
function openForRead(name, rel) {
  const { full, root } = resolveInSite(name, rel);
  let fd;
  try {
    fd = fs.openSync(full, fs.constants.O_RDONLY | NOFOLLOW);
  } catch (err) {
    if (err.code === 'ENOENT') throw new HttpError(404, 'File not found');
    if (err.code === 'ELOOP') throw new HttpError(400, 'Invalid path');
    if (err.code === 'EISDIR') throw new HttpError(400, 'That is a folder');
    throw err;
  }
  assertOpenedInside(root, fd);
  return { fd, full, st: fs.fstatSync(fd) };
}

/**
 * A new temp file next to `full`. The random name plus O_EXCL means a symlink planted by
 * the website can never redirect the write; the final rename() replaces a symlink at
 * `full` rather than writing through it.
 */
function createTemp(root, full) {
  const tmp = `${full}.${crypto.randomBytes(6).toString('hex')}.autonode-tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o644);
  try {
    assertOpenedInside(root, fd);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { tmp, fd };
}

/** Keep an existing file's permissions (e.g. an executable script) when replacing it. */
function keepMode(full, fd) {
  try {
    const st = fs.lstatSync(full);
    if (st.isFile()) fs.fchmodSync(fd, st.mode & 0o7777);
  } catch {}
}

/** Write a temp file with `write(fd)`, then move it over `full` in one step. */
async function replaceFile(root, full, write) {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const { tmp, fd } = createTemp(root, full);
  let open = true;
  try {
    keepMode(full, fd);
    await write(fd, () => (open = false));
    if (open) {
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      open = false;
    }
    fs.renameSync(tmp, full);
  } catch (err) {
    if (open) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    if (err.code === 'EISDIR') throw new HttpError(409, 'A folder with that name already exists.');
    throw err;
  }
}

/**
 * A folder's entries. Stats run in parallel without blocking the server. A symlink whose target
 * is outside the website shows no size or date: root can read anything, the website must not learn it.
 */
export async function list(name, rel) {
  const { full, root } = resolveInSite(name, rel);
  let entries;
  try {
    entries = await fs.promises.readdir(full, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') throw new HttpError(404, 'Folder not found');
    if (err.code === 'ENOTDIR') throw new HttpError(400, 'Not a folder');
    throw err;
  }
  const inside = (p) => p === root || p.startsWith(root + path.sep);
  const out = [];
  for (let i = 0; i < entries.length; i += 128) {
    out.push(
      ...(await Promise.all(
        entries.slice(i, i + 128).map(async (e) => {
          const p = path.join(full, e.name);
          let st = null;
          try {
            if (!e.isSymbolicLink() || inside(await fs.promises.realpath(p))) st = await fs.promises.stat(p);
          } catch {}
          const dir = st ? st.isDirectory() : e.isDirectory();
          return { name: e.name, type: dir ? 'dir' : 'file', size: dir ? null : st?.size ?? null, mtime: st?.mtime ?? null, heavy: HIDDEN_HEAVY.has(e.name) };
        }),
      )),
    );
  }
  return out
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1));
}

/**
 * Sizes of the folders directly inside `rel`, as { name: bytes }. Counted in the
 * background (cached for a minute) so a big node_modules never stalls the server.
 * Symlinked folders are skipped: they may point outside the website.
 */
export async function folderSizes(name, rel) {
  const { full } = resolveInSite(name, rel);
  let entries;
  try {
    entries = await fs.promises.readdir(full, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') throw new HttpError(404, 'Folder not found');
    if (err.code === 'ENOTDIR') throw new HttpError(400, 'Not a folder');
    throw err;
  }
  const dirs = entries.filter((e) => e.isDirectory());
  const sizes = await Promise.all(dirs.map((e) => cachedFolderSize(path.join(full, e.name)).catch(() => null)));
  return Object.fromEntries(dirs.map((e, i) => [e.name, sizes[i]]));
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export function readText(name, rel) {
  const { fd, st } = openForRead(name, rel);
  try {
    if (st.isDirectory()) throw new HttpError(400, 'That is a folder');
    if (st.size > MAX_EDIT) return { binary: false, tooLarge: true, size: st.size };
    const buf = fs.readFileSync(fd);
    if (looksBinary(buf)) return { binary: true, size: st.size };
    return { content: buf.toString('utf8'), size: st.size, mtime: st.mtime };
  } finally {
    fs.closeSync(fd);
  }
}

/** The website a resolved root belongs to: …/sites/<name> or …/sitedata/<name>. */
const siteOf = (root) => path.basename(root);

/** Hand a new file and any folders created for it to the website's user (non-recursive, cheap). */
async function giveToSite(root, full) {
  const chain = [];
  for (let p = full; p !== root && p.startsWith(root); p = path.dirname(p)) chain.push(p);
  await chownEach(siteOf(root), chain);
}

/** Save an edited file. All-or-nothing: a full disk or a crash never leaves half a file. */
export async function writeText(name, rel, content) {
  const { full, root } = resolveInSite(name, rel);
  if (full === root) throw new HttpError(400, 'Missing file name');
  await replaceFile(root, full, (fd) => fs.writeFileSync(fd, content));
  await giveToSite(root, full);
}

export async function upload(name, rel, req) {
  const { full, root } = resolveInSite(name, rel);
  if (full === root) throw new HttpError(400, 'Missing file name');
  await replaceFile(root, full, async (fd, closed) => {
    closed(); // the stream closes the file when it's done
    await pipeline(req, fs.createWriteStream(null, { fd, autoClose: true }));
  });
  await giveToSite(root, full);
}

/** Move a finished chunked upload into the website folder. */
export async function placeUpload(name, rel, tmpFile) {
  const { full, root } = resolveInSite(name, rel);
  if (full === root) throw new HttpError(400, 'Missing file name');
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const { moveFile } = await import('./uploads.js');
  moveFile(tmpFile, full);
  await giveToSite(root, full);
}

async function chownEach(name, list) {
  const { siteUser } = await import('./siteusers.js');
  const ids = await siteUser(name);
  if (!ids) return;
  for (const p of list) {
    try {
      fs.chownSync(p, ids.uid, ids.gid);
    } catch {}
  }
}

/**
 * Folder changes run as the site user on a real server. The website can swap a folder for a
 * symlink between our path check and the change; as root that could delete or move system files,
 * as the site user it can only touch what the website could touch anyway. Files left owned by
 * root (older versions) are handed to the site user once and the change is tried again.
 * Returns false when there is no site user (dev mode), so the caller does it directly.
 */
async function asSiteUser(root, cmd, args, what) {
  const { siteUser } = await import('./siteusers.js');
  const ids = await siteUser(siteOf(root));
  if (!ids) {
    if (!isLinux || isDev()) return false;
    throw new HttpError(500, "This website has no Linux user of its own yet, so AutoNode won't change its files. Restart AutoNode to create it.");
  }
  const attempt = () => run(cmd, args, { cwd: root, uid: ids.uid, gid: ids.gid, quiet: true, timeout: 10 * 60_000 });
  let r = await attempt();
  if (r.code !== 0 && /permission denied|operation not permitted/i.test(r.stderr)) {
    await fixOwnership(siteOf(root), root);
    r = await attempt();
  }
  if (r.code !== 0) throw new HttpError(400, `Couldn't ${what}: ${r.stderr.trim().split('\n').pop() || `${cmd} failed`}`);
  return true;
}

export async function mkdir(name, rel) {
  const { full, root } = resolveInSite(name, rel);
  if (await asSiteUser(root, 'mkdir', ['-p', '--', full], 'create the folder')) return;
  fs.mkdirSync(full, { recursive: true });
}

export async function remove(name, rel) {
  const { full, root } = resolveInSite(name, rel);
  if (full === root) throw new HttpError(400, "You can't delete the website folder itself.");
  if (await asSiteUser(root, 'rm', ['-rf', '--', full], 'delete it')) return;
  fs.rmSync(full, { recursive: true, force: true });
}

export async function rename(name, from, to) {
  const a = resolveInSite(name, from);
  const b = resolveInSite(name, to);
  if (a.full === a.root || b.full === b.root) throw new HttpError(400, 'Invalid path');
  if (fs.existsSync(b.full)) throw new HttpError(409, 'Something with that name already exists.');
  // -T: never move *into* a folder that appeared at the new name; -n: never replace anything.
  if (await asSiteUser(a.root, 'mv', ['-T', '-n', '--', a.full, b.full], 'rename it')) return;
  fs.renameSync(a.full, b.full);
}

export async function unzip(name, rel) {
  const { full, root } = resolveInSite(name, rel);
  if (!which('unzip')) throw new HttpError(500, 'The "unzip" program is missing. Install it with: sudo apt install unzip');
  const dest = path.dirname(full);
  // Extract as the site user, not root, so symlinks inside the archive can't write outside the site.
  const { siteUser } = await import('./siteusers.js');
  const site = siteOf(root);
  const ids = await siteUser(site);
  if (!ids && isLinux && !isDev()) throw new HttpError(500, "This website has no Linux user of its own yet, so AutoNode won't unzip into it. Restart AutoNode to create it.");
  await fixOwnership(site, dest);
  const r = await run('unzip', ['-o', '-q', full, '-d', dest], { quiet: true, uid: ids?.uid, gid: ids?.gid });
  if (r.code > 1) throw new HttpError(400, `Couldn't unzip: ${r.stderr.trim()}`);
  fs.rmSync(full, { force: true });
  // If the zip contained a single top-level folder with a package.json, flatten it.
  const entries = fs.readdirSync(dest);
  // lstat, not stat: a symlink to another folder (another site, /opt/autonode…) must never be "flattened" by root.
  if (entries.length === 1 && fs.lstatSync(path.join(dest, entries[0])).isDirectory() && fs.existsSync(path.join(dest, entries[0], 'package.json'))) {
    const inner = path.join(dest, entries[0]);
    for (const e of fs.readdirSync(inner)) fs.renameSync(path.join(inner, e), path.join(dest, e));
    fs.rmdirSync(inner);
  }
  await fixOwnership(site, dest);
}

export function downloadStream(name, rel) {
  const { fd, st, full } = openForRead(name, rel);
  if (st.isDirectory()) {
    fs.closeSync(fd);
    throw new HttpError(400, 'Folders cannot be downloaded directly.');
  }
  return { stream: fs.createReadStream(null, { fd, autoClose: true }), size: st.size, filename: path.basename(full) };
}

/**
 * Total size of a folder, counted without blocking: the dashboard and the public proxy share
 * one process, so a synchronous walk of a big node_modules would stall every website.
 * Symlinks are never followed. Stops counting after 200 000 entries.
 */
export async function folderSizeAsync(dir) {
  let total = 0;
  let count = 0;
  const stack = [dir];
  while (stack.length && count < 200_000) {
    const d = stack.pop();
    let entries = [];
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {}
    const filePaths = [];
    for (const e of entries) {
      count++;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) filePaths.push(p);
    }
    for (let i = 0; i < filePaths.length; i += 64) {
      const sizes = await Promise.all(filePaths.slice(i, i + 64).map((p) => fs.promises.lstat(p).then((s) => s.size, () => 0)));
      for (const s of sizes) total += s;
    }
  }
  return total;
}

const sizeCache = new Map(); // dir -> { at, value, pending }
const SIZE_TTL = 60_000;

/**
 * Cached folderSizeAsync(). A fresh value is returned as is; a stale one is returned
 * right away while a new count runs in the background. Only the first ever call waits.
 * Concurrent callers share one walk.
 */
export async function cachedFolderSize(dir, { fresh = false } = {}) {
  let c = sizeCache.get(dir);
  if (!c) sizeCache.set(dir, (c = { at: 0, value: null, pending: null }));
  const refresh = () =>
    (c.pending ||= folderSizeAsync(dir)
      .then((v) => {
        c.value = v;
        c.at = Date.now();
        return v;
      })
      .finally(() => (c.pending = null)));
  if (fresh || c.value == null) return refresh();
  if (Date.now() - c.at > SIZE_TTL) refresh().catch(() => {});
  return c.value;
}

export function forgetFolderSize(prefix) {
  for (const k of sizeCache.keys()) if (k === prefix || k.startsWith(prefix + path.sep)) sizeCache.delete(k);
}
