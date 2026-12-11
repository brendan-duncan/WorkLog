#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// WorkLog MCP server (stdio). Lets Claude (or any MCP client) search your notes, branches, PRs and history:
//   claude mcp add --scope user worklog -- node /path/to/WorkLog/bin/wl-mcp.js
// Reads the same ~/.worklog database as the app; the app doesn't need to be running.
console.log = console.error; // stdout is the protocol channel

const S = await import('../lib/server.js');
const { insertNote } = await import('../lib/db.js');
const { readFileSync } = await import('node:fs');
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;

const day = iso => iso ? iso.slice(0, 10) : '?';
// Computer labels (only meaningful once more than one computer syncs).
const names = () => new Map(S.machinesList().map(m => [m.id, m.name]));
const on = id => { const n = names(); return n.size > 1 && id ? ` (${n.get(id) || 'another computer'})` : ''; };
// Pick up other computers' changes from the sync folder, at most once a minute (the app may not be running).
let lastFolderSync = 0;
async function fresh() {
  await fresh();
  if (S.cfg.sync?.dir && Date.now() - lastFolderSync > 60000) { lastFolderSync = Date.now(); S.syncFolder(); }
}
const prLine = p => `#${p.number} ${p.title} — ${p.state}${p.merged_at ? ' ' + day(p.merged_at) : ''}${p.author ? ` by ${p.author}` : ''}${p.head_ref ? ` (branch ${p.head_ref})` : ''} ${p.url || ''}`;
const noteLine = n => `- ${day(n.created_at)} [${n.kind}]${n.branch ? ` on ${n.branch}` : ''}${on(n.machine)}: ${n.body.replace(/\n/g, '\n    ')}`;
const jiraLine = j => `- ${j.key} ${j.summary} — ${j.status}${j.resolved_at ? ' (resolved ' + day(j.resolved_at) + ')' : ''} ${j.url || ''}`;
const branchLine = b => {
  const lines = [`- ${b.name}${on(b.machine)}${b.exists_locally ? '' : ' (deleted)'}: ${b.summary || 'not analyzed'}; last commit ${day(b.last_commit)}${b.prs?.length ? '; PRs ' + b.prs.map(p => `#${p.number} ${p.state}`).join(', ') : ''}`];
  if (b.match?.subjects) lines.push(`    commits: ${b.match.subjects.replace(/\n/g, ' · ')}`);
  if (b.match?.paths) lines.push(`    files: ${b.match.paths}`);
  return lines.join('\n');
};
const section = (title, items, fn) => items.length ? `## ${title} (${items.length})\n${items.map(fn).join('\n')}` : '';
const join = parts => parts.filter(Boolean).join('\n\n') || 'Nothing found.';

function currentBranchFor(repo) {
  const r = S.cfg.repos.find(x => x.name === repo) || S.cfg.repos[0];
  return { repo: r?.name ?? null, branch: r ? S.currentBranches[r.name] : null };
}

const TOOLS = [
  {
    name: 'where_did_i_work_on',
    description: 'Find where the user worked on something (a feature, API, bug, file or identifier such as "uniform buffer writeBuffer"). '
      + 'Searches their WorkLog notes, local git branches (by commit messages, changed file paths and identifiers in the diffs; '
      + 'deleted branches are still indexed), GitHub PRs, Jira tickets, and, when search_code is true, their own commits on trunk and local '
      + 'branches whose diffs add or remove the most specific term. Use this first for "where/when did I…" questions.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to look for, e.g. "uniform buffer writeBuffer".' },
        search_code: { type: 'boolean', description: 'Also search the diffs of the user\'s commits (git log -G). Slower (seconds). Default true.' },
        since: { type: 'string', description: 'How far back the commit search goes, in git date syntax. Default "3 years ago".' },
      },
      required: ['query'],
    },
    async run({ query, search_code = true, since }) {
      await fresh();
      const r = await S.where(query, { code: search_code, since });
      return join([
        section('Notes', r.notes, noteLine),
        section('Branches whose changes match', r.branches, branchLine),
        section('Pull requests', r.prs, p => '- ' + prLine(p)),
        section('Jira', r.jira, jiraLine),
        r.commits && section('Your commits whose diffs touch it', r.commits, c =>
          `- ${day(c.date)} ${c.sha.slice(0, 10)} ${c.subject}${c.pr ? ` (PR #${c.pr.number}${c.pr.title ? ' ' + c.pr.title : ''})` : ''}${c.refs ? ` [${c.refs}]` : ''}\n    ${c.files.slice(0, 6).join(', ')}${c.files.length > 6 ? ` +${c.files.length - 6} more` : ''}`),
      ]);
    },
  },
  {
    name: 'search_code_history',
    description: 'Commits on trunk and local branches whose diffs add or remove lines matching a regex (git log -G), newest first, with files and PR numbers. '
      + 'By default only the user\'s own commits.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression matched against changed lines, e.g. "writeBuffer".' },
        all_authors: { type: 'boolean', description: 'Include everyone\'s commits, not just the user\'s. Default false.' },
        since: { type: 'string', description: 'git date, default "3 years ago".' },
        repo: { type: 'string', description: 'Repo name from the WorkLog config. Default: the first one.' },
        limit: { type: 'number', description: 'Max commits, default 40.' },
      },
      required: ['pattern'],
    },
    async run({ pattern, all_authors = false, since, repo, limit }) {
      const cs = await S.codeHistory(pattern, { repo, since, mine: !all_authors, limit });
      return section('Commits', cs, c => `- ${day(c.date)} ${c.sha.slice(0, 10)} ${c.author}: ${c.subject}${c.pr ? ` (PR #${c.pr.number})` : ''}${c.refs ? ` [${c.refs}]` : ''}\n    ${c.files.join(', ')}`) || 'No matching commits.';
    },
  },
  {
    name: 'search_notes',
    description: 'The user\'s WorkLog notes (notes, conversations, decisions, todos), newest first. All filters are optional.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Full-text search; every word must match.' },
        branch: { type: 'string' },
        kind: { type: 'string', enum: ['note', 'conversation', 'decision', 'todo'] },
        since: { type: 'string', description: 'ISO date, e.g. 2026-11-01.' },
        limit: { type: 'number', description: 'Default 50.' },
      },
    },
    async run({ query, branch, kind, since, limit = 50 }) {
      await fresh();
      const notes = S.notesQuery({ q: query, branch, kind, since, limit });
      return section('Notes', notes, noteLine) || 'No notes found.';
    },
  },
  {
    name: 'review_branches',
    description: 'Review every local git branch (on this computer and, if they sync, the user\'s other computers): which are safe to delete (merged, or nothing of their own), which to check, which were never pushed, '
      + 'and which are in progress, each with a summary of what it changes and its PRs. Includes a git command to delete the safe ones '
      + '(never run it without the user asking).',
    inputSchema: { type: 'object', properties: {} },
    async run() { await fresh(); return S.reviewText(await S.reviewBranches()); },
  },
  {
    name: 'branch_details',
    description: 'Everything about one branch: what it changes (areas, file types, commits, files), its PRs and the notes on it.',
    inputSchema: {
      type: 'object',
      properties: { branch: { type: 'string' }, repo: { type: 'string', description: 'Default: the first configured repo.' } },
      required: ['branch'],
    },
    async run({ branch, repo }) {
      await fresh();
      const d = S.branchDetail(repo || S.cfg.repos[0]?.name, branch);
      const a = d.analysis;
      return join([
        `# ${branch}\n${a?.summary || 'Not analyzed (unknown branch?)'}${d.branch.last_commit ? `\nLast commit ${day(d.branch.last_commit)}: ${d.branch.last_subject}` : ''}`,
        a && `Authors: ${a.authors.map(x => `${x.name} (${x.commits})`).join(', ')}\nAreas: ${a.areas.slice(0, 10).map(x => `${x.path} (${x.lines})`).join(', ')}`,
        section('Pull requests', d.prs, p => '- ' + prLine(p)),
        section('Notes', d.notes, noteLine),
        a && section('Commits', a.log.slice(0, 60), c => `- ${day(c.date)} ${c.sha.slice(0, 10)} ${c.subject}`),
        a && section('Files', a.file_list.slice(0, 80), f => `- ${f.path} +${f.ins} −${f.del}`),
      ]);
    },
  },
  {
    name: 'recent_activity',
    description: 'What the user did recently (for standups and summaries): notes, branches with commits, and PRs/Jira updated in the last N days.',
    inputSchema: { type: 'object', properties: { days: { type: 'number', description: 'Default 7.' } } },
    async run({ days = 7 }) {
      await fresh();
      const since = new Date(Date.now() - days * 864e5).toISOString();
      const notes = S.notesQuery({ since, limit: 500 }).reverse();
      const branches = S.allBranches().filter(b => b.last_commit >= since);
      const prs = S.db.prepare(`SELECT * FROM prs WHERE (is_mine = 1 OR involved = 1) AND updated_at >= ? ORDER BY updated_at DESC`).all(since);
      const jira = S.db.prepare(`SELECT * FROM jira WHERE assigned = 1 AND updated_at >= ? ORDER BY updated_at DESC`).all(since);
      return join([section('Notes', notes, noteLine), section('Branches with commits', branches, branchLine),
        section('PRs updated', prs, p => '- ' + prLine(p)), section('Jira updated', jira, jiraLine)]);
    },
  },
  {
    name: 'add_note',
    description: 'Save a note to the user\'s WorkLog. Only when the user asks you to record something. Branch defaults to the branch checked out in the first configured repo.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        kind: { type: 'string', enum: ['note', 'conversation', 'decision', 'todo'], description: 'Default "note".' },
        branch: { type: 'string', description: 'Branch to attach it to; "" for none.' },
        repo: { type: 'string' },
      },
      required: ['text'],
    },
    async run({ text, kind = 'note', branch, repo }) {
      await S.refreshBranches();
      const cur = currentBranchFor(repo);
      const br = branch === undefined ? (cur.branch && cur.branch !== 'HEAD' ? cur.branch : null) : branch || null;
      const id = insertNote(S.db, { body: text.trim(), kind, repo: br ? (repo || cur.repo) : null, branch: br });
      if (S.cfg.sync?.dir) S.syncFolder({ exportOnly: true });
      return `Saved note #${id}${br ? ` on ${br}` : ''}.`;
    },
  },
];

// ---------- JSON-RPC over stdio (newline-delimited) ----------
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

async function handle(msg) {
  const { id, method, params = {} } = msg;
  if (id === undefined) return; // notifications (initialized, cancelled, …)
  try {
    if (method === 'initialize') {
      return send({ id, result: {
        protocolVersion: SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'worklog', version: VERSION },
        instructions: 'WorkLog holds the user\'s work notes, local git branches (with what each changed), GitHub PRs and Jira tickets. '
          + 'Use where_did_i_work_on for "where/when did I work on X" questions, recent_activity for summaries, review_branches for branch cleanup.',
      } });
    }
    if (method === 'ping') return send({ id, result: {} });
    if (method === 'tools/list') return send({ id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
    if (method === 'tools/call') {
      const tool = TOOLS.find(t => t.name === params.name);
      if (!tool) return send({ id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
      try {
        const text = await tool.run(params.arguments || {});
        return send({ id, result: { content: [{ type: 'text', text }] } });
      } catch (e) {
        return send({ id, result: { content: [{ type: 'text', text: `Error: ${e.message || e}` }], isError: true } });
      }
    }
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    send({ id, error: { code: -32603, message: String(e.message || e) } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    for (const m of Array.isArray(msg) ? msg : [msg]) handle(m);
  }
});
process.stdin.on('end', () => process.exit(0));
