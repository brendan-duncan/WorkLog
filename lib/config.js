import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DATA_DIR = process.env.WORKLOG_HOME || path.join(os.homedir(), '.worklog');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const DB_PATH = path.join(DATA_DIR, 'worklog.db');

const DEFAULTS = {
  port: 4321,
  // Git repos whose local branches are tracked. Add more as needed.
  repos: [{ name: 'unity', path: '~/src/unity' }],
  github: {
    apiUrl: 'https://github.cds.internal.unity3d.com/api/v3',
    webUrl: 'https://github.cds.internal.unity3d.com',
    defaultRepo: 'unity/unity', // used to linkify "#12345" in notes
    token: '', // or env GITHUB_TOKEN
  },
  jira: {
    baseUrl: 'https://unitycorp.atlassian.net',
    email: '', // or env JIRA_EMAIL
    token: '', // or env JIRA_TOKEN  (https://id.atlassian.com/manage-profile/security/api-tokens)
  },
  syncMinutes: 10,
  // Share notes and branches between your computers through a cloud-synced folder (iCloud Drive, Google Drive,
  // OneDrive, Dropbox…). Each computer writes only its own subfolder. Empty = off.
  sync: { dir: '' },
  // How this computer is labelled on notes and branches. Empty = the computer's name.
  machineName: '',
  // Desktop app only: global shortcut that pops up the quick-note window (Electron accelerator syntax).
  hotkey: 'CommandOrControl+Shift+Space',
  // How long before something counts as "forgotten".
  staleDays: { pr: 5, jira: 10, branch: 45 },
  // Remote branches checked by "Where did this land?"
  releaseBranchPatterns: ['origin/trunk', 'origin/*/staging'],
};

function expandHome(p) {
  return p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object'
      ? merge(base[k], v) : v;
  }
  return out;
}

export function loadConfig() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULTS, null, 2) + '\n', { mode: 0o600 });
  }
  const cfg = merge(DEFAULTS, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
  cfg.repos = cfg.repos.map(r => ({ ...r, path: expandHome(r.path) }));
  if (cfg.sync?.dir) cfg.sync.dir = expandHome(cfg.sync.dir);
  cfg.github.token = process.env.GITHUB_TOKEN || cfg.github.token;
  cfg.jira.email = process.env.JIRA_EMAIL || cfg.jira.email;
  cfg.jira.token = process.env.JIRA_TOKEN || cfg.jira.token;
  return cfg;
}

// Deep-merge a patch into the on-disk config (not the env-expanded in-memory copy) and keep it private.
export function updateConfigFile(patch) {
  const raw = fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) : {};
  const next = merge(raw, patch);
  if (patch.repos) next.repos = patch.repos; // arrays replace, not merge
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  fs.chmodSync(CONFIG_PATH, 0o600);
}

// Where each credential is coming from, without exposing the values.
export function credentialSources() {
  const raw = fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) : {};
  const src = (env, val) => process.env[env] ? 'env' : val ? 'config' : null;
  return {
    githubToken: src('GITHUB_TOKEN', raw.github?.token),
    jiraEmail: src('JIRA_EMAIL', raw.jira?.email),
    jiraToken: src('JIRA_TOKEN', raw.jira?.token),
  };
}
