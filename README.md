# WorkLog

A small local app that keeps track of everything you're juggling:

- **Quick notes** (note / conversation / decision / todo), each tagged with the branch you were on.
  The branch picker lists your local branches with the most recently active first; type to filter.
- **Branches**: every local branch in your repos, with its PR(s), notes, and last commit.
  Deleted branches that have notes stay listed, so you keep their history.
- **PRs** from GitHub Enterprise: yours, ones where your review is requested (directly or through a team), and ones you're involved in.
  Merged PRs have a **Where did it land?** button that checks which `origin/trunk` / `origin/*/staging` branches contain the merge commit.
- **Jira**: tickets assigned to you, plus ones resolved in the last 120 days.
- **Attention** tab: review requests, changes requested, approved-but-unmerged PRs, new activity since you last looked,
  quiet PRs and stale tickets, due dates, open todos, and branches with recent work but no PR.
  Each item has **Seen** and **Snooze** buttons.
- **Branch review** (Branches → Review): sorts every local branch into *safe to delete* (merged, or nothing of its own),
  *check before deleting* (PR closed, remote deleted, stale), *only on this computer* (never pushed), and *in progress*,
  with a one-line summary of what each branch changes (commits, files, languages, areas) and a copyable `git branch -D` command.
  PRs are looked up by branch name, so old merged PRs are found too. Branch summaries and their search index are kept after
  you delete a branch.
- **Search** across notes (full text), PR titles and branches, Jira tickets, branch names, and optionally your git commit messages.

Notes automatically link Jira keys (`UUM-12345`) and PR numbers (`#136611`, `PR 136611`).

## Run

Requires Node 22.13 or later (it uses the built-in `node:sqlite`).

```sh
npm install          # Electron, for the desktop app (the plain server has no dependencies)
npm run app          # desktop app: tray / menu-bar icon + global quick-note hotkey
npm start            # or just the server, in a browser at http://localhost:4321
```

Data and config live in `~/.worklog/` (`config.json` and `worklog.db`). Set `WORKLOG_HOME` to use a different location.

## Desktop app (macOS and Windows)

The desktop app runs the same server in-process and keeps running in the background after you close its window.
It adds a menu-bar icon (macOS) or tray icon (Windows), which can open WorkLog, sync, or turn on **Start at login**.

**Quick note:** press **⌘⇧Space** (macOS) or **Ctrl+Shift+Space** (Windows) anywhere and a small note box pops up
over whatever you're doing, without bringing up the main window.
It defaults to the branch that's checked out right now.

- `↵` saves and closes · `⇧↵` new line · `esc` closes (your draft is kept for next time)
- `⌘/Ctrl+1…4` picks Note / Conversation / Decision / Todo · `⌘/Ctrl+B` picks a branch
- On macOS, focus goes straight back to the app you were in.

To change the hotkey, set `"hotkey"` in `~/.worklog/config.json` using
[Electron accelerator syntax](https://www.electronjs.org/docs/latest/api/accelerator) (e.g. `"Alt+Shift+N"`), then restart.
Running `WorkLog --quick` also opens the quick-note box, so you can bind it in Raycast, Alfred or AutoHotkey instead.

If `npm start` is already running on the same port, the desktop app uses that server instead of starting its own.

### Install and updates

Download the installer from [Releases](https://github.com/brendan-duncan/WorkLog/releases): the `.dmg` for macOS
(Apple silicon) or `WorkLog-Setup-x.y.z.exe` for Windows (installs for your user only, no admin needed).

The app checks for a new release at startup and every 6 hours, downloads it in the background, and then shows
**Restart to update** in the tray menu and the window header. If you don't restart, it installs the next time WorkLog quits.
The tray menu also has **Check for updates…**. Your data in `~/.worklog` isn't touched by installs or updates.

### Making a release

Releases are built by GitHub Actions ([.github/workflows/release.yml](.github/workflows/release.yml)) when you push a version tag:

```sh
npm version 0.2.0 -m "WorkLog %s"   # bumps package.json, commits, tags v0.2.0
git push && git push --tags
```

The workflow creates a draft release, builds the macOS and Windows installers in parallel, uploads them with the
`latest*.yml` files the updater reads, and then publishes the release. The tag must match package.json's version.
Run the workflow by hand from the Actions tab to build installers without releasing (they're kept as workflow artifacts).

**macOS signing.** macOS only installs updates into a signed app. Add the same repository secrets as ugit
(`MAC_CERTS`, `MAC_CERTS_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`) under
Settings → Secrets and variables → Actions, and the workflow signs and notarizes the Mac build. Without them it still
builds, unsigned: right-click → Open the first time, and install updates by hand.
Windows builds are unsigned; SmartScreen asks once, and updates work regardless.

Local builds go to `release/`:

```sh
npm run dist:mac     # on a Mac (signs if a Developer ID certificate is in your keychain)
npm run dist:win     # on Windows
```

`npm run icons` regenerates the tray and app icons.

## Branch review and history

On each sync WorkLog reads every local branch: its commits that aren't on `origin/trunk` or any `origin/*/staging`
(`releaseBranchPatterns`), the files and areas they touch, and the identifiers changed in the diffs. Results are cached by
branch tip, so only new or changed branches cost anything. Branches merged with a merge commit are described by their PR's commits.

Notes are tagged with whichever local branch you pick (the quick-note box and `wl` default to the one checked out).
Deleting a branch doesn't delete its notes or its summary: "where did I work on X" keeps finding it.

## Several computers

WorkLog can share your notes and branches between computers through a folder your cloud drive already syncs
(Google Drive, OneDrive, Dropbox, iCloud Drive, a network share). There's no server or account to set up.

1. On each computer, the setup wizard asks **Where should WorkLog keep your data?** Choose **Sync between my computers**,
   pick the same folder on each (the wizard lists the cloud drives it finds, has a Browse button, and tells you which
   computers are already using a folder), and name the computer. Change it any time in **⚙ Settings**, which also shows the current folder, when it last synced, and the other computers using it.
2. That's it. Each computer syncs every minute, and right after you write or edit a note.

What you get:

- **Notes from every computer**, each labelled with the computer it was written on. Edits and deletes sync too (newest edit wins).
- **Every computer's branches**, labelled with their computer, with their change summaries and review verdicts.
  The Branches tab can filter by computer, and Review shows each computer's cleanup list.
- Search, "where did I work on X" and the MCP tools cover all of them.

How it works: `<folder>/machines/<computer id>/` holds `machine.json`, `notes.json` and `branches.json`. Each computer writes
only its own folder and reads the others, so the cloud drive never has two computers editing one file.
GitHub and Jira aren't synced through the folder: each computer fetches them with its own credentials, and tokens never leave the machine.
The computer id is tied to the hardware, so copying `~/.worklog` to a new machine gives it a new identity instead of a clash.

**With Google Drive:** install [Google Drive for desktop](https://www.google.com/drive/download/) on each computer and sign
in with the same account. Use `My Drive/WorkLog`, which is
`~/Library/CloudStorage/GoogleDrive-<you@company.com>/My Drive/WorkLog` on macOS and usually `G:\My Drive\WorkLog` on Windows.
The paths differ between computers; what matters is that it's the same Drive folder. WorkLog's database stays on each
computer (SQLite doesn't belong in a synced folder); the shared folder only holds the small JSON files below.

Set it by hand with `"sync": { "dir": "~/Library/CloudStorage/GoogleDrive-…/My Drive/WorkLog" }` and `"machineName": "Work laptop"`.
Use a drive your company allows for work notes.

New computer, step by step: install, run the setup wizard (credentials, repo, sync folder). The first sync reviews that machine's
branches (about 10 s for 30 branches) and pulls in everything from your other computers.

## Ask Claude (MCP)

`bin/wl-mcp.js` is an MCP server over stdio, with no dependencies. It reads `~/.worklog` directly, so the app doesn't need to be running.

```sh
claude mcp add --scope user worklog -- node /path/to/WorkLog/bin/wl-mcp.js
```

Then ask things like *"where did I work on uniform buffer writeBuffer?"*, *"what did I do last week?"*, or *"which of my branches can I delete?"*.

| Tool | What it does |
| --- | --- |
| `where_did_i_work_on` | Notes, branches (by the code they changed), PRs, Jira, and your commits whose diffs touch the term |
| `search_code_history` | `git log -G` over trunk and local branches, mapped to PRs |
| `search_notes`, `recent_activity` | Notes and recent work, for standups |
| `review_branches`, `branch_details` | The branch review, and everything about one branch |
| `add_note` | Saves a note (only when you ask) |

Other MCP clients use the same command. Without Node installed, the desktop app's binary works too:
`ELECTRON_RUN_AS_NODE=1 /Applications/WorkLog.app/Contents/MacOS/WorkLog /path/to/bin/wl-mcp.js`
(the packaged app doesn't include `bin/`, so point it at a checkout).

## Setup

The first time you open the app, or whenever a credential is missing, a setup wizard walks you through:

1. **Data**: keep everything on this computer, or sync between your computers through a shared folder such as Google Drive
   (see [Several computers](#several-computers)). Existing installs are asked this once.
1. **GitHub**: links to the token page with the `repo` scope pre-selected, then tests the token and saves it.
2. **Jira**: links to Atlassian API tokens, then tests your email + token and saves them.
3. **Repos**: the git checkouts whose branches to track (default `~/src/unity`), each checked as you go.

Credentials are verified before they're saved to `~/.worklog/config.json`, which only you can read.
Changes take effect immediately, with no restart. Everything the wizard asks can be changed later in **⚙ Settings** (shared folder, GitHub, Jira, repos, sync interval, quick-note hotkey), which also has a button to rerun the wizard.
Skipped steps stop the wizard from popping up, and the Attention tab shows an "Open setup" button instead.

You can also edit the config by hand, or set `GITHUB_TOKEN`, `JIRA_EMAIL`, and `JIRA_TOKEN` env vars (these take precedence).
The app syncs every `syncMinutes` (default 10), or on demand with the ⟳ button.

## Terminal quick-add

```sh
npm link                       # installs `wl` on your PATH (once)
wl "fixed the mip upload bug, need perf numbers"     # tags the current branch if run inside a tracked repo
wl -c "chat with Sam: they want HDR in 6000.4"      # conversation
wl -t "follow up on UUM-12345"                       # todo
wl -d -b graphics/webgpu/foo "decision: drop the fallback path"
wl -B "note with no branch"
```

## Keyboard (web UI)

`n` focuses the note box · `⌘/Ctrl+Enter` saves · `/` focuses search · arrow keys + Enter pick a branch.
