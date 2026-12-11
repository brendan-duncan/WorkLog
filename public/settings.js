// Settings page (#settings): everything the setup wizard asks, editable in place, plus what's set now.
import { $, esc, h, api, post, ago } from './common.js';

const APP = window.worklogApp; // desktop app bridge; undefined in a plain browser
const isWin = s => s.platform === 'win32';
const status = (el, kind, text) => { el.className = 'status ' + kind; el.textContent = text; };

function section(title, body, id) {
  return `<section class="set-card" id="set-${id}"><h2>${title}</h2>${body}</section>`;
}

export async function viewSettings(view, { onSaved = () => {} } = {}) {
  const s = await api('/api/setup');
  const sync = s.sync, st = s.syncStatus || {};
  const others = (s.machines || []).filter(m => !m.self);
  const pretty = a => !a ? 'off' : (APP?.platform || navigator.platform).startsWith('darwin') || /Mac/.test(navigator.platform)
    ? a.replace(/CommandOrControl|CmdOrCtrl|Command|Cmd/g, '⌘').replace(/Shift/g, '⇧').replace(/Alt|Option/g, '⌥').replace(/Control|Ctrl/g, '⌃').replace(/\+/g, '')
    : a.replace(/CommandOrControl|CmdOrCtrl/g, 'Ctrl');

  view.innerHTML = '';
  const el = h(`<div class="settings">
    <div class="set-head"><h1>Settings</h1>
      <button class="link" id="set-wizard">Run the setup wizard</button></div>

    ${section('Sync between computers', `
      <div class="kv"><span>Shared folder</span><span id="sync-now-dir">${sync.dir
        ? `<code>${esc(sync.dir)}</code>${APP?.showFolder ? ' <button class="link" id="set-show">Show</button>' : ''}`
        : '<b>Not set</b>: notes and branches stay on this computer.'}</span></div>
      ${sync.dir ? `<div class="kv"><span>Last synced</span><span>${st.last ? esc(ago(st.last)) : 'not yet'}${st.error ? ` · <span class="bad">${esc(st.error)}</span>` : ''}
        <button class="small" id="set-sync-now">Sync now</button></span></div>` : ''}
      <div class="kv"><span>Other computers</span><span>${others.length
        ? others.map(m => `${esc(m.name)} <span class="muted">(${m.platform === 'win32' ? 'Windows' : m.platform === 'darwin' ? 'macOS' : esc(m.platform || '?')}, seen ${esc(ago(m.last_seen) || 'never')})</span>`).join('<br>')
        : '<span class="muted">none yet</span>'}</span></div>

      <label for="set-dir">Change shared folder</label>
      <div class="row-inline"><input id="set-dir" type="text" spellcheck="false" value="${esc(sync.dir)}"
          placeholder="${isWin(s) ? 'G:\\My Drive\\WorkLog' : '~/Library/CloudStorage/GoogleDrive-…/My Drive/WorkLog'}">
        ${APP?.pickFolder ? '<button id="set-browse">Browse…</button>' : ''}<button id="set-check">Check</button></div>
      ${sync.suggestions.length ? `<div class="sugs">Found on this computer: ${sync.suggestions.map((x, i) => `<a href="#" data-sug="${i}">${esc(x.label)}</a>`).join(' · ')}</div>` : ''}
      <div class="status" id="set-dir-st"></div>
      <p class="muted">Choose the same folder on each computer. The paths can differ (e.g. <code>G:\\My Drive\\WorkLog</code> on Windows,
        <code>~/Library/CloudStorage/GoogleDrive-…/My Drive/WorkLog</code> on a Mac) as long as it's the same Drive folder.</p>

      <label for="set-mname">This computer's name</label>
      <input id="set-mname" type="text" value="${esc(s.machine.name)}">
      <div class="set-actions">${sync.dir ? '<button id="set-unsync">Stop syncing</button>' : ''}<button class="primary" id="set-sync-save">Save</button></div>`, 'sync')}

    ${section('GitHub', `
      <div class="kv"><span>Status</span><span>${s.sources.githubToken
        ? `✓ Connected${s.github.login ? ` as <b>${esc(s.github.login)}</b>` : ''}${s.sources.githubToken === 'env' ? ' <span class="muted">(token from GITHUB_TOKEN)</span>' : ''}`
        : '<span class="bad">Not connected</span>: PR tracking is off.'}</span></div>
      <label for="set-gh-api">API URL</label><input id="set-gh-api" type="text" value="${esc(s.github.apiUrl)}">
      <label for="set-gh-token">${s.sources.githubToken ? 'Replace token' : 'Personal access token'}
        <a href="${esc(s.github.webUrl)}/settings/tokens/new?scopes=repo&description=WorkLog" target="_blank">create one ↗</a></label>
      <input id="set-gh-token" type="password" autocomplete="off" spellcheck="false" placeholder="${s.sources.githubToken ? 'leave empty to keep the current token' : 'ghp_…'}">
      <div class="status" id="set-gh-st"></div>
      <div class="set-actions"><button class="primary" id="set-gh-save">Save</button></div>`, 'github')}

    ${section('Jira', `
      <div class="kv"><span>Status</span><span>${s.sources.jiraEmail && s.sources.jiraToken
        ? `✓ Connected as <b>${esc(s.jira.email)}</b>` : '<span class="bad">Not connected</span>: ticket tracking is off.'}</span></div>
      <label for="set-j-url">Jira URL</label><input id="set-j-url" type="text" value="${esc(s.jira.baseUrl)}">
      <label for="set-j-email">Atlassian account email</label><input id="set-j-email" type="text" value="${esc(s.jira.email)}">
      <label for="set-j-token">${s.sources.jiraToken ? 'Replace API token' : 'API token'}
        <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank">create one ↗</a></label>
      <input id="set-j-token" type="password" autocomplete="off" spellcheck="false" placeholder="${s.sources.jiraToken ? 'leave empty to keep the current token' : ''}">
      <div class="status" id="set-j-st"></div>
      <div class="set-actions"><button class="primary" id="set-j-save">Save</button></div>`, 'jira')}

    ${section('Repositories', `
      <p class="muted">Git checkouts whose local branches WorkLog tracks.</p>
      <div id="set-repos"></div>
      <button class="small" id="set-repo-add">+ Add repo</button>
      <div class="status" id="set-repo-st"></div>
      <div class="set-actions"><button class="primary" id="set-repo-save">Save</button></div>`, 'repos')}

    ${section('General', `
      <label for="set-mins">Check GitHub and Jira every (minutes)</label>
      <input id="set-mins" type="number" min="1" max="1440" value="${esc(s.syncMinutes)}" style="width:100px">
      ${APP?.setHotkey ? `<label for="set-hotkey">Quick-note hotkey <span class="muted">(now ${esc(pretty(s.hotkey))};
          <a href="https://www.electronjs.org/docs/latest/api/accelerator" target="_blank">format ↗</a>, empty turns it off)</span></label>
        <input id="set-hotkey" type="text" spellcheck="false" value="${esc(s.hotkey)}" placeholder="CommandOrControl+Shift+Space">` : ''}
      <div class="status" id="set-gen-st"></div>
      <div class="set-actions"><button class="primary" id="set-gen-save">Save</button></div>
      <div class="kv"><span>Data on this computer</span><span><code>${esc(s.dataDir)}</code>${APP?.showFolder ? ' <button class="link" id="set-show-data">Show</button>' : ''}</span></div>
      <div class="kv"><span>Config file</span><span><code>${esc(s.configPath)}</code></span></div>`, 'general')}
  </div>`);
  view.append(el);

  const reload = () => viewSettings(view, { onSaved });
  const saved = async (stEl, msg) => { status(stEl, 'ok', msg); onSaved(); };
  const q = id => $('#' + id, el);
  const bind = (id, fn) => { const b = q(id); if (b) b.onclick = e => { e.preventDefault(); fn(b); }; };

  // ----- sync -----
  const dirIn = q('set-dir'), dirSt = q('set-dir-st');
  async function check() {
    const dir = dirIn.value.trim();
    if (!dir) { status(dirSt, 'info', ''); return null; }
    status(dirSt, 'info', 'Checking…');
    const c = await post('/api/setup/check-sync', { dir });
    if (!c.ok) { status(dirSt, 'err', c.error); return false; }
    const names = c.machines.map(m => m.name);
    status(dirSt, 'ok', names.length ? `✓ ${names.length} other computer${names.length === 1 ? '' : 's'} using this folder: ${names.join(', ')}.`
      : '✓ Usable. No other computer is using this folder yet.');
    return true;
  }
  bind('set-check', check);
  el.querySelectorAll('[data-sug]').forEach(a => a.onclick = e => { e.preventDefault(); dirIn.value = sync.suggestions[+a.dataset.sug].path; check(); });
  bind('set-browse', async () => {
    const picked = await APP.pickFolder({ title: 'Choose the shared WorkLog folder', defaultPath: dirIn.value.trim() || undefined });
    if (picked) { dirIn.value = picked; check(); }
  });
  bind('set-show', async () => { const err = await APP.showFolder(sync.dir); if (err) alert(err); });
  bind('set-show-data', () => APP.showFolder(s.dataDir));
  bind('set-sync-now', async b => {
    b.disabled = true; b.textContent = 'Syncing…';
    try { await post('/api/sync/folder'); } finally { reload(); onSaved(); }
  });
  bind('set-unsync', async () => {
    if (!confirm('Stop syncing this computer? Notes already copied here stay here.')) return;
    await post('/api/setup/save', { sync: { dir: '' } });
    reload(); onSaved();
  });
  bind('set-sync-save', async () => {
    const dir = dirIn.value.trim();
    if (dir && await check() === false) return;
    try {
      await post('/api/setup/save', { sync: { dir }, machineName: q('set-mname').value.trim() });
      if (dir) await post('/api/sync/folder').catch(() => {});
      reload(); onSaved();
    } catch (e) { status(dirSt, 'err', e.message); }
  });

  // ----- GitHub / Jira (tokens are tested before they're saved) -----
  bind('set-gh-save', async () => {
    const stEl = q('set-gh-st'), token = q('set-gh-token').value.trim(), apiUrl = q('set-gh-api').value.trim();
    status(stEl, 'info', token ? 'Testing and saving…' : 'Saving…');
    try { await post('/api/setup/save', { github: { token, apiUrl } }); await saved(stEl, '✓ Saved.'); setTimeout(reload, 800); }
    catch (e) { status(stEl, 'err', e.message); }
  });
  bind('set-j-save', async () => {
    const stEl = q('set-j-st'), token = q('set-j-token').value.trim();
    status(stEl, 'info', token ? 'Testing and saving…' : 'Saving…');
    try {
      await post('/api/setup/save', { jira: { baseUrl: q('set-j-url').value.trim(), email: q('set-j-email').value.trim(), token } });
      await saved(stEl, '✓ Saved.'); setTimeout(reload, 800);
    } catch (e) { status(stEl, 'err', e.message); }
  });

  // ----- repos -----
  const repos = s.repos.map(r => ({ ...r }));
  const paintRepos = () => {
    const host = q('set-repos'); host.innerHTML = '';
    repos.forEach((r, i) => {
      const row = h(`<div class="repo"><input type="text" placeholder="name" value="${esc(r.name)}">
        <input type="text" placeholder="~/src/unity" value="${esc(r.path)}" spellcheck="false">
        <button class="small" title="Remove">×</button></div>`);
      const [n, p] = row.querySelectorAll('input');
      n.oninput = () => { r.name = n.value; };
      p.oninput = () => { r.path = p.value; };
      $('button', row).onclick = () => { repos.splice(i, 1); paintRepos(); };
      host.append(row);
    });
  };
  paintRepos();
  bind('set-repo-add', () => { repos.push({ name: '', path: '' }); paintRepos(); });
  bind('set-repo-save', async () => {
    const stEl = q('set-repo-st'), clean = repos.filter(r => r.path.trim());
    if (!clean.length) return status(stEl, 'err', 'Add at least one repo.');
    status(stEl, 'info', 'Checking…');
    for (const r of clean) {
      const c = await post('/api/setup/check-repo', { path: r.path.trim() });
      if (!c.ok) return status(stEl, 'err', `${r.path}: ${c.error}`);
    }
    try { await post('/api/setup/save', { repos: clean }); await saved(stEl, `✓ Saved ${clean.length} repo${clean.length === 1 ? '' : 's'}.`); }
    catch (e) { status(stEl, 'err', e.message); }
  });

  // ----- general -----
  bind('set-gen-save', async () => {
    const stEl = q('set-gen-st'), body = { syncMinutes: q('set-mins').value };
    const hk = q('set-hotkey');
    if (hk) body.hotkey = hk.value.trim();
    try {
      await post('/api/setup/save', body);
      if (hk) {
        const r = await APP.setHotkey(body.hotkey);
        if (!r.ok) return status(stEl, 'err', `Saved, but ${pretty(body.hotkey)} couldn't be registered. Another app probably uses it.`);
      }
      await saved(stEl, '✓ Saved.');
    } catch (e) { status(stEl, 'err', e.message); }
  });
  bind('set-wizard', () => window.openSetup?.());
}
