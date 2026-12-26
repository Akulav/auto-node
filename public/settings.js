/* AutoNode — the Settings page, one small tab per topic. Made by Akulav. */
import { h, append, clear, icon, fmtBytes, fmtAgo, api, uploadResumable, toast, busy, sheet, confirmSheet, toggle, copyable, notice, siteIcon, pageHead, revealActive, progressBar } from './ui.js';

const TABS = [
  ['general', 'General', generalTab],
  ['server', 'Web Server', serverTab],
  ['backups', 'Backups', backupsTab],
  ['transfer', 'Export & Import', transferTab],
  ['storage', 'Storage', storageTab],
  ['security', 'Security', securityTab],
  ['remote', 'Remote Access', remoteTab],
];

/** #/settings/<tab> */
export async function settingsView(tab = 'general') {
  const [id, , build] = TABS.find(([t]) => t === tab) || TABS[0];
  const s = await api('GET', '/api/settings');
  const bar = h('nav', { class: 'segmented page-seg', 'aria-label': 'Settings' }, TABS.map(([t, label]) => h('a', { href: `#/settings/${t}`, class: t === id ? 'on' : '', 'aria-current': t === id ? 'page' : null }, label)));
  revealActive(bar);
  return h(
    'div',
    { class: 'page settings' },
    pageHead('Settings'),
    bar,
    await build(s),
  );
}

/** A list row: title + explanation on the left, a control on the right. */
const row = (label, text, control) => h('div', { class: 'item' }, h('div', { class: 'grow' }, h('div', { class: 'label' }, label), text && h('div', { class: 'small muted' }, text)), control);
const infoRow = (label, value, cls = '') => h('div', { class: 'item' }, h('div', { class: 'label' }, label), h('div', { class: `value ${cls}` }, value));

/** Save one field of /api/settings from a toggle, undoing the switch if it fails. */
const saveSetting = (key, okText) => async (v, input) => {
  try {
    await api('PATCH', '/api/settings', { [key]: v });
    toast(typeof okText === 'function' ? okText(v) : okText);
  } catch (err) {
    input.checked = !v;
    toast(err.message, 'bad');
  }
};

/* ---------------------------------------------------------------- general */

function generalTab(s) {
  const updBox = h('div');
  const install = async (e) =>
    busy(e.currentTarget, async () => {
      // Same progress bar as deploys: download (the request), then the restart (until the dashboard answers again).
      const bar = progressBar();
      const job = (download, restart, extra = {}) => ({ id: 'update', running: true, stepMs: 0, steps: [{ id: 'download', label: 'Downloading the update', short: 'Download', weight: 50, state: download }, { id: 'restart', label: 'Restarting AutoNode', short: 'Restart', weight: 50, state: restart }], ...extra });
      bar.update(job('active', 'todo'));
      const close = sheet(() => h('div', {}, h('h2', { style: 'margin-bottom:6px' }, 'Updating AutoNode'), h('p', { class: 'muted small', style: 'margin-bottom:18px' }, 'Your websites keep running. This page reloads by itself.'), bar.el));
      try {
        await api('POST', '/api/update');
      } catch (err) {
        bar.update(job('failed', 'todo', { running: false, ok: false }));
        setTimeout(close, 1200);
        throw err;
      }
      bar.update(job('done', 'active'));
      const wait = async () => {
        try {
          if ((await fetch('/api/session')).ok) {
            bar.update(job('done', 'done', { running: false, ok: true }));
            return setTimeout(() => location.reload(), 500);
          }
        } catch {}
        setTimeout(wait, 1500);
      };
      setTimeout(wait, 3000);
    });
  const check = async (e) =>
    busy(e.currentTarget, async () => {
      const r = await api('GET', '/api/update');
      clear(updBox);
      if (!r.gitInstall) return updBox.append(notice('warn', "This copy of AutoNode wasn't installed with git, so it can't update itself. Re-run the installer to get the latest version."));
      if (r.upToDate) return updBox.append(notice('good', h('b', {}, 'AutoNode is up to date. '), `Version ${r.version}.`));
      updBox.append(
        h(
          'div',
          { class: 'card' },
          h('div', { class: 'row between wrap' }, h('div', {}, h('h3', {}, r.latestVersion === r.version ? 'An update is available' : `Version ${r.latestVersion} is available`), h('p', { class: 'small muted' }, `You have version ${r.version}.`)), h('button', { class: 'btn primary', onclick: install }, 'Update Now')),
        ),
      );
    });
  return h(
    'div',
    { class: 'stack', style: 'gap:16px' },
    h(
      'div',
      { class: 'list' },
      h('div', { class: 'item' }, h('img', { src: '/favicon.svg', width: 44, height: 44, alt: '' }), h('div', { class: 'grow' }, h('div', { class: 'label' }, `AutoNode ${s.version}`), h('div', { class: 'small muted' }, `Last checked ${fmtAgo(s.lastCheck)}`)), h('button', { class: 'btn', onclick: check }, 'Check for Updates')),
      row('Install updates automatically', 'Checks once a day. Your websites keep running while AutoNode updates.', toggle(s.selfUpdateAuto, saveSetting('selfUpdateAuto', (v) => (v ? 'Automatic updates on' : 'Automatic updates off')), 'Automatic updates')),
    ),
    updBox,
    h(
      'div',
      { class: 'card pad-lg center about' },
      h('img', { src: '/favicon.svg', width: 56, height: 56, alt: 'AutoNode' }),
      h('h2', { style: 'margin-top:10px' }, 'AutoNode'),
      h('p', { class: 'muted' }, `Version ${s.version}`),
      h('p', { style: 'margin-top:10px' }, 'Made with ♥ by ', h('b', {}, 'Akulav')),
      h('p', { class: 'small muted', style: 'margin-top:4px' }, h('a', { href: 'https://github.com/Akulav', target: '_blank', rel: 'noopener' }, 'github.com/Akulav')),
    ),
  );
}

/* ------------------------------------------------------------- web server */

function serverTab(s) {
  return h(
    'div',
    { class: 'stack', style: 'gap:16px' },
    h(
      'div',
      { class: 'list' },
      row('Always use HTTPS', 'Send visitors to the secure version when a certificate exists.', toggle(s.redirectHttps, saveSetting('redirectHttps', 'Saved ✓'), 'Always use HTTPS')),
      infoRow('Snapshots per website', 'The last 2 (one is made before every GitHub deploy)'),
    ),
    h(
      'div',
      { class: 'list' },
      infoRow('Ports', `HTTP ${s.proxy.http || '✖'} · HTTPS ${s.proxy.https || '✖'} · Dashboard ${s.dashboardPort}`),
      infoRow('Websites run with', s.runner === 'systemd' ? 'systemd (survive reboots)' : 'Built-in supervisor'),
      infoRow('Node.js', s.node),
      infoRow('Website files', s.paths.sitesDir, 'mono small ellipsis'),
      infoRow('Website data', s.paths.siteDataRoot, 'mono small ellipsis'),
    ),
    (s.proxy.httpError || s.proxy.httpsError) && notice('bad', h('b', {}, 'Web traffic problem. '), [s.proxy.httpError, s.proxy.httpsError].filter(Boolean).join(' ')),
  );
}

/* ---------------------------------------------------------------- backups */

/** Review a staged backup ({ token, summary }) and restore it. */
function showRestore(up) {
  const sm = up.summary;
  sheet((close) => {
    let keepSettings;
    return h(
      'div',
      {},
      h('h2', {}, 'Restore this backup?'),
      h('p', { class: 'muted' }, `Made ${new Date(sm.createdAt).toLocaleString()}${sm.hostname ? ` on ${sm.hostname}` : ''} · AutoNode ${sm.autonodeVersion}`),
      h(
        'div',
        { class: 'list scroll-y', style: 'margin:16px 0;box-shadow:none' },
        sm.sites.length ? sm.sites.map((s) => h('div', { class: 'item' }, siteIcon(s, 32), h('div', { class: 'grow' }, h('div', { class: 'label' }, s.title || s.name), h('div', { class: 'small muted ellipsis' }, s.hostnames?.join(', ') || 'No domains')))) : h('div', { class: 'item muted' }, 'No websites in this backup.'),
        infoRow('Certificates', sm.certificates),
        infoRow('Cloudflare connection', sm.cloudflare ? 'Included' : 'Not included'),
      ),
      h('div', { class: 'row' }, (keepSettings = h('input', { type: 'checkbox', id: 'rs', checked: true })), h('label', { for: 'rs' }, 'Also restore Cloudflare and update settings')),
      notice('warn', 'Websites with the same name on this computer are replaced. Other websites and your password stay as they are.'),
      h(
        'div',
        { class: 'sheet-actions' },
        h('button', { class: 'btn', onclick: close }, 'Cancel'),
        h(
          'button',
          {
            class: 'btn primary',
            onclick: (e) =>
              busy(e.currentTarget, async () => {
                const r = await api('POST', '/api/backup/restore', { token: up.token, settings: keepSettings.checked });
                close();
                toast(`Restored ${r.sites.length} website${r.sites.length === 1 ? '' : 's'} and ${r.certificates} certificate${r.certificates === 1 ? '' : 's'} ✓${r.warnings.length ? '\n' + r.warnings.join('\n') : ''}`, r.warnings.length ? 'bad' : '');
              }),
          },
          'Restore',
        ),
      ),
    );
  });
}

const SHOWN_BACKUPS = 2;

async function backupsTab() {
  const box = h('div', { class: 'stack', style: 'gap:16px' });
  let following = false;
  const load = async () => {
    const { settings: s, backups, running } = await api('GET', '/api/backups');
    let time, keep, copyTo, nowBtn;
    const keepNote = h('span');
    const allBtn = h('span');
    const lastRun = h('span');
    const list = h('div', { class: 'list' });
    const progressBox = h('div', { style: 'margin-bottom:12px' });
    progressBox.hidden = true;
    const paintSaved = (st, items) => {
      lastRun.textContent = st.lastRun ? (st.lastOk ? `Last one ${fmtAgo(st.lastRun)} ✓` : `Last attempt failed ${fmtAgo(st.lastRun)}: ${st.lastError}`) : 'None made yet.';
      keepNote.textContent = `Only the ${st.keep === 1 ? 'newest backup is' : `newest ${st.keep} are`} kept (made by you or scheduled), here and in the copy folder; older ones are removed after the next backup.`;
      append(clear(allBtn), [items.length > SHOWN_BACKUPS && h('button', { class: 'btn sm', onclick: () => sheet((close) => h('div', {}, h('h2', {}, `All backups (${items.length})`), h('div', { class: 'list scroll-y', style: 'margin-top:16px;box-shadow:none' }, items.map(backupRow)), h('div', { class: 'sheet-actions' }, h('button', { class: 'btn', onclick: close }, 'Close')))) }, `Show all ${items.length}`)]);
      append(clear(list), items.length ? items.slice(0, SHOWN_BACKUPS).map(backupRow) : [h('div', { class: 'item muted small' }, 'No backups saved on this computer yet.')]);
    };
    /** Show the running backup (`id`: one just started) until it ends, then only refresh the list: the form may be in use. */
    const follow = (id) => {
      if (following) return;
      following = true;
      const bar = progressBar();
      append(clear(progressBox), [h('div', { class: 'card pbar-card' }, bar.el)]);
      const cancelBtn = h('button', { class: 'btn sm ghost', onclick: async () => {
        if (!(await confirmSheet({ title: 'Cancel this backup?', text: 'It stops now and its unfinished file is removed. Your other backups stay.', ok: 'Cancel Backup', cancel: 'Keep Going', danger: true }))) return;
        await busy(cancelBtn, () => api('POST', '/api/backups/cancel'));
      } }, 'Cancel');
      bar.actions.append(cancelBtn);
      nowBtn.disabled = true;
      nowBtn.textContent = 'Backup running…';
      const born = Date.now();
      const end = () => {
        following = false;
        bar.stop();
      };
      const tick = async () => {
        if (!progressBox.isConnected && Date.now() - born > 10_000) return end(); // left the page
        let r;
        try {
          r = await api('GET', '/api/backups');
        } catch {
          return setTimeout(tick, 2000);
        }
        const p = r.progress;
        if (p && (p.running || p.id === id)) {
          id = p.id;
          progressBox.hidden = false;
          const step = p.steps.find((x) => x.state === 'active');
          bar.update({ ...p, detail: step?.progress != null ? `${fmtBytes(Math.min(p.done, p.total))} of ${fmtBytes(p.total)}` : '' });
          if (p.running) return setTimeout(tick, 1000);
        }
        end();
        nowBtn.disabled = false;
        nowBtn.textContent = 'Back Up Now';
        paintSaved(r.settings, r.backups);
        if (!p || p.id !== id) return void (progressBox.hidden = true); // AutoNode restarted meanwhile
        if (p.cancelled) {
          progressBox.hidden = true;
          if (progressBox.isConnected) toast('Backup cancelled');
          return;
        }
        clear(bar.actions).append(h('button', { class: 'btn sm ghost', onclick: () => (progressBox.hidden = true) }, 'Hide'));
        if (progressBox.isConnected) toast(p.ok ? 'Backup finished ✓' : `Backup failed: ${p.error}`, p.ok ? '' : 'bad');
      };
      tick();
    };
    const save = async (patch, btn) => {
      const run = async () => {
        await api('PATCH', '/api/backups', patch);
        toast('Saved ✓');
      };
      if (btn) await busy(btn, run);
      else await run().catch((err) => toast(err.message, 'bad'));
    };
    const saveKeep = async () => {
      const n = Number(keep.value);
      if (!Number.isInteger(n) || n < 1 || n > s.maxKeep) return toast(`Keep between 1 and ${s.maxKeep} backups.`, 'bad');
      await save({ keep: n });
      await refresh();
    };
    const refresh = async () => {
      const now = await api('GET', '/api/backups').catch(() => null);
      if (now) paintSaved(now.settings, now.backups);
    };
    const backupRow = (b) =>
      h(
        'div',
        { class: 'item' },
        h('span', { style: 'display:flex;color:var(--accent)' }, icon('disk')),
        h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'label' }, new Date(b.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })), h('div', { class: 'small muted' }, `${b.kind === 'manual' ? 'Made by you' : 'Scheduled'} · ${fmtBytes(b.size)}`)),
        h('a', { class: 'btn icon ghost', title: 'Download', href: `/api/backups/${encodeURIComponent(b.name)}` }, icon('download')),
        h('button', { class: 'btn sm', onclick: async (e) => busy(e.currentTarget, async () => showRestore(await api('POST', `/api/backups/${encodeURIComponent(b.name)}/prepare`))) }, 'Restore…'),
        h('button', { class: 'btn icon ghost', title: 'Delete', style: 'color:var(--bad)', onclick: async () => (await confirmSheet({ title: 'Delete this backup?', text: 'It is removed from this computer (copies in the extra folder stay).', ok: 'Delete', danger: true })) && (await api('DELETE', `/api/backups/${encodeURIComponent(b.name)}`).then(refresh, (err) => toast(err.message, 'bad'))) }, icon('trash')),
      );
    append(clear(box), [
      h(
        'div',
        { class: 'card pad-lg form' },
        h('div', { class: 'row' }, h('div', { class: 'grow' }, h('h3', {}, 'Automatic backups'), h('p', { class: 'muted small' }, 'A full backup (settings, website files and data folders) every day. ', lastRun)), toggle(s.enabled, (v) => save({ enabled: v }), 'Automatic backups')),
        h(
          'div',
          { class: 'form-grid' },
          h('label', { class: 'field' }, 'Time of day', (time = h('input', { class: 'input', type: 'time', value: s.time, onchange: () => save({ time: time.value }) }))),
          h('label', { class: 'field' }, 'Backups to keep', (keep = h('input', { class: 'input', type: 'number', min: 1, max: s.maxKeep, step: 1, required: true, value: s.keep, onchange: saveKeep }))),
        ),
        h(
          'label',
          { class: 'field' },
          h('span', {}, 'Also copy to ', h('span', { class: 'hint' }, '(optional — another disk or a network share)')),
          h('div', { class: 'input-row' }, (copyTo = h('input', { class: 'input mono', value: s.copyTo || '', placeholder: '/mnt/backup-disk/autonode' })), h('button', { class: 'btn sm', onclick: (e) => save({ copyTo: copyTo.value }, e.currentTarget) }, 'Save')),
        ),
        h('p', { class: 'small muted' }, 'Stored in ', h('code', {}, s.folder), '. ', keepNote, ' Backups contain keys and tokens: keep the copy folder private.'),
      ),
      h(
        'div',
        {},
        h(
          'div',
          { class: 'section-head' },
          h('h3', {}, 'Saved backups'),
          h(
            'div',
            { class: 'row' },
            allBtn,
            (nowBtn = h(
              'button',
              {
                class: 'btn sm primary',
                onclick: async () => {
                  let id;
                  await busy(nowBtn, async () => ({ id } = await api('POST', '/api/backups/run')));
                  if (id) follow(id);
                },
              },
              'Back Up Now',
            )),
          ),
        ),
        progressBox,
        list,
      ),
    ]);
    paintSaved(s, backups);
    if (running) follow();
  };
  await load().catch((err) => append(clear(box), [notice('bad', err.message)]));
  return box;
}

/* -------------------------------------------------------- export & import */

function transferTab() {
  const importInput = h('input', { type: 'file', accept: '.json,.gz,.tar.gz,application/json,application/gzip', class: 'hidden', onchange: (e) => e.target.files[0] && importBackup(e.target.files[0]) });
  async function importBackup(file) {
    importInput.value = '';
    const bar = h('i', { style: 'width:0%' });
    const status = h('p', { class: 'muted' }, `${file.name} · ${fmtBytes(file.size)}`);
    const wait = sheet(() => h('div', { class: 'center' }, h('h2', { style: 'margin-bottom:8px' }, 'Uploading backup…'), status, h('div', { class: 'progress', style: 'margin-top:16px' }, bar)));
    let up;
    try {
      const id = await uploadResumable(file, {
        onProgress: (n, t) => {
          bar.style.width = ((n / Math.max(1, t)) * 100).toFixed(1) + '%';
          status.textContent = `${file.name} · ${fmtBytes(n)} of ${fmtBytes(t)}`;
        },
        onRetry: (a) => (status.textContent = `Connection hiccup — retrying (${a})…`),
      });
      status.textContent = 'Reading backup…';
      up = await api('POST', '/api/backup/upload-complete', { id, total: file.size });
    } catch (err) {
      wait();
      return toast(err.message, 'bad');
    }
    wait();
    showRestore(up);
  }
  return h(
    'div',
    { class: 'stack', style: 'gap:16px' },
    h('p', { class: 'muted' }, 'Move everything to a new computer, or keep a copy somewhere safe. Backups contain your keys and tokens — store them privately.'),
    h(
      'div',
      { class: 'list' },
      row('Settings only', 'Websites, domains, environment variables, certificates and Cloudflare — a small .json file.', h('a', { class: 'btn', href: '/api/backup' }, icon('download'), 'Export')),
      row('Everything', 'Settings plus all website files and data folders, as a .tar.gz. Packages are reinstalled on restore.', h('a', { class: 'btn', href: '/api/backup?files=1' }, icon('download'), 'Export')),
      row('Restore from a backup', 'Choose a .json or .tar.gz made by AutoNode. You can review it before anything changes.', h('button', { class: 'btn primary', onclick: () => importInput.click() }, icon('upload'), 'Import…')),
    ),
    importInput,
    h('p', { class: 'small muted' }, 'Backups saved on this computer can be restored from the ', h('a', { href: '#/settings/backups' }, 'Backups'), ' tab.'),
  );
}

/* ---------------------------------------------------------------- storage */

const LEFTOVERS = {
  backups: ['Unfinished backups', 'Backups that were interrupted before they were complete.'],
  snapshots: ['Unfinished snapshots', 'Snapshots that were interrupted before they were complete.'],
  orphans: ['Unusable snapshots', "Snapshot files with a missing half. They can't be restored and never show up in a website's list."],
  uploads: ['Abandoned uploads', 'Uploads that stopped more than a day ago and were never finished.'],
  temp: ['Temporary files', "Working copies left by backups and restores that didn't finish."],
};

async function storageTab() {
  const box = h('div', { class: 'stack', style: 'gap:16px' });
  const amount = (text) => h('div', { class: 'value' }, text);
  const load = async () => {
    const r = await api('GET', '/api/cleanup');
    const cleanUp = async (e) => {
      const btn = e.currentTarget;
      if (!(await confirmSheet({ title: 'Remove leftover files?', text: `${r.count} item${r.count === 1 ? '' : 's'} (${fmtBytes(r.size)}) will be deleted for good. Your websites, their data, and your finished backups and snapshots are not touched.`, ok: 'Clean Up', danger: true }))) return;
      await busy(btn, async () => {
        const done = await api('POST', '/api/cleanup');
        toast(done.failed.length ? `Removed ${done.removed}, but ${done.failed.length} could not be deleted:\n${done.failed.join('\n')}` : `Freed ${fmtBytes(done.freed)} ✓`, done.failed.length ? 'bad' : '');
        await load();
      });
    };
    append(clear(box), [
      h(
        'div',
        {},
        h('div', { class: 'section-head' }, h('h3', {}, 'Leftover files'), h('button', { class: 'btn sm primary', disabled: !r.count, onclick: cleanUp }, icon('trash'), r.count ? `Clean Up ${fmtBytes(r.size)}` : 'Clean Up')),
        h('div', { class: 'list' }, r.groups.length ? r.groups.map((g) => row(LEFTOVERS[g.id]?.[0] || g.id, LEFTOVERS[g.id]?.[1], amount(`${g.count} · ${fmtBytes(g.size)}`))) : h('div', { class: 'item muted small' }, 'Nothing to clean up.')),
        h('p', { class: 'small muted', style: 'margin-top:8px' }, 'These are left behind when a backup, snapshot, restore or upload is interrupted, for example by a restart. Anything from the last hour is left alone in case it is still being used.'),
      ),
      h(
        'div',
        {},
        h('div', { class: 'section-head' }, h('h3', {}, 'Space used by copies')),
        h(
          'div',
          { class: 'list' },
          row('Snapshots', 'Copies of each website for rollback (the last 2 of each).', amount(fmtBytes(r.usage.snapshots))),
          row('Saved backups', ['Scheduled backups are removed by age; ones you made stay until you delete them in ', h('a', { href: '#/settings/backups' }, 'Backups'), '.'], amount(fmtBytes(r.usage.backups))),
          row('Rescued files', "Copies of files an update kept or replaced. The last 20 per website are kept; view or delete them on each website's Snapshots tab.", amount(fmtBytes(r.usage.rescued))),
        ),
      ),
    ]);
  };
  await load().catch((err) => append(clear(box), [notice('bad', err.message)]));
  return box;
}

/* --------------------------------------------------------------- security */

function dashboardHttpsCard(s) {
  const on = location.protocol === 'https:' || s.dashboardHttps;
  return h(
    'div',
    { class: 'card pad-lg' },
    h(
      'div',
      { class: 'row' },
      h('div', { class: 'grow' }, h('h3', {}, 'Secure dashboard (HTTPS)'), h('p', { class: 'muted small' }, 'Encrypts the connection to this dashboard so nobody on your Wi-Fi can read your password. Your browser asks you to trust the certificate once.')),
      toggle(
        on,
        async (v, input) => {
          if (v && !(await confirmSheet({ title: 'Turn on HTTPS?', text: 'The dashboard reloads at https://… Your browser will warn that the certificate is “not trusted” — that is expected for a home server. Choose “Advanced → Continue” once (or install the certificate to remove the warning). If you ever get locked out, run “sudo autonode https off” on the server.', ok: 'Turn On' }))) return (input.checked = false);
          if (!v && s.remoteAccess && !(await confirmSheet({ title: 'Turn off HTTPS?', text: 'Remote access needs HTTPS, so it will be turned off too. Only devices on your home network will reach the dashboard.', ok: 'Turn Off', danger: true }))) return (input.checked = true);
          try {
            const r = await api('PATCH', '/api/settings', { dashboardHttps: v });
            toast(v ? 'Switching to HTTPS…' : 'Switching back to HTTP…');
            setTimeout(() => (location.href = r.url), 600);
          } catch (err) {
            input.checked = !v;
            toast(err.message, 'bad');
          }
        },
        'Secure dashboard',
      ),
    ),
    s.dashboardCert?.hasCert &&
      h(
        'div',
        { class: 'row wrap', style: 'margin-top:14px' },
        h('a', { class: 'btn sm', href: '/api/dashboard-cert' }, icon('download'), 'Download Certificate'),
        h('button', { class: 'btn sm', onclick: async (e) => busy(e.currentTarget, async () => (await api('POST', '/api/dashboard-cert/regenerate'), toast('New certificate made ✓ — reload the page'))) }, 'Make New Certificate'),
        h('button', { class: 'btn sm ghost', onclick: () => certHelpSheet(s.dashboardCert) }, icon('info'), 'Remove the browser warning'),
      ),
  );
}

function certHelpSheet(cert) {
  sheet((close) =>
    h(
      'div',
      {},
      h('h2', {}, 'Trust the dashboard certificate'),
      h('p', { class: 'muted small', style: 'margin:6px 0 14px' }, `Download it first. It covers ${cert.names.slice(0, 4).join(', ')}${cert.names.length > 4 ? '…' : ''} — make a new one if this computer's address changed.`),
      h(
        'ol',
        { class: 'small', style: 'padding-left:18px;display:flex;flex-direction:column;gap:8px;color:var(--text-2)' },
        h('li', {}, h('b', {}, 'Mac: '), 'open the downloaded file → Keychain Access → double-click it → Trust → “Always Trust”.'),
        h('li', {}, h('b', {}, 'Windows: '), 'open the file → Install Certificate → Local Machine → “Trusted Root Certification Authorities”.'),
        h('li', {}, h('b', {}, 'iPhone/iPad: '), 'open the file, install the profile, then Settings → General → About → Certificate Trust Settings → turn it on.'),
        h('li', {}, h('b', {}, 'Android: '), 'Settings → Security → Encryption & credentials → Install a certificate → CA certificate.'),
      ),
      h('div', { class: 'sheet-actions' }, h('button', { class: 'btn primary', onclick: close }, 'Done')),
    ),
  );
}

function securityTab(s) {
  let cur, next, again;
  return h(
    'div',
    { class: 'stack', style: 'gap:16px' },
    dashboardHttpsCard(s),
    h(
      'form',
      {
        class: 'card pad-lg form',
        onsubmit: async (e) => {
          e.preventDefault();
          await busy(e.target.querySelector('.primary'), async () => {
            if (next.value !== again.value) throw new Error("The new passwords don't match.");
            await api('POST', '/api/password', { current: cur.value, next: next.value });
            cur.value = next.value = again.value = '';
            toast('Password changed ✓ — other devices were signed out');
          });
        },
      },
      h('h3', {}, 'Change password'),
      h(
        'div',
        { class: 'form-grid three' },
        h('label', { class: 'field' }, 'Current password', (cur = h('input', { class: 'input', type: 'password', autocomplete: 'current-password', required: true }))),
        h('label', { class: 'field' }, 'New password', (next = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', minlength: 8, required: true }))),
        h('label', { class: 'field' }, 'Repeat new password', (again = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', minlength: 8, required: true }))),
      ),
      h('div', { class: 'row' }, h('button', { class: 'btn primary' }, 'Change Password')),
    ),
    h(
      'div',
      { class: 'list' },
      row('Sign out', 'Sign out on this device.', h('button', { class: 'btn', onclick: async () => (await api('POST', '/api/logout'), location.reload()) }, icon('logout'), 'Sign Out')),
      row(
        'Sign out everywhere',
        'Ends every session on every device, including this one. Use it if you lost a phone or signed in on a computer that isn’t yours.',
        h(
          'button',
          {
            class: 'btn danger',
            onclick: async (e) => {
              const btn = e.currentTarget;
              if (!(await confirmSheet({ title: 'Sign out everywhere?', text: 'Every device, including this one, has to sign in again with the password.', ok: 'Sign Out Everywhere', danger: true }))) return;
              await busy(btn, async () => {
                await api('POST', '/api/sessions/revoke');
                location.reload();
              });
            },
          },
          icon('logout'),
          'Sign Out All',
        ),
      ),
    ),
    h('p', { class: 'small muted' }, s.remoteAccess ? 'Remote access is on: the sign-in page can be reached from the internet. ' : 'The dashboard only answers devices on your home network. ', 'Forgot your password? Run ', h('span', { class: 'kbd' }, 'sudo autonode passwd'), ' on the server.'),
  );
}

/* ---------------------------------------------------------- remote access */

async function remoteTab(s) {
  const r = await api('GET', '/api/remote-access');
  const port = r.port;
  const addr = r.publicIp ? `https://${r.publicIp}:${port}` : null;
  const status = h('div');
  const paintStatus = (enabled) =>
    clear(status).append(
      enabled
        ? notice('good', h('b', {}, 'Remote access is on. '), 'You can sign in from anywhere. Wrong passwords from the internet are limited, and sign-ins from outside pause automatically during an attack.')
        : notice('info', h('b', {}, 'Home network only. '), 'Devices outside your network get “not available” before they ever see the sign-in page.'),
    );
  paintStatus(r.enabled);
  const sw = toggle(
    r.enabled,
    async (v, input) => {
      if (v && !(await confirmSheet({ title: 'Allow access from the internet?', text: 'Anyone who finds the address will see the sign-in page, so use a strong password. You can turn this off at any time — or on the server with “sudo autonode remote off”.', ok: 'Allow' }))) return (input.checked = false);
      try {
        await api('PATCH', '/api/remote-access', { enabled: v });
        paintStatus(v);
        toast(v ? 'Remote access on' : 'Remote access off');
      } catch (err) {
        input.checked = !v;
        toast(err.message, 'bad');
      }
    },
    'Remote access',
  );
  if (!r.https) sw.querySelector('input').disabled = true;
  return h(
    'div',
    { class: 'stack', style: 'gap:16px' },
    h(
      'div',
      { class: 'card pad-lg' },
      h('div', { class: 'row' }, h('div', { class: 'grow' }, h('h3', {}, 'Allow access from outside my home network'), h('p', { class: 'muted small' }, 'Open this dashboard from work, a phone on mobile data, or while travelling.')), sw),
      !r.https && h('div', { style: 'margin-top:14px' }, notice('warn', h('b', {}, 'Turn on the secure dashboard first. '), 'Over the internet your password must be encrypted. ', h('a', { href: '#/settings/security' }, 'Go to Security →'))),
      h('div', { style: 'margin-top:14px' }, status),
    ),
    // Stacked: the two cards hold very different amounts, so side by side one would be half empty.
    h(
      'div',
      { class: 'stack', style: 'gap:16px' },
      h(
        'div',
        { class: 'card pad-lg' },
        h('h3', {}, 'How to reach it'),
        h(
          'ol',
          { class: 'small steps' },
          h('li', {}, 'In your router, forward port ', h('b', {}, `${port} (TCP)`), ' to this computer', r.lanIp ? [' (', h('b', {}, r.lanIp), ')'] : '', '.'),
          h('li', {}, 'Open this address from anywhere:'),
        ),
        addr ? copyable(addr, 'Address copied') : h('p', { class: 'small muted' }, "Couldn't find your public address right now."),
        h('p', { class: 'small muted', style: 'margin-top:8px' }, 'If your address changes often, connect Cloudflare on the Domains page and use one of your domains instead.'),
      ),
      h(
        'div',
        { class: 'card pad-lg' },
        h('h3', {}, 'Safer alternative: a private VPN'),
        h('p', { class: 'small muted', style: 'margin-top:6px' }, 'With a VPN such as Tailscale or WireGuard your phone joins your home network from anywhere, and nothing is exposed to the internet. VPN devices already work without turning remote access on.'),
        h('p', { class: 'small muted', style: 'margin-top:8px' }, 'Locked out? Run ', h('span', { class: 'kbd' }, 'sudo autonode remote off'), ' on the server.'),
      ),
    ),
  );
}
