// Quick-note popup shown by the desktop app's global hotkey.
// `window.worklogQuick` comes from electron/quick-preload.cjs; the page also works in a browser for testing.
import { $, api, post, ctx, loadBranches, combo } from './common.js';

const bridge = window.worklogQuick || { hide: () => {}, resize: () => {}, onShow: () => {} };
const body = $('#q-body'), status = $('#q-status');
let kind = 'note';

const branch = combo($('#q-branch'), { placeholder: 'no branch — type to pick one' });

function setKind(k) {
  kind = k;
  for (const b of $('#q-kind').children) b.classList.toggle('on', b.dataset.kind === k);
}
$('#q-kind').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { setKind(b.dataset.kind); body.focus(); } });

function setStatus(text, cls = '') { status.textContent = text; status.className = 'muted ' + cls; }

// Default to the branch that's checked out right now (like the `wl` CLI), unless a draft is in progress.
async function prepare() {
  setStatus('');
  body.focus();
  try {
    const st = await api('/api/state');
    ctx.repos = st.repos;
    if (!body.value.trim()) {
      const cur = st.repos.find(r => r.current && r.current !== 'HEAD');
      branch.value = cur ? { repo: cur.name, name: cur.current } : null;
    }
    loadBranches();
  } catch (e) { setStatus(`Can't reach WorkLog: ${e.message}`, 'err'); }
}

let saving = false;
async function save() {
  const text = body.value.trim();
  if (!text || saving) return;
  saving = true;
  try {
    const br = branch.value;
    await post('/api/notes', { body: text, kind, repo: br?.repo ?? null, branch: br?.name ?? null });
    body.value = '';
    setKind('note');
    setStatus(`Saved${br ? ` on ${br.name}` : ''} ✓`, 'ok');
    setTimeout(() => bridge.hide(), 450);
  } catch (e) {
    setStatus(`Not saved: ${e.message}`, 'err');
  } finally { saving = false; }
}

body.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); save(); }
});

document.addEventListener('keydown', e => {
  const mod = e.metaKey || e.ctrlKey;
  if (e.key === 'Escape') {
    // Escape in the branch picker just returns to the note; otherwise it dismisses the window (draft is kept).
    if (e.target.closest('.combo')) { setTimeout(() => body.focus(), 0); return; }
    e.preventDefault(); bridge.hide();
  } else if (mod && /^[1-4]$/.test(e.key)) {
    e.preventDefault(); setKind(['note', 'conversation', 'decision', 'todo'][+e.key - 1]);
  } else if (mod && e.key.toLowerCase() === 'b') {
    e.preventDefault(); branch.focus();
  } else if (mod && e.key === 'Enter') {
    e.preventDefault(); save();
  }
});

// Keep the native window sized to the content (the branch list grows it while open).
new ResizeObserver(() => bridge.resize(Math.ceil($('#quick').getBoundingClientRect().height))).observe($('#quick'));

bridge.onShow(prepare);
prepare();
