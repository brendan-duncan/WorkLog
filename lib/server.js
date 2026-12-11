import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, updateConfigFile, credentialSources, DB_PATH, CONFIG_PATH } from './config.js';
import { openDb, nowIso, getMeta, setMeta, extractRefs, ftsQuery, insertNote, machineId, defaultMachineName } from './db.js';
import { exportMachine, importPeers, checkSyncDir, suggestSyncDirs, syncDir } from './sync.js';
import { listBranches, currentBranch, landedIn, searchCommits, git, existingRemoteRefs, resolveRefs, analyzeBranch, summarize,
  githubRepoOf, searchCodeHistory } from './git.js';
import { syncGitHub, lookupBranchPRs } from './github.js';
import { verdict, groupReview, reviewText, GROUPS } from './review.js';
import { syncJira } from './jira.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = loadConfig();
const db = openDb(DB_PATH);
const DAY = 864e5;
const daysAgo = n => new Date(Date.now() - n * DAY).toISOString();
const ME = machineId(db);
let defaultName = null;
const machineName = () => cfg.machineName || (defaultName ??= defaultMachineName());

// ---------- git branch refresh (throttled) ----------
let lastBranchScan = 0;
const currentBranches = {};
async function refreshBranches(force = false) {
  if (!force && Date.now() - lastBranchScan < 30000) return;
  lastBranchScan = Date.now();
  for (const repo of cfg.repos) {
    if (!fs.existsSync(repo.path)) continue;
    try {
      const list = await listBranches(repo.path);
      currentBranches[repo.name] = await currentBranch(repo.path);
      // Branches with no upstream may still have been pushed (without -u).
      const remote = await existingRemoteRefs(repo.path, list.filter(b => !b.upstream).map(b => b.name));
      const now = nowIso();
      const up = db.prepare(`INSERT INTO branches(repo, name, last_commit, last_subject, upstream, track, tip, remote_ref, exists_locally, first_seen)
        VALUES (?,?,?,?,?,?,?,?,1,?) ON CONFLICT(repo, name) DO UPDATE SET last_commit=excluded.last_commit,
        last_subject=excluded.last_subject, upstream=excluded.upstream, track=excluded.track, tip=excluded.tip,
        remote_ref=excluded.remote_ref, exists_locally=1`);
      db.exec('BEGIN');
      db.prepare('UPDATE branches SET exists_locally = 0 WHERE repo = ?').run(repo.name);
      for (const b of list) {
        const rr = b.upstream ? b.upstream : remote.has('origin/' + b.name) ? 'origin/' + b.name : null;
        up.run(repo.name, b.name, b.last_commit, b.last_subject, b.upstream, b.track, b.tip, rr, now);
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      console.error(`branch scan failed for ${repo.name}:`, e.message);
    }
  }
}

// ---------- branch analysis (what each branch changed; cached by tip, refreshed daily as trunk moves) ----------
let analyzing = null;
function analyzeBranches({ force = false } = {}) {
  if (analyzing) return analyzing;
  analyzing = (async () => {
    let done = 0;
    const stale = new Date(Date.now() - DAY).toISOString();
    for (const repo of cfg.repos) {
      if (!fs.existsSync(repo.path)) continue;
      let bases;
      try { bases = await resolveRefs(repo.path, cfg.releaseBranchPatterns); } catch { continue; }
      const todo = db.prepare(`SELECT b.name, b.tip FROM branches b LEFT JOIN branch_analysis a ON a.repo = b.repo AND a.name = b.name
        WHERE b.repo = ? AND b.exists_locally = 1 AND b.tip IS NOT NULL
          AND (? OR a.tip IS NULL OR a.tip <> b.tip OR a.analyzed_at < ?)`).all(repo.name, force ? 1 : 0, stale);
      for (const b of todo) {
        try {
          let a = await analyzeBranch(repo.path, b.name, bases), summary = summarize(a);
          if (!a.commits) {
            // Merged with a merge commit: everything is on trunk now. Describe what the PR brought in instead.
            const pr = db.prepare(`SELECT number, merge_sha FROM prs WHERE head_ref = ? AND state = 'merged' AND merge_sha IS NOT NULL
              ORDER BY merged_at DESC`).get(b.name);
            const viaPR = pr && await analyzeBranch(repo.path, b.name, [pr.merge_sha + '^1']).catch(() => null);
            if (viaPR?.commits) { a = { ...viaPR, commits: 0 }; summary = `Merged in #${pr.number}: ${summarize(viaPR)}`; }
          }
          db.prepare(`INSERT OR REPLACE INTO branch_analysis(repo, name, tip, analyzed_at, commits, files, ins, del, authors, areas, kinds, log, file_list, summary)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(repo.name, b.name, b.tip, nowIso(), a.commits, a.files, a.ins, a.del,
            JSON.stringify(a.authors), JSON.stringify(a.areas.slice(0, 40)), JSON.stringify(a.kinds),
            JSON.stringify(a.log.slice(0, 200)), JSON.stringify(a.fileList.slice(0, 400)), summary);
          // Keep the old index entry if the branch now has nothing of its own (e.g. merged into trunk): it still says what was done there.
          if (a.log.length) {
            db.prepare('DELETE FROM branch_fts WHERE machine = ? AND repo = ? AND name = ?').run(ME, repo.name, b.name);
            db.prepare('INSERT INTO branch_fts(machine, repo, name, subjects, paths, idents) VALUES (?,?,?,?,?,?)').run(ME, repo.name, b.name,
              a.log.map(c => c.subject).join('\n'), a.fileList.map(x => x.path).join(' '), a.idents);
          }
          done++;
        } catch (e) { console.error(`analysis failed for ${repo.name}/${b.name}:`, e.message); }
      }
    }
    return { analyzed: done };
  })().finally(() => { analyzing = null; });
  return analyzing;
}

// Ask GitHub about local branches that have no known PR (or whose PR isn't settled yet), at most twice a day.
async function prLookups() {
  if (!cfg.github.token) return { skipped: 'no GitHub token' };
  const recheck = new Date(Date.now() - DAY / 2).toISOString();
  const items = [];
  for (const repo of cfg.repos) {
    if (!fs.existsSync(repo.path)) continue;
    const ghRepo = (await githubRepoOf(repo.path, cfg.github.webUrl)) || cfg.github.defaultRepo;
    const rows = db.prepare(`SELECT b.name FROM branches b WHERE b.repo = ? AND b.exists_locally = 1
      AND (b.pr_checked_at IS NULL OR b.pr_checked_at < ?)
      AND NOT EXISTS (SELECT 1 FROM prs p WHERE p.head_ref = b.name AND p.state = 'merged')`).all(repo.name, recheck);
    for (const r of rows) if (!PROTECTED_BRANCH.test(r.name)) items.push({ repo: repo.name, name: r.name, ghRepo });
  }
  return lookupBranchPRs(db, cfg, items);
}

// ---------- remote sync ----------
let syncing = null;
async function syncAll() {
  if (syncing) return syncing;
  syncing = (async () => {
    const result = {};
    await refreshBranches(true);
    for (const [name, fn] of [['github', syncGitHub], ['branchPRs', prLookups], ['analysis', () => analyzeBranches()], ['jira', syncJira]]) {
      try { result[name] = await fn(db, cfg); }
      catch (e) { result[name] = { error: String(e.message || e) }; console.error(name, 'sync failed:', e.message); }
    }
    result.folder = syncFolder();
    setMeta(db, 'last_sync', nowIso());
    setMeta(db, 'last_sync_result', JSON.stringify(result));
    return result;
  })().finally(() => { syncing = null; });
  return syncing;
}

// ---------- queries ----------
// SQL fragment: hide snoozed items (timestamp is generated by us, safe to inline).
const ns = () => `(snoozed_until IS NULL OR snoozed_until < '${nowIso()}')`;
const PROTECTED_BRANCH = /^(trunk|master|main)$|\/(staging|release)$/;

function branchList(repo) {
  const rows = db.prepare(`
    SELECT b.*, (SELECT COUNT(*) FROM notes n WHERE n.repo = b.repo AND n.branch = b.name AND n.deleted = 0) AS note_count,
      (SELECT MAX(created_at) FROM notes n WHERE n.repo = b.repo AND n.branch = b.name AND n.deleted = 0) AS last_note,
      a.commits, a.files, a.ins, a.del, a.summary, a.analyzed_at
    FROM branches b LEFT JOIN branch_analysis a ON a.repo = b.repo AND a.name = b.name
    WHERE (? IS NULL OR b.repo = ?)`).all(repo ?? null, repo ?? null);
  // A branch's PRs: ones whose head is this branch (anyone's — e.g. a branch you took over), newest first.
  const prs = db.prepare(`SELECT key, number, title, url, state, draft, author, is_mine, head_ref, head_sha, review_decision,
      created_at, merged_at, closed_at FROM prs WHERE head_ref IS NOT NULL ORDER BY created_at DESC`).all();
  const byHead = new Map();
  for (const p of prs) { if (!byHead.has(p.head_ref)) byHead.set(p.head_ref, []); byHead.get(p.head_ref).push(p); }
  for (const r of rows) {
    r.machine = ME;
    r.prs = byHead.get(r.name) || [];
    r.activity = [r.last_commit, r.last_note].filter(Boolean).sort().pop() || r.first_seen;
  }
  return rows.sort((a, b) => (b.activity || '').localeCompare(a.activity || ''));
}

// This computer's branches plus other computers' (from the sync folder). Each row has .machine.
function allBranches(repo) {
  const local = branchList(repo);
  const prs = db.prepare(`SELECT key, number, title, url, state, draft, author, is_mine, head_ref, head_sha, review_decision,
      created_at, merged_at, closed_at FROM prs WHERE head_ref IS NOT NULL ORDER BY created_at DESC`).all();
  const notes = db.prepare(`SELECT repo, branch, COUNT(*) AS n, MAX(created_at) AS last FROM notes WHERE deleted = 0 AND branch IS NOT NULL
    GROUP BY repo, branch`).all();
  const noteOf = new Map(notes.map(n => [n.repo + '\0' + n.branch, n]));
  const peers = db.prepare('SELECT * FROM peer_branches WHERE (? IS NULL OR repo = ?)').all(repo ?? null, repo ?? null).map(p => {
    const n = noteOf.get(p.repo + '\0' + p.name);
    const r = { ...p, archived: 0, note_count: n?.n || 0, last_note: n?.last || null, prs: prs.filter(x => x.head_ref === p.name),
      review: p.review ? JSON.parse(p.review) : null, analysis: undefined };
    r.activity = [r.last_commit, r.last_note].filter(Boolean).sort().pop();
    return r;
  });
  return [...local, ...peers].sort((a, b) => (b.activity || '').localeCompare(a.activity || ''));
}

function machinesList() {
  return db.prepare('SELECT * FROM machines ORDER BY last_seen DESC').all().map(m => ({ ...m, self: m.id === ME }));
}

// ---------- sync folder ----------
let syncState = { last: null, error: null, result: null };
function syncFolder({ exportOnly = false } = {}) {
  if (!syncDir(cfg)) return { skipped: 'no sync folder configured' };
  try {
    const current = currentBranches;
    const ctx = { staleDays: cfg.staleDays, prByNumber: new Map(db.prepare('SELECT * FROM prs').all().map(p => [p.number, p])) };
    const branches = branchList().map(b => {
      const a = db.prepare('SELECT * FROM branch_analysis WHERE repo = ? AND name = ?').get(b.repo, b.name);
      const idx = db.prepare('SELECT subjects, paths, idents FROM branch_fts WHERE machine = ? AND repo = ? AND name = ?').get(ME, b.repo, b.name);
      return {
        repo: b.repo, name: b.name, last_commit: b.last_commit, last_subject: b.last_subject, upstream: b.upstream, track: b.track,
        remote_ref: b.remote_ref, tip: b.tip, exists_locally: b.exists_locally, is_current: current[b.repo] === b.name ? 1 : 0,
        commits: b.commits, files: b.files, ins: b.ins, del: b.del, summary: b.summary,
        analysis: a && { analyzed_at: a.analyzed_at, ...Object.fromEntries(['authors', 'areas', 'kinds', 'log', 'file_list'].map(k => [k, JSON.parse(a[k] || 'null')])) },
        review: b.exists_locally ? verdict(b, b.prs, { ...ctx, current: current[b.repo] }) : null,
        index: idx ? { ...idx } : null,
      };
    });
    const wrote = exportMachine(db, cfg, { name: machineName(), branches });
    const imported = exportOnly ? null : importPeers(db, cfg);
    syncState = { last: nowIso(), error: imported?.errors?.length ? imported.errors.join('; ') : null, result: { wrote, imported } };
  } catch (e) {
    syncState = { ...syncState, error: String(e.message || e) };
    console.error('sync folder:', e.message);
  }
  return syncState;
}
// Push note changes out shortly after they happen.
let exportTimer = null;
const scheduleExport = () => { clearTimeout(exportTimer); exportTimer = setTimeout(() => syncFolder({ exportOnly: true }), 1500); exportTimer.unref?.(); };

// Every local branch with a cleanup verdict, per repo.
async function reviewBranches({ refresh = true } = {}) {
  if (refresh) { await refreshBranches(); await analyzeBranches(); }
  const ctx = {
    staleDays: cfg.staleDays,
    prByNumber: new Map(db.prepare('SELECT * FROM prs ORDER BY created_at').all().map(p => [p.number, p])),
  };
  return cfg.repos.map(r => {
    const current = currentBranches[r.name] ?? null;
    const branches = branchList(r.name).filter(b => b.exists_locally)
      .map(b => ({ ...b, review: verdict(b, b.prs, { ...ctx, current }) }));
    return { name: r.name, path: r.path, machine: machineName(), current, branches, groups: groupReview(branches) };
  }).concat(peerReviews());
}

// Other computers' reviews, as they computed them (only they can see their git state).
function peerReviews() {
  const names = new Map(machinesList().map(m => [m.id, m.name]));
  const rows = allBranches().filter(b => b.machine !== ME && b.exists_locally && b.review);
  const out = new Map();
  for (const b of rows) {
    const k = b.machine + '\0' + b.repo;
    if (!out.has(k)) out.set(k, { name: b.repo, path: null, machine: names.get(b.machine) || b.machine, peer: true, current: null, branches: [] });
    const r = out.get(k);
    r.branches.push(b);
    if (b.is_current) r.current = b.name;
  }
  return [...out.values()].map(r => ({ ...r, groups: groupReview(r.branches) }));
}

function attention() {
  const S = cfg.staleDays;
  const q = (sql, ...p) => db.prepare(sql).all(...p);
  const todayPlus = n => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
  const out = {
    reviewDirect: q(`SELECT * FROM prs WHERE state='open' AND review_direct=1 AND draft=0 AND ${ns()} ORDER BY created_at`),
    changesRequested: q(`SELECT * FROM prs WHERE state='open' AND is_mine=1 AND review_decision='changes_requested' AND ${ns()} ORDER BY updated_at`),
    approved: q(`SELECT * FROM prs WHERE state='open' AND is_mine=1 AND review_decision='approved' AND draft=0 AND ${ns()} ORDER BY updated_at`),
    prActivity: q(`SELECT * FROM prs WHERE state='open' AND (is_mine=1 OR involved=1) AND review_direct=0
      AND (seen_updated_at IS NULL OR updated_at > seen_updated_at) AND ${ns()} ORDER BY updated_at DESC`),
    jiraActivity: q(`SELECT * FROM jira WHERE assigned=1 AND resolved_at IS NULL
      AND (seen_updated_at IS NULL OR updated_at > seen_updated_at) AND ${ns()} ORDER BY updated_at DESC`),
    jiraDue: q(`SELECT * FROM jira WHERE assigned=1 AND resolved_at IS NULL AND due IS NOT NULL AND due <= ? AND ${ns()} ORDER BY due`, todayPlus(3)),
    stalePRs: q(`SELECT * FROM prs WHERE state='open' AND is_mine=1 AND updated_at < ? AND ${ns()} ORDER BY updated_at`, daysAgo(S.pr)),
    jiraStale: q(`SELECT * FROM jira WHERE assigned=1 AND resolved_at IS NULL AND updated_at < ? AND ${ns()}
      ORDER BY CASE status_category WHEN 'indeterminate' THEN 0 ELSE 1 END, updated_at`, daysAgo(S.jira)),
    todos: q(`SELECT * FROM notes WHERE kind='todo' AND done=0 AND deleted=0 ORDER BY created_at`),
    reviewTeam: q(`SELECT * FROM prs WHERE state='open' AND review_team=1 AND draft=0 AND ${ns()} ORDER BY created_at DESC LIMIT 50`),
  };
  // Local branches with recent work but no PR at all.
  const cutoff = daysAgo(S.branch);
  out.branchesNoPR = branchList().filter(b => b.exists_locally && !b.archived && !PROTECTED_BRANCH.test(b.name)
    && !b.name.startsWith('pr-') && b.prs.length === 0 && (b.activity || '') > cutoff);
  // Don't double-list PRs that already appear in a more specific bucket.
  const shown = new Set([...out.reviewDirect, ...out.changesRequested, ...out.approved].map(p => p.key));
  out.prActivity = out.prActivity.filter(p => !shown.has(p.key));
  const jshown = new Set(out.jiraActivity.map(j => j.key));
  out.jiraStale = out.jiraStale.filter(j => !jshown.has(j.key));
  out.staleDays = S;
  // Cleanup summary, from the last review (no git calls here).
  const ctx = { staleDays: S, prByNumber: new Map(db.prepare('SELECT * FROM prs').all().map(p => [p.number, p])) };
  const counts = {};
  for (const b of branchList().filter(b => b.exists_locally)) {
    const g = verdict(b, b.prs, { ...ctx, current: currentBranches[b.repo] }).group;
    counts[g] = (counts[g] || 0) + 1;
  }
  out.branchReview = counts;
  return out;
}

function notesQuery({ q, repo, branch, kind, limit = 200, before, since, mode }) {
  const where = ['n.deleted = 0'], params = [];
  let from = 'notes n';
  const fq = ftsQuery(q, mode);
  if (fq) { from = 'notes n JOIN notes_fts f ON f.rowid = n.id'; where.push('notes_fts MATCH ?'); params.push(fq); }
  if (repo) { where.push('n.repo = ?'); params.push(repo); }
  if (branch === '__none__') where.push('n.branch IS NULL');
  else if (branch) { where.push('n.branch = ?'); params.push(branch); }
  if (kind) { where.push('n.kind = ?'); params.push(kind); }
  if (before) { where.push('n.created_at < ?'); params.push(before); }
  if (since) { where.push('n.created_at >= ?'); params.push(since); }
  const sql = `SELECT n.* FROM ${from} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY n.created_at DESC LIMIT ?`;
  return db.prepare(sql).all(...params, Math.min(Number(limit) || 200, 1000));
}

function search(q) {
  const like = `%${q}%`;
  const refs = extractRefs(q).split(' ').filter(Boolean);
  const prNums = refs.filter(r => r.startsWith('pr:')).map(r => Number(r.slice(3)));
  const bare = /^\d+$/.test(q.trim()) ? [Number(q.trim())] : [];
  const nums = [...prNums, ...bare];
  return {
    notes: notesQuery({ q, limit: 100 }),
    prs: db.prepare(`SELECT * FROM prs WHERE title LIKE ? OR head_ref LIKE ? OR key LIKE ?
      ${nums.length ? `OR number IN (${nums.map(() => '?').join(',')})` : ''} ORDER BY updated_at DESC LIMIT 100`)
      .all(like, like, like, ...nums),
    jira: db.prepare(`SELECT * FROM jira WHERE summary LIKE ? OR key LIKE ? ORDER BY updated_at DESC LIMIT 100`).all(like, like),
    branches: branchesMatching(q).slice(0, 50),
  };
}

// Branches whose name, commit messages, changed files or changed identifiers match.
function branchesMatching(q, mode = 'and') {
  const lq = q.toLowerCase();
  const every = allBranches();
  const byName = every.filter(b => b.name.toLowerCase().includes(lq) || (b.last_subject || '').toLowerCase().includes(lq));
  const fq = ftsQuery(q, mode);
  const hits = fq ? db.prepare(`SELECT machine, repo, name, bm25(branch_fts, 0, 0, 5.0, 3.0, 1.0, 1.0) AS score,
      snippet(branch_fts, 3, '«', '»', '…', 12) AS subj, snippet(branch_fts, 4, '«', '»', '…', 8) AS path_hit
    FROM branch_fts WHERE branch_fts MATCH ? ORDER BY score LIMIT 50`).all(fq) : [];
  const key = b => b.machine + '\0' + b.repo + '\0' + b.name;
  const all = new Map(every.map(b => [key(b), b]));
  const out = new Map(byName.map(b => [key(b), b]));
  for (const h of hits) {
    const b = all.get(key(h)) || { machine: h.machine, repo: h.repo, name: h.name, prs: [], exists_locally: 0 };
    out.set(key(h), { ...b, match: { subjects: h.subj, paths: h.path_hit } });
  }
  return [...out.values()];
}

// "Where did I work on X?" — notes, branches (by what they changed), PRs, Jira, and optionally your commit history.
async function where(q, { code = false, since = '3 years ago' } = {}) {
  let notes = notesQuery({ q, limit: 30 });
  let branches = branchesMatching(q);
  if (!notes.length) notes = notesQuery({ q, limit: 30, mode: 'or' });
  if (!branches.length) branches = branchesMatching(q, 'or').slice(0, 15);
  const words = (q.match(/[\p{L}\p{N}_]+/gu) || []).filter(w => w.length > 2);
  const likeAny = (cols) => words.length ? '(' + words.map(() => cols.map(c => `${c} LIKE ?`).join(' OR ')).join(' OR ') + ')' : '0';
  const likeArgs = n => words.flatMap(w => Array(n).fill(`%${w}%`));
  const prs = db.prepare(`SELECT * FROM prs WHERE ${likeAny(['title', 'head_ref'])} ORDER BY created_at DESC LIMIT 30`).all(...likeArgs(2));
  const jira = db.prepare(`SELECT * FROM jira WHERE ${likeAny(['summary'])} ORDER BY updated_at DESC LIMIT 20`).all(...likeArgs(1));
  const out = { notes, branches: branches.slice(0, 30), prs, jira };
  if (code) out.commits = await codeHistory(words.sort((a, b) => b.length - a.length)[0] || q, { since });
  return out;
}

// Your commits (local branches + trunk) whose diffs touch a pattern, mapped to PRs where possible.
async function codeHistory(pattern, { repo, since = '3 years ago', mine = true, limit = 40 } = {}) {
  const r = cfg.repos.find(x => x.name === repo) || cfg.repos.find(x => fs.existsSync(x.path));
  if (!r) return [];
  const author = mine ? (await git(r.path, ['config', 'user.name']).catch(() => '')).trim() || undefined : undefined;
  const refs = ['--branches', ...(await resolveRefs(r.path, ['origin/trunk']).catch(() => []))];
  const commits = await searchCodeHistory(r.path, pattern, { refs, author, since, limit });
  const bySha = db.prepare('SELECT number, title, url, state FROM prs WHERE merge_sha = ? OR head_sha = ?');
  const byNum = db.prepare('SELECT number, title, url, state FROM prs WHERE number = ?');
  return commits.map(c => {
    const n = c.subject.match(/\b(?:Merge PR|PR) #(\d+)/i)?.[1];
    return { ...c, repo: r.name, pr: bySha.get(c.sha, c.sha) || (n && (byNum.get(+n) || { number: +n })) || null };
  });
}

function branchDetail(repo, name, machine) {
  let a = null, branch = null;
  if (!machine || machine === ME) {
    a = db.prepare('SELECT * FROM branch_analysis WHERE repo = ? AND name = ?').get(repo, name);
    if (a) for (const k of ['authors', 'areas', 'kinds', 'log', 'file_list']) a[k] = JSON.parse(a[k] || 'null');
    branch = branchList(repo).find(b => b.name === name);
  }
  if (!branch) {
    const p = db.prepare(`SELECT * FROM peer_branches WHERE repo = ? AND name = ? AND (? IS NULL OR machine = ?)
      ORDER BY exists_locally DESC, last_commit DESC`).get(repo, name, machine ?? null, machine ?? null);
    if (p) {
      branch = allBranches(repo).find(b => b.machine === p.machine && b.name === name);
      const pa = JSON.parse(p.analysis || 'null');
      if (pa) a = { ...pa, summary: p.summary, commits: p.commits };
    }
  }
  const elsewhere = allBranches(repo).filter(b => b.name === name).map(b => b.machine);
  return {
    branch: branch || { repo, name, prs: [] },
    machines: [...new Set(elsewhere)],
    analysis: a || null,
    notes: notesQuery({ repo, branch: name, limit: 1000 }),
    prs: db.prepare('SELECT * FROM prs WHERE head_ref = ? ORDER BY created_at DESC').all(name),
  };
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
async function readBody(req) {
  let s = '';
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

// ---------- setup wizard helpers ----------
async function testGitHub(apiUrl, token) {
  const res = await fetch(apiUrl.replace(/\/$/, '') + '/user', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'worklog' },
  });
  if (res.status === 401) return { ok: false, error: 'Token was rejected (401). Check it was copied fully and has not expired.' };
  if (res.status === 403) return { ok: false, error: 'Access denied (403). If your org uses SSO, authorize the token for it.' };
  if (!res.ok) return { ok: false, error: `GitHub returned ${res.status}` };
  const u = await res.json();
  const scopes = res.headers.get('x-oauth-scopes');
  return { ok: true, login: u.login, name: u.name, scopes };
}

async function testJira(baseUrl, email, token) {
  const res = await fetch(baseUrl.replace(/\/$/, '') + '/rest/api/3/myself', {
    headers: { Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`, Accept: 'application/json' },
  });
  if (res.status === 401 || res.status === 403) return { ok: false, error: 'Jira rejected the email/token combination. Use the email you sign in to Atlassian with.' };
  if (!res.ok) return { ok: false, error: `Jira returned ${res.status}` };
  const me = await res.json();
  return { ok: true, name: me.displayName, email: me.emailAddress };
}

const expandHome = p => p.startsWith('~') ? path.join(process.env.HOME || process.env.USERPROFILE, p.slice(1)) : p;

async function checkRepo(p) {
  const full = p.startsWith('~') ? path.join(process.env.HOME, p.slice(1)) : p;
  if (!fs.existsSync(full)) return { ok: false, error: 'Path does not exist' };
  try {
    const top = (await git(full, ['rev-parse', '--show-toplevel'])).trim();
    const n = (await git(full, ['for-each-ref', '--format=x', 'refs/heads'])).split('\n').filter(Boolean).length;
    return { ok: true, top, branches: n };
  } catch { return { ok: false, error: 'Not a git repository' }; }
}

function reloadConfig() {
  const fresh = loadConfig();
  for (const k of Object.keys(cfg)) delete cfg[k];
  Object.assign(cfg, fresh);
  lastBranchScan = 0;
}

const routes = {
  'GET /api/setup': async () => {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return {
      sources: credentialSources(),
      github: { apiUrl: cfg.github.apiUrl, webUrl: cfg.github.webUrl, login: getMeta(db, 'github_login') },
      jira: { baseUrl: cfg.jira.baseUrl, email: cfg.jira.email || '' },
      repos: raw.repos || cfg.repos,
      configPath: CONFIG_PATH,
      dataDir: path.dirname(DB_PATH),
      hotkey: cfg.hotkey || '',
      syncMinutes: cfg.syncMinutes,
      syncStatus: { ...syncState, result: undefined },
      machines: machinesList(),
      platform: process.platform,
      sync: { dir: raw.sync?.dir || '', asked: !!(raw.sync?.dir || getMeta(db, 'sync_asked')), suggestions: suggestSyncDirs(process.env.HOME || process.env.USERPROFILE || '') },
      machine: { id: ME, name: machineName(), custom: !!raw.machineName },
    };
  },
  'POST /api/setup/check-sync': async (p, b) => checkSyncDir(expandHome(String(b.dir || '').trim()), ME),
  'POST /api/setup/test-github': async (p, b) => testGitHub(b.apiUrl || cfg.github.apiUrl, b.token || cfg.github.token),
  'POST /api/setup/test-jira': async (p, b) => testJira(b.baseUrl || cfg.jira.baseUrl, b.email || cfg.jira.email, b.token || cfg.jira.token),
  'POST /api/setup/check-repo': async (p, b) => checkRepo(String(b.path || '')),
  'POST /api/setup/save': async (p, b) => {
    const patch = {};
    if (b.github) {
      patch.github = {};
      if (b.github.apiUrl) {
        patch.github.apiUrl = b.github.apiUrl.replace(/\/$/, '');
        patch.github.webUrl = patch.github.apiUrl.replace(/\/api\/v3$/, '');
      }
      if (b.github.token) {
        const t = await testGitHub(b.github.apiUrl || cfg.github.apiUrl, b.github.token);
        if (!t.ok) throw Object.assign(new Error(t.error), { code: 400 });
        patch.github.token = b.github.token;
        setMeta(db, 'github_login', t.login);
      }
    }
    if (b.jira) {
      patch.jira = {};
      if (b.jira.baseUrl) patch.jira.baseUrl = b.jira.baseUrl.replace(/\/$/, '');
      if (b.jira.email) patch.jira.email = b.jira.email;
      if (b.jira.token) {
        const t = await testJira(b.jira.baseUrl || cfg.jira.baseUrl, b.jira.email || cfg.jira.email, b.jira.token);
        if (!t.ok) throw Object.assign(new Error(t.error), { code: 400 });
        patch.jira.token = b.jira.token;
      }
    }
    if (b.sync) {
      const dir = String(b.sync.dir || '').trim();
      if (dir) {
        const c = checkSyncDir(expandHome(dir), ME);
        if (!c.ok) throw Object.assign(new Error(c.error), { code: 400 });
      }
      patch.sync = { dir };
      setMeta(db, 'sync_asked', nowIso());
    }
    if (typeof b.machineName === 'string') patch.machineName = b.machineName.trim();
    if (typeof b.hotkey === 'string') patch.hotkey = b.hotkey.trim();
    if (b.syncMinutes != null) {
      const m = Math.round(Number(b.syncMinutes));
      if (!(m >= 1 && m <= 1440)) throw Object.assign(new Error('Sync interval must be 1–1440 minutes.'), { code: 400 });
      patch.syncMinutes = m;
    }
    if (Array.isArray(b.repos)) {
      const repos = b.repos.filter(r => r?.path).map(r => ({ name: (r.name || path.basename(r.path)).trim(), path: r.path.trim() }));
      if (repos.length) patch.repos = repos;
    }
    updateConfigFile(patch);
    reloadConfig();
    setMeta(db, 'setup_done', nowIso());
    syncAll();
    return { ok: true };
  },

  'GET /api/state': async () => {
    await refreshBranches();
    return {
      repos: cfg.repos.map(r => ({ name: r.name, current: currentBranches[r.name] ?? null })),
      machine: { id: ME, name: machineName() },
      machines: machinesList(),
      sync: { dir: syncDir(cfg), last: syncState.last, error: syncState.error },
      github: { configured: !!cfg.github.token, webUrl: cfg.github.webUrl, defaultRepo: cfg.github.defaultRepo, login: getMeta(db, 'github_login') },
      jira: { configured: !!(cfg.jira.email && cfg.jira.token), baseUrl: cfg.jira.baseUrl },
      lastSync: getMeta(db, 'last_sync'),
      lastSyncResult: JSON.parse(getMeta(db, 'last_sync_result') || 'null'),
      syncing: !!syncing,
      configPath: CONFIG_PATH,
      setupDone: !!getMeta(db, 'setup_done'),
    };
  },
  'POST /api/sync': async () => syncAll(),
  'GET /api/attention': async () => { await refreshBranches(); return attention(); },
  'GET /api/notes': async (p) => notesQuery(Object.fromEntries(p)),
  'POST /api/notes': async (p, body) => {
    if (!body.body?.trim()) throw Object.assign(new Error('empty note'), { code: 400 });
    const id = insertNote(db, { ...body, body: body.body.trim() });
    scheduleExport();
    return db.prepare('SELECT * FROM notes WHERE id = ?').get(id);
  },
  'PUT /api/notes': async (p, body) => {
    const n = db.prepare('SELECT * FROM notes WHERE id = ?').get(Number(p.get('id')));
    if (!n) throw Object.assign(new Error('not found'), { code: 404 });
    const m = { ...n, ...body };
    db.prepare(`UPDATE notes SET body=?, kind=?, repo=?, branch=?, done=?, refs=?, updated_at=? WHERE id=?`)
      .run(m.body, m.kind, m.repo || null, m.branch || null, m.done ? 1 : 0, extractRefs(m.body), nowIso(), n.id);
    scheduleExport();
    return db.prepare('SELECT * FROM notes WHERE id = ?').get(n.id);
  },
  // Deletes are kept as an empty tombstone so other computers delete it too.
  'DELETE /api/notes': async (p) => {
    db.prepare(`UPDATE notes SET deleted = 1, body = '', refs = '', updated_at = ? WHERE id = ?`).run(nowIso(), Number(p.get('id')));
    scheduleExport();
    return { ok: true };
  },
  'GET /api/machines': async () => ({ me: ME, machines: machinesList(), sync: { dir: syncDir(cfg), ...syncState } }),
  'POST /api/sync/folder': async () => syncFolder(),
  'GET /api/branches': async (p) => { await refreshBranches(); return allBranches(p.get('repo')); },
  'GET /api/branch': async (p) => branchDetail(p.get('repo'), p.get('name'), p.get('machine')),
  'GET /api/review': async (p) => {
    if (p.get('lookup')) { await prLookups(); }
    const repos = await reviewBranches();
    return { groups: GROUPS, repos: repos.map(r => ({ ...r, branches: undefined })), text: reviewText(repos) };
  },
  'GET /api/where': async (p) => where(p.get('q') || '', { code: p.get('code') === '1' }),
  'POST /api/branch/archive': async (p, b) => {
    db.prepare('UPDATE branches SET archived = ? WHERE repo = ? AND name = ?').run(b.archived ? 1 : 0, b.repo, b.name);
    return { ok: true };
  },
  'GET /api/prs': async (p) => {
    const f = p.get('filter') || 'open';
    const where = {
      open: `state='open' AND (is_mine=1 OR involved=1)`,
      mine: `is_mine=1 AND state='open'`,
      review: `state='open' AND (review_direct=1 OR review_team=1)`,
      involved: `state='open' AND involved=1 AND is_mine=0`,
      done: `is_mine=1 AND state<>'open'`,
      all: '1=1',
    }[f] || '1=1';
    return db.prepare(`SELECT * FROM prs WHERE ${where} ORDER BY COALESCE(merged_at, closed_at, updated_at) DESC LIMIT 500`).all();
  },
  'GET /api/jira': async (p) => {
    const f = p.get('filter') || 'open';
    const where = { open: 'assigned=1 AND resolved_at IS NULL', done: 'resolved_at IS NOT NULL', all: '1=1' }[f] || '1=1';
    return db.prepare(`SELECT * FROM jira WHERE ${where} ORDER BY COALESCE(resolved_at, updated_at) DESC LIMIT 500`).all();
  },
  'POST /api/seen': async (p, b) => {
    const t = b.type === 'jira' ? 'jira' : 'prs';
    db.prepare(`UPDATE ${t} SET seen_updated_at = updated_at WHERE key = ?`).run(b.key);
    return { ok: true };
  },
  'POST /api/snooze': async (p, b) => {
    const t = b.type === 'jira' ? 'jira' : 'prs';
    const until = b.days ? new Date(Date.now() + b.days * DAY).toISOString() : null;
    db.prepare(`UPDATE ${t} SET snoozed_until = ?, seen_updated_at = updated_at WHERE key = ?`).run(until, b.key);
    return { ok: true, until };
  },
  'GET /api/search': async (p) => search(p.get('q') || ''),
  'GET /api/commits': async (p) => {
    const repo = cfg.repos.find(r => r.name === p.get('repo')) || cfg.repos[0];
    return searchCommits(repo.path, p.get('q') || '');
  },
  'GET /api/landed': async (p) => {
    const repo = cfg.repos.find(r => r.name === p.get('repo')) || cfg.repos[0];
    return landedIn(repo.path, p.get('sha'), cfg.releaseBranchPatterns);
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    try { send(res, 200, await handler(url.searchParams, req.method === 'GET' ? {} : await readBody(req))); }
    catch (e) { if (!e.code) console.error(e); send(res, e.code || 500, { error: String(e.message || e) }); }
    return;
  }
  if (req.method !== 'GET') return send(res, 404, { error: 'not found' });
  const file = path.join(ROOT, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(path.join(ROOT, 'public')) || !fs.existsSync(file)) return send(res, 404, 'not found', 'text/plain');
  send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
});

export { cfg, db, ME, machineName, machinesList, allBranches, syncFolder, refreshBranches, analyzeBranches, prLookups, reviewBranches, reviewText, notesQuery, search, where,
  codeHistory, branchDetail, branchList, currentBranches };

// Start the HTTP server plus periodic sync. Resolves with the URL once listening.
// port: override cfg.port (0 = pick a free port).
export function startServer({ port = cfg.port, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      const url = `http://localhost:${server.address().port}`;
      if (!quiet) {
        console.log(`WorkLog running at ${url}`);
        console.log(`Config: ${CONFIG_PATH}`);
        if (!cfg.github.token) console.log('  ! GitHub token not set — PR tracking disabled');
        if (!cfg.jira.token) console.log('  ! Jira email/token not set — Jira tracking disabled');
      }
      syncAll();
      setInterval(() => {
        const last = Date.parse(getMeta(db, 'last_sync')) || 0;
        if (!syncing && Date.now() - last >= Math.max(1, cfg.syncMinutes) * 60000) syncAll();
      }, 60000).unref();
      setInterval(() => { if (syncDir(cfg) && !syncing) syncFolder(); }, 60000).unref();
      resolve({ url, port: server.address().port });
    });
  });
}
