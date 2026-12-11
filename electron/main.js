// WorkLog desktop app: runs the local server in-process, lives in the tray / menu bar,
// and pops up a small quick-note window from a global hotkey without bringing up the main window.
import { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, screen, shell, nativeImage, dialog } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import updaterPkg from 'electron-updater';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(HERE, 'assets');
const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';

// `WorkLog --quick` pops up the quick-note window (useful for binding in Raycast/Alfred/AutoHotkey too).
// `--hidden` starts in the background (used for start-at-login).
const wantsQuick = argv => argv.includes('--quick');

if (!app.requestSingleInstanceLock()) app.quit();
else main();

function main() {
  let baseUrl, mainWin = null, quickWin = null, tray = null, quitting = false;
  let hotkey = null, restoreFocusOnHide = false;
  // { state: 'idle'|'checking'|'downloading'|'ready'|'error', version, percent, error, manual }
  let update = { state: 'idle' };

  // ---------- server ----------
  async function startBackend() {
    const { startServer, cfg } = await import('../lib/server.js');
    try {
      ({ url: baseUrl } = await startServer({ quiet: true }));
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      // Something already owns the port. If it's a WorkLog server (`npm start`), just use it.
      const existing = `http://localhost:${cfg.port}`;
      const ok = await fetch(existing + '/api/state').then(r => r.ok).catch(() => false);
      baseUrl = ok ? existing : (await startServer({ port: 0, quiet: true })).url;
    }
    return cfg;
  }

  // ---------- windows ----------
  const openExternally = wc => {
    wc.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
    wc.on('will-navigate', (e, url) => { if (!url.startsWith(baseUrl)) { e.preventDefault(); shell.openExternal(url); } });
  };

  function showMain() {
    if (!mainWin) {
      mainWin = new BrowserWindow({
        width: 1200, height: 860, minWidth: 700, minHeight: 400, show: false, title: 'WorkLog',
        backgroundColor: '#161618', autoHideMenuBar: true,
        webPreferences: { preload: path.join(HERE, 'main-preload.cjs'), sandbox: true, contextIsolation: true },
      });
      openExternally(mainWin.webContents);
      mainWin.loadURL(baseUrl);
      mainWin.once('ready-to-show', () => mainWin.show());
      // Closing the window keeps the app (and the hotkey) running in the background.
      mainWin.on('close', e => { if (!quitting) { e.preventDefault(); mainWin.hide(); } });
      mainWin.on('hide', () => { if (isMac) app.dock.hide(); });
      mainWin.on('show', () => { if (isMac) app.dock.show(); });
    } else {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
    }
    if (isMac) app.dock.show();
    mainWin.focus();
  }

  const QUICK_W = 620;
  function createQuick() {
    quickWin = new BrowserWindow({
      width: QUICK_W, height: 170, show: false, frame: false, resizable: false, movable: true,
      minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
      // macOS: a non-activating panel takes keyboard focus without activating the app, so the
      // main window stays where it is and focus returns to the previous app when the panel hides.
      ...(isMac ? { type: 'panel' } : {}),
      webPreferences: { preload: path.join(HERE, 'quick-preload.cjs'), sandbox: true, contextIsolation: true },
    });
    if (isMac) quickWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    quickWin.setAlwaysOnTop(true, isMac ? 'pop-up-menu' : 'screen-saver');
    openExternally(quickWin.webContents);
    // Edit shortcuts normally come from the app menu, which may not see keys while the app isn't active
    // (macOS panel) and doesn't exist on Windows (no menu bar). Handle them directly.
    const EDIT = { c: 'copy', v: 'paste', x: 'cut', a: 'selectAll', z: 'undo' };
    quickWin.webContents.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown' || !(isMac ? input.meta : input.control) || input.alt) return;
      const key = input.key.toLowerCase();
      const action = key === 'z' && input.shift ? 'redo' : (!isMac && key === 'y') ? 'redo' : EDIT[key];
      if (action) { e.preventDefault(); quickWin.webContents[action](); }
    });
    quickWin.loadURL(baseUrl + '/quick.html');
    quickWin.on('blur', () => hideQuick());
    quickWin.on('close', e => { if (!quitting) { e.preventDefault(); hideQuick(); } });
  }

  function showQuick() {
    if (!quickWin) createQuick();
    if (quickWin.isVisible()) { quickWin.focus(); return; }
    // Did WorkLog already have focus? If not, hand focus back to the previous app afterwards.
    restoreFocusOnHide = !BrowserWindow.getFocusedWindow();
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const [, h] = quickWin.getSize();
    quickWin.setBounds({
      x: Math.round(workArea.x + (workArea.width - QUICK_W) / 2),
      y: Math.round(workArea.y + workArea.height * 0.22), width: QUICK_W, height: h,
    });
    quickWin.show();
    quickWin.focus();
    quickWin.webContents.focus();
    quickWin.webContents.send('quick:show');
  }

  function hideQuick() {
    if (!quickWin?.isVisible()) return;
    if (isWin && restoreFocusOnHide) quickWin.blur(); // activates the window that was underneath
    quickWin.hide();
    // A macOS panel doesn't activate the app, so focus already goes back to where it was.
  }

  function toggleQuick() {
    if (quickWin?.isVisible() && quickWin.isFocused()) hideQuick(); else showQuick();
  }

  ipcMain.handle('app:pick-folder', async (e, opts) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(win, {
      title: String(opts?.title || 'Choose a folder'),
      defaultPath: typeof opts?.defaultPath === 'string' ? opts.defaultPath : undefined,
      buttonLabel: 'Choose',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
    });
    return r.canceled ? null : r.filePaths[0] || null;
  });

  // ---------- updates (GitHub releases, built by .github/workflows/release.yml) ----------
  // Downloads quietly in the background; installs when you choose "Restart to update" or next time WorkLog quits.
  const { autoUpdater } = updaterPkg;
  const setUpdate = patch => {
    update = { ...update, ...patch };
    mainWin?.webContents.send('app:update', update);
    buildTrayMenu();
  };
  function initUpdates() {
    if (!app.isPackaged) return;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => setUpdate({ state: 'checking', error: null }));
    autoUpdater.on('update-available', i => setUpdate({ state: 'downloading', version: i.version, percent: 0 }));
    autoUpdater.on('download-progress', p => setUpdate({ state: 'downloading', percent: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', i => {
      const manual = update.manual;
      setUpdate({ state: 'ready', version: i.version, manual: false });
      if (manual) promptRestart();
    });
    autoUpdater.on('update-not-available', () => {
      if (update.manual) dialog.showMessageBox({ type: 'info', message: 'WorkLog is up to date', detail: `You have version ${app.getVersion()}.` });
      setUpdate({ state: 'idle', manual: false });
    });
    autoUpdater.on('error', e => {
      if (update.manual) dialog.showMessageBox({ type: 'warning', message: "Couldn't check for updates", detail: String(e?.message || e) });
      setUpdate({ state: 'error', error: String(e?.message || e), manual: false });
    });
    const check = () => autoUpdater.checkForUpdates().catch(() => {});
    setTimeout(check, 10e3);
    setInterval(() => { if (update.state !== 'ready' && update.state !== 'downloading') check(); }, 6 * 3600e3);
  }
  function checkForUpdatesNow() {
    if (!app.isPackaged) { dialog.showMessageBox({ type: 'info', message: 'Updates only work in the installed app.', detail: 'You are running WorkLog from source.' }); return; }
    if (update.state === 'ready') return promptRestart();
    update.manual = true;
    autoUpdater.checkForUpdates().catch(() => {});
  }
  async function promptRestart() {
    const { response } = await dialog.showMessageBox({
      type: 'info', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1,
      message: `WorkLog ${update.version} is ready`, detail: 'Restart to finish updating. Otherwise it installs the next time WorkLog quits.',
    });
    if (response === 0) installUpdate();
  }
  function installUpdate() {
    if (update.state !== 'ready') return;
    quitting = true;
    autoUpdater.quitAndInstall(true, true); // silent installer on Windows, relaunch afterwards
  }
  ipcMain.handle('app:update-state', () => ({ ...update, current: app.getVersion() }));
  ipcMain.on('app:update-install', () => installUpdate());

  ipcMain.handle('app:show-folder', async (e, dir) => {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return 'Not a full path';
    return shell.openPath(dir); // '' on success, an error message otherwise
  });
  // Settings changed the hotkey: register it now. Returns whether it worked.
  ipcMain.handle('app:set-hotkey', (e, accel) => { registerHotkey(typeof accel === 'string' ? accel : '', { quiet: true }); return { ok: !accel || hotkey === accel, hotkey, pretty: prettyAccel(hotkey) }; });

  ipcMain.on('quick:hide', () => hideQuick());
  ipcMain.on('quick:resize', (e, height) => {
    if (!quickWin) return;
    const h = Math.max(100, Math.min(600, Math.round(Number(height) || 0)));
    const [w, cur] = quickWin.getContentSize();
    if (cur !== h) quickWin.setContentSize(w, h);
  });

  // ---------- hotkey ----------
  function registerHotkey(accel, { quiet = false } = {}) {
    if (hotkey) globalShortcut.unregister(hotkey);
    hotkey = null;
    try {
      if (accel && globalShortcut.register(accel, toggleQuick)) hotkey = accel;
    } catch { /* invalid accelerator string */ }
    if (accel && !hotkey && !quiet) {
      dialog.showMessageBox({
        type: 'warning', message: `Couldn't register the quick-note hotkey ${prettyAccel(accel)}`,
        detail: 'Another app is probably using it. Change "hotkey" in ~/.worklog/config.json and restart WorkLog. '
          + 'The tray menu still has "Quick note".',
      });
    }
    buildTrayMenu();
  }

  const prettyAccel = a => !a ? 'none' : isMac
    ? a.replace(/CommandOrControl|CmdOrCtrl|Command|Cmd/g, '⌘').replace(/Shift/g, '⇧').replace(/Alt|Option/g, '⌥').replace(/Control|Ctrl/g, '⌃').replace(/\+/g, '')
    : a.replace(/CommandOrControl|CmdOrCtrl/g, 'Ctrl');

  // ---------- tray ----------
  function trayIcon() {
    if (isMac) {
      const img = nativeImage.createFromPath(path.join(ASSETS, 'trayTemplate.png'));
      img.setTemplateImage(true);
      return img;
    }
    return nativeImage.createFromPath(path.join(ASSETS, 'tray.png'));
  }

  function buildTrayMenu() {
    if (!tray) return;
    const login = app.getLoginItemSettings();
    tray.setToolTip(`WorkLog — quick note: ${prettyAccel(hotkey)}`);
    const upd = update.state === 'ready' ? { label: `Restart to update to ${update.version}`, click: installUpdate }
      : update.state === 'downloading' ? { label: `Downloading update ${update.version || ''}… ${update.percent || 0}%`, enabled: false }
      : { label: update.state === 'checking' ? 'Checking for updates…' : 'Check for updates…', enabled: update.state !== 'checking', click: checkForUpdatesNow };
    tray.setContextMenu(Menu.buildFromTemplate([
      ...(update.state === 'ready' ? [upd, { type: 'separator' }] : []),
      { label: 'Quick note…', accelerator: hotkey || undefined, registerAccelerator: false, click: showQuick },
      { label: 'Open WorkLog', click: showMain },
      { label: 'Sync now', click: () => fetch(baseUrl + '/api/sync', { method: 'POST' }).catch(() => {}) },
      { type: 'separator' },
      {
        label: 'Start at login', type: 'checkbox', checked: login.openAtLogin,
        click: item => { app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] }); buildTrayMenu(); },
      },
      { type: 'separator' },
      ...(update.state === 'ready' ? [] : [upd]),
      { label: `WorkLog ${app.getVersion()}`, enabled: false },
      { label: 'Quit WorkLog', role: 'quit' },
    ]));
  }

  // ---------- lifecycle ----------
  app.on('second-instance', (e, argv) => { if (wantsQuick(argv)) showQuick(); else showMain(); });
  app.on('activate', () => showMain()); // macOS: clicking the dock icon
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => { /* stay alive in the tray */ });

  app.whenReady().then(async () => {
    let cfg;
    try { cfg = await startBackend(); }
    catch (e) { dialog.showErrorBox('WorkLog could not start', String(e.stack || e)); app.exit(1); return; }

    tray = new Tray(trayIcon());
    if (!isMac) tray.on('click', showMain); // Windows: left-click opens, right-click shows the menu
    createQuick();
    registerHotkey(cfg.hotkey);
    initUpdates();

    const hidden = process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAtLogin;
    if (wantsQuick(process.argv)) { if (isMac) app.dock.hide(); showQuick(); }
    else if (hidden) { if (isMac) app.dock.hide(); }
    else showMain();
  });
}
