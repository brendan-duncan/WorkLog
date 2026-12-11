// Branch review: for each local branch, decide whether it's safe to clean up, needs a look,
// only exists on this computer, or is still in progress. Pure functions over rows from the DB.

const DAY = 864e5;
const TRUNK = /^(trunk|master|main)$/;
const SHARED = /(^|\/)(staging|release)$/; // local copies of shared release branches

export const GROUPS = [
  { id: 'safe', title: 'Safe to delete', hint: 'Merged, or nothing on them that isn\'t already on trunk or a release branch.' },
  { id: 'check', title: 'Check before deleting', hint: 'Probably finished or abandoned, but they have commits that aren\'t on trunk.' },
  { id: 'local', title: 'Only on this computer', hint: 'Never pushed. If this machine dies, this work is gone.' },
  { id: 'active', title: 'In progress', hint: '' },
  { id: 'base', title: 'Base branches', hint: '' },
];

const months = ms => {
  const d = Math.round(ms / DAY);
  return d < 45 ? `${d} days` : d < 600 ? `${Math.round(d / 30)} months` : `${(d / 365).toFixed(1)} years`;
};
const when = iso => iso ? new Date(iso).toISOString().slice(0, 10) : '?';

// The PR that best describes a branch: an open one, otherwise the most recent.
export function primaryPR(prs) {
  return prs.find(p => p.state === 'open') || [...prs].sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))[0] || null;
}

// b: branch row (+ analysis fields: commits, summary), prs: PRs whose head is this branch,
// ctx: { current, staleDays, prByNumber: Map<number, pr>, now }
export function verdict(b, prs, ctx) {
  const now = ctx.now || Date.now();
  const idle = now - new Date(b.last_commit || 0).getTime();
  const ahead = +(b.track?.match(/ahead (\d+)/)?.[1] || 0);
  const gone = b.track === '[gone]';
  const pushed = !!(b.upstream && !gone) || !!b.remote_ref;
  const v = (group, label, reason) => ({ group, label, reason });

  if (TRUNK.test(b.name)) return v('base', b.name, `Your local ${b.name}.`);
  if (b.name === ctx.current) return v('active', 'checked out', 'The branch you\'re on now.');
  if (SHARED.test(b.name)) {
    return b.commits === 0
      ? v('safe', 'local copy', `Local copy of origin/${b.name} with nothing of its own. You can recreate it any time.`)
      : v('check', 'local copy', `Local copy of origin/${b.name}, but it has ${b.commits} commit(s) that aren't on any release branch.`);
  }

  // pr-12345: a checkout of someone's PR for review.
  const prCheckout = b.name.match(/^pr-(\d+)$/);
  if (prCheckout) {
    const p = ctx.prByNumber.get(+prCheckout[1]);
    if (!p) return v('check', 'PR checkout', `Looks like a checkout of PR #${prCheckout[1]} for review.`);
    if (p.state !== 'open') return v('safe', `PR ${p.state}`, `Checkout of #${p.number} "${p.title}" by ${p.author}, ${p.state} ${when(p.merged_at || p.closed_at)}.`);
    return v('active', 'reviewing', `Checkout of open PR #${p.number} "${p.title}" by ${p.author}.`);
  }

  const pr = primaryPR(prs);
  if (pr?.state === 'merged') {
    const after = b.tip !== pr.head_sha && b.last_commit && pr.merged_at && b.last_commit > pr.merged_at;
    return after
      ? v('check', 'PR merged', `PR #${pr.number} merged ${when(pr.merged_at)}, but the branch has commits from after the merge.`)
      : v('safe', 'PR merged', `PR #${pr.number} merged ${when(pr.merged_at)}.`);
  }
  if (b.commits === 0) {
    return v('safe', gone ? 'merged' : 'empty', gone
      ? 'Its remote branch was deleted and every commit is already on trunk or a release branch.'
      : 'No commits of its own. Everything on it is already on trunk or a release branch.');
  }
  if (pr?.state === 'open') {
    return v('active', pr.draft ? 'draft PR' : 'PR open', `PR #${pr.number} is open${ahead ? `; ${ahead} commit(s) not pushed yet` : ''}.`);
  }
  if (pr?.state === 'closed') return v('check', 'PR closed', `PR #${pr.number} was closed without merging ${when(pr.closed_at)}.`);
  if (gone) return v('check', 'remote deleted', 'Its remote branch was deleted, but no PR was found. Merged some other way, or abandoned?');
  if (!pushed) {
    return v('local', 'never pushed', idle > ctx.staleDays.branch * DAY
      ? `Never pushed, and untouched for ${months(idle)}. Push it to keep it, or delete it.`
      : 'Never pushed. Only exists on this computer.');
  }
  if (ahead) return v('active', `${ahead} unpushed`, `${ahead} commit(s) not pushed yet. No PR.`);
  if (idle > ctx.staleDays.branch * DAY) return v('check', 'stale', `Pushed, but no PR and untouched for ${months(idle)}.`);
  return v('active', 'no PR yet', 'Pushed, no PR yet.');
}

// Group reviewed branches for display: [{ ...group, branches: [...] }]
export function groupReview(rows) {
  return GROUPS.map(g => ({ ...g, branches: rows.filter(r => r.review.group === g.id) })).filter(g => g.branches.length);
}

// Plain-text report (MCP and terminal).
export function reviewText(repos) {
  const out = [];
  for (const r of repos) {
    out.push(`# ${r.name} on ${r.machine || 'this computer'}${r.path ? ` (${r.path})` : ''} — ${r.branches.length} local branches${r.current ? `, on ${r.current}` : ''}`);
    for (const g of groupReview(r.branches)) {
      out.push('', `## ${g.title} (${g.branches.length})${g.hint ? ' — ' + g.hint : ''}`);
      for (const b of g.branches) {
        const prs = b.prs.map(p => `#${p.number} ${p.state}`).join(', ');
        out.push(`- ${b.name} [${b.review.label}] ${b.review.reason}`);
        out.push(`    ${b.summary || 'not analyzed yet'}; last commit ${when(b.last_commit)}${prs ? `; PRs: ${prs}` : ''}${b.note_count ? `; ${b.note_count} notes` : ''}`);
      }
      if (g.id === 'safe') out.push(`  To delete them${r.peer ? ` (on ${r.machine})` : ''}: git -C ${r.path || '<repo>'} branch -D ${g.branches.map(b => b.name).join(' ')}`);
    }
    out.push('');
  }
  return out.join('\n');
}
