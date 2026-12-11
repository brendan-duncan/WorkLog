#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Quick note from the terminal:
//   wl "talked to Sam about the shader cache bug"     (branch = current git branch if run inside a tracked repo)
//   wl -c "conversation with ..."   -t "todo ..."   -d "decision ..."
//   wl -b some/branch "note"        wl -B "note with no branch"
//   wl                               (opens $EDITOR-less multiline: type, then Ctrl-D)
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, DB_PATH } from '../lib/config.js';
import { openDb, insertNote } from '../lib/db.js';

const args = process.argv.slice(2);
let kind = 'note', branch, noBranch = false;
const text = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-c') kind = 'conversation';
  else if (a === '-t') kind = 'todo';
  else if (a === '-d') kind = 'decision';
  else if (a === '-b') branch = args[++i];
  else if (a === '-B') noBranch = true;
  else if (a === '-h' || a === '--help') {
    console.log('usage: wl [-c|-t|-d] [-b branch | -B] "note text"'); process.exit(0);
  } else text.push(a);
}

let body = text.join(' ').trim();
if (!body) {
  if (process.stdin.isTTY) console.error('Type your note, then Ctrl-D:');
  let s = '';
  for await (const c of process.stdin) s += c;
  body = s.trim();
}
if (!body) process.exit(1);

const cfg = loadConfig();
let repo = null;
const git = (...a) => execFileSync('git', a, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
try {
  const top = path.resolve(git('rev-parse', '--show-toplevel'));
  const match = cfg.repos.find(r => path.resolve(r.path) === top);
  if (match) {
    repo = match.name;
    if (!branch && !noBranch) branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  }
} catch {}
if (branch && !repo) repo = cfg.repos[0]?.name ?? null;
if (noBranch) branch = null;

const db = openDb(DB_PATH);
const id = insertNote(db, { body, kind, repo, branch });
console.log(`#${id} saved${branch ? ` on ${branch}` : ''}`);
