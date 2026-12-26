# Changelog

All notable changes to AutoNode are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [2.6.1] - 2026-12-27

### Fixed

- Without systemd (and in dev mode), stopping a website could leave its program running and its port taken. Everything the website started is now stopped.

## [2.6.0] - 2026-12-27

### Added

- **Plain HTML websites just work.** A project with an `index.html` and no server (what GitHub Pages hosts) is now served by AutoNode directly, with no `package.json` or start command. It works like GitHub Pages: `/about` opens `about.html` and `404.html` is the "not found" page. Hidden files such as `.git` and `.env` are never served.

### Fixed

- Browser scripts named `app.js`, `index.js` or `main.js` are no longer started with Node when they belong to a page.
- A website with nothing to start now says so, instead of failing with npm errors every few seconds.

## [2.5.0] - 2026-12-26

### Changed

- **Password-protected websites now show a proper sign-in page** instead of the browser's grey pop-up, in light and dark, with "Keep me signed in for 30 days". Visitors land on the page they opened, and changing the username or password signs everyone out. `curl -u` and other scripts work as before.
- Password-protected websites tell Cloudflare not to keep copies of their files, so nothing is served to people who haven't signed in.

### Fixed

- WebSocket connections no longer lose the website's own `Authorization` header.

## [2.4.1] - 2026-12-26

### Fixed

- Cancelling a backup at the very moment its file was being opened could leave a hidden, unfinished file behind. AutoNode now waits until the file is closed before removing it.

## [2.4.0] - 2026-12-26

### Added

- **Cancel a backup in progress** from its progress bar (Settings → Backups). The unfinished file is removed and your other backups stay.

## [2.3.1] - 2026-12-26

### Changed

- Backups are compressed on two processor cores instead of one, so they finish sooner. The files open the same way as before.

### Fixed

- **Updating during a backup** no longer leaves a hidden, half-finished file behind. AutoNode waits for the backup before it updates; if it is restarted some other way, it removes the unfinished file on the next start and says so on the Backups tab. This also clears one left by an older version.
- The message about changed AutoNode files no longer cuts the first letter off a file name.

## [2.3.0] - 2026-12-26

### Added

- **Backups show a progress bar** (Settings → Backups): how much has been saved out of the total, with the copy to another folder as its own step. It also appears for a scheduled backup that is already running.
- **Choose how many backups to keep**, from 1 to 30 (Settings → Backups). It was fixed at 2.
- **Backups check for free space first**: AutoNode estimates how much the backup needs and, if it won't fit, says how much is needed and how much is free instead of filling the disk.

### Fixed

- Copying a big backup to another folder no longer freezes the dashboard and websites, and an interrupted copy no longer looks like a finished one.

## [2.2.6] - 2026-12-26

### Removed

- A website's **Domains & Access** tab no longer suggests domains to add.

## [2.2.5] - 2026-12-26

### Changed

- The tab bar on a website's page and in Settings is slightly smaller.

## [2.2.4] - 2026-12-26

### Changed

- Text across the dashboard is very slightly smaller.

### Fixed

- On phones, a website's name and address are no longer hidden behind its Visit, Preview and Start buttons.
- Overview: the values under "This computer" stay inside the card in narrower windows; a long one ends in "…".

## [2.2.3] - 2026-12-22

### Changed

- **Rust websites build much faster after the first time.** The compiled libraries stay on the server between deploys (often 1–2 GB per website), so an update compiles only the website's own code. They are removed when they pass 5 GB or the disk has less than 10 GB free. **Clean & Rebuild** still starts from scratch.
- A website's last deploy is one small line. Its commit message and the list of new changes on GitHub are no longer shown; **Update Now** still says how many there are. A failed deploy keeps its full message.

## [2.2.2] - 2026-12-22

### Changed

- An available update shows only its version and the **Update Now** button, no longer the list of commits.

### Fixed

- **Domains** and a website's **Domains & Access** open at once. They used to wait for checks over the internet (public address, Cloudflare, whether your domains open), which could take many seconds. Those now fill in when they arrive, and the last results are shown meanwhile.
- Connecting another Cloudflare account no longer shows the previous account's domains for up to a minute.

## [2.2.1] - 2026-12-21

Documentation and release tooling only: nothing changes on the server.

### Changed

- Releases follow the convention shared by every Akulav web app ([docs/RELEASING.md](docs/RELEASING.md)): pushing `vX.Y.Z` reruns the CI checks, verifies the tag matches the version file, takes the notes from this changelog and publishes GitHub's source archives (.zip, .tar.gz) with `auto-node-X.Y.Z-SHA256SUMS.txt`. `.github/scripts/version.sh` does the version and notes checks, the same file in every repository.
- CI (`ci.yml`) has the same two jobs everywhere: **Version** (the version file and this changelog agree) and **Checks** (lint, unit tests, ShellCheck on the installer and a dashboard boot in dev mode). The root integration tests need a real Linux server with systemd and nftables, so they run locally before a release instead of on GitHub, where they failed for reasons of the runner.
- [docs/API.md](docs/API.md) covers every dashboard route: what it does, how and why, including the routes for rescued files, file sizes and `/.autonode/reach` that were missing, and the real limits (two snapshots, two deploys of history, two backups).
- README in the shared layout (version, last update and build badges, download link, documentation list).

## [2.2.0] - 2026-12-19

Every website now runs as its own Linux user, so a hacked or misbehaving website can't read, change, signal or connect to another one. Existing websites move over by themselves when AutoNode updates: nothing to do on the server.

### Security

- **One Linux user per website.** Each website runs, deploys and builds as `autonode-<name>` (a system user with no password or login shell) instead of the shared `autonode` user. Its folder, its DATA_DIR and a new home folder of its own (`/var/lib/autonode/homes/<name>`, for npm's and cargo's caches) belong to it alone (mode 700); `sites/`, `sitedata/` and `homes/` only let each website through to its own folder. Websites can no longer read each other's files, `.env` values or process environments, or send each other signals. Git, installs, builds, file changes from the dashboard, unzip and snapshot restores run as the website's own user.
- **Websites can't connect to each other's ports.** An nftables rule lets only AutoNode (the proxy, health checks) and the website itself open a connection to a website's local port. AutoNode installs `nftables` once if it's missing. Where nftables can't be used, everything else works as before, the log says why, and `GET /api/settings` reports it as `portIsolation`.
- On Linux without systemd, websites now run as their own user too (they used to run as root).
- The npm and cargo caches all websites shared are deleted once: any website could have changed them.

### Changed

- On start, AutoNode creates the missing users, hands each website its folders and restarts it as its own user. Deleting a website removes its user, group and home folder.
- Rust is still installed once and shared, owned by the `autonode` user; websites run it read-only. A project that pins a toolchain in `rust-toolchain.toml` or `rust-toolchain` gets that toolchain installed during the deploy (websites can't install it themselves any more).
- Website services still allow unprivileged user namespaces and mounts, so websites that build their own sandboxes (like Workshop) keep working.

- Rust websites no longer fill the disk: after each successful build, everything cargo left in `target/` is deleted except the finished program (and other programs and `.so` files at the top of `target/release`), so the website can still restart. The deploy log says how much space came back. Each build now starts from scratch, so it takes as long as the first one. Not done for a custom build command or a start command that runs cargo.
- The deploy progress card is compact (two short rows: step, status, checklist and percentage, then the bar), so a website's Overview still fits on a 1366×768 screen without scrolling while a deploy runs. On phones the checklist moves to its own line.
- The checklist uses one-word step names (Download, Check, Build…; the full name is on hover) and never spills out of the card: a GitHub deploy's eight steps used to push past the right edge.

## [2.1.0] - 2026-12-13

### Changed

- Deploys, updates from GitHub, Install & Rebuild, Clean & Reinstall, snapshot roll backs and AutoNode's own update show a **progress bar** instead of a scrolling console: the step it is on, a percentage, a checklist of steps (Downloading → Checking → Snapshot → Applying → Installing → Building → Restarting) and one quiet line of what is happening. The **Logs** tab is the only console left.
- A failed deploy names the step that stopped it, shows the last line the command printed (usually the real reason) and has **Copy Details** for the full output. The repository card's **View Log** is now **Copy Details** too.
- Clean & Reinstall and roll backs from the Snapshots tab now show their progress (before, they only showed a toast).
- The dashboard no longer downloads a deploy's full log: the site page and the Deploys tab get the steps only (`GET /api/sites/:name/deploy?after=N` still returns log lines).

### Fixed

- The Storage card's title no longer overlaps the total on narrow cards.

## [2.0.0] - 2026-12-12

A release focused on safety, reliability and resource use, plus one consistent look for section bars. Scheduled tasks (removed in 1.12.0) and the deploy history list (1.12.1) are gone for good; servers updating from 1.11 or earlier delete the old task data on first start.

### Security

- Creating folders, renaming and deleting in the Files tab run as the website's own user, so a website that swaps a folder for a symlink at the right moment can no longer make AutoNode (root) delete or move files outside it.
- A folder listing no longer shows the size or date of a file a symlink points to outside the website.
- Site passwords: at most 4 password checks run at once, so a flood of guesses from the internet can't use up the CPU or slow down file access. Wrong guesses are forgotten after 30 minutes.
- Deploy webhooks: a sender that is slow to send its body is cut off after 30 seconds instead of holding one of the 8 webhook slots indefinitely.
- Backups are refused if their GitHub branch or address could be read by git as an option.
- A setup-code guess with non-ASCII letters is now simply wrong instead of causing a server error.

### Changed

- **Website tabs** use the same full-width bar of equal, centered buttons as Settings. A label longer than its share widens only its own button; on phones the bar scrolls sideways and opens with the current tab in view.
- Folder listings, and the Storage scan in Settings, read the disk without blocking the server (the same process serves every website).
- Build and install commands keep at most a few MB of their output in memory (everything still streams to the deploy log), and a progress bar that never ends its line is capped at 16 KB.
- The certificate for each domain is looked up once and remembered until the certificates change, instead of on every request.
- A request that is cut off while its body is being read now ends cleanly instead of waiting forever.

### Removed

- Unused code: the blocking folder-size walk, four unused icons and two unused styles.

## [1.12.2] - 2026-12-12

### Changed

- **Overview:** Health and This computer are the same kind of list, with their top and bottom edges level.
- **Settings:** the section buttons are one full-width bar in the same style as the app's other switches, with equal-width buttons and centered labels. On phones the bar scrolls sideways.
## [1.12.1] - 2026-12-12

### Removed

- The Deploy history list on the Deploys tab. Snapshots already cover going back to an earlier version (Snapshots tab → Roll Back).

### Changed

- The "Last deploy succeeded / failed" line on the repository card has a **View Log** button that opens that deploy's full log. It appears from the next deploy on.
## [1.12.0] - 2026-12-11

### Removed

- **Scheduled tasks.** The Tasks tab, its API routes and the scheduler are gone. On the first start after updating, saved task output and task settings are deleted; past entries in the Activity log stay.
- The Websites list on Overview. Websites have their own page.

### Changed

- **New Snapshots tab** for each website: Snapshots and Rescued files side by side. Deploys keeps the deploy history (Undo still works), Locked files and Disconnect.
- **Files:** the list is only as tall as its files, and scrolls only when longer than the window. Files can be dropped anywhere on the tab.
- On phones, the Overview stat cards are about a third shorter, and every file row's buttons fit on screen.
## [1.11.3] - 2026-12-11

### Changed

- **Deploys tab rearranged into full-width rows and matched pairs:**
  - The repository card also holds the automatic-update settings.
  - Deploy history runs the full width. Its detail line no longer repeats itself, and a failed deploy shows its error on its own line.
  - Snapshots and Rescued files sit side by side.
  - Locked files runs the full width, so the shortcuts fit on one line.
  - Disconnect GitHub is a settings row at the bottom.
  - The connect form puts Repository, Branch and Access token in one row.
- **Tasks:** each task shows its name and last result, when it runs, and its command on three lines. The buttons are in the same place on every row, the switch sits at the right edge, and on phones the buttons move to a second line.

### Fixed

- Icon-only buttons in lists (edit, delete) are square again; since 1.11.0 they were stretched to the width of text buttons.
- The paused-update message now points to the Deploys tab (it said "GitHub tab").

## [1.11.2] - 2026-12-11

### Changed

- **Cards are arranged to fit instead of being stretched.** Pages now pair cards of similar size in rows, so no card is padded out with empty space:
  - **Website → Overview:** Right now and Details side by side, then Addresses and a new **Build & packages** card (Install & Rebuild, Reinstall Packages, Delete node_modules, moved out of Details and Storage). Storage fills the right column.
  - **Website → Domains & Access:** Domains and Redirects (both a list with an add box) share the first row, www address and Maintenance mode the second, and Password protection runs across the bottom. The on/off switches sit in the card titles.
  - **Overview:** Websites runs the full width; Health and This computer sit side by side below it.
  - **Network:** the current address and the router details are two halves of one card.
  - **Settings → Remote Access:** "How to reach it" and "Safer alternative" are stacked.

## [1.11.1] - 2026-12-11

### Changed

- **Tidier website pages:** on the Overview the three columns end on one line, with Install & Rebuild and the Storage clean-up buttons at the bottom of their cards, and card titles share one height. In Files the folder name lines up with the list. Logs' Clear button has an icon like Copy. The Visitors hourly chart is titled "Requests per hour" (what it shows) with "Last 24 hours" beside it, like the daily chart. In Settings, Add Variable and Test Now match the size of the buttons beside them.

## [1.11.0] - 2026-12-11

### Added

- **Folder sizes in Files:** each folder shows its total size, counted in the background and cached.

### Changed

- **Domains shows when your home address is already fixed:** "This computer at home" shows a "Fixed" badge instead of "Make it permanent →" once the address is set on the Network page.
- **Deploy history, snapshots and backups keep the last 2** (manual and scheduled backups alike). The "Keep N" pickers in Settings are now plain text.
- **Tidier layout:** headings side by side line up, tab rows start at the page edge, buttons next to text boxes match their height, buttons at the end of list rows share a width, and health badges are the same width. The Domains page gets a "Connections" heading; the website Storage card keeps sizes on one line and stacks its clean-up buttons.
- Removed the "Here's how <host> is doing" line from the Overview.

### Fixed

- The website "Short name" field in New Website now checks its format in the browser (its pattern was rejected as invalid).
- "Sign Out All" works when you click its icon.

## [1.10.0] - 2026-11-29

### Security

- **Backups no longer contain the dashboard's session secret or password hash.** Anyone holding an exported or scheduled backup file could use the secret to sign in to the dashboard without the password. Restoring never needed them. (Backups still hold Cloudflare and GitHub tokens and certificate keys: keep them private.)
- **Signing out ends that session for good.** A copied session cookie stops working too, not just the one in your browser. "Sign out everywhere" still signs out every device.
- **The deploy webhook pauses addresses that keep sending wrong signatures** (20 in 10 minutes → 10 minutes), and reads at most 8 request bodies at once. A correct deploy secret still works during a pause.
- **GitHub tokens only go to the repository's own server.** A rule planted in a website's `.git/config` can no longer redirect the token elsewhere, and git may only use https remotes. The "check access" step when connecting a repository now runs as the website user, like every other git command, instead of root.
- **The public proxy drops more spoofable "who is the visitor" headers** (`X-Forwarded-Port`, `X-Client-IP`, `X-Original-URL`, `True-Client-IP` and similar) from visitors that don't come through Cloudflare or a local tunnel, removes headers a client lists in its `Connection` header, and refuses absolute-URL request targets (`GET http://other/…`) instead of passing them to websites.
- **Website services are more locked down:** `ProtectHome=read-only`, `ProtectKernelTunables/Modules/Logs`, `ProtectControlGroups`, `ProtectClock`, `ProtectHostname`, `RestrictSUIDSGID`, `RestrictRealtime` and `LockPersonality` are added to every website's systemd unit (each website restarts once after updating, as with any unit change).
- **Imported backups can't bring set-uid files or odd permissions** (`--no-same-permissions`), and every `tar` call reads or writes its archive through a pipe instead of a file name.
- Stricter dashboard headers: `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Permissions-Policy`, and `object-src`/`base-uri`/`form-action` in the Content Security Policy. The proxy's own pages send `nosniff` and a no-script CSP.

### Changed

- **Faster proxy:** kept-alive connections to websites (with a safe retry when a website closes an idle one), and a host table rebuilt only when settings change instead of scanning every website per request. ~6 % more requests per second on Node 26; more on Node 18, which otherwise opens a new connection per request.
- **Less work when nobody is looking:** an open dashboard tab in the background stops live updates after 30 seconds and resumes when shown; the deploy log is fetched incrementally (a 300-line build: 3.3 KB → 0.2 KB per poll); CPU usage is read from `/proc/stat` and the core count/model only once.
- **Activity log reads only what it shows:** the newest entries are read from the end of the file (7.5 MB log: 4.2 ms → 0.5 ms), and the hourly clean-up checks the first line before reading everything (12 ms → 0.3 ms when there is nothing to remove).
- **The proxy's own pages** (nothing connected, starting up, back soon, password required) use the dashboard's colours and card style, in light and dark mode.
- **Keyboard focus is clearly visible** (the focus ring was a 10 % tint of the accent colour).
- **Deploy history keeps the last 3 deploys** per website (was 50). Older logs are removed on the next deploy.

### Fixed

- **Opening a website while it deploys shows the progress again.** The log box stayed on "Working…" with no output, because it gave up before it was on screen.
- **Rolling back to the oldest snapshot no longer empties the website.** The safety snapshot taken before a rollback could prune the very snapshot being restored, after the website folder had already been cleared.
- Two rollbacks of the same website can no longer run at the same time.

## [1.9.1] - 2026-11-27

### Fixed

- **Websites whose page sits one folder down now show their icon.** AutoNode also looks in folders such as `master/public/` or `apps/web/` (projects that hold several programs, like FleetView), and when a running website has no `/favicon.ico` it follows the icon its home page links to.

## [1.9.0] - 2026-11-21

### Changed

- **A fresher dashboard look.** The Geist typeface (bundled with AutoNode, no outside font service), colours taken from the app icon, a soft background glow, gradient primary buttons and calmer sidebar highlighting, in light and dark mode. Animations turn off when your system asks for reduced motion.
- README in the same layout as Akulav's other projects.

### Security

- **Imported backups are checked like dashboard input.** Domains, environment variable names and one-line start, install and build commands in a backup file are now validated before anything is restored.
- **A repository's `package.json` "main" can no longer smuggle shell syntax into the start script.** It is quoted, so `$(…)` or backticks in it are never run.

### Removed

- The clean-up of start scripts left in `/etc/autonode/run/` by version 1.0.0 and older. Updating from those versions still works; the old, unused script files simply stay behind (delete `/etc/autonode/run/` by hand if you like).
- Unused internal helpers.

## [1.8.4] - 2026-11-20

### Changed

- README: the same footer as Akulav's other projects.

## [1.8.3] - 2026-11-13

### Added

- **AutoNode's own icons, the same set AkulavBox serves:** `favicon.ico` (16, 32, 48 px) beside the SVG, `apple-touch-icon.png` for phones' home screens and `icon-512.png` for installing the dashboard as an app, all listed in the web manifest. `node scripts/icons.js` redraws them from the SVG's design (no dependencies).

## [1.8.2] - 2026-11-13

### Fixed

- **A website's icon no longer stays missing until you reload the dashboard.** If the icon couldn't be found when the page first asked (the site was still starting, or its files changed after an update), the tile kept showing the letter for as long as the dashboard stayed open. It now asks again after 30 seconds and shows the icon as soon as it is there.

## [1.8.1] - 2026-11-12

### Fixed

- **Website icons for apps that keep their page in `frontend/`** (like AkulavBox) now show on the dashboard tiles. AutoNode also looks in `client/`, `web/` and `www/`, and an icon it couldn't fetch while a site was starting is retried after 30 seconds instead of ten minutes.

### Changed

- Licensed under the Akulav Source-Available License, the same as every other Akulav project.

## [1.8.0] - 2026-11-11

### Changed

- **Temperature sits next to CPU, memory and storage.** The Overview's top row is now four matching cards — Processor, Memory, Storage and Temperature — each with a ring, its numbers and a few minutes of history. The temperature card leads with the processor (else the hottest part), shows the next hottest part below it, lists every reading when you hover it, and turns orange or red as a part nears its safe limit. It updates live with the other cards. The four cards stay the same size: four across on wide screens, two by two on smaller ones, one column on a phone.
- Storage now also shows a ring and a history line, like the other cards.

### Removed

- **Disk health (S.M.A.R.T.).** The Hardware section, the smartmontools install button and the `/api/hardware` routes are gone. Temperatures moved to the Overview's top row.

## [1.7.1] - 2026-11-11

### Fixed

- **"cargo: not found" with a custom `cargo …` command.** Rust was only put on a website's PATH (and only installed) when the website was detected as Rust, i.e. a `Cargo.toml` without a `package.json`. A project with both, or one started with a command like `cargo run --release`, kept restarting with "cargo: not found". Every website can now find cargo, Install & Rebuild sets Rust up for any website whose commands call cargo, and starting one before Rust is installed says what to do instead of restarting over and over.

## [1.7.0] - 2026-11-11

### Added

- **Hardware health on the Overview.** A new Hardware section shows the temperature of each part the computer reports (processor, graphics card, mainboard, disks, Wi-Fi…), coloured as it gets close to that part's limit, and refreshed every 10 seconds.
- **Disk health (S.M.A.R.T.).** Every disk gets a plain verdict — Healthy, Showing wear (keep a backup) or Failing (back up and replace) — with the reasons in words: damaged areas, areas that can't be read, SSD wear, NVMe warnings. Also its temperature, power-on time and how much of its lifetime is used. Disks are read at most every few minutes and sleeping disks are never woken.
- **One-click install of smartmontools.** Disk health needs `smartctl`; if it's missing, AutoNode offers to install it with the system's package manager (apt, dnf, pacman or zypper). Virtual machines and cloud servers, which have no real disks or sensors, get a short explanation instead.

## [1.6.0] - 2026-11-11

### Added

- **Rust websites.** A website with a `Cargo.toml` (and no `package.json`) is now recognised as Rust. Deploys build it with `cargo build --release --locked` (without `--locked` when there's no `Cargo.lock`) and start the program from `target/release/`, named from `[[bin]]` or `[package] name` in `Cargo.toml`. Your own start, install and build commands still win, and a website with a `package.json` is still Node.js.
- **Rust installs itself.** The first deploy of a Rust website installs everything it needs: the build tools (a C compiler and linker, `make`, `pkg-config` and the OpenSSL headers, through `apt`, `dnf`, `pacman` or `zypper`) and Rust itself with rustup for the `autonode` user (`~/.cargo/bin`; the download is checked against its published checksum). A system-wide `cargo` is used if there is one, and a `rust-toolchain.toml` in the repository is respected. If something can't be installed, the deploy says what to do.
- **The dashboard shows the kind of website** (Node.js or Rust) next to the start command on the Overview and in Settings. For Rust sites the Storage card shows "Build files" (`target/`) with **Clean & Rebuild** and **Delete Build Files** instead of the `node_modules` buttons.

### Changed

- Snapshots and full backups skip a Rust website's `target/` folder, like `node_modules`; it is rebuilt after a restore.

## [1.5.2] - 2026-11-11

### Changed

- **The dashboard loads faster.** Its files are kept in memory, sent compressed (about 70% smaller) and revalidated with a tiny "not modified" answer, so reloading — especially over remote access — is quicker. A self-update still never leaves an old page behind.
- **Less work while the dashboard is open.** Website status is checked once a second and shared by every open tab, instead of once per tab every two seconds.

### Fixed

- **Opening a website in the dashboard could make every website stop answering for a moment.** The site page counted every file in the website folder, `node_modules` included, in a way that blocked AutoNode, and the public proxy with it. The size is now counted in the background and reused for a minute. "Clean node_modules" no longer blocks either.
- **Connections to websites were left open when visitors left.** If a visitor closed the tab during a live stream or long poll, the proxy kept its connection to the website open forever. It now closes as soon as the visitor goes; dropped WebSockets close on both sides too.
- **Automatic updates could run twice at once.** A GitHub fetch slower than a minute let the next check start in the same folder, and the two git commands collided. Checks now wait for each other, and an update is skipped if a deploy started meanwhile.
- **One unexpected error could take all websites offline.** A stray failed promise anywhere ended the whole AutoNode process, public proxy included. It is now logged and AutoNode keeps running; a real crash still saves visitor stats before systemd restarts it.

## [1.5.1] - 2026-11-11

### Added

- **Rescued files.** Deploys → Rescued files lists the copies AutoNode saves before a GitHub update keeps or replaces files your website changed, newest first. Open a copy to see its files and download any of them, delete one copy, or Delete All. Your website's current files are never affected. Settings → Storage points there.

### Fixed

- **Saved copies were left behind when a website was deleted.** Deleting a website now also removes its rescued files.

## [1.5.0] - 2026-11-11

### Added

- **Storage tab.** Settings → Storage lists files left behind when a backup, snapshot, restore or upload is interrupted (for example by a restart) and removes them with Clean Up. Anything from the last hour is left alone. It also shows how much space snapshots, saved backups and rescued files use.

### Fixed

- **Websites can write to their data folder again.** A data folder that was created for a website that existed before 1.3, or by opening Files → Data folder before the website's first start, belonged to root, so the website failed with "EACCES: permission denied". AutoNode now hands the folder to the website when it starts, and repairs existing ones on startup.

## [1.4.1] - 2026-11-10

### Added

- **Clear older activity.** Activity → Clear Older… removes entries from before a week ago, yesterday, today or a date you pick. A note that you cleared it is kept. Activity is now kept for 30 days and older entries are removed automatically every hour.

### Changed

- **Domains fits on one screen.** The setup guide is a six-step checklist; each step's instructions open in a sheet. Cloudflare and Certificates sit side by side, with their lists scrolling inside.
- **Activity fits on one screen.** The log scrolls in its own box with sticky day headings and loads older entries as you reach the end.

## [1.4.0] - 2026-11-10

### Added

- **Remote access.** Settings → Remote Access lets you open the dashboard from outside your home network. It needs the secure dashboard (HTTPS) and turns off with it; outside visitors are never served over plain HTTP, get HSTS, and see neither the computer's name nor the AutoNode version before signing in. The tab shows the port to forward and your public address, and suggests a VPN as the safer option. `sudo autonode remote on|off` from the server.
- **Stronger sign-in protection.** Lockouts escalate per address (5 wrong passwords → 1 minute, 10 → 15 minutes, 20+ → 1 hour). 30 wrong passwords from the internet within 15 minutes pause outside sign-ins for 15 minutes, while sign-ins at home keep working. Failed and successful sign-ins from the internet are marked in Activity.
- **Sign out everywhere** (Settings → Security) ends every session on every device.
- **Snapshots per website** can be chosen in Settings → Web Server.

### Changed

- **Settings are split into tabs** — General, Web Server, Backups, Export & Import, Security, Remote Access — each with its own address (`#/settings/security`…). A website's Settings tab is split into General, Environment, Health & Limits and Delete. Every tab fits on one screen: long lists (environment variables, saved backups, restore previews) scroll inside their card or open in a sheet.
- Changing the password asks for the new one twice. Saving a website's name or build command no longer asks to restart; changing its port, start command, variables or memory limit still does.
- Code: shared browser helpers moved to `public/ui.js`, the Settings page to `public/settings.js` and a website's settings to `public/site-settings.js`. Settings-page API routes moved from `server.js`/`features.js` to `src/settings.js`.

### Fixed

- **Password-protected websites always answered with an error.** Leftover code in the proxy referenced a request that didn't exist, so every visit to a site with a visitor password failed.
- **A website could make AutoNode overwrite any file on the server.** Uploads went through a fixed temp name (`<file>.autonode-upload`) that the website's own code could replace with a symlink. Edits, uploads and downloads now open files without following symlinks, check where the opened file really is, and write through a random temp file that is renamed into place.
- Deleting a website kept its visitor stats, health state, icon and disk usage in memory; a new website with the same name inherited them (and the stats were written back to disk). Deleting during a deploy is now refused.
- **Snapshot pruning could delete the newest snapshots.** Snapshots taken within the same second were ordered randomly, so keeping "the newest N" could remove a fresh one (and break Undo / Roll back right after quick deploys). Snapshots are now ordered by a strictly increasing sequence number.
- A website named `constructor` (or another built-in object name) couldn't be created.
- A certificate without any domain name caused a server error instead of a clear message.
- First-run password setup is only possible from the home network.
- Mutating requests without an `Origin` header but with a cross-site `Sec-Fetch-Site` are blocked.

### Reliability

- Settings and all state files (deploy history, task runs, visitor stats, snapshot info, certificates) are written atomically with `fsync`, so a crash or power cut can't leave half a file.
- `config.json.bak` keeps the last good settings; a damaged `config.json` is restored from it at startup (the damaged file is kept). Sections damaged by hand edits are repaired instead of crashing AutoNode.
- A settings change that fails (including "disk full") is rolled back in memory too, with a plain-language error.
- Edited website files keep their permissions (e.g. executable scripts) and are replaced in one step.
- Failed snapshots no longer leave large partial files behind; damaged visitor-stat files are set aside instead of silently overwritten.

## [1.3.0] - 2026-11-09

### Added

- **Data folder.** Every website gets `process.env.DATA_DIR` (`/var/lib/autonode/sitedata/<site>`) for databases and uploads. Deploys, rollbacks and cleanups never touch it. It's browsable in the Files tab ("Data folder") and included in full backups.
- **Snapshots & rollback.** A snapshot of the website folder (code + git history, without `node_modules`) is taken before every GitHub deploy, plus on demand. **Roll back** restores it, keeps locked files and the data folder, takes a safety snapshot first, pauses automatic updates and reinstalls. The newest 5 per site are kept.
- **Deploy history.** The last 50 deploys per site with commit, previous version, who/what started it, duration and full log. **Redeploy** any earlier commit (automatic updates pause so it stays), or **Undo** a deploy from its snapshot.
- **Health checks.** Optional per site: AutoNode requests a page every 15 s–5 min and restarts the site after 2–10 failures in a row, with a startup grace period and a cooldown. **Memory limit** per site (systemd `MemoryMax`).
- **Automatic backups.** Nightly full backups at a time you choose, keeping the last N (manual ones are never pruned), optionally copied to another disk or share. Download, restore or delete them in Settings.
- **Visitor stats.** A Visitors tab with visitors, requests, server errors, bandwidth, a per-day chart, the last 24 hours and top pages. Counted by the proxy, with no cookies or scripts. Visitors are counted with a daily-salted hash, so no IP addresses are stored. Bots are counted separately.
- **www handling and redirects.** `www.x → x` or `x → www.x` (DNS for the twin is created when Cloudflare is connected), plus custom redirects with exact paths or `/section/*` prefixes.
- **Maintenance mode.** A "Back soon" page (503 with `Retry-After`) for visitors, while the home-network Preview link still reaches the site.
- **Password protection.** Optional username/password for a site (HTTP Basic, scrypt-hashed, cached, 10 wrong tries per visitor → 5-minute wait). The password never reaches the website.
- **Scheduled tasks.** Cron-style jobs per site (5-field schedules and `@daily`…), with a schedule preview, Run Now, timeout, output and the last 20 runs.
- **Disk usage.** A Storage card per site (code, packages, git, data, snapshots) with **Clean & Reinstall Packages** and **Delete node_modules**.
- **Dashboard HTTPS.** An optional self-signed certificate for this computer, on the same port: plain-HTTP visits are redirected. Download the certificate to trust it, regenerate it after an IP change, or `sudo autonode https off` from the server.
- **Activity log.** A new Activity page: dashboard changes, deploys (and who started them), health-check restarts, backups, task failures and sign-ins, including failed ones with the IP.

### Fixed

- A deploy reported "finished" before its result was saved, so the UI could briefly show the previous deploy.

## [1.2.0] - 2026-11-09

### Added

- **Website icons.** Each website shows its own favicon in the dashboard (website cards, overview list, page header, backup preview) instead of a letter. AutoNode finds it in the site's files (`favicon.ico`/`.svg`/`.png` in the root, `public/`, `static/`, Next.js `app/icon.*`, build folders, or whatever `index.html` links to with `<link rel="icon">`), or asks the running site for `/favicon.ico`. Sites without an icon keep the colored letter.
  - Safe by design: the file type is detected from the bytes (an HTML 404 page named `favicon.ico` is ignored), icons are capped at 512 KB, symlinks are never followed, and icons are served with a sandboxing Content-Security-Policy so an SVG can't run scripts.

## [1.1.1] - 2026-11-09

### Security

- **Dashboard could be exposed to the internet.** A website's port could be set to the dashboard's own port (7070), or to the proxy's ports. The public proxy then forwarded internet traffic to the dashboard from 127.0.0.1, which passed the "home network only" check. Those ports are now reserved for websites, backups that use them get a new port on restore, and the proxy refuses to forward to them even if an old config has one.
- **Root could follow symlinks during updates.** Keeping or restoring locked or changed files during a GitHub update copied files as root and followed symlinks, so a symlink planted by the repository or the website could make AutoNode read or write files outside the site. Copies now refuse symlinks at every step (`O_NOFOLLOW`), and a symlink in the way of a kept file is replaced, never written through. The copies in `/var/lib/autonode/rescued` are now root-only.
- **Unzip could move another folder into a website.** The "flatten a single top-level folder" step followed symlinks, so a zip containing only a link to another folder with a `package.json` (another website, or AutoNode itself) made root move that folder's files. It now ignores symlinks.
- **Visitor IPs could be faked.** `CF-Connecting-IP` and `X-Forwarded-*` from any client were passed to websites as the visitor's real IP. They are now only trusted from Cloudflare's published IP ranges or a local Cloudflare Tunnel. Direct visitors get their real address.
- **Webhook memory exhaustion.** The public deploy webhook buffered up to 5 MB of every request before checking credentials. Requests without a signature or token are now rejected immediately, and wrong tokens are rejected before the body is read. Non-ASCII tokens now give a clean 401 instead of an error.
- **Proxy crash guard.** An unexpected error thrown while handling a public request could crash the whole daemon. It now returns an error page.
- Website build commands and git no longer inherit the root daemon's environment variables. `chown` never follows symlinks (`-h`).

### Fixed

- Uploads to websites through the public proxy were cut off after 5 minutes (Node's default request timeout). The limit is now 1 hour, still with a 60-second header timeout. The idle timeout for slow responses went from 2 to 10 minutes.

## [1.1.0] - 2026-11-09

### Added

- **Update safety check.** GitHub updates no longer overwrite data your website saved. Before updating, AutoNode compares the new version with the files on the server:
  - files the website made that aren't in the repository are always kept and never block an update;
  - a repository file the website changed, and that the update removes (e.g. a database moved into `.gitignore`), is kept automatically;
  - a repository file the website changed that the update would replace, or a website-made file at a path the update adds, **pauses** the update (and automatic updates) and lists the files. Choose **Keep Server Versions & Update** (also locks them) or **Use GitHub Versions**.
  - Every kept or replaced file is copied to `/var/lib/autonode/rescued/<site>/` first (last 20 kept).
- **Locked files.** Lock a file (`db.sqlite`), folder (`data/`) or pattern (`*.sqlite`) on the GitHub & Updates tab or straight from the file list. Updates never change or delete locked files.

### Fixed

- The website header showed stray "undefined"/"false" text next to the buttons when a site had no domain.
- The dashboard's scripts were cached for 5 minutes, so a self-update could leave an old interface on screen.

## [1.0.3] - 2026-11-09

### Security

- A single malformed request (for example `GET //`, or a broken `%` escape in the address) crashed the whole AutoNode daemon. The deploy-hook address on the public ports 80/443 had the same problem, so anyone on the internet could take it down. Bad requests now get a 400/404 and the server keeps running.
- The first-run setup code can no longer be guessed endlessly: it uses the same 5-tries-then-wait lockout as the password.
- Restoring a backup checks that each website's name matches its entry, so a crafted backup can't point a website folder outside `/var/lib/autonode/sites` (restore deletes and replaces that folder as root). Ports and domain lists are checked too, and archive owners are no longer recreated.
- `.zip` files are extracted as the website user instead of root, so links inside an archive can't write outside the website folder.
- Branch names starting with `-` are refused (git would treat them as options).
- Static IP: the network interface name must be one that exists, since it is written into the netplan file.
- Website names like `__proto__` or `constructor` no longer resolve to internal objects.

### Fixed

- Downloading a file whose name has accents or other non-English letters failed with an error.
- A website title containing `` ` ``, `$`, `<` or quotes broke the starter page's `server.js`.
- Odd cookies from other apps on the same address could cause sign-in errors.
- Uploads sent to an address with a trailing slash could hang.

## [1.0.2] - 2026-11-09

### Fixed

- Large uploads were unreliable: files were sent in one request, so any network hiccup lost the whole upload. Uploads (website files and backup imports) now go in 8 MB pieces with automatic retries and resume, show speed and progress, check free disk space first, and send big files one at a time.
- Icons in the website Addresses and Details cards were drawn far too large.
- Website "Up" time was stuck at 0 s inside containers (Proxmox/LXC): it compared systemd's host-monotonic start time with the container's uptime. It now uses the same monotonic clock as systemd.

## [1.0.1] - 2026-11-09

### Fixed

- Websites failed to start with `cannot open /etc/autonode/run/<site>.sh: Permission denied`. Start scripts now live in `/var/lib/autonode/run/`, which the site user can read. Existing websites are repaired and restarted automatically when AutoNode starts.
- Self-update refused to run ("AutoNode files were modified locally") because the installer's `chmod +x` looked like a local edit. File-mode changes are now ignored, the scripts are stored as executable, and the error names any files that really changed.
- CI: tests now run on Node 22 and 24 (`node --test` no longer accepts a folder there). GitHub Actions bumped to v5.

## [1.0.0] - 2026-11-09

First release. Made with ♥ by Akulav.

### Added

- Dashboard with live CPU, memory, disk, network and temperature, plus history charts.
- Websites: create from a starter page, GitHub or uploaded files; start, stop, restart; one systemd service per site running as the `autonode` user.
- File manager: browse, upload files/folders/.zip, edit, rename, download, delete.
- Live logs from journald.
- Reverse proxy on ports 80/443 with SNI certificates, WebSockets and HTTPS redirects.
- Cloudflare: API-token connection, automatic DNS records, dynamic DNS, automatic Origin Certificates, one-click Full (strict).
- GitHub deploys: public/private repos, update checks, one-click deploys, scheduled auto-updates, signed webhooks and a generated GitHub Actions workflow.
- Static IP configuration through NetworkManager or netplan.
- Self-update from GitHub, manual or automatic.
- Multiple domains on one machine: any number of Cloudflare zones, several hostnames per website, per-domain certificates via SNI.
- Backup & restore: settings-only `.json` or full `.tar.gz` with website files; preview before import; automatic port/domain clash resolution.
- CLI: `install`, `uninstall`, `status`, `setup-code`, `passwd`, `update`, `export`, `import`, `logs`, `dev`.
- One-line installer, CI and release workflows.
