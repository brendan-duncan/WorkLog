// First-run / missing-credentials setup wizard.
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const getJSON = p => fetch(p).then(r => r.json());

const dlg = $('#setup');
const STEPS = ['welcome', 'github', 'jira', 'repos', 'sync', 'done'];
let info, step = 0, repos = [];

const skipped = k => localStorage.getItem('wl.skip.' + k) === '1';
const setSkipped = (k, v) => v ? localStorage.setItem('wl.skip.' + k, '1') : localStorage.removeItem('wl.skip.' + k);
const ghReady = () => !!info.sources.githubToken;
const jiraReady = () => !!(info.sources.jiraEmail && info.sources.jiraToken);

function frame(title, body, buttons) {
  dlg.innerHTML = `<div class="wz">
      <div class="steps">${STEPS.slice(1).map((s, i) => `<span class="${i < step ? 'on' : ''}"></span>`).join('')}</div>
      <h3>${title}</h3>${body}</div>
    <div class="footer">${buttons}</div>`;
}
function status(el, kind, text) { el.className = 'status ' + kind; el.textContent = text; }

async function render() {
  const name = STEPS[step];
  if (name === 'welcome') {
    frame('Welcome to WorkLog', `
      <p>WorkLog keeps your notes, branches, PRs and Jira tickets in one place and tells you what you've forgotten about.</p>
      <p>To track PRs and tickets it needs two credentials. These are stored only on this machine, in
        <code>${esc(info.configPath)}</code>, and only you can read the file.</p>
      <ol>
        <li><b>GitHub</b> personal access token: for your PRs and review requests</li>
        <li><b>Jira</b> API token: for your assigned tickets</li>
        <li><b>Repos</b>: which git checkouts to track branches from</li>
      </ol>
      <p class="muted">You can skip any step and come back later with the ⚙ Setup button.</p>`,
      `<button class="left" data-a="close">Not now</button><button class="primary" data-a="next">Get started</button>`);
  }

  if (name === 'github') {
    const tokenUrl = `${info.github.webUrl}/settings/tokens/new?scopes=repo&description=WorkLog`;
    const have = ghReady();
    frame('Connect GitHub', `
      ${have ? `<div class="note">✓ Already connected${info.github.login ? ` as <b>${esc(info.github.login)}</b>` : ''}
        ${info.sources.githubToken === 'env' ? ' (from the <code>GITHUB_TOKEN</code> environment variable, which takes precedence over the config file)' : ''}.
        Paste a new token below only if you want to replace it.</div>` : ''}
      <ol>
        <li><a href="${esc(tokenUrl)}" target="_blank">Open the new-token page on GitHub Enterprise ↗</a>
          (it opens with the <b>repo</b> scope pre-selected).</li>
        <li>Pick an expiration, click <b>Generate token</b>, and copy it.</li>
        <li>If you see <b>Configure SSO</b> next to the token, authorize it for the <b>unity</b> org.</li>
      </ol>
      <label for="gh-token">Personal access token</label>
      <div class="row-inline"><input id="gh-token" type="password" placeholder="ghp_…" autocomplete="off" spellcheck="false">
        <button data-a="test">Test</button></div>
      <div class="status" id="gh-status"></div>
      <details><summary>Advanced</summary>
        <label for="gh-api">API URL</label><input id="gh-api" type="text" value="${esc(info.github.apiUrl)}">
      </details>`,
      `<button class="left" data-a="back">Back</button><button data-a="skip">Skip</button><button class="primary" data-a="save">${have ? 'Next' : 'Save & continue'}</button>`);
    $('#gh-token').focus();
  }

  if (name === 'jira') {
    const have = jiraReady();
    frame('Connect Jira', `
      ${have ? `<div class="note">✓ Already connected as <b>${esc(info.jira.email)}</b>.
        Fill these in only if you want to change them.</div>` : ''}
      <ol>
        <li><a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank">Open Atlassian API tokens ↗</a></li>
        <li>Click <b>Create API token</b>, name it "WorkLog", and copy it.</li>
      </ol>
      <label for="j-email">Atlassian account email</label>
      <input id="j-email" type="email" value="${esc(info.jira.email)}" placeholder="you@unity3d.com" autocomplete="off">
      <label for="j-token">API token</label>
      <div class="row-inline"><input id="j-token" type="password" autocomplete="off" spellcheck="false">
        <button data-a="test">Test</button></div>
      <div class="status" id="j-status"></div>
      <details><summary>Advanced</summary>
        <label for="j-url">Jira URL</label><input id="j-url" type="text" value="${esc(info.jira.baseUrl)}">
      </details>`,
      `<button class="left" data-a="back">Back</button><button data-a="skip">Skip</button><button class="primary" data-a="save">${have ? 'Next' : 'Save & continue'}</button>`);
    (info.jira.email ? $('#j-token') : $('#j-email')).focus();
  }

  if (name === 'repos') {
    frame('Repositories to track', `
      <p>WorkLog lists the local branches of these git checkouts in the branch picker, sorted by most recent activity.</p>
      <div id="repo-list"></div>
      <button data-a="add-repo" class="small">+ Add repo</button>`,
      `<button class="left" data-a="back">Back</button><button class="primary" data-a="save">Save & continue</button>`);
    paintRepos();
  }

  if (name === 'sync') {
    const sug = info.sync.suggestions;
    frame('Sync between your computers', `
      <p>To see the same notes and branches on every computer you work on, pick a folder that your cloud drive syncs
        (Google Drive, OneDrive, Dropbox, iCloud Drive…). Use the same folder on each computer.</p>
      <p class="muted">Each computer writes only its own subfolder, so they never overwrite each other. What's shared: your notes,
        and each computer's local branches with their change summaries. Tokens and settings stay on each computer.
        Use a drive your company allows for work data.</p>
      <label for="sync-dir">Sync folder</label>
      <div class="row-inline"><input id="sync-dir" type="text" placeholder="leave empty to keep this computer separate" spellcheck="false" value="${esc(info.sync.dir)}">
        <button data-a="test">Check</button></div>
      ${sug.length ? `<div class="muted" style="margin-top:6px">Found on this computer: ${sug.map((x, i) => `<a href="#" data-sug="${i}">${esc(x.label)}</a>`).join(' · ')}</div>` : ''}
      <div id="sync-status" class="status"></div>
      <label for="machine-name" style="margin-top:14px">This computer's name</label>
      <input id="machine-name" type="text" value="${esc(info.machine.name)}" placeholder="e.g. Work laptop">
      <div class="muted">Shown on notes and branches from this computer.</div>`,
      `<button class="left" data-a="back">Back</button><button data-a="skip">Skip</button><button class="primary" data-a="save">Save & continue</button>`);
    dlg.querySelectorAll('[data-sug]').forEach(a => a.onclick = e => { e.preventDefault(); $('#sync-dir').value = sug[+a.dataset.sug].path; act('test'); });
  }

  if (name === 'done') {
    const lines = [
      ghReady() ? `✓ GitHub connected${info.github.login ? ` as ${esc(info.github.login)}` : ''}` : '— GitHub skipped (PR tracking is off)',
      jiraReady() ? `✓ Jira connected as ${esc(info.jira.email)}` : '— Jira skipped (ticket tracking is off)',
      `✓ Tracking ${repos.length} repo${repos.length === 1 ? '' : 's'}: ${repos.map(r => esc(r.name)).join(', ')}`,
      info.sync.dir ? `✓ Syncing as <b>${esc(info.machine.name)}</b> through ${esc(info.sync.dir)}` : '— Not syncing with other computers',
    ];
    frame('You\'re all set', `<p>${lines.join('<br>')}</p>
      <p class="muted">A sync has started in the background. It may take a minute the first time.</p>
      <p class="muted">Tip: press <b>n</b> to write a note and <b>/</b> to search. Run <code>npm link</code> to get the <code>wl</code> command in your terminal.</p>`,
      `<button class="primary" data-a="finish">Open WorkLog</button>`);
  }
}

function paintRepos() {
  const host = $('#repo-list');
  host.innerHTML = '';
  repos.forEach((r, i) => {
    const row = document.createElement('div');
    row.className = 'repo';
    row.innerHTML = `<input type="text" placeholder="name" value="${esc(r.name)}">
      <input type="text" placeholder="~/src/unity" value="${esc(r.path)}" spellcheck="false">
      <button class="small" data-check>Check</button><button class="small" data-rm title="Remove">×</button>
      <div class="st status"></div>`;
    const [nameIn, pathIn] = row.querySelectorAll('input');
    const st = $('.st', row);
    const check = async () => {
      if (!pathIn.value.trim()) return status(st, 'info', '');
      status(st, 'info', 'checking…');
      const c = await post('/api/setup/check-repo', { path: pathIn.value.trim() });
      c.ok ? status(st, 'ok', `✓ git repo with ${c.branches} local branches`) : status(st, 'err', c.error);
    };
    nameIn.oninput = () => { r.name = nameIn.value; };
    pathIn.oninput = () => { r.path = pathIn.value; };
    pathIn.onchange = () => { if (!r.name) { r.name = pathIn.value.split('/').filter(Boolean).pop() || ''; nameIn.value = r.name; } check(); };
    $('[data-check]', row).onclick = check;
    $('[data-rm]', row).onclick = () => { repos.splice(i, 1); paintRepos(); };
    host.append(row);
    if (r.path) check();
  });
}

async function act(a) {
  const name = STEPS[step];
  if (a === 'close') { setSkipped('wizard', true); dlg.close(); return; }
  if (a === 'back') { step = Math.max(0, step - 1); return render(); }
  if (a === 'next') { step++; return render(); }
  if (a === 'add-repo') { repos.push({ name: '', path: '' }); paintRepos(); return; }
  if (a === 'finish') { dlg.close(); location.reload(); return; }

  if (a === 'skip') {
    setSkipped(name, true);
    step++; return render();
  }

  if (name === 'github' && (a === 'test' || a === 'save')) {
    const token = $('#gh-token').value.trim(), apiUrl = $('#gh-api').value.trim();
    const st = $('#gh-status');
    if (!token) {
      if (a === 'save' && ghReady()) { step++; return render(); }
      return status(st, 'err', 'Paste your token first.');
    }
    status(st, 'info', a === 'test' ? 'Testing…' : 'Testing and saving…');
    try {
      const t = await post('/api/setup/test-github', { token, apiUrl });
      if (!t.ok) return status(st, 'err', t.error);
      const scopeWarn = t.scopes != null && !/\brepo\b/.test(t.scopes) ? ` Warning: token scopes are "${t.scopes || 'none'}", so private repos may be missing; add the repo scope.` : '';
      status(st, 'ok', `✓ Authenticated as ${t.login}${t.name ? ` (${t.name})` : ''}.${scopeWarn}`);
      if (a === 'save') {
        await post('/api/setup/save', { github: { token, apiUrl } });
        setSkipped('github', false);
        info = await getJSON('/api/setup');
        step++; return render();
      }
    } catch (e) { status(st, 'err', e.message); }
  }

  if (name === 'jira' && (a === 'test' || a === 'save')) {
    const email = $('#j-email').value.trim(), token = $('#j-token').value.trim(), baseUrl = $('#j-url').value.trim();
    const st = $('#j-status');
    if (!token) {
      if (a === 'save' && jiraReady() && email === info.jira.email) { step++; return render(); }
      return status(st, 'err', !email ? 'Enter your email and token.' : 'Paste your API token.');
    }
    if (!email) return status(st, 'err', 'Enter your Atlassian account email.');
    status(st, 'info', a === 'test' ? 'Testing…' : 'Testing and saving…');
    try {
      const t = await post('/api/setup/test-jira', { email, token, baseUrl });
      if (!t.ok) return status(st, 'err', t.error);
      status(st, 'ok', `✓ Authenticated as ${t.name}.`);
      if (a === 'save') {
        await post('/api/setup/save', { jira: { email, token, baseUrl } });
        setSkipped('jira', false);
        info = await getJSON('/api/setup');
        step++; return render();
      }
    } catch (e) { status(st, 'err', e.message); }
  }

  if (name === 'sync' && (a === 'test' || a === 'save')) return actSync(a);

  if (name === 'repos' && a === 'save') {
    const clean = repos.filter(r => r.path.trim());
    if (!clean.length) { alert('Add at least one repo, or remove empty rows.'); return; }
    for (const r of clean) {
      const c = await post('/api/setup/check-repo', { path: r.path.trim() });
      if (!c.ok) { alert(`${r.path}: ${c.error}`); return; }
      if (!r.name.trim()) r.name = r.path.split('/').filter(Boolean).pop();
    }
    await post('/api/setup/save', { repos: clean });
    repos = clean;
    info = await getJSON('/api/setup');
    step++; return render();
  }
}

async function actSync(a) {
  const dir = $('#sync-dir').value.trim(), st = $('#sync-status');
  if (dir) {
    status(st, 'info', 'Checking…');
    const c = await post('/api/setup/check-sync', { dir });
    if (!c.ok) return status(st, 'err', c.error), false;
    status(st, 'ok', c.machines ? `✓ Writable. ${c.machines} computer${c.machines === 1 ? '' : 's'} already syncing here.` : '✓ Writable. This will be the first computer here.');
  } else status(st, 'info', '');
  if (a !== 'save') return true;
  try {
    await post('/api/setup/save', { sync: { dir }, machineName: $('#machine-name').value.trim() });
    info = await getJSON('/api/setup');
    step++; render();
  } catch (e) { status(st, 'err', e.message); }
}

dlg.addEventListener('click', e => { const b = e.target.closest('[data-a]'); if (b) { e.preventDefault(); act(b.dataset.a); } });
dlg.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); act('save'); }
});
dlg.addEventListener('cancel', () => setSkipped('wizard', true)); // Esc counts as "not now"

export async function openSetup({ auto = false } = {}) {
  info = await getJSON('/api/setup');
  repos = info.repos.map(r => ({ ...r }));
  if (auto) {
    // Jump straight to the first missing credential (after the welcome screen on true first run).
    const firstRun = !info.sources.githubToken && !info.sources.jiraToken;
    step = firstRun ? 0 : !ghReady() && !skipped('github') ? 1 : 2;
  } else step = 0;
  render();
  if (!dlg.open) dlg.showModal();
}
window.openSetup = openSetup;

$('#setup-btn').addEventListener('click', () => { setSkipped('wizard', false); openSetup(); });

// Auto-open when credentials are missing and the user hasn't chosen to skip them.
(async () => {
  info = await getJSON('/api/setup');
  const needGh = !ghReady() && !skipped('github');
  const needJira = !jiraReady() && !skipped('jira');
  if ((needGh || needJira) && !skipped('wizard')) openSetup({ auto: true });
})();
