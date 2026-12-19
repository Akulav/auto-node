/**
 * One Linux user per website.
 *
 * Every website runs, builds and is deployed as its own system user (`autonode-<name>`,
 * no login shell, no password). Its code folder, DATA_DIR and home folder belong to that
 * user and nobody else can open them, so a hacked or misbehaving website can't read,
 * change or signal another one (different users can't read each other's files,
 * /proc/<pid>/environ or send each other signals). The root daemon manages everything.
 *
 * The shared `autonode` user (config.SITE_USER) only owns the Rust toolchain in
 * config.paths.homeDir: websites can run it but not change it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as config from './config.js';
import { run, isLinux } from './util.js';

const PREFIX = 'autonode-';
/** Marks users AutoNode made, so it never adopts or deletes someone else's account. */
const comment = (name) => `AutoNode website ${name}`;

/**
 * The Linux user name for a website. Names that would be longer than Linux allows
 * (32 characters) are shortened with a hash after an underscore; site names can't
 * contain "_", so a shortened name never equals another site's full one.
 */
export function siteUserName(name) {
  const full = PREFIX + name;
  if (full.length <= 32) return full;
  const hash = crypto.createHash('sha256').update(name).digest('hex').slice(0, 6);
  return `${PREFIX}${name.slice(0, 32 - PREFIX.length - 7)}_${hash}`;
}

/** The website's own home folder (npm and cargo caches, git settings): never shared. */
export const siteHome = (name) => path.join(config.paths.homesDir, name);

const enabled = () => !config.DEV && isLinux;

async function lookup(user) {
  const r = await run('getent', ['passwd', user], { quiet: true });
  if (r.code !== 0) return null;
  const [, , uid, gid, gecos] = r.stdout.trim().split(':');
  return { uid: Number(uid), gid: Number(gid), gecos: gecos || '' };
}

let toolIds = null;
/** uid/gid of the shared `autonode` user that owns the Rust toolchain (null in dev). */
export async function toolUser() {
  if (!enabled()) return null;
  if (toolIds) return toolIds;
  const u = await lookup(config.SITE_USER);
  if (u && Number.isInteger(u.uid) && u.uid > 0) toolIds = { uid: u.uid, gid: u.gid };
  return toolIds;
}

const ids = new Map(); // site name -> { uid, gid, user }

/** uid/gid of a website's own user, or null in dev mode or before it was created. */
export async function siteUser(name) {
  if (!enabled()) return null;
  if (ids.has(name)) return ids.get(name);
  const user = siteUserName(name);
  const u = await lookup(user);
  if (!u || !Number.isInteger(u.uid) || u.uid <= 0 || u.gecos !== comment(name)) return null;
  const v = { uid: u.uid, gid: u.gid, user };
  ids.set(name, v);
  return v;
}

const NOLOGIN = ['/usr/sbin/nologin', '/sbin/nologin', '/usr/bin/false', '/bin/false'];

/**
 * Create the website's user if it doesn't exist yet. Refuses an account with that name that
 * AutoNode didn't make (or that is root): handing a website's files to it would be wrong.
 */
export async function ensureSiteUser(name) {
  if (!enabled()) return null;
  const have = await siteUser(name);
  if (have) return have;
  const user = siteUserName(name);
  const existing = await lookup(user);
  if (existing) throw new Error(`A Linux user named "${user}" already exists and wasn't made by AutoNode, so the website "${name}" can't use it. Remove or rename that user, then restart AutoNode.`);
  const shell = NOLOGIN.find((p) => fs.existsSync(p)) || '/bin/false';
  const r = await run('useradd', ['--system', '--user-group', '--no-create-home', '--home-dir', siteHome(name), '--shell', shell, '--comment', comment(name), user], { quiet: true });
  if (r.code !== 0 && r.code !== 9) throw new Error(`Couldn't create the Linux user "${user}" for the website: ${(r.stderr || '').trim() || `useradd exited with code ${r.code}`}`);
  ids.delete(name);
  const made = await siteUser(name);
  if (!made) throw new Error(`Couldn't create the Linux user "${user}" for the website.`);
  return made;
}

/** Remove the website's user and group. Only accounts AutoNode made; stray processes are stopped first. */
export async function removeSiteUser(name) {
  ids.delete(name);
  if (!enabled()) return;
  const user = siteUserName(name);
  const u = await lookup(user);
  if (!u || u.uid <= 0 || u.gecos !== comment(name)) return;
  await run('pkill', ['-KILL', '-U', String(u.uid)], { quiet: true });
  let r = await run('userdel', [user], { quiet: true });
  if (r.code === 8) {
    // "currently used by a process": a build that was still finishing.
    await new Promise((res) => setTimeout(res, 1000));
    await run('pkill', ['-KILL', '-U', String(u.uid)], { quiet: true });
    r = await run('userdel', [user], { quiet: true });
  }
  if (r.code !== 0 && r.code !== 6) console.error(`[sites] Couldn't remove the Linux user ${user}: ${(r.stderr || '').trim()}`);
  // With USERGROUPS_ENAB userdel removes the group too; elsewhere it stays behind.
  if ((await run('getent', ['group', user], { quiet: true })).code === 0) await run('groupdel', [user], { quiet: true });
}

/**
 * Hand a file or folder (recursively) to the website's user. Symlinks themselves are
 * changed, never what they point to (we run as root).
 */
export async function chownToSite(name, target) {
  const u = await siteUser(name);
  if (!u) return;
  await run('chown', ['-R', '-h', `${u.uid}:${u.gid}`, target], { quiet: true });
}

/**
 * Folders a website owns: code, DATA_DIR and home. Made private to its user (0700).
 * `repair`: hand everything inside to the user too (moving a site from the shared user,
 * or a folder left owned by root). Cheap when nothing needs doing: one stat per folder.
 */
export async function prepareFolders(name, dirs) {
  const u = await siteUser(name);
  for (const dir of dirs) {
    const created = !fs.existsSync(dir);
    if (created) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!u) continue;
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) continue; // never chown or chmod through a link
    if (created || st.uid !== u.uid || st.gid !== u.gid) await chownToSite(name, dir);
    if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  }
}

export const _test = { comment };
