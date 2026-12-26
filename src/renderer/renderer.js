'use strict';
/* global api */ // preload.js が window.api として公開
const $ = (s) => document.querySelector(s);

const DEFAULTS = {
  srcDir: '',
  destDir: '',
  recentDests: [],
  pattern: 'evi_{n}',
  patternHistory: [],
  start: 1,
  digits: 3,
  subDigits: 2,
  subSep: '_',
  autoNext: true,
  mode: 'move',
  sort: 'mtime-asc',
  viewMode: 'grid',
  thumbSize: 180,
  autoSelectNew: true,
  searchRegex: false,
  searchCase: false,
  searchWord: false,
  conflict: 'stop', // 同名ファイルがあるとき: stop 止める / overwrite 上書き / free 空き番号で保存 / insert 挿入 (既存をずらす)
  holds: [],
  sideWidth: 400, // 操作パネルの幅 (右に置くとき)
  sideHeight: 280, // 操作パネルの高さ (下に置くとき)
  panelPos: 'right', // 操作パネルの位置: right / bottom / auto (狭いときだけ下)
  theme: 'system', // system (Windows に合わせる) / light / dark
  groups: [], // 振り分け先 [{ id, name (サブフォルダ名), color }]
  activeGroup: null, // 新しいキャプチャを入れる振り分け先 (null = 未振り分け)
  groupHotkeys: true, // Ctrl+Alt+1〜9 (ほかのアプリ使用中も) で振り分け先を切り替える
};
const PANEL_DEFAULT = { w: 400, h: 280 };
const AUTO_BOTTOM_BELOW = 1100; // 「自動」でこの幅未満なら下に置く

const S = {
  settings: {},
  files: [], // フォルダ内の全画像
  allSorted: [], // 並び替え済み (絞り込み前)
  view: [], // 表示中
  filter: '',
  fconds: { period: '', state: '', type: '' },
  lastDir: { mtime: 'asc', name: 'asc' },
  selected: new Set(), // チェック (✓ = 実行で処理する画像)
  marked: new Set(), // 範囲選択 (まとめて操作する画像。Enter でチェック切り替え)
  anchor: null,
  focus: null,
  manualOrder: [],
  overrides: new Map(), // path -> 個別に指定した名前 (拡張子なし)
  holds: new Set(), // 除外中の path (処理しない)
  pins: new Map(), // path -> 指定した番号
  conflictOv: new Map(), // path -> その画像だけの同名時の扱い
  subPins: new Map(), // path -> 指定した枝番
  branches: new Set(), // 枝番にする画像 (直前の画像の番号に _01, _02… を付ける)
  subGroups: new Map(), // path -> まとめて枝番にした組 (組ごとに新しい番号の _01 から)
  subNext: new Map(), // 番号ごとの枝番の開始値 (保存先の続き)
  groupOf: new Map(), // path -> 振り分け先の id
  groupFilter: null, // タブの絞り込み: null すべて / 'none' 未振り分け / 振り分け先の id
  groupNext: new Map(), // 振り分け先ごとの番号の開始値 (そのフォルダの続き)
  numbered: new Map(), // フォルダごとの番号付きの画像 (番号をずらすときに使う)
  shifts: [], // 実行時に先にずらす保存先のファイル { src, dstDir, dstName }
  counterStack: [], // 実行前の番号 (元に戻す用)
  plan: [],
  autoCount: 0,
  planOk: false,
  knownDir: null,
  knownPaths: new Set(),
  ownOutputs: new Set(), // 自分の操作で生まれたファイル (新着扱いしない)
  busy: false,
};

const MODE_LABEL = { move: '移動', copy: 'コピー', rename: '名前変更' };

// ---------- utils ----------
const pad = (n, d) => String(n).padStart(Math.max(1, Number(d) || 1), '0');
const fmtDate = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}`;
const fmtTime = (d) => `${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}`;
function fmtSize(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(2)} MB`;
}
const stemOf = (name) => {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(0, i) : name;
};
const basename = (p) => p.split(/[\\/]/).pop();
const dirOf = (p) => p.slice(0, p.length - basename(p).length - 1);
function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}
function save(patch) {
  Object.assign(S.settings, patch);
  api.setSettings(patch);
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
let statusTimer;
function status(msg, type = '') {
  const s = $('#status');
  s.textContent = msg;
  s.className = type;
  clearTimeout(statusTimer);
  if (type === 'ok') statusTimer = setTimeout(() => (s.textContent = ''), 8000);
}
const pattern = () => S.settings.pattern || '';
const hasN = () => pattern().includes('{n}');
const hasS = () => pattern().includes('{s}');
const num = (k, def = 0) => (Number.isFinite(Number(S.settings[k])) ? Number(S.settings[k]) : def);

// s が null なら枝番なし。{s} が無いパターンでは枝番を末尾に付ける
function applyPattern(pat, n, s, file) {
  const d = new Date(file.mtimeMs);
  const sfx = s == null ? '' : (S.settings.subSep ?? '_') + pad(s, S.settings.subDigits);
  const out = pat.replace(/\{(n|s|name|date|time|today)\}/g, (_, t) => {
    switch (t) {
      case 'n':
        return pad(n, S.settings.digits);
      case 's':
        return sfx;
      case 'name':
        return stemOf(file.name);
      case 'date':
        return fmtDate(d);
      case 'time':
        return fmtTime(d);
      case 'today':
        return fmtDate(new Date());
    }
  });
  return pat.includes('{s}') ? out : out + sfx;
}
// 保存先の検索用: 枝番の位置を必ず含むパターン
const patternWithS = () => (hasS() ? pattern() : pattern() + '{s}');

// ---------- データ読み込み ----------
async function loadDir({ detectNew = false } = {}) {
  const dir = S.settings.srcDir;
  let files = [];
  if (dir) {
    try {
      files = await api.list(dir);
    } catch {
      status(`フォルダを読み込めません: ${dir}`, 'error');
    }
  }
  const sameDir = S.knownDir === dir;
  const prev = S.knownPaths;
  S.files = files;
  S.knownDir = dir;
  S.knownPaths = new Set(files.map((f) => f.path));
  for (const p of [...S.selected]) if (!S.knownPaths.has(p)) S.selected.delete(p);
  for (const p of [...S.marked]) if (!S.knownPaths.has(p)) S.marked.delete(p);
  for (const p of [...S.overrides.keys()]) if (!S.knownPaths.has(p)) S.overrides.delete(p);
  for (const p of [...S.branches]) if (!S.knownPaths.has(p)) S.branches.delete(p);
  for (const p of [...S.subGroups.keys()]) if (!S.knownPaths.has(p)) S.subGroups.delete(p);
  for (const p of [...S.pins.keys()]) if (!S.knownPaths.has(p)) S.pins.delete(p);
  for (const p of [...S.subPins.keys()]) if (!S.knownPaths.has(p)) S.subPins.delete(p);
  for (const p of [...S.groupOf.keys()]) if (!S.knownPaths.has(p)) S.groupOf.delete(p);
  if (S.focus && !S.knownPaths.has(S.focus)) S.focus = null;
  // このフォルダから消えたファイルの除外は解除
  let holdsChanged = false;
  for (const p of [...S.holds]) {
    if (dirOf(p) === dir && !S.knownPaths.has(p)) {
      S.holds.delete(p);
      holdsChanged = true;
    }
  }
  if (holdsChanged) save({ holds: [...S.holds] });

  // フォルダを開いたときは除外以外をすべてチェック (基本は全部対象、不要なものを外す)
  if (!sameDir) {
    const unchecked = S.restore ? S.restore.unchecked : new Set();
    S.selected = new Set(files.filter((f) => !S.holds.has(f.path) && !unchecked.has(f.path)).map((f) => f.path));
    if (S.restore?.focus && S.knownPaths.has(S.restore.focus)) S.focus = S.anchor = S.restore.focus;
  }
  let fresh = [];
  if (detectNew && sameDir) {
    fresh = files.filter((f) => !prev.has(f.path) && !S.ownOutputs.has(f.path));
    assignToActive(fresh.map((f) => f.path));
    if (fresh.length && S.settings.autoSelectNew) {
      // 新しいキャプチャはチェック済みで追加し、カーソルを合わせる
      for (const f of fresh) S.selected.add(f.path);
      const newest = fresh.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
      S.focus = S.anchor = newest.path;
      status(`新しいキャプチャ: ${newest.name}`);
    }
  }
  computeView();
  // カーソルが無ければ先頭の画像に置く (削除・枝番などのキー操作がすぐ効くように)
  if ((!S.focus || !S.view.some((f) => f.path === S.focus)) && S.view.length) S.focus = S.anchor = S.view[0].path;
  render();
  if (S.restore && !sameDir) {
    const top = S.restore.scroll;
    S.restore = null;
    requestAnimationFrame(() => ($('#items').scrollTop = top));
  }
  for (const f of fresh) {
    const node = itemNode(f.path);
    if (!node) continue;
    node.classList.add('new');
    setTimeout(() => node.classList.remove('new'), 1300);
  }
  if (fresh.length && S.settings.autoSelectNew) scrollToFocus();
}

function computeView() {
  let v = S.files.slice();
  const sort = S.settings.sort;
  const byName = (a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true });
  if (sort === 'manual') {
    const idx = new Map(S.manualOrder.map((p, i) => [p, i]));
    v.sort((a, b) => {
      const ia = idx.has(a.path) ? idx.get(a.path) : Infinity;
      const ib = idx.has(b.path) ? idx.get(b.path) : Infinity;
      if (ia !== ib) return ia < ib ? -1 : 1;
      return a.mtimeMs - b.mtimeMs;
    });
  } else if (sort === 'mtime-asc') v.sort((a, b) => a.mtimeMs - b.mtimeMs || byName(a, b));
  else if (sort === 'mtime-desc') v.sort((a, b) => b.mtimeMs - a.mtimeMs || byName(a, b));
  else if (sort === 'name-asc') v.sort(byName);
  else if (sort === 'name-desc') v.sort((a, b) => byName(b, a));
  S.allSorted = v;
  const match = makeMatcher(S.filter);
  const { period, state, type } = S.fconds;
  const now = Date.now();
  const today0 = new Date().setHours(0, 0, 0, 0);
  const gf = groupsOn() ? S.groupFilter : null;
  v = v.filter((f) => {
    if (!match(f.name)) return false;
    if (gf === 'none' && groupById(S.groupOf.get(f.path))) return false;
    if (gf && gf !== 'none' && S.groupOf.get(f.path) !== gf) return false;
    if (period === '10m' && f.mtimeMs < now - 10 * 60e3) return false;
    if (period === '1h' && f.mtimeMs < now - 60 * 60e3) return false;
    if (period === 'today' && f.mtimeMs < today0) return false;
    if (period === 'older' && f.mtimeMs >= today0) return false;
    if (state === 'active' && S.holds.has(f.path)) return false;
    if (state === 'held' && !S.holds.has(f.path)) return false;
    if (state === 'custom' && !S.overrides.has(f.path)) return false;
    if (state === 'selected' && !S.selected.has(f.path)) return false;
    const ext = f.ext.toLowerCase();
    if (type === 'png' && ext !== '.png') return false;
    if (type === 'jpg' && ext !== '.jpg' && ext !== '.jpeg') return false;
    if (type === 'other' && ['.png', '.jpg', '.jpeg'].includes(ext)) return false;
    return true;
  });
  S.view = v;
}

// 検索語: スペース=AND, -語=除外, a|b=OR, *=任意, ?=1文字, /re/flags=正規表現
// 検索 (サクラエディタ風): 正規表現 / 英大文字と小文字を区別 / 単語単位 の切り替え。対象はファイル名 (拡張子込み)
function makeMatcher(q) {
  const box = $('#filter');
  box.classList.remove('bad');
  box.title = '';
  if (!q) return () => true;
  const { searchRegex, searchCase, searchWord } = S.settings;
  let src = searchRegex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let flags = searchCase ? '' : 'i';
  if (searchWord) {
    // 単語単位: 前後が文字・数字・_ でない位置だけに一致
    src = `(?<![\\p{L}\\p{N}_])(?:${src})(?![\\p{L}\\p{N}_])`;
    flags += 'u';
  }
  try {
    const re = new RegExp(src, flags);
    return (name) => re.test(name);
  } catch (e) {
    box.classList.add('bad');
    box.title = `正規表現が正しくありません: ${e.message}`;
    return () => true;
  }
}

const selectedInOrder = () => S.view.filter((f) => S.selected.has(f.path));
const fileByPath = (p) => S.files.find((f) => f.path === p);

// ---------- 計画 (新しい名前) ----------
const isBad = (st) => st && !['ok', 'same', 'pending', 'overwrite', 'free'].includes(st);
const runnable = (st) => st === 'ok' || st === 'overwrite' || st === 'free';
const CONFLICT_LABEL = { stop: '止める', overwrite: '上書き', free: '空き番号', insert: '挿入' };
const policyOf = (path) => S.conflictOv.get(path) || S.settings.conflict || 'stop';
function setConflict(v) {
  save({ conflict: v });
  document.querySelectorAll('input[name="conflict"]').forEach((r) => (r.checked = r.value === v));
}
const toIo = (p) => ({ src: p.src, dstDir: p.dstDir, dstName: p.name, overwrite: policyOf(p.src) === 'overwrite' });
// O キー / 「同名」チップ: その画像だけ 止める → 上書き → 空き番号 → 挿入 を切り替え
function cycleConflict(path) {
  const order = ['stop', 'overwrite', 'free', 'insert'];
  const next = order[(order.indexOf(policyOf(path)) + 1) % order.length];
  if (next === (S.settings.conflict || 'stop')) S.conflictOv.delete(path);
  else S.conflictOv.set(path, next);
  render();
  status(`${basename(path)}: 同名ファイルがあるときは「${CONFLICT_LABEL[next]}」`);
}

// 処理対象: チェックした画像 (除外を除く)
function planFiles() {
  return selectedInOrder().filter((f) => !S.holds.has(f.path));
}

function computePlan() {
  S.shifts = [];
  S.shiftWaiting = false;
  const { mode, destDir } = S.settings;
  const files = planFiles();
  if (!groupsOn()) S.plan = planSequence(files, mode === 'rename' ? null : destDir, num('start'), null, !!S.settings.autoNext);
  else {
    // 振り分けていない画像は保存先の直下 (開始番号から)、振り分け先はそれぞれのフォルダの続きから
    const root = files.filter((f) => !groupOfFile(f.path));
    S.plan = root.length ? planSequence(root, destDir, num('start'), null, !!S.settings.autoNext) : [];
    for (const g of groups()) {
      const gf = files.filter((f) => S.groupOf.get(f.path) === g.id);
      if (gf.length) S.plan.push(...planSequence(gf, groupDir(g), groupStart(g), g));
    }
  }
  const auto = S.plan.filter((p) => !p.custom);
  S.autoCount = auto.length;
  const ns = auto.map((p) => p.n).filter((n) => n !== null);
  S.nRange = ns.length ? [Math.min(...ns), Math.max(...ns)] : null;
  S.planOk = false;
}

// 1 つの保存先への並びに番号・枝番を振る。dir が null なら名前変更 (元の場所のまま)
// autoStart: 開始番号が「保存先の続き」か (挿入で既存がずれたら、その分だけ後ろから始める)
function planSequence(files, dir, start, group = null, autoStart = true) {
  const numbered = hasN();
  const ndir = dir ?? S.settings.srcDir; // 番号・枝番の続きを調べるフォルダ
  const items = files.map((f) => ({
    custom: S.overrides.has(f.path),
    pin: S.pins.get(f.path) ?? null,
    branch: S.branches.has(f.path),
    subPin: S.subPins.get(f.path) ?? null,
    group: S.subGroups.get(f.path) ?? null,
    insert: policyOf(f.path) === 'insert',
  }));
  const assign = (from) => assignNumbers(items, { start: from, numbered, subStart: (n) => subStart(n, ndir) });
  const ins = numbered && ndir ? planInsert(files, ndir, assign(autoStart ? 1e9 : start), autoStart) : null;
  const nums = assign(autoStart && ins ? start + ins.grow : start);
  return files.map((f, i) => {
    const custom = S.overrides.has(f.path);
    const { n, s, branch, cont, auto, inserted } = nums[i];
    const stem = custom ? S.overrides.get(f.path) : applyPattern(pattern(), n, s, f);
    return {
      src: f.path,
      file: f,
      stem,
      name: stem + f.ext,
      custom,
      n,
      s,
      branch,
      cont,
      inserted: inserted && !!ins && ins.hit.has(n), // 既存の番号に割り込む
      // 挿入でずれる番号を別の画像が指している (元の番号か、ずれた後の番号か決められない)
      mixed: !!ins && n !== null && !ins.numbers.has(n) && ins.moved.has(n),
      autoN: auto, // 自動採番で新しく使った番号
      seq: i + 1, // この保存先の中で何番目に処理するか (チェックの丸に出す)
      group: group ? group.id : null,
      numDir: ndir,
      dstDir: dir ?? f.dir,
      status: 'pending',
      message: '',
    };
  });
}

// 挿入する番号から、保存先のファイルをどうずらすかを決める。ずらす必要が無ければ null
function planInsert(files, dir, nums, autoStart) {
  const numbers = new Set(nums.filter((r) => r.inserted && !(autoStart && r.auto)).map((r) => r.n));
  if (!numbers.size) return null;
  const all = S.numbered.get(numberedKey(dir));
  if (!all) {
    S.shiftWaiting = true; // 読み込めたら計算し直す
    fetchNumbered(dir);
    return null;
  }
  // これから名前が変わる画像自身は数えない
  const own = new Set(files.map((f) => f.path.toLowerCase()));
  const existing = all.filter((x) => !own.has(joinPath(dir, x.name).toLowerCase()));
  const ns = existing.map((x) => x.n);
  const map = insertShift(ns, numbers);
  if (!map.size) return null;
  S.shifts.push(...shiftOps(dir, existing, map));
  const top = Math.max(...ns);
  return { numbers, hit: new Set(ns.length ? [...numbers].filter((n) => n <= (map.get(top) ?? top)) : []), moved: new Set(map.values()), grow: (map.get(top) ?? top) - top };
}
const shiftOps = (dir, list, map) =>
  list.filter((x) => map.has(x.n)).map((x) => ({ src: joinPath(dir, x.name), dstDir: dir, dstName: renumber(x, map.get(x.n)), n: x.n, to: map.get(x.n) }));

const numberedKey = (dir) => `${dir}|${pattern()}|${S.settings.digits}|${S.settings.subDigits}|${S.settings.subSep}`;
const numberedFetching = new Set();
async function fetchNumbered(dir) {
  const k = numberedKey(dir);
  if (numberedFetching.has(k)) return;
  numberedFetching.add(k);
  try {
    const { digits, subDigits, subSep } = S.settings;
    S.numbered.set(k, await api.numbered(dir, patternWithS(), { digits, subDigits, subSep: subSep ?? '_' }));
  } finally {
    numberedFetching.delete(k);
  }
  render();
}
// 保存先の中身が変わったかもしれないとき: 覚えている番号を捨てて読み直す
function clearDirCache() {
  S.subNext.clear();
  S.numbered.clear();
}

const numberDir = () => (S.settings.mode === 'rename' ? S.settings.srcDir : S.settings.destDir);
const subKey = (n, dir) => `${dir}|${pattern()}|${S.settings.digits}|${S.settings.subSep}|${n}`;
// 番号 n の枝番の開始値 = そのフォルダにある最大の枝番 + 1
function subStart(n, dir = numberDir()) {
  const v = S.subNext.get(subKey(n, dir));
  return v == null ? 1 : v;
}
let subFetching = false;
async function ensureSubNext() {
  if (subFetching) return;
  const seen = new Set();
  const need = [];
  for (const p of S.plan) {
    if (!p.branch || !p.numDir) continue;
    const k = subKey(p.n, p.numDir);
    if (seen.has(k) || S.subNext.has(k)) continue;
    seen.add(k);
    need.push(p);
  }
  if (!need.length) return;
  subFetching = true;
  try {
    for (const p of need) {
      const search = patternWithS()
        .split('{n}')
        .join(pad(p.n, S.settings.digits))
        .split('{s}')
        .join((S.settings.subSep ?? '_') + '{n}');
      const max = await api.maxNumber(p.numDir, search);
      S.subNext.set(subKey(p.n, p.numDir), max === null ? 1 : max + 1);
    }
  } finally {
    subFetching = false;
  }
  render();
}

// ---------- 振り分け先 (保存先の中のサブフォルダ) ----------
// 色は作ったときに決めて変えない (並べ替え・削除で色が入れ替わらないように)
const GROUP_COLORS = ['#2bb5a6', '#f0607a', '#8cc43f', '#2ab3d9', '#c46ce0', '#ef7d3c', '#3fa66b', '#c0584a', '#8a94a6'];
const MAX_GROUPS = 9;
const groups = () => S.settings.groups || [];
const groupsOn = () => groups().length > 0 && S.settings.mode !== 'rename';
const groupById = (id) => groups().find((g) => g.id === id) || null;
const groupIdx = (id) => groups().findIndex((g) => g.id === id);
const groupColor = (g) => GROUP_COLORS[(g?.color ?? 0) % GROUP_COLORS.length];
const groupOfFile = (path) => (groupsOn() ? groupById(S.groupOf.get(path)) : null);
const joinPath = (dir, name) => {
  const sep = dir.includes('\\') || !dir.includes('/') ? '\\' : '/';
  return dir.replace(/[\\/]+$/, '') + sep + name;
};
const groupDir = (g) => joinPath(S.settings.destDir || '', g.name);
// 振り分け先の番号の開始値 = そのフォルダにある最大の番号 + 1
const groupKey = (g) => `${groupDir(g)}|${pattern()}|${S.settings.digits}|${S.settings.subSep}`;
const groupStart = (g) => S.groupNext.get(groupKey(g)) ?? 1;
let groupFetching = false;
async function ensureGroupNext() {
  if (groupFetching || !groupsOn() || !S.settings.destDir || !hasN()) return;
  const need = groups().filter((g) => !S.groupNext.has(groupKey(g)));
  if (!need.length) return;
  groupFetching = true;
  try {
    for (const g of need) {
      const max = await api.maxNumber(groupDir(g), patternWithS());
      S.groupNext.set(groupKey(g), max === null ? 1 : max + 1);
    }
  } finally {
    groupFetching = false;
  }
  render();
}

// ---------- 前回の作業状態 (次回起動時に復元) ----------
const saveSessionSoon = debounce(() => {
  if (!S.settings.srcDir || S.knownDir !== S.settings.srcDir) return;
  save({
    session: {
      srcDir: S.settings.srcDir,
      // チェックを外した画像 (新しい画像は既定でチェックされるので「外したもの」を覚える)
      unchecked: S.files.filter((f) => !S.selected.has(f.path) && !S.holds.has(f.path)).map((f) => f.path),
      focus: S.focus,
      manualOrder: S.manualOrder,
      pins: [...S.pins],
      subPins: [...S.subPins],
      branches: [...S.branches],
      subGroups: [...S.subGroups],
      overrides: [...S.overrides],
      conflictOv: [...S.conflictOv],
      groupOf: [...S.groupOf],
      groupFilter: S.groupFilter,
      filter: S.filter,
      fconds: S.fconds,
      filterOpen: !$('#filterBar').hidden,
      scroll: Math.round($('#items').scrollTop),
    },
  });
}, 600);

function restoreSession() {
  const ss = S.settings.session;
  if (!ss || ss.srcDir !== S.settings.srcDir) return;
  S.manualOrder = ss.manualOrder || [];
  S.pins = new Map(ss.pins || []);
  S.subPins = new Map(ss.subPins || []);
  S.branches = new Set(ss.branches || []);
  S.subGroups = new Map(ss.subGroups || []);
  S.overrides = new Map(ss.overrides || []);
  S.conflictOv = new Map(ss.conflictOv || []);
  S.groupOf = new Map((ss.groupOf || []).filter(([, id]) => groupById(id)));
  S.groupFilter = ss.groupFilter && (ss.groupFilter === 'none' || groupById(ss.groupFilter)) ? ss.groupFilter : null;
  S.filter = ss.filter || '';
  $('#filter').value = S.filter;
  S.fconds = { period: '', state: '', type: '', ...(ss.fconds || {}) };
  $('#filterBar').hidden = !ss.filterOpen;
  $('#btnFilter').classList.toggle('open', !!ss.filterOpen);
  syncFilter();
  S.restore = { unchecked: new Set(ss.unchecked || []), focus: ss.focus, scroll: ss.scroll || 0 };
}

// ---------- 描画 ----------
function render() {
  computePlan();
  ensureSubNext();
  ensureGroupNext();
  renderGroups();
  renderItems();
  renderPreview();
  renderNaming();
  renderPlan();
  renderKeyHint();
  checkPlan();
  const selectable = S.view.filter((f) => !S.holds.has(f.path)).length;
  $('#selCount').textContent = `チェック ${S.plan.length} / ${selectable}`;
  saveSessionSoon();
  $('#btnAll').disabled = S.plan.length === selectable;
  $('#btnNone').disabled = S.selected.size === 0;
  const heldN = S.files.filter((f) => S.holds.has(f.path)).length;
  $('#counts').textContent = `${S.view.length}${S.view.length !== S.files.length ? `/${S.files.length}` : ''} 件 · チェック ${S.selected.size}${S.marked.size ? ` · 範囲選択 ${S.marked.size}` : ''}${heldN ? ` · 除外 ${heldN}` : ''}`;
}

let dragPaths = null; // 一覧からドラッグ中の画像
const cardCache = new Map();
const rowCache = new Map();
let listHead = null;
function toggleBranchOf(path) {
  if (!hasN()) {
    status('枝番は名前に番号 {n} があるときに使えます', 'error');
    return;
  }
  const on = !S.branches.has(path);
  if (on) S.branches.add(path);
  else {
    S.branches.delete(path);
    S.subGroups.delete(path);
    S.subPins.delete(path);
  }
  render();
  const p = S.plan.find((x) => x.src === path);
  if (!on) status('枝番を解除しました');
  else if (p && p.branch) status(`${p.file.name} → ${p.name} (${p.cont ? '既存の番号に追加' : '直前の画像の枝番'})`);
  else status('枝番にしました。選択されると直前の画像の番号の枝番になります');
}
const itemNode = (p) => (S.settings.viewMode === 'list' ? rowCache : cardCache).get(p);

function makeCard(f) {
  const c = el('div', 'card');
  c.dataset.path = f.path;
  c.draggable = true;
  c.innerHTML =
    // 新しい名前 (出力) を上、元の名前を下に
    '<div class="thumb"><img loading="lazy" decoding="async" alt=""></div>' +
    '<div class="foot"><div class="newname"></div>' +
    '<button class="cfbtn" tabindex="-1" hidden></button>' +
    '<button class="brbtn" tabindex="-1" title="枝番にする: 直前の画像の番号に _01, _02… を付ける (B)">枝番</button></div>' +
    '<div class="name"></div>' +
    '<button class="edbtn" tabindex="-1" title="番号・枝番を入力 (N / Shift+B)">番号…</button>' +
    // N / Shift+B / F2 で開く入力欄 (元の名前の行に重ねる)
    '<div class="cedit"><div class="rnew"><input tabindex="-1" spellcheck="false" autocomplete="off" aria-label="新しい名前"></div>' +
    '<label class="rpin"><span>番号</span><input class="num" tabindex="-1" inputmode="numeric" autocomplete="off" spellcheck="false"></label>' +
    '<label class="rbr"><span>枝番</span><input class="num subpin" tabindex="-1" inputmode="numeric" autocomplete="off" spellcheck="false"></label></div>' +
    '<button class="incbtn" tabindex="-1"></button>' +
    '<button class="gpill" tabindex="-1" hidden></button>';
  bindFields(c, f);
  c.querySelector('.edbtn').addEventListener('click', () => focusRowInput(f.path, 'pin'));
  c.querySelector('.gpill').addEventListener('click', (e) => openGroupMenu(e.currentTarget, f.path));
  c.querySelector('.cfbtn').addEventListener('click', () => cycleConflict(f.path));
  c.querySelector('.brbtn').addEventListener('click', () => toggleBranchOf(f.path));
  c.querySelector('.incbtn').addEventListener('click', () => toggleIncluded(f.path));
  return c;
}
// 番号・枝番・新しい名前の入力欄 (一覧の行とサムネイルのカードで共通)
function bindFields(node, f) {
  const onFocus = () => {
    S.focus = f.path;
    renderPreview();
    markFocus();
  };
  const input = node.querySelector('.rnew input');
  input.addEventListener('input', () => {
    const v = input.value;
    if (v === '') S.overrides.delete(f.path);
    else {
      S.overrides.set(f.path, v);
      S.selected.add(f.path);
    }
    render();
  });
  const pinInput = node.querySelector('.rpin input');
  numericInput(pinInput, { min: 0, max: 99999, allowEmpty: true });
  pinInput.addEventListener('input', () => setPin(f.path, pinInput.value));
  const subInput = node.querySelector('.subpin');
  numericInput(subInput, { min: 0, max: 9999, allowEmpty: true });
  subInput.addEventListener('input', () => setSubPin(f.path, subInput.value));
  for (const x of [input, pinInput, subInput]) x.addEventListener('focus', onFocus);
}
function syncFields(node, f, p, held) {
  const pinIn = node.querySelector('.rpin input');
  if (document.activeElement !== pinIn) pinIn.value = S.pins.has(f.path) ? S.pins.get(f.path) : '';
  pinIn.placeholder = p && p.n !== null && !S.pins.has(f.path) ? pad(p.n, S.settings.digits) : '';
  pinIn.classList.toggle('pinned', S.pins.has(f.path));
  const subIn = node.querySelector('.subpin');
  if (document.activeElement !== subIn) subIn.value = S.subPins.has(f.path) ? S.subPins.get(f.path) : '';
  subIn.placeholder = p && p.branch && !S.subPins.has(f.path) ? pad(p.s, S.settings.subDigits) : '';
  subIn.classList.toggle('pinned', S.subPins.has(f.path));
  const input = node.querySelector('.rnew input');
  const custom = S.overrides.has(f.path);
  if (document.activeElement !== input) input.value = custom ? S.overrides.get(f.path) : p ? p.stem : '';
  input.placeholder = held ? '除外' : '—';
  input.className = custom ? 'custom' : 'auto';
  input.classList.toggle('bad', !!p && isBad(p.status));
}
function makeRow(f) {
  const r = el('div', 'row');
  r.dataset.path = f.path;
  r.innerHTML =
    '<div class="rnum"><button class="incbtn" tabindex="-1"></button></div>' +
    '<div class="rthumb" draggable="true"><img loading="lazy" decoding="async" alt=""></div>' +
    '<div class="rname"><div></div><div class="rmeta"><button class="gpill" tabindex="-1" hidden></button><span class="held-tag" hidden>除外</span><span class="m"></span></div></div>' +
    '<div class="rpin"><input class="num" tabindex="-1" inputmode="numeric" autocomplete="off" spellcheck="false" title="この画像の番号を指定 (空欄で自動)"></div>' +
    '<div class="rbr"><button class="brbtn" tabindex="-1" title="枝番にする: 直前の画像の番号に _01, _02… を付ける (B)">枝番</button>' +
    '<input class="num subpin" tabindex="-1" inputmode="numeric" autocomplete="off" spellcheck="false" title="枝番の数値を指定 (Shift+B / 空欄で自動)"></div>' +
    '<div class="rnew"><input tabindex="-1" spellcheck="false" autocomplete="off"><span class="ext"></span><button class="cfbtn" tabindex="-1" hidden></button></div>' +
    '<button class="rreset" tabindex="-1" title="自動の名前に戻す" hidden>↺</button>' +
    '<div class="rmsg" hidden></div>';
  bindFields(r, f);
  r.querySelector('.brbtn').addEventListener('click', () => toggleBranchOf(f.path));
  r.querySelector('.cfbtn').addEventListener('click', () => cycleConflict(f.path));
  r.querySelector('.incbtn').addEventListener('click', () => toggleIncluded(f.path));
  r.querySelector('.gpill').addEventListener('click', (e) => openGroupMenu(e.currentTarget, f.path));
  r.querySelector('.rreset').addEventListener('click', () => {
    S.overrides.delete(f.path);
    render();
  });
  return r;
}

function setImg(node, f) {
  if (node._url !== f.url) {
    node.querySelector('img').src = f.url;
    node._url = f.url;
  }
}

function renderItems() {
  const box = $('#items');
  const list = S.settings.viewMode === 'list';
  box.className = list ? 'list' : 'grid';
  $('#thumbSize').hidden = list; // サムネイルの大きさは一覧表示では使わない
  const planBy = new Map(S.plan.map((p, i) => [p.src, { ...p, i }]));
  const nodes = [];
  if (list) {
    if (!listHead) {
      listHead = el('div', 'lhead');
      const newHead = el('div', '', '新しい名前');
      newHead.append(el('span', 'lhint', ' (入力で個別指定)'));
      listHead.append(el('div', '', '#'), el('div', '', '画像'), el('div', '', '現在の名前'), el('div', '', '番号'), el('div', '', '枝番'), newHead, el('div'));
    }
    nodes.push(listHead);
  }
  for (const f of S.view) {
    const p = planBy.get(f.path);
    const held = S.holds.has(f.path);
    const sel = S.selected.has(f.path);
    let node;
    if (list) {
      node = rowCache.get(f.path) || rowCache.set(f.path, makeRow(f)).get(f.path);
      setImg(node, f);
      node.querySelector('.rname div').textContent = f.name;
      node.querySelector('.rmeta .m').textContent = `${new Date(f.mtimeMs).toLocaleString()} · ${fmtSize(f.size)}`;
      node.querySelector('.rmeta .held-tag').hidden = !held;
      syncFields(node, f, p, held);
      const custom = S.overrides.has(f.path);
      const ext = node.querySelector('.ext');
      ext.textContent = p || custom ? f.ext : '';
      ext.classList.toggle('ow', !!p && p.status === 'overwrite');
      node.querySelector('.rreset').hidden = !custom;
      const msg = node.querySelector('.rmsg');
      msg.hidden = !(p && isBad(p.status));
      msg.textContent = p ? p.message : '';
    } else {
      node = cardCache.get(f.path) || cardCache.set(f.path, makeCard(f)).get(f.path);
      setImg(node, f);
      node.querySelector('.name').textContent = f.name;
      node.title = `${f.name}\n${new Date(f.mtimeMs).toLocaleString()}  ${fmtSize(f.size)}`;
      syncFields(node, f, p, held);
      if (node.classList.contains('editing') && !node.querySelector('.cedit').contains(document.activeElement)) closeCardEdit(node);
      const nn = node.querySelector('.newname');
      nn.textContent = p ? p.name : '';
      nn.classList.toggle('bad', !!p && isBad(p.status));
      nn.classList.toggle('custom', !!p && p.custom);
    }
    node.classList.toggle('selected', sel);
    node.classList.toggle('marked', S.marked.has(f.path));
    node.classList.toggle('held', held);
    const br = S.branches.has(f.path);
    node.classList.toggle('branch', br);
    node.classList.toggle('branch-active', !!p && p.branch);
    node.querySelector('.brbtn').classList.toggle('on', br);
    // チェックの丸 = この画像を処理するか。チェック中は中に処理する順番を出す
    const inc = node.querySelector('.incbtn');
    const on = !held && sel;
    inc.classList.toggle('on', on);
    inc.title = held ? '除外中 (クリックで除外を解除してチェック)' : on ? `${p ? p.seq : ''} 番目に処理 (クリック / Enter でチェックを外す)` : 'チェックすると処理する (Enter で切り替え)';
    const label = held ? '除外' : on ? String(p ? p.seq : '✓') : '';
    renderGroupPill(node.querySelector('.gpill'), f.path, held);
    if (inc.textContent !== label) inc.textContent = label;
    const incState = held ? 'held' : on ? 'on' : 'off';
    if (inc._state !== incState) {
      inc.classList.toggle('heldpill', held);
      if (inc._state && incState !== 'held') {
        inc.classList.remove('pop');
        void inc.offsetWidth; // アニメーションを再生し直す
        inc.classList.add('pop');
      }
      inc._state = incState;
    }
    node.classList.toggle('overwrite', !!p && p.status === 'overwrite');
    const cf = node.querySelector('.cfbtn');
    cf.hidden = !(p && p.conflict);
    if (!cf.hidden) {
      const pol = policyOf(f.path);
      cf.textContent = { stop: '同名あり', overwrite: '上書き', free: '空き番号', insert: '挿入' }[pol];
      cf.dataset.pol = pol;
      cf.classList.toggle('own', S.conflictOv.has(f.path));
      cf.title = `${p.freedFrom || p.name} が既にあります。クリック / O キーで 止める → 上書き → 空き番号 → 挿入 を切り替え`;
    }
    nodes.push(node);
  }
  // 並びが変わったときだけ DOM を入れ替える (入力中のフォーカスを失わないため)
  const cur = box.children;
  const same = cur.length === nodes.length && nodes.every((n, i) => cur[i] === n);
  if (!same) box.replaceChildren(...nodes);
  if (S.settings.viewMode === 'list') fitNewNameColumn(box);
  markFocus();
  for (const k of cardCache.keys()) if (!S.knownPaths.has(k)) cardCache.delete(k);
  for (const k of rowCache.keys()) if (!S.knownPaths.has(k)) rowCache.delete(k);
  $('#empty').hidden = S.view.length > 0;
}
// 一覧が狭いときの「新しい名前」の列幅: いちばん長い名前が収まる幅 (入りきらなければ CSS 側で縮む)
const measureCtx = document.createElement('canvas').getContext('2d');
function fitNewNameColumn(box) {
  const first = box.querySelector('.row .rnew input');
  if (!first) return;
  const cs = getComputedStyle(first);
  measureCtx.font = `600 ${cs.fontSize} ${cs.fontFamily}`;
  let max = 0;
  for (const row of box.querySelectorAll('.row')) {
    const cf = row.querySelector('.cfbtn');
    const w =
      measureCtx.measureText(row.querySelector('.rnew input').value + row.querySelector('.ext').textContent).width +
      (row.classList.contains('branch-active') ? 12 : 0) + // ↳
      (cf.hidden ? 0 : 74) +
      (row.querySelector('.rreset').hidden ? 0 : 26);
    if (w > max) max = w;
  }
  box.style.setProperty('--new-w', `${Math.ceil(max) + 34}px`); // 34: 欄と拡張子の余白
}
function markFocus() {
  for (const n of $('#items').querySelectorAll('.focus')) n.classList.remove('focus');
  if (S.focus) itemNode(S.focus)?.classList.add('focus');
}

// カーソル (点線の枠) の画像。プレビューや N / F2 の対象
function currentFile() {
  return (S.focus && fileByPath(S.focus)) || selectedInOrder()[0] || null;
}
// Enter・除外・枝番・複製・削除・コピー・並べ替えの対象: 範囲選択があればその画像、無ければカーソルの画像
function opTargets() {
  if (S.marked.size) return S.view.filter((f) => S.marked.has(f.path));
  const f = S.focus && fileByPath(S.focus);
  return f ? [f] : [];
}

function renderPreview() {
  const f = currentFile();
  const img = $('#previewImg');
  const info = $('#previewInfo');
  $('#previewEmpty').hidden = !!f;
  img.hidden = !f;
  for (const id of ['#btnClip', '#btnZoom', '#btnShow']) $(id).disabled = !f;
  const targets = opTargets();
  for (const id of ['#btnDup', '#btnTrash', '#btnHold']) $(id).disabled = targets.length === 0;
  const allHeld = targets.length > 0 && targets.every((x) => S.holds.has(x.path));
  $('#btnHold').textContent = allHeld ? '対象に戻す' : '除外';

  $('#btnHold').classList.toggle('on', allHeld);
  $('#btnSubGroup').disabled = !targets.length || !hasN();
  $('#btnSubGroup').classList.toggle('on', sameSubGroup(targets));
  info.replaceChildren();
  if (!f) {
    img.removeAttribute('src');
    return;
  }
  if (img.dataset.url !== f.url) {
    img.dataset.url = f.url;
    img.src = f.url;
  }
  const dim = img.naturalWidth && img.dataset.loaded === f.url ? `${img.naturalWidth}×${img.naturalHeight} · ` : '';
  const extra = S.marked.size > 1 ? ` · 範囲選択 ${S.marked.size} 件` : '';
  info.append(el('b', '', f.name),`${dim}${fmtSize(f.size)} · ${new Date(f.mtimeMs).toLocaleString()}${extra}`);
}

function renderNaming() {
  const grouped = groupsOn();
  $('#counterN').title = grouped ? '開始番号は保存先の直下に置く画像の番号です。振り分け先はそれぞれのフォルダにある番号の続きから振ります' : '';
  const ag = grouped && groupById(S.settings.activeGroup);
  const startN = ag ? groupStart(ag) : num('start');
  $('#counterN').classList.toggle('dim', !hasN());
  $('#btnShift').disabled = !hasN() || !numberDir();
  $('#counterS').classList.toggle('dim', !hasN());
  // 枝番の付き方の例 (名前に {s} が無ければ末尾に付く)
  const ex = $('#subExample');
  if (hasN()) {
    const f = { name: 'capture.png', ext: '', mtimeMs: Date.now() };
    const n = startN;
    ex.replaceChildren('例: ', applyPattern(pattern(), n, null, f), ' → ', el('b', '', applyPattern(pattern(), n, 1, f)));
    ex.title = hasS() ? '「枝番位置」の場所に枝番が入ります' : '名前の末尾に枝番が付きます (途中に入れるには「枝番位置」を置く)';
  } else ex.replaceChildren('名前に番号が無いと使えません');
  // 未選択時だけ次に付く名前の見本を出す (選択中は確認リストに表示される)
  const nn = $('#nextName');
  nn.hidden = S.plan.length > 0;
  if (!nn.hidden) {
    const f = { name: 'capture.png', ext: '.png', mtimeMs: Date.now() };
    nn.replaceChildren('次の名前: ', el('b', '', applyPattern(pattern(), startN, null, f) + f.ext));
  }
}

function renderPlan() {
  const mode = S.settings.mode;
  $('#btnReview').hidden = S.settings.viewMode === 'list' || !S.plan.length;
  const msg = $('#planMsg');
  const btn = $('#btnExec');
  const count = S.plan.filter((p) => p.status !== 'same').length;
  btn.replaceChildren(`${MODE_LABEL[mode]}${count ? ` ${count} 件` : ''}`, el('kbd', '', 'Ctrl+Enter'));
  btn.disabled = !S.planOk || S.busy;
  const heldN = S.view.filter((f) => S.holds.has(f.path)).length;
  const heldNote = heldN ? ` · 除外 ${heldN} 件` : '';
  const ow = S.plan.filter((p) => p.status === 'overwrite').length;
  const fr = S.plan.filter((p) => p.status === 'free').length;
  const owNote = (ow ? ` · ${ow} 件は上書き` : '') + (fr ? ` · ${fr} 件は空き番号で保存` : '') + shiftNote();
  msg.className = ow || S.shifts.length ? 'warn' : '';
  msg.title = '';
  if (!S.plan.length) msg.textContent = 'チェックした画像がありません (全選択: Ctrl+A)';
  else if (mode !== 'rename' && !S.settings.destDir) {
    msg.textContent = '保存先フォルダを選択してください';
    msg.className = 'bad';
  } else if (S.plan.some((p) => isBad(p.status))) {
    const bad = S.plan.filter((p) => isBad(p.status));
    msg.textContent = `${bad.length} 件に問題: ${bad[0].name} — ${bad[0].message}`;
    if (bad.some((p) => p.status === 'exists')) msg.textContent += ' (O キーで扱いを変更)';
    if (S.autoCount > 1 && !hasN()) msg.textContent += ' (複数ファイルには番号 {n} を入れてください)';
    else if (bad.some((p) => p.status === 'exists')) msg.title = '「同名ファイル」の扱いを変えるか、画像の「同名」ボタン / O キーで個別に指定';
    msg.className = 'bad';
  } else if (S.plan.every((p) => p.status === 'same')) msg.textContent = '名前に変更がありません';
  else {
    const n = S.plan.filter((p) => p.status !== 'same').length;
    let names = n === 1 ? S.plan.find((p) => p.status !== 'same').name : `${n} 件`;
    if (S.nRange && S.autoCount > 1) {
      const d = S.settings.digits;
      const [a, b] = S.nRange;
      const br = S.plan.filter((p) => p.branch).length;
      names += ` (番号 ${pad(a, d)}${a !== b ? `〜${pad(b, d)}` : ''}${br ? ` · 枝番 ${br} 件` : ''})`;
    }
    if (groupsOn()) {
      // 例: TC-011 7 件 (008〜014) · TC-012 6 件 (015〜020) を移動します
      const d = S.settings.digits;
      const part = (label, ps) => {
        if (!ps.length) return null;
        const gn = ps.filter((p) => p.n !== null).map((p) => p.n);
        const range = gn.length ? ` (${pad(Math.min(...gn), d)}${Math.min(...gn) !== Math.max(...gn) ? `〜${pad(Math.max(...gn), d)}` : ''})` : '';
        return `${label} ${ps.length} 件${range}`;
      };
      const live = S.plan.filter((p) => p.status !== 'same');
      const parts = [part('直下', live.filter((p) => !p.group)), ...groups().map((g) => part(g.name, live.filter((p) => p.group === g.id)))].filter(Boolean);
      msg.textContent = `${parts.join(' · ')} を${MODE_LABEL[mode]}します` + owNote + heldNote;
    } else
      msg.textContent = (mode === 'rename' ? `${names} に名前を変更します` : `${names} を「${basename(S.settings.destDir)}」へ${MODE_LABEL[mode]}します`) + owNote + heldNote;
  }
  // 実行バーでは 2 行で切れるので、全文はマウスを乗せて見られるように
  if (!msg.title) msg.title = msg.textContent;
}

// 例: 保存先の 3 件の番号をずらします (003→005 から)
function shiftNote() {
  if (!S.shifts.length) return '';
  const first = S.shifts.reduce((a, b) => (b.n < a.n ? b : a));
  const d = S.settings.digits;
  return ` · 保存先の ${S.shifts.length} 件の番号をずらします (${pad(first.n, d)}→${pad(first.to, d)} 以降)`;
}

let planSeq = 0;
async function checkPlan() {
  const seq = ++planSeq;
  const mode = S.settings.mode;
  if (!S.plan.length || (mode !== 'rename' && !S.settings.destDir)) {
    S.planOk = false;
    renderPlan();
    return;
  }
  if (S.shiftWaiting) return void (S.planOk = false); // 保存先を読み込んだら描画し直して判定する
  let res;
  try {
    res = await api.check(S.plan.map(toIo), mode, { shift: S.shifts });
    // 「空き番号」の画像は、空いている枝番の名前に置き換える
    const taken = [...S.plan.map((p) => p.name), ...S.shifts.map((x) => x.dstName)];
    for (let i = 0; i < res.length; i++) {
      const p = S.plan[i];
      if (res[i].status !== 'exists' || policyOf(p.src) !== 'free') continue;
      const name = await api.freeName(p.dstDir, p.stem, p.file.ext, S.settings.subSep ?? '_', S.settings.subDigits, taken);
      if (seq !== planSeq) return;
      if (!name) continue;
      taken.push(name);
      p.freedFrom = p.name;
      p.name = name;
      p.stem = name.slice(0, name.length - p.file.ext.length);
      res[i] = { ...res[i], status: 'free', message: `同名があるため ${name} で保存` };
    }
  } catch {
    return;
  }
  if (seq !== planSeq) return;
  res = res.map((r, i) =>
    S.plan[i].mixed ? { ...r, status: 'mixed', message: '挿入でずれる番号です。先に挿入だけを実行してください' } : r
  );
  res.forEach((r, i) => {
    S.plan[i].status = r.status;
    S.plan[i].message = r.message;
    S.plan[i].conflict = ['exists', 'overwrite', 'free'].includes(r.status) || S.plan[i].inserted;
  });
  S.planOk = res.every((r) => runnable(r.status) || r.status === 'same') && res.some((r) => runnable(r.status));
  renderPlan();
  renderItems();
}

// 保存先の既存ファイルから続きの番号を求める (枝番付きのファイルも数える)
async function refreshNextNumber() {
  S.groupNext.clear(); // 振り分け先の続きは次の描画で読み直す
  if (!S.settings.autoNext || !hasN() || !numberDir()) return groupsOn() ? render() : undefined;
  const max = await api.maxNumber(numberDir(), patternWithS());
  const next = max === null ? 1 : max + 1;
  clearDirCache();
  if (next !== num('start')) setCounters({ start: next });
  render();
}
const refreshNextNumberSoon = debounce(refreshNextNumber, 250);

// 元フォルダと保存先を読み直す (エクスプローラーで保存先のファイルを消した・追加したときなど)
// 続きの番号・枝番・同名ファイルの判定が保存先の今の中身で計算し直される
async function reloadAll({ detectNew = false } = {}) {
  clearDirCache();
  await loadDir({ detectNew });
  await refreshNextNumber();
}
const reloadOnFocus = debounce(() => reloadAll({ detectNew: true }), 150);

// ---------- 操作 ----------
async function execute() {
  if (S.busy) return;
  await checkPlan();
  if (!S.planOk) {
    status($('#planMsg').textContent || '実行できません', 'error');
    return;
  }
  const mode = S.settings.mode;
  const plan = S.plan.filter((p) => runnable(p.status));
  const shift = S.shifts;
  // 自動で新しく使った番号 (まとめて枝番の番号も含む) の最大値 → 次の開始番号
  const autoNs = S.plan.filter((p) => p.autoN && !p.group).map((p) => p.n); // 直下の分だけ
  const autoMax = autoNs.length ? Math.max(...autoNs) : null;
  const before = { start: num('start'), branches: [...S.branches], subGroups: [...S.subGroups], pins: [...S.pins], subPins: [...S.subPins], groupOf: [...S.groupOf], conflict: S.settings.conflict, conflictOv: [...S.conflictOv] };
  // 移動後のカーソル: 処理した画像の後ろにある残りの画像
  const done0 = new Set(plan.map((p) => p.src));
  const lastIdx = Math.max(-1, ...S.view.map((f, i) => (done0.has(f.path) ? i : -1)));
  const nextPath = (S.view.slice(lastIdx + 1).find((f) => !done0.has(f.path)) || S.view.find((f) => !done0.has(f.path)))?.path ?? null;

  S.busy = true;
  renderPlan();
  let res;
  try {
    res = await api.execute(plan.map(toIo), mode, { shift });
  } catch (e) {
    res = { ok: false, error: e.message, done: [] };
  }
  S.busy = false;

  if (!res.ok) {
    status(`失敗しました: ${res.error}`, 'error');
    await loadDir();
    return;
  }
  const n = res.done.length;
  remapPaths(res.shift);
  res.done.forEach((d) => {
    S.ownOutputs.add(d.dst);
    S.overrides.delete(d.src);
  });
  rememberPattern(pattern());
  if (mode !== 'rename') rememberDest(S.settings.destDir);

  if (mode === 'rename') {
    const map = new Map(res.done.map((d) => [d.src, d.dst]));
    S.selected = new Set([...S.selected].map((p) => map.get(p) || p));
    S.manualOrder = S.manualOrder.map((p) => map.get(p) || p);
    S.groupOf = new Map([...S.groupOf].map(([p, g]) => [map.get(p) || p, g]));
    S.focus = map.get(S.focus) || S.focus;
    S.anchor = map.get(S.anchor) || S.anchor;
  } else if (mode === 'move') {
    S.focus = S.anchor = nextPath;
  }

  S.counterStack.push(before);
  const insertDone = S.settings.conflict === 'insert';
  if (insertDone) setConflict(S.settings.conflictBack || 'stop');
  res.done.forEach((d) => {
    S.branches.delete(d.src);
    S.subGroups.delete(d.src);
    S.pins.delete(d.src);
    S.subPins.delete(d.src);
    S.conflictOv.delete(d.src);
  });
  // 自動で使った最大の番号の次へ (自動採番なら保存先から再計算される)
  if (hasN() && autoMax !== null) setCounters({ start: Math.max(num('start'), autoMax + 1) });
  clearDirCache();
  await loadDir();
  await refreshNextNumber();
  const where = mode === 'rename' ? '' : groupsOn() ? ` → ${[...new Set(plan.map((p) => groupById(p.group)?.name || '直下'))].join(' / ')}` : ` → ${S.settings.destDir}`;
  const ow = res.done.filter((d) => d.backup).length;
  status(`${n} 件を${MODE_LABEL[mode]}しました${ow ? ` (上書き ${ow} 件)` : ''}${res.shift?.length ? ` (保存先の ${res.shift.length} 件をずらしました)` : ''}${where}${insertDone ? `  「同名ファイル」は「${CONFLICT_LABEL[policyOf()]}」に戻しました` : ''}  (Ctrl+Z で元に戻せます)`, 'ok');
  scrollToFocus();
  if (!document.activeElement?.matches('input')) $('#items').focus();
}

// 開始番号: 自動 (保存先の続き) / 手動 の切り替え
function setAutoStart(auto) {
  if (S.settings.autoNext === auto) return;
  save({ autoNext: auto });
  renderAutoStart();
  if (auto) {
    refreshNextNumber();
    status('開始番号を自動 (保存先の続き) に戻しました');
  } else status('開始番号を手動で指定しました (「↺ 自動」で保存先の続きに戻す)');
}
function renderAutoStart() {
  const b = $('#btnAutoStart');
  const auto = !!S.settings.autoNext;
  b.textContent = auto ? '自動' : '↺ 自動';
  b.classList.toggle('manual', !auto);
  b.disabled = auto;
  b.title = auto ? '保存先にある番号の続きが自動で入ります (数字を入れると手動)' : '保存先にある番号の続きに戻す';
}

function setCounters(c) {
  save(c);
  $('#start').value = S.settings.start;
}

// 選択範囲の後ろ (無ければ前) にある条件を満たすファイル
function neighborAfter(idxs, ok = () => true) {
  if (!idxs.length) return null;
  const hi = Math.max(...idxs);
  const lo = Math.min(...idxs);
  const after = S.view.slice(hi + 1).find((f) => !S.selected.has(f.path) && ok(f));
  const before = S.view
    .slice(0, lo)
    .reverse()
    .find((f) => !S.selected.has(f.path) && ok(f));
  return (after || before)?.path ?? null;
}

// 番号をずらして名前が変わった画像の、チェック・除外・番号の指定などを新しい名前へ引き継ぐ
// (保存先を元フォルダとして開いているときだけ関係する)
function remapPaths(done) {
  if (!done?.length) return;
  const map = new Map(done.map((d) => [d.src, d.dst]));
  const to = (p) => map.get(p) || p;
  for (const d of done) S.ownOutputs.add(d.dst);
  for (const k of ['selected', 'marked', 'holds', 'branches']) S[k] = new Set([...S[k]].map(to));
  for (const k of ['pins', 'subPins', 'subGroups', 'overrides', 'conflictOv', 'groupOf']) S[k] = new Map([...S[k]].map(([p, v]) => [to(p), v]));
  S.manualOrder = S.manualOrder.map(to);
  S.focus = to(S.focus);
  S.anchor = to(S.anchor);
  save({ holds: [...S.holds] });
}

// ---------- 番号をずらす (保存済みのファイルだけ。画像は追加しない) ----------
const shift = { list: [], rows: [], from: null, by: 1, ops: null };
let shiftSeq = 0;
function openShift() {
  if (!hasN()) return status('番号をずらすには名前に番号 {n} が必要です', 'error');
  if (!numberDir()) return status('保存先フォルダを選択してください', 'error');
  const sel = $('#shiftDir');
  const dirs = [[numberDir(), basename(numberDir())]];
  if (groupsOn()) for (const g of groups()) dirs.push([groupDir(g), `${basename(numberDir())} / ${g.name}`]);
  sel.replaceChildren(
    ...dirs.map(([dir, label]) => {
      const o = el('option', '', label);
      o.value = dir;
      return o;
    })
  );
  const ag = groupsOn() && groupById(S.settings.activeGroup);
  sel.value = ag ? groupDir(ag) : numberDir();
  shift.by = 1;
  $('#shift').hidden = false;
  loadShift();
  $('#shiftFrom').focus();
}
const closeShift = () => {
  $('#shift').hidden = true;
  $('#items').focus();
};
// フォルダの画像を読み込んで並べる (開いたとき・フォルダを変えたとき)
async function loadShift() {
  const seq = ++shiftSeq;
  Object.assign(shift, { list: [], rows: [], from: null, ops: null });
  $('#shiftList').replaceChildren();
  $('#btnShiftRun').disabled = true;
  const { digits, subDigits, subSep } = S.settings;
  const list = await api.numbered($('#shiftDir').value, patternWithS(), { digits, subDigits, subSep: subSep ?? '_', urls: true });
  if (seq !== shiftSeq) return;
  shift.list = list.sort((a, b) => a.n - b.n || a.name.localeCompare(b.name));
  shift.rows = shift.list.map((x) => {
    const r = el('button', 'srow');
    r.title = 'ここから後ろをずらす';
    const img = el('img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = x.url;
    const nums = el('span', 'snums');
    nums.append(el('span', 'sold', numberLabel(x.name, x.spans[0][0])), el('span', 'sarrow'), el('span', 'snew'));
    const text = el('span', 'stext');
    text.append(nums, el('span', 'sname', x.name));
    r.append(img, text);
    r.onclick = () => {
      shift.from = x.n;
      $('#shiftFrom').value = x.n;
      renderShift();
    };
    return r;
  });
  renderShift();
}
// 名前の中の番号 (枝番があれば枝番まで)。長い名前でも番号だけは必ず見えるようにする
const numberLabel = (name, at) => /^\d+(?:[_\-.]\d+)?/.exec(name.slice(at))[0];
function renderShift() {
  const { list, rows, from, by } = shift;
  const d = S.settings.digits;
  if (document.activeElement !== $('#shiftFrom')) $('#shiftFrom').value = from ?? '';
  if (document.activeElement !== $('#shiftBy')) $('#shiftBy').value = by > 0 ? `+${by}` : String(by).replace('-', '−');
  const { map, error, blocker } = from === null ? { map: new Map() } : rangeShift(list.map((x) => x.n), from, by);
  shift.ops = map.size ? shiftOps($('#shiftDir').value, list, map) : null;
  const nodes = [];
  let split = false;
  list.forEach((x, i) => {
    const r = rows[i];
    const target = from !== null && x.n >= from;
    if (target && !split) {
      split = true;
      nodes.push(el('div', `ssplit${error ? ' bad' : ''}`, 'ここから後ろをずらす'));
    }
    r.classList.toggle('target', target);
    r.classList.toggle('dimmed', from !== null && !target);
    const moved = map.has(x.n);
    const name = moved ? renumber(x, map.get(x.n)) : x.name;
    r.querySelector('.sarrow').textContent = moved ? '→' : '';
    r.querySelector('.snew').textContent = moved ? numberLabel(name, x.spans[0][0]) : '';
    r.querySelector('.sname').textContent = name; // 変更後の名前
    nodes.push(r);
  });
  const box = $('#shiftList');
  const top = box.scrollTop;
  const had = document.activeElement;
  box.replaceChildren(...nodes);
  box.scrollTop = top;
  if (box.contains(had)) had.focus({ preventScroll: true }); // 並べ直しで外れたフォーカスを戻す

  const note = $('#shiftNote');
  note.classList.toggle('bad', !!error);
  if (!list.length) note.textContent = `「${pattern()}」に合う画像がありません`;
  else if (from === null) note.textContent = 'ずらし始める画像をクリックするか、番号を入れてください';
  else if (error === 'blocked') note.textContent = `前にある ${pad(blocker, d)} とぶつかるため、${by} にはできません`.replace('-', '−');
  else if (error === 'negative') note.textContent = '番号が 0 より小さくなります';
  else if (!map.size) note.textContent = by ? 'その番号以降の画像はありません' : 'ずらす数を − / ＋ で決めてください';
  else note.textContent = `${pad(Math.min(...map.keys()), d)} 以降の ${shift.ops.length} 件を${by > 0 ? '後ろ' : '前'}へ ${Math.abs(by)} つずらします`;
  const btn = $('#btnShiftRun');
  btn.textContent = shift.ops ? `${shift.ops.length} 件をずらす` : 'ずらす';
  btn.disabled = !shift.ops;
}
function stepShift(delta) {
  shift.by = Math.max(-9999, Math.min(9999, shift.by + delta || delta)); // 0 は飛ばす
  $('#shiftBy').blur();
  renderShift();
}
async function runShift() {
  if (!shift.ops || S.busy) return;
  const todo = shift.ops;
  shift.ops = null;
  $('#btnShiftRun').disabled = true;
  S.busy = true;
  let res;
  try {
    res = await api.shift(todo);
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  S.busy = false;
  if (!res.ok) {
    await loadShift();
    $('#shiftNote').textContent = `ずらせませんでした: ${res.error}`;
    $('#shiftNote').classList.add('bad');
    return;
  }
  remapPaths(res.done);
  closeShift();
  clearDirCache();
  await loadDir();
  await refreshNextNumber();
  status(`${res.done.length} 件の番号をずらしました (Ctrl+Z で元に戻せます)`, 'ok');
}
function bindShift() {
  $('#btnShift').onclick = openShift;
  $('#btnShiftCancel').onclick = closeShift;
  $('#btnShiftRun').onclick = runShift;
  $('#shift').addEventListener('mousedown', (e) => {
    if (e.target === $('#shift')) closeShift();
  });
  numericInput($('#shiftFrom'), { allowEmpty: true });
  $('#shiftFrom').addEventListener('input', () => {
    const v = $('#shiftFrom').value;
    shift.from = v === '' ? null : Number(v);
    renderShift();
    $('#shiftList .ssplit')?.scrollIntoView({ block: 'center' });
  });
  // ずらす数: +2 / -1 のように符号付きで入れられる
  const by = $('#shiftBy');
  by.addEventListener('focus', () => by.select());
  by.addEventListener('input', () => {
    const v = by.value.normalize('NFKC').replace(/[−ー‐–]/g, '-').replace(/[^\d+-]/g, '');
    shift.by = Math.max(-9999, Math.min(9999, parseInt(v, 10) || 0));
    renderShift();
  });
  by.addEventListener('blur', () => renderShift());
  by.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    stepShift(e.key === 'ArrowUp' ? 1 : -1);
    by.focus();
  });
  $('#shiftMinus').onclick = () => stepShift(-1);
  $('#shiftPlus').onclick = () => stepShift(1);
  $('#shiftDir').onchange = loadShift;
}

async function undo() {
  const res = await api.undo();
  if (!res.ok) {
    status(res.error, 'error');
    return;
  }
  const reversed = (list = []) => list.map((d) => ({ src: d.dst, dst: d.src }));
  if (res.kind === 'shift') remapPaths(reversed(res.done));
  else if (res.mode !== 'copy') {
    res.done.forEach((d) => S.ownOutputs.add(d.src));
    const back = res.done.map((d) => d.src);
    for (const p of back) S.selected.add(p);
    S.focus = S.anchor = back[back.length - 1];
    const map = new Map(res.done.map((d) => [d.dst, d.src]));
    S.manualOrder = S.manualOrder.map((p) => map.get(p) || p);
  }
  if (res.shift) remapPaths(reversed(res.shift));
  if (res.kind === 'exec') {
    const c = S.counterStack.pop();
    if (c) {
      setCounters({ start: c.start });
      S.branches = new Set(c.branches);
      S.subGroups = new Map(c.subGroups || []);
      S.pins = new Map(c.pins);
      S.subPins = new Map(c.subPins || []);
      if (c.conflict === 'insert') setConflict('insert'); // 挿入をやり直せるように
      for (const [p, v] of c.conflictOv || []) S.conflictOv.set(p, v);
      for (const [p, g] of c.groupOf || []) if (groupById(g)) S.groupOf.set(p, g);
    }
  }
  clearDirCache();
  await loadDir();
  await refreshNextNumber();
  status(`${res.count} 件の${res.kind === 'dup' ? '複製' : res.kind === 'shift' ? '番号ずらし' : MODE_LABEL[res.mode]}を元に戻しました${res.restored ? ` (上書き前のファイル ${res.restored} 件を復元)` : ''}`, 'ok');
}

async function duplicate() {
  const paths = opTargets().map((f) => f.path);
  if (!paths.length) return;
  const res = await api.duplicate(paths);
  res.done.forEach((d) => S.ownOutputs.add(d.dst));
  if (res.done.length) {
    for (const d of res.done) S.selected.add(d.dst);
    S.focus = S.anchor = res.done[res.done.length - 1].dst;
    if (S.settings.sort === 'manual') {
      for (const d of res.done) {
        const order = S.manualOrder.filter((p) => p !== d.dst);
        order.splice(order.indexOf(d.src) + 1, 0, d.dst);
        S.manualOrder = order;
      }
    }
  }
  await loadDir();
  if (res.ok) status(`${res.done.length} 件を複製しました`, 'ok');
  else status(`複製に失敗しました: ${res.error}`, 'error');
}

async function trash() {
  const sel = opTargets();
  if (!sel.length) return status('削除する画像にカーソルを合わせてください (矢印キー / クリック)', 'error');
  const idxs = sel.map((f) => S.view.indexOf(f));
  const res = await api.trash(sel.map((f) => f.path));
  if (res.cancelled) return;
  for (const f of sel) {
    S.selected.delete(f.path);
    S.marked.delete(f.path);
  }
  const after = S.view.slice(Math.max(...idxs) + 1).find((f) => !sel.includes(f));
  const before = S.view.slice(0, Math.min(...idxs)).reverse().find((f) => !sel.includes(f));
  S.focus = S.anchor = (after || before)?.path ?? null;
  await loadDir();
  if (res.ok) status(`${res.count} 件をごみ箱へ移動しました`, 'ok');
  else status(`削除に失敗しました: ${res.error}`, 'error');
}

function toggleHold() {
  const t = opTargets();
  if (t.length) toggleHoldOf(t.map((f) => f.path));
}
// ✓ のクリック / Enter: チェック (= 処理する) の切り替え
function toggleIncluded(path) {
  if (S.holds.has(path)) {
    // 除外中の画像はチェックすると除外も解除する
    S.holds.delete(path);
    save({ holds: [...S.holds] });
    S.selected.add(path);
  } else if (S.selected.has(path)) S.selected.delete(path);
  else S.selected.add(path);
  S.focus = S.anchor = path;
  computeView();
  render();
}
function toggleTarget() {
  const t = opTargets();
  if (!t.length) return;
  if (t.length === 1) return toggleIncluded(t[0].path);
  const allOn = t.every((f) => S.selected.has(f.path) && !S.holds.has(f.path));
  let unheld = false;
  for (const f of t) {
    if (allOn) S.selected.delete(f.path);
    else {
      S.selected.add(f.path);
      if (S.holds.delete(f.path)) unheld = true;
    }
  }
  if (unheld) save({ holds: [...S.holds] });
  status(allOn ? `${t.length} 件のチェックを外しました` : `${t.length} 件をチェックしました`);
  computeView();
  render();
}
function markAll() {
  S.marked = new Set(S.view.map((f) => f.path));
  render();
}
function clearMarks() {
  if (!S.marked.size) return;
  S.marked = new Set();
  render();
}
function selectAll() {
  S.selected = new Set(S.view.filter((f) => !S.holds.has(f.path)).map((f) => f.path));
  render();
}
function selectNone() {
  S.selected = new Set();
  render();
}

// 除外 (処理しない) の切り替え
function toggleHoldOf(paths, advance = false) {
  const release = paths.every((p) => S.holds.has(p));
  for (const p of paths) {
    if (release) {
      S.holds.delete(p);
      S.selected.add(p); // 除外を解除したらチェックも戻す
    } else {
      S.holds.add(p);
      S.selected.delete(p);
    }
  }
  save({ holds: [...S.holds] });
  status(release ? `${paths.length} 件を対象に戻しました` : `${paths.length} 件を除外しました (処理しません / H で戻す)`);
  computeView();
  render();
  scrollToFocus();
}

function setSubPin(path, v) {
  if (v === '' || v == null) S.subPins.delete(path);
  else {
    S.subPins.set(path, Number(v));
    S.branches.add(path); // 枝番の数値を入れたら枝番にする
  }
  render();
}

function setPin(path, v) {
  if (v === '' || v == null) S.pins.delete(path);
  else S.pins.set(path, Number(v));
  render();
}

// B キー: フォーカス中の画像の枝番を切り替え
function toggleBranch() {
  const t = opTargets();
  if (t.length === 1) return toggleBranchOf(t[0].path);
  if (!t.length || !hasN()) return;
  const on = !t.every((f) => S.branches.has(f.path));
  for (const f of t) {
    if (on) S.branches.add(f.path);
    else {
      S.branches.delete(f.path);
      S.subGroups.delete(f.path);
      S.subPins.delete(f.path);
    }
  }
  render();
  status(on ? `${t.length} 件を枝番にしました` : `${t.length} 件の枝番を解除しました`);
}

// G キー: 対象の画像をまとめて、新しい番号の枝番 (_01 から) にする。もう一度押すと解除
const sameSubGroup = (t) => {
  const g = t.length ? S.subGroups.get(t[0].path) : undefined;
  return g !== undefined && t.every((f) => S.subGroups.get(f.path) === g);
};
function toggleSubGroup() {
  const t = opTargets();
  if (!t.length) return;
  if (!hasN()) return status('枝番は名前に番号 {n} があるときに使えます', 'error');
  const off = sameSubGroup(t);
  const id = Math.max(0, ...S.subGroups.values()) + 1;
  if (!off) {
    // 番号を入れてから G を押したときは、その番号を組の番号にする (先頭の画像に付ける)
    const pinned = t.find((f) => S.pins.has(f.path));
    const pin = pinned && S.pins.get(pinned.path);
    for (const f of t) S.pins.delete(f.path);
    if (pinned) S.pins.set(t[0].path, pin);
  }
  for (const { path } of t) {
    S.subPins.delete(path);
    if (off) {
      S.subGroups.delete(path);
      S.branches.delete(path);
    } else {
      S.subGroups.set(path, id);
      S.branches.add(path);
    }
  }
  render();
  if (off) return status(`${t.length} 件の枝番を解除しました`);
  const names = S.plan.filter((p) => S.subGroups.get(p.src) === id && !p.custom).map((p) => p.name);
  status(`${t.length} 件を新しい番号の枝番にしました${names.length ? ` (${names[0]}${names.length > 1 ? ` 〜 ${names[names.length - 1]}` : ''})` : ''}`);
}

// Ctrl+矢印: カーソルの画像 (または選択中の画像) を並べ替える (並び順は「手動」に)
function moveItems(delta) {
  const items = opTargets().map((f) => f.path);
  if (!items.length) return;
  if (S.settings.sort !== 'manual') {
    S.manualOrder = S.allSorted.map((f) => f.path);
    save({ sort: 'manual' });
    syncSort();
  }
  const set = new Set(items);
  // 表示中の並び (絞り込み後) の中で動かし、隠れている画像の位置は保つ
  const vis = S.view.map((f) => f.path);
  const steps = Math.abs(delta);
  const dir = Math.sign(delta);
  for (let k = 0; k < steps; k++) {
    const idx = dir < 0 ? [...vis.keys()] : [...vis.keys()].reverse();
    for (const i of idx) {
      const j = i + dir;
      if (!set.has(vis[i]) || j < 0 || j >= vis.length || set.has(vis[j])) continue;
      [vis[i], vis[j]] = [vis[j], vis[i]];
    }
  }
  const visSet = new Set(vis);
  let vi = 0;
  S.manualOrder = (S.manualOrder.length ? S.manualOrder : S.allSorted.map((f) => f.path)).map((p) => (visSet.has(p) ? vis[vi++] : p));
  computeView();
  render();
  scrollToFocus();
}

function rememberPattern(p) {
  if (!p) return;
  save({ patternHistory: [p, ...S.settings.patternHistory.filter((x) => x !== p)].slice(0, 20) });
  renderPatternHistory();
}
function rememberDest(d) {
  if (!d) return;
  save({ recentDests: [d, ...S.settings.recentDests.filter((x) => x !== d)].slice(0, 15) });
  renderRecentDests();
}

// ---------- 選択 ----------
function selectOnly(p) {
  S.selected = new Set(p ? [p] : []);
  S.focus = S.anchor = p || null;
}
// 範囲選択 (from〜to)。additive なら既存の範囲選択に足す
function selectRange(from, to, additive) {
  const paths = S.view.map((f) => f.path);
  let a = paths.indexOf(from);
  const b = paths.indexOf(to);
  if (a < 0) a = b;
  const [lo, hi] = a < b ? [a, b] : [b, a];
  if (!additive) S.marked = new Set();
  for (let i = lo; i <= hi; i++) S.marked.add(paths[i]);
  S.focus = to;
}
function scrollToFocus() {
  if (S.focus) itemNode(S.focus)?.scrollIntoView({ block: 'nearest' });
}
function gridColumns() {
  if (S.settings.viewMode === 'list') return 1;
  const cards = $('#items').querySelectorAll('.card');
  if (cards.length < 2) return 1;
  const top = cards[0].offsetTop;
  let n = 0;
  while (n < cards.length && cards[n].offsetTop === top) n++;
  return n;
}
function moveFocus(delta, extend) {
  if (!S.view.length) return;
  const paths = S.view.map((f) => f.path);
  let i = paths.indexOf(S.focus);
  i = i < 0 ? 0 : Math.min(paths.length - 1, Math.max(0, i + delta));
  const p = paths[i];
  if (extend) {
    if (!S.anchor) S.anchor = S.focus || p;
    selectRange(S.anchor, p, false);
  } else {
    S.marked = new Set();
    S.focus = S.anchor = p;
  }
  render();
  scrollToFocus();
}
function closeCardEdit(card) {
  card.classList.remove('editing', 'editname');
  card.draggable = true;
}
function focusRowInput(p, col = 'name') {
  const node = itemNode(p);
  const input = node?.querySelector(col === 'pin' ? '.rpin input' : col === 'sub' ? '.subpin' : '.rnew input');
  if (!input) return;
  if (node.classList.contains('card')) {
    node.classList.add('editing');
    node.classList.toggle('editname', col === 'name');
    node.draggable = false; // 欄の中で文字を選べるように
  }
  input.focus();
  input.select();
  node.scrollIntoView({ block: 'nearest' });
}

// 番号・枝番の欄 (数字だけ) にいるまま使えるキー: N 番号へ / Shift+B 枝番へ / B 枝番の切り替え / G 新番号で枝番
// ime: 日本語入力がオンのまま押された (key では文字が分からないので、キーの位置 code で見る)
function numFieldKey(e, input, path, col, ime = false) {
  const k = ime ? e.code.replace(/^Key/, '').toLowerCase() : e.key.toLowerCase();
  // ? はキーの位置が配列で違う (日本語配列・US 配列とも Shift + Slash)
  if (k === '?' || k === '？' || (ime && e.shiftKey && e.code === 'Slash')) {
    e.preventDefault();
    input.blur();
    openHelp(true);
    return true;
  }
  if (!['n', 'b', 'g'].includes(k)) return false;
  e.preventDefault();
  if (e.repeat) return true;
  const shift = e.shiftKey;
  if (ime) {
    // 押した文字が変換中の文字として欄に入らないよう、いったん欄を抜けてから行う
    input.blur();
    setTimeout(() => {
      focusRowInput(path, col);
      runNumFieldKey(k, shift, input, path, col);
    }, 60);
  } else runNumFieldKey(k, shift, input, path, col);
  return true;
}
function runNumFieldKey(k, shift, input, path, col) {
  if (k === 'n') focusRowInput(path, 'pin');
  else if (k === 'b' && shift) focusRowInput(path, 'sub');
  else {
    // 範囲選択の外の行で打っているときは、その行だけを対象にする
    if (S.marked.size && !S.marked.has(path)) S.marked = new Set();
    S.focus = path;
    if (k === 'b') toggleBranch();
    else toggleSubGroup();
    // 入力中の欄は render で書き換えないので、指定が消えた・移ったときはここで合わせる
    const pins = col === 'pin' ? S.pins : S.subPins;
    input.value = pins.has(path) ? pins.get(path) : '';
    input.select();
  }
}

// ---------- ビューア ----------
function openViewer(p) {
  const f = fileByPath(p || currentFile()?.path);
  if (!f) return;
  S.viewerPath = f.path;
  $('#viewer').hidden = false;
  $('#viewer').classList.remove('actual');
  updateViewer();
}
function updateViewer() {
  const f = fileByPath(S.viewerPath);
  if (!f) return closeViewer();
  $('#viewerImg').src = f.url;
  const i = S.view.findIndex((x) => x.path === f.path);
  $('#viewerBar').textContent = `${f.name}   ${i + 1} / ${S.view.length}   ·   ← → 前後   ·   クリックで等倍   ·   Esc 閉じる`;
}
function viewerStep(d) {
  const i = S.view.findIndex((x) => x.path === S.viewerPath);
  const n = S.view[Math.min(S.view.length - 1, Math.max(0, i + d))];
  if (!n) return;
  S.viewerPath = n.path;
  S.focus = S.anchor = n.path;
  render();
  updateViewer();
}
function closeViewer() {
  $('#viewer').hidden = true;
  scrollToFocus();
}

// ---------- フォルダ指定 ----------
async function setSrcDir(dir) {
  if (!dir) return;
  save({ srcDir: dir });
  selectOnly(null);
  S.manualOrder = [];
  S.overrides.clear();
  S.knownDir = null;
  renderPaths();
  await api.watch(dir);
  await loadDir();
  if (S.settings.mode === 'rename') refreshNextNumber();
}
async function setDestDir(dir) {
  if (!dir) return;
  save({ destDir: dir, autoNext: true });
  renderAutoStart();
  renderPaths();
  render();
  await refreshNextNumber();
}
// 元フォルダと保存先を入れ替える (移動した後に、移動先のファイルを直したいとき)
async function swapDirs() {
  const { srcDir, destDir } = S.settings;
  if (!destDir) return;
  save({ destDir: srcDir });
  await setSrcDir(destDir);
  renderPaths();
  status('元フォルダと保存先を入れ替えました (名前だけ直すなら「名前変更のみ」)');
}

function renderPaths() {
  document.title = S.settings.srcDir ? `${basename(S.settings.srcDir)} — FileShift` : 'FileShift';
  const { srcDir, destDir, mode } = S.settings;
  // フォルダ名を大きく、親のパスを小さく
  const chip = (node, dir, empty, tip) => {
    node.replaceChildren(el('b', '', dir ? basename(dir) || dir : empty), el('small', '', dir ? dirOf(dir) || dir : tip));
    node.title = dir ? `${dir}\n(クリックで変更)` : '';
    node.classList.toggle('unset', !dir);
  };
  chip($('#srcPath'), srcDir, '元フォルダを選ぶ', 'キャプチャの保存場所');
  if (mode === 'rename') chip($('#destPath'), '', '元フォルダのまま', '名前だけ変更します');
  else chip($('#destPath'), destDir, '保存先を選ぶ', 'クリックしてフォルダを選択');
  $('#btnSrcOpen').disabled = !srcDir;
  $('#btnDestOpen').disabled = !destDir;
  $('#btnSwap').disabled = !S.settings.destDir || !S.settings.srcDir;
  $('#destRow').classList.toggle('disabled', S.settings.mode === 'rename');
  // 「番号をずらす」は対象のフォルダの欄に出す (名前変更のみのときは元フォルダ)
  if (S.settings.mode === 'rename') $('#srcPath').parentElement.append($('#btnShift'));
  else $('#btnGroupNew').before($('#btnShift'));
}
// 最近の保存先: フォルダ名 + パスの 2 段で表示するメニュー
function renderRecentDests() {
  const list = S.settings.recentDests;
  $('#btnRecent').disabled = !list.length;
  $('#recentMenu').replaceChildren(
    el('div', 'mhead', '最近の保存先'),
    ...list.map((d) => {
      const b = el('button', 'mi' + (d === S.settings.destDir ? ' cur' : ''));
      b.tabIndex = -1;
      // × で一覧から外す (フォルダそのものは消さない)
      const rm = el('span', 'mrm', '×');
      rm.title = '一覧から外す (フォルダは消えません)';
      rm.onmousedown = (e) => e.stopPropagation();
      rm.onclick = (e) => {
        e.stopPropagation();
        save({ recentDests: S.settings.recentDests.filter((x) => x !== d) });
        renderRecentDests();
        if (!S.settings.recentDests.length) toggleRecent(false);
        status(`「${basename(d)}」を最近の保存先から外しました`);
      };
      b.append(el('b', '', basename(d)), el('small', '', d), rm);
      b.onclick = () => {
        toggleRecent(false);
        setDestDir(d);
      };
      return b;
    })
  );
}
function toggleRecent(open) {
  const m = $('#recentMenu');
  m.hidden = open === undefined ? !m.hidden : !open;
  if (m.hidden) return;
  renderRecentDests();
  // ボタンの上に右端をそろえて開く (上に入りきらなければ下へ)
  const r = $('#btnRecent').getBoundingClientRect();
  m.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  const h = m.offsetHeight;
  if (r.top - 6 - h >= 8) {
    m.style.top = '';
    m.style.bottom = `${window.innerHeight - r.top + 6}px`;
  } else {
    m.style.bottom = '';
    m.style.top = `${Math.min(r.bottom + 6, window.innerHeight - h - 8)}px`;
  }
}
function renderPatternHistory() {
  $('#patternHistory').replaceChildren(...S.settings.patternHistory.map((p) => new Option(p)));
}
function setViewMode(m) {
  save({ viewMode: m });
  document.querySelectorAll('input[name="view"]').forEach((r) => (r.checked = r.value === m));
  render();
  scrollToFocus();
}

// ---------- イベント ----------
function bindEvents() {
  const box = $('#items');
  const itemOf = (t) => t.closest('.card, .row');

  // クリック = カーソル移動のみ (選択は変えない)。Ctrl+クリックで選択の追加/解除、Shift+クリックで範囲選択
  box.addEventListener('mousedown', (e) => {
    if (e.target.closest('input, button')) return;
    const item = itemOf(e.target);
    box.focus();
    if (!item || e.button !== 0) return;
    const p = item.dataset.path;
    S.pendingClear = null;
    if (e.shiftKey) selectRange(S.anchor || S.focus || p, p, e.ctrlKey || e.metaKey);
    else if (e.ctrlKey || e.metaKey) {
      S.marked.has(p) ? S.marked.delete(p) : S.marked.add(p);
      S.focus = S.anchor = p;
    } else {
      // 範囲選択中の画像をつかんだときはドラッグのために解除を mouseup まで待つ
      if (S.marked.has(p) && S.marked.size > 1) S.pendingClear = p;
      else S.marked = new Set();
      S.focus = S.anchor = p;
    }
    render();
  });
  box.addEventListener('mouseup', (e) => {
    const item = itemOf(e.target);
    if (S.pendingClear && item && item.dataset.path === S.pendingClear) {
      S.marked = new Set();
      render();
    }
    S.pendingClear = null;
  });
  box.addEventListener('dblclick', (e) => {
    if (e.target.closest('input, button')) return;
    const item = itemOf(e.target);
    if (item) openViewer(item.dataset.path);
  });

  // 並べ替えドラッグ (dragPaths は振り分け先のタブへのドロップでも使う)
  const clearDropMarks = () => box.querySelectorAll('.drop-before,.drop-after').forEach((c) => c.classList.remove('drop-before', 'drop-after'));
  const dropAfter = (item, e) => {
    const r = item.getBoundingClientRect();
    return S.settings.viewMode === 'list' ? e.clientY >= r.top + r.height / 2 : e.clientX >= r.left + r.width / 2;
  };
  box.addEventListener('dragstart', (e) => {
    const item = itemOf(e.target);
    if (!item) return;
    S.pendingSingle = null;
    const p = item.dataset.path;
    S.pendingClear = null;
    dragPaths = S.marked.has(p) ? S.view.filter((f) => S.marked.has(f.path)).map((f) => f.path) : [p];
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-fileshift', '1');
  });
  box.addEventListener('dragover', (e) => {
    if (!dragPaths) return;
    e.preventDefault();
    clearDropMarks();
    const item = itemOf(e.target);
    if (!item || dragPaths.includes(item.dataset.path)) return;
    item.classList.add(dropAfter(item, e) ? 'drop-after' : 'drop-before');
  });
  box.addEventListener('drop', (e) => {
    if (!dragPaths) return;
    e.preventDefault();
    e.stopPropagation();
    const item = itemOf(e.target);
    clearDropMarks();
    if (item && !dragPaths.includes(item.dataset.path)) {
      const order = S.allSorted.map((f) => f.path).filter((p) => !dragPaths.includes(p));
      order.splice(order.indexOf(item.dataset.path) + (dropAfter(item, e) ? 1 : 0), 0, ...dragPaths);
      S.manualOrder = order;
      if (S.settings.sort !== 'manual') {
        save({ sort: 'manual' });
        syncSort();
        status('並び順を「手動」に切り替えました');
      }
      computeView();
      render();
    }
    dragPaths = null;
  });
  box.addEventListener('dragend', () => {
    dragPaths = null;
    clearDropMarks();
  });

  // 一覧表示の名前欄: Enter/↑↓ で行移動、Ctrl+Enter で実行
  // 一覧の入力欄 (新しい名前 / 番号): Enter=確定して一覧へ、↑↓=上下の行の同じ欄、Esc=一覧へ
  box.addEventListener('keydown', (e) => {
    const input = e.target.closest('.rnew input, .rpin input, .subpin');
    if (!input) return;
    const col = input.closest('.rpin') ? 'pin' : input.classList.contains('subpin') ? 'sub' : 'name';
    const p = itemOf(input).dataset.path;
    if (e.isComposing || e.keyCode === 229) {
      if (col !== 'name' && !e.ctrlKey && !e.metaKey && !e.altKey) numFieldKey(e, input, p, col, true);
      return;
    }
    if (e.ctrlKey || e.metaKey) return; // Ctrl+Enter などは全体のショートカットへ
    const i = S.view.findIndex((f) => f.path === p);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Tab') {
      e.preventDefault();
      // ↑↓ = 上下の画像、Tab / Shift+Tab = 次 / 前の画像の同じ欄へ
      const step = e.key === 'Tab' ? 1 : gridColumns();
      const n = S.view[i + (e.key === 'ArrowUp' || e.shiftKey ? -step : step)];
      if (n) {
        S.focus = S.anchor = n.path;
        focusRowInput(n.path, col);
      }
    } else if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      input.blur();
      box.focus();
      render();
    } else if (col === 'name' || e.altKey || !numFieldKey(e, input, p, col)) return;
    e.stopPropagation();
  });
  box.addEventListener('focusout', (e) => {
    const card = e.target.closest('.card');
    if (card && !card.querySelector('.cedit').contains(e.relatedTarget)) closeCardEdit(card);
    if (e.target.closest('.row input, .card input')) setTimeout(render, 0);
  });

  // プレビューから外部アプリ (Excel 等) へドラッグ
  $('#previewImg').addEventListener('dragstart', (e) => {
    e.preventDefault();
    // 他の操作と同じく、範囲選択があればその画像、無ければカーソルの画像 (チェックの数には関係しない)
    const files = opTargets().map((f) => f.path);
    if (files.length) api.startDrag(files);
  });
  $('#previewImg').addEventListener('dblclick', () => openViewer());
  $('#previewImg').addEventListener('load', (e) => {
    e.target.dataset.loaded = e.target.dataset.url;
    renderPreview();
  });

  // フォルダのドロップ
  window.addEventListener('dragover', (e) => {
    if (dragPaths) return;
    e.preventDefault();
    document.querySelectorAll('.drop-target').forEach((x) => x.classList.toggle('dragover', x.contains(e.target)));
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) document.querySelectorAll('.drop-target').forEach((x) => x.classList.remove('dragover'));
  });
  window.addEventListener('drop', async (e) => {
    if (dragPaths) return;
    e.preventDefault();
    document.querySelectorAll('.drop-target').forEach((x) => x.classList.remove('dragover'));
    const file = e.dataTransfer.files[0];
    if (!file) return;
    const dir = await api.resolveDir(api.pathForFile(file));
    if (!dir) return;
    if ($('#destRow').contains(e.target)) setDestDir(dir);
    else setSrcDir(dir);
  });

  // ツールバー
  $('#srcPath').onclick = async () => setSrcDir(await api.pickFolder(S.settings.srcDir));
  $('#btnSrcOpen').onclick = () => api.openPath(S.settings.srcDir);
  $('#btnReload').onclick = async () => {
    await reloadAll();
    status('再読み込みしました');
  };
  document.querySelectorAll('input[name="view"]').forEach((r) => (r.onchange = () => setViewMode(r.value)));
  document.querySelectorAll('input[name="sortKey"]').forEach((r) => {
    r.onchange = () => setSort(r.value);
  });
  $('#sortDir').onclick = () => {
    const [key, dir] = S.settings.sort.split('-');
    if (key === 'manual') return;
    setSort(key, dir === 'asc' ? 'desc' : 'asc');
  };
  $('#filter').oninput = debounce((e) => {
    S.filter = e.target.value;
    computeView();
    render();
  }, 120);
  document.querySelectorAll('.sopt').forEach((b) => {
    b.onclick = () => {
      save({ [b.dataset.opt]: !S.settings[b.dataset.opt] });
      syncSearchOpts();
      computeView();
      render();
    };
  });
  $('#btnFilter').onclick = () => {
    $('#filterBar').hidden = !$('#filterBar').hidden;
    $('#btnFilter').classList.toggle('open', !$('#filterBar').hidden);
  };
  document.querySelectorAll('#filterBar .chips[data-key]').forEach((g) => {
    g.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      S.fconds[g.dataset.key] = b.dataset.v;
      syncFilter();
      computeView();
      render();
    });
  });
  $('#filterClear').onclick = () => {
    S.fconds = { period: '', state: '', type: '' };
    S.filter = '';
    $('#filter').value = '';
    syncFilter();
    computeView();
    render();
  };
  $('#thumbSize').oninput = (e) => {
    document.documentElement.style.setProperty('--thumb', `${e.target.value}px`);
    save({ thumbSize: Number(e.target.value) });
  };

  $('#btnClip').onclick = copyToClipboard;
  $('#btnZoom').onclick = () => openViewer();
  $('#btnShow').onclick = () => currentFile() && api.showItem(currentFile().path);

  // 命名
  const pat = $('#pattern');
  pat.oninput = () => {
    save({ pattern: pat.value, autoNext: true });
    renderAutoStart();
    render();
    refreshNextNumberSoon();
  };
  document.querySelectorAll('.tokens button').forEach((b) => {
    b.onclick = () => {
      const t = b.dataset.token;
      const s = pat.selectionStart ?? pat.value.length;
      const en = pat.selectionEnd ?? s;
      pat.value = pat.value.slice(0, s) + t + pat.value.slice(en);
      pat.focus();
      pat.setSelectionRange(s + t.length, s + t.length);
      pat.oninput();
    };
  });
  for (const id of ['start', 'digits', 'subDigits']) {
    numericInput($('#' + id), { min: id === 'start' ? 0 : 1, max: id === 'start' ? 99999 : 8 });
    $('#' + id).addEventListener('input', (e) => {
      if (e.target.value === '') return; // 入力途中の空欄は保存しない
      save({ [id]: Number(e.target.value) });
      render();
      // 開始番号を手で入れたらその値を使う (↺ で自動に戻せる)
      if (id === 'start') setAutoStart(false);
      else refreshNextNumberSoon();
    });
  }
  document.querySelectorAll('input[name="subSep"]').forEach((r) => {
    r.onchange = () => {
      save({ subSep: r.value });
      clearDirCache();
      render();
      refreshNextNumber();
    };
  });
  $('#btnAutoStart').onclick = () => setAutoStart(true);
  $('#autoSelectNew').onchange = (e) => save({ autoSelectNew: e.target.checked });
  $('#btnAll').onclick = selectAll;
  $('#btnNone').onclick = selectNone;
  document.querySelectorAll('input[name="conflict"]').forEach((r) => {
    r.onchange = () => {
      // 挿入は 1 回だけ。実行したら直前の設定に戻す
      if (r.value === 'insert' && S.settings.conflict !== 'insert') save({ conflictBack: S.settings.conflict || 'stop' });
      save({ conflict: r.value });
      render();
    };
  });
  $('#btnSwap').onclick = swapDirs;

  // 保存先・操作
  document.querySelectorAll('input[name="mode"]').forEach((r) => {
    r.onchange = () => {
      save({ mode: r.value, autoNext: true });
      renderAutoStart();
      renderPaths();
      render();
      refreshNextNumber();
    };
  });
  $('#destPath').onclick = async () => setDestDir(await api.pickFolder(S.settings.destDir || S.settings.srcDir));
  $('#btnDestOpen').onclick = () => api.openPath(S.settings.destDir);
  bindSettings();
  bindSplitter();
  bindGroups();
  $('#btnRecent').onclick = (e) => {
    e.stopPropagation();
    toggleRecent();
  };
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#recentMenu, #btnRecent')) toggleRecent(false);
  });
  $('#btnExec').onclick = execute;
  $('#btnReview').onclick = () => setViewMode('list');
  $('#btnSubGroup').onclick = toggleSubGroup;
  $('#btnHold').onclick = toggleHold;
  $('#btnDup').onclick = duplicate;
  $('#btnTrash').onclick = trash;
  $('#btnUndo').onclick = undo;

  $('#viewerImg').onclick = (e) => {
    e.stopPropagation();
    $('#viewer').classList.toggle('actual');
  };
  $('#viewer').onclick = closeViewer;
  $('#btnHelp').onclick = () => openHelp();
  $('#keyHint').onclick = () => openHelp(true);
  document.addEventListener('focusin', renderKeyHint);
  document.addEventListener('focusout', () => setTimeout(renderKeyHint, 0));
  // Mac ではキーの表記を ⌘ ⌥ ⇧ に
  if (IS_MAC)
    document.querySelectorAll('#help kbd').forEach((k) => {
      k.textContent = k.textContent.replace('Ctrl+Alt+', '⌘⌥').replace('Ctrl+', '⌘').replace('Shift+', '⇧').replace('Delete', '⌫').replace(/^Ctrl$/, '⌘').replace(/^Shift$/, '⇧');
    });
  $('#btnHelpClose').onclick = () => ($('#help').hidden = true);
  $('#btnCheckUpdate').onclick = () => api.checkUpdate();
  api.onUpdate(renderUpdate);
  api.updateState().then(renderUpdate);

  $('#items').addEventListener('scroll', () => saveSessionSoon(), { passive: true });
  api.onChanged(() => loadDir({ detectNew: true }));
  // アプリに戻ってきたときは保存先も読み直す (エクスプローラーでの削除などを反映)
  window.addEventListener('focus', reloadOnFocus);
  document.addEventListener('keydown', onKey);
}

// ---------- 振り分け先の操作 ----------
// 新しいキャプチャ・貼り付けた画像を、今の振り分け先へ
function assignToActive(paths) {
  const g = groupsOn() && groupById(S.settings.activeGroup);
  if (!g) return;
  for (const p of paths) S.groupOf.set(p, g.id);
}
function assignGroup(paths, id) {
  for (const p of paths) {
    if (id) {
      S.groupOf.set(p, id);
      // 振り分けたら処理する画像にする (除外は除外のまま)
      if (!S.holds.has(p)) S.selected.add(p);
    } else S.groupOf.delete(p);
  }
  const g = groupById(id);
  status(g ? `${paths.length} 件を「${g.name}」へ振り分けました` : `${paths.length} 件を直下 (振り分けなし) に戻しました`);
  computeView();
  render();
}
function setActiveGroup(id, fromKey = false) {
  if (id && !groupById(id)) return;
  save({ activeGroup: id || null });
  // 個別の振り分け先を見ているときは、表示もその振り分け先へ (すべて を見ているときはそのまま)
  if (S.groupFilter !== null) {
    S.groupFilter = id || 'none';
    computeView();
  }
  render();
  const g = groupById(id);
  if (!fromKey) status(g ? `新しいキャプチャは「${g.name}」へ振り分けます (${HOTKEY}+${groupIdx(id) + 1})` : `新しいキャプチャは保存先の直下へ (${HOTKEY}+0)`);
  else status(g ? `新しいキャプチャ → ${g.name} (${HOTKEY}+${groupIdx(id) + 1})` : `新しいキャプチャ → 直下 (${HOTKEY}+0)`);
}
function setGroupFilter(f) {
  S.groupFilter = f;
  computeView();
  render();
}
function saveGroups(list) {
  save({ groups: list });
  syncGroupHotkeys();
}
// Ctrl+Alt+1〜9 を OS に登録 (ほかのアプリを使っている間も効く)
async function syncGroupHotkeys() {
  const on = !!S.settings.groupHotkeys && groups().length > 0;
  const res = await api.setGroupHotkeys({ enabled: on, groups: groups().map((g) => ({ name: g.name, color: groupColor(g) })) });
  if (res?.failed?.length) status(`${res.failed.join(', ')} はほかのアプリが使っているため登録できませんでした`, 'error');
}

// 上のタブ = 今作業している振り分け先: [すべて] [0 直下] [1 TC-011] [2 TC-012] …
//   直下・振り分け先のタブを押す → その画像だけを表示し、新しいキャプチャもそこへ
//   すべて → 全体を見渡す (新しいキャプチャの行き先は変えない。行き先のタブに点を付けて示す)
//   画像をタブへドロップするとそこへ振り分け
function renderGroups() {
  const bar = $('#groupBar');
  bar.hidden = !groupsOn();
  $('#btnGroupNew').hidden = S.settings.mode === 'rename';
  if (bar.hidden) return;
  // 件数 = 今回処理する (チェック済み・除外以外) 画像の数。表示中のタブに関係なく数える
  const todo = S.allSorted.filter((f) => S.selected.has(f.path) && !S.holds.has(f.path));
  const count = (id) => todo.filter((f) => (groupById(S.groupOf.get(f.path))?.id ?? null) === id).length;
  const dest = groupById(S.settings.activeGroup)?.id ?? null;
  const view = S.groupFilter; // null すべて / 'none' 直下 / id
  const tab = (key, id, label, n) => {
    const g = groupById(id);
    const isAll = id === undefined;
    const viewKey = isAll ? null : id ?? 'none';
    const b = el('button', 'gtab' + (view === viewKey ? ' on' : '') + (!isAll && dest === id ? ' dest' : '') + (g ? ' group' : isAll ? ' all' : ' root'));
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(view === viewKey));
    if (g) b.style.setProperty('--g', groupColor(g));
    if (key !== null) b.append(el('kbd', '', key));
    if (!isAll) b.append(el('i', 'gdot'));
    b.append(el('span', 'gname', label), el('span', 'gcount', String(n)));
    b.onclick = () => (isAll ? setGroupFilter(null) : openGroupTab(id));
    if (!isAll) {
      b.addEventListener('dragover', (e) => {
        if (!dragPaths) return;
        e.preventDefault();
        b.classList.add('drop');
      });
      b.addEventListener('dragleave', () => b.classList.remove('drop'));
      b.addEventListener('drop', (e) => {
        if (!dragPaths) return;
        e.preventDefault();
        e.stopPropagation();
        b.classList.remove('drop');
        assignGroup(dragPaths, id);
        dragPaths = null;
      });
    }
    return b;
  };
  const destNote = (isDest) => (isDest ? '\n● 新しいキャプチャはここへ入ります' : '');
  const all = tab(null, undefined, 'すべて', todo.length);
  all.title = '全体を見渡す (新しいキャプチャの行き先は変わりません)';
  const root = tab('0', null, '直下', count(null));
  root.title = `振り分けない画像: 保存先 (${basename(S.settings.destDir || '')}) の直下へ\nクリックで直下の画像を表示し、新しいキャプチャもここへ (${HOTKEY}+0)${destNote(dest === null)}`;
  const nodes = [all, root];
  groups().forEach((g, i) => {
    const b = tab(String(i + 1), g.id, g.name, count(g.id));
    const x = el('span', 'gclose', '×');
    x.title = '振り分け先を閉じる (フォルダや画像は消えません)';
    x.onclick = (e) => {
      e.stopPropagation();
      removeGroup(g.id);
    };
    b.append(x);
    b.title = `${groupDir(g)}\nクリックでこの振り分け先の画像を表示し、新しいキャプチャの移動先もここに (${HOTKEY}+${i + 1})\n数字キー ${i + 1} で振り分け · ダブルクリックで名前を変更${destNote(dest === g.id)}`;
    b.ondblclick = () => openGroupPop(b, g.id);
    nodes.push(b);
  });
  $('#groupTabs').replaceChildren(...nodes);
  $('#btnGroupAdd').disabled = groups().length >= MAX_GROUPS;
}
// 直下・振り分け先のタブ: その画像を表示し、新しいキャプチャの行き先にもする
function openGroupTab(id) {
  S.groupFilter = id ?? 'none';
  save({ activeGroup: id || null });
  computeView();
  if ((!S.focus || !S.view.some((f) => f.path === S.focus)) && S.view.length) S.focus = S.anchor = S.view[0].path;
  render();
  const g = groupById(id);
  status(g ? `${g.name}: 新しいキャプチャもここへ入ります (${HOTKEY}+${groupIdx(id) + 1})` : `直下: 新しいキャプチャは保存先の直下へ (${HOTKEY}+0)`);
}
// アプリの外でも効く切り替えキーの表記 (Mac は ⌘⌥)
const IS_MAC = /Mac/.test(navigator.platform);
const HOTKEY = IS_MAC ? '⌘⌥' : 'Ctrl+Alt';
// keys: ショートカットの一覧まで送って開く (? キー・画面下のヒントから)
function openHelp(keys = false) {
  $('#help').hidden = false;
  $('#help .sheet').scrollTop = 0;
  if (keys === true) $('#helpKeys').scrollIntoView({ block: 'start' });
}

// 画面下のヒント: いまの状態で使えるキー (大事な順。狭いときは後ろから消える)
const KEY_HINTS = {
  none: [['?', 'キー一覧'], ['Enter', 'チェック'], ['N', '番号'], ['B', '枝番'], ['G', '新番号で枝番'], ['F2', '名前'], ['H', '除外'], ['Space', '拡大']],
  marked: [['?', 'キー一覧'], ['G', 'まとめて新番号の枝番'], ['B', '枝番'], ['Enter', 'チェック'], ['H', '除外'], ['Esc', '選択解除']],
  num: [['Enter', '確定'], ['Tab', '次の画像'], ['N', '番号'], ['Shift+B', '枝番の数値'], ['B', '枝番の切替'], ['G', '新番号で枝番'], ['?', 'キー一覧']],
  name: [['Enter', '確定'], ['Tab', '次の画像'], ['Esc', '戻る']],
};
function renderKeyHint() {
  const a = document.activeElement;
  const kind = a?.matches('#items .rpin input, #items .subpin') ? 'num' : a?.matches('#items .rnew input') ? 'name' : S.marked.size ? 'marked' : 'none';
  const box = $('#keyHint');
  if (box.dataset.kind === kind) return;
  box.dataset.kind = kind;
  box.replaceChildren(
    ...KEY_HINTS[kind].map(([k, label]) => {
      const s = el('span');
      s.append(el('kbd', '', k), label);
      return s;
    })
  );
}

// 画像の振り分け先のしるし (クリックで選ぶメニュー)
function renderGroupPill(pill, path, held) {
  if (!groupsOn() || held) {
    pill.hidden = true;
    return;
  }
  pill.hidden = false;
  const g = groupById(S.groupOf.get(path));
  pill.textContent = g ? g.name : '直下';
  pill.classList.toggle('none', !g);
  if (g) pill.style.setProperty('--g', groupColor(g));
  else pill.style.removeProperty('--g');
  pill.title = g ? `振り分け先: ${g.name} (クリック / 数字キーで変更)` : '保存先の直下へ (クリック / 数字キー 1〜9 で振り分け先を選ぶ)';
}
function placeMenu(m, anchor) {
  const r = anchor.getBoundingClientRect();
  m.style.left = `${Math.min(r.left, window.innerWidth - m.offsetWidth - 8)}px`;
  const below = r.bottom + 6 + m.offsetHeight < window.innerHeight - 8;
  m.style.top = below ? `${r.bottom + 6}px` : `${Math.max(8, r.top - 6 - m.offsetHeight)}px`;
  m.style.bottom = '';
  m.style.right = '';
}
function openGroupMenu(anchor, path) {
  // 範囲選択に含まれる画像なら範囲選択すべて、そうでなければその画像
  const paths = S.marked.has(path) ? S.view.filter((f) => S.marked.has(f.path)).map((f) => f.path) : [path];
  const m = $('#groupMenu');
  const cur = S.groupOf.get(path);
  const item = (label, id, key, color) => {
    const b = el('button', 'mi row' + (cur === id || (!id && !groupById(cur)) ? ' cur' : ''));
    b.tabIndex = -1;
    const dot = el('i', 'gdot');
    if (color) dot.style.setProperty('--g', color);
    b.append(dot, el('b', '', label), el('kbd', '', key));
    b.onclick = () => {
      m.hidden = true;
      assignGroup(paths, id);
    };
    return b;
  };
  m.replaceChildren(
    el('div', 'mhead', paths.length > 1 ? `${paths.length} 件の振り分け先` : '振り分け先'),
    ...groups().map((g, i) => item(g.name, g.id, String(i + 1), groupColor(g))),
    item('直下 (振り分けない)', null, '0')
  );
  m.hidden = false;
  placeMenu(m, anchor);
}

// 振り分け先の追加 / 名前変更 (サブフォルダ名)
const INVALID_DIR = /[\\/:*?"<>|\u0000-\u001f]/;
function groupNameError(name, exceptId) {
  if (!name) return '名前を入れてください';
  if (INVALID_DIR.test(name)) return '使えない文字があります (\\ / : * ? " < > |)';
  if (/[. ]$/.test(name)) return '末尾にピリオドや空白は使えません';
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)) return 'Windows の予約語は使えません';
  if (groups().some((g) => g.id !== exceptId && g.name.toLowerCase() === name.toLowerCase())) return '同じ名前の振り分け先があります';
  return '';
}
let groupPopFor = null; // 名前を変える振り分け先の id (追加なら null)
async function openGroupPop(anchor, editId = null) {
  if (!S.settings.destDir) return status('先に保存先 (振り分け先を作るフォルダ) を選んでください', 'error');
  if (!editId && groups().length >= MAX_GROUPS) return status(`振り分け先は ${MAX_GROUPS} 個までです`, 'error');
  groupPopFor = editId;
  const pop = $('#groupPop');
  const input = $('#groupName');
  const g = groupById(editId);
  $('#groupPopHead').textContent = g ? '振り分け先の名前を変更' : '振り分け先を追加';
  $('#groupPopOk').textContent = g ? '変更' : '追加';
  input.value = g ? g.name : '';
  $('#groupPopNote').textContent = `${basename(S.settings.destDir)} の中のサブフォルダ (実行したときに作ります)`;
  $('#groupPopNote').classList.remove('bad');
  $('#groupSuggest').replaceChildren();
  pop.hidden = false;
  placeMenu(pop, anchor);
  input.focus();
  input.select();
  if (g) return;
  renderGroupSuggest(anchor);
}
// 保存先にすでにあるサブフォルダを候補に (件数付き。0 件のフォルダは削除できる)
async function renderGroupSuggest(anchor) {
  const pop = $('#groupPop');
  const dest = S.settings.destDir;
  const dirs = (await api.listDirs(dest)).filter((d) => !groups().some((x) => x.name.toLowerCase() === d.name.toLowerCase()));
  if (pop.hidden || groupPopFor) return;
  const box = $('#groupSuggest');
  if (!dirs.length) return box.replaceChildren();
  box.replaceChildren(
    el('div', 'mhead', 'あるフォルダから選ぶ'),
    ...dirs.map((d) => {
      const row = el('div', 'sugrow');
      const pick = el('button', 'sug');
      pick.tabIndex = -1;
      pick.title = `${joinPath(dest, d.name)}\nクリックで振り分け先にする`;
      pick.append(el('span', 'sname', d.name), el('span', 'scount' + (d.files ? '' : ' zero'), `${d.files} 件`));
      pick.onclick = () => {
        $('#groupName').value = d.name;
        commitGroupPop();
      };
      row.append(pick);
      if (!d.files) {
        const del = el('button', 'sdel icon');
        del.tabIndex = -1;
        del.title = '空のフォルダを削除';
        del.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" /></svg>';
        del.onclick = async () => {
          const ok = await api.removeEmptyDir(joinPath(dest, d.name));
          status(ok ? `空のフォルダ「${d.name}」を削除しました` : `「${d.name}」は空ではないので削除しませんでした`, ok ? 'ok' : 'error');
          renderGroupSuggest(anchor);
        };
        row.append(del);
      }
      return row;
    })
  );
  placeMenu(pop, anchor);
}
function closeGroupPop() {
  $('#groupPop').hidden = true;
  groupPopFor = null;
}
function commitGroupPop() {
  const name = $('#groupName').value.trim();
  const err = groupNameError(name, groupPopFor);
  if (err) {
    $('#groupPopNote').textContent = err;
    $('#groupPopNote').classList.add('bad');
    return;
  }
  if (groupPopFor) {
    saveGroups(groups().map((g) => (g.id === groupPopFor ? { ...g, name } : g)));
    status(`振り分け先の名前を「${name}」にしました`);
  } else {
    const used = new Set(groups().map((g) => g.color));
    let color = 0;
    while (used.has(color) && color < GROUP_COLORS.length - 1) color++;
    const g = { id: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, color };
    saveGroups([...groups(), g]);
    // 範囲選択した直下の画像はそのまま入れる (カーソルだけのときは入れない)
    const t = S.marked.size ? opTargets().filter((f) => !groupById(S.groupOf.get(f.path))) : [];
    for (const f of t) S.groupOf.set(f.path, g.id);
    // 追加した振り分け先を開く (表示と新しいキャプチャの行き先)
    save({ activeGroup: g.id });
    S.groupFilter = g.id;
    S.marked = new Set();
    status(`振り分け先「${name}」を追加しました (数字キー ${groups().length} で振り分け${S.settings.groupHotkeys ? ` · ${HOTKEY}+${groups().length} で新しいキャプチャの行き先に` : ''})`);
  }
  closeGroupPop();
  computeView();
  render();
}
async function removeGroup(id) {
  const g = groupById(id);
  if (!g) return;
  const dir = S.settings.destDir ? groupDir(g) : null;
  const n = [...S.groupOf.values()].filter((x) => x === id).length;
  for (const [p, x] of [...S.groupOf]) if (x === id) S.groupOf.delete(p);
  if (S.settings.activeGroup === id) save({ activeGroup: null });
  if (S.groupFilter === id) S.groupFilter = null;
  saveGroups(groups().filter((x) => x.id !== id));
  computeView();
  render();
  // フォルダの中が 0 件なら一緒に削除 (ファイルがあれば残す)
  const removed = dir ? await api.removeEmptyDir(dir) : false;
  const back = n ? ` (${n} 件は直下に戻りました)` : '';
  status(removed ? `振り分け先「${g.name}」を閉じ、空のフォルダも削除しました${back}` : `振り分け先「${g.name}」を閉じました${back}。フォルダは残ります (中が空になったら「＋ 振り分け先」の一覧から削除できます)`);
}
function bindGroups() {
  $('#btnGroupNew').onclick = (e) => openGroupPop(e.currentTarget);
  $('#btnGroupAdd').onclick = (e) => openGroupPop(e.currentTarget);
  $('#groupPopOk').onclick = commitGroupPop;
  $('#groupPopCancel').onclick = closeGroupPop;
  $('#groupName').addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') commitGroupPop();
    else if (e.key === 'Escape') closeGroupPop();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  $('#groupName').addEventListener('input', () => {
    $('#groupPopNote').classList.remove('bad');
    $('#groupPopNote').textContent = groupNameError($('#groupName').value.trim(), groupPopFor) || `${basename(S.settings.destDir || '')} の中のサブフォルダ (実行したときに作ります)`;
  });
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#groupMenu, .gpill')) $('#groupMenu').hidden = true;
    if (!e.target.closest('#groupPop, #btnGroupAdd, #btnGroupNew, .gtab')) closeGroupPop();
  });
  $('#groupHotkeys').onchange = (e) => {
    save({ groupHotkeys: e.target.checked });
    syncGroupHotkeys();
  };
  api.onGroupActivate((i) => setActiveGroup(i < 0 ? null : groups()[i]?.id ?? null, true));
}

// ---------- 設定画面 ----------
function openSettings(open = true) {
  $('#settings').hidden = !open;
  if (open) syncSettingsUI();
}
function syncSettingsUI() {
  const s = S.settings;
  document.querySelectorAll('input[name="theme"]').forEach((r) => (r.checked = r.value === s.theme));
  document.querySelectorAll('input[name="panelPos"]').forEach((r) => (r.checked = r.value === s.panelPos));
}
function bindSettings() {
  bindShift();
  $('#btnSettings').onclick = () => openSettings();
  $('#btnSettingsClose').onclick = () => openSettings(false);
  $('#settings').addEventListener('mousedown', (e) => {
    if (e.target === $('#settings')) openSettings(false); // 外側クリックで閉じる
  });
  document.querySelectorAll('input[name="theme"]').forEach((r) => {
    r.onchange = () => {
      save({ theme: r.value });
      api.setTheme(r.value);
    };
  });
  document.querySelectorAll('input[name="panelPos"]').forEach((r) => {
    r.onchange = () => {
      save({ panelPos: r.value });
      applyLayout();
    };
  });
  $('#btnPanelReset').onclick = () => {
    save({ sideWidth: PANEL_DEFAULT.w, sideHeight: PANEL_DEFAULT.h });
    applyLayout();
    status('操作パネルの大きさを元に戻しました');
  };
}

// ---------- 操作パネルの配置 (右 / 下) と大きさ ----------
const panelAtBottom = () => {
  const pos = S.settings.panelPos;
  return pos === 'bottom' || (pos === 'auto' && window.innerWidth < AUTO_BOTTOM_BELOW);
};
// 一覧側が潰れないように大きさを制限して反映 (persist なら保存)
function setPanelSize(v, persist = false) {
  const root = document.documentElement.style;
  if (panelAtBottom()) {
    const max = Math.max(200, Math.min(520, window.innerHeight - 360)); // 上のバー・一覧・実行バーの分を残す
    const h = Math.round(Math.min(max, Math.max(200, Number(v) || PANEL_DEFAULT.h)));
    root.setProperty('--side-h', `${h}px`);
    if (persist) save({ sideHeight: h });
  } else {
    const max = Math.max(320, Math.min(720, window.innerWidth - 380));
    const w = Math.round(Math.min(max, Math.max(320, Number(v) || PANEL_DEFAULT.w)));
    root.setProperty('--side-w', `${w}px`);
    if (persist) save({ sideWidth: w });
  }
}
function applyLayout() {
  const bottom = panelAtBottom();
  const was = document.body.classList.contains('layout-bottom');
  document.body.classList.toggle('layout-bottom', bottom);
  // 実行バー: 右配置では一覧の下に浮かせる / 下配置では作業の順 (見る → 決める → 実行) に合わせてパネルの下へ
  const commit = $('.commit');
  const home = bottom ? $('main') : $('.items-wrap');
  if (commit.parentElement !== home) home.append(commit);
  setPanelSize(bottom ? S.settings.sideHeight : S.settings.sideWidth);
  toggleRecent(false);
  if (was !== bottom) requestAnimationFrame(scrollToFocus);
}
function bindSplitter() {
  const sp = $('#splitter');
  let cur = null;
  sp.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    sp.setPointerCapture(e.pointerId);
    sp.classList.add('drag');
    document.body.classList.add('resizing');
  });
  sp.addEventListener('pointermove', (e) => {
    if (!sp.hasPointerCapture(e.pointerId)) return;
    const r = $('#side').getBoundingClientRect();
    cur = panelAtBottom() ? r.bottom - e.clientY : r.right - e.clientX;
    setPanelSize(cur);
  });
  const end = (e) => {
    if (!sp.classList.contains('drag')) return;
    if (sp.hasPointerCapture(e.pointerId)) sp.releasePointerCapture(e.pointerId);
    sp.classList.remove('drag');
    document.body.classList.remove('resizing');
    if (cur !== null) setPanelSize(cur, true);
    cur = null;
  };
  sp.addEventListener('pointerup', end);
  sp.addEventListener('pointercancel', end);
  sp.addEventListener('dblclick', () => setPanelSize(panelAtBottom() ? PANEL_DEFAULT.h : PANEL_DEFAULT.w, true));
  // ウィンドウの大きさが変わったら配置 (自動のとき) と大きさの上限を見直す (保存した大きさは変えない)
  window.addEventListener('resize', debounce(applyLayout, 50));
}

// ---------- 自動アップデートの表示 ----------
function renderUpdate(st) {
  const box = $('#update');
  $('#appVersion').textContent = `FileShift v${st.current || ''}`;
  box.replaceChildren();
  box.className = '';
  const btn = (label, fn, cls = 'primary') => {
    const b = el('button', cls, label);
    b.onclick = fn;
    return b;
  };
  switch (st.state) {
    case 'downloading':
      box.append(`v${st.version} をダウンロード中… ${st.percent || 0}%`);
      break;
    case 'ready':
      box.append(btn(`v${st.version} に更新 (再起動)`, () => api.installUpdate()));
      box.className = 'ready';
      break;
    case 'portable':
      box.append(`v${st.version} があります `, btn('ダウンロードページ', () => api.openRelease(st.url), 'link'));
      box.className = 'ready';
      break;
    case 'checking':
      if (st.manual) box.append('更新を確認中…');
      break;
    case 'latest':
      box.append('最新版です');
      setTimeout(() => (box.hidden = true), 5000);
      break;
    case 'error':
      box.append('更新を確認できませんでした');
      box.title = st.message || '';
      box.className = 'err';
      break;
    case 'dev':
      box.append('開発版のため更新確認はしません');
      setTimeout(() => (box.hidden = true), 5000);
      break;
  }
  box.hidden = !box.childNodes.length;
}

// Ctrl+V: クリップボードの画像 / コピーしたファイルを元フォルダへ取り込む (チェック済み・カーソル付き)
async function pasteFromClipboard() {
  let res;
  try {
    res = await api.paste(S.settings.srcDir);
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  if (!res.ok) return status(res.error, 'error');
  for (const p of res.paths) {
    S.ownOutputs.add(p); // 新着扱いの二重処理を避ける
    S.selected.add(p);
  }
  assignToActive(res.paths);
  S.focus = S.anchor = res.paths[res.paths.length - 1];
  await loadDir();
  scrollToFocus();
  const what = { image: 'クリップボードの画像を取り込みました', file: 'コピーしたファイルを取り込みました', dup: '複製しました' }[res.kind];
  status(`${what}: ${res.paths.map(basename).join(', ')}  (Ctrl+Z で取り消し)`, 'ok');
}

// Ctrl+C: 範囲選択 (無ければカーソル) の画像をコピー。Excel などへは先頭の 1 枚、アプリ内の Ctrl+V では全部を複製
async function copyToClipboard() {
  const t = opTargets();
  if (!t.length) return;
  const ok = await api.copyImage(t.map((f) => f.path));
  if (!ok) return status('この形式はクリップボードへコピーできません (PNG / JPEG のみ)', 'error');
  status(t.length > 1 ? `${t.length} 件をコピーしました (Ctrl+V で複製 / 他のアプリへは先頭の 1 枚)` : `クリップボードへコピーしました: ${t[0].name}`, 'ok');
}

function onKey(e) {
  // 日本語入力の変換中 (確定の Enter など) はショートカットとして扱わない
  if (e.isComposing || e.keyCode === 229) return;
  const ctrl = e.ctrlKey || e.metaKey;
  const k = e.key;
  const lk = k.toLowerCase();

  if (!$('#help').hidden) {
    if (['Escape', 'Enter', 'F1', '?', '？'].includes(k)) e.preventDefault(), ($('#help').hidden = true);
    return;
  }
  if (k === 'F1') return e.preventDefault(), openHelp();
  if (!$('#settings').hidden) {
    if (k === 'Escape' || (ctrl && k === ',')) {
      e.preventDefault();
      openSettings(false);
    }
    return; // 設定画面の操作 (Tab・矢印でのラジオ切り替えなど) はそのまま
  }
  if (!$('#shift').hidden) {
    if (k === 'Escape') e.preventDefault(), closeShift();
    else if (k === 'Enter' && !e.target.matches('button, select')) e.preventDefault(), runShift();
    return;
  }
  if (ctrl && k === ',') return e.preventDefault(), openSettings();
  if (!$('#recentMenu').hidden && k === 'Escape') return toggleRecent(false);
  if (!$('#groupMenu').hidden && k === 'Escape') return ($('#groupMenu').hidden = true);
  if (!$('#viewer').hidden) {
    if (k === 'Escape' || k === ' ') closeViewer();
    else if (k === 'ArrowLeft' || k === 'ArrowUp') viewerStep(-1);
    else if (k === 'ArrowRight' || k === 'ArrowDown') viewerStep(1);
    else return;
    e.preventDefault();
    return;
  }
  if (k === 'F5') return e.preventDefault(), reloadAll();
  if (k === 'F2' && e.shiftKey) {
    e.preventDefault();
    $('#pattern').focus();
    $('#pattern').select();
    return;
  }
  if (ctrl && (k === '1' || k === '2')) return e.preventDefault(), setViewMode(k === '1' ? 'grid' : 'list');
  if (ctrl && lk === 'f') {
    e.preventDefault();
    $('#filter').focus();
    $('#filter').select();
    return;
  }
  // 実行は Ctrl+Enter (どこからでも)
  if (ctrl && k === 'Enter') {
    e.preventDefault();
    if (document.activeElement?.matches('input')) document.activeElement.blur();
    execute();
    return;
  }

  const t = e.target instanceof Element ? e.target : document.body;
  const inField = t.matches('input:not([type=checkbox]):not([type=radio]):not([type=range]), select, textarea');
  // F2: カーソルの画像の新しい名前 / N: 番号
  if (!inField && k === 'F2') {
    e.preventDefault();
    const f = currentFile();
    if (!f) return;
    return focusRowInput(f.path, 'name');
  }
  if (!inField && !ctrl && lk === 'n') {
    e.preventDefault();
    const f = currentFile();
    if (!f || !hasN()) return;
    return focusRowInput(f.path, 'pin');
  }
  const inText = t.matches('input:not([type=checkbox]):not([type=radio]):not([type=range]), select, textarea');
  if (inText) {
    if (k === 'Escape') {
      e.preventDefault();
      t.blur();
      $('#items').focus();
    }
    return;
  }

  if (!ctrl && (k === '?' || k === '？')) return e.preventDefault(), openHelp(true);
  if (ctrl && lk === 'z') return e.preventDefault(), undo();
  if (ctrl && lk === 'a') return e.preventDefault(), markAll();
  if (ctrl && lk === 'd') return e.preventDefault(), duplicate();
  if (ctrl && lk === 'c') return e.preventDefault(), copyToClipboard();
  if (ctrl && lk === 'v') return e.preventDefault(), pasteFromClipboard();
  if (!ctrl && lk === 'h') return e.preventDefault(), toggleHold();
  if (!ctrl && lk === 'b' && e.shiftKey) {
    e.preventDefault();
    const f = currentFile();
    if (!f || !hasN()) return;
    return focusRowInput(f.path, 'sub');
  }
  if (!ctrl && lk === 'b') return e.preventDefault(), toggleBranch();
  if (!ctrl && !e.altKey && lk === 'g') return e.preventDefault(), toggleSubGroup();
  if (!ctrl && lk === 'o') return e.preventDefault(), S.focus && cycleConflict(S.focus);
  if (!ctrl && !e.altKey && /^[0-9]$/.test(k) && groupsOn()) {
    e.preventDefault();
    const t = opTargets();
    if (!t.length) return;
    if (k === '0') return assignGroup(t.map((f) => f.path), null);
    const g = groups()[Number(k) - 1];
    if (!g) return status(`振り分け先 ${k} はありません (上の「＋ 振り分け先」で追加)`, 'error');
    return assignGroup(t.map((f) => f.path), g.id);
  }
  if (k === 'Delete' || k === 'Backspace') return e.preventDefault(), trash();
  if (k === 'Enter' && !t.matches('button')) return e.preventDefault(), toggleTarget();
  if (k === ' ' && !t.matches('button')) return e.preventDefault(), openViewer();
  if (k === 'Escape') return clearMarks();
  const cols = gridColumns();
  const moves = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols, Home: -1e9, End: 1e9 };
  if (S.settings.viewMode === 'list') Object.assign(moves, { ArrowLeft: 0, ArrowRight: 0 });
  if (k in moves && moves[k] !== 0) {
    e.preventDefault();
    if (ctrl && k.startsWith('Arrow')) moveItems(moves[k]);
    else moveFocus(moves[k], e.shiftKey);
    // Home / End は端まで確実にスクロール (余白・見出しの分も含めて)
    if (k === 'Home') $('#items').scrollTop = 0;
    if (k === 'End') $('#items').scrollTop = $('#items').scrollHeight;
  }
}

function setSort(key, dir) {
  const [curKey, curDir] = S.settings.sort.split('-');
  if (curKey !== 'manual') S.lastDir[curKey] = curDir;
  if (key === 'manual') {
    if (!S.manualOrder.length) S.manualOrder = S.allSorted.map((f) => f.path);
    save({ sort: 'manual' });
  } else save({ sort: `${key}-${dir || S.lastDir[key] || 'asc'}` });
  syncSort();
  computeView();
  render();
}
function syncSort() {
  const [key, dir] = S.settings.sort.split('-');
  document.querySelectorAll('input[name="sortKey"]').forEach((r) => (r.checked = r.value === key));
  const btn = $('#sortDir');
  const labels = { 'mtime-asc': '古い順', 'mtime-desc': '新しい順', 'name-asc': 'A → Z', 'name-desc': 'Z → A' };
  btn.querySelector('span').textContent = key === 'manual' ? 'ドラッグ' : labels[S.settings.sort];
  btn.classList.toggle('desc', dir === 'desc');
  btn.disabled = key === 'manual';
}
function syncSearchOpts() {
  document.querySelectorAll('.sopt').forEach((b) => b.classList.toggle('on', !!S.settings[b.dataset.opt]));
}
function syncFilter() {
  document.querySelectorAll('#filterBar .chips[data-key]').forEach((g) => {
    const v = S.fconds[g.dataset.key];
    g.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  });
  const n = Object.values(S.fconds).filter(Boolean).length;
  $('#filterCount').hidden = !n;
  $('#filterCount').textContent = n;
  $('#btnFilter').classList.toggle('active', n > 0);
}

// 数値欄: フォーカスで全選択 / 全角→半角 / 数字以外は除去 / ↑↓ で ±1
function numericInput(input, { min = 0, max = 99999, allowEmpty = false } = {}) {
  let justFocused = false;
  input.addEventListener('focus', () => {
    input.select();
    justFocused = true;
  });
  input.addEventListener('mouseup', (e) => {
    if (justFocused) e.preventDefault(); // クリックで選択が解除されないように
    justFocused = false;
  });
  input.addEventListener('input', () => {
    const v = input.value.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\D/g, '');
    if (v !== input.value) input.value = v;
    if (v !== '' && Number(v) > max) input.value = String(max);
  }, true);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (input.closest('.row, .card')) return; // 画像の番号欄では ↑↓ は画像の移動
    e.preventDefault();
    const v = Math.min(max, Math.max(min, (Number(input.value) || 0) + (e.key === 'ArrowUp' ? 1 : -1)));
    input.value = String(v);
    input.dispatchEvent(new Event('input'));
    input.select();
  });
  input.addEventListener('blur', () => {
    if (allowEmpty && input.value === '') return;
    if (input.value === '' || Number(input.value) < min) {
      input.value = String(Math.max(min, Number(input.value) || min));
      input.dispatchEvent(new Event('input'));
    }
  });
}

function syncInputs() {
  const s = S.settings;
  document.querySelectorAll('input[name="conflict"]').forEach((r) => (r.checked = r.value === (s.conflict || 'stop')));
  syncSort();
  syncFilter();
  syncSearchOpts();
  $('#thumbSize').value = s.thumbSize;
  document.documentElement.style.setProperty('--thumb', `${s.thumbSize}px`);
  applyLayout();
  $('#pattern').value = s.pattern;
  for (const id of ['start', 'digits', 'subDigits']) $('#' + id).value = s[id];
  document.querySelectorAll('input[name="subSep"]').forEach((r) => (r.checked = r.value === (s.subSep ?? '_')));
  renderAutoStart();
  $('#autoSelectNew').checked = s.autoSelectNew;
  $('#groupHotkeys').checked = !!s.groupHotkeys;
  document.querySelectorAll('input[name="mode"]').forEach((r) => (r.checked = r.value === s.mode));
  document.querySelectorAll('input[name="view"]').forEach((r) => (r.checked = r.value === s.viewMode));
  renderPaths();
}

async function init() {
  S.settings = { ...DEFAULTS, ...(await api.getSettings()) };
  if (S.settings.overwrite === true && S.settings.conflict === 'stop') save({ conflict: 'overwrite', overwrite: undefined });
  // 旧形式 (evi_{n}_{s}) → 新形式 (evi_{n}{s}): 枝番の区切り文字は subSep に移った
  const mig = (p) => (p || '').replace(/[_\-.]\{s\}/g, '{s}');
  if (/[_\-.]\{s\}/.test(S.settings.pattern)) save({ pattern: mig(S.settings.pattern) });
  if (S.settings.patternHistory.some((p) => /[_\-.]\{s\}/.test(p))) save({ patternHistory: [...new Set(S.settings.patternHistory.map(mig))] });
  S.holds = new Set(S.settings.holds || []);
  syncInputs();
  renderRecentDests();
  renderPatternHistory();
  bindEvents();
  restoreSession();
  if (S.settings.srcDir) await api.watch(S.settings.srcDir);
  syncGroupHotkeys();
  await loadDir();
  await refreshNextNumber();
  $('#items').focus();
}

init();
