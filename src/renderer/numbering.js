'use strict';
// 1 つの保存先への並びに番号・枝番を振る (画面に依存しない計算だけ。テストからも読み込む)
// items: { custom 個別名あり, pin 指定した番号, branch 枝番にする, subPin 指定した枝番, group まとめて枝番にした組, insert 挿入 } (無い値は null)
// 戻り値: { n, s, branch, cont 既存の番号に追加, auto 自動採番で新しく使った番号, inserted 挿入する新しい番号 } の配列
// insert の画像は、番号を指定した画像の後ろに続く分も連番になる (3 を指定 → 3, 4, 5…)
function assignNumbers(items, { start = 1, numbered = true, subStart = () => 1 } = {}) {
  // 番号を指定した (枝番でない) 画像の番号は自動採番で使わない
  const used = new Set(items.filter((it) => numbered && !it.custom && it.pin != null && !it.branch).map((it) => it.pin));
  let nextN = start;
  const takeN = () => {
    while (used.has(nextN)) nextN++;
    used.add(nextN);
    return nextN++;
  };
  let insN = null; // 挿入の続きの番号
  const subUsed = new Map(); // 番号 -> 最後に使った枝番
  const lastSub = (n) => (subUsed.has(n) ? subUsed.get(n) : subStart(n) - 1);
  const groupN = new Map(); // 組 -> その組の番号
  // 新しい番号を取る (枝番なしの画像と、まとめて枝番の組の先頭)
  const newNumber = (it, pin, r) => {
    let n = pin;
    if (n === null && it.insert && insN !== null) {
      while (used.has(insN)) insN++;
      n = insN;
    } else if (n === null) {
      n = takeN();
      r.auto = true;
    }
    if (it.insert) {
      if (!r.auto) insN = n + 1;
      r.inserted = true;
      subUsed.set(n, 0); // 今ある同じ番号はずれるので、枝番は 1 から
    }
    used.add(n);
    return n;
  };
  let curN = null; // 直前の画像の番号
  return items.map((it) => {
    const r = { n: null, s: null, branch: false, cont: false, auto: false, inserted: false };
    if (it.custom) return r;
    const pin = numbered ? (it.pin ?? null) : null;
    if (numbered && it.branch) {
      let base = pin;
      if (it.group != null) {
        // まとめて枝番: 組の先頭で新しい番号を取り、残りは同じ番号 (間に別の画像があっても)
        if (!groupN.has(it.group)) groupN.set(it.group, newNumber(it, pin, r));
        base = pin ?? groupN.get(it.group);
      } else if (base === null) {
        // 直前の画像の番号 > 既存の最後の番号 (開始番号 - 1)
        base = curN ?? (start > 1 ? start - 1 : null);
        r.cont = curN === null && base !== null;
      }
      if (base !== null) {
        r.branch = true;
        r.n = base;
        // 指定した枝番があれば、後ろの自動の枝番はその続きから
        r.s = it.subPin ?? lastSub(base) + 1;
        subUsed.set(base, Math.max(lastSub(base), r.s));
        // 枝番に指定した番号も使用済みにする (後ろの画像が同じ番号に戻らないように)
        used.add(base);
      }
    }
    if (!r.branch) r.n = newNumber(it, pin, r);
    curN = r.n;
    return r;
  });
}

// 今ある番号 existing に inserted を割り込ませたときの 元の番号 -> ずらした後の番号 (変わるものだけ)
// 番号が埋まっているときだけ、それ以降を 1 つずつ後ろへずらす
function insertShift(existing, inserted) {
  const cur = [...new Set(existing)].sort((a, b) => a - b).map((n) => ({ from: n, to: n }));
  for (const v of [...new Set(inserted)].sort((a, b) => a - b)) {
    if (!cur.some((c) => c.to === v)) continue;
    for (const c of cur) if (c.to >= v) c.to++;
  }
  return new Map(cur.filter((c) => c.from !== c.to).map((c) => [c.from, c.to]));
}

// from 以降の番号を delta だけずらす。戻り値: { map 元の番号 -> 新しい番号, error 理由, blocker ぶつかる番号 }
function rangeShift(existing, from, delta) {
  const ns = [...new Set(existing)].sort((a, b) => a - b);
  const moved = ns.filter((n) => n >= from);
  const map = new Map(delta ? moved.map((n) => [n, n + delta]) : []);
  if (!moved.length || delta >= 0) return { map, error: null };
  if (moved[0] + delta < 0) return { map: new Map(), error: 'negative' };
  const rest = ns.filter((n) => n < from);
  const last = rest.length ? rest[rest.length - 1] : null;
  if (last !== null && moved[0] + delta <= last) return { map: new Map(), error: 'blocked', blocker: last };
  return { map, error: null };
}

// 番号だけを差し替えた名前。file: { name, spans: [[開始, 終わり]] } (桁数は今のファイル名に合わせる)
function renumber(file, n) {
  let out = '';
  let at = 0;
  for (const [a, b] of file.spans) {
    out += file.name.slice(at, a) + String(n).padStart(b - a, '0');
    at = b;
  }
  return out + file.name.slice(at);
}

if (typeof module !== 'undefined') module.exports = { assignNumbers, insertShift, rangeShift, renumber };
