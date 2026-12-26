/**
 * Per-website traffic rules applied by the public proxy:
 *   • www handling      site.www = 'off' | 'to-apex' (www.x → x) | 'to-www' (x → www.x)
 *   • redirects         site.redirects = [{ from: '/old' | '/blog/*', to: '/new' | 'https://…', code: 301 }]
 *   • maintenance mode  site.maintenance = { enabled, message }
 *   • password          site.access = { enabled, username, salt, hash }  (sign-in page + cookie; HTTP Basic for scripts)
 */
import crypto from 'node:crypto';
import * as config from './config.js';
import { parseCookies } from './auth.js';
import { allSites } from './sites.js';
import { HttpError } from './util.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** "akulav.com" is an apex (gets a www twin); "blog.akulav.com" is not. */
export const isApex = (host) => host.split('.').length === 2;

/** Every hostname the proxy answers for this site, including its www twin. */
export function publicHostnames(site) {
  const out = new Set(site.hostnames || []);
  if (site.www === 'to-apex' || site.www === 'to-www') for (const h of site.hostnames || []) if (isApex(h)) out.add(`www.${h}`);
  return [...out];
}

/**
 * host -> { site, redirectHost? } for every hostname the proxy answers. Built once per config
 * change instead of scanning (and sorting) every website on every request.
 */
let table = { rev: -1, map: new Map() };
function hostTable() {
  if (table.rev === config.revision()) return table.map;
  const map = new Map();
  const sites = allSites();
  for (const s of sites) {
    for (const h of s.hostnames || []) {
      if (map.has(h)) continue; // first (alphabetical) owner wins, as before
      if (s.www === 'to-www' && isApex(h) && !s.hostnames.includes(`www.${h}`)) map.set(h, { site: s, redirectHost: `www.${h}` });
      else map.set(h, { site: s });
    }
  }
  // www twins of apex domains, unless www.x is itself connected somewhere.
  for (const s of sites) {
    if (s.www !== 'to-apex' && s.www !== 'to-www') continue;
    for (const h of s.hostnames || []) {
      const w = `www.${h}`;
      if (!isApex(h) || map.has(w)) continue;
      map.set(w, s.www === 'to-apex' ? { site: s, redirectHost: h } : { site: s });
    }
  }
  table = { rev: config.revision(), map };
  return map;
}

/** Which site answers a hostname, or which hostname to redirect to. */
export function resolveHost(host) {
  return hostTable().get(host) || null;
}

/* ---------------------------------------------------------------- redirects */

export function matchRedirect(site, pathname, search = '') {
  for (const r of site.redirects || []) {
    let to = null;
    if (r.from.endsWith('*')) {
      const prefix = r.from.slice(0, -1);
      if (pathname.startsWith(prefix)) to = r.to.endsWith('*') ? r.to.slice(0, -1) + pathname.slice(prefix.length) : r.to;
    } else if (pathname === r.from || pathname === r.from + '/') to = r.to;
    if (to != null) return { location: to.includes('?') || !search ? to : to + search, code: r.code || 301 };
  }
  return null;
}

/* -------------------------------------------------------------- maintenance */

/**
 * The small pages the proxy itself answers with (not connected, starting up, maintenance,
 * password): the dashboard's colours, light and dark, no outside fonts or scripts.
 * `title`, `html` and `body` (shown under the text) must already be escaped.
 */
export function publicPage({ title, heading = title, html = '', body = '', css = '', dot = 'brand', footer = true }) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>:root{--bg:#f4f6fa;--surface:#fff;--text:#141821;--text-2:#4b5261;--text-3:#7d8494;--border:rgba(20,30,60,.08);--warn:#ff9f0a;color-scheme:light dark}
@media(prefers-color-scheme:dark){:root{--bg:#0a0c11;--surface:#13161d;--text:#f2f4f8;--text-2:#c3c8d3;--text-3:#868d9c;--border:rgba(255,255,255,.08)}}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;text-align:center;font:16px/1.55 "Segoe UI Variable Text","Segoe UI",system-ui,-apple-system,BlinkMacSystemFont,Roboto,sans-serif;background:var(--bg);color:var(--text);
background-image:radial-gradient(55% 45% at 0 0,rgb(58 141 255/.1),transparent 70%),radial-gradient(45% 40% at 100% 100%,rgb(94 92 230/.1),transparent 70%)}
main{max-width:520px;padding:40px 32px;border-radius:16px;background:var(--surface);border:1px solid var(--border);box-shadow:0 1px 2px rgba(16,24,48,.05),0 8px 24px -12px rgba(16,24,48,.12)}
h1{font-size:30px;line-height:1.15;letter-spacing:-.025em;margin:0 0 10px;font-weight:600}p{color:var(--text-2);margin:0}
.dot{width:12px;height:12px;border-radius:50%;margin:0 auto 22px;background:linear-gradient(135deg,#3a8dff,#5e5ce6)}.dot.warn{background:var(--warn);animation:p 1.6s ease-in-out infinite}
@keyframes p{50%{opacity:.3}}@media(prefers-reduced-motion:reduce){.dot.warn{animation:none}}small{display:block;margin-top:28px;color:var(--text-3);font-size:12px}${css}</style>
<main><div class="dot ${dot === 'warn' ? 'warn' : ''}"></div><h1>${heading}</h1><p>${html}</p>${body}${footer ? '<small>Served by AutoNode</small>' : ''}</main></html>`;
}

/** Headers for those pages: nothing in them may run or be framed. */
export const PUBLIC_PAGE_HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" };

export function maintenancePage(site) {
  const title = esc(site.title || site.name);
  const msg = esc(site.maintenance?.message || "We're making some improvements and will be back shortly.");
  return publicPage({ title: `${title} — back soon`, heading: 'Back soon', html: msg, dot: 'warn', footer: false });
}

/* ----------------------------------------------------------------- password */

/** The proxy answers this path itself on every website: the sign-in form posts here. */
export const LOGIN_PATH = '/.autonode/login';

const LOGIN_CSS = `main{width:100%;max-width:380px;box-sizing:border-box}h1{overflow-wrap:anywhere}
form{display:grid;gap:14px;margin-top:26px;text-align:left}label{font-size:14px;font-weight:500}
.in{display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:11px 13px;font:inherit;font-weight:400;color:var(--text);background:var(--bg);border:1px solid var(--text-3);border-radius:10px}
.in:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid rgb(58 141 255/.45);outline-offset:1px}
.keep{display:flex;gap:9px;align-items:center;font-weight:400;color:var(--text-2)}.keep input{width:17px;height:17px;margin:0;accent-color:#2d6fe8}
button{margin-top:4px;padding:12px;font:inherit;font-weight:600;color:#fff;background:linear-gradient(135deg,#2d6fe8,#5e5ce6);border:0;border-radius:10px;cursor:pointer}button:hover{filter:brightness(1.08)}
.err{margin-top:18px;padding:10px 13px;border-radius:10px;font-size:14px;color:var(--bad);background:rgb(255 59 48/.12)}:root{--bad:#b80012}@media(prefers-color-scheme:dark){:root{--bad:#ff8a80}}`;

/** The sign-in page of a password-protected website. `next`: where to go afterwards. */
export function loginPage(site, { next = '/', username = '', error = '', keep = false } = {}) {
  const name = esc(site.title || site.name);
  const focus = (on) => (on ? ' autofocus' : '');
  return publicPage({
    title: `Sign in — ${name}`,
    heading: name,
    html: 'This website is private. Sign in to continue.',
    css: LOGIN_CSS,
    body: `${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}<form method="post" action="${LOGIN_PATH}">
<input type="hidden" name="next" value="${esc(safeNext(next))}">
<label>Username<input class="in" name="username" value="${esc(username)}" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="64" required${focus(!username)}></label>
<label>Password<input class="in" type="password" name="password" autocomplete="current-password" required${focus(username)}></label>
<label class="keep"><input type="checkbox" name="keep" value="1"${keep ? ' checked' : ''}>Keep me signed in for 30 days</label>
<button>Sign in</button></form>`,
  });
}

/** Only a path on this same website: the sign-in form must never send visitors elsewhere. */
export function safeNext(next) {
  try {
    const u = new URL(String(next || '/'), 'http://x');
    if (u.origin === 'http://x' && !u.pathname.startsWith('//')) return u.pathname + u.search;
  } catch {}
  return '/';
}

/*
 * Signed in = a signed cookie. The signature covers the website, the username and the password hash,
 * so changing either signs everyone out and a cookie never works on another website.
 * HTTPS and plain HTTP use different names: browsers don't let an http:// page replace a Secure cookie.
 */
const VISITOR_COOKIE = 'autonode_visitor';
const VISITOR_COOKIES = [`__Host-${VISITOR_COOKIE}`, VISITOR_COOKIE];
const KEEP_MS = 30 * 86400_000;
const SESSION_MS = 86400_000; // without "keep me signed in": until the browser closes, a day at most

const signVisitor = (site, exp) => crypto.createHmac('sha256', config.get().sessionSecret).update(`visitor\0${site.name}\0${site.access.username}\0${site.access.hash}\0${exp}`).digest('base64url');

export function visitorCookie(site, { secure, keep }) {
  const exp = Date.now() + (keep ? KEEP_MS : SESSION_MS);
  return `${VISITOR_COOKIES[secure ? 0 : 1]}=${exp}.${signVisitor(site, exp)}; Path=/; HttpOnly; SameSite=Lax${keep ? `; Max-Age=${KEEP_MS / 1000}` : ''}${secure ? '; Secure' : ''}`;
}

export function hasVisitorSession(site, cookieHeader) {
  if (!cookieHeader || !site.access?.hash) return false;
  const cookies = parseCookies(cookieHeader);
  return VISITOR_COOKIES.some((name) => {
    const m = /^(\d{1,16})\.([\w-]+)$/.exec(cookies[name] || '');
    if (!m || Number(m[1]) <= Date.now()) return false;
    const got = Buffer.from(m[2]);
    const want = Buffer.from(signVisitor(site, m[1]));
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  });
}

/** The Cookie header without AutoNode's own cookie (the website never sees it); undefined when nothing is left. */
export function withoutVisitorCookie(cookieHeader = '') {
  return (
    cookieHeader
      .split(';')
      .map((c) => c.trim())
      .filter((c) => c && !VISITOR_COOKIES.includes(c.split('=')[0].trim()))
      .join('; ') || undefined
  );
}

/**
 * Answers of a protected website may only be kept by the visitor's own browser. Cloudflare would
 * otherwise cache images and scripts and hand them to people who never signed in.
 */
export function privateCaching(headers) {
  for (const k of ['cdn-cache-control', 'cloudflare-cdn-cache-control', 'surrogate-control']) delete headers[k];
  const keep = String(headers['cache-control'] || '')
    .split(',')
    .map((d) => d.trim())
    .filter((d) => d && !/^(public|private|s-maxage)\b/i.test(d));
  headers['cache-control'] = ['private', ...keep].join(', ');
  return headers;
}

const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))));
const okCache = new Map(); // sha256(site + header) -> expiry
const failures = new Map(); // ip -> { count, until, last }
// Each wrong guess costs a scrypt on the shared thread pool (also used for file access): never run many at once.
const MAX_CHECKS = 4;
let checking = 0;
const FAIL_FORGET_MS = 30 * 60_000;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: (await scrypt(password, salt)).toString('hex') };
}

function isLocked(ip) {
  const f = failures.get(ip);
  if (f && Date.now() - f.last > FAIL_FORGET_MS) failures.delete(ip);
  return !!f && f.until > Date.now();
}

/** HTTP Basic sign-in (scripts, curl). true = let through; false = ask for the password; 'locked' = too many tries from this visitor. */
export async function checkAccess(site, authHeader, ip) {
  const a = site.access;
  if (!a?.enabled) return true;
  if (isLocked(ip)) return 'locked';
  const m = /^Basic\s+(.+)$/i.exec(String(authHeader || ''));
  if (!m) return false;
  const key = crypto.createHash('sha256').update(`${site.name}\0${a.hash}\0${m[1]}`).digest('hex');
  if ((okCache.get(key) || 0) > Date.now()) return true;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  const user = i < 0 ? decoded : decoded.slice(0, i);
  const pass = i < 0 ? '' : decoded.slice(i + 1);
  const ok = await checkPassword(site, user, pass, ip);
  if (ok === true) {
    if (okCache.size > 5000) okCache.clear();
    okCache.set(key, Date.now() + 10 * 60_000);
  }
  return ok;
}

/** One username + password try, counted against this visitor: true, false or 'locked'. */
export async function checkPassword(site, user, pass, ip) {
  const a = site.access;
  if (isLocked(ip)) return 'locked';
  if (checking >= MAX_CHECKS) return 'locked'; // busy: a flood of guesses gets "try again shortly"
  checking++;
  let got;
  try {
    got = await scrypt(pass.slice(0, 1024), a.salt);
  } finally {
    checking--;
  }
  const want = Buffer.from(a.hash, 'hex');
  const ok = user === a.username && got.length === want.length && crypto.timingSafeEqual(got, want);
  if (ok) {
    failures.delete(ip);
    return true;
  }
  if (failures.size > 10_000) failures.clear();
  const count = (failures.get(ip)?.count || 0) + 1;
  failures.set(ip, { count, last: Date.now(), until: count >= 10 ? Date.now() + 5 * 60_000 : 0 });
  return false;
}

/* ------------------------------------------------------------- validation */

const CODES = new Set([301, 302, 307, 308]);

/** Validate a settings change from the dashboard; returns the fields to store on the site. */
export async function normalize(patch, current) {
  const out = {};
  if (patch.www !== undefined) {
    if (!['off', 'to-apex', 'to-www'].includes(patch.www)) throw new HttpError(400, 'Choose how www should work.');
    out.www = patch.www;
  }
  if (patch.redirects !== undefined) {
    if (!Array.isArray(patch.redirects) || patch.redirects.length > 100) throw new HttpError(400, 'Up to 100 redirects.');
    out.redirects = patch.redirects.map((r) => {
      const from = String(r.from || '').trim();
      const to = String(r.to || '').trim();
      const code = Number(r.code || 301);
      if (!from.startsWith('/') || /\s/.test(from) || from.length > 500) throw new HttpError(400, `"${from}" must be a path starting with /, like /old-page or /blog/*.`);
      if (from.slice(0, -1).includes('*')) throw new HttpError(400, `Only a single * at the end is supported ("${from}").`);
      if (!(to.startsWith('/') || /^https?:\/\/[^\s/]+/i.test(to)) || /\s/.test(to) || to.length > 1000) throw new HttpError(400, `"${to}" must be a path like /new-page or a full address like https://example.com.`);
      if (!CODES.has(code)) throw new HttpError(400, 'Use 301 (permanent) or 302 (temporary).');
      return { from, to, code };
    });
  }
  if (patch.maintenance !== undefined) {
    out.maintenance = { enabled: !!patch.maintenance.enabled, message: String(patch.maintenance.message || '').slice(0, 500) };
  }
  if (patch.access !== undefined) {
    const enabled = !!patch.access.enabled;
    const username = String(patch.access.username ?? current.access?.username ?? '').trim();
    const password = patch.access.password;
    if (!enabled) out.access = { ...(current.access || {}), enabled: false };
    else {
      if (!username || username.length > 64 || username.includes(':')) throw new HttpError(400, 'Choose a username (no ":").');
      if (password) {
        if (String(password).length < 6) throw new HttpError(400, 'Use a password of at least 6 characters.');
        out.access = { enabled: true, username, ...(await hashPassword(String(password))) };
      } else if (current.access?.hash) out.access = { ...current.access, enabled: true, username };
      else throw new HttpError(400, 'Choose a password for visitors.');
    }
  }
  return out;
}
