import { nowIso } from './db.js';

async function jql(cfg, query) {
  const auth = Buffer.from(`${cfg.jira.email}:${cfg.jira.token}`).toString('base64');
  const issues = [];
  let nextPageToken;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(`${cfg.jira.baseUrl}/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jql: query, maxResults: 100, nextPageToken,
        fields: ['summary', 'status', 'priority', 'issuetype', 'updated', 'created', 'duedate', 'resolutiondate'],
      }),
    });
    if (!res.ok) throw new Error(`Jira ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const r = await res.json();
    issues.push(...r.issues);
    if (!r.nextPageToken || r.isLast) break;
    nextPageToken = r.nextPageToken;
  }
  return issues;
}

export async function syncJira(db, cfg) {
  if (!cfg.jira.email || !cfg.jira.token) return { skipped: 'no Jira email/token configured' };
  const open = await jql(cfg, 'assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC');
  const done = await jql(cfg, 'assignee = currentUser() AND resolved >= -120d ORDER BY resolved DESC');

  const existing = new Set(db.prepare('SELECT key FROM jira').all().map(r => r.key));
  const now = nowIso();
  const up = db.prepare(`
    INSERT INTO jira(key, summary, status, status_category, priority, issue_type, url, created_at, updated_at, due,
      resolved_at, assigned, seen_updated_at, first_seen)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?)
    ON CONFLICT(key) DO UPDATE SET summary=excluded.summary, status=excluded.status, status_category=excluded.status_category,
      priority=excluded.priority, issue_type=excluded.issue_type, updated_at=excluded.updated_at, due=excluded.due,
      resolved_at=excluded.resolved_at, assigned=1`);
  const seenKeys = new Set();
  db.exec('BEGIN');
  try {
    for (const it of [...open, ...done]) {
      const f = it.fields;
      const updated = new Date(f.updated).toISOString();
      seenKeys.add(it.key);
      up.run(it.key, f.summary, f.status?.name ?? null, f.status?.statusCategory?.key ?? null, f.priority?.name ?? null,
        f.issuetype?.name ?? null, `${cfg.jira.baseUrl}/browse/${it.key}`, new Date(f.created).toISOString(), updated,
        f.duedate ?? null, f.resolutiondate ? new Date(f.resolutiondate).toISOString() : null,
        existing.has(it.key) ? null : updated, now);
    }
    // Anything previously assigned that no longer shows up was reassigned away from me.
    const mark = db.prepare('UPDATE jira SET assigned = 0 WHERE key = ?');
    for (const k of existing) if (!seenKeys.has(k)) mark.run(k);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { open: open.length, resolved: done.length };
}
