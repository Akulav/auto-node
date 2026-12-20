# CLAUDE.md

Notes for AI coding assistants working on AutoNode (made by Akulav).

## What this is

A Linux-only control panel for hosting Node.js websites: one root daemon (`bin/autonode.js serve`) serving a LAN dashboard on :7070 and a reverse proxy on :80/:443, with each website as its own systemd service running as its own Linux user (`autonode-<name>`, `src/siteusers.js`); the shared `autonode` user only owns the Rust toolchain. See `docs/ARCHITECTURE.md`.

## Rules

- **Zero runtime dependencies.** Node standard library only (≥ 18.17). Don't add npm packages; shell out to system tools (`systemctl`, `journalctl`, `git`, `nmcli`, `netplan`, `openssl`, `unzip`) via `run()`/`runOk()` in `src/util.js` — never through a shell with user input.
- **No build step** for the frontend. `public/app.js` builds DOM with `h()`; never use `innerHTML` with data (only the constant `ICONS`).
- **Plain language in the UI.** Users are not sysadmins: "Fixed address", not "static IPv4 lease". Errors are full sentences that say what to do.
- **Keep design tokens in `:root`** in `public/app.css` with the dark-mode override block; reuse existing components (`.card`, `.list > .item`, `.pill`, `.btn`, `sheet()`, `confirmSheet()`).
- **Security:** commands for a website run as its own user (`siteUser(name)`), never root or another website's user; site units must keep unprivileged user namespaces and mounts allowed (no `RestrictNamespaces`, `PrivateUsers`, `ProtectProc` or a blocking `SystemCallFilter`); every file path goes through `files.resolveInSite()`; secrets stay root-only (mode 0600); strip tokens with `publicSite()` before sending to the browser; new API routes are authenticated unless passed `{ open: true }`.
- **Branding:** keep "Made with ♥ by Akulav" in the sidebar, login screen, Settings → About, CLI help and README.

## Commands

```bash
npm run dev     # dashboard at http://localhost:7070, safe on any OS (.dev/ sandbox)
npm test        # node:test, isolated temp dirs
npm run lint    # syntax check of every .js file
```

## Release

The shared convention is in [docs/RELEASING.md](docs/RELEASING.md): bump `version` in `package.json`, turn `## [Unreleased]` into `## [x.y.z] - YYYY-MM-DD` in `CHANGELOG.md`, check with `bash .github/scripts/version.sh`, commit as `vx.y.z: <summary>`, tag `vx.y.z` and push both. `.github/workflows/release.yml` re-runs CI, verifies the tag and publishes the GitHub Release (GitHub's source archives plus `auto-node-x.y.z-SHA256SUMS.txt`); servers update from `main` via `git pull --ff-only`. Keep `docs/API.md` in step with every route you add or change. Before a release also run the root integration test on Linux: `sudo env "PATH=$PATH" AUTONODE_ROOT_TESTS=1 node --test test/linux-root.test.js`.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships. It is local only (`graphify-out/` is git-ignored).

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost). If graphify-out/ is missing, rebuild it the same way.