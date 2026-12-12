// Folio — Electron main process.
const { app, BrowserWindow, protocol, net, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');

// Serve the app from app://folio/ so the PDF worker, storage and fonts behave like a normal website.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let win = null;
let rendererReady = false;
const pending = []; // PDF paths waiting for the window

function pdfArgs(argv) {
  return argv.slice(1).filter(a => /\.pdf$/i.test(a) && fs.existsSync(a));
}

function sendPdf(file) {
  if (!win || !rendererReady) { pending.push(file); return; }
  try {
    const st = fs.statSync(file);
    const data = fs.readFileSync(file);
    win.webContents.send('open-file', { name: path.basename(file), data, mtime: st.mtimeMs | 0 });
  } catch (e) { console.error('could not read', file, e); }
}

function loadWindowState() {
  try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'window.json'), 'utf8')); }
  catch { return { width: 1360, height: 900 }; }
}
function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  const b = win.getNormalBounds();
  const s = { ...b, maximized: win.isMaximized() };
  try { fs.writeFileSync(path.join(app.getPath('userData'), 'window.json'), JSON.stringify(s)); } catch { }
}

function createWindow() {
  const st = loadWindowState();
  win = new BrowserWindow({
    x: st.x, y: st.y, width: st.width, height: st.height,
    minWidth: 480, minHeight: 420,
    backgroundColor: '#1c1714',
    title: 'Folio',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  Menu.setApplicationMenu(null);
  if (st.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('close', saveWindowState);

  // F11 toggles full screen, like most Windows readers (F inside the app does the same)
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    if (input.type === 'keyDown' && input.key === 'F12' && !app.isPackaged) win.webContents.toggleDevTools();
  });
  // links open in the real browser, never inside the reader
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) e.preventDefault(); });

  win.loadURL('app://folio/index.html');

  // development self-check: FOLIO_SCREENSHOT=out.png saves a picture of the window and quits
  if (process.env.FOLIO_SCREENSHOT && !app.isPackaged) {
    win.webContents.on('console-message', e => console.log('[page]', e.message));    setTimeout(async () => {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.FOLIO_SCREENSHOT, img.toPNG());
      app.quit();
    }, 7000);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // opening a PDF while Folio is already running sends it to the existing window
  app.on('second-instance', (e, argv) => {
    pdfArgs(argv).forEach(sendPdf);
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(() => {
    protocol.handle('app', req => {
      const { pathname } = new URL(req.url);
      const file = path.normalize(path.join(ROOT, decodeURIComponent(pathname)));
      if (!file.startsWith(ROOT)) return new Response('Not found', { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    });

    ipcMain.on('renderer-ready', () => {
      rendererReady = true;
      pending.splice(0).forEach(sendPdf);
    });

    pdfArgs(process.argv).forEach(f => pending.push(f));
    createWindow();
  });

  app.on('window-all-closed', () => app.quit());
}
