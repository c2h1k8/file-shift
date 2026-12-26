'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, ClipboardItem, nativeImage, Menu, net, screen, nativeTheme, globalShortcut } = require('electron');
const { autoUpdater } = require('electron-updater');
const fs = require('fs');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const ops = require('./fileops');

// 多重起動防止: 2 つ目以降は既存のウィンドウを前面に出して即終了
const primary = app.requestSingleInstanceLock();
if (!primary) app.exit(0);
app.on('second-instance', () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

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
  // 前回のウィンドウ位置・サイズ (モニター構成が変わって画面外になる場合は位置を捨てる)
  let b = settings.windowBounds || { width: 1400, height: 900 };
  if (b.x !== undefined) {
    const onScreen = screen.getAllDisplays().some(({ workArea: w }) => b.x < w.x + w.width - 100 && b.x + b.width > w.x + 100 && b.y >= w.y - 10 && b.y < w.y + w.height - 100);
    if (!onScreen) b = { width: b.width, height: b.height };
  }
  win = new BrowserWindow({
    ...b,
    minWidth: 900,
    minHeight: 600,
    title: 'FileShift',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e0f11' : '#eceae6',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (settings.windowMaximized) win.maximize();
  // 移動・リサイズのたびに記憶 (異常終了しても次回は同じ位置・大きさで開く)
  const remember = () => {
    if (win.isDestroyed() || win.isMinimized()) return;
    settings.windowMaximized = win.isMaximized();
    if (!win.isMaximized() && !win.isFullScreen()) settings.windowBounds = win.getBounds();
    saveSettingsSoon();
  };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, remember);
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
  if (!primary) return;
  loadSettings();
  nativeTheme.themeSource = THEMES.includes(settings.theme) ? settings.theme : 'system';
  // Alt キーで隠しメニューが出ないようにメニューは無し (Mac で開発するときだけ入力欄のコピペ用に編集メニュー)
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]) : null);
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
// 表示テーマ: system (Windows の設定に合わせる) / light / dark。タイトルバーの色も切り替わる
const THEMES = ['system', 'light', 'dark'];
ipcMain.handle('theme:set', (_e, theme) => {
  if (!THEMES.includes(theme)) return;
  nativeTheme.themeSource = theme;
  settings.theme = theme;
  saveSettingsSoon();
});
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

ipcMain.handle('ops:check', (_e, list, mode, opts = {}) => ops.checkOps(toOps(list), mode, { overwrite: !!opts.overwrite, shift: toOps(opts.shift || []) }));

ipcMain.handle('ops:execute', async (_e, list, mode, opts = {}) => {
  const r = await ops.executeWithShift(toOps(opts.shift || []), toOps(list), mode, { overwrite: !!opts.overwrite, backupDir: backupDir() });
  if (r.done.length) pushUndo({ kind: 'exec', mode, done: r.done, created: r.created, shift: r.shift });
  return r;
});

// 保存済みのファイルの番号だけをずらす
ipcMain.handle('ops:shift', async (_e, list) => {
  const r = await ops.executeOps(toOps(list), 'rename');
  if (r.done.length) pushUndo({ kind: 'shift', mode: 'rename', done: r.done });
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
  // 実行で作ったサブフォルダ (振り分け先) は空になっていれば片付ける
  await ops.removeEmptyDirs(entry.created);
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
  // 挿入でずらした番号を戻す
  if (entry.shift?.length) {
    const r = await ops.unshift(entry.shift);
    if (!r.ok) return { ok: false, error: '挿入でずらした番号を戻せませんでした: ' + r.error };
  }
  return { ok: true, kind: entry.kind, mode: entry.mode, count: entry.done.length, restored, done: entry.done, shift: entry.shift };
});

ipcMain.handle('ops:maxNumber', (_e, dir, pattern) => ops.maxNumber(dir, pattern));
ipcMain.handle('ops:numbered', async (_e, dir, pattern, opts = {}) => {
  const list = await ops.numberedFiles(dir, pattern, opts);
  if (!opts.urls) return list;
  // サムネイル用
  return Promise.all(
    list.map(async (f) => {
      const p = path.join(dir, f.name);
      const st = await fs.promises.stat(p).catch(() => ({ mtimeMs: 0 }));
      return withUrl({ ...f, path: p, mtimeMs: st.mtimeMs });
    })
  );
});
ipcMain.handle('fs:listDirs', (_e, dir) => ops.listDirs(dir));
// 空のフォルダを消す (振り分け先の候補で 0 件のもの。中にファイルがあれば消さない)
ipcMain.handle('fs:removeEmptyDir', (_e, dir) => ops.removeEmptyDir(dir));

// ---------- 振り分け先の切り替えキー (ほかのアプリを使っている間も効く) ----------
// Ctrl+Alt+1〜9: 新しいキャプチャの振り分け先をそのグループに / Ctrl+Alt+0: 保存先の直下
let osd = null;
let osdTimer = null;
const escHtml = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// 切り替えたことを画面の下に一瞬だけ出す (フォーカスは奪わない)
function showOsd(label, color) {
  const W = 380;
  const H = 72;
  const { workArea: wa } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  if (!osd || osd.isDestroyed()) {
    osd = new BrowserWindow({
      width: W, height: H, show: false, frame: false, transparent: true, resizable: false, movable: false,
      focusable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    osd.setIgnoreMouseEvents(true);
    osd.setAlwaysOnTop(true, 'screen-saver');
  }
  osd.setBounds({ x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + wa.height - H - 48), width: W, height: H });
  const dot = color ? `<i style="width:12px;height:12px;border-radius:50%;background:${escHtml(color)};flex:none"></i>` : '';
  const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:transparent;font-family:'Segoe UI Variable Text','Segoe UI','Yu Gothic UI',sans-serif">
<div style="display:flex;align-items:center;gap:10px;padding:12px 20px;border-radius:14px;background:rgba(28,29,33,.92);color:#eceef1;font-size:15px;box-shadow:0 8px 24px rgba(0,0,0,.35);max-width:${W - 24}px">
<span style="color:#a6abb4;font-size:12px;white-space:nowrap">新しいキャプチャ →</span>${dot}<b style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escHtml(label)}</b></div>`;
  osd.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  osd.showInactive();
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => osd && !osd.isDestroyed() && osd.hide(), 1500);
}
// groups: [{ name, color }]。登録できなかったキーを返す
ipcMain.handle('groups:hotkeys', (_e, { enabled, groups = [] } = {}) => {
  globalShortcut.unregisterAll();
  const failed = [];
  if (!enabled || !groups.length) return { failed };
  const reg = (n, fn) => {
    const acc = `CommandOrControl+Alt+${n}`;
    try {
      if (!globalShortcut.register(acc, fn)) failed.push(`Ctrl+Alt+${n}`);
    } catch {
      failed.push(`Ctrl+Alt+${n}`);
    }
  };
  groups.slice(0, 9).forEach((g, i) =>
    reg(i + 1, () => {
      showOsd(`${i + 1}  ${g.name}`, g.color);
      if (win && !win.isDestroyed()) win.webContents.send('group:activate', i);
    })
  );
  reg(0, () => {
    showOsd('保存先の直下 (振り分けなし)');
    if (win && !win.isDestroyed()) win.webContents.send('group:activate', -1);
  });
  return { failed };
});
app.on('will-quit', () => globalShortcut.unregisterAll());

ipcMain.handle('shell:show', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('shell:open', (_e, p) => shell.openPath(p));

// Ctrl+V: クリップボードの画像 (Win+Shift+S など) を PNG で保存、またはエクスプローラーでコピーしたファイルを複製
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
async function uniquePath(dir, stem, ext) {
  let i = 1;
  let p = path.join(dir, stem + ext);
  while (await ops.exists(p)) p = path.join(dir, `${stem}_${++i}${ext}`);
  return p;
}
// クリップボードを読む (Electron 45 の非同期 API): PNG 画像と、エクスプローラー等でコピーしたファイル
async function readClipboard() {
  let png = null;
  const files = [];
  const toPath = (u) => {
    try {
      return fileURLToPath(u.trim());
    } catch {
      return null;
    }
  };
  for (const item of await clipboard.read()) {
    for (const t of item.types) {
      try {
        if (!png && t === 'image/png') png = Buffer.from(await (await item.getType(t)).arrayBuffer());
        else if (t === 'text/uri-list') {
          const txt = await (await item.getType(t)).text();
          files.push(...txt.split(/\r?\n/).filter((l) => l.startsWith('file:')).map(toPath));
        } else if (/format="FileNameW"/.test(t)) {
          const buf = Buffer.from(await (await item.getType(t)).arrayBuffer());
          files.push(buf.toString('ucs2').replace(/\0+$/, ''));
        } else if (/format="public\.file-url"/.test(t)) {
          files.push(toPath((await (await item.getType(t)).text()).replace(/\0+$/, '')));
        }
      } catch {
        /* 読めない形式は無視 */
      }
    }
  }
  return { png, files: [...new Set(files.filter(Boolean))] };
}

// アプリ内で Ctrl+C した画像 (Ctrl+V でそのファイルの複製を作るため)
let lastCopy = null;
const imgSig = (img) => {
  const { width, height } = img.getSize();
  return `${width}x${height}:${img.toBitmap().length}`;
};
const pngImage = (png) => (png ? nativeImage.createFromBuffer(png) : nativeImage.createEmpty());
ipcMain.handle('clip:paste', async (_e, dir) => {
  if (!dir) return { ok: false, error: '元フォルダが選ばれていません' };
  const clip = await readClipboard();
  const img = pngImage(clip.png);
  // 1) アプリ内でコピーした画像がまだクリップボードにある → そのファイルを複製 (_copy)
  const copied = lastCopy ? (await Promise.all(lastCopy.paths.map(async (p) => ((await ops.exists(p)) ? p : null)))).filter(Boolean) : [];
  if (copied.length && !img.isEmpty() && imgSig(img) === lastCopy.sig) {
    const r = await ops.duplicateFiles(copied);
    if (r.done.length) pushUndo({ kind: 'dup', mode: 'copy', done: r.done });
    return r.ok ? { ok: true, paths: r.done.map((d) => d.dst), kind: 'dup' } : { ok: false, error: r.error };
  }
  const done = [];
  // 2) エクスプローラーでコピーした画像ファイル → 元フォルダへ複製
  const files = clip.files.filter((f) => ops.IMAGE_EXTS.includes(path.extname(f).toLowerCase()));
  for (const f of files) {
    const ext = path.extname(f);
    const stem = path.basename(f, ext);
    const dst = await uniquePath(dir, path.dirname(f) === dir ? `${stem}_copy` : stem, ext);
    await fs.promises.copyFile(f, dst, fs.constants.COPYFILE_EXCL);
    done.push({ src: f, dst });
  }
  let kind = 'file';
  // 3) 画像データ (Win+Shift+S など) → clip_日時.png
  if (!done.length) {
    if (img.isEmpty()) return { ok: false, error: 'クリップボードに画像がありません' };
    const dst = await uniquePath(dir, `clip_${stamp()}`, '.png');
    await fs.promises.writeFile(dst, clip.png, { flag: 'wx' });
    done.push({ src: null, dst });
    kind = 'image';
  }
  pushUndo({ kind: 'dup', mode: 'copy', done }); // Ctrl+Z で取り消し (ごみ箱へ)
  return { ok: true, paths: done.map((d) => d.dst), kind };
});

// Ctrl+C: 画像をクリップボードへ (Excel / Word に貼れる。アプリ内で Ctrl+V すると複製)
ipcMain.handle('clip:image', async (_e, paths) => {
  paths = [].concat(paths);
  const p = paths[0];
  const img = nativeImage.createFromPath(p);
  if (img.isEmpty()) return false;
  const png = img.toPNG();
  await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
  const back = await readClipboard();
  lastCopy = { paths, sig: imgSig(pngImage(back.png || png)) };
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
