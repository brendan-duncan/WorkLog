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
const STEPS = ['welcome', 'data', 'github', 'jira', 'repos', 'done'];
let info, step = 0, repos = [], dataMode = null, onlyData = false;
const nextAfterData = () => { step = onlyData ? STEPS.indexOf('done') : step + 1; };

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
      <p>Setup takes a few minutes:</p>
      <ol>
        <li><b>Data</b>: keep everything on this computer, or sync it between your computers through a shared folder like Google Drive</li>
        <li><b>GitHub</b> personal access token: for your PRs and review requests</li>
        <li><b>Jira</b> API token: for your assigned tickets</li>
        <li><b>Repos</b>: which git checkouts to track branches from</li>
      </ol>
      <p class="muted">Tokens are stored only on this computer, in <code>${esc(info.configPath)}</code>, and only you can read the file.
        You can skip any step and come back later with the ⚙ Settings button.</p>`,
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

  if (name === 'data') renderData();

  if (name === 'done') {
    const lines = [
      ghReady() ? `✓ GitHub connected${info.github.login ? ` as ${esc(info.github.login)}` : ''}` : '— GitHub skipped (PR tracking is off)',
      jiraReady() ? `✓ Jira connected as ${esc(info.jira.email)}` : '— Jira skipped (ticket tracking is off)',
      `✓ Tracking ${repos.length} repo${repos.length === 1 ? '' : 's'}: ${repos.map(r => esc(r.name)).join(', ')}`,
      info.sync.dir ? `✓ Syncing as <b>${esc(info.machine.name)}</b> through ${esc(info.sync.dir)}` : `✓ Data kept on this computer only, in ${esc(info.dataDir)}`,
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
  if (a === 'close') { setSkipped(name === 'data' ? 'data' : 'wizard', true); dlg.close(); return; }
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

  if (name === 'data' && (a === 'test' || a === 'save' || a === 'browse')) return actData(a);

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

// ---------- data: this computer only, or a shared folder ----------
const isWin = () => info.platform === 'win32';
const sep = () => isWin() ? '\\' : '/';

function driveHelp() {
  const mac = !isWin();
  return `<details class="help"><summary>How do I set up a shared folder?</summary>
    <p>Any folder that a sync app keeps the same on all your computers works. With <b>Google Drive</b>:</p>
    <ol>
      <li>Install <a href="https://www.google.com/drive/download/" target="_blank">Google Drive for desktop ↗</a> on each computer
        and sign in with the same account.</li>
      <li>${mac
        ? 'Google Drive appears in Finder under <b>Locations</b>. Your files are in <code>~/Library/CloudStorage/GoogleDrive-<i>you@company.com</i>/My Drive</code>.'
        : 'Google Drive appears in File Explorer as a drive, usually <code>G:</code>. Your files are in <code>G:\\My Drive</code>.'}</li>
      <li>Click the Google Drive suggestion above (or Browse) and use <code>My Drive${sep()}WorkLog</code>.
        WorkLog creates the folder if it doesn't exist.</li>
      <li>On your other computers, install WorkLog and choose the <b>same</b> folder here. Their path may look different
        (for example <code>G:\\My Drive\\WorkLog</code> on Windows and <code>…/My Drive/WorkLog</code> on a Mac); that's fine.</li>
    </ol>
    <p class="muted">Optional: in Google Drive's settings, <b>Streaming</b> mode is fine; WorkLog's files are small.
      If you work offline often, right-click the WorkLog folder and choose <b>Available offline</b>.</p>
    <p class="muted">OneDrive, Dropbox and iCloud Drive work the same way. A network share works too, as long as every computer can reach it.
      Use a drive your company allows for work data.</p>
  </details>`;
}

function renderData() {
  const sug = info.sync.suggestions;
  if (!dataMode) dataMode = info.sync.dir ? 'shared' : sug.length && !info.sync.asked ? 'shared' : 'local';
  const shared = dataMode === 'shared';
  frame('Where should WorkLog keep your data?', `
    <div class="choices">
      <label class="choice ${!shared ? 'on' : ''}"><input type="radio" name="dm" value="local" ${!shared ? 'checked' : ''}>
        <b>Only this computer</b><span>Everything stays in <code>${esc(info.dataDir)}</code>.</span></label>
      <label class="choice ${shared ? 'on' : ''}"><input type="radio" name="dm" value="shared" ${shared ? 'checked' : ''}>
        <b>Sync between my computers</b><span>Through a folder that Google Drive, OneDrive, Dropbox or iCloud keeps in sync.</span></label>
    </div>
    ${shared ? `
      <label for="sync-dir">Shared folder</label>
      <div class="row-inline"><input id="sync-dir" type="text" spellcheck="false" value="${esc(info.sync.dir)}"
          placeholder="${isWin() ? 'G:\\My Drive\\WorkLog' : '~/Library/CloudStorage/GoogleDrive-…/My Drive/WorkLog'}">
        ${window.worklogApp?.pickFolder ? '<button data-a="browse">Browse…</button>' : ''}<button data-a="test">Check</button></div>
      ${sug.length
        ? `<div class="sugs">Found on this computer: ${sug.map((x, i) => `<a href="#" data-sug="${i}">${esc(x.label)}</a>`).join(' · ')}</div>`
        : '<div class="sugs">No cloud drive found on this computer. See below for how to set one up.</div>'}
      <div id="data-status" class="status"></div>
      ${driveHelp()}
      <p class="muted">Your database stays on each computer; the shared folder only holds a small copy of each computer's notes and
        branch summaries, and each computer writes only its own subfolder. Tokens and settings are never shared.</p>
      <label for="machine-name">This computer's name</label>
      <input id="machine-name" type="text" value="${esc(info.machine.name)}" placeholder="e.g. Work laptop">
      <div class="muted">Shown on notes and branches from this computer.</div>`
    : `<p class="muted">You can turn on syncing later from ⚙ Settings. Notes you write before then will be synced too.</p>`}`,
    `${onlyData ? '<button class="left" data-a="close">Not now</button>' : '<button class="left" data-a="back">Back</button>'}<button class="primary" data-a="save">${shared ? 'Use this folder' : 'Continue'}</button>`);
  dlg.querySelectorAll('input[name=dm]').forEach(r => r.onchange = () => { dataMode = r.value; renderData(); });
  dlg.querySelectorAll('[data-sug]').forEach(a => a.onclick = e => { e.preventDefault(); $('#sync-dir').value = sug[+a.dataset.sug].path; actData('test'); });
  if (shared && info.sync.dir) actData('test');
}

async function actData(a) {
  if (dataMode === 'local') {
    if (a !== 'save') return;
    await post('/api/setup/save', { sync: { dir: '' } });
    info = await getJSON('/api/setup');
    nextAfterData(); return render();
  }
  const input = $('#sync-dir'), st = $('#data-status');
  if (a === 'browse') {
    const cur = input.value.trim(), sug = info.sync.suggestions[0]?.path;
    const picked = await window.worklogApp.pickFolder({ title: 'Choose the shared WorkLog folder', defaultPath: cur || (sug && sug.replace(/[\\/]WorkLog$/, '')) });
    if (!picked) return;
    // Picking the drive itself ("My Drive") rather than a folder in it: put WorkLog's files in a subfolder.
    input.value = /(My Drive|Google Drive|OneDrive[^\\/]*|Dropbox|com~apple~CloudDocs)$/.test(picked) ? picked + sep() + 'WorkLog' : picked;
    a = 'test';
  }
  const dir = input.value.trim();
  if (!dir) return status(st, 'err', 'Choose a folder, or pick "Only this computer".');
  status(st, 'info', 'Checking…');
  const c = await post('/api/setup/check-sync', { dir });
  if (!c.ok) return status(st, 'err', c.error);
  const names = c.machines.map(m => m.name);
  status(st, 'ok', names.length
    ? `✓ Found ${names.length} other computer${names.length === 1 ? '' : 's'} syncing here: ${names.join(', ')}.`
    : '✓ Ready. This is the first computer using this folder; choose the same folder on your other computers.');
  if (a !== 'save') return;
  try {
    await post('/api/setup/save', { sync: { dir }, machineName: $('#machine-name').value.trim() });
    info = await getJSON('/api/setup');
    nextAfterData(); render();
  } catch (e) { status(st, 'err', e.message); }
}

dlg.addEventListener('click', e => { const b = e.target.closest('[data-a]'); if (b) { e.preventDefault(); act(b.dataset.a); } });
dlg.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); act('save'); }
});
dlg.addEventListener('cancel', () => setSkipped(STEPS[step] === 'data' ? 'data' : 'wizard', true)); // Esc counts as "not now"

export async function openSetup({ auto = false } = {}) {
  info = await getJSON('/api/setup');
  repos = info.repos.map(r => ({ ...r }));
  if (auto) {
    // Jump straight to the first missing credential (after the welcome screen on true first run).
    const firstRun = !info.sources.githubToken && !info.sources.jiraToken;
    const at = n => STEPS.indexOf(n);
    onlyData = !firstRun && !info.sync.asked && ghReady() && (jiraReady() || skipped('jira'));
    step = firstRun ? 0 : !info.sync.asked ? at('data') : !ghReady() && !skipped('github') ? at('github') : at('jira');
  } else { step = 0; onlyData = false; }
  dataMode = null;
  render();
  if (!dlg.open) dlg.showModal();
}

$('#setup-btn').addEventListener('click', () => { location.hash = 'settings'; });
window.openSetup = () => { setSkipped('wizard', false); openSetup(); };

// Auto-open when credentials are missing and the user hasn't chosen to skip them.
(async () => {
  info = await getJSON('/api/setup');
  const needGh = !ghReady() && !skipped('github');
  const needJira = !jiraReady() && !skipped('jira');
  const needData = !info.sync.asked && !skipped('data'); // existing installs get asked once
  // The data question is asked once even if the wizard was dismissed before it existed.
  if (((needGh || needJira) && !skipped('wizard')) || needData) openSetup({ auto: true });
})();
