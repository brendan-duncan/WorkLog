import { nowIso, getMeta, setMeta } from './db.js';

async function ghFetch(cfg, path) {
  const res = await fetch(cfg.github.apiUrl + path, {
    headers: {
      Authorization: `Bearer ${cfg.github.token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'worklog',
    },
  });
  if (!res.ok) throw new Error(`GitHub ${res.status} ${path}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function search(cfg, q, maxPages = 3) {
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await ghFetch(cfg, `/search/issues?per_page=100&page=${page}&q=${encodeURIComponent(q)}`);
    items.push(...r.items);
    if (r.items.length < 100) break;
  }
  return items;
}

async function pool(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: n }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

const repoOf = item => item.repository_url.split('/repos/')[1];

export async function syncGitHub(db, cfg) {
  if (!cfg.github.token) return { skipped: 'no GitHub token configured' };

  let login = getMeta(db, 'github_login');
  if (!login) {
    login = (await ghFetch(cfg, '/user')).login;
    setMeta(db, 'github_login', login);
  }
  const since = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  const Q = {
    mineOpen: `is:pr is:open author:${login}`,
    mineDone: `is:pr is:closed author:${login} closed:>=${since}`,
    direct: `is:pr is:open user-review-requested:${login}`,
    team: `is:pr is:open review-requested:${login}`,
    involved: `is:pr is:open involves:${login} -author:${login}`,
    changes: `is:pr is:open author:${login} review:changes_requested`,
    approved: `is:pr is:open author:${login} review:approved`,
  };
  const results = {};
  for (const [k, q] of Object.entries(Q)) results[k] = await search(cfg, q);

  const keyOf = it => `${repoOf(it)}#${it.number}`;
  const setOf = k => new Set(results[k].map(keyOf));
  const direct = setOf('direct'), team = setOf('team'), involved = setOf('involved');
  const changes = setOf('changes'), approved = setOf('approved');

  const all = new Map();
  for (const list of Object.values(results)) for (const it of list) all.set(keyOf(it), it);

  const existing = new Map(db.prepare('SELECT key, updated_at, head_ref, head_sha, state FROM prs').all().map(r => [r.key, r]));
  const now = nowIso();
  const upsert = db.prepare(`
    INSERT INTO prs(key, repo, number, title, url, state, draft, author, is_mine, review_direct, review_team, involved,
      review_decision, created_at, updated_at, merged_at, closed_at, comments, seen_updated_at, first_seen)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET title=excluded.title, url=excluded.url, state=excluded.state, draft=excluded.draft,
      review_direct=excluded.review_direct, review_team=excluded.review_team, involved=excluded.involved,
      review_decision=excluded.review_decision, updated_at=excluded.updated_at, merged_at=excluded.merged_at,
      closed_at=excluded.closed_at, comments=excluded.comments`);

  const needDetail = [];
  db.exec('BEGIN');
  try {
    // Clear "pending" flags; they get re-set from this sync's results.
    db.exec(`UPDATE prs SET review_direct = 0, review_team = 0, review_decision = NULL WHERE state = 'open'`);
    for (const [key, it] of all) {
      const mine = it.user?.login === login;
      const merged = it.pull_request?.merged_at;
      const state = it.state === 'open' ? 'open' : merged ? 'merged' : 'closed';
      const isDirect = direct.has(key);
      const prev = existing.get(key);
      // First time we see something, treat it as already seen — except review requests, which should nag.
      const seen = prev ? null : (isDirect ? null : it.updated_at);
      upsert.run(key, repoOf(it), it.number, it.title, it.html_url, state, it.draft ? 1 : 0, it.user?.login ?? null,
        mine ? 1 : 0, isDirect ? 1 : 0, team.has(key) && !isDirect ? 1 : 0, involved.has(key) || isDirect || team.has(key) ? 1 : 0,
        changes.has(key) ? 'changes_requested' : approved.has(key) ? 'approved' : null,
        it.created_at, it.updated_at, merged ?? null, it.closed_at ?? null, it.comments ?? 0, seen, now);
      if (!prev || !prev.head_ref || !prev.head_sha || prev.updated_at !== it.updated_at) needDetail.push(key);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }

  // PRs we thought were open but that dropped out of every open search: refresh them individually.
  for (const r of db.prepare(`SELECT key FROM prs WHERE state = 'open'`).all()) {
    if (!all.has(r.key)) needDetail.push(r.key);
  }

  const upd = db.prepare(`UPDATE prs SET head_ref=?, base_ref=?, head_sha=?, merge_sha=?, state=?, draft=?, merged_at=?, closed_at=?, updated_at=? WHERE key=?`);
  const errors = [];
  await pool([...new Set(needDetail)], 6, async key => {
    const [repo, num] = key.split('#');
    try {
      const p = await ghFetch(cfg, `/repos/${repo}/pulls/${num}`);
      const state = p.state === 'open' ? 'open' : p.merged_at ? 'merged' : 'closed';
      upd.run(p.head?.ref ?? null, p.base?.ref ?? null, p.head?.sha ?? null, p.merge_commit_sha ?? null, state, p.draft ? 1 : 0,
        p.merged_at ?? null, p.closed_at ?? null, p.updated_at, key);
    } catch (e) { errors.push(String(e.message || e)); }
  });

  return { login, prs: all.size, details: needDetail.length, errors: errors.slice(0, 3) };
}

// Store a PR from the REST API (pulls endpoint) without touching its review/attention flags.
function upsertPull(db, p, login) {
  const state = p.state === 'open' ? 'open' : p.merged_at ? 'merged' : 'closed';
  const repo = p.base?.repo?.full_name;
  db.prepare(`INSERT INTO prs(key, repo, number, title, url, state, draft, author, is_mine, created_at, updated_at, merged_at, closed_at,
      head_ref, base_ref, head_sha, merge_sha, seen_updated_at, first_seen)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET title=excluded.title, state=excluded.state, draft=excluded.draft, updated_at=excluded.updated_at,
      merged_at=excluded.merged_at, closed_at=excluded.closed_at, head_ref=excluded.head_ref, base_ref=excluded.base_ref,
      head_sha=excluded.head_sha, merge_sha=excluded.merge_sha`)
    .run(`${repo}#${p.number}`, repo, p.number, p.title, p.html_url, state, p.draft ? 1 : 0, p.user?.login ?? null,
      p.user?.login === login ? 1 : 0, p.created_at, p.updated_at, p.merged_at ?? null, p.closed_at ?? null,
      p.head?.ref ?? null, p.base?.ref ?? null, p.head?.sha ?? null, p.merge_commit_sha ?? null, p.updated_at, nowIso());
}

// Find PRs for local branches the regular sync doesn't know about (older than 120 days, or someone else's),
// and PRs checked out for review as "pr-12345". items: [{ repo, name, ghRepo }]
export async function lookupBranchPRs(db, cfg, items) {
  if (!cfg.github.token || !items.length) return { checked: 0 };
  const login = getMeta(db, 'github_login');
  const mark = db.prepare('UPDATE branches SET pr_checked_at = ? WHERE repo = ? AND name = ?');
  const errors = [];
  let found = 0;
  await pool(items, 4, async it => {
    try {
      const num = it.name.match(/^pr-(\d+)$/)?.[1];
      const pulls = num
        ? [await ghFetch(cfg, `/repos/${it.ghRepo}/pulls/${num}`)]
        : await ghFetch(cfg, `/repos/${it.ghRepo}/pulls?state=all&per_page=10&head=${encodeURIComponent(it.ghRepo.split('/')[0] + ':' + it.name)}`);
      for (const p of pulls) { upsertPull(db, p, login); found++; }
      mark.run(nowIso(), it.repo, it.name);
    } catch (e) { errors.push(String(e.message || e)); }
  });
  return { checked: items.length, found, errors: errors.slice(0, 3) };
}
