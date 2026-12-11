import { $, esc, h, api, post, ago, dayLabel, timeOf, ctx, repoLabel, loadBranches, combo } from './common.js';
import { viewSettings } from './settings.js';

let STATE = { github: {}, jira: {}, repos: [] };

function linkify(text, hl) {
  let s = esc(text);
  const gh = STATE.github, jira = STATE.jira;
  s = s.replace(/https?:\/\/[^\s<]+/g, u => `<a href="${u}" target="_blank">${u}</a>`);
  if (jira.baseUrl) s = s.replace(/(^|[^\w/>-])([A-Z][A-Z0-9]{1,9}-\d+)\b/g, (m, p, k) => `${p}<a href="${jira.baseUrl}/browse/${k}" target="_blank">${k}</a>`);
  if (gh.webUrl && gh.defaultRepo) s = s.replace(/(^|[^\w/&])(PR\s*#?|#)(\d{3,})\b/gi, (m, p, pre, n) => `${p}<a href="${gh.webUrl}/${gh.defaultRepo}/pull/${n}" target="_blank">${pre}${n}</a>`);
  if (hl) {
    const words = (hl.match(/[\p{L}\p{N}_]+/gu) || []).filter(w => w.length > 1);
    if (words.length) {
      const re = new RegExp(`(?![^<]*>)(${words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
      s = s.replace(re, '<mark>$1</mark>');
    }
  }
  return s;
}

const branchChip = (repo, name, machine = '') => name
  ? `<span class="chip branch" data-branch="${esc(name)}" data-repo="${esc(repo || '')}" data-machine="${esc(machine)}" title="${esc(name)}">${esc(repoLabel(repo) + name)}</span>` : '';

// Computer labels, shown once more than one computer shares the sync folder.
const multi = () => (STATE.machines || []).length > 1;
const machineName = id => (STATE.machines || []).find(m => m.id === id)?.name || 'another computer';
const isHere = id => !id || id === STATE.machine?.id;
const machineChip = (id, { always = false } = {}) => multi() && (always || !isHere(id))
  ? `<span class="chip machine" title="Computer">${esc(machineName(id))}</span>` : '';
let branchMachine = null; // which computer's copy the branch page shows

// ---------- composer ----------
let kind = 'note';
const saved = JSON.parse(localStorage.getItem('wl.branch') || 'null');
const noteBranch = combo($('#note-branch'), {
  value: saved,
  placeholder: 'none — type to pick a branch',
  onChange: v => localStorage.setItem('wl.branch', JSON.stringify(v)),
});
$('#kind-picker').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  kind = b.dataset.kind;
  for (const x of $('#kind-picker').children) x.classList.toggle('on', x === b);
});
async function saveNote() {
  const body = $('#note-body').value.trim();
  if (!body) return;
  const br = noteBranch.value;
  await post('/api/notes', { body, kind, repo: br?.repo ?? null, branch: br?.name ?? null });
  $('#note-body').value = '';
  route();
}
$('#save-note').addEventListener('click', saveNote);
$('#note-body').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveNote(); }
  if (e.key === 'Escape') e.target.blur();
});

// ---------- rows ----------
function prRow(p, { actions = true } = {}) {
  const state = p.draft && p.state === 'open' ? 'draft' : p.state;
  const decision = p.review_decision === 'approved' ? '<span class="chip good">approved</span>'
    : p.review_decision === 'changes_requested' ? '<span class="chip bad">changes requested</span>' : '';
  const isNew = p.state === 'open' && (!p.seen_updated_at || p.updated_at > p.seen_updated_at);
  const el = h(`<div class="row">
    <div class="main">
      <div class="title"><a href="${esc(p.url)}" target="_blank">${esc(p.title)}</a></div>
      <div class="sub">
        <span class="chip ${state}">${state}</span> ${decision}
        ${p.review_direct ? '<span class="chip warn">review requested</span>' : p.review_team ? '<span class="chip">team review</span>' : ''}
        ${isNew && actions ? '<span class="chip warn">new activity</span>' : ''}
        #${p.number} · ${esc(p.author || '')} · ${p.merged_at ? 'merged ' + ago(p.merged_at) : 'updated ' + ago(p.updated_at)}
        ${p.head_ref ? ' · ' + branchChip(STATE.repos[0]?.name, p.head_ref) : ''}
        ${p.base_ref ? ` → <span class="chip">${esc(p.base_ref)}</span>` : ''}
      </div>
      <div class="landed"></div>
    </div>
    <div class="actions"></div></div>`);
  const act = $('.actions', el);
  if (p.state === 'merged' && p.merge_sha) {
    const b = h('<button class="small" title="Check which trunk/release branches contain the merge commit">Where did it land?</button>');
    b.onclick = async () => {
      b.disabled = true; b.textContent = 'checking…';
      try {
        const r = await api(`/api/landed?sha=${p.merge_sha}`);
        $('.landed', el).innerHTML = !r.known ? '<span class="muted">Merge commit not in your local clone — git fetch, then retry.</span>'
          : r.branches.length ? 'Contained in: ' + r.branches.map(x => `<span class="chip good">${esc(x)}</span>`).join(' ')
          : '<span class="muted">Not in trunk or any release staging branch yet.</span>';
      } catch (e) { $('.landed', el).textContent = e.message; }
      b.remove();
    };
    act.append(b);
  }
  if (actions && p.state === 'open') {
    if (isNew) act.append(btn('Seen', () => post('/api/seen', { type: 'pr', key: p.key }).then(route)));
    act.append(snoozeBtn('pr', p.key));
  }
  return el;
}

function jiraRow(j, { actions = true } = {}) {
  const isNew = !j.resolved_at && (!j.seen_updated_at || j.updated_at > j.seen_updated_at);
  const cat = j.status_category === 'done' ? 'good' : j.status_category === 'indeterminate' ? 'open' : '';
  const overdue = j.due && !j.resolved_at && j.due <= new Date().toISOString().slice(0, 10);
  const el = h(`<div class="row">
    <div class="main">
      <div class="title"><a href="${esc(j.url)}" target="_blank">${esc(j.key)}</a> ${esc(j.summary)}</div>
      <div class="sub">
        <span class="chip ${cat}">${esc(j.status || '')}</span>
        ${j.priority ? `<span class="chip">${esc(j.priority)}</span>` : ''}
        ${j.due ? `<span class="chip ${overdue ? 'bad' : 'warn'}">due ${esc(j.due)}</span>` : ''}
        ${isNew && actions ? '<span class="chip warn">new activity</span>' : ''}
        ${!j.assigned ? '<span class="chip">no longer assigned</span>' : ''}
        ${esc(j.issue_type || '')} · ${j.resolved_at ? 'resolved ' + ago(j.resolved_at) : 'updated ' + ago(j.updated_at)}
      </div>
    </div>
    <div class="actions"></div></div>`);
  if (actions && !j.resolved_at) {
    const act = $('.actions', el);
    act.append(btn('+ note', () => { $('#note-body').value = `${j.key}: `; $('#note-body').focus(); }));
    if (isNew) act.append(btn('Seen', () => post('/api/seen', { type: 'jira', key: j.key }).then(route)));
    act.append(snoozeBtn('jira', j.key));
  }
  return el;
}

function btn(label, fn, cls = 'small') { const b = h(`<button class="${cls}">${esc(label)}</button>`); b.onclick = fn; return b; }
function snoozeBtn(type, key) {
  const s = h(`<select class="small" title="Hide from Attention for a while"><option value="">Snooze…</option>
    <option value="1">1 day</option><option value="3">3 days</option><option value="7">1 week</option><option value="30">1 month</option></select>`);
  s.style.fontSize = '12px'; s.style.padding = '1px 4px';
  s.onchange = () => s.value && post('/api/snooze', { type, key, days: +s.value }).then(route);
  return s;
}

function noteEl(n, hl) {
  const el = h(`<div class="note ${n.done ? 'done' : ''}">
    <div class="time">${timeOf(n.created_at)}</div>
    <div class="main" style="flex:1;min-width:0">
      <div class="body">${linkify(n.body, hl)}</div>
      <div class="meta">
        ${n.kind !== 'note' ? `<span class="chip kind-${n.kind}">${n.kind}</span>` : ''}
        ${branchChip(n.repo, n.branch)} ${machineChip(n.machine, { always: true })}
        <span class="actions"></span>
      </div>
    </div></div>`);
  const act = $('.actions', el);
  if (n.kind === 'todo') act.append(btn(n.done ? 'Undo' : 'Done', () => api(`/api/notes?id=${n.id}`, { method: 'PUT', body: { done: !n.done } }).then(route), 'link'));
  act.append(btn('Edit', () => editNote(el, n), 'link'));
  act.append(btn('Delete', async () => { if (confirm('Delete this note?')) { await api(`/api/notes?id=${n.id}`, { method: 'DELETE' }); route(); } }, 'link'));
  return el;
}

function editNote(el, n) {
  const box = h(`<div style="flex:1"><textarea rows="4"></textarea>
    <div class="composer-bar"><div class="b" style="flex:1;display:flex"></div>
      <select class="k"><option>note</option><option>conversation</option><option>decision</option><option>todo</option></select>
      <button class="primary">Save</button><button class="cancel">Cancel</button></div></div>`);
  $('textarea', box).value = n.body;
  $('.k', box).value = n.kind;
  const c = combo($('.b', box), { value: n.branch ? { repo: n.repo, name: n.branch } : null, placeholder: 'none' });
  $('.primary', box).onclick = async () => {
    await api(`/api/notes?id=${n.id}`, { method: 'PUT', body: { body: $('textarea', box).value, kind: $('.k', box).value, repo: c.value?.repo ?? null, branch: c.value?.name ?? null } });
    route();
  };
  $('.cancel', box).onclick = route;
  $('.main', el).replaceWith(box);
  $('textarea', box).focus();
}

function notesGrouped(notes, hl) {
  const wrap = document.createElement('div');
  if (!notes.length) { wrap.append(h('<div class="list"><div class="empty">No notes.</div></div>')); return wrap; }
  let day, list;
  for (const n of notes) {
    const d = dayLabel(n.created_at);
    if (d !== day) { day = d; wrap.append(h(`<div class="day">${esc(d)}</div>`)); list = h('<div class="list"></div>'); wrap.append(list); }
    list.append(noteEl(n, hl));
  }
  return wrap;
}

function section(title, items, rowFn, { empty = null, collapsed = false } = {}) {
  const frag = document.createDocumentFragment();
  if (!items.length && empty === null) return frag;
  frag.append(h(`<h2>${esc(title)} <span class="count">(${items.length})</span></h2>`));
  const list = h('<div class="list"></div>');
  if (!items.length) list.append(h(`<div class="empty">${esc(empty)}</div>`));
  const shown = collapsed ? items.slice(0, 5) : items;
  for (const it of shown) list.append(rowFn(it));
  if (shown.length < items.length) {
    const more = btn(`Show ${items.length - shown.length} more`, () => { more.parentElement.remove(); for (const it of items.slice(5)) list.append(rowFn(it)); }, 'link');
    list.append(h('<div class="row"></div>')); list.lastChild.append(more);
  }
  frag.append(list);
  return frag;
}

// Where the branch lives: never pushed, remote deleted, unpushed commits.
function remoteChip(b) {
  if (!isHere(b.machine)) return machineChip(b.machine) + (b.exists_locally ? '' : ' <span class="chip">deleted there</span>');
  if (!b.exists_locally) return '<span class="chip">deleted locally</span>';
  if (b.track === '[gone]') return '<span class="chip" title="The remote branch was deleted">remote deleted</span>';
  if (!b.upstream && !b.remote_ref) return '<span class="chip warn" title="Never pushed: only on this computer">local only</span>';
  const ahead = b.track?.match(/ahead (\d+)/)?.[1];
  return ahead ? `<span class="chip warn">${ahead} unpushed</span>` : '';
}

const SNIP = s => esc(s || '').replace(/«/g, '<mark>').replace(/»/g, '</mark>').replace(/\n/g, ' · ');

function branchRow(b, { review = false } = {}) {
  const prs = b.prs.map(p => `<a href="${esc(p.url)}" target="_blank" class="chip ${p.draft && p.state === 'open' ? 'draft' : p.state}">#${p.number} ${p.state}</a>`).join(' ');
  const match = b.match ? `<div class="sub match">${b.match.subjects ? SNIP(b.match.subjects) : ''}${b.match.paths ? ' <code>' + SNIP(b.match.paths) + '</code>' : ''}</div>` : '';
  const why = review && b.review ? `<div class="sub"><span class="chip ${{ safe: 'good', check: 'warn', local: 'bad' }[b.review.group] || ''}">${esc(b.review.label)}</span> ${esc(b.review.reason)}</div>` : '';
  const el = h(`<div class="row">
    <div class="main">
      <div class="title">${branchChip(b.repo, b.name, b.machine)} ${review ? '' : remoteChip(b)} ${b.archived ? '<span class="chip">archived</span>' : ''}</div>
      ${why}
      ${b.summary ? `<div class="sub summary">${esc(b.summary)}</div>` : ''}
      <div class="sub">${prs || (review ? '' : '<span class="chip warn">no PR</span>')}${prs || !review ? ' · ' : ''}last commit ${ago(b.last_commit)}${b.note_count ? ` · ${b.note_count} notes, last ${ago(b.last_note)}` : ''} · <span title="last commit message">${esc(b.last_subject || '')}</span></div>
      ${match}
    </div>
    <div class="actions"></div></div>`);
  $('.actions', el).append(btn('+ note', () => { noteBranch.value = { repo: b.repo, name: b.name }; localStorage.setItem('wl.branch', JSON.stringify(noteBranch.value)); $('#note-body').focus(); }));
  $('.actions', el).append(btn(b.archived ? 'Unarchive' : 'Archive', () => post('/api/branch/archive', { repo: b.repo, name: b.name, archived: !b.archived }).then(route)));
  return el;
}

// ---------- views ----------
const view = $('#view');

function setupHint() {
  const miss = [];
  if (!STATE.github.configured) miss.push('GitHub (PR tracking)');
  if (!STATE.jira.configured) miss.push('Jira (ticket tracking)');
  if (!miss.length) return null;
  const el = h(`<div class="hint">Not connected yet: ${miss.join(' and ')}. <button class="small">Open setup</button></div>`);
  $('button', el).onclick = () => window.openSetup?.();
  return el;
}

async function viewAttention() {
  const a = await api('/api/attention');
  const total = a.reviewDirect.length + a.changesRequested.length + a.prActivity.length + a.jiraActivity.length + a.jiraDue.length;
  $('#att-count').textContent = total || '';
  view.innerHTML = '';
  const hint = setupHint(); if (hint) view.append(hint);
  const res = STATE.lastSyncResult || {};
  for (const [k, v] of Object.entries(res)) if (v?.error) view.append(h(`<div class="hint">${esc(k)} sync failed: ${esc(v.error)}</div>`));

  view.append(section('Review requested from you', a.reviewDirect, prRow, { empty: STATE.github.configured ? 'Nothing waiting on your review.' : null }));
  view.append(section('Your PRs: changes requested', a.changesRequested, prRow));
  view.append(section('Your PRs: approved — ready to merge?', a.approved, prRow));
  view.append(section('PR activity since you last looked', a.prActivity, prRow));
  view.append(section('Jira: due soon / overdue', a.jiraDue, jiraRow));
  view.append(section('Jira: new activity', a.jiraActivity, jiraRow));
  view.append(section(`Your open PRs quiet for ${a.staleDays.pr}+ days`, a.stalePRs, prRow));
  view.append(section(`Jira tickets untouched for ${a.staleDays.jira}+ days`, a.jiraStale, jiraRow, { collapsed: true }));
  view.append(section('Open todos', a.todos, n => { const l = h('<div></div>'); l.append(noteEl(n)); return l.firstChild; }));
  view.append(section('Branches with recent work but no PR', a.branchesNoPR, branchRow));
  const br = a.branchReview || {};
  if (br.safe || br.local) {
    const parts = [br.safe && `${br.safe} look safe to delete`, br.check && `${br.check} to check`, br.local && `${br.local} never pushed (only on this computer)`].filter(Boolean);
    const el = h(`<div class="hint">Local branches: ${parts.join(', ')}. <button class="small">Review branches</button></div>`);
    $('button', el).onclick = () => { branchFilter.show = 'review'; if (location.hash === '#branches') route(); else location.hash = 'branches'; };
    view.append(el);
  }
  view.append(section('Team review requests', a.reviewTeam, prRow, { collapsed: true }));
  if (!view.querySelector('.list')) view.append(h('<div class="list"><div class="empty">All clear. Nothing needs your attention.</div></div>'));
}

let logFilter = { branch: null, kind: '', q: '' };
async function viewLog() {
  view.innerHTML = '';
  const bar = h(`<div class="toolbar">
    <span class="muted">branch</span><div class="bf" style="width:340px;display:flex"></div>
    <select class="kf"><option value="">all kinds</option><option>note</option><option>conversation</option><option>decision</option><option>todo</option></select>
    <input type="search" class="qf" placeholder="filter text…" style="width:220px">
  </div>`);
  view.append(bar);
  const results = h('<div></div>'); view.append(results);
  const bf = combo($('.bf', bar), {
    value: logFilter.branch, placeholder: 'all branches',
    extra: [{ label: '(notes with no branch)', name: '__none__' }],
    onChange: v => { logFilter.branch = v; load(); },
  });
  $('.kf', bar).value = logFilter.kind;
  $('.kf', bar).onchange = e => { logFilter.kind = e.target.value; load(); };
  $('.qf', bar).value = logFilter.q;
  let t; $('.qf', bar).oninput = e => { clearTimeout(t); t = setTimeout(() => { logFilter.q = e.target.value; load(); }, 200); };
  async function load() {
    const p = new URLSearchParams({ limit: 500 });
    if (logFilter.branch) { p.set('branch', logFilter.branch.name); if (logFilter.branch.repo) p.set('repo', logFilter.branch.repo); }
    if (logFilter.kind) p.set('kind', logFilter.kind);
    if (logFilter.q) p.set('q', logFilter.q);
    const notes = await api('/api/notes?' + p);
    results.innerHTML = ''; results.append(notesGrouped(notes, logFilter.q));
  }
  void bf;
  await load();
}

let branchFilter = { q: '', show: 'active' };

async function viewReview() {
  view.innerHTML = '<div class="toolbar"><span class="muted">Reviewing local branches… (the first run reads every branch\'s history)</span></div>';
  const r = await api('/api/review');
  view.innerHTML = '';
  const bar = h(`<div class="toolbar"><div class="seg"><button data-s="active">Active</button><button data-s="all">All</button>
    <button data-s="archived">Archived</button><button data-s="review" class="on">Review</button></div>
    <span class="muted">Every local branch, sorted into what can be cleaned up. Notes and the change summary stay after you delete a branch.</span></div>`);
  $('.seg', bar).onclick = e => { const b = e.target.closest('button'); if (b) { branchFilter.show = b.dataset.s; viewBranches(); } };
  view.append(bar);
  for (const repo of r.repos) {
    if (r.repos.length > 1) view.append(h(`<h1 class="machine-head">${esc(repo.machine || '')}${repo.peer ? '' : ' (this computer)'} · ${esc(repo.name)}
      <span class="count">${esc(repo.path || (repo.peer ? 'as reviewed on that computer' : ''))}</span></h1>`));
    for (const g of repo.groups) {
      view.append(h(`<h2>${esc(g.title)} <span class="count">(${g.branches.length})</span></h2>`));
      if (g.hint) view.append(h(`<div class="muted" style="margin:-4px 0 8px">${esc(g.hint)}</div>`));
      const list = h('<div class="list"></div>');
      for (const b of g.branches) list.append(branchRow(b, { review: true }));
      view.append(list);
      if (g.id === 'safe' && !repo.peer) {
        const cmd = `git -C ${repo.path} branch -D ${g.branches.map(b => b.name).join(' ')}`;
        const box = h(`<div class="cmd"><code></code></div>`);
        $('code', box).textContent = cmd;
        box.append(btn('Copy command', e => { navigator.clipboard.writeText(cmd); e.target.textContent = 'Copied ✓'; }));
        view.append(box);
      }
    }
  }
}

async function viewBranches() {
  if (branchFilter.show === 'review') return viewReview();
  const all = await loadBranches();
  view.innerHTML = '';
  const bar = h(`<div class="toolbar"><input type="search" placeholder="filter branches…" style="width:300px">
    <div class="seg"><button data-s="active">Active</button><button data-s="all">All</button><button data-s="archived">Archived</button><button data-s="review">Review</button></div>
    <select class="mf" title="Computer"></select>
    <span class="muted">Sorted by most recent commit or note.</span></div>`);
  view.append(bar);
  const mf = $('.mf', bar);
  if (multi()) {
    mf.innerHTML = '<option value="">All computers</option>' + STATE.machines.map(m => `<option value="${esc(m.id)}">${esc(m.name)}${m.self ? ' (this one)' : ''}</option>`).join('');
    mf.value = branchFilter.machine || '';
    mf.onchange = () => { branchFilter.machine = mf.value; paint(); };
  } else mf.remove();
  const list = h('<div class="list"></div>'); view.append(list);
  const inp = $('input', bar); inp.value = branchFilter.q;
  const paint = () => {
    for (const b of $('.seg', bar).children) b.classList.toggle('on', b.dataset.s === branchFilter.show);
    const parts = branchFilter.q.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = all.filter(b => parts.every(p => b.name.toLowerCase().includes(p)))
      .filter(b => !branchFilter.machine || b.machine === branchFilter.machine)
      .filter(b => branchFilter.show === 'all' || (branchFilter.show === 'archived' ? b.archived : !b.archived && (b.exists_locally || b.note_count)));
    list.innerHTML = '';
    if (!rows.length) list.append(h('<div class="empty">No branches.</div>'));
    for (const b of rows) list.append(branchRow(b));
  };
  inp.oninput = () => { branchFilter.q = inp.value; paint(); };
  $('.seg', bar).onclick = e => { const b = e.target.closest('button'); if (b) { branchFilter.show = b.dataset.s; b.dataset.s === 'review' ? viewReview() : paint(); } };
  paint();
  inp.focus();
}

async function viewBranch(repo, name) {
  const d = await api(`/api/branch?repo=${encodeURIComponent(repo)}&name=${encodeURIComponent(name)}${branchMachine ? '&machine=' + encodeURIComponent(branchMachine) : ''}`);
  view.innerHTML = '';
  const b = d.branch;
  const head = h(`<div><div class="detail-head"><a href="#branches">← branches</a><h3>${esc(repoLabel(repo) + name)}</h3>
    ${b.machine ? remoteChip(b) : ''}
    ${multi() && d.machines.length ? `<span class="muted">on ${d.machines.map(m => `<a href="#" data-m="${esc(m)}" class="${m === b.machine ? 'on' : ''}">${esc(machineName(m))}</a>`).join(', ')}</span>` : ''}</div>
    <div class="muted">${b.last_commit ? `Last commit ${ago(b.last_commit)}: ${esc(b.last_subject || '')}` : ''}</div></div>`);
  const add = btn('+ note on this branch', () => { noteBranch.value = { repo, name }; localStorage.setItem('wl.branch', JSON.stringify(noteBranch.value)); $('#note-body').focus(); });
  head.append(add);
  view.append(head);
  view.append(section('Pull requests', d.prs, p => prRow(p, { actions: false }), { empty: 'No PRs found for this branch.' }));
  view.append(h(`<h2>Notes <span class="count">(${d.notes.length})</span></h2>`));
  view.append(notesGrouped(d.notes));
  const a = d.analysis;
  if (a?.log?.length) {
    const total = Object.values(a.kinds).reduce((s, n) => s + n, 0) || 1;
    const kinds = Object.entries(a.kinds).sort((x, y) => y[1] - x[1]).map(([k, n]) => `<span class="chip">${esc(k)} ${Math.round(100 * n / total)}%</span>`).join(' ');
    const authors = a.authors.map(x => `${esc(x.name)} (${x.commits})`).join(', ');
    view.append(h(`<div><h2>Changes</h2><div class="muted">${esc(a.summary)}</div>
      <div class="sub" style="margin:6px 0">${kinds}</div><div class="muted">By ${authors}. Analyzed ${ago(a.analyzed_at)}.</div></div>`));
    view.append(section('Areas', a.areas.slice(0, 12), x => h(`<div class="row"><div class="main"><code>${esc(x.path)}</code></div><div class="muted">${x.lines} lines</div></div>`)));
    view.append(section('Commits', a.log, c => h(`<div class="row"><div class="main"><div class="title">${linkify(c.subject)}</div>
      <div class="sub"><code>${c.sha.slice(0, 10)}</code> · ${ago(c.date)}</div></div></div>`), { collapsed: a.log.length > 8 }));
    view.append(section('Files', a.file_list, x => h(`<div class="row"><div class="main"><code>${esc(x.path)}</code></div>
      <div class="muted"><span style="color:var(--good)">+${x.ins}</span> <span style="color:var(--bad)">−${x.del}</span></div></div>`), { collapsed: true }));
  }
}

let prFilter = 'open';
async function viewPRs() {
  const rows = await api('/api/prs?filter=' + prFilter);
  view.innerHTML = '';
  const hint = !STATE.github.configured && setupHint(); if (hint) view.append(hint);
  const bar = h(`<div class="toolbar"><div class="seg">
    <button data-f="open">All open</button><button data-f="mine">Mine</button><button data-f="review">Review requests</button>
    <button data-f="involved">Involved</button><button data-f="done">Mine, merged/closed</button></div></div>`);
  for (const b of $('.seg', bar).children) b.classList.toggle('on', b.dataset.f === prFilter);
  $('.seg', bar).onclick = e => { const b = e.target.closest('button'); if (b) { prFilter = b.dataset.f; viewPRs(); } };
  view.append(bar);
  const list = h('<div class="list"></div>');
  if (!rows.length) list.append(h('<div class="empty">None.</div>'));
  for (const p of rows) list.append(prRow(p));
  view.append(list);
}

let jiraFilter = 'open';
async function viewJira() {
  const rows = await api('/api/jira?filter=' + jiraFilter);
  view.innerHTML = '';
  const hint = !STATE.jira.configured && setupHint(); if (hint) view.append(hint);
  const bar = h(`<div class="toolbar"><div class="seg"><button data-f="open">Assigned to me</button><button data-f="done">Resolved (120d)</button><button data-f="all">All</button></div></div>`);
  for (const b of $('.seg', bar).children) b.classList.toggle('on', b.dataset.f === jiraFilter);
  $('.seg', bar).onclick = e => { const b = e.target.closest('button'); if (b) { jiraFilter = b.dataset.f; viewJira(); } };
  view.append(bar);
  const list = h('<div class="list"></div>');
  if (!rows.length) list.append(h('<div class="empty">None.</div>'));
  for (const j of rows) list.append(jiraRow(j));
  view.append(list);
}

async function viewSearch(q) {
  const r = await api('/api/search?q=' + encodeURIComponent(q));
  view.innerHTML = '';
  view.append(h(`<div class="toolbar"><span>Results for <b>${esc(q)}</b></span></div>`));
  view.append(section('Branches', r.branches, branchRow));
  view.append(section('Pull requests', r.prs, p => prRow(p, { actions: false })));
  view.append(section('Jira', r.jira, j => jiraRow(j, { actions: false })));
  view.append(h(`<h2>Notes <span class="count">(${r.notes.length})</span></h2>`));
  view.append(notesGrouped(r.notes, q));
  const commits = h('<div><h2>Git commits</h2></div>');
  const cb = btn('Search commit messages on your local branches + trunk', async () => {
    cb.disabled = true; cb.textContent = 'searching git log… (can take a bit on a big repo)';
    try {
      const cs = await api('/api/commits?q=' + encodeURIComponent(q));
      const list = h('<div class="list"></div>');
      if (!cs.length) list.append(h('<div class="empty">No matching commits.</div>'));
      for (const c of cs) {
        const row = h(`<div class="row"><div class="main"><div class="title">${linkify(c.subject, q)}</div>
          <div class="sub"><code>${c.sha.slice(0, 10)}</code> · ${esc(c.author)} · ${ago(c.date)} ${c.refs ? '· ' + esc(c.refs) : ''}</div>
          <div class="landed"></div></div><div class="actions"></div></div>`);
        const lb = btn('Where did it land?', async () => {
          lb.textContent = 'checking…'; lb.disabled = true;
          const l = await api('/api/landed?sha=' + c.sha);
          $('.landed', row).innerHTML = l.branches.length ? 'Contained in: ' + l.branches.map(x => `<span class="chip good">${esc(x)}</span>`).join(' ') : '<span class="muted">Not in trunk or any release staging branch.</span>';
          lb.remove();
        });
        $('.actions', row).append(lb);
        list.append(row);
      }
      cb.replaceWith(list);
    } catch (e) { cb.textContent = e.message; }
  });
  commits.append(cb);
  view.append(commits);
}

// ---------- routing ----------
async function route() {
  const hash = decodeURIComponent(location.hash.slice(1)) || 'attention';
  const [tab, ...rest] = hash.split('/');
  for (const b of $('#tabs').children) b.classList.toggle('on', b.dataset.tab === tab || (tab === 'branch' && b.dataset.tab === 'branches'));
  try {
    if (tab === 'log') await viewLog();
    else if (tab === 'branches') await viewBranches();
    else if (tab === 'branch') await viewBranch(rest[0], rest.slice(1).join('/'));
    else if (tab === 'prs') await viewPRs();
    else if (tab === 'jira') await viewJira();
    else if (tab === 'search') await viewSearch(rest.join('/'));
    else if (tab === 'settings') await viewSettings(view, { onSaved: () => refreshState() });
    else await viewAttention();
  } catch (e) {
    view.innerHTML = ''; view.append(h(`<div class="hint">Error: ${esc(e.message)}</div>`));
  }
}
window.addEventListener('hashchange', route);
$('#tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) location.hash = b.dataset.tab; });

document.addEventListener('click', e => {
  const c = e.target.closest('.chip.branch');
  if (c) branchMachine = c.dataset.machine || null;
  const m = e.target.closest('.detail-head [data-m]');
  if (m) { e.preventDefault(); branchMachine = m.dataset.m; route(); return; }
  if (c) location.hash = `branch/${encodeURIComponent(c.dataset.repo || STATE.repos[0]?.name || '')}/${c.dataset.branch}`;
});

let st;
$('#search').addEventListener('input', e => {
  clearTimeout(st);
  const q = e.target.value.trim();
  st = setTimeout(() => { location.hash = q ? 'search/' + encodeURIComponent(q) : 'attention'; }, 250);
});

document.addEventListener('keydown', e => {
  if (e.target.matches('input, textarea, select')) return;
  if (e.key === 'n') { e.preventDefault(); $('#note-body').focus(); }
  if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
});

async function refreshState() {
  STATE = await api('/api/state');
  ctx.repos = STATE.repos;
  $('#sync-status').title = [`This computer: ${STATE.machine?.name}`, STATE.sync?.dir ? `Sync folder: ${STATE.sync.dir}${STATE.sync.last ? ' (synced ' + ago(STATE.sync.last) + ')' : ''}` : 'Not syncing with other computers (⚙ Settings)', STATE.sync?.error ? 'Sync error: ' + STATE.sync.error : ''].filter(Boolean).join('\n');
  $('#sync-status').classList.toggle('err', !!STATE.sync?.error);
  $('#sync-status').textContent = STATE.syncing ? 'syncing…' : STATE.lastSync ? `synced ${ago(STATE.lastSync)}` : 'not synced yet';
}
$('#sync-btn').addEventListener('click', async () => {
  $('#sync-status').textContent = 'syncing…'; $('#sync-btn').disabled = true;
  try { await post('/api/sync'); } finally { $('#sync-btn').disabled = false; }
  await refreshState(); route();
});

await refreshState();
await loadBranches();
await route();
setInterval(async () => { await refreshState(); if (!document.hidden && (location.hash || '#attention') === '#attention' && !document.activeElement.matches('input,textarea')) route(); }, 120000);

// Desktop app: offer "Restart to update" once a new version has downloaded in the background.
if (window.worklogApp?.updateState) {
  const btn = $('#update-btn');
  const show = u => {
    btn.hidden = u?.state !== 'ready';
    if (!btn.hidden) btn.title = `WorkLog ${u.version} has been downloaded. Restart to install it.`;
  };
  btn.onclick = () => window.worklogApp.installUpdate();
  window.worklogApp.updateState().then(show);
  window.worklogApp.onUpdate(show);
}
