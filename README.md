<div align="center">

<img src="public/favicon.svg" width="128" height="128" alt="AutoNode logo">

# AutoNode

**Host Node.js and Rust websites on your own Linux server from a friendly dashboard, made by Akulav**

[![Version](https://img.shields.io/github/package-json/v/Akulav/auto-node?style=for-the-badge&label=version&color=3a8dff)](CHANGELOG.md)
[![Commits](https://img.shields.io/github/last-commit/Akulav/auto-node/main?style=for-the-badge&label=updated)](https://github.com/Akulav/auto-node/commits/main)
[![Build](https://img.shields.io/github/actions/workflow/status/Akulav/auto-node/ci.yml?branch=main&style=for-the-badge&label=build)](https://github.com/Akulav/auto-node/actions/workflows/ci.yml)

![Platform](https://img.shields.io/badge/platform-linux-5fb3a1?style=flat-square)
![Node](https://img.shields.io/badge/node-%E2%89%A5%2018.17-5fb3a1?style=flat-square)
![License](https://img.shields.io/badge/license-source--available-5c6270?style=flat-square)

[Features](#-features) · [Getting started](#-getting-started) · [CLI](#%EF%B8%8F-cli) · [Configuration](#%EF%B8%8F-configuration) · [Upgrading](#-upgrading) · [Backups](#-data-and-backups) · [Security](#-security) · [Docs](#-documentation)

### [⬇ Download the latest release](https://github.com/Akulav/auto-node/releases/latest)

<sub>Every version is a <a href="https://github.com/Akulav/auto-node/releases">GitHub Release</a> with its source archives (.zip, .tar.gz) and their SHA-256 checksums. Servers update themselves from <code>main</code>.</sub>

</div>

---

Your websites, your server: domains, HTTPS, GitHub deploys, files, logs and live system stats from a dashboard on your home network, with all the technical stuff hidden away. Plain Node.js, zero dependencies.

## ✨ Features

| | |
| --- | --- |
| **Live overview** | CPU, memory, free disk space and temperature in real time, side by side with history charts, plus network speed and uptime. The temperature card leads with the processor and turns orange or red as a part nears its safe limit. |
| **Websites** | Create a site from a starter page, a GitHub repo or your own files. Start, stop and restart with one click. Each site runs as its own system service and survives reboots. |
| **Node.js, Rust and plain HTML** | AutoNode sees what kind of website it is. Plain HTML (an `index.html`, like on GitHub Pages): served as it is, nothing to set up. Node.js: `npm`/`pnpm`/`yarn` install, `npm run build`, `npm start`. Rust (a `Cargo.toml`): `cargo build --release`, then the program from `target/release/`. After each build only the finished program is kept: cargo's build leftovers (often gigabytes) are deleted, so every build starts fresh. Your own start, install and build commands always win. |
| **Files** | Browse, upload (files, whole folders or a .zip), edit, rename, download and delete — right in the browser. |
| **Logs** | Everything your site prints, streamed live. |
| **Domains** | Step-by-step Cloudflare setup. Paste an API token and AutoNode creates DNS records, keeps them pointed at your home IP (dynamic DNS) and connects subdomains like `blog.akulav.com`. |
| **Many domains, one PC** | Host as many domains as you like side by side — `akulav.com`, `another-site.dev`, `shop.example.org` — each website can have several domains and subdomains, and every domain gets its own certificate. |
| **HTTPS** | Paste a Cloudflare Origin Certificate, or let AutoNode create one automatically. Built-in reverse proxy with SNI, WebSockets and HTTP → HTTPS redirects. |
| **GitHub deploys** | Connect a repo (public or private), check for new commits, deploy with one click, auto-update on a schedule, or deploy instantly via webhook or a ready-made GitHub Actions workflow. |
| **Safe updates** | Updates never silently overwrite data your website saved. Files your site creates are always kept; if an update would replace a file the site changed, it pauses and asks. Lock files, folders or patterns (`db.sqlite`, `data/`, `*.sqlite`) so updates never touch them. |
| **Data folder** | Every website gets a `DATA_DIR` environment variable (`process.env.DATA_DIR`, `std::env::var("DATA_DIR")`), a folder for databases and uploads that deploys, rollbacks and cleanups never touch. Browse it in the Files tab; it's included in full backups. |
| **Rollback** | A snapshot before every GitHub deploy, with one-click **Roll back** on each website's Snapshots tab. The last deploy's full log is one click away on the Deploys tab. |
| **Health checks & limits** | AutoNode pings each site and restarts it if it stops answering, even when the process still looks alive. Optional memory cap per site so one leaking app can't slow the others. |
| **Visitor stats** | Visitors, requests, errors, bandwidth and top pages per site, counted by the proxy. No cookies, no tracking scripts, no IP addresses stored; bots counted separately. |
| **Traffic rules** | `www` ↔ apex handling, custom redirects (`/old` → `/new`, `/blog/*` → `/news/*`), maintenance mode with a "Back soon" page, and password protection for staging or private sites. |
| **Disk usage** | See how much each site uses (code, packages or Rust build files, git, data, snapshots) and clean or reinstall `node_modules` — or clean and rebuild a Rust site's `target/` — in one click. |
| **Automatic backups** | Nightly full backups, keeping the last one or two, optionally copied to another disk or network share. Download or restore any of them from Settings. |
| **Activity log** | Who did what, and when: dashboard changes, deploys, health-check restarts, backups and sign-ins (including failed ones). |
| **Network** | See your IP, router and DNS. Switch to a fixed (static) IP from the dashboard — NetworkManager and netplan supported. |
| **Backup & restore** | Export all settings (websites, domains, env vars, certificates, Cloudflare) as one `.json`, or everything including website files as a `.tar.gz`. Import on any machine to restore or migrate — with a preview before anything changes. |
| **Self-updating** | AutoNode checks its own repository and updates itself (optionally automatically). |
| **Safe by default** | Password-protected dashboard that only your home network can reach (optional remote access over HTTPS), with optional HTTPS on the same port. Every website runs as its own unprivileged Linux user with systemd hardening, so one website can't read, change, signal or connect to another. |

## 📋 Requirements

- A Linux machine with systemd (Ubuntu, Debian, Raspberry Pi OS, Fedora, Arch…)
- Node.js 18.17 or newer (the installer adds Node 22 if missing)
- `git`, `unzip`, `openssl` (installed automatically)
- For Rust websites: nothing to do. The first deploy installs Rust (rustup, once, shared read-only by all websites) and the build tools it needs
  (a system-wide `cargo` in `/usr/bin` works too)
- Optional: a domain on [Cloudflare](https://dash.cloudflare.com) — e.g. one bought through Cloudflare Registrar

## 🚀 Getting started

```bash
curl -fsSL https://raw.githubusercontent.com/Akulav/auto-node/main/install.sh | sudo bash
```

The installer prints the dashboard address (for example `http://192.168.1.50:7070`) and a one-time **setup code**. Open the address from any device on your home network, enter the code and choose a password. Lost the code? Run `sudo autonode setup-code`.

Prefer to install by hand:

```bash
sudo git clone https://github.com/Akulav/auto-node.git /opt/autonode
sudo node /opt/autonode/bin/autonode.js install
```

Want to try the dashboard first, on any OS, without root? Dev mode keeps everything in a local `.dev/` folder and simulates network changes:

```bash
npm run dev     # then open http://localhost:7070
```

Run the checks (what CI runs):

```bash
npm run lint    # every .js file parses
npm test        # the test suite, in temporary folders
sudo env "PATH=$PATH" AUTONODE_ROOT_TESTS=1 node --test test/linux-root.test.js   # Linux only: per-website users and port rules, as root
```

### Putting a website on your domain

1. **Domains** → follow the five steps (connect Cloudflare, forward ports 80/443 or use a Cloudflare Tunnel, create the HTTPS certificate, set SSL to *Full (strict)*).
2. **Websites** → **New Website** → pick *Starter page*, *From GitHub* or *Upload my own files*.
3. Open the website → **Domains** → add `akulav.com` or `blog.akulav.com`. Done.

Have more domains? With an API token that covers *All zones*, the Domains page lists every one — create a certificate for each, then attach them to whichever websites you like. One computer can serve any number of domains.

Your app only needs to listen on `process.env.PORT`.

## ⌨️ CLI

| Command | What it does |
| --- | --- |
| `sudo autonode install` | Install or repair the system service |
| `sudo autonode uninstall` | Remove the service (websites keep running, files are kept) |
| `autonode status` | Service status and dashboard address |
| `sudo autonode setup-code` | Show the first-run setup code |
| `sudo autonode passwd` | Change the dashboard password |
| `sudo autonode update` | Update AutoNode now |
| `sudo autonode export [file] [--with-files]` | Back up settings (and website files with `--with-files`) |
| `sudo autonode import <file> [--keep-settings]` | Restore a backup from the CLI or the dashboard |
| `sudo autonode https on\|off` | Turn HTTPS for the dashboard on or off (use `off` if a browser locks you out) |
| `sudo autonode remote on\|off` | Allow opening the dashboard from outside your home network (needs HTTPS) |
| `autonode logs` | Follow AutoNode's own logs |
| `autonode dev` | Run the dashboard locally in dev mode |

## ⚙️ Configuration

Most settings live in the dashboard. A few can be set with environment variables (for example in `/etc/systemd/system/autonode.service`):

| Variable | Default | Description |
| --- | --- | --- |
| `AUTONODE_CONFIG_DIR` | `/etc/autonode` | Settings, certificates and per-site environment files |
| `AUTONODE_DATA_DIR` | `/var/lib/autonode` | Website files, their DATA_DIRs and home folders, and the shared Rust toolchain |
| `AUTONODE_DEV` | — | `1` runs in dev mode (local folders, no systemd, simulated network) |
| `AUTONODE_REPO` | `https://github.com/Akulav/auto-node.git` | Installer: where to download AutoNode from |
| `AUTONODE_DIR` | `/opt/autonode` | Installer: where to install AutoNode |

Ports (dashboard `7070`, HTTP `80`, HTTPS `443`) can be changed in `/etc/autonode/config.json`; restart with `sudo systemctl restart autonode`.

### Remote access

The dashboard only answers your home network (and VPNs like Tailscale) by default. To open it from anywhere, turn on **Settings → Security → Secure dashboard (HTTPS)**, then **Settings → Remote Access**, and forward port `7070` (TCP) on your router to the server. Outside visitors are only ever served over HTTPS, wrong passwords lock an address for longer each time, and a burst of wrong passwords from the internet pauses outside sign-ins while home sign-ins keep working. Turn it off from the dashboard or with `sudo autonode remote off`.

## 🔄 Upgrading

AutoNode updates itself from GitHub. Your websites keep running during the update.

1. Open **Settings** → **General** → **Check for Updates**.
2. Click **Update Now**, or turn on **Install updates automatically** (checks daily).
3. From a terminal you can also run `sudo autonode update`.

See [CHANGELOG.md](CHANGELOG.md) for what changed in each version.

## 💾 Data and backups

Everything AutoNode stores lives in two folders:

```
/etc/autonode/
  config.json       settings, websites, password hash, Cloudflare token (root-only)
  certs/            HTTPS certificates and private keys
  env/              environment variables for each website
/var/lib/autonode/
  sites/<name>/     each website's files
  sitedata/<name>/  each website's DATA_DIR (databases, uploads)
  snapshots/        rollback copies, newest 2 per site (root only)
  history/          deploy history and logs (root only)
  backups/          automatic and manual full backups (root only)
  visitors/         visitor stats per site (root only, no IP addresses)
  activity.log      activity log (root only)
  homes/<name>/     each website's home folder (npm and cargo caches)
  run/              generated start scripts
  home/             the shared Rust toolchain (~/.cargo/bin, ~/.rustup), if installed
/etc/systemd/system/autonode-site-<name>.service   one service per website
```

The easy way to back up is **Settings → Backup & Restore**:

- **Settings only** (`.json`): websites, domains, environment variables, certificates with private keys, Cloudflare token and preferences.
- **Everything** (`.tar.gz`): the above plus every website's files (`node_modules` and Rust `target/` folders are skipped, and reinstalled or rebuilt on restore).

Import shows what's inside before applying. Websites with the same name are replaced, others are kept, and the dashboard password of the machine you restore onto stays the same. Port or domain clashes are resolved automatically and reported.

From a terminal — for example to move to a new server:

```bash
sudo autonode export ~/autonode.tar.gz --with-files    # old machine
sudo autonode import ~/autonode.tar.gz                 # new machine (after installing AutoNode)
```

Backups contain private keys and tokens (never the dashboard password or its session secret); store them somewhere private.

## 🔒 Security

AutoNode runs as root, so it is careful about what reaches it:

- The dashboard answers only your home network unless you turn on **Remote Access** (HTTPS only). Sign-ins are rate-limited, sessions are signed cookies that end for good when you sign out, and every change must come from the dashboard page itself (no cross-site requests).
- Every website runs as its own Linux user (`autonode-<name>`, no password, no login shell) in a locked-down systemd service. Its folder, its DATA_DIR and its home folder belong to that user and nobody else can open them, so a hacked website can't read, change or signal another website, or read its environment. Root never follows a symlink a website could plant, and git, builds, unzip and snapshot restores run as the website's own user.
- Websites can't connect to each other's ports: an nftables rule lets only AutoNode and the website itself reach a website's local port. AutoNode installs `nft` once if it's missing; if the system doesn't allow nftables, everything else still works and the log says why.
- The public proxy believes visitor-address headers only from Cloudflare or a local tunnel, and the deploy webhook needs a signature or secret (wrong guesses get an address paused).

**Known limits:** websites still share the server: they can see that other websites' processes exist, use localhost services such as a database you run for all of them, and use up memory or CPU (set a memory limit per website). Port separation covers TCP to the websites' own ports, not UDP or other local services. All websites run the same Rust toolchain (read-only to them). The full list of protections is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#security-model).

## 📚 Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the pieces fit together — services, proxy, deploys, security model
- [docs/API.md](docs/API.md): the full HTTP API reference, every route with its input, answer and errors, and what it does, how and why, plus the deploy webhook
- [docs/RELEASING.md](docs/RELEASING.md): versions, the changelog, and how a tag becomes a GitHub Release with checksums
- [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md): the full Cloudflare walkthrough, with troubleshooting
- [CLAUDE.md](CLAUDE.md): notes for AI coding assistants working on this repo
- [CHANGELOG.md](CHANGELOG.md): release history

## 🛠️ Tech stack

- **Backend:** Node.js (≥ 18.17) standard library only — `http`/`https` reverse proxy with SNI, systemd for process supervision, journald for logs, Cloudflare API via `fetch`.
- **Frontend:** a single-page app in plain JavaScript and CSS — no framework, no build step. Light and dark mode, works on phones.

## 🙏 Credits

- [Geist and Geist Mono](https://github.com/vercel/geist-font) by the Geist Project Authors, bundled in `public/fonts/` under the [SIL Open Font License 1.1](public/fonts/OFL.txt)

---

<div align="center">

**Made with ❤️ by [Akulav](https://github.com/Akulav)**

<sub>© 2026 Akulav. Source-available under the <a href="LICENSE">Akulav Source-Available License</a>.</sub>

</div>
