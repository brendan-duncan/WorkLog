// Bridge between the quick-note page and the Electron main process.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('worklogQuick', {
  hide: () => ipcRenderer.send('quick:hide'),
  resize: height => ipcRenderer.send('quick:resize', height),
  onShow: cb => ipcRenderer.on('quick:show', () => cb()),
});
