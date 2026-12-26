/**
 * Public-facing reverse proxy on ports 80/443.
 * Routes each hostname to the website's local port, terminates TLS using the
 * stored certificates (SNI), handles WebSockets and redirects HTTP → HTTPS.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import * as config from './config.js';
import * as certs from './certs.js';
import { reservedPorts } from './sites.js';
import * as traffic from './traffic.js';
import * as visitors from './visitors.js';

let httpServer = null;
let httpsServer = null;
let hookHandler = null;
/** Answered on /.autonode/reach, so the dashboard can check that the internet really reaches this computer. */
export const reachToken = crypto.randomBytes(16).toString('hex');
export const status = { http: null, https: null, httpError: null, httpsError: null };

const HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate'];
// Headers that claim who the visitor is. Only believed from Cloudflare or a local tunnel.
const CLIENT_CLAIMS = ['cf-connecting-ip', 'cf-connecting-ipv6', 'true-client-ip', 'cf-ipcountry', 'cf-visitor', 'cf-ray', 'x-real-ip', 'forwarded', 'x-forwarded-port', 'x-forwarded-prefix', 'x-forwarded-server', 'x-forwarded-ssl', 'x-forwarded-scheme', 'x-url-scheme', 'front-end-https', 'x-client-ip', 'x-cluster-client-ip', 'client-ip', 'fastly-client-ip', 'x-original-forwarded-for', 'x-original-url', 'x-rewrite-url'];

/**
 * One pool of kept-alive connections to the websites (Node 18's default agent closes every
 * connection after one request, which costs a TCP handshake per visitor request).
 */
// Idle pooled connections are dropped after 4 s, before Node's own 5 s server keep-alive limit closes them under us.
const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxSockets: 512, maxFreeSockets: 64, timeout: 4000, scheduling: 'lifo' });

/** Hop-by-hop headers, including any the client named in its own Connection header (RFC 9110 §7.6.1). */
function hopHeaders(headers) {
  const out = new Set(HOP);
  for (const v of [].concat(headers.connection || [])) for (const name of String(v).split(',')) if (name.trim()) out.add(name.trim().toLowerCase());
  return out;
}

function hostOf(req) {
  return String(req.headers.host || '')
    .replace(/:\d+$/, '')
    .toLowerCase();
}

/** Which site answers this hostname (www twins included), or where to redirect. */
let reserved = { rev: -1, ports: new Set() };
function route(host) {
  const r = traffic.resolveHost(host);
  if (!r) return null;
  if (reserved.rev !== config.revision()) reserved = { rev: config.revision(), ports: reservedPorts() };
  // Never forward the internet to AutoNode's own ports (dashboard, or a loop to the proxy).
  if (reserved.ports.has(r.site.port)) return null;
  return r;
}

/** Only "/path" request targets go to websites: an absolute URL ("GET http://other/") or "*" could confuse their routing. */
export const originForm = (url) => typeof url === 'string' && url.startsWith('/');
export const routeFor = (host) => route(host)?.site || null;

/** The visitor's real address: Cloudflare's header only when it really came through Cloudflare. */
export function visitorIp(req) {
  const peer = req.socket?.remoteAddress?.replace(/^::ffff:/, '') || '';
  return isTrustedProxy(peer) && req.headers['cf-connecting-ip'] ? String(req.headers['cf-connecting-ip']) : peer;
}

function page(res, status, title, text) {
  res.writeHead(status, traffic.PUBLIC_PAGE_HEADERS);
  res.end(traffic.publicPage({ title, html: text, dot: status >= 500 ? 'warn' : 'brand' }));
}

// Cloudflare's published edge ranges (https://www.cloudflare.com/ips/).
const CLOUDFLARE_V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
const CLOUDFLARE_V6 = ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];
const trusted = new net.BlockList();
for (const c of CLOUDFLARE_V4) trusted.addSubnet(c.split('/')[0], Number(c.split('/')[1]), 'ipv4');
for (const c of CLOUDFLARE_V6) trusted.addSubnet(c.split('/')[0], Number(c.split('/')[1]), 'ipv6');
trusted.addSubnet('127.0.0.0', 8, 'ipv4'); // cloudflared (Tunnel) on this machine
trusted.addAddress('::1', 'ipv6');

/** Is this connection from Cloudflare (or a local tunnel), so its CF-/X-Forwarded headers can be believed? */
export function isTrustedProxy(addr = '') {
  const a = addr.replace(/^::ffff:/, '');
  try {
    return trusted.check(a, a.includes(':') ? 'ipv6' : 'ipv4');
  } catch {
    return false;
  }
}

/**
 * May this visitor see a password-protected website? Signed in on the sign-in page (cookie) or, for
 * scripts, HTTP Basic. Once in, the visitor password and cookie are removed: the website never sees them.
 */
async function admit(req, site, ip) {
  if (!site.access?.enabled) return true;
  const ok = traffic.hasVisitorSession(site, req.headers.cookie) || (await traffic.checkAccess(site, req.headers.authorization, ip));
  if (ok !== true) return ok;
  if (/^Basic\s/i.test(req.headers.authorization || '')) delete req.headers.authorization; // other kinds (Bearer) are the website's own
  const cookie = traffic.withoutVisitorCookie(req.headers.cookie);
  if (cookie) req.headers.cookie = cookie;
  else delete req.headers.cookie;
  return true;
}

const LOCKED = 'Too many attempts. Please wait a few minutes and try again.';

function askPassword(req, res, site, locked) {
  req.resume();
  const headers = { ...traffic.PUBLIC_PAGE_HEADERS };
  // Browsers get the sign-in page. Only programs are offered HTTP Basic: in a browser that header opens the grey pop-up.
  const browser = /^Mozilla\//.test(req.headers['user-agent'] || '') || String(req.headers.accept || '').includes('text/html');
  if (!browser && !locked) headers['WWW-Authenticate'] = 'Basic realm="Private website", charset="UTF-8"';
  res.writeHead(locked ? 429 : 401, headers);
  res.end(traffic.loginPage(site, { next: req.method === 'GET' ? req.url : '/', error: locked ? LOCKED : '' }));
}

/** The small sign-in form, or null when it is too big, too slow or cut off. */
async function readForm(req) {
  const timer = setTimeout(() => req.destroy(), 15_000);
  try {
    let body = '';
    for await (const c of req.setEncoding('utf8')) if ((body += c).length > 16_384) return null;
    return new URLSearchParams(body);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function signIn(req, res, site, ip, secure) {
  const go = (to, headers = {}) => {
    res.writeHead(303, { Location: to, 'Cache-Control': 'no-store', ...headers });
    res.end();
  };
  if (req.method !== 'POST' || !site.access?.enabled) {
    req.resume();
    return go('/'); // shows the sign-in page when it is needed
  }
  const form = await readForm(req);
  if (!form) return page(res, 400, 'Sign-in failed', 'Please go back and try again.');
  const username = (form.get('username') || '').trim();
  const next = form.get('next');
  const keep = form.has('keep');
  const ok = await traffic.checkPassword(site, username, form.get('password') || '', ip);
  if (ok === true) return go(traffic.safeNext(next), { 'Set-Cookie': traffic.visitorCookie(site, { secure, keep }) });
  res.writeHead(ok === 'locked' ? 429 : 401, traffic.PUBLIC_PAGE_HEADERS);
  res.end(traffic.loginPage(site, { next, username, keep, error: ok === 'locked' ? LOCKED : 'Wrong username or password. Please try again.' }));
}

export function forwardHeaders(req, secure) {
  const h = {};
  const hop = hopHeaders(req.headers);
  for (const [k, v] of Object.entries(req.headers)) if (!hop.has(k)) h[k] = v;
  const ip = req.socket.remoteAddress?.replace(/^::ffff:/, '') || '';
  if (isTrustedProxy(ip)) {
    h['x-forwarded-for'] = req.headers['x-forwarded-for'] ? `${req.headers['x-forwarded-for']}, ${ip}` : ip;
    h['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || (secure ? 'https' : 'http');
    h['x-real-ip'] = req.headers['cf-connecting-ip'] || ip;
  } else {
    // Someone connected straight to this computer: never pass on claims about who they are.
    for (const k of CLIENT_CLAIMS) delete h[k];
    h['x-forwarded-for'] = ip;
    h['x-forwarded-proto'] = secure ? 'https' : 'http';
    h['x-real-ip'] = ip;
  }
  h['x-forwarded-host'] = req.headers.host || '';
  return h;
}

function handle(secure) {
  return (req, res) => {
    const host = hostOf(req);
    if (req.url === '/.autonode/reach') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return res.end(reachToken);
    }
    if (req.url.startsWith('/.autonode/deploy/') && hookHandler) {
      // Public port: a rejection here must never take the daemon down.
      return Promise.resolve(hookHandler(req, res)).catch((err) => {
        console.error('[proxy] deploy hook:', err);
        if (!res.headersSent) page(res, 500, 'Something went wrong', 'Please try again.');
        else res.destroy();
      });
    }
    if (!originForm(req.url) && !(req.method === 'OPTIONS' && req.url === '*')) return page(res, 400, 'Bad request', 'This address is not valid.');
    const r = route(host);
    if (!r) return page(res, 404, 'Nothing here yet', `<b>${host.replace(/[<>&"]/g, '')}</b> isn't connected to a website.`);
    const site = r.site;
    const ip = visitorIp(req);
    const viaHttps = secure || (isTrustedProxy(req.socket.remoteAddress) && String(req.headers['cf-visitor'] || '').includes('https'));
    const httpsPort = config.get().proxy.httpsPort;

    // Visitor stats: counted when the response finishes.
    let bytes = 0;
    res.on('finish', () => visitors.record(site.name, { status: res.statusCode, bytes, path: req.url, ip, ua: String(req.headers['user-agent'] || ''), method: req.method }));

    // www.x ↔ x
    if (r.redirectHost) {
      res.writeHead(301, { Location: `${viaHttps ? 'https' : 'http'}://${r.redirectHost}${viaHttps && secure && httpsPort !== 443 ? ':' + httpsPort : ''}${req.url}` });
      return res.end();
    }
    if (!secure && config.get().proxy.redirectHttps && certs.hasCertFor(host) && !viaHttps) {
      res.writeHead(301, { Location: `https://${host}${httpsPort === 443 ? '' : ':' + httpsPort}${req.url}` });
      return res.end();
    }
    // Maintenance mode: visitors get a friendly page (the LAN "Preview" link still reaches the site directly).
    if (site.maintenance?.enabled) {
      res.setHeader('Retry-After', '600');
      res.writeHead(503, traffic.PUBLIC_PAGE_HEADERS);
      return res.end(traffic.maintenancePage(site));
    }
    if (req.url.split('?')[0] === traffic.LOGIN_PATH) return signIn(req, res, site, ip, viaHttps);
    const isPrivate = !!site.access?.enabled;
    const forward = () => {
      let pathname = '/';
      let search = '';
      try {
        const u = new URL(req.url, 'http://x');
        pathname = u.pathname;
        search = u.search;
      } catch {}
      const redirect = traffic.matchRedirect(site, pathname, search);
      if (redirect) {
        res.writeHead(redirect.code, { Location: redirect.location, ...(isPrivate && { 'Cache-Control': 'private' }) });
        return res.end();
      }
      // Requests without a body can be sent again if a kept-alive connection turned out to be closed.
      const bodyless = req.headers['content-length'] == null && req.headers['transfer-encoding'] == null;
      const retryable = bodyless && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS');
      const headers = forwardHeaders(req, secure);
      const send = (attempt) => {
        const up = http.request({ host: '127.0.0.1', port: site.port, method: req.method, path: req.url, headers, agent }, (upRes) => {
          const out = { ...upRes.headers };
          for (const k of hopHeaders(upRes.headers)) if (k !== 'transfer-encoding') delete out[k];
          if (isPrivate) traffic.privateCaching(out);
          res.writeHead(upRes.statusCode || 502, out);
          upRes.on('data', (c) => (bytes += c.length));
          upRes.pipe(res);
        });
        up.setTimeout(10 * 60_000, () => up.destroy(new Error('timeout'))); // idle time; slow reports/exports need more than 2 min
        // The visitor left (closed the tab, lost signal) before the answer was complete: stop
        // the request to the website too. Otherwise streams (SSE, long polling) stay open forever.
        const onClose = () => {
          if (!res.writableFinished) up.destroy();
        };
        res.on('close', onClose);
        up.on('error', (err) => {
          res.off('close', onClose);
          // The website closed an idle pooled connection just as we reused it: try once on a fresh one.
          if (attempt === 0 && retryable && up.reusedSocket && !res.headersSent && (err.code === 'ECONNRESET' || err.code === 'EPIPE')) return send(1);
          if (!res.headersSent) page(res, 502, 'Starting up…', 'This website is not responding right now. If you own it, check that it is running in AutoNode.');
          else res.destroy();
        });
        if (bodyless) {
          req.resume();
          up.end();
        } else req.pipe(up);
      };
      send(0);
    };
    if (!isPrivate) return forward();
    admit(req, site, ip)
      .then((ok) => (ok === true ? forward() : askPassword(req, res, site, ok === 'locked')))
      .catch((err) => {
        console.error('[proxy] access:', err);
        if (!res.headersSent) page(res, 500, 'Something went wrong', 'Please try again.');
      });
  };
}

function handleUpgrade(secure) {
  return async (req, socket, head) => {
    const r = originForm(req.url) ? route(hostOf(req)) : null;
    if (!r || r.redirectHost || r.site.maintenance?.enabled) return socket.destroy();
    const site = r.site;
    if ((await admit(req, site, visitorIp(req)).catch(() => false)) !== true) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    const up = net.connect(site.port, '127.0.0.1', () => {
      const headers = forwardHeaders(req, secure);
      headers.connection = 'Upgrade';
      headers.upgrade = req.headers.upgrade;
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) for (const vv of [].concat(v)) raw += `${k}: ${vv}\r\n`;
      up.write(raw + '\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
    // Either side hanging up ends the other, so a dropped WebSocket never leaves a half-open link.
    up.on('close', () => socket.destroy());
    socket.on('close', () => up.destroy());
  };
}

function listen(server, port, key) {
  return new Promise((resolve) => {
    server.once('error', (err) => {
      status[key + 'Error'] = err.code === 'EADDRINUSE' ? `Port ${port} is already used by another program.` : err.code === 'EACCES' ? `No permission to use port ${port}.` : err.message;
      status[key] = null;
      console.error(`[proxy] ${key} :${port} — ${status[key + 'Error']}`);
      resolve();
    });
    server.listen(port, '0.0.0.0', () => {
      status[key] = port;
      status[key + 'Error'] = null;
      resolve();
    });
  });
}

/** Public ports: a synchronous throw in a handler would otherwise crash the whole daemon. */
const guard = (fn) => (req, resOrSocket, head) => {
  const fail = (err) => {
    console.error('[proxy]', err);
    if (typeof resOrSocket.writeHead === 'function' && !resOrSocket.headersSent) page(resOrSocket, 500, 'Something went wrong', 'Please try again.');
    else resOrSocket.destroy();
  };
  try {
    const r = fn(req, resOrSocket, head);
    if (r && typeof r.catch === 'function') r.catch(fail); // async handlers too
    return r;
  } catch (err) {
    fail(err);
  }
};

function tune(server) {
  // Node's default 5-minute request limit cut off large uploads to websites.
  server.requestTimeout = 60 * 60_000;
  server.headersTimeout = 60_000; // still guards against slow-header (slowloris) clients
  return server;
}

export async function start(onHook) {
  hookHandler = onHook;
  const { httpPort, httpsPort } = config.get().proxy;
  httpServer = tune(http.createServer(guard(handle(false))));
  httpServer.on('upgrade', guard(handleUpgrade(false)));
  await listen(httpServer, httpPort, 'http');

  httpsServer = tune(
    https.createServer(
      {
        SNICallback: (name, cb) => {
          const ctx = certs.contextFor(name);
          cb(ctx ? null : new Error('no certificate'), ctx || undefined);
        },
      },
      guard(handle(true)),
    ),
  );
  httpsServer.on('upgrade', guard(handleUpgrade(true)));
  httpsServer.on('tlsClientError', () => {});
  await listen(httpsServer, httpsPort, 'https');
}

export async function stop() {
  await Promise.all([httpServer, httpsServer].filter(Boolean).map((s) => new Promise((r) => s.close(r))));
}
