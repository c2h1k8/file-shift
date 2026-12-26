'use strict';
// ファイル操作のコアロジック (Electron 非依存・単体テスト可能)
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp'];
const INVALID_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

// Windows はファイル名の大文字小文字を区別しないため比較用キーは小文字化
const key = (p) => path.resolve(p).toLowerCase();

function validateFileName(name) {
  if (!name || !name.trim()) return 'ファイル名が空です';
  if (INVALID_CHARS.test(name)) return '使用できない文字が含まれています (\\ / : * ? " < > |)';
  if (/[. ]$/.test(name)) return '末尾にピリオドや空白は使えません';
  if (RESERVED.test(name.split('.')[0])) return 'Windows の予約語は使えません';
  if (name.length > 255) return 'ファイル名が長すぎます';
  return null;
}

async function exists(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function listImages(dir) {
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  const out = [];
  await Promise.all(
    ents.map(async (e) => {
      if (!e.isFile()) return;
      const ext = path.extname(e.name);
      if (!IMAGE_EXTS.includes(ext.toLowerCase())) return;
      if (e.name.startsWith('.~fileshift_')) return; // 処理途中の一時ファイル
      const full = path.join(dir, e.name);
      try {
        const st = await fsp.stat(full);
        out.push({
          path: full,
          dir,
          name: e.name,
          ext,
          size: st.size,
          mtimeMs: st.mtimeMs,
          birthtimeMs: st.birthtimeMs || st.ctimeMs,
        });
      } catch {
        /* 読み込み中に消えたファイルは無視 */
      }
    })
  );
  return out;
}

// ops: [{ src, dst }]  mode: 'rename' | 'move' | 'copy'
// status: ok | overwrite | same | invalid | dup | exists | missing
// opts.overwrite (または各 op の overwrite): 既存ファイルがあっても上書きする (status 'overwrite')
// opts.shift: [{ src, dst }] この処理の前に行う番号ずらし。済んだものとして判定する
async function checkOps(ops, mode, opts = {}) {
  const shiftSrc = new Set((opts.shift || []).map((o) => key(o.src)));
  const shiftDst = new Set((opts.shift || []).map((o) => key(o.dst)));
  const srcKeys = new Set(ops.map((o) => key(o.src)));
  const dstCount = new Map();
  for (const o of ops) dstCount.set(key(o.dst), (dstCount.get(key(o.dst)) || 0) + 1);

  const results = [];
  for (const o of ops) {
    const r = { src: o.src, dst: o.dst, status: 'ok', message: '' };
    const err = validateFileName(path.basename(o.dst));
    if (err) {
      r.status = 'invalid';
      r.message = err;
    } else if (!(await exists(o.src))) {
      r.status = 'missing';
      r.message = '元ファイルが見つかりません';
    } else if (mode !== 'copy' && o.src === o.dst) {
      r.status = 'same';
      r.message = '変更なし';
    } else if (key(o.src) === key(o.dst) && mode === 'copy') {
      r.status = 'exists';
      r.message = '元ファイルと同じ場所・名前です';
    } else if (dstCount.get(key(o.dst)) > 1) {
      r.status = 'dup';
      r.message = '同じ名前が重複しています';
    } else if (shiftDst.has(key(o.dst)) || (!shiftSrc.has(key(o.dst)) && (await exists(o.dst)))) {
      // 移動/リネームでは、同じ一括処理で退避されるファイルとの重なりは問題なし
      const vacated = mode !== 'copy' && srcKeys.has(key(o.dst));
      if (!vacated) {
        if (o.overwrite ?? opts.overwrite) {
          r.status = 'overwrite';
          r.message = '既存のファイルを上書きします';
        } else {
          r.status = 'exists';
          r.message = '同名のファイルが既に存在します';
        }
      }
    }
    results.push(r);
  }
  return results;
}

const isRunnable = (st) => st === 'ok' || st === 'overwrite';

async function moveFile(src, dst) {
  if (key(src) !== key(dst) && (await exists(dst))) {
    throw new Error(`移動先に同名ファイルがあります: ${dst}`);
  }
  try {
    await fsp.rename(src, dst);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    // 別ドライブへの移動はコピー＋削除
    await fsp.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
    await fsp.unlink(src);
  }
}

// opts.overwrite: 既存ファイルを opts.backupDir へ退避してから置き換える (元に戻すで復元)
async function executeOps(ops, mode, opts = {}) {
  const checked = await checkOps(ops, mode, opts);
  if (checked.some((r) => !isRunnable(r.status) && r.status !== 'same')) {
    return { ok: false, error: '競合または不正な名前があります', results: checked, done: [] };
  }
  const todo = checked.filter((r) => isRunnable(r.status));
  if (todo.some((r) => r.status === 'overwrite') && !opts.backupDir) {
    return { ok: false, error: '上書きの退避先がありません', done: [] };
  }
  const tag = crypto.randomBytes(4).toString('hex');
  const backups = []; // { dst, backup }
  const created = []; // この処理で新しく作ったフォルダ (元に戻すときに空なら消す)
  const ensureDir = async (dir) => {
    const made = await fsp.mkdir(dir, { recursive: true });
    if (made) created.push(made);
  };
  const backupOf = async (r, i) => {
    await fsp.mkdir(opts.backupDir, { recursive: true });
    const backup = path.join(opts.backupDir, `${tag}_${i}_${path.basename(r.dst)}`);
    await moveFile(r.dst, backup);
    backups.push({ dst: r.dst, backup });
    return backup;
  };
  const restoreBackups = async () => {
    for (const b of backups.reverse()) {
      try {
        await moveFile(b.backup, b.dst);
      } catch {
        /* best effort */
      }
    }
  };

  if (mode === 'copy') {
    const done = [];
    try {
      for (let i = 0; i < todo.length; i++) {
        const r = todo[i];
        await ensureDir(path.dirname(r.dst));
        const backup = r.status === 'overwrite' ? await backupOf(r, i) : undefined;
        await fsp.copyFile(r.src, r.dst, fs.constants.COPYFILE_EXCL);
        done.push({ src: r.src, dst: r.dst, backup });
      }
    } catch (e) {
      for (const d of done) await fsp.unlink(d.dst).catch(() => {});
      await restoreBackups();
      await removeEmptyDirs(created);
      return { ok: false, error: e.message, done: [] };
    }
    return { ok: true, done, created };
  }

  // リネーム/移動: 一時名に退避してから最終名へ (A↔B の入れ替えや大文字小文字だけの変更にも対応)
  const staged = [];
  try {
    for (let i = 0; i < todo.length; i++) {
      const r = todo[i];
      const tmp = path.join(path.dirname(r.src), `.~fileshift_${tag}_${i}${path.extname(r.src)}`);
      await fsp.rename(r.src, tmp);
      staged.push({ src: r.src, dst: r.dst, tmp, moved: false, overwrite: r.status === 'overwrite', i });
    }
    for (const s of staged) {
      if (s.overwrite) s.backup = await backupOf(s, s.i);
    }
    for (const s of staged) {
      await ensureDir(path.dirname(s.dst));
      await moveFile(s.tmp, s.dst);
      s.moved = true;
    }
  } catch (e) {
    // ロールバック: 移動済みを一時名へ戻し、すべて元の名前へ、上書きで退避したファイルも元の場所へ
    for (const s of staged) {
      if (!s.moved) continue;
      try {
        await moveFile(s.dst, s.tmp);
        s.moved = false;
      } catch {
        /* best effort */
      }
    }
    for (const s of staged) {
      if (s.moved) continue;
      try {
        await fsp.rename(s.tmp, s.src);
      } catch {
        /* best effort */
      }
    }
    await restoreBackups();
    await removeEmptyDirs(created);
    return { ok: false, error: e.message, done: [] };
  }
  return { ok: true, done: staged.map(({ src, dst, backup }) => ({ src, dst, backup })), created };
}

// 作ったフォルダを、中が空のときだけ消す (中にファイルがあれば残す。深い方から)
async function removeEmptyDirs(dirs = []) {
  const all = new Set();
  for (const top of dirs) {
    // mkdir が返すのは最初に作った (一番浅い) フォルダ。その下に作ったフォルダも対象にする
    all.add(path.resolve(top));
  }
  const sorted = [...all].sort((a, b) => b.length - a.length);
  for (const d of sorted) {
    try {
      await removeEmptyTree(d);
    } catch {
      /* 中身がある・消せないものは残す */
    }
  }
}
async function removeEmptyTree(dir) {
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  for (const e of ents) {
    if (!e.isDirectory()) throw new Error('not empty');
    await removeEmptyTree(path.join(dir, e.name));
  }
  await fsp.rmdir(dir);
}

// dir の直下のフォルダ (振り分け先の候補) と、中のファイル数 (サブフォルダの中も数える)
async function listDirs(dir) {
  let ents;
  try {
    ents = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const countFiles = async (d, depth = 0) => {
    let n = 0;
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory()) n += depth < 4 ? await countFiles(path.join(d, e.name), depth + 1) : 1;
      else n++;
    }
    return n;
  };
  const dirs = ents.filter((e) => e.isDirectory() && !e.name.startsWith('.'));
  const out = await Promise.all(dirs.map(async (e) => ({ name: e.name, files: await countFiles(path.join(dir, e.name)) })));
  return out.sort((a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true }));
}

// 空のフォルダを消す (中にファイルがあれば消さずに false)
async function removeEmptyDir(dir) {
  try {
    await removeEmptyTree(dir);
    return true;
  } catch {
    return false;
  }
}

async function duplicateFiles(paths) {
  const done = [];
  try {
    for (const src of paths) {
      const dir = path.dirname(src);
      const ext = path.extname(src);
      const stem = path.basename(src, ext);
      let i = 1;
      let dst;
      do {
        dst = path.join(dir, `${stem}_copy${i === 1 ? '' : i}${ext}`);
        i++;
      } while (await exists(dst));
      await fsp.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
      done.push({ src, dst });
    }
  } catch (e) {
    return { ok: false, error: e.message, done };
  }
  return { ok: true, done };
}

// 同名ファイルがあるとき、空いている枝番の名前を探す (stem + sep + 01, 02 …)
async function freeName(dir, stem, ext, sep = '_', digits = 2, taken = []) {
  const used = new Set(taken.map((t) => t.toLowerCase()));
  for (let i = 1; i < 10000; i++) {
    const name = `${stem}${sep}${String(i).padStart(digits, '0')}${ext}`;
    if (used.has(name.toLowerCase())) continue;
    if (!(await exists(path.join(dir, name)))) return name;
  }
  return null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

// パターンから {n} 部分の数値を取り出す正規表現を作る
function patternToRegex(pattern, now = new Date()) {
  if (!pattern.includes('{n}')) return null;
  const parts = pattern.split(/(\{n\}|\{s\}|\{name\}|\{date\}|\{time\}|\{today\})/);
  let captured = false;
  const re = parts
    .map((t) => {
      switch (t) {
        case '{n}':
          if (captured) return '\\d+';
          captured = true;
          return '(\\d+)';
        case '{s}':
          // 枝番 (区切り文字 + 数字)。枝番なしのファイルにも一致させる
          return '(?:[_\\-.]?\\d+)?';
        case '{name}':
          return '.+?';
        case '{date}':
          return '\\d{8}';
        case '{time}':
          return '\\d{6}';
        case '{today}':
          return escapeRe(ymd(now));
        default:
          return escapeRe(t);
      }
    })
    .join('');
  return new RegExp(`^${re}$`, 'i');
}

// dir 内でパターンに一致するファイルの最大番号を返す (無ければ null)
async function maxNumber(dir, pattern) {
  const re = patternToRegex(pattern);
  if (!re) return null;
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return null;
  }
  let max = null;
  for (const name of names) {
    const m = re.exec(path.basename(name, path.extname(name)));
    if (!m) continue;
    const n = parseInt(m[1], 10);
    if (max === null || n > max) max = n;
  }
  return max;
}

// 番号ずらし (shift) をしてから executeOps を行う。失敗したらずらした分も元に戻す
async function executeWithShift(shift, ops, mode, opts = {}) {
  if (!shift.length) return executeOps(ops, mode, opts);
  const s = await executeOps(shift, 'rename');
  if (!s.ok) return { ...s, error: `番号をずらせませんでした: ${s.error}` };
  const r = await executeOps(ops, mode, opts);
  if (r.ok) return { ...r, shift: s.done };
  const back = await unshift(s.done);
  return back.ok ? r : { ...r, error: `${r.error} (ずらした番号も戻せませんでした: ${back.error})` };
}
const unshift = (done) => executeOps(done.map((d) => ({ src: d.dst, dst: d.src })), 'rename');

// dir 内でパターンに一致する画像の番号と、名前の中での番号の位置を返す
// digits / subDigits / subSep: 区切り文字なしの枝番 (00201) を番号と見分けるために使う
async function numberedFiles(dir, pattern, { digits = 3, subDigits = 2, subSep = '_' } = {}) {
  const base = patternToRegex(pattern);
  if (!base || pattern.split('{n}').length !== 2) return []; // 番号が 2 か所ある名前は扱わない
  let src = base.source.replace('(\\d+)', '(?<n>\\d+)');
  if (subSep === '') {
    src = src.replace('(?<n>\\d+)', `(?<n>\\d{${digits}})`).replaceAll('(?:[_\\-.]?\\d+)?', `(?:\\d{${subDigits},})?`);
  } else src = src.replaceAll('(?:[_\\-.]?\\d+)?', '(?:[_\\-.]\\d+)?');
  const re = new RegExp(src, 'id');
  const ents = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const e of ents) {
    const ext = path.extname(e.name);
    if (!e.isFile() || !IMAGE_EXTS.includes(ext.toLowerCase())) continue;
    const m = re.exec(path.basename(e.name, ext));
    if (m) out.push({ name: e.name, n: parseInt(m.groups.n, 10), spans: [m.indices.groups.n] });
  }
  return out;
}

module.exports = {
  executeWithShift,
  unshift,
  numberedFiles,
  IMAGE_EXTS,
  validateFileName,
  listImages,
  checkOps,
  executeOps,
  moveFile,
  freeName,
  duplicateFiles,
  patternToRegex,
  maxNumber,
  exists,
  listDirs,
  removeEmptyDirs,
  removeEmptyDir,
};
