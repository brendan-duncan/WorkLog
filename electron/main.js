// WorkLog desktop app: runs the local server in-process, lives in the tray / menu bar,
// and pops up a small quick-note window from a global hotkey without bringing up the main window.
import { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, screen, shell, nativeImage, dialog } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
        webPreferences: { sandbox: true, contextIsolation: true },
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

  ipcMain.on('quick:hide', () => hideQuick());
  ipcMain.on('quick:resize', (e, height) => {
    if (!quickWin) return;
    const h = Math.max(100, Math.min(600, Math.round(Number(height) || 0)));
    const [w, cur] = quickWin.getContentSize();
    if (cur !== h) quickWin.setContentSize(w, h);
  });

  // ---------- hotkey ----------
  function registerHotkey(accel) {
    if (hotkey) globalShortcut.unregister(hotkey);
    hotkey = null;
    try {
      if (accel && globalShortcut.register(accel, toggleQuick)) hotkey = accel;
    } catch { /* invalid accelerator string */ }
    if (accel && !hotkey) {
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
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Quick note…', accelerator: hotkey || undefined, registerAccelerator: false, click: showQuick },
      { label: 'Open WorkLog', click: showMain },
      { label: 'Sync now', click: () => fetch(baseUrl + '/api/sync', { method: 'POST' }).catch(() => {}) },
      { type: 'separator' },
      {
        label: 'Start at login', type: 'checkbox', checked: login.openAtLogin,
        click: item => { app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] }); buildTrayMenu(); },
      },
      { type: 'separator' },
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

    const hidden = process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAtLogin;
    if (wantsQuick(process.argv)) { if (isMac) app.dock.hide(); showQuick(); }
    else if (hidden) { if (isMac) app.dock.hide(); }
    else showMain();
  });
}
