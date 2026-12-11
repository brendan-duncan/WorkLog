import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

export async function git(cwd, args, opts = {}) {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: opts.timeout || 60000 });
  return stdout;
}

export async function listBranches(repoPath) {
  const out = await git(repoPath, ['for-each-ref', '--sort=-committerdate',
    '--format=%(refname:short)%09%(committerdate:iso-strict)%09%(upstream:short)%09%(upstream:track)%09%(objectname)%09%(contents:subject)', 'refs/heads']);
  return out.split('\n').filter(Boolean).map(line => {
    const [name, date, upstream, track, tip, subject] = line.split('\t');
    return { name, last_commit: new Date(date).toISOString(), upstream: upstream || null, track: track || '', tip, last_subject: subject || '' };
  });
}

// Which of these remote branches exist? (one call, for checking whether local-only branches were pushed)
export async function existingRemoteRefs(repoPath, names, remote = 'origin') {
  if (!names.length) return new Set();
  const out = await git(repoPath, ['for-each-ref', '--format=%(refname:short)', ...names.map(n => `refs/remotes/${remote}/${n}`)]);
  return new Set(out.split('\n').filter(Boolean));
}

// Full ref names for patterns like 'origin/trunk', 'origin/*/staging'.
export async function resolveRefs(repoPath, patterns) {
  const out = await git(repoPath, ['for-each-ref', '--format=%(refname)', ...patterns.map(p => 'refs/remotes/' + p)]);
  return out.split('\n').filter(Boolean);
}

// owner/repo on the GitHub host, from the origin URL (https or ssh form).
export async function githubRepoOf(repoPath, webUrl) {
  try {
    const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).trim();
    const host = new URL(webUrl).host;
    const m = url.match(new RegExp(`${host.replace(/\./g, '\\.')}[:/]([^/]+/[^/]+?)(?:\\.git)?/?$`));
    return m ? m[1] : null;
  } catch { return null; }
}

export async function currentBranch(repoPath) {
  try { return (await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(); } catch { return null; }
}

// Which release/trunk branches already contain this commit? (needs a reasonably recent fetch)
export async function landedIn(repoPath, sha, patterns) {
  try {
    await git(repoPath, ['cat-file', '-e', sha + '^{commit}']);
  } catch {
    return { known: false, branches: [] };
  }
  const out = await git(repoPath, ['branch', '-r', '--contains', sha, '--list', ...patterns], { timeout: 180000 });
  return { known: true, branches: out.split('\n').map(s => s.trim()).filter(Boolean) };
}

// Search commit messages on local branches + trunk.
export async function searchCommits(repoPath, query, limit = 60) {
  const args = ['log', '--branches', '-i', '--regexp-ignore-case', '--fixed-strings', `--grep=${query}`,
    `-n${limit}`, '--format=%H%x09%cI%x09%an%x09%D%x09%s'];
  try { await git(repoPath, ['rev-parse', '--verify', '-q', 'origin/trunk']); args.push('origin/trunk'); } catch {}
  const out = await git(repoPath, args, { timeout: 120000 });
  return out.split('\n').filter(Boolean).map(l => {
    const [sha, date, author, refs, subject] = l.split('\t');
    return { sha, date, author, refs, subject };
  });
}

// ---------- branch analysis ----------
const KINDS = [
  [/\.(cpp|cc|cxx|c|h|hpp|hh|inl|mm|m)$/i, 'C++'],
  [/\.cs$/i, 'C#'],
  [/\.(shader|hlsl|hlslinc|cginc|compute|glsl|wgsl|metal|usf|ush|raytrace|shadergraph)$/i, 'shaders'],
  [/\.(js|jslib|mjs|cjs|ts|tsx|jspre|html|css)$/i, 'JS/web'],
  [/\.(py|pl|sh|ps1|bat|cmd)$/i, 'scripts'],
  [/\.(md|txt|rst|xml|uxml|docx?)$/i, 'docs'],
  [/\.(json|ya?ml|toml|ini|jam|cmake|bee|gradle|plist|csproj|sln|asmdef|props|targets)$|(^|\/)(CMakeLists\.txt|Makefile)$/i, 'build/config'],
  [/\.(png|jpe?g|tga|exr|hdr|psd|ktx2?|dds|astc|bin|dll|so|dylib|a|lib|wasm|zip|fbx|obj|asset|mat|prefab|unity|meta)$/i, 'binary/assets'],
];
export const kindOf = p => /(^|\/)(tests?|testing|testprojects?)(\/|$)|tests?\.(cs|cpp|js)$/i.test(p) ? 'tests' : (KINDS.find(([re]) => re.test(p))?.[1] || 'other');

// "Runtime/GfxDevice/webgpu/foo.cpp" -> "Runtime/GfxDevice/webgpu"
const areaOf = (p, depth = 3) => { const d = p.split('/').slice(0, -1); return d.length ? d.slice(0, depth).join('/') : '(root)'; };

// Identifiers touched by a diff, plus their camelCase/snake_case parts, so "uniform buffer writeBuffer" matches.
function identsOf(patch, max = 4000) {
  const counts = new Map();
  for (const line of patch.split('\n')) {
    if (!(line[0] === '+' || line[0] === '-') || line.startsWith('+++') || line.startsWith('---')) continue;
    for (const id of line.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || []) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const out = new Set();
  for (const [id] of [...counts].sort((a, b) => b[1] - a[1]).slice(0, max)) {
    out.add(id);
    for (const part of id.split(/_|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)) if (part.length > 2) out.add(part);
  }
  return [...out].join(' ');
}

// What a branch changed: its commits that aren't on any of the base refs (trunk + release branches).
export async function analyzeBranch(repoPath, name, bases) {
  const range = ['refs/heads/' + name, '--not', ...bases, '--'];
  const raw = await git(repoPath, ['log', '--no-merges', '--numstat', '--format=%x1e%H%x1f%an%x1f%ae%x1f%cI%x1f%s', ...range], { timeout: 180000 });
  const log = [], files = new Map(), authors = new Map();
  for (const chunk of raw.split('\x1e').filter(c => c.trim())) {
    const [head, ...rest] = chunk.split('\n');
    const [sha, an, ae, date, subject] = head.split('\x1f');
    log.push({ sha, date, subject });
    const a = authors.get(ae) || { name: an, email: ae, commits: 0 }; a.commits++; authors.set(ae, a);
    for (const l of rest.filter(Boolean)) {
      const [i, d, ...p] = l.split('\t');
      let path = p.join('\t');
      const mv = path.match(/^(.*)\{(.*) => (.*)\}(.*)$/); // renames: a/{x => y}/b
      if (mv) path = (mv[1] + mv[3] + mv[4]).replace(/\/\//g, '/');
      else if (path.includes(' => ')) path = path.split(' => ')[1];
      const f = files.get(path) || { path, ins: 0, del: 0 };
      f.ins += i === '-' ? 0 : +i; f.del += d === '-' ? 0 : +d;
      files.set(path, f);
    }
  }
  const fl = [...files.values()].sort((a, b) => (b.ins + b.del) - (a.ins + a.del));
  const areas = new Map(), kinds = {};
  for (const f of fl) {
    const n = f.ins + f.del || 1;
    areas.set(areaOf(f.path), (areas.get(areaOf(f.path)) || 0) + n);
    kinds[kindOf(f.path)] = (kinds[kindOf(f.path)] || 0) + n;
  }
  let idents = '';
  if (log.length) {
    try {
      const patch = await git(repoPath, ['log', '--no-merges', '-p', '-U0', '--no-color', '--format=', ...range], { timeout: 180000 });
      idents = identsOf(patch);
    } catch { /* enormous diff: index paths and subjects only */ }
  }
  return {
    commits: log.length, files: fl.length,
    ins: fl.reduce((s, f) => s + f.ins, 0), del: fl.reduce((s, f) => s + f.del, 0),
    authors: [...authors.values()].sort((a, b) => b.commits - a.commits),
    areas: [...areas].map(([path, lines]) => ({ path, lines })).sort((a, b) => b.lines - a.lines),
    kinds, log, fileList: fl, idents,
  };
}

// One line describing a branch's changes, e.g. "3 commits · 12 files (+340 −56) · C++ 70%, shaders 20% · Runtime/GfxDevice/webgpu".
export function summarize(a) {
  if (!a.commits) return 'No commits of its own (everything is already on trunk or a release branch)';
  const total = Object.values(a.kinds).reduce((s, n) => s + n, 0) || 1;
  const kinds = Object.entries(a.kinds).sort((x, y) => y[1] - x[1]).filter(([, n]) => n / total >= 0.08).slice(0, 3)
    .map(([k, n]) => `${k} ${Math.round(100 * n / total)}%`).join(', ');
  const areas = a.areas.slice(0, 2).map(x => x.path).join(', ') + (a.areas.length > 2 ? ` +${a.areas.length - 2} more` : '');
  return [`${a.commits} commit${a.commits === 1 ? '' : 's'}`, `${a.files} file${a.files === 1 ? '' : 's'} (+${a.ins} −${a.del})`, kinds, areas]
    .filter(Boolean).join(' · ');
}

// Commits whose diff adds or removes lines matching a regex. Slow on big histories, so callers pass refs/author/since.
export async function searchCodeHistory(repoPath, pattern, { refs = ['--branches'], author, since, limit = 40 } = {}) {
  const args = ['log', '-G' + pattern, '-i', `-n${limit}`, '--no-merges', '--format=%H%x1f%cI%x1f%an%x1f%D%x1f%s', '--name-only'];
  if (author) args.push('--author=' + author);
  if (since) args.push('--since=' + since);
  const out = await git(repoPath, [...args, ...refs, '--'], { timeout: 300000 });
  const res = [];
  for (const line of out.split('\n')) {
    if (line.includes('\x1f')) {
      const [sha, date, an, refsStr, subject] = line.split('\x1f');
      res.push({ sha, date, author: an, refs: refsStr, subject, files: [] });
    } else if (line && res.length) res[res.length - 1].files.push(line);
  }
  return res;
}
