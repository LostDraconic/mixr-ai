// MIXR AI desktop shell: starts the bundled analysis backend, then opens the app window.
const { app, BrowserWindow, dialog, shell, Menu, session } = require('electron');
const { spawn, execFile } = require('node:child_process');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');

// Audio must start without waiting for a click, and timers must not be throttled while mixing in the background.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

const isMac = process.platform === 'darwin';
const isWindows = process.platform === 'win32';
let backend = null;
let backendPort;
let win = null;
let quitting = false;

if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function healthy(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 1500 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function backendCommand(port, dataDir) {
  if (app.isPackaged) {
    const exe = path.join(process.resourcesPath, 'backend', isWindows ? 'mixr-backend.exe' : 'mixr-backend');
    return { cmd: exe, args: ['--port', String(port), '--data', dataDir, '--ui', path.join(process.resourcesPath, 'ui')], cwd: path.dirname(exe) };
  }
  // development: run the Python sources from the repository
  const root = path.resolve(__dirname, '..');
  const py = isWindows ? path.join(root, 'backend', '.venv', 'Scripts', 'python.exe') : path.join(root, 'backend', '.venv', 'bin', 'python');
  return { cmd: py, args: ['-m', 'mixr.server', '--port', String(port), '--data', dataDir, '--ui', path.join(root, 'frontend', 'dist')], cwd: path.join(root, 'backend') };
}

async function startBackend() {
  const port = await freePort();
  if (quitting) throw new Error('MIXR AI is closing.');
  const dataDir = path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const log = fs.createWriteStream(path.join(app.getPath('userData'), 'backend.log'), { flags: 'a' });
  log.write(`\n=== ${new Date().toISOString()} starting backend on ${port}\n`);
  const { cmd, args, cwd } = backendCommand(port, dataDir);
  // Songs live in the system Music folder under their real names.
  const music = path.join(app.getPath('music'), 'MIXR AI');
  const child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MIXR_MUSIC: process.env.MIXR_MUSIC || music } });
  backend = child;
  let started = false;
  let startError;
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.on('error', (error) => {
    startError = error;
    log.write(`${error.message}\n`);
  });
  child.on('close', (code, signal) => {
    log.end(`backend exited with ${signal || code}\n`);
    backend = null;
    if (started && !quitting) {
      dialog.showErrorBox('MIXR AI', `The MIXR analysis engine stopped unexpectedly (${signal || code}).\nDetails: ${path.join(app.getPath('userData'), 'backend.log')}`);
      app.quit();
    }
  });
  for (let i = 0; i < 240; i++) { // up to 60 s (first launch after install can be slow while antivirus scans)
    if (startError) throw startError;
    if (!backend || quitting) break;
    if (await healthy(port)) {
      started = true;
      return port;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('The analysis engine did not start.');
}

function stopBackend(child) {
  if (isWindows && child.pid) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
      if (error && backend === child) child.kill();
    });
  } else {
    child.kill();
  }
}

function configureSession(ses) {
  // DJ hardware: MIDI controllers + choosing the controller's sound card. Granted only to MIXR's own
  // local pages (the bundled engine on 127.0.0.1 and the loading screen), never to external sites.
  const local = (url) => /^(http:\/\/127\.0\.0\.1:\d+|file:)/.test(url || '');
  const allowed = new Set(['midi', 'midiSysex', 'speaker-selection', 'media', 'audioCapture']);
  ses.setPermissionRequestHandler((wc, permission, cb, details) => cb(allowed.has(permission) && local(details?.requestingUrl || wc.getURL())));
  ses.setPermissionCheckHandler((wc, permission, origin) => allowed.has(permission) && local(origin || wc?.getURL()));
  ses.setDevicePermissionHandler((d) => local(d.origin));
  ses.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ title: 'Save mix', defaultPath: path.join(app.getPath('music'), item.getFilename()) });
  });
}

async function createWindow() {
  const window = new BrowserWindow({
    width: 1600, height: 960, minWidth: isMac ? 1100 : 1200, minHeight: isMac ? 700 : 760,
    backgroundColor: '#07080b', title: 'MIXR AI', show: false,
    icon: path.join(__dirname, 'build', isWindows ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: !isMac,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false },
  });
  win = window;
  window.once('ready-to-show', () => { if (!isMac) window.maximize(); window.show(); });
  // crash diagnostics: record why a renderer/helper process died, and recover the window instead of leaving it blank
  const crashLog = (msg) => { try { fs.appendFileSync(path.join(app.getPath('userData'), 'crash.log'), `${new Date().toISOString()} ${msg}\n`); } catch {} };
  window.webContents.on('render-process-gone', (_e, d) => {
    crashLog(`renderer gone: ${d.reason} (exit ${d.exitCode})`);
    if (!quitting && d.reason !== 'clean-exit') setTimeout(() => { if (!window.isDestroyed()) window.webContents.reload(); }, 500);
  });
  window.webContents.on('unresponsive', () => crashLog('renderer unresponsive'));
  window.on('closed', () => { win = null; crashLog('window closed'); });

  window.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  window.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') window.setFullScreen(!window.isFullScreen());
    if (input.type === 'keyDown' && input.key === 'F12' && (isMac ? input.meta : input.control) && input.shift) window.webContents.toggleDevTools();
  });

  try {
    await window.loadFile(path.join(__dirname, 'loading.html'));
    backendPort ??= startBackend();
    const port = await backendPort;
    if (!window.isDestroyed() && !quitting) await window.loadURL(`http://127.0.0.1:${port}/`);
  } catch (e) {
    if (quitting || window.isDestroyed()) return;
    dialog.showErrorBox('MIXR AI', `${e.message}\nDetails: ${path.join(app.getPath('userData'), 'backend.log')}`);
    app.quit();
  }
}

app.on('child-process-gone', (_e, d) => {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'crash.log'), `${new Date().toISOString()} child gone: ${d.type} ${d.serviceName || ''} ${d.reason} (exit ${d.exitCode})\n`); } catch {}
});
process.on('uncaughtException', (e) => {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'crash.log'), `${new Date().toISOString()} main exception: ${e.stack || e}\n`); } catch {}
});
app.whenReady().then(() => {
  if (!isMac) Menu.setApplicationMenu(null);
  configureSession(session.defaultSession);
  void createWindow();
  app.on('activate', () => { if (!win && !quitting) void createWindow(); });
});
app.on('before-quit', (event) => {
  const child = backend;
  if (!child) { quitting = true; return; }
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  const force = setTimeout(() => child.kill('SIGKILL'), 3000);
  child.once('close', () => { clearTimeout(force); app.quit(); });
  stopBackend(child);
});
app.on('window-all-closed', () => { if (!isMac) app.quit(); });
process.on('exit', () => { if (backend) backend.kill('SIGKILL'); });
