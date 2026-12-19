import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const isLinux = process.platform === 'linux';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Most output run() keeps per stream when it is also streamed to opts.onData (builds can print hundreds of MB). */
const MAX_OUTPUT = 4 * 1024 * 1024;

/**
 * Run a command without a shell. Never rejects on non-zero exit;
 * resolves { code, stdout, stderr }. Rejects only if the binary can't be spawned
 * (unless opts.quiet, in which case it resolves with code 127).
 * With opts.onData (which sees everything), stdout/stderr keep only the last few MB; without it
 * they are complete, because callers parse them (git file lists can be large).
 */
export function run(cmd, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env || process.env,
        uid: opts.uid,
        gid: opts.gid,
        shell: opts.shell || false,
        windowsHide: true,
      });
    } catch (err) {
      if (opts.quiet) return resolve({ code: 127, stdout: '', stderr: err.message });
      return reject(err);
    }
    let stdout = '';
    let stderr = '';
    const timer = opts.timeout ? setTimeout(() => child.kill('SIGKILL'), opts.timeout) : null;
    const keepTail = (s) => (opts.onData && s.length > MAX_OUTPUT ? s.slice(-MAX_OUTPUT / 2) : s);
    child.stdout.on('data', (d) => {
      stdout = keepTail(stdout + d);
      opts.onData?.(String(d));
    });
    child.stderr.on('data', (d) => {
      stderr = keepTail(stderr + d);
      opts.onData?.(String(d));
    });
    if (opts.input != null) child.stdin.end(opts.input);
    else child.stdin.end();
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (opts.quiet) resolve({ code: 127, stdout, stderr: err.message });
      else reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** Like run(), but throws a readable error on failure. */
export async function runOk(cmd, args = [], opts = {}) {
  const r = await run(cmd, args, opts);
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout || '').trim().split('\n').slice(-5).join('\n');
    throw new Error(msg || `${cmd} exited with code ${r.code}`);
  }
  return r.stdout;
}

const whichCache = new Map();
export function which(bin) {
  if (whichCache.has(bin)) return whichCache.get(bin);
  const dirs = (process.env.PATH || '').split(path.delimiter);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  let found = null;
  for (const d of dirs) {
    for (const e of exts) {
      const p = path.join(d, bin + e);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        found = p;
        break;
      } catch {}
    }
    if (found) break;
  }
  whichCache.set(bin, found);
  return found;
}

/** Look for a program again next time (it was just installed). */
export const forgetWhich = (bin) => whichCache.delete(bin);

export function readBody(req, limit = 1024 * 1024, { timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const timer = timeoutMs ? setTimeout(() => req.destroy(new HttpError(408, 'The request took too long.')), timeoutMs) : null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      fn(v);
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        finish(reject, new HttpError(413, 'Request is too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(resolve, Buffer.concat(chunks)));
    req.on('error', (err) => finish(reject, err));
    // A client that hangs up mid-body: settle instead of waiting forever.
    req.on('close', () => finish(reject, new HttpError(400, 'The request was interrupted.')));
  });
}

export async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** This computer's first LAN IPv4 address. */
export function lanAddress() {
  for (const addrs of Object.values(os.networkInterfaces())) for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return '127.0.0.1';
}

/** The client's address without the IPv4-in-IPv6 prefix. */
export const clientIp = (req) => String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');

/**
 * Write a file so that readers (and a power cut) only ever see the old or the new
 * content, never half of it: write a temp file next to it, flush it to disk, rename.
 * The temp name is random and opened with O_EXCL, so a planted symlink is never followed.
 */
export function writeFileAtomic(file, data, { mode = 0o600 } = {}) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd != null) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  try {
    // Make the rename itself durable (not supported on Windows; harmless to skip).
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {}
}

/** Read a JSON file, or return `fallback` if it is missing or damaged. */
export function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export const SITE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const HOSTNAME_RE = /^(?=.{1,253}$)(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function normalizeHostname(h) {
  return String(h || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.$/, '');
}

/** Ring buffer of text lines. */
export class LineBuffer {
  constructor(max = 2000) {
    this.max = max;
    this.lines = [];
    this.partial = '';
    this.listeners = new Set();
    this.added = 0; // complete lines ever added (also those since dropped), for since()
  }
  push(text) {
    const parts = (this.partial + text).split(/\r?\n/);
    this.partial = parts.pop();
    for (const p of parts) this.add(p);
    // Progress bars redraw one line with \r and never end it: don't let it grow without limit.
    if (this.partial.length > 16 * 1024) this.partial = this.partial.slice(this.partial.lastIndexOf('\r') + 1).slice(-16 * 1024);
  }
  add(line) {
    this.added++;
    this.lines.push(line);
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
    for (const l of this.listeners) l(line);
  }
  text() {
    return this.lines.join('\n') + (this.partial ? '\n' + this.partial : '');
  }
  /**
   * What a reader that already has the first `after` complete lines is missing: the newer
   * complete lines (or all of them again with `reset`, if some were dropped meanwhile) and the
   * unfinished last line, which readers show but never keep.
   */
  since(after) {
    const n = Number(after);
    const dropped = this.added - this.lines.length;
    const reset = !Number.isInteger(n) || n < dropped || n > this.added;
    return { reset, lines: this.lines.slice(reset ? 0 : n - dropped), partial: this.partial, end: this.added };
  }
}
