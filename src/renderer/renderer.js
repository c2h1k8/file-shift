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
  conflict: 'stop', // 同名ファイルがあるとき: stop 止める / overwrite 上書き / free 空き番号で保存
  holds: [],
};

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
  subNext: new Map(), // 番号ごとの枝番の開始値 (保存先の続き)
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
  for (const p of [...S.pins.keys()]) if (!S.knownPaths.has(p)) S.pins.delete(p);
  for (const p of [...S.subPins.keys()]) if (!S.knownPaths.has(p)) S.subPins.delete(p);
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
  v = v.filter((f) => {
    if (!match(f.name)) return false;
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
const CONFLICT_LABEL = { stop: '止める', overwrite: '上書き', free: '空き番号' };
const policyOf = (path) => S.conflictOv.get(path) || S.settings.conflict || 'stop';
const toIo = (p) => ({ src: p.src, dstDir: p.dstDir, dstName: p.name, overwrite: policyOf(p.src) === 'overwrite' });
// O キー / 「同名」チップ: その画像だけ 止める → 上書き → 空き番号 を切り替え
function cycleConflict(path) {
  const order = ['stop', 'overwrite', 'free'];
  const next = order[(order.indexOf(policyOf(path)) + 1) % order.length];
  if (next === (S.settings.conflict || 'stop')) S.conflictOv.delete(path);
  else S.conflictOv.set(path, next);
  render();
  status(`${basename(path)}: 同名ファイルがあるときは「${CONFLICT_LABEL[next]}」`);
}

// 処理対象: 「すべて」なら表示中の画像、「選択のみ」なら選択した画像 (どちらも除外を除く)
function planFiles() {
  return selectedInOrder().filter((f) => !S.holds.has(f.path));
}

function computePlan() {
  const { mode, destDir } = S.settings;
  const files = planFiles();
  const numbered = hasN();
  // 番号を指定した (枝番でない) 画像の番号は自動採番で使わない
  const reserved = new Set(
    files.filter((f) => numbered && !S.overrides.has(f.path) && S.pins.has(f.path) && !S.branches.has(f.path)).map((f) => S.pins.get(f.path))
  );
  let nextN = num('start');
  const takeN = () => {
    while (reserved.has(nextN)) nextN++;
    return nextN++;
  };
  const subUsed = new Map(); // 番号 -> 最後に使った枝番
  const nextSub = (n) => {
    const v = (subUsed.has(n) ? subUsed.get(n) : subStart(n) - 1) + 1;
    subUsed.set(n, v);
    return v;
  };
  let k = 0; // 自動で名前を付けたファイル数
  let curN = null; // 直前の画像の番号
  const ns = [];
  S.plan = files.map((f) => {
    const custom = S.overrides.has(f.path);
    const pin = numbered && S.pins.has(f.path) ? S.pins.get(f.path) : null;
    let stem;
    let n = null;
    let s = null;
    let branch = false;
    let cont = false;
    if (custom) stem = S.overrides.get(f.path);
    else {
      if (numbered && S.branches.has(f.path)) {
        // 枝番: 指定番号 > 直前の画像の番号 > 既存の最後の番号 (開始番号 - 1)
        const base = pin ?? curN ?? (num('start') > 1 ? num('start') - 1 : null);
        if (base !== null) {
          branch = true;
          cont = pin === null && curN === null;
          n = base;
          if (S.subPins.has(f.path)) {
            // 指定した枝番。後ろの自動の枝番はその続きから
            s = S.subPins.get(f.path);
            subUsed.set(n, Math.max(subUsed.has(n) ? subUsed.get(n) : subStart(n) - 1, s));
          } else s = nextSub(n);
        }
      }
      if (!branch) n = pin ?? takeN();
      curN = n;
      stem = applyPattern(pattern(), n, s, f);
      ns.push(n);
      k++;
    }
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
      pinned: pin !== null,
      dstDir: mode === 'rename' ? f.dir : destDir,
      status: 'pending',
      message: '',
    };
  });
  S.autoCount = k;
  S.nRange = ns.length ? [Math.min(...ns), Math.max(...ns)] : null;
  S.planOk = false;
}

const numberDir = () => (S.settings.mode === 'rename' ? S.settings.srcDir : S.settings.destDir);
const subKey = (n) => `${numberDir()}|${pattern()}|${S.settings.digits}|${S.settings.subSep}|${n}`;
// 番号 n の枝番の開始値 = 保存先にある最大の枝番 + 1
function subStart(n) {
  const v = S.subNext.get(subKey(n));
  return v == null ? 1 : v;
}
let subFetching = false;
async function ensureSubNext() {
  if (subFetching || !numberDir()) return;
  const need = [...new Set(S.plan.filter((p) => p.branch).map((p) => p.n))].filter((n) => !S.subNext.has(subKey(n)));
  if (!need.length) return;
  subFetching = true;
  try {
    for (const n of need) {
      const search = patternWithS()
        .split('{n}')
        .join(pad(n, S.settings.digits))
        .split('{s}')
        .join((S.settings.subSep ?? '_') + '{n}');
      const max = await api.maxNumber(numberDir(), search);
      S.subNext.set(subKey(n), max === null ? 1 : max + 1);
    }
  } finally {
    subFetching = false;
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
      overrides: [...S.overrides],
      conflictOv: [...S.conflictOv],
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
  S.overrides = new Map(ss.overrides || []);
  S.conflictOv = new Map(ss.conflictOv || []);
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
  renderItems();
  renderPreview();
  renderNaming();
  renderPlan();
  checkPlan();
  const selectable = S.view.filter((f) => !S.holds.has(f.path)).length;
  $('#selCount').textContent = `チェック ${S.plan.length} / ${selectable}`;
  saveSessionSoon();
  $('#btnAll').disabled = S.plan.length === selectable;
  $('#btnNone').disabled = S.selected.size === 0;
  const heldN = S.files.filter((f) => S.holds.has(f.path)).length;
  $('#counts').textContent = `${S.view.length}${S.view.length !== S.files.length ? `/${S.files.length}` : ''} 件 · チェック ${S.selected.size}${S.marked.size ? ` · 範囲選択 ${S.marked.size}` : ''}${heldN ? ` · 除外 ${heldN}` : ''}`;
}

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
    '<div class="thumb"><img loading="lazy" decoding="async" alt=""></div><div class="name"></div>' +
    '<div class="foot"><div class="newname"></div>' +
    '<button class="cfbtn" tabindex="-1" hidden></button>' +
    '<button class="brbtn" tabindex="-1" title="枝番にする: 直前の画像の番号に _01, _02… を付ける (B)">枝番</button></div>' +
    '<div class="badge" hidden></div>' +
    '<button class="incbtn" tabindex="-1"></button>';
  c.querySelector('.cfbtn').addEventListener('click', () => cycleConflict(f.path));
  c.querySelector('.brbtn').addEventListener('click', () => toggleBranchOf(f.path));
  c.querySelector('.incbtn').addEventListener('click', () => toggleIncluded(f.path));
  return c;
}
function makeRow(f) {
  const r = el('div', 'row');
  r.dataset.path = f.path;
  r.innerHTML =
    '<div class="rnum"><button class="incbtn" tabindex="-1"></button><span></span></div>' +
    '<div class="rthumb" draggable="true"><img loading="lazy" decoding="async" alt=""></div>' +
    '<div class="rname"><div></div><div class="rmeta"><span class="held-tag" hidden>除外</span><span class="m"></span></div></div>' +
    '<div class="rpin"><input class="num" tabindex="-1" inputmode="numeric" autocomplete="off" spellcheck="false" title="この画像の番号を指定 (空欄で自動)"></div>' +
    '<div class="rbr"><button class="brbtn" tabindex="-1" title="枝番にする: 直前の画像の番号に _01, _02… を付ける (B)">枝番</button>' +
    '<input class="num subpin" tabindex="-1" inputmode="numeric" autocomplete="off" spellcheck="false" title="枝番の数値を指定 (Shift+B / 空欄で自動)"></div>' +
    '<div class="rnew"><input tabindex="-1" spellcheck="false" autocomplete="off"><span class="ext"></span><button class="cfbtn" tabindex="-1" hidden></button></div>' +
    '<button class="rreset" tabindex="-1" title="自動の名前に戻す" hidden>↺</button>' +
    '<div class="rmsg" hidden></div>';
  const input = r.querySelector('.rnew input');
  input.addEventListener('focus', () => {
    S.focus = f.path;
    renderPreview();
    markFocus();
  });
  input.addEventListener('input', () => {
    const v = input.value;
    if (v === '') S.overrides.delete(f.path);
    else {
      S.overrides.set(f.path, v);
      S.selected.add(f.path);
    }
    render();
  });
  r.querySelector('.brbtn').addEventListener('click', () => toggleBranchOf(f.path));
  r.querySelector('.cfbtn').addEventListener('click', () => cycleConflict(f.path));
  r.querySelector('.incbtn').addEventListener('click', () => toggleIncluded(f.path));
  const pinInput = r.querySelector('.rpin input');
  numericInput(pinInput, { min: 0, max: 99999, allowEmpty: true });
  pinInput.addEventListener('focus', () => {
    S.focus = f.path;
    renderPreview();
    markFocus();
  });
  pinInput.addEventListener('input', () => setPin(f.path, pinInput.value));
  const subInput = r.querySelector('.subpin');
  numericInput(subInput, { min: 0, max: 9999, allowEmpty: true });
  subInput.addEventListener('focus', () => {
    S.focus = f.path;
    renderPreview();
    markFocus();
  });
  subInput.addEventListener('input', () => setSubPin(f.path, subInput.value));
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
  const planBy = new Map(S.plan.map((p, i) => [p.src, { ...p, i }]));
  const nodes = [];
  if (list) {
    if (!listHead) {
      listHead = el('div', 'lhead');
      listHead.append(el('div', '', '#'), el('div', '', '画像'), el('div', '', '現在の名前'), el('div', '', '番号'), el('div', '', '枝番'), el('div', '', '新しい名前 (入力で個別指定)'), el('div'));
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
      node.querySelector('.rnum span').textContent = p ? p.i + 1 : '';
      const pinIn = node.querySelector('.rpin input');
      if (document.activeElement !== pinIn) pinIn.value = S.pins.has(f.path) ? S.pins.get(f.path) : '';
      pinIn.placeholder = p && p.n !== null && !p.pinned ? pad(p.n, S.settings.digits) : '';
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
      const badge = node.querySelector('.badge');
      const nn = node.querySelector('.newname');
      badge.hidden = !p;
      badge.textContent = p ? p.i + 1 : '';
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
    // ✓ = この画像が処理されるか (選択モードでは「選択中かつ除外していない」)
    const inc = node.querySelector('.incbtn');
    const on = !held && sel;
    inc.classList.toggle('on', on);
    inc.title = held ? '除外中 (クリックで除外を解除してチェック)' : 'チェック = 処理する (Enter で切り替え)';
    const incState = held ? 'held' : on ? 'on' : 'off';
    if (inc._state !== incState) {
      inc.innerHTML = on ? '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>' : held ? '除外' : '';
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
      cf.textContent = { stop: '同名あり', overwrite: '上書き', free: '空き番号' }[pol];
      cf.dataset.pol = pol;
      cf.classList.toggle('own', S.conflictOv.has(f.path));
      cf.title = `${p.freedFrom || p.name} が既にあります。クリック / O キーで 止める → 上書き → 空き番号 を切り替え`;
    }
    nodes.push(node);
  }
  // 並びが変わったときだけ DOM を入れ替える (入力中のフォーカスを失わないため)
  const cur = box.children;
  const same = cur.length === nodes.length && nodes.every((n, i) => cur[i] === n);
  if (!same) box.replaceChildren(...nodes);
  markFocus();
  for (const k of cardCache.keys()) if (!S.knownPaths.has(k)) cardCache.delete(k);
  for (const k of rowCache.keys()) if (!S.knownPaths.has(k)) rowCache.delete(k);
  $('#empty').hidden = S.view.length > 0;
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
  $('#counterN').classList.toggle('dim', !hasN());
  $('#counterS').classList.toggle('dim', !hasN());
  // 枝番の付き方の例 (名前に {s} が無ければ末尾に付く)
  const ex = $('#subExample');
  if (hasN()) {
    const f = { name: 'capture.png', ext: '', mtimeMs: Date.now() };
    const n = num('start');
    ex.replaceChildren('例: ', applyPattern(pattern(), n, null, f), ' → ', el('b', '', applyPattern(pattern(), n, 1, f)));
    ex.title = hasS() ? '「枝番位置」の場所に枝番が入ります' : '名前の末尾に枝番が付きます (途中に入れるには「枝番位置」を置く)';
  } else ex.replaceChildren('名前に番号が無いと使えません');
  // 未選択時だけ次に付く名前の見本を出す (選択中は確認リストに表示される)
  const nn = $('#nextName');
  nn.hidden = S.plan.length > 0;
  if (!nn.hidden) {
    const f = { name: 'capture.png', ext: '.png', mtimeMs: Date.now() };
    nn.replaceChildren('次の名前: ', el('b', '', applyPattern(pattern(), num('start'), null, f) + f.ext));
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
  const owNote = (ow ? ` · ${ow} 件は上書き` : '') + (fr ? ` · ${fr} 件は空き番号で保存` : '');
  msg.className = ow ? 'warn' : '';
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
    msg.textContent = (mode === 'rename' ? `${names} に名前を変更します` : `${names} を保存先へ${MODE_LABEL[mode]}します`) + owNote + heldNote;
  }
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
  let res;
  try {
    res = await api.check(S.plan.map(toIo), mode);
    // 「空き番号」の画像は、空いている枝番の名前に置き換える
    const taken = S.plan.map((p) => p.name);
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
  res.forEach((r, i) => {
    S.plan[i].status = r.status;
    S.plan[i].message = r.message;
    S.plan[i].conflict = ['exists', 'overwrite', 'free'].includes(r.status);
  });
  S.planOk = res.every((r) => runnable(r.status) || r.status === 'same') && res.some((r) => runnable(r.status));
  renderPlan();
  renderItems();
}

// 保存先の既存ファイルから続きの番号を求める (枝番付きのファイルも数える)
async function refreshNextNumber() {
  if (!S.settings.autoNext || !hasN() || !numberDir()) return;
  const max = await api.maxNumber(numberDir(), patternWithS());
  const next = max === null ? 1 : max + 1;
  S.subNext.clear();
  if (next !== num('start')) setCounters({ start: next });
  render();
}
const refreshNextNumberSoon = debounce(refreshNextNumber, 250);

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
  // 自動で振った番号 (指定番号・枝番以外) の最大値 → 次の開始番号
  const autoNs = S.plan.filter((p) => p.n !== null && !p.pinned && !p.branch).map((p) => p.n);
  const autoMax = autoNs.length ? Math.max(...autoNs) : null;
  const before = { start: num('start'), branches: [...S.branches], pins: [...S.pins], subPins: [...S.subPins] };
  // 移動後のカーソル: 処理した画像の後ろにある残りの画像
  const done0 = new Set(plan.map((p) => p.src));
  const lastIdx = Math.max(-1, ...S.view.map((f, i) => (done0.has(f.path) ? i : -1)));
  const nextPath = (S.view.slice(lastIdx + 1).find((f) => !done0.has(f.path)) || S.view.find((f) => !done0.has(f.path)))?.path ?? null;

  S.busy = true;
  renderPlan();
  let res;
  try {
    res = await api.execute(plan.map(toIo), mode);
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
    S.focus = map.get(S.focus) || S.focus;
    S.anchor = map.get(S.anchor) || S.anchor;
  } else if (mode === 'move') {
    S.focus = S.anchor = nextPath;
  }

  S.counterStack.push(before);
  res.done.forEach((d) => {
    S.branches.delete(d.src);
    S.pins.delete(d.src);
    S.subPins.delete(d.src);
    S.conflictOv.delete(d.src);
  });
  // 自動で使った最大の番号の次へ (自動採番なら保存先から再計算される)
  if (hasN() && autoMax !== null) setCounters({ start: Math.max(num('start'), autoMax + 1) });
  S.subNext.clear();
  await loadDir();
  await refreshNextNumber();
  const where = mode === 'rename' ? '' : ` → ${S.settings.destDir}`;
  const ow = res.done.filter((d) => d.backup).length;
  status(`${n} 件を${MODE_LABEL[mode]}しました${ow ? ` (上書き ${ow} 件)` : ''}${where}  (Ctrl+Z で元に戻せます)`, 'ok');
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

async function undo() {
  const res = await api.undo();
  if (!res.ok) {
    status(res.error, 'error');
    return;
  }
  if (res.mode !== 'copy') {
    res.done.forEach((d) => S.ownOutputs.add(d.src));
    const back = res.done.map((d) => d.src);
    for (const p of back) S.selected.add(p);
    S.focus = S.anchor = back[back.length - 1];
    const map = new Map(res.done.map((d) => [d.dst, d.src]));
    S.manualOrder = S.manualOrder.map((p) => map.get(p) || p);
  }
  if (res.kind === 'exec') {
    const c = S.counterStack.pop();
    if (c) {
      setCounters({ start: c.start });
      S.branches = new Set(c.branches);
      S.pins = new Map(c.pins);
      S.subPins = new Map(c.subPins || []);
    }
  }
  S.subNext.clear();
  await loadDir();
  await refreshNextNumber();
  status(`${res.count} 件の${res.kind === 'dup' ? '複製' : MODE_LABEL[res.mode]}を元に戻しました${res.restored ? ` (上書き前のファイル ${res.restored} 件を復元)` : ''}`, 'ok');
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
  for (const f of t) on ? S.branches.add(f.path) : S.branches.delete(f.path);
  render();
  status(on ? `${t.length} 件を枝番にしました` : `${t.length} 件の枝番を解除しました`);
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
function focusRowInput(p, col = 'name') {
  const input = rowCache.get(p)?.querySelector(col === 'pin' ? '.rpin input' : col === 'sub' ? '.subpin' : '.rnew input');
  if (!input) return;
  input.focus();
  input.select();
  rowCache.get(p).scrollIntoView({ block: 'nearest' });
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
  const s = $('#srcPath');
  const d = $('#destPath');
  s.textContent = S.settings.srcDir || 'クリックしてキャプチャのフォルダを選択';
  s.title = S.settings.srcDir || '';
  s.classList.toggle('unset', !S.settings.srcDir);
  d.textContent = S.settings.destDir || 'クリックして保存先を選択';
  d.title = S.settings.destDir || '';
  d.classList.toggle('unset', !S.settings.destDir);
  $('#btnSrcOpen').disabled = !S.settings.srcDir;
  $('#btnDestOpen').disabled = !S.settings.destDir;
  $('#btnSwap').disabled = !S.settings.destDir || !S.settings.srcDir;
  $('#destRow').classList.toggle('disabled', S.settings.mode === 'rename');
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
      b.append(el('b', '', basename(d)), el('small', '', d));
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
  if (!m.hidden) renderRecentDests();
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

  // 並べ替えドラッグ
  let dragPaths = null;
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
    const input = e.target.closest('.row .rnew input, .row .rpin input, .row .subpin');
    if (!input || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey) return; // Ctrl+Enter などは全体のショートカットへ
    const col = input.closest('.rpin') ? 'pin' : input.classList.contains('subpin') ? 'sub' : 'name';
    const p = input.closest('.row').dataset.path;
    const i = S.view.findIndex((f) => f.path === p);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = S.view[i + (e.key === 'ArrowUp' ? -1 : 1)];
      if (n) {
        S.focus = S.anchor = n.path;
        focusRowInput(n.path, col);
      }
    } else if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      input.blur();
      box.focus();
      render();
    } else return;
    e.stopPropagation();
  });
  box.addEventListener('focusout', (e) => {
    if (e.target.closest('.row input')) setTimeout(render, 0);
  });

  // プレビューから外部アプリ (Excel 等) へドラッグ
  $('#previewImg').addEventListener('dragstart', (e) => {
    e.preventDefault();
    const files = S.selected.size > 1 ? selectedInOrder().map((f) => f.path) : [currentFile()?.path].filter(Boolean);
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
  $('#btnReload').onclick = () => loadDir();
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
  document.querySelectorAll('#filterBar .chips').forEach((g) => {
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
      S.subNext.clear();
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
  $('#btnRecent').onclick = (e) => {
    e.stopPropagation();
    toggleRecent();
  };
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#recentMenu, #btnRecent')) toggleRecent(false);
  });
  $('#btnExec').onclick = execute;
  $('#btnReview').onclick = () => setViewMode('list');
  $('#btnHold').onclick = toggleHold;
  $('#btnDup').onclick = duplicate;
  $('#btnTrash').onclick = trash;
  $('#btnUndo').onclick = undo;

  $('#viewerImg').onclick = (e) => {
    e.stopPropagation();
    $('#viewer').classList.toggle('actual');
  };
  $('#viewer').onclick = closeViewer;
  $('#btnHelp').onclick = () => ($('#help').hidden = false);
  $('#btnHelpClose').onclick = () => ($('#help').hidden = true);
  $('#btnCheckUpdate').onclick = () => api.checkUpdate();
  api.onUpdate(renderUpdate);
  api.updateState().then(renderUpdate);

  $('#items').addEventListener('scroll', () => saveSessionSoon(), { passive: true });
  api.onChanged(() => loadDir({ detectNew: true }));
  window.addEventListener('focus', () => loadDir({ detectNew: true }));
  document.addEventListener('keydown', onKey);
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
    if (k === 'Escape' || k === 'Enter') $('#help').hidden = true;
    return;
  }
  if (!$('#recentMenu').hidden && k === 'Escape') return toggleRecent(false);
  if (!$('#viewer').hidden) {
    if (k === 'Escape' || k === ' ') closeViewer();
    else if (k === 'ArrowLeft' || k === 'ArrowUp') viewerStep(-1);
    else if (k === 'ArrowRight' || k === 'ArrowDown') viewerStep(1);
    else return;
    e.preventDefault();
    return;
  }
  if (k === 'F5') return e.preventDefault(), loadDir();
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
  // F2: カーソルの画像の新しい名前 (一覧表示で編集) / N: 番号
  if (!inField && k === 'F2') {
    e.preventDefault();
    const f = currentFile();
    if (!f) return;
    if (S.settings.viewMode !== 'list') setViewMode('list');
    return focusRowInput(f.path, 'name');
  }
  if (!inField && !ctrl && lk === 'n') {
    e.preventDefault();
    const f = currentFile();
    if (!f || !hasN()) return;
    if (S.settings.viewMode !== 'list') setViewMode('list');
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
    if (S.settings.viewMode !== 'list') setViewMode('list');
    return focusRowInput(f.path, 'sub');
  }
  if (!ctrl && lk === 'b') return e.preventDefault(), toggleBranch();
  if (!ctrl && lk === 'o') return e.preventDefault(), S.focus && cycleConflict(S.focus);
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
  document.querySelectorAll('#filterBar .chips').forEach((g) => {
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
    if (input.closest('.row')) return; // 一覧の番号欄では ↑↓ は行移動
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
  $('#pattern').value = s.pattern;
  for (const id of ['start', 'digits', 'subDigits']) $('#' + id).value = s[id];
  document.querySelectorAll('input[name="subSep"]').forEach((r) => (r.checked = r.value === (s.subSep ?? '_')));
  renderAutoStart();
  $('#autoSelectNew').checked = s.autoSelectNew;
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
  await loadDir();
  await refreshNextNumber();
  $('#items').focus();
}

init();
