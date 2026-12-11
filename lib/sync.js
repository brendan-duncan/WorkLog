// Multi-computer sync through a shared folder (iCloud Drive, Google Drive, OneDrive, Dropbox, a network share…).
//
//   <sync dir>/machines/<machine id>/machine.json    who this computer is
//                                    notes.json      every note it knows about (including deletions)
//                                    branches.json   its local branches, their analysis and review
//
// Each computer writes only its own folder and reads everyone else's, so the sync client never sees two
// computers editing the same file. Notes merge by id, newest edit wins; branches belong to the computer they're on.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { getMeta, setMeta, nowIso, extractRefs, machineId } from './db.js';

const NOTE_FIELDS = ['uid', 'created_at', 'updated_at', 'kind', 'body', 'repo', 'branch', 'done', 'machine', 'deleted'];
const json = v => JSON.stringify(v, null, 1);
const hash = s => createHash('sha1').update(s).digest('hex');

export const syncDir = cfg => cfg.sync?.dir || null;
const machinesDir = cfg => path.join(syncDir(cfg), 'machines');

// Write only when the content changed, atomically, so sync clients upload as little as possible.
function writeIfChanged(db, file, content) {
  const key = 'sync_hash:' + path.basename(file);
  const h = hash(content);
  if (getMeta(db, key) === h && fs.existsSync(file)) return false;
  fs.writeFileSync(file + '.tmp', content);
  fs.renameSync(file + '.tmp', file);
  setMeta(db, key, h);
  return true;
}

// iCloud may have evicted a file to save space, leaving ".name.icloud". Ask for it and try again next round.
function readCloudFile(file) {
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  const placeholder = path.join(path.dirname(file), '.' + path.basename(file) + '.icloud');
  if (process.platform === 'darwin' && fs.existsSync(placeholder)) execFile('brctl', ['download', file], () => {});
  return null;
}

// ---------- export (this computer) ----------
export function exportMachine(db, cfg, { name, branches }) {
  const me = machineId(db);
  const dir = path.join(machinesDir(cfg), me);
  fs.mkdirSync(dir, { recursive: true });
  const notes = db.prepare(`SELECT ${NOTE_FIELDS.join(', ')} FROM notes ORDER BY created_at`).all();
  const wrote = {
    notes: writeIfChanged(db, path.join(dir, 'notes.json'), json({ machine: me, notes })),
    branches: writeIfChanged(db, path.join(dir, 'branches.json'), json({ machine: me, branches })),
  };
  // machine.json doubles as a heartbeat: rewrite when something changed, or hourly.
  const last = getMeta(db, 'sync_heartbeat');
  if (wrote.notes || wrote.branches || !last || Date.now() - Date.parse(last) > 3600e3) {
    const info = { id: me, name, platform: process.platform, updated_at: nowIso() };
    fs.writeFileSync(path.join(dir, 'machine.json.tmp'), json(info));
    fs.renameSync(path.join(dir, 'machine.json.tmp'), path.join(dir, 'machine.json'));
    setMeta(db, 'sync_heartbeat', info.updated_at);
  }
  db.prepare(`INSERT INTO machines(id, name, platform, last_seen) VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, platform=excluded.platform, last_seen=excluded.last_seen`)
    .run(me, name, process.platform, nowIso());
  return wrote;
}

// ---------- import (other computers) ----------
export function importPeers(db, cfg) {
  const me = machineId(db);
  const root = machinesDir(cfg);
  if (!fs.existsSync(root)) return { machines: 0, notes: 0, branches: 0 };
  const stats = { machines: 0, notes: 0, branches: 0, errors: [] };
  for (const id of fs.readdirSync(root)) {
    if (id === me || id.startsWith('.')) continue;
    const dir = path.join(root, id);
    try {
      const m = JSON.parse(readCloudFile(path.join(dir, 'machine.json')) || 'null');
      if (!m) continue;
      stats.machines++;
      db.prepare(`INSERT INTO machines(id, name, platform, last_seen) VALUES (?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, platform=excluded.platform, last_seen=excluded.last_seen`)
        .run(id, m.name, m.platform, m.updated_at);
      stats.notes += importFile(db, path.join(dir, 'notes.json'), d => mergeNotes(db, d.notes || []));
      stats.branches += importFile(db, path.join(dir, 'branches.json'), d => replacePeerBranches(db, id, d.branches || []));
    } catch (e) { stats.errors.push(`${id}: ${e.message}`); }
  }
  return stats;
}

// Re-read a file only when it changed. A half-downloaded file fails to parse; it's retried next round.
function importFile(db, file, apply) {
  let st;
  try { st = fs.statSync(file); } catch { readCloudFile(file); return 0; }
  const key = 'sync_seen:' + file;
  const stamp = `${st.mtimeMs}:${st.size}`;
  if (getMeta(db, key) === stamp) return 0;
  const text = readCloudFile(file);
  if (text == null) return 0;
  const data = JSON.parse(text);
  db.exec('BEGIN');
  try { const n = apply(data); db.exec('COMMIT'); setMeta(db, key, stamp); return n; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

function mergeNotes(db, notes) {
  const get = db.prepare('SELECT id, updated_at FROM notes WHERE uid = ?');
  const ins = db.prepare(`INSERT INTO notes(uid, created_at, updated_at, kind, body, repo, branch, done, machine, deleted, refs)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const upd = db.prepare(`UPDATE notes SET updated_at=?, kind=?, body=?, repo=?, branch=?, done=?, deleted=?, refs=? WHERE id=?`);
  let n = 0;
  for (const r of notes) {
    if (!r.uid) continue;
    const cur = get.get(r.uid);
    if (!cur) {
      ins.run(r.uid, r.created_at, r.updated_at, r.kind, r.body, r.repo, r.branch, r.done ? 1 : 0, r.machine, r.deleted ? 1 : 0, extractRefs(r.body || ''));
      n++;
    } else if (r.updated_at > cur.updated_at) {
      upd.run(r.updated_at, r.kind, r.body, r.repo, r.branch, r.done ? 1 : 0, r.deleted ? 1 : 0, extractRefs(r.body || ''), cur.id);
      n++;
    }
  }
  return n;
}

function replacePeerBranches(db, machine, branches) {
  db.prepare('DELETE FROM peer_branches WHERE machine = ?').run(machine);
  db.prepare('DELETE FROM branch_fts WHERE machine = ?').run(machine);
  const ins = db.prepare(`INSERT INTO peer_branches(machine, repo, name, last_commit, last_subject, upstream, track, remote_ref, tip,
      exists_locally, is_current, commits, files, ins, del, summary, analysis, review) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const fts = db.prepare('INSERT INTO branch_fts(machine, repo, name, subjects, paths, idents) VALUES (?,?,?,?,?,?)');
  for (const b of branches) {
    ins.run(machine, b.repo, b.name, b.last_commit, b.last_subject, b.upstream, b.track, b.remote_ref, b.tip,
      b.exists_locally ? 1 : 0, b.is_current ? 1 : 0, b.commits ?? null, b.files ?? null, b.ins ?? null, b.del ?? null,
      b.summary ?? null, b.analysis ? JSON.stringify(b.analysis) : null, b.review ? JSON.stringify(b.review) : null);
    if (b.index) fts.run(machine, b.repo, b.name, b.index.subjects, b.index.paths, b.index.idents);
  }
  return branches.length;
}

// Is the folder usable? (parent exists, writable) Also lists the computers already syncing there.
export function checkSyncDir(dir, me) {
  if (!dir) return { ok: false, error: 'Choose a folder first.' };
  if (!path.isAbsolute(dir)) return { ok: false, error: 'Use a full path, e.g. one picked with Browse.' };
  if (!fs.existsSync(path.dirname(dir))) return { ok: false, error: `${path.dirname(dir)} doesn't exist. Is the cloud drive installed and signed in?` };
  try {
    fs.mkdirSync(path.join(dir, 'machines'), { recursive: true });
    const probe = path.join(dir, 'machines', `.probe-${process.pid}`);
    fs.writeFileSync(probe, 'x'); fs.unlinkSync(probe);
    const machines = [];
    for (const id of fs.readdirSync(path.join(dir, 'machines')).filter(x => !x.startsWith('.') && x !== me)) {
      try {
        const m = JSON.parse(readCloudFile(path.join(dir, 'machines', id, 'machine.json')) || 'null');
        machines.push({ id, name: m?.name || 'another computer', updated_at: m?.updated_at || null });
      } catch { machines.push({ id, name: 'another computer', updated_at: null }); }
    }
    return { ok: true, machines };
  } catch (e) { return { ok: false, error: e.code === 'EACCES' || e.code === 'EPERM' ? "WorkLog can't write there." : e.message }; }
}

// Cloud folders that exist on this computer, to suggest in setup.
export function suggestSyncDirs(home) {
  const c = [];
  const cs = path.join(home, 'Library', 'CloudStorage');
  if (fs.existsSync(cs)) for (const d of fs.readdirSync(cs)) {
    const base = path.join(cs, d);
    if (d.startsWith('.') || !isDir(base)) continue;
    const mydrive = path.join(base, 'My Drive');
    c.push({ label: d.replace(/^GoogleDrive-/, 'Google Drive (').replace(/^OneDrive-/, 'OneDrive (') + (d.includes('-') ? ')' : ''),
      path: path.join(fs.existsSync(mydrive) ? mydrive : base, 'WorkLog') });
  }
  const icloud = path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
  if (fs.existsSync(icloud)) c.push({ label: 'iCloud Drive', path: path.join(icloud, 'WorkLog') });
  for (const d of ['Dropbox', 'OneDrive', 'Google Drive', 'My Drive']) {
    const p = path.join(home, d);
    const inner = path.join(p, 'My Drive');
    if (fs.existsSync(p)) c.push({ label: d, path: path.join(isDir(inner) ? inner : p, 'WorkLog') });
  }
  // Google Drive for desktop on Windows mounts as a drive letter (usually G:) with "My Drive" inside.
  if (process.platform === 'win32') for (const L of 'GHIJKLMNOPQRSTUVWXYZDEF') {
    const p = `${L}:\\My Drive`;
    try { if (fs.existsSync(p)) { c.push({ label: `Google Drive (${L}:)`, path: path.join(p, 'WorkLog') }); break; } } catch {}
  }
  if (process.platform === 'win32') for (const env of ['OneDriveCommercial', 'OneDrive']) {
    if (process.env[env] && !c.some(x => x.path.startsWith(process.env[env]))) c.push({ label: env === 'OneDriveCommercial' ? 'OneDrive (work)' : 'OneDrive', path: path.join(process.env[env], 'WorkLog') });
  }
  // The same drive can show up twice (e.g. ~/Google Drive is a link into CloudStorage).
  const seen = new Set();
  return c.filter(x => { let k; try { k = fs.realpathSync(path.dirname(x.path)); } catch { k = x.path; } return !seen.has(k) && seen.add(k); });
}
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
