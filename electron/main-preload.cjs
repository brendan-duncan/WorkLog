// Main window: the few native things the web UI can't do on its own.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('worklogApp', {
  // Native folder picker. Resolves to a path, or null if cancelled.
  pickFolder: opts => ipcRenderer.invoke('app:pick-folder', opts || {}),
  // App updates: current state, change notifications, and "restart now".
  updateState: () => ipcRenderer.invoke('app:update-state'),
  onUpdate: cb => ipcRenderer.on('app:update', (e, u) => cb(u)),
  installUpdate: () => ipcRenderer.send('app:update-install'),
});
