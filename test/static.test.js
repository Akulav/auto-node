import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonode-static-'));
process.env.AUTONODE_DEV = '1';
process.env.AUTONODE_CONFIG_DIR = path.join(tmp, 'etc');
process.env.AUTONODE_DATA_DIR = path.join(tmp, 'data');

const config = await import('../src/config.js');
const sites = await import('../src/sites.js');
const { runner } = await import('../src/runner.js');

const put = (dir, files) => {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
};
let n = 0;
/** The kind and start command of a website with these files. */
async function detect(files, patch) {
  const name = `s${++n}`;
  await sites.createSite({ name, template: 'empty' });
  put(sites.siteDir(name), files);
  if (patch) await sites.updateSite(name, patch);
  const site = sites.getSite(name);
  return [sites.siteKind(site), sites.detectStartCommand(site).replace(/^node .*serve-files\.js"?/, 'SERVE')];
}
const pkg = (o) => JSON.stringify(o);

before(() => config.load());
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('plain HTML projects are served as files', async () => {
  const page = '<h1>Hi</h1><script defer src="app.js?v=2"></script>';
  assert.deepEqual(await detect({ 'index.html': '<h1>Hi</h1>', 'script.js': 'x' }), ['static', 'SERVE .']);
  assert.deepEqual(await detect({ 'index.html': page, 'app.js': 'start()' }), ['static', 'SERVE .'], 'a script the page loads');
  assert.deepEqual(await detect({ 'index.html': '', 'main.js': 'document.title = "x"' }), ['static', 'SERVE .'], 'uses the page');
  assert.deepEqual(await detect({ 'public/index.html': '' }), ['static', 'SERVE public']);
  assert.deepEqual(await detect({ 'index.html': page, 'app.js': '', 'package.json': pkg({ main: 'app.js', devDependencies: { prettier: '3' } }) }), ['static', 'SERVE .']);
  const vite = { 'index.html': 'source', 'package.json': pkg({ scripts: { build: 'vite build' } }) };
  assert.deepEqual(await detect({ ...vite, 'dist/index.html': '' }), ['static', 'SERVE dist --app']);
});

test('anything with a server keeps its own start command', async () => {
  const html = '<script src="app.js"></script>';
  assert.deepEqual(await detect({ 'index.html': '', 'server.js': 'import "./src/start.js"' }), ['node', 'node server.js']);
  assert.deepEqual(await detect({ 'public/index.html': html, 'public/app.js': 'document', 'app.js': 'import "./src/web.js"' }), ['node', 'node app.js'], 'the page loads another app.js');
  assert.deepEqual(await detect({ 'index.html': '', 'index.js': 'const w = window.x; require("express")' }), ['node', 'node index.js']);
  assert.deepEqual(await detect({ 'index.html': '', 'package.json': pkg({ scripts: { start: 'node x' } }) }), ['node', 'npm start']);
  assert.deepEqual(await detect({ 'index.html': '' }, { startCommand: 'npx serve' }), ['node', 'npx serve']);
  assert.deepEqual(await detect({ 'index.html': '', 'Cargo.toml': '[package]\nname = "web"' }), ['rust', './target/release/web']);
});

test('an empty website says there is nothing to start', async () => {
  await sites.createSite({ name: 'nothing', template: 'empty' });
  await assert.rejects(sites.startSite('nothing'), /nothing to start/);
});

/* ------------------------------------------------------------ file server */

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
const get = (port, url, headers = {}, method = 'GET') =>
  new Promise((resolve, reject) => {
    http
      .request({ host: '127.0.0.1', port, path: url, headers, method, agent: false }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on('error', reject)
      .end();
  });
async function up(port) {
  for (let i = 0; i < 100; i++) {
    try {
      return await get(port, '/');
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('did not start');
}

test('the file server works like GitHub Pages and keeps private files private', async (t) => {
  const dir = path.join(tmp, 'web');
  put(dir, { 'index.html': 'home', 'about.html': 'about', 'docs/index.html': 'docs', 'a b.txt': 'space', 'big.css': 'a{}'.repeat(1000), 'clip.mp4': '0123456789', 'empty.txt': '', '404.html': 'lost', '.env': 'SECRET', '.git/config': 'SECRET', '.well-known/x.txt': 'ok', 'bare/x.txt': 'x' });
  put(tmp, { 'outside.txt': 'SECRET' });
  let links = true;
  try {
    fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(dir, 'link.txt'));
    fs.symlinkSync(path.join(dir, '.env'), path.join(dir, 'env.txt'));
  } catch {
    links = false; // Windows without the right to make links
  }
  const port = await freePort();
  const proc = spawn(process.execPath, [path.resolve('src/serve-files.js'), dir], { env: { ...process.env, PORT: String(port) } });
  t.after(() => proc.kill());
  assert.equal(String((await up(port)).body), 'home');

  assert.equal(String((await get(port, '/about?x=1')).body), 'about');
  assert.equal(String((await get(port, '/a%20b.txt')).body), 'space');
  assert.equal(String((await get(port, '/docs/')).body), 'docs');
  const folder = await get(port, '/docs?x=1');
  assert.deepEqual([folder.status, folder.headers.location], [301, './docs/?x=1']);
  assert.equal((await get(port, '//docs')).headers.location, './docs/', 'never another host');
  assert.equal(String((await get(port, '/.well-known/x.txt')).body), 'ok');
  assert.equal((await get(port, '/empty.txt')).status, 200);

  for (const url of ['/.env', '/.git/config', '/%2egit/config', '/../outside.txt', '/%2e%2e/outside.txt', '/docs/..%2f..%2foutside.txt', '/bare/', '/nope', ...(links ? ['/link.txt', '/env.txt'] : [])]) {
    const r = await get(port, url);
    assert.deepEqual([r.status, String(r.body)], [404, 'lost'], url);
  }
  assert.equal((await get(port, '/%zz')).status, 400);
  assert.equal((await get(port, '/..%5coutside.txt')).status, 400);
  assert.equal((await get(port, '/', {}, 'POST')).status, 405);

  const css = await get(port, '/big.css', { 'accept-encoding': 'gzip' });
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
  assert.equal(zlib.gunzipSync(css.body).length, 3000);
  assert.equal((await get(port, '/big.css', { 'if-none-match': css.headers.etag })).status, 304);
  const part = await get(port, '/clip.mp4', { range: 'bytes=2-4' });
  assert.deepEqual([part.status, String(part.body), part.headers['content-range']], [206, '234', 'bytes 2-4/10']);
  assert.equal(String((await get(port, '/clip.mp4', { range: 'bytes=-3' })).body), '789');
  assert.equal((await get(port, '/clip.mp4', { range: 'bytes=50-' })).status, 416);
  const head = await get(port, '/clip.mp4', {}, 'HEAD');
  assert.deepEqual([head.headers['content-length'], head.body.length], ['10', 0]);
});

test('starting a plain website really serves it; a built app answers its own addresses', async (t) => {
  await sites.createSite({ name: 'app', template: 'empty' });
  put(sites.siteDir('app'), { 'dist/index.html': 'the app', 'package.json': pkg({ scripts: { build: 'x' } }) });
  await sites.startSite('app');
  t.after(() => runner().stop({ name: 'app' }));
  const { port } = sites.getSite('app');
  assert.equal(String((await up(port)).body), 'the app');
  assert.equal(String((await get(port, '/settings/profile')).body), 'the app');
  assert.equal((await get(port, '/missing.js')).status, 404);
});

test('stopping a website also stops programs its start command left under a shell', async () => {
  await sites.createSite({ name: 'shell', template: 'empty' });
  put(sites.siteDir('shell'), { 'web.js': 'require("http").createServer((q, s) => s.end("up")).listen(process.env.PORT)' });
  await sites.updateSite('shell', { startCommand: 'node web.js && echo done' });
  await sites.startSite('shell');
  const { port } = sites.getSite('shell');
  assert.equal(String((await up(port)).body), 'up');
  await sites.stopSite('shell');
  for (let i = 0; ; i++) {
    const open = await get(port, '/').then(() => true, () => false);
    if (!open) break;
    assert.ok(i < 30, 'the program is still running');
    await new Promise((r) => setTimeout(r, 100));
  }
});
