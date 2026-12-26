import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonode-login-'));
process.env.AUTONODE_DEV = '1';
process.env.AUTONODE_CONFIG_DIR = path.join(tmp, 'etc');
process.env.AUTONODE_DATA_DIR = path.join(tmp, 'data');

const config = await import('../src/config.js');
const sites = await import('../src/sites.js');
const traffic = await import('../src/traffic.js');
const proxy = await import('../src/proxy.js');

const BROWSER = { 'user-agent': 'Mozilla/5.0 Safari/605', accept: 'text/html' };
let port;
let website;
let seen; // headers of the last request that reached the website

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

function request(url, { method = 'GET', headers = {}, form } = {}) {
  return new Promise((resolve, reject) => {
    const body = form && new URLSearchParams(form).toString();
    const req = http.request(
      { host: '127.0.0.1', port, path: url, method, agent: false, headers: { host: 'shop.com', ...BROWSER, ...(body && { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) }), ...headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
const login = (form, headers) => request('/.autonode/login', { method: 'POST', form: { username: 'guest', password: 'secret-pw', next: '/', ...form }, headers });
const cookieOf = (res) => res.headers['set-cookie'][0].split(';')[0];
const protect = async (access) => {
  const changes = await traffic.normalize({ access }, sites.getSite('shop'));
  config.update((c) => Object.assign(c.sites.shop, changes));
};

before(async () => {
  config.load();
  await sites.createSite({ name: 'shop', template: 'empty' });
  await sites.addHostname('shop', 'shop.com');
  port = await freePort();
  const httpsPort = await freePort();
  const sitePort = await freePort();
  config.update((c) => {
    Object.assign(c.proxy, { httpPort: port, httpsPort });
    c.sites.shop.port = sitePort;
    c.sites.shop.title = '<b>Shop</b>';
  });
  website = http.createServer((req, res) => {
    seen = req.headers;
    res.writeHead(200, { 'Cache-Control': 'public, max-age=60, s-maxage=600', 'CDN-Cache-Control': 'max-age=600' });
    res.end('the website');
  });
  website.on('upgrade', (req, socket) => {
    seen = req.headers;
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  await new Promise((r) => website.listen(sitePort, '127.0.0.1', r));
  await proxy.start(null);
  await protect({ enabled: true, username: 'guest', password: 'secret-pw' });
});
after(async () => {
  website.closeAllConnections?.();
  website.close();
  await proxy.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('browsers get a sign-in page, never the pop-up; programs are offered HTTP Basic', async () => {
  const r = await request('/a?b=1&c="2"');
  assert.equal(r.status, 401);
  assert.equal(r.headers['www-authenticate'], undefined);
  assert.match(r.text, /<form method="post" action="\/\.autonode\/login">/);
  assert.match(r.text, /name="next" value="\/a\?b=1&#38;c=/);
  assert.ok(!r.text.includes('<b>Shop'), 'the title is escaped');
  const image = await request('/logo.png', { headers: { accept: 'image/*' } });
  assert.equal(image.headers['www-authenticate'], undefined);

  const curl = { 'user-agent': 'curl/8', accept: '*/*' };
  assert.match((await request('/', { headers: curl })).headers['www-authenticate'], /^Basic/);
  const ok = await request('/', { headers: { ...curl, authorization: `Basic ${Buffer.from('guest:secret-pw').toString('base64')}` } });
  assert.equal(ok.text, 'the website');
  assert.equal(seen.authorization, undefined);
});

test('signing in opens the page asked for and hides the cookie from the website', async () => {
  const r = await login({ next: '/a?b=1' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/a?b=1');
  assert.match(r.headers['set-cookie'][0], /HttpOnly; SameSite=Lax$/);
  assert.match((await login({ keep: '1' })).headers['set-cookie'][0], /Max-Age=2592000/);

  const page = await request('/a', { headers: { cookie: `theme=dark; ${cookieOf(r)}`, authorization: 'Bearer own-token' } });
  assert.equal(page.text, 'the website');
  assert.equal(seen.cookie, 'theme=dark');
  assert.equal(seen.authorization, 'Bearer own-token', "the website's own token gets through");
  assert.equal(page.headers['cache-control'], 'private, max-age=60');
  assert.equal(page.headers['cdn-cache-control'], undefined);
});

test('over HTTPS (here: Cloudflare in front) the cookie is Secure', async () => {
  const r = await login({}, { 'cf-visitor': '{"scheme":"https"}' });
  assert.match(r.headers['set-cookie'][0], /^__Host-autonode_visitor=.*; Path=\/;.*; Secure$/);
  assert.equal((await request('/', { headers: { cookie: cookieOf(r) } })).text, 'the website');
});

test('WebSockets need the cookie too', async () => {
  const upgrade = (headers) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, agent: false, headers: { host: 'shop.com', connection: 'Upgrade', upgrade: 'websocket', ...headers } });
      req.on('response', (res) => resolve(res.statusCode));
      req.on('upgrade', (res, socket) => (socket.destroy(), resolve(res.statusCode)));
      req.on('error', reject);
      req.end();
    });
  assert.equal(await upgrade({}), 401);
  assert.equal(await upgrade({ cookie: cookieOf(await login()) }), 101);
  assert.equal(seen.cookie, undefined);
});

test('sign-in never sends visitors to another website', () => {
  for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com/', '/.//evil.com', '/\t/evil.com', 'javascript:alert(1)', '', null]) assert.equal(traffic.safeNext(bad), '/', String(bad));
  assert.equal(traffic.safeNext('/x/y?z=//evil.com'), '/x/y?z=//evil.com');
});

test('forged, expired and foreign cookies are refused; a new password signs everyone out', async (t) => {
  const cookie = cookieOf(await login());
  const site = sites.getSite('shop');
  assert.equal(traffic.hasVisitorSession(site, cookie), true);
  assert.equal(traffic.hasVisitorSession({ ...site, name: 'other' }, cookie), false);
  assert.equal(traffic.hasVisitorSession(site, cookie.replace(/=\d/, '=9')), false);
  assert.equal(traffic.hasVisitorSession(site, 'autonode_visitor=9999999999999.é'), false);
  t.mock.method(Date, 'now', () => new Date().getTime() + 2 * 86400_000);
  assert.equal(traffic.hasVisitorSession(site, cookie), false);
  t.mock.restoreAll();
  await protect({ enabled: true, username: 'guest', password: 'secret-pw' });
  assert.equal((await request('/', { headers: { cookie } })).status, 401);
});

test('wrong passwords explain themselves, then pause; signed-in visitors stay in', async () => {
  const cookie = cookieOf(await login());
  const wrong = await login({ password: 'nope', username: '"><script>', next: '/deep' });
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /Wrong username or password/);
  assert.match(wrong.text, /name="next" value="\/deep"/);
  assert.ok(!wrong.text.includes('<script>'));
  for (let i = 0; i < 9; i++) await login({ password: 'nope' });
  const paused = await login();
  assert.equal(paused.status, 429);
  assert.match(paused.text, /Too many attempts/);
  assert.equal((await request('/', { headers: { cookie } })).text, 'the website');
});

test('without password protection the sign-in address just goes home', async () => {
  await protect({ enabled: false });
  const r = await login();
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/');
  assert.equal(r.headers['set-cookie'], undefined);
  assert.equal((await request('/')).headers['cache-control'], 'public, max-age=60, s-maxage=600');
});
