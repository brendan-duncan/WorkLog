import { DatabaseSync } from 'node:sqlite';

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'note',
      body TEXT NOT NULL,
      repo TEXT,
      branch TEXT,
      refs TEXT NOT NULL DEFAULT '',
      done INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS notes_branch ON notes(repo, branch);
    CREATE INDEX IF NOT EXISTS notes_created ON notes(created_at);

    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      body, branch, refs, content='notes', content_rowid='id', tokenize='porter unicode61');
    CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
      INSERT INTO notes_fts(rowid, body, branch, refs) VALUES (new.id, new.body, new.branch, new.refs);
    END;
    CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, body, branch, refs) VALUES ('delete', old.id, old.body, old.branch, old.refs);
    END;
    CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, body, branch, refs) VALUES ('delete', old.id, old.body, old.branch, old.refs);
      INSERT INTO notes_fts(rowid, body, branch, refs) VALUES (new.id, new.body, new.branch, new.refs);
    END;

    CREATE TABLE IF NOT EXISTS branches (
      repo TEXT NOT NULL,
      name TEXT NOT NULL,
      last_commit TEXT,
      last_subject TEXT,
      upstream TEXT,
      exists_locally INTEGER NOT NULL DEFAULT 1,
      first_seen TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (repo, name)
    );

    CREATE TABLE IF NOT EXISTS prs (
      key TEXT PRIMARY KEY,            -- owner/repo#number
      repo TEXT, number INTEGER, title TEXT, url TEXT,
      state TEXT,                      -- open | closed | merged
      draft INTEGER DEFAULT 0,
      author TEXT,
      is_mine INTEGER DEFAULT 0,
      review_direct INTEGER DEFAULT 0, -- review requested from me personally
      review_team INTEGER DEFAULT 0,   -- review requested from a team I'm on
      involved INTEGER DEFAULT 0,
      review_decision TEXT,            -- approved | changes_requested | null
      head_ref TEXT, base_ref TEXT,
      created_at TEXT, updated_at TEXT, merged_at TEXT, closed_at TEXT,
      merge_sha TEXT,
      comments INTEGER,
      seen_updated_at TEXT,
      snoozed_until TEXT,
      first_seen TEXT
    );

    CREATE TABLE IF NOT EXISTS jira (
      key TEXT PRIMARY KEY,
      summary TEXT, status TEXT, status_category TEXT, priority TEXT, issue_type TEXT,
      url TEXT, created_at TEXT, updated_at TEXT, due TEXT, resolved_at TEXT,
      assigned INTEGER DEFAULT 1,
      seen_updated_at TEXT,
      snoozed_until TEXT,
      first_seen TEXT
    );

    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);

    -- What each branch changed (its commits that aren't on trunk/staging). Kept after the branch is
    -- deleted, so "where did I work on X" still finds it.
    CREATE TABLE IF NOT EXISTS branch_analysis (
      repo TEXT NOT NULL, name TEXT NOT NULL,
      tip TEXT, analyzed_at TEXT,
      commits INTEGER, files INTEGER, ins INTEGER, del INTEGER,
      authors TEXT,      -- JSON [{name, email, commits}]
      areas TEXT,        -- JSON [{path, lines}]
      kinds TEXT,        -- JSON {"C++": lines, ...}
      log TEXT,          -- JSON [{sha, date, subject}]
      file_list TEXT,    -- JSON [{path, ins, del}]
      summary TEXT,
      PRIMARY KEY (repo, name)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS branch_fts USING fts5(
      repo UNINDEXED, name, subjects, paths, idents, tokenize='porter unicode61');
  `);
  // Columns added after the first release.
  const addCol = (table, col, type) => {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  };
  addCol('branches', 'tip', 'TEXT');
  addCol('branches', 'track', 'TEXT');          // '', '[gone]', '[ahead 1, behind 2]'
  addCol('branches', 'remote_ref', 'TEXT');     // origin/<name> if it exists (pushed, even without tracking)
  addCol('branches', 'pr_checked_at', 'TEXT');  // last time GitHub was asked for PRs from this branch
  addCol('prs', 'head_sha', 'TEXT');
  return db;
}

export const nowIso = () => new Date().toISOString();

export function getMeta(db, k) {
  return db.prepare('SELECT v FROM meta WHERE k = ?').get(k)?.v ?? null;
}
export function setMeta(db, k, v) {
  db.prepare('INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v == null ? null : String(v));
}

// Pull Jira keys and PR numbers out of free text so notes can be cross-referenced.
export function extractRefs(text) {
  const refs = new Set();
  for (const m of text.matchAll(/\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g)) refs.add(m[1]);
  for (const m of text.matchAll(/(?:\bPR\s*#?|(?<![\w/])#|\/pull\/)(\d{3,})\b/gi)) refs.add('pr:' + m[1]);
  return [...refs].join(' ');
}

// Turn user input into a safe FTS5 prefix query: every word must match.
// mode 'or' matches any word (ranked), for "where did I…" style searches.
export function ftsQuery(q, mode = 'and') {
  const toks = (q || '').match(/[\p{L}\p{N}_]+/gu) || [];
  return toks.map(t => `"${t}"*`).join(mode === 'or' ? ' OR ' : ' ');
}

export function insertNote(db, { body, kind = 'note', repo = null, branch = null, created_at = null }) {
  const now = nowIso();
  const r = db.prepare(`INSERT INTO notes(created_at, updated_at, kind, body, repo, branch, refs)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(created_at || now, now, kind, body, repo || null, branch || null, extractRefs(body));
  return Number(r.lastInsertRowid);
}
