/**
 * Plain websites: HTML, CSS and browser JavaScript with no server of their own (what GitHub Pages
 * hosts). AutoNode serves their files itself with src/serve-files.js, as the website's own user.
 */
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './config.js';

/** Files that start a Node.js server when package.json doesn't say how. */
export const NODE_ENTRIES = ['server.js', 'index.js', 'app.js', 'main.js', 'server.mjs', 'index.mjs', 'dist/index.js', 'build/index.js'];

const PLAIN_DIRS = ['', 'public', 'dist', 'build', 'www', 'docs'];
const BUILT_DIRS = ['dist', 'build', 'out', '_site', 'public', '']; // with a build step the folder it makes comes first

/** The start of a real file ('' for anything else: the website controls these, so no links, pipes or devices). */
function head(file, bytes = 64 * 1024) {
  try {
    if (!fs.lstatSync(file).isFile()) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, bytes, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

const isFile = (file) => {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
};

/** Is this file code for the browser? Only when that is clear: anything else keeps running with Node. */
function isBrowserCode(dir, root, file, html) {
  for (const m of html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']?([^"'\s>?#]+)/gi)) {
    if (!/^([a-z]+:|\/\/)/i.test(m[1]) && path.join(dir, root, m[1]) === path.join(dir, file)) return true;
  }
  const code = head(path.join(dir, file));
  return /\b(document|window)\s*\./.test(code) && !/\brequire\s*\(|\bprocess\s*\.|\.listen\s*\(|['"]node:/.test(code);
}

/** Where a plain website's index.html is: { root: '' | 'public' | …, app } or null when it has a server of its own. */
export function staticSite(dir) {
  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) || {};
  } catch {}
  if (pkg.scripts?.start) return null;
  const built = !!pkg.scripts?.build;
  const root = (built ? BUILT_DIRS : PLAIN_DIRS).find((d) => isFile(path.join(dir, d, 'index.html')));
  if (root === undefined) return null;
  const html = head(path.join(dir, root, 'index.html'), 256 * 1024);
  const entries = [typeof pkg.main === 'string' ? pkg.main : '', ...NODE_ENTRIES].filter((f) => f && isFile(path.join(dir, f)));
  if (!entries.every((f) => isBrowserCode(dir, root, f, html))) return null;
  return { root, app: built };
}

/** `root` is one of the fixed names above, never text from the website. */
export function serveCommand({ root, app }) {
  const script = path.join(APP_ROOT, 'src', 'serve-files.js');
  return `node ${/^[\w./-]+$/.test(script) ? script : `"${script}"`} ${root || '.'}${app ? ' --app' : ''}`;
}
