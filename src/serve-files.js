/**
 * The web server of plain HTML websites: node serve-files.js <folder> [--app]
 * Runs as the website's own user, started like any other website (see static.js). Follows GitHub Pages:
 * folders open their index.html, /about finds about.html, 404.html is the "not found" page.
 * --app: a built single-page app, whose own addresses (/settings) all open index.html.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';

const base = path.resolve(process.argv[2] || '.');
const app = process.argv.includes('--app');
const port = Number(process.env.PORT) || 3000;

const TYPES = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', map: 'application/json',
  webmanifest: 'application/manifest+json', xml: 'application/xml', txt: 'text/plain', md: 'text/plain', csv: 'text/csv', svg: 'image/svg+xml', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2',
  ttf: 'font/ttf', otf: 'font/otf', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4',
  pdf: 'application/pdf', zip: 'application/zip', wasm: 'application/wasm', glb: 'model/gltf-binary', gltf: 'model/gltf+json',
};
const isText = (type) => /^text\/|json|xml|javascript/.test(type);

/** { file, stat } for a real file inside the website's folder, { folder: true }, or null. Links leading outside are refused. */
async function look(rel) {
  try {
    const root = await fs.promises.realpath(base);
    const file = await fs.promises.realpath(path.join(root, rel));
    if (file !== root && !file.startsWith(root + path.sep)) return null;
    // A link must not open a hidden file either.
    if (hidden(path.relative(root, file).split(path.sep))) return null;
    const stat = await fs.promises.stat(file);
    return stat.isDirectory() ? { folder: true } : stat.isFile() ? { file, stat } : null;
  } catch {
    return null;
  }
}

/** .git, .env and other dot files are never public (.well-known is meant to be). */
const hidden = (parts) => parts.some((p) => p.startsWith('.') && p !== '.well-known');

function text(res, status, message, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(message);
}

function send(req, res, { file, stat }, status = 200) {
  const type = TYPES[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream';
  const etag = `W/"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
  // no-cache: browsers keep a copy but ask first, so an update shows at once.
  const headers = { 'Content-Type': isText(type) ? `${type}; charset=utf-8` : type, 'Cache-Control': 'no-cache', 'Last-Modified': stat.mtime.toUTCString(), ETag: etag, 'X-Content-Type-Options': 'nosniff' };
  if (status === 200 && String(req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(etag)) {
    res.writeHead(304, headers);
    return res.end();
  }
  const zip = isText(type) && stat.size > 1024 && !req.headers.range && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (isText(type)) headers.Vary = 'Accept-Encoding';
  let start = 0;
  let end = stat.size - 1;
  if (zip) headers['Content-Encoding'] = 'gzip';
  else {
    headers['Accept-Ranges'] = 'bytes';
    // Parts of a file: browsers need this to play and seek video. If-Range: only when unchanged, so send it whole.
    const m = status === 200 && !req.headers['if-range'] && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, stat.size - Number(m[2]));
      if (m[1] && m[2]) end = Math.min(end, Number(m[2]));
      if (start > end) return text(res, 416, 'That part of the file does not exist.', { 'Content-Range': `bytes */${stat.size}` });
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
      status = 206;
    }
    headers['Content-Length'] = Math.max(0, end - start + 1);
  }
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || stat.size === 0) return res.end();
  const parts = [fs.createReadStream(file, { start, end }), ...(zip ? [zlib.createGzip({ level: 5 })] : []), res];
  pipeline(parts, () => {}); // the visitor left, or the file was replaced meanwhile: the connection just closes
}

async function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'This website only has files to read.', { Allow: 'GET, HEAD' });
  const [raw, ...query] = req.url.split('?');
  let pathname;
  try {
    pathname = decodeURIComponent(raw);
  } catch {}
  if (!pathname?.startsWith('/') || /[\0\\]/.test(pathname)) return text(res, 400, 'This address is not valid.');
  const parts = pathname.split('/').filter(Boolean);
  if (!hidden(parts)) {
    let found = await look(parts.join('/'));
    if (found?.folder) {
      const index = await look([...parts, 'index.html'].join('/'));
      if (index?.file && !pathname.endsWith('/')) {
        // Relative on purpose: it can only lead to this same website.
        res.writeHead(301, { Location: `./${encodeURIComponent(parts.at(-1))}/${query.length ? `?${query.join('?')}` : ''}`, 'Cache-Control': 'no-cache' });
        return res.end();
      }
      found = index;
    } else if (found && pathname.endsWith('/')) found = null;
    if (!found && parts.length && !pathname.endsWith('/')) found = await look(`${parts.join('/')}.html`);
    if (!found && app && !path.extname(pathname)) found = await look('index.html');
    if (found?.file) return send(req, res, found);
  }
  const own = await look('404.html');
  if (own?.file) return send(req, res, own, 404);
  text(res, 404, 'This page does not exist.');
}

http
  .createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (res.headersSent) res.destroy();
      else text(res, 500, 'Something went wrong. Please try again.');
    });
  })
  .listen(port, () => console.log(`Serving the files in ${base} on port ${port}`));
