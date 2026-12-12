// Folio — the small, safe bridge between the window and the desktop.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('folioNative', {
  onOpenFile(cb) {
    ipcRenderer.on('open-file', (_e, msg) => cb({ name: msg.name, data: new Uint8Array(msg.data), mtime: msg.mtime }));
  },
  ready() { ipcRenderer.send('renderer-ready'); },
});
