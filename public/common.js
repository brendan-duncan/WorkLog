// ---------- helpers ----------
export const $ = (s, el = document) => el.querySelector(s);
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };

export async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
export const post = (path, body) => api(path, { method: 'POST', body });

export function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 60) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
export const dayLabel = iso => {
  const d = new Date(iso), today = new Date();
  const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
};
export const timeOf = iso => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

// ---------- branch combobox ----------
// Shared state the combobox reads; the page keeps it current.
export const ctx = { repos: [], branches: [] };
export const repoLabel = repo => ctx.repos.length > 1 && repo ? `${repo}:` : '';
export async function loadBranches() { ctx.branches = await api('/api/branches'); return ctx.branches; }

export function combo(host, { value = null, placeholder = 'pick a branch (type to filter)', onChange = () => {}, extra = [] } = {}) {
  host.classList.add('combo');
  host.innerHTML = `<input type="text" placeholder="${esc(placeholder)}" spellcheck="false"><button class="clear" title="clear">×</button><div class="menu"></div>`;
  const input = $('input', host), menu = $('.menu', host);
  let cur = value, active = 0, opts = [];
  const show = () => { input.value = cur ? (cur.label || repoLabel(cur.repo) + cur.name) : ''; };
  const render = () => {
    const q = input.value.trim().toLowerCase();
    const filtered = (cur && input.value === (cur.label || repoLabel(cur.repo) + cur.name)) ? '' : q;
    const parts = filtered.split(/\s+/).filter(Boolean);
    const seen = new Set();
    const items = [...extra, ...ctx.branches.filter(b => !b.archived || b.note_count)
      .filter(b => { const k = b.repo + '\0' + b.name; if (seen.has(k)) return false; seen.add(k); return true; })
      .map(b => ({ repo: b.repo, name: b.name, date: b.activity, notes: b.note_count, gone: !b.exists_locally }))];
    opts = items.filter(o => parts.every(p => (o.label || o.name).toLowerCase().includes(p))).slice(0, 80);
    active = Math.min(active, Math.max(0, opts.length - 1));
    menu.innerHTML = opts.map((o, i) => `<div class="opt ${i === active ? 'active' : ''}" data-i="${i}">
        <span class="n">${esc(o.label || repoLabel(o.repo) + o.name)}</span>
        <span class="d">${o.notes ? `${o.notes} notes · ` : ''}${o.gone ? 'deleted · ' : ''}${o.date ? ago(o.date) : ''}</span></div>`).join('')
      || '<div class="empty">no matching branches</div>';
  };
  const pick = o => { cur = o; show(); host.classList.remove('open'); onChange(cur); };
  input.addEventListener('focus', async () => { input.select(); host.classList.add('open'); render(); await loadBranches(); render(); });
  input.addEventListener('input', () => { active = 0; host.classList.add('open'); render(); });
  input.addEventListener('blur', () => setTimeout(() => { host.classList.remove('open'); show(); }, 150));
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { active = Math.min(active + 1, opts.length - 1); render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(active - 1, 0); render(); e.preventDefault(); }
    else if (e.key === 'Enter' && host.classList.contains('open') && opts[active]) { pick(opts[active]); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === 'Escape') { host.classList.remove('open'); show(); input.blur(); }
  });
  menu.addEventListener('mousedown', e => { const el = e.target.closest('.opt'); if (el) pick(opts[+el.dataset.i]); });
  $('.clear', host).addEventListener('click', () => { pick(null); });
  show();
  return { get value() { return cur; }, set value(v) { cur = v; show(); }, focus: () => input.focus() };
}

