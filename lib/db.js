import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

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

  // ---------- multi-computer sync ----------
  db.exec(`
    CREATE TABLE IF NOT EXISTS machines (
      id TEXT PRIMARY KEY, name TEXT, platform TEXT, last_seen TEXT
    );
    -- Other computers' local branches (with their analysis and review), from the sync folder.
    CREATE TABLE IF NOT EXISTS peer_branches (
      machine TEXT NOT NULL, repo TEXT NOT NULL, name TEXT NOT NULL,
      last_commit TEXT, last_subject TEXT, upstream TEXT, track TEXT, remote_ref TEXT, tip TEXT,
      exists_locally INTEGER, is_current INTEGER,
      commits INTEGER, files INTEGER, ins INTEGER, del INTEGER, summary TEXT,
      analysis TEXT,   -- JSON {authors, areas, kinds, log, file_list, analyzed_at}
      review TEXT,     -- JSON {group, label, reason} as computed on that machine
      PRIMARY KEY (machine, repo, name)
    );
  `);
  addCol('notes', 'uid', 'TEXT');        // global id, so the same note can be merged across computers
  addCol('notes', 'machine', 'TEXT');    // computer the note was written on
  addCol('notes', 'deleted', 'INTEGER NOT NULL DEFAULT 0'); // tombstone, so deletes sync too
  const me = machineId(db);
  db.prepare('UPDATE notes SET machine = ? WHERE machine IS NULL').run(me);
  for (const { id } of db.prepare('SELECT id FROM notes WHERE uid IS NULL').all()) db.prepare('UPDATE notes SET uid = ? WHERE id = ?').run(randomUUID(), id);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS notes_uid ON notes(uid)');
  // branch_fts gained a machine column: rebuild it once, keeping existing entries as this computer's.
  if (!db.prepare('PRAGMA table_info(branch_fts)').all().some(c => c.name === 'machine')) {
    db.exec(`BEGIN;
      CREATE VIRTUAL TABLE branch_fts_v2 USING fts5(machine UNINDEXED, repo UNINDEXED, name, subjects, paths, idents, tokenize='porter unicode61');
      INSERT INTO branch_fts_v2(machine, repo, name, subjects, paths, idents) SELECT '${me}', repo, name, subjects, paths, idents FROM branch_fts;
      DROP TABLE branch_fts;
      ALTER TABLE branch_fts_v2 RENAME TO branch_fts;
      COMMIT;`);
  }
  return db;
}

// A hash of this computer's hardware id (never the raw id, and it never leaves this machine).
function hardwareHash() {
  const run = (cmd, args) => { try { return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString(); } catch { return ''; } };
  let raw = '';
  if (process.platform === 'darwin') raw = run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']).match(/"IOPlatformUUID" = "([^"]+)"/)?.[1] || '';
  else if (process.platform === 'win32') raw = run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']).match(/MachineGuid\s+REG_SZ\s+(\S+)/)?.[1] || '';
  else { try { raw = fs.readFileSync('/etc/machine-id', 'utf8').trim(); } catch {} }
  return raw ? createHash('sha256').update(raw).digest('hex').slice(0, 16) : null;
}

// This computer's id in the sync folder. If the database was copied from another computer, it gets a new id.
let cachedId = null;
export function machineId(db) {
  if (cachedId) return cachedId;
  let id = getMeta(db, 'machine_id');
  const hw = hardwareHash(), seenHw = getMeta(db, 'machine_hw');
  if (!id || (hw && seenHw && hw !== seenHw)) id = randomUUID();
  setMeta(db, 'machine_id', id);
  if (hw) setMeta(db, 'machine_hw', hw);
  return (cachedId = id);
}

// Friendly default name: "Brendan's MacBook Pro" on macOS, the computer name elsewhere.
export function defaultMachineName() {
  if (process.platform === 'darwin') {
    try { return execFileSync('scutil', ['--get', 'ComputerName'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
  }
  return process.env.COMPUTERNAME || os.hostname().replace(/\.local$/, '');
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
  const r = db.prepare(`INSERT INTO notes(created_at, updated_at, kind, body, repo, branch, refs, uid, machine)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(created_at || now, now, kind, body, repo || null, branch || null, extractRefs(body),
    randomUUID(), machineId(db));
  return Number(r.lastInsertRowid);
}
