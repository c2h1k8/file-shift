'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { assignNumbers } = require('../src/renderer/numbering');

const names = (items, opt) =>
  assignNumbers(items, opt).map((r) => (r.s === null ? String(r.n) : `${r.n}_${r.s}`));
const plain = {};
const b = { branch: true };
const g = (group, more) => ({ branch: true, group, ...more });

test('枝番は直前の画像の番号に付く', () => {
  assert.deepEqual(names([plain, plain, b, b, plain]), ['1', '2', '2_1', '2_2', '3']);
});

test('先頭の枝番は既存の最後の番号に続く', () => {
  assert.deepEqual(names([b, plain], { start: 3, subStart: (n) => (n === 2 ? 4 : 1) }), ['2_4', '3']);
  assert.deepEqual(names([b, b]), ['1', '1_1']);
});

test('まとめて枝番: 新しい番号の 1 から始まり、後ろは次の番号', () => {
  assert.deepEqual(names([plain, g(1), g(1), plain]), ['1', '2_1', '2_2', '3']);
  assert.deepEqual(names([g(1), g(1), g(2), g(2), plain]), ['1_1', '1_2', '2_1', '2_2', '3']);
});

test('まとめて枝番: 先頭が外れても、離れていても同じ番号', () => {
  assert.deepEqual(names([plain, g(1), plain]), ['1', '2_1', '3']);
  assert.deepEqual(names([g(1), plain, g(1), plain]), ['1_1', '2', '1_2', '3']);
});

test('まとめて枝番の後ろの B は同じ番号の続き', () => {
  assert.deepEqual(names([plain, g(1), b, plain]), ['1', '2_1', '2_2', '3']);
});

test('まとめて枝番の先頭に番号を指定すると残りも同じ番号', () => {
  assert.deepEqual(names([g(1, { pin: 5 }), g(1), plain], { start: 5 }), ['5_1', '5_2', '6']);
});

test('枝番に指定した番号は後ろの自動採番で飛ばす', () => {
  assert.deepEqual(names([plain, { branch: true, pin: 2 }, b, plain]), ['1', '2_1', '2_2', '3']);
});

test('枝番に指定した番号でも、前にある画像の番号は変えない', () => {
  assert.deepEqual(names([plain, plain, { branch: true, pin: 2 }, plain]), ['1', '2', '2_1', '3']);
});

test('枝番なしで指定した番号は前後とも飛ばす / 枝番の数値の続き', () => {
  assert.deepEqual(names([plain, plain, { pin: 2 }]), ['1', '3', '2']);
  assert.deepEqual(names([plain, { branch: true, subPin: 5 }, b]), ['1', '1_5', '1_6']);
});

test('個別名の画像は番号を使わない / auto は新しく取った番号だけ', () => {
  const r = assignNumbers([plain, { custom: true }, g(1), g(1), { pin: 9 }]);
  assert.deepEqual(r.map((x) => x.n), [1, null, 2, 2, 9]);
  assert.deepEqual(r.map((x) => x.auto), [true, false, true, false, false]);
});

const { insertShift, rangeShift, renumber } = require('../src/renderer/numbering');
const ins = { insert: true };

test('挿入: 指定した番号から連番になり、枝番は 1 から', () => {
  const opt = { start: 9, subStart: () => 4 };
  assert.deepEqual(names([{ ...ins, pin: 3 }, ins, ins], opt), ['3', '4', '5']);
  assert.deepEqual(names([ins, { ...ins, pin: 3 }, ins], opt), ['9', '3', '4']);
  assert.deepEqual(names([g(1, { ...ins, pin: 3 }), g(1, ins), ins], opt), ['3_1', '3_2', '4']);
  assert.deepEqual(names([{ pin: 3 }, plain], opt), ['3', '9']); // 挿入でなければ今まで通り
});

test('insertShift: 埋まっている番号以降だけを必要な分ずらす', () => {
  const m = (e, i) => Object.fromEntries(insertShift(e, i));
  assert.deepEqual(m([1, 2, 3, 4, 4], [3, 4]), { 3: 5, 4: 6 });
  assert.deepEqual(m([1, 2, 4], [3]), {});
  assert.deepEqual(m([1, 2, 4], [3, 4]), { 4: 5 });
  assert.deepEqual(m([1, 2], [5]), {});
});

test('rangeShift: 前へ詰めるときは残る番号にぶつからない範囲だけ', () => {
  assert.deepEqual([...rangeShift([1, 2, 3], 2, 2).map], [[2, 4], [3, 5]]);
  assert.deepEqual([...rangeShift([1, 2, 5, 6], 4, -2).map], [[5, 3], [6, 4]]);
  assert.equal(rangeShift([1, 2, 5], 5, -3).error, 'blocked');
  assert.equal(rangeShift([1, 2], 1, -2).error, 'negative');
  assert.equal(rangeShift([1, 2], 9, -1).map.size, 0);
});

test('renumber: 今の桁数を保つ', () => {
  assert.equal(renumber({ name: 'evi_004_01.png', spans: [[4, 7]] }, 6), 'evi_006_01.png');
  assert.equal(renumber({ name: 'evi_999.png', spans: [[4, 7]] }, 1000), 'evi_1000.png');
});
