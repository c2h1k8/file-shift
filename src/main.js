'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeImage, Menu, net } = require('electron');
const { autoUpdater } = require('electron-updater');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const ops = require('./fileops');

let win = null;
let watcher = null;
let watchTimer = null;
const undoStack = [];
const UNDO_LIMIT = 50;
// 上書きで置き換えられたファイルの退避先 (元に戻すで復元。不要になったらごみ箱へ)
const backupDir = () => path.join(app.getPath('userData'), 'overwritten');

async function trashBackups(entry) {
  for (const d of entry.done || []) {
    if (d.backup && (await ops.exists(d.backup))) {
      try {
        await shell.trashItem(d.backup);
      } catch {
        /* ignore */
      }
    }
  }
}
// 前回終了時に残った退避ファイルはごみ箱へ (ごみ箱から復元は可能)
async function sweepBackups() {
  try {
    for (const name of await fs.promises.readdir(backupDir())) await shell.trashItem(path.join(backupDir(), name)).catch(() => {});
  } catch {
    /* no dir */
  }
}

// ---------- 設定 ----------
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = {};
let saveTimer = null;
function loadSettings() {
  try {
    settings = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  } catch {
    settings = {};
  }
}
function saveSettingsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
    } catch (e) {
      console.error('settings save failed', e);
    }
  }, 300);
}

// ---------- ウィンドウ ----------
function createWindow() {
  const b = settings.windowBounds || { width: 1400, height: 900 };
  win = new BrowserWindow({
    ...b,
    minWidth: 900,
    minHeight: 600,
    title: 'FileShift',
    autoHideMenuBar: true,
    backgroundColor: '#f4f5f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (settings.windowMaximized) win.maximize();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.once('did-finish-load', () => checkUpdates(false)); // 起動のたびに最新版を確認
  win.on('close', () => {
    settings.windowMaximized = win.isMaximized();
    if (!win.isMaximized()) settings.windowBounds = win.getBounds();
    clearTimeout(saveTimer);
    try {
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
    } catch {
      /* ignore */
    }
  });
  // DevTools: Ctrl+Shift+I
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.control && input.shift && input.key.toLowerCase() === 'i') {
      win.webContents.toggleDevTools();
    }
  });
}

// ---------- 自動アップデート (起動時に GitHub Releases を確認) ----------
// インストーラー版: 裏でダウンロード → 「再起動して更新」。ポータブル版: 新しい版の通知のみ
const isPortable = !!process.env.PORTABLE_EXECUTABLE_DIR;
let updateState = { state: 'idle', version: app.getVersion() };
function sendUpdate(st) {
  updateState = { ...st, current: app.getVersion() };
  if (win && !win.isDestroyed()) win.webContents.send('update', updateState);
}
function repoOf() {
  try {
    const pkg = require('../package.json');
    const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || '';
    const m = url.match(/github\.com[/:]([^/]+)\/([^/.]+)/);
    return m ? { owner: m[1], repo: m[2] } : null;
  } catch {
    return null;
  }
}
const newer = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};
async function checkPortable(manual) {
  const r = repoOf();
  if (!r) return manual && sendUpdate({ state: 'error', message: '配布元が設定されていません' });
  const res = await net.fetch(`https://api.github.com/repos/${r.owner}/${r.repo}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rel = await res.json();
  const version = String(rel.tag_name || '').replace(/^v/, '');
  if (version && newer(version, app.getVersion())) sendUpdate({ state: 'portable', version, url: rel.html_url });
  else if (manual) sendUpdate({ state: 'latest' });
}
async function checkUpdates(manual = false) {
  if (!app.isPackaged) return manual && sendUpdate({ state: 'dev' });
  try {
    if (isPortable) return await checkPortable(manual);
    sendUpdate({ state: 'checking', manual });
    await autoUpdater.checkForUpdates();
  } catch (e) {
    // オフラインや社内ネットワークで繋がらないときは、手動確認のときだけ知らせる
    if (manual) sendUpdate({ state: 'error', message: e.message });
    else sendUpdate({ state: 'idle' });
  }
}
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true; // 更新ボタンを押さずに終了しても、次回起動時には新しい版
autoUpdater.on('update-available', (i) => sendUpdate({ state: 'downloading', version: i.version, percent: 0 }));
autoUpdater.on('download-progress', (p) => sendUpdate({ state: 'downloading', version: updateState.version, percent: Math.round(p.percent) }));
autoUpdater.on('update-downloaded', (i) => sendUpdate({ state: 'ready', version: i.version }));
autoUpdater.on('update-not-available', () => sendUpdate({ state: updateState.manual ? 'latest' : 'idle' }));
autoUpdater.on('error', (e) => sendUpdate({ state: updateState.manual ? 'error' : 'idle', message: e?.message }));

ipcMain.handle('update:state', () => ({ ...updateState, current: app.getVersion() }));
ipcMain.handle('update:check', () => checkUpdates(true));
ipcMain.handle('update:install', async () => {
  // 元に戻す用の退避ファイルを片付けてから再起動
  for (const entry of undoStack.splice(0)) await trashBackups(entry);
  quitting = true;
  autoUpdater.quitAndInstall(false, true);
});
ipcMain.handle('update:open', (_e, url) => {
  if (typeof url === 'string' && url.startsWith('https://github.com/')) shell.openExternal(url);
});

app.whenReady().then(() => {
  loadSettings();
  Menu.setApplicationMenu(null); // Alt キーで隠しメニューが出ないように (ショートカットはアプリ側で処理)
  createWindow();
  sweepBackups();
});
let quitting = false;
app.on('before-quit', async (e) => {
  if (quitting || !undoStack.length) return;
  e.preventDefault();
  quitting = true;
  for (const entry of undoStack.splice(0)) await trashBackups(entry);
  app.quit();
});
app.on('window-all-closed', () => app.quit());

// ---------- IPC ----------
const withUrl = (f) => ({ ...f, url: `${pathToFileURL(f.path).href}?v=${Math.round(f.mtimeMs)}` });

ipcMain.handle('settings:get', () => settings);
ipcMain.handle('settings:set', (_e, patch) => {
  Object.assign(settings, patch);
  saveSettingsSoon();
});

ipcMain.handle('dialog:folder', async (_e, defaultPath) => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: defaultPath || undefined,
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('fs:resolveDir', async (_e, p) => {
  try {
    const st = await fs.promises.stat(p);
    return st.isDirectory() ? p : path.dirname(p);
  } catch {
    return null;
  }
});

ipcMain.handle('fs:list', async (_e, dir) => (await ops.listImages(dir)).map(withUrl));

ipcMain.handle('fs:watch', (_e, dir) => {
  if (watcher) watcher.close();
  watcher = null;
  if (!dir) return;
  try {
    watcher = fs.watch(dir, () => {
      clearTimeout(watchTimer);
      watchTimer = setTimeout(() => win && win.webContents.send('fs:changed'), 400);
    });
    watcher.on('error', () => {});
  } catch {
    /* 監視できない場所 (ネットワークドライブ等) は手動更新 */
  }
});

const toOps = (list) => list.map((o) => ({ src: o.src, dst: path.join(o.dstDir, o.dstName), overwrite: o.overwrite }));
ipcMain.handle('fs:freeName', (_e, dir, stem, ext, sep, digits, taken) => ops.freeName(dir, stem, ext, sep, digits, taken));

function pushUndo(entry) {
  undoStack.push(entry);
  if (undoStack.length > UNDO_LIMIT) trashBackups(undoStack.shift());
}

ipcMain.handle('ops:check', (_e, list, mode, opts = {}) => ops.checkOps(toOps(list), mode, { overwrite: !!opts.overwrite }));

ipcMain.handle('ops:execute', async (_e, list, mode, opts = {}) => {
  const r = await ops.executeOps(toOps(list), mode, { overwrite: !!opts.overwrite, backupDir: backupDir() });
  if (r.done.length) pushUndo({ kind: 'exec', mode, done: r.done });
  return r;
});

ipcMain.handle('ops:duplicate', async (_e, paths) => {
  const r = await ops.duplicateFiles(paths);
  if (r.done.length) pushUndo({ kind: 'dup', mode: 'copy', done: r.done });
  return r;
});

ipcMain.handle('ops:trash', async (_e, paths) => {
  const names = paths.slice(0, 10).map((p) => '  ' + path.basename(p)).join('\n');
  const more = paths.length > 10 ? `\n  ...ほか ${paths.length - 10} 件` : '';
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['ごみ箱へ移動', 'キャンセル'],
    defaultId: 0,
    cancelId: 1,
    title: '削除の確認',
    message: `${paths.length} 件のファイルをごみ箱へ移動しますか？`,
    detail: names + more + '\n\n(ごみ箱から復元できます)',
  });
  if (response !== 0) return { ok: false, cancelled: true, count: 0 };
  let count = 0;
  for (const p of paths) {
    try {
      await shell.trashItem(p);
      count++;
    } catch (e) {
      return { ok: false, error: e.message, count };
    }
  }
  return { ok: true, count };
});

ipcMain.handle('ops:undo', async () => {
  const entry = undoStack.pop();
  if (!entry) return { ok: false, error: '元に戻せる操作がありません' };
  if (entry.mode === 'copy') {
    for (const d of entry.done) {
      if (await ops.exists(d.dst)) await shell.trashItem(d.dst);
    }
  } else {
    const reverse = entry.done.map((d) => ({ src: d.dst, dst: d.src })).reverse();
    const r = await ops.executeOps(reverse, 'move');
    if (!r.ok) return { ok: false, error: '元に戻せませんでした: ' + r.error };
  }
  // 上書きで退避したファイルを元の場所へ戻す
  let restored = 0;
  for (const d of entry.done) {
    if (!d.backup) continue;
    try {
      await ops.moveFile(d.backup, d.dst);
      restored++;
    } catch (e) {
      return { ok: false, error: `上書き前のファイルを戻せませんでした: ${path.basename(d.dst)} (${e.message})` };
    }
  }
  return { ok: true, kind: entry.kind, mode: entry.mode, count: entry.done.length, restored, done: entry.done };
});

ipcMain.handle('ops:maxNumber', (_e, dir, pattern) => ops.maxNumber(dir, pattern));

ipcMain.handle('shell:show', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('shell:open', (_e, p) => shell.openPath(p));

ipcMain.handle('clip:image', (_e, p) => {
  const img = nativeImage.createFromPath(p);
  if (img.isEmpty()) return false;
  clipboard.writeImage(img);
  return true;
});

const FALLBACK_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
ipcMain.on('drag:start', (e, files) => {
  if (!files || !files.length) return;
  let icon = nativeImage.createFromPath(files[0]);
  icon = icon.isEmpty() ? nativeImage.createFromDataURL(FALLBACK_ICON) : icon.resize({ width: 96 });
  e.sender.startDrag({ file: files[0], files, icon });
});
