# API reference

Every HTTP route of AutoNode, checked against the router in `src/server.js` and the routes it registers from `src/settings.js` and `src/features.js`, plus the two public paths the reverse proxy answers (`src/proxy.js`, `src/deploy.js`). For each group: what the routes do, how they work, and why they exist.

Contents: [Conventions](#conventions) · [Session](#session) · [Overview and live data](#overview-and-live-data) · [Websites](#websites) · [Files](#files) · [Chunked uploads](#chunked-uploads) · [GitHub and deploys](#github-and-deploys) · [Locked and rescued files](#locked-and-rescued-files) · [Snapshots and deploy history](#snapshots-and-deploy-history) · [Health checks](#health-checks) · [Traffic](#traffic-www-redirects-maintenance-password) · [Visitors and disk usage](#visitors-and-disk-usage) · [Domains and certificates](#domains-and-certificates) · [Network](#network) · [Settings and updates](#settings-and-updates) · [Security](#security) · [Export and import](#export-and-import) · [Scheduled backups and cleanup](#scheduled-backups-and-cleanup) · [Activity log](#activity-log) · [Public paths on the proxy](#public-paths-on-the-proxy) · [Static files](#static-files)

## Conventions

**Where.** The dashboard API is served by the root daemon on port `7070` (HTTP, or HTTP and HTTPS on the same port once dashboard HTTPS is on: the port sniffs the first byte). Everything is JSON unless an entry says otherwise. In dev mode (`npm run dev`) it is `http://localhost:7070`.

**Who may call.** Every `/api/` route needs the `autonode_session` cookie except the four marked *open* (`/api/session`, `/api/setup`, `/api/login`, `/api/logout`). The cookie is an HMAC-signed value with a random id and an expiry (30 days), `HttpOnly; SameSite=Strict`, `Secure` over HTTPS. There is one password and no accounts: AutoNode is a single-owner control panel.

**Who may connect.** Clients outside private ranges (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, loopback, IPv6 ULA/link-local) get a plain-text `403` for *every* path unless Remote Access is on **and** the connection is HTTPS. Outside visitors also get HSTS. Why: the dashboard can run commands as root; by default only the home network can even see the sign-in page.

**CSRF.** Any request other than `GET`/`HEAD` whose `Origin` doesn't match `Host` (or, without an `Origin`, whose `Sec-Fetch-Site` is cross-site) is refused with `403 Cross-site request blocked.` Together with `SameSite=Strict` this means other websites can't act through your signed-in browser.

**Bodies.** JSON bodies are capped at 2 MB. Routes marked *raw* stream their body (file contents, upload pieces, backups) and read no JSON.

**Errors.** `{ "error": "<a sentence that says what to do>" }` with a 4xx/5xx status. `400` bad input, `401` sign in (or wrong password), `403` not allowed from here, `404` no such website/file, `409` conflict (a deploy already running, a name taken, an upload out of order), `410` an expired staged import, `411`/`413` upload size problems, `429` too many wrong passwords, `507` not enough disk. `500` is a bug: it is logged with the stack on the server.

**Activity.** Every non-`GET` request that reaches a route (except one rejected for not being signed in) is written to the [activity log](#activity-log) with a plain-language label, the address and whether it worked.

**Security headers** on every answer: a strict `Content-Security-Policy` (`default-src 'self'`, `object-src`/`base-uri 'none'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `Cross-Origin-Opener-Policy`/`-Resource-Policy: same-origin` and a `Permissions-Policy` that turns off camera, microphone, location, payment and USB.

**Website names** match `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`. In paths below, `:name` is that name. An unknown name is a `404`.

## Session

Signing in to the dashboard. Implemented in `src/auth.js`: the password is hashed with scrypt (N=16384, r=8, p=1, random 16-byte salt) and stored in `/etc/autonode/config.json` (mode `0600`).

| Method | Path | Auth | Body | Answer |
| --- | --- | --- | --- | --- |
| GET | `/api/session` | open | | `{ authenticated, setUp, version, dev, hostname }` |
| POST | `/api/setup` | open, home network | `{ code, password }` | `{ ok }` and the cookie |
| POST | `/api/login` | open | `{ password }` | `{ ok }` and the cookie |
| POST | `/api/logout` | open | | `{ ok }`, clears the cookie |

- **`GET /api/session`** tells the page whether to show the setup screen, the sign-in screen or the dashboard. `version` and `hostname` are `null` for a signed-out visitor from outside the home network, so remote access doesn't tell strangers what machine or version they found.
- **`POST /api/setup`** creates the first password. It works only while no password is set (`409` after), only from the home network (`403`), and only with the **setup code** the installer printed (`sudo autonode setup-code` shows it again; not needed in dev mode). Why: between installing and setting a password, anyone on the network could otherwise claim the dashboard. Passwords need at least 8 characters.
- **`POST /api/login`** checks the password in constant time. Wrong passwords lock the *address* for 1 minute after 5 tries, 15 minutes after 10, an hour after 20 (`429` with how long); an hour without failures forgets the count. 30 wrong passwords from the internet within 15 minutes pause *outside* sign-ins for 15 minutes while home-network sign-ins keep working, so a spray from many addresses can't lock the owner out at home. Both outcomes are logged.
- **`POST /api/logout`** adds the session's id to a revoked list (kept until it would have expired anyway) and clears the cookie. It is open so that a stale cookie can always be cleared.

## Overview and live data

The Overview page and the live numbers on every page.

| Method | Path | Answer |
| --- | --- | --- |
| GET | `/api/overview` | `{ stats, history, sites, proxy, runner, cloudflare, certs, lanIp, version, dev }` |
| GET | `/api/stream` | Server-Sent Events |

- **`/api/overview`**: `stats` is the latest sample from `src/stats.js` (CPU, memory, disk, network rates, uptime, `temperatures: [{ kind, label, detail, celsius, limit, level }]` read from `/sys/class/hwmon` and `/sys/class/thermal`, and `temperature`, the processor's or the hottest); `history` is the last 3 minutes of samples for the charts; `sites` is every website with its live status; `proxy` says which public ports are listening; `runner` is `systemd` or `dev`; `cloudflare` is `{ connected, ddns, lastIp, lastSync, lastError }`; `certs` the installed certificates.
- **`/api/stream`** sends an `event: stats` with `{ stats, sites }` every 2 seconds (with `retry: 3000` and a comment ping every 25 s so proxies keep it open). How: website status comes from one `systemctl show` for all websites, cached for one second and shared by every open tab, so ten open tabs don't cost ten `systemctl` calls a second. Why SSE: one long-lived request instead of polling, and it reconnects by itself.

## Websites

A website is a folder, a Linux user (`autonode-<name>`), a local port and a systemd service (`autonode-site-<name>.service`). See [ARCHITECTURE.md](ARCHITECTURE.md#websites). Implemented in `src/sites.js` and `src/runner.js`.

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/sites` | | `[site]` with `status` |
| POST | `/api/sites` | `{ name, title?, template?: "starter"\|"empty", repo?, branch?, token?, autoUpdate?, start? }` | `{ site, warning? }` |
| GET | `/api/sites/:name` | | `site` + `size`, `deploy`, `health`, `lanUrl`, `certs` |
| PATCH | `/api/sites/:name` | `{ title?, startCommand?, installCommand?, buildCommand?, port?, env?, memoryLimitMB?, health? }` | the stored site |
| DELETE | `/api/sites/:name` | | `{ ok }` |
| GET | `/api/sites/:name/icon` | | the favicon bytes |
| POST | `/api/sites/:name/start` · `/stop` · `/restart` | | `{ ok }` |
| POST | `/api/sites/:name/rebuild` | | the deploy job |
| GET | `/api/sites/:name/logs` | | `{ text }`, the last 400 lines |
| GET | `/api/sites/:name/logs/stream` | | SSE, one `line` event per log line |
| POST | `/api/sites/:name/hostnames` | `{ hostname }` | `{ hostname, dns, hasCert }` |
| DELETE | `/api/sites/:name/hostnames/:host` | | `{ ok }` |

- **The site object** (`publicSite()`): `name, title, port, hostnames, startCommand, installCommand, buildCommand, env, enabled, createdAt, git, memoryLimitMB, health, www, redirects, maintenance, access` plus `detectedCommand` (what runs when `startCommand` is empty), `kind` (`node`, `rust`, or `static` for plain HTML that AutoNode serves itself), `dataDir` and `status: { state, … }`. Secrets are stripped on the way out: the git token becomes `••••••••` with `hasToken`, and the visitor password hash is never sent.
- **Creating** (`POST /api/sites`) lower-cases and checks the name (`409` if taken), picks the next free port from 3001, makes the folder, writes a tiny `server.js` starter page when `template` is `starter` and the folder is empty, creates the Linux user and hands it the folder, then updates the firewall. With `repo` it connects GitHub and starts the first deploy; if connecting fails the website is still created and `warning` says why. Otherwise a starter website is started at once (unless `start: false`).
- **Changing** (`PATCH`): commands must be one line (≤ 500 characters, they go into a root-written start script); `port` must be 1024–65535, not one of AutoNode's own ports and not another website's (`409`); `env` keys must match `^[A-Za-z_][A-Za-z0-9_]*$` and `PORT` is ignored (AutoNode sets it); `memoryLimitMB` is 64 MB or more, or `null` for no limit (systemd `MemoryMax`); `health` is described under [Health checks](#health-checks). A port change rewrites the firewall rules. The unit and env file are rewritten on the next start/restart.
- **Deleting** refuses while a deploy runs (`409`), removes the website's DNS records when Cloudflare is connected, stops and deletes the service, its folders and its Linux user, and forgets in-memory state (visitor stats, health, icon, size caches) so a new website with the same name starts clean.
- **`/icon`** finds the website's favicon (`src/icons.js`: well-known files, `<link rel=icon>` in `index.html`, then the running site) and detects the type from the bytes (ICO, PNG, SVG, JPEG, GIF, WebP). It answers with an `ETag` (`304` on `If-None-Match`) and a sandboxing CSP, because the bytes come from the website and an SVG opened directly must not run anything. `404` when there is none.
- **Start/stop/restart** go through `systemctl` (or the in-process runner in dev mode). Starting a folder with nothing to run (no `index.html`, `package.json`, server file or start command) is `400`. **Rebuild** runs install + build + restart without pulling from GitHub; it answers with the deploy job (see [GitHub and deploys](#github-and-deploys)).
- **Logs** come from `journalctl -u autonode-site-<name>`; the stream follows it (`journalctl -f`) until the page closes the request.
- **Hostnames**: a domain like `blog.example.com` (no wildcards) can belong to one website only (`409` with the owner). When Cloudflare is connected, adding one also creates or updates its A record to the current public IP (`dns: { action }`, or `{ action: "error", error }`), and removing one deletes the record. `hasCert` says whether an installed certificate covers it. The proxy picks the website by `Host` and the certificate by SNI.

## Files

The file manager. Paths are relative to the website folder and always start with `/`. Add `?area=data` to any of these to work in the website's DATA_DIR (`/var/lib/autonode/sitedata/<name>`) instead of its code folder. Implemented in `src/files.js`.

| Method | Path | Body / query | Answer |
| --- | --- | --- | --- |
| GET | `/api/sites/:name/files?path=/` | | `{ path, entries: [{ name, type, size, mtime }] }` |
| GET | `/api/sites/:name/files/sizes?path=/` | | `{ sizes: { <folder>: bytes } }` |
| GET | `/api/sites/:name/file?path=` | | `{ content }`, or `{ binary: true }` / `{ tooLarge: true }` |
| GET | `/api/sites/:name/file?path=&download=1` | | the raw file, as an attachment |
| PUT | `/api/sites/:name/file?path=` | *raw*, ≤ 5 MB | `{ ok }` |
| PUT | `/api/sites/:name/upload?path=` | *raw*, any size, streamed | `{ ok }` |
| POST | `/api/sites/:name/mkdir` | `{ path }` | `{ ok }` |
| POST | `/api/sites/:name/rename` | `{ from, to }` | `{ ok }` |
| POST | `/api/sites/:name/unzip` | `{ path }` | `{ ok }`; extracts next to the zip, then deletes it |
| DELETE | `/api/sites/:name/files?path=` | | `{ ok }` |

**How and why it's safe.** The daemon is root, but the folder belongs to the website, whose own code can swap a file for a symlink at any moment. So every path goes through `resolveInSite()` (real path, must stay inside the folder); root opens files with `O_NOFOLLOW`, checks where the opened descriptor really is (`/proc/self/fd`), and writes through a fresh random temp file (`O_EXCL`) renamed into place, keeping the old file's permissions. Creating folders, renaming (`mv -T -n`), deleting (`rm -rf`) and unzipping run **as the website's user**, so a race can't reach anything the website couldn't reach itself. `/files/sizes` is computed in the background and cached, so a listing never waits for it. Downloads send an ASCII `filename` plus the UTF-8 `filename*`.

## Chunked uploads

Large files (website files and backups) are sent in pieces so a dropped connection costs one piece, not the whole file. Implemented in `src/uploads.js`.

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| PUT | `/api/chunk?id=&offset=&total=` | *raw*: one piece (the page sends 8 MB; up to 32 MB) | `{ received }` |
| GET | `/api/chunk?id=` | | `{ received }` |
| DELETE | `/api/chunk?id=` | | `{ ok }` |
| POST | `/api/sites/:name/upload-complete` | `{ id, path, total, }` (+ `?area=data`) | `{ ok }` |
| POST | `/api/backup/upload-complete` | `{ id, total }` | `{ token, summary }` (see [Export and import](#export-and-import)) |

**How.** The browser picks a random 32-hex-character `id` and sends pieces at byte offsets. A piece is written at its offset, so resending the same piece is harmless (idempotent). A piece starting past what the server has is `409 Out of order: the server has N bytes.`; after a failure the page asks `GET /api/chunk` and resumes from `received`. `Content-Length` is required (`411`), and a piece may not run past `total` (`400`). The first piece checks free disk space against `total` (`507`), so a big upload fails at once instead of filling the disk. `upload-complete` checks the size matches `total` (`409` if not), then moves the file into place through the same safe path as the file manager. Unfinished uploads live in `/var/lib/autonode/tmp/uploads` and are deleted after 24 hours.

## GitHub and deploys

Connecting a repository and deploying it: fetch, an update safety check, install, build, restart, all as the website's own user. Implemented in `src/deploy.js`; the steps are in [ARCHITECTURE.md](ARCHITECTURE.md#deploys).

| Method | Path | Body / query | Answer |
| --- | --- | --- | --- |
| GET | `/api/sites/:name/git` | | `{ connected, repo, branch, hasToken, autoUpdate, interval, lastDeploy, lastCheck, lastCommit, behind, webhookUrl, webhookSecret, workflow, job, blocked, locks }` |
| PUT | `/api/sites/:name/git` | `{ repo, branch?, token?, autoUpdate?, interval? }` | `{ ok, branch }` |
| DELETE | `/api/sites/:name/git` | | `{ ok }` |
| POST | `/api/sites/:name/git/check` | | `{ upToDate, behind, commits, current }` |
| POST | `/api/sites/:name/git/rotate` | | `{ ok }`: a new webhook secret |
| POST | `/api/sites/:name/deploy` | `{ resolve?: "keep"\|"overwrite", ref? }` | the job |
| GET | `/api/sites/:name/deploy` | `?after=<logEnd>` | progress, or new log lines |

- **Connecting** (`PUT …/git`) takes an `https://github.com/owner/repo` address, a branch (default: the repository's default branch) and, for a private repository, a fine-grained read-only token. The token is stored root-only and given to git as an `http.<origin>.extraHeader` through `GIT_CONFIG_*` environment variables, never written to `.git/config` and never visible in `ps`. `autoUpdate` with `interval` (minutes) makes the auto-update loop check and deploy new commits. A webhook secret is generated.
- **`GET …/git`** also returns everything the GitHub tab shows: the public `webhookUrl` (on the website's first domain), its `webhookSecret`, a ready-made GitHub Actions `workflow` YAML that tests the code and then calls the webhook, the current `job`, and `blocked` when an update was paused.
- **`git/check`** fetches and compares without changing anything: how many commits behind, with their subjects.
- **Deploying** starts a job and answers at once (`409` if one is running). `ref` deploys an earlier commit from the history ("Redeploy"; it must be a commit id, and pauses auto-updates so the next check doesn't move forward again). **The update safety check**: if the new commit would overwrite files the website changed on the server (`changed`) or created at a path the commit adds (`created`), the job ends with `ok: false` ("Update paused…"), auto-updates stop and `GET …/git` returns `blocked: { files: [{ path, reason }] }`. Deploy again with `resolve: "keep"` (keep the server's files and lock them) or `"overwrite"` (take GitHub's). Either way the replaced files are first copied to [rescued files](#locked-and-rescued-files). Why: a website's database or uploads living in its folder must never be silently replaced by a `git reset`.
- **Progress**: `GET …/deploy` without `after` is the step list for the progress card (`{ id, running, ok, error, steps, … }`, no log). With `?after=<logEnd>` it returns `{ …, logLines, logPartial, logReset, logEnd }`: only the complete lines added since `logEnd`, the unfinished last line, and `logReset` when older lines were dropped (then all kept lines are sent again). Why: the page polls the log every second without downloading it again each time.

## Locked and rescued files

**Locks** are patterns GitHub updates never modify or delete: `db.sqlite`, `data/` (a folder), `*.sqlite`, `storage/**.json` (`src/locks.js`). **Rescued files** are the copies made before an update kept or replaced website files (`/var/lib/autonode/rescued/<site>/<timestamp>-kept|overwritten/`, `src/rescued.js`).

| Method | Path | Body / query | Answer |
| --- | --- | --- | --- |
| GET | `/api/sites/:name/locks` | | `{ locks }` |
| PUT | `/api/sites/:name/locks` | `{ locks: [...] }` | `{ locks }`: replaces the list |
| POST | `/api/sites/:name/locks` | `{ lock }` (one or a list) | `{ locks }` |
| DELETE | `/api/sites/:name/locks?lock=` | | `{ locks }` |
| GET | `/api/sites/:name/rescued` | | `{ rescued: [{ id, at, kind, files: [{ path, size }], size }] }`, newest first |
| GET | `/api/sites/:name/rescued/:id/file?path=` | | the file, as an attachment |
| DELETE | `/api/sites/:name/rescued/:id` | | `{ ok }` |
| DELETE | `/api/sites/:name/rescued` | | `{ removed }` |

Locks are normalised (leading `/` removed, `..` refused) and de-duplicated. A locked file is copied aside before `git reset` and put back after, so the website keeps its own version whatever the repository does.

## Snapshots and deploy history

A **snapshot** is a `tar` of the website folder (without `node_modules`, or a Rust site's top-level `target/`), taken automatically before every deploy and on request (`src/snapshots.js`). AutoNode keeps at most **2** per website. The **history** keeps the last **2** deploys with their full logs (`src/history.js`).

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/sites/:name/snapshots` | | `{ snapshots: [{ id, at, reason, commit, size }], keep }` |
| POST | `/api/sites/:name/snapshots` | | the new snapshot (`400` if the folder is empty) |
| POST | `/api/sites/:name/snapshots/:id/restore` | | `{ …, autoUpdatePaused }` |
| DELETE | `/api/sites/:name/snapshots/:id` | | `{ ok }` |
| PATCH | `/api/snapshots` | `{ keep }` (1–2) | `{ keep }` |
| GET | `/api/sites/:name/history` | | `{ history: [{ id, kind, reason, by, at, durationMs, ok, error, commit, from, ref, snapshot }] }` |
| GET | `/api/sites/:name/history/:id/log` | | `{ log }` |

**Restoring** refuses while a deploy or another restore runs (`409`). It takes a safety snapshot first, empties the folder and extracts the snapshot *as the website's user*, keeping locked files and the DATA_DIR, then reinstalls and restarts (a deploy without pulling). If auto-updates were on they are paused (`autoUpdatePaused: true`), because the next check would otherwise deploy the newer commit again. Why: a bad deploy can be undone in one click without SSH.

## Health checks

Optional per website (`src/health.js`): AutoNode requests `http://127.0.0.1:<port><path>` every `interval` seconds; any answer below 500 within the timeout is healthy. After `failures` failures in a row it restarts the website, with a start-up grace period and a cooldown so a slow-starting app isn't restarted in a loop.

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/sites/:name/health` | | `{ settings: { enabled, path, interval, failures }, status }` |
| POST | `/api/sites/:name/health/test` | `{ path? }` | `{ ok, status, ms, error }` |
| PATCH | `/api/sites/:name` | `{ health: { enabled, path, interval, failures } }` | see [Websites](#websites) |

`path` must start with `/` (≤ 300 characters); `interval` is clamped to 10–3600 s, `failures` to 1–20. `status` is `{ enabled: false }`, `{ enabled, state: "waiting" }` or `{ enabled, state: "healthy"|"failing", fails, threshold, lastCheck, lastOk, lastError, lastMs, restarts, lastRestart }`. `health/test` runs one probe now with the given (unsaved) path.

## Traffic: www, redirects, maintenance, password

Rules the reverse proxy applies before a request reaches the website (`src/traffic.js`, `src/proxy.js`).

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/sites/:name/traffic` | | `{ www, redirects, maintenance, access: { enabled, username, hasPassword }, apexHostnames }` |
| PATCH | `/api/sites/:name/traffic` | any of `{ www, redirects, maintenance, access }` | `{ ok, dns }` |

- **`www`**: `off`, `to-apex` (`www.example.com` → `example.com`) or `to-www`. Turning it on with Cloudflare connected creates the DNS record for the other name too (`dns` lists the results).
- **`redirects`**: up to 100 `{ from, to, code }`; `from` is a path, optionally ending in one `*` (prefix match); `to` is a path or a full `http(s)://` address; `code` is 301 or 302.
- **`maintenance`**: `{ enabled, message }` (≤ 500 characters): visitors get a "back soon" page (`503`) while you work.
- **`access`**: `{ enabled, username, password? }` puts the whole website behind a sign-in page (see [`/.autonode/login`](#post-autonodelogin)); scripts can use HTTP Basic instead. The password (≥ 6 characters) is hashed with scrypt; leave it out to keep the current one. The proxy caches verified passwords briefly and locks out repeated failures. The hash is never returned.

## Visitors and disk usage

| Method | Path | Body / query | Answer |
| --- | --- | --- | --- |
| GET | `/api/sites/:name/visitors?days=14` | | `{ days: [{ date, requests, visitors, bots, errors, notFound, bytes }], hours, pages, totals, today }` |
| GET | `/api/sites/:name/usage?fresh=1` | | `{ code, nodeModules, git, data, snapshots, total }` in bytes |
| POST | `/api/sites/:name/clean` | `{ reinstall? }` | `{ freed, reinstalling, kind }` |

- **Visitors** (`src/visitors.js`) are counted by the proxy when each response finishes: hourly and daily buckets, the most-visited pages, and unique visitors counted with a hash of address + user agent salted with a key that changes every day, so no address is stored and visitors can't be followed across days. Bots and static assets are filtered out of page counts. `days` is clamped to what is kept.
- **Usage** measures the code folder, `node_modules` (or `target/`), `.git`, the DATA_DIR and the snapshots. It is cached; `fresh=1` measures again.
- **Clean** deletes `node_modules` (Node.js) or `target/` (Rust, what `cargo clean` removes) to free space, refusing while a deploy runs; with `reinstall: true` it then runs a deploy without pulling to reinstall or rebuild.

## Domains and certificates

Cloudflare integration (`src/cloudflare.js`) and the certificates the proxy serves (`src/certs.js`).

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/cloudflare` | | `{ connected, ddns, lastIp, lastSync, lastError, publicIp, lanIp, proxy, connectedHosts, zones?, reach }` |
| GET | `/api/cloudflare/check` | | `{ publicIp, zones?, zonesError?, reach }` |
| POST | `/api/cloudflare/connect` | `{ token }` | `{ ok, zones }` |
| DELETE | `/api/cloudflare` | | `{ ok }` |
| PATCH | `/api/cloudflare` | `{ ddns }` | `{ ok }` |
| POST | `/api/cloudflare/sync` | | the sync result |
| POST | `/api/cloudflare/origin-cert` | `{ domain }` | the installed certificate |
| POST | `/api/cloudflare/strict` | `{ domain }` | `{ ok }` |
| GET | `/api/certs` | | `[{ id, names, notAfter, … }]` |
| POST | `/api/certs` | `{ cert, key }` (PEM) | the certificate |
| DELETE | `/api/certs/:id` | | `{ ok }` |

- **Connecting** verifies an API token (`/user/tokens/verify`) and lists its zones; it needs *Zone → DNS → Edit* (and *SSL and Certificates → Edit* for origin certificates and strict mode). The token is stored root-only. After connecting, every website domain is pointed at the current public IP. See [CLOUDFLARE.md](CLOUDFLARE.md).
- **Status and check**: `GET /api/cloudflare` never touches the internet, so pages open at once; its `publicIp`, `zones` and `reach` are what the last check found (`null` or absent before the first one). `GET /api/cloudflare/check` asks the internet and can take many seconds when domains time out. It keeps `zones` and `reach` for a minute and `publicIp` for five.
- **Dynamic DNS** (`ddns`): a loop checks the public IP and updates every A record when it changes, so a home connection with a changing address keeps working. `sync` does it now.
- **`reach`**: for each domain, AutoNode fetches `http(s)://<domain>/.autonode/reach` and compares the answer with a random token only this daemon knows. Why: it proves the internet really reaches *this* machine (port forwarding, Cloudflare proxy), not just that DNS resolves.
- **Origin certificate** creates a 15-year Cloudflare Origin CA certificate for the domain and its wildcard, with a key made locally, and installs it. **Strict** sets the zone's SSL mode to *Full (strict)*, so Cloudflare checks that certificate.
- **Certificates** are validated (key matches, PEM parses), their names read from the SAN, and matched to hosts exactly or by wildcard. Keys are stored root-only. The proxy reloads them without restarting.

## Network

The machine's own address (`src/network.js`), for a fixed LAN address so port forwarding keeps working.

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/network` | | `{ supported, backend, interfaces, interface, connection, mode, address, prefix, gateway, dns }` |
| POST | `/api/network` | `{ mode: "dhcp"\|"static", interface?, address, prefix, gateway, dns }` | `{ ok, newUrl }` |

`backend` is `networkmanager` (`nmcli`), `netplan`, or `demo` (dev mode: nothing changes). A static address is validated, the interface must exist (its name goes into netplan YAML), and an address already used by another device is refused (`409`). The change is applied 1.5 s *after* answering, because the page loses its connection when the address changes; `newUrl` is where the dashboard will be.

## Settings and updates

The Settings page (`src/settings.js`, `src/selfupdate.js`).

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/settings` | | `{ version, selfUpdate, redirectHttps, snapshotsKeep, proxy, runner, portIsolation, node, paths, dashboardPort, dashboardHttps, dashboardCert, remoteAccess, … }` |
| PATCH | `/api/settings` | `{ selfUpdateAuto?, redirectHttps?, dashboardHttps? }` | `{ ok, remoteTurnedOff, url? }` |
| GET | `/api/update` | | `{ version, gitInstall, upToDate, commits, latestVersion, branch, current }` |
| POST | `/api/update` | | `{ updated }` |
| GET | `/api/remote-access` | | `{ enabled, https, port, lanIp, publicIp }` |
| PATCH | `/api/remote-access` | `{ enabled }` | `{ enabled }` |

- **`portIsolation: { active, reason }`** says whether the nftables rules that keep websites from connecting to each other's ports are in force, and if not, why.
- **`redirectHttps`** sends plain-HTTP visitors of websites that have a certificate to HTTPS. **`dashboardHttps`** turns on a self-signed certificate for the dashboard port (made with `openssl` first, so a missing `openssl` fails before switching); the answer's `url` is where to reload. Turning it off also turns remote access off (`remoteTurnedOff: true`), because remote access is never allowed unencrypted.
- **Updates**: AutoNode updates itself from its git checkout (`/opt/autonode`). `GET` fetches and lists the new commits and the version in the new `package.json`; `POST` refuses if AutoNode's own files were edited on the machine (`409`, with the command to discard them), else runs `git pull --ff-only` and restarts the service shortly after answering. Websites are separate services, so they keep serving during the restart. With `selfUpdateAuto` this happens on a timer.
- **Remote access** can only be turned on while dashboard HTTPS is on (`400`). `publicIp` is looked up with a 4-second cap and cached for 10 minutes.

## Security

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| POST | `/api/password` | `{ current, next }` | `{ ok }` and a new cookie |
| POST | `/api/sessions/revoke` | | `{ ok }`, clears the cookie |
| GET | `/api/dashboard-cert` | | the dashboard certificate (`.crt` download) |
| POST | `/api/dashboard-cert/regenerate` | | the certificate's details |

Changing the password checks the current one (`401`), stores the new hash and **rotates the session secret**, which signs out every other device; this one gets a fresh cookie. "Sign out everywhere" rotates the secret too, including this device. The certificate download lets you install the self-signed dashboard certificate as trusted on your devices (`404` while dashboard HTTPS is off); regenerate it after the machine's address changes.

## Export and import

Moving AutoNode to another machine, or restoring it (`src/backup.js`).

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/backup` | | settings backup, `autonode-backup-<host>-<date>.json` |
| GET | `/api/backup?files=1` | | full backup with website files, `.tar.gz` (streamed) |
| PUT | `/api/backup/upload` | *raw*: a backup file | `{ token, summary }` |
| POST | `/api/backup/upload-complete` | `{ id, total }` | `{ token, summary }` (after [chunked upload](#chunked-uploads)) |
| POST | `/api/backup/restore` | `{ token, settings?: boolean }` | `{ sites, certificates, warnings }` |

**Format.** `{ format: "autonode-backup", formatVersion: 1, autonodeVersion, createdAt, hostname, config, certs: [{ id, cert, key }] }`. The `.tar.gz` holds `autonode-backup.json` and a `sites/` folder with every website's files. Backups never contain the session secret or the password hash.

**How.** Restoring is two steps so nothing changes until you have seen what is inside: uploading validates the file and *stages* it, returning a `token` (valid for a limited time; `410` after) and a `summary` (websites, domains, certificates). `restore` applies it: websites are recreated (name or port clashes are resolved and reported in `warnings`), their files extracted as each website's own user, certificates installed, and with `settings: true` (the default) the global settings applied too.

## Scheduled backups and cleanup

Backups kept on this machine, with an optional copy to another disk.

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/api/backups` | | `{ settings: { enabled, time, keep, copyTo, … }, backups: [{ name, size, at, kind }], running, progress }` |
| PATCH | `/api/backups` | `{ enabled?, time?: "03:00", keep?, copyTo? }` | the settings |
| POST | `/api/backups/run` | | `{ started, id }` |
| POST | `/api/backups/cancel` | | `{ ok }` |
| GET | `/api/backups/:file` | | the stored `.tar.gz` |
| DELETE | `/api/backups/:file` | | `{ ok }` |
| POST | `/api/backups/:file/prepare` | | `{ token, summary }` for `POST /api/backup/restore` |
| GET | `/api/cleanup` | | `{ groups: [{ id, count, size }], count, size, usage }` |
| POST | `/api/cleanup` | | `{ removed, freed, failed }` |

- `time` is `HH:MM`; `keep` is 1 to 30 (default 2); `copyTo` must be an existing absolute folder outside the website folders (a website could read backups inside its own folder). `run` starts a full backup in the background (`409` if one is running); the result shows on the Backups tab and in the activity log. `:file` must be the name of a stored backup.
- **`progress`** is the running backup, or the last one since AutoNode started (`null` if none): `{ id, running, ok, error, cancelled, stepMs, done, total, steps: [{ id, label, short, weight, state, progress? }] }`. The steps are `measure`, `pack` and, with a copy folder, `copy`; `done` and `total` are bytes of the active step, and its `progress` runs from 0 to 1. The size is measured first, so the bar shows real progress.
- **Space check**: before writing anything, the files are measured and the backup's size estimated (from how much the last one shrank). If that plus 200 MB doesn't fit on this disk, or on the copy folder's, the backup stops with a message saying how much is needed and how much is free.
- **`cancel`** stops the running backup and answers once its files are gone (`409` if none is running or it had just finished). It isn't reported as a failure, and a cancelled scheduled backup waits until the next day.
- **Interrupted backups**: a backup can't continue after AutoNode restarts. The next start removes its unfinished files and reports it in `lastError` and the activity log; a scheduled one is then made again. `POST /api/update` answers `409` while a backup runs, and automatic updates wait for it.
- **`prepare`** stages a *copy* of a stored backup (restoring consumes the file it is given), so restoring from the list works like restoring an upload.
- **Cleanup** finds leftovers from interrupted backups, snapshots, restores and uploads and removes them (`409` while a backup runs). The removal is logged.

## Activity log

Everything done through the dashboard and by AutoNode itself (deploys, updates, health restarts, backups), in plain language (`src/activity.js`). Stored as JSON lines, rotated at 5 MB, kept 30 days.

| Method | Path | Body / query | Answer |
| --- | --- | --- | --- |
| GET | `/api/activity?limit=&site=&before=` | `limit` ≤ 500 (default 200) | `{ entries: [{ at, action, detail, site, ok, error, ip, by }], keepDays }`, newest first |
| POST | `/api/activity/prune` | `{ before: ISO date }` | `{ removed }` |

`before` (query) pages backwards; `site` filters to one website. Pruning removes entries before a date that isn't in the future (`400`); entries older than 30 days are removed automatically every hour.

## Public paths on the proxy

The reverse proxy on ports 80/443 (8080/8443 in dev mode) answers these paths itself, on every domain, before routing to a website.

### GET `/.autonode/reach`
- **Auth:** Public. **Answer:** `text/plain`, a random token generated at start-up.
- Used by `GET /api/cloudflare` to prove that a domain reaches this very machine (see [Domains](#domains-and-certificates)). It reveals nothing else.

### POST `/.autonode/login`
- **Auth:** Public. **Body:** the form of the sign-in page (`username`, `password`, `next`, `keep`), at most 16 KB.
- **Answer:** `303` to `next` (only ever a path on the same website) with the visitor cookie; `401` with the page again when the username or password is wrong; `429` after 10 wrong tries (5 minutes) or while many sign-ins are being checked. Any other method, or a website without password protection: `303` to `/`.
- **How:** a visitor who isn't signed in gets the sign-in page (`401`) at whatever address they opened. The cookie (`__Host-autonode_visitor` over HTTPS) is signed, `HttpOnly` and lasts until the browser closes, or 30 days with `keep`. It stops working when the username or password changes. Neither it nor the visitor password reaches the website.
- **Scripts:** `curl -u name:password` still works; only programs, not browsers, are sent `WWW-Authenticate: Basic`.
- **Caching:** everything a protected website answers is marked `Cache-Control: private`, so Cloudflare never keeps a copy for people who haven't signed in.

### POST `/.autonode/deploy/:site`
- **Auth:** the website's webhook secret, as either `X-Hub-Signature-256: sha256=<HMAC-SHA256 of the body>` (a GitHub webhook) or `Authorization: Bearer <secret>` (GitHub Actions, curl). Also answered on the dashboard port.
- **Answer:** `202 { ok, message: "Deploy started" }`; `200 { ok, message: "pong" }` for GitHub's `ping`; `200 { ok, skipped }` for a `push` to another branch; `401` missing/bad signature; `404` unknown site or no GitHub connection (or not `POST`); `413` body over 5 MB; `429` paused.
- **How:** anonymous requests are refused *before* any body is read (this is on the public ports). Secrets are compared in constant time. An address with 20 wrong signatures in 10 minutes is paused for 10 minutes (`Retry-After: 600`; a correct bearer secret still works), and at most 8 bodies are read at once, with a 30-second timeout.
- **Why:** so a push to GitHub (or a passing test run) deploys at once, without the dashboard being reachable from the internet.

```bash
curl -X POST -H "Authorization: Bearer $SECRET" https://blog.example.com/.autonode/deploy/blog
```

## Static files

Any path outside `/api/` and `/.autonode/` on the dashboard port serves the web app from `public/` (`index.html` for `/` and any path without an extension, so `#/…` routes and reloads work). Files are kept in memory, gzipped when larger than 1 KB, and sent with `Cache-Control: no-cache` and an `ETag`, so after a self-update the page is never stale and an unchanged file costs a `304`. Paths that try to leave `public/` are `400`.
