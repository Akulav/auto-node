# Architecture

AutoNode is one Node.js process (`autonode.service`, running as root) that does three jobs:

1. **Dashboard** — a JSON API and a static single-page app on port `7070`, reachable only from private/LAN addresses.
2. **Reverse proxy** — listens on `80` and `443`, picks the website by `Host` header (and TLS certificate by SNI), and forwards to the site's local port.
3. **Supervisor glue** — writes systemd units for websites, runs deploys, keeps DNS updated and checks for updates.

The websites themselves are **separate systemd services**, so they keep serving even while AutoNode restarts or updates.

```
                Internet
                   │
         Cloudflare (proxy, DNS, TLS edge)
                   │  443 (Origin Certificate) / 80
   ┌───────────────▼────────────────────────────┐
   │  autonode.service (root)                    │
   │   ├─ proxy.js   :80/:443  ──► 127.0.0.1:3001 ──► autonode-site-blog.service  (user autonode)
   │   │                        ──► 127.0.0.1:3002 ──► autonode-site-shop.service
   │   ├─ server.js  :7070  ◄── browser on your LAN
   │   ├─ cloudflare.js  (DNS, dynamic DNS, origin certs)
   │   ├─ deploy.js      (git fetch → install → build → restart)
   │   └─ selfupdate.js  (git pull on /opt/autonode)
   └─────────────────────────────────────────────┘
```

## Source layout

| File | Responsibility |
| --- | --- |
| `bin/autonode.js` | CLI entry point (`install`, `serve`, `passwd`, …) |
| `src/config.js` | Paths, defaults, atomic JSON config (`/etc/autonode/config.json`, mode 600) |
| `src/server.js` | HTTP API router, auth gate, CSRF/origin check, static files, startup |
| `src/auth.js` | scrypt password hash, HMAC-signed session cookie, LAN address check |
| `src/stats.js` | CPU/memory/disk/temperature/network sampling every 2 s, 3-minute history, SSE fan-out |
| `src/temperatures.js` | Per-part temperatures (processor, graphics card, mainboard, disks…) from `/sys/class/hwmon` + `/sys/class/thermal`, with each part's safe limit |
| `src/sites.js` | Website CRUD, port allocation, start-command detection, ownership |
| `src/runner.js` | systemd units, status (`systemctl show`), logs (`journalctl`); in-process fallback for dev |
| `src/siteusers.js` | One Linux user per website: names, creating and removing them, handing folders to them |
| `src/firewall.js` | nftables rules so websites can't connect to each other's ports |
| `src/proxy.js` | Reverse proxy with SNI, WebSocket upgrade, HTTPS redirect, deploy-hook path |
| `src/certs.js` | Store/validate certificates, SAN parsing, exact + wildcard matching |
| `src/cloudflare.js` | Cloudflare API: zones, A records, dynamic DNS loop, Origin CA, SSL mode |
| `src/files.js` | Path-confined file operations, unzip, placing finished uploads |
| `src/uploads.js` | Chunked, resumable uploads (idempotent pieces at byte offsets, free-space check, stale cleanup) |
| `src/deploy.js` | Git connect/check/deploy, auto-update loop, webhook verification, workflow generator |
| `src/settings.js` | API routes behind the Settings page, grouped like its tabs: updates, web server, backups, export & import, security, remote access |
| `src/features.js` | API routes for the per-website features below (registered into the router in `server.js`) |
| `src/activity.js` | Activity log (JSONL, rotated at 5 MB, kept 30 days, pruned hourly or up to a chosen date) and plain-language labels for dashboard actions |
| `src/snapshots.js` | Pre-deploy and manual snapshots (`tar`, no `node_modules` or a Rust site's top-level `target/`); restore runs tar as the site user, keeps locked files |
| `src/history.js` | Last 2 deploys per site with logs |
| `src/health.js` | Health-check loop: probe `127.0.0.1:port/path`, restart after N failures, startup grace and cooldown |
| `src/static.js`, `src/serve-files.js` | Recognises plain HTML websites; the file server they run |
| `src/traffic.js` | www handling, redirects, maintenance page, password protection (sign-in page, signed visitor cookie, scrypt + lockout) |
| `src/visitors.js` | Visitor stats: hourly/daily buckets, daily-salted visitor hashes, bot filter |
| `src/dashtls.js` | Self-signed certificate for the dashboard; the dashboard port sniffs the first byte to serve HTTP and HTTPS |
| `src/icons.js` | Finds each website's favicon (files, `index.html` links, then the live site) with byte-level type detection |
| `src/locks.js` | Locked files: patterns that GitHub updates never modify or delete |
| `src/network.js` | Interface info, static IP via `nmcli` or netplan |
| `src/selfupdate.js` | Update AutoNode from its own git checkout |
| `src/backup.js` | Export (JSON manifest or `.tar.gz` with site files) and restore with clash resolution |
| `public/` | The web app, plain ES modules: `ui.js` (shared helpers: `h()`, `api()`, sheets, toasts…), `app.js` (shell, router, pages), `settings.js` (Settings tabs at `#/settings/<tab>`), `site-settings.js` (a website's Settings sections at `#/sites/<name>/settings/<section>`), `app.css`, and `fonts/` (Geist and Geist Mono as woff2, OFL; nothing is loaded from other servers) |

## Websites

Each website has:

- its own Linux user and group, `autonode-<name>` (`src/siteusers.js`; names longer than Linux's 32 characters become `autonode-<first 16>_<6-character hash>`, and site names can't contain `_`): a system user with no password and no login shell, made with the comment `AutoNode website <name>`. AutoNode only uses or deletes accounts with that comment, so it never adopts a user it didn't make.
- a folder: `/var/lib/autonode/sites/<name>`, its DATA_DIR `/var/lib/autonode/sitedata/<name>` and its home `/var/lib/autonode/homes/<name>` (npm and cargo caches, git's `HOME`), all owned by that user, mode `700`. Their parents `sites/`, `sitedata/` and `homes/` are root's, mode `711`: a website can reach its own folder but can't list or open the others.
- a local port (from `3001` up), passed to the app as `PORT`
- `/var/lib/autonode/run/<name>.sh` — `cd` + `exec <start command>` (root-owned, mode 755: the website can run it but not change it; it can't live in `/etc/autonode`, which is root-only)
- `/etc/autonode/env/<name>.env` — `PORT`, `NODE_ENV=production`, `HOST`, `PATH`, `HOME`, `DATA_DIR`, `CARGO_HOME`, `RUSTUP_HOME` and the user's variables
- `/etc/systemd/system/autonode-site-<name>.service` — `User=autonode-<name>`, `Restart=always`, `NoNewPrivileges`, `ProtectSystem=full`, `PrivateTmp`. Units never get `RestrictNamespaces`, `PrivateUsers`, `ProtectProc` or a `SystemCallFilter` that blocks `unshare`/`mount`/`pivot_root`: websites such as Workshop build their own sandboxes with unprivileged user namespaces.

On every start AutoNode runs `prepareSite()` for each website: it creates a missing user and, when a folder isn't owned by it (a website moved over from the shared `autonode` user of versions before 2.2.0, or a folder left owned by root), hands the folder to it (`chown -R -h`) and sets mode `700`. It then rewrites every unit; the changed `User=` restarts the website as its own user. The npm and cargo caches the websites used to share in `/var/lib/autonode/home` are deleted once. Deleting a website stops its service, deletes its folders, kills anything still running as its user and removes the user and group (`userdel`).

A website is **Rust** (`src/rust.js`: a `Cargo.toml` and no `package.json`), **plain HTML** (`src/static.js`: an `index.html` and no server or start command) or **Node.js** (everything else). The dashboard shows which.

The start command is auto-detected unless set:

- **Node.js:** `npm start` if `package.json` has a start script, else `node <main>`, else the first of `server.js`, `index.js`, `app.js`, …
- **Plain HTML:** `node src/serve-files.js <folder>`, a small file server that runs as the website's own user like any other website. The folder is the first with an `index.html`: the main folder, `public`, `dist`, `build`, `www`, `docs` (with a `build` script in `package.json`, the build output comes first and unknown addresses open `index.html`). A start script, or a file such as `server.js` or `app.js`, makes it Node.js instead, unless that file is clearly browser code: the page loads it with `<script src>`, or it uses `document`/`window` and nothing from Node. It works like GitHub Pages (`/about` finds `about.html`, `404.html`), and never serves dot files (`.git`, `.env`; `.well-known` is allowed) or links that lead outside the folder. Every other file in the folder is public.
- **Rust:** `./target/release/<binary>`. The binary is `[package] default-run`, else a `[[bin]]` named like the package, else the first `[[bin]]`, else `[package] name`. `Cargo.toml` is untrusted, so it is read by a small line-based reader (no dependencies) and the name must match `^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$` before it can go into the root-written start script. If no name is found (e.g. a bare workspace) the site refuses to start and asks for a Start command.

Rust is installed once and shared: the `autonode` user owns `/var/lib/autonode/home` (`~/.cargo/bin`, where rustup installs, and `~/.rustup`, the toolchains), and websites can run it but not change it. Every site gets `~/.cargo/bin` on its `PATH`, after Node's own folder, for builds and the running site — so a project with both `package.json` and `Cargo.toml`, or custom commands that call cargo, find it too — with `RUSTUP_HOME` pointing at the shared toolchains and `CARGO_HOME` at its own home, where cargo keeps the crates it downloads. A website can't install toolchains itself, so when a project pins one in `rust-toolchain.toml` (`[toolchain] channel`) or `rust-toolchain`, the deploy installs that channel as the `autonode` user first (only names like `stable`, `nightly-2024-05-01` or `1.79.0`; extra `components` or `targets` there are not installed). Before the install/build steps of a Rust site, or of any site whose start/install/build command calls `cargo`, `rust.ensureToolchain()` makes sure it can be built: as root it installs missing build tools with the package manager (C compiler, `make`, `pkg-config`, OpenSSL headers; apt/dnf/pacman/zypper), and if there is no `cargo` it downloads `rustup-init` for this processor from `static.rust-lang.org`, checks its SHA-256, and runs it as the `autonode` user (`-y --profile minimal --no-modify-path`). A rustup without a working toolchain gets `stable` back. Nothing is installed in dev mode. A missing C compiler or a failed Rust install stops the deploy with a sentence saying what to do; other missing tools are only a warning.

## Deploys

`deploy(name)` runs git, installs and builds as the website's own user:

1. `git init` + `remote add` (first time) — works even if the folder already has files
2. `git fetch --depth 50 origin <branch>`, then the **update safety check** (`planUpdate()`), then `git reset --hard FETCH_HEAD`:
   - Untracked files (made by the website, not in the repo) are untouched by `reset` and never block.
   - A tracked file modified on the server that the new commit deletes is copied aside and restored (it becomes untracked).
   - A tracked file modified on the server that the new commit still has, or an untracked file at a path the new commit adds, is a **conflict** (unless the content is identical or a lock covers it). Conflicts pause the deploy, store `git.blocked`, and stop auto-updates until the user picks `resolve: "keep"` (keep + lock) or `"overwrite"`.
   - Files matched by the site's **locks** (`src/locks.js`: exact paths, `folder/`, globs) are always copied aside and restored.
   - Every kept/overwritten file is first copied to `/var/lib/autonode/rescued/<site>/<timestamp>-kept|overwritten/`.
3. Install: `npm ci` (lockfile) / `npm install`, or pnpm/yarn if their lockfile and binary exist, or the custom command. Rust sites skip it (cargo fetches crates while building).
4. Build: `npm run build` if a build script exists; for Rust `cargo build --release --locked` (without `--locked` when there's no `Cargo.lock`); or the custom command. Before the default cargo build, `rust.forgetOwnCode()` drops the compiled output of the site's own packages (those without a `source` in `Cargo.lock`), so changed files are always compiled whatever their dates; after it, `rust.tidyTarget()` keeps the compiled libraries for the next build. When `target/` is over 5 GB or the disk has under 10 GB free, `rust.trimTarget()` deletes everything in it except the finished programs at the top of `target/release` (the one `Cargo.toml` names, other executables, `.so` files), so the site can restart but the next build starts from scratch. Skipped for a custom build command or a start command that runs cargo; a `target/` that is a link is never touched.
5. Restart the service

Private repositories use a fine-grained token passed through `GIT_CONFIG_*` environment variables (never written to `.git/config` and not visible in `ps`).

Triggers: the dashboard button, the auto-update loop (polls every N minutes), and `POST /.autonode/deploy/<name>` on any public hostname — accepted with a GitHub `X-Hub-Signature-256` HMAC or `Authorization: Bearer <secret>`.

## Security model

- Websites can't use the dashboard or proxy ports, and the proxy never forwards to them: proxied traffic arrives from 127.0.0.1 and would otherwise pass the LAN check below.
- The proxy only believes `CF-Connecting-IP` / `X-Forwarded-*` from Cloudflare's IP ranges or loopback (Tunnel); otherwise it replaces them with the real peer address and drops the other "who is the visitor" headers (`True-Client-IP`, `X-Client-IP`, `X-Forwarded-Port`, `X-Original-URL`, …). Headers named in a client's `Connection` header are hop-by-hop and never forwarded; only `/path` request targets reach websites.
- The proxy keeps connections to websites alive (one pool, idle ones dropped after 4 s, below Node's 5 s server keep-alive) and retries a body-less GET/HEAD/OPTIONS once if a reused connection was closed under it. Host → website lookups come from a table rebuilt only when `config.revision()` changes.
- Root never follows symlinks when copying website files during updates (`plainFile()`, `O_NOFOLLOW`), and `chown -R -h` doesn't either.
- The dashboard rejects any client outside private ranges (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, loopback, IPv6 ULA/link-local) unless **Remote Access** (`dashboard.allowPublic`) is on. Remote access can only be turned on while dashboard HTTPS is on, turning HTTPS off turns it off, and outside clients are refused over plain HTTP even if a hand-edited config says otherwise. Outside visitors get HSTS and `/api/session` tells signed-out strangers neither the hostname nor the version. `sudo autonode remote off` is the escape hatch.
- First-run password creation requires the setup code printed by the installer, and a device on the home network.
- Passwords use scrypt; sessions are HMAC-signed cookies (`HttpOnly`, `SameSite=Strict`) with a random id; signing out adds that id to `auth.revoked` (kept until it would have expired), and changing the password or "Sign out everywhere" rotates the signing secret. Backups never contain the session secret or password hash.
- Mutating requests with a foreign `Origin` (or, without `Origin`, a cross-site `Sec-Fetch-Site`) are rejected; strict CSP (`object-src`/`base-uri 'none'`), `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy`/`-Resource-Policy: same-origin` and a `Permissions-Policy` on all pages.
- The public deploy webhook only reads a body when a signature or bearer secret is present; an address with 20 wrong signatures in 10 minutes is paused for 10 minutes (a correct bearer secret still works), and at most 8 bodies are read at once.
- git always runs as the website's own user with only `https` remotes allowed (`protocol.allow=never`), and a private repository's token is sent as `http.<repo-origin>/.extraHeader`, so an `insteadOf` rule in the website's `.git/config` can't send it to another server.
- Website units add `ProtectHome=read-only`, `ProtectKernel*`, `ProtectControlGroups`, `ProtectClock`, `ProtectHostname`, `RestrictSUIDSGID`, `RestrictRealtime` and `LockPersonality` to `NoNewPrivileges`/`ProtectSystem=full`/`PrivateTmp`.
- Each website is its own Linux user, so the kernel keeps websites apart: no access to each other's folders (mode `700`), no signals, no `/proc/<pid>/environ` or `ptrace` of another website. Commands from the dashboard and deploys (git, install, build, file changes, unzip, snapshot restores) run as that website's user; root only reads, chowns and copies without following links. If a website has no user (it couldn't be created), AutoNode refuses to run its commands rather than fall back to another user.
- Websites can't connect to each other's ports (`src/firewall.js`): the nftables table `inet autonode_sites` has, per website, an output rule for new TCP connections (SYN without ACK) over loopback to its port that accepts only `meta skuid` 0 (the proxy and health checks) or the website's own uid, and rejects the rest with a TCP reset. The table is replaced atomically (`nft -f -`) whenever a website is added, removed or changes port, and at startup. If `nft` is missing AutoNode installs `nftables` once with the package manager; if nftables can't be used (an old kernel, a container without it) AutoNode logs why and carries on, and `GET /api/settings` reports it as `portIsolation`. Not covered: UDP, and local services that aren't websites (a shared database, the dashboard port, which needs a password).
- Login lockouts escalate per address (5 → 1 min, 10 → 15 min, 20+ → 1 h). 30 wrong passwords from the internet within 15 minutes pause *outside* sign-ins for 15 minutes; home-network sign-ins keep working.
- Websites run unprivileged; secrets (`config.json`, keys, env files) are root-only (`0600`).
- File operations resolve real paths and refuse anything outside the site folder. Because the website's own code can change its folder at any time, root opens files with `O_NOFOLLOW`, checks where the opened descriptor really is (`/proc/self/fd`), and writes through a fresh random temp file (`O_EXCL`) that is renamed into place — never through a path the website could have turned into a symlink. Creating folders, renaming and deleting run as the website's user (`mkdir`, `mv -T -n`, `rm -rf`), so swapping a folder for a symlink mid-operation can't reach anything the website couldn't reach itself. A folder listing shows no size or date for a symlink that points outside the website.

## Data reliability

- `config.json` and every state file (deploy history, visitor stats, snapshot metadata, certificates) are written with `writeFileAtomic()`: temp file → `fsync` → rename → `fsync` of the folder, so a crash or power cut leaves the old or the new version, never half a file.
- Before each config save the current file is kept as `config.json.bak`. If `config.json` can't be parsed at startup, AutoNode restores the `.bak`, keeps the damaged file as `config.json.damaged-<time>`, and logs it.
- `config.update()` is all-or-nothing: if the change throws or the disk is full, the in-memory settings are rolled back too.
- Damaged visitor-stat files are set aside instead of being overwritten; deleting a website also clears its in-memory stats, health state, icon and disk-usage caches.
- Edited and uploaded website files are replaced atomically and keep their permissions.

## Dev mode

`autonode dev` (or any non-Linux OS) uses `./.dev/` for config and data, an in-process supervisor instead of systemd, ports 8080/8443 for the proxy, skips the setup code and simulates network changes. Nothing on the host system is modified.
