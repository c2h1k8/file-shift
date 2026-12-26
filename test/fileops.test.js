'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ops = require('../src/fileops');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fileshift-'));
}
function touch(dir, name, content = name) {
  fs.writeFileSync(path.join(dir, name), content);
  return path.join(dir, name);
}
const read = (p) => fs.readFileSync(p, 'utf8');

test('listImages は画像のみ返す', async () => {
  const d = tmpdir();
  touch(d, 'a.png');
  touch(d, 'b.JPG');
  touch(d, 'c.txt');
  fs.mkdirSync(path.join(d, 'sub.png'));
  const list = await ops.listImages(d);
  assert.deepStrictEqual(list.map((f) => f.name).sort(), ['a.png', 'b.JPG']);
});

test('validateFileName', () => {
  assert.ok(ops.validateFileName('a:b.png'));
  assert.ok(ops.validateFileName('CON.png'));
  assert.ok(ops.validateFileName('abc.'));
  assert.strictEqual(ops.validateFileName('証跡_001.png'), null);
});

test('入れ替えリネーム (A↔B) が成功する', async () => {
  const d = tmpdir();
  const a = touch(d, 'a.png', 'A');
  const b = touch(d, 'b.png', 'B');
  const r = await ops.executeOps([{ src: a, dst: b }, { src: b, dst: a }], 'rename');
  assert.ok(r.ok, r.error);
  assert.strictEqual(read(a), 'B');
  assert.strictEqual(read(b), 'A');
});

test('既存ファイルとの競合は実行されない', async () => {
  const d = tmpdir();
  const a = touch(d, 'a.png', 'A');
  touch(d, 'b.png', 'B');
  const r = await ops.executeOps([{ src: a, dst: path.join(d, 'b.png') }], 'rename');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.results[0].status, 'exists');
  assert.strictEqual(read(a), 'A');
});

test('重複する移動先は dup', async () => {
  const d = tmpdir();
  const a = touch(d, 'a.png');
  const b = touch(d, 'b.png');
  const res = await ops.checkOps([{ src: a, dst: path.join(d, 'x.png') }, { src: b, dst: path.join(d, 'X.png') }], 'rename');
  assert.deepStrictEqual(res.map((r) => r.status), ['dup', 'dup']);
});

test('移動とコピー、および元に戻す相当の逆移動', async () => {
  const src = tmpdir();
  const dst = tmpdir();
  const a = touch(src, 'a.png', 'A');
  const moved = path.join(dst, 'sub', 'ev_001.png');
  let r = await ops.executeOps([{ src: a, dst: moved }], 'move');
  assert.ok(r.ok, r.error);
  assert.ok(!fs.existsSync(a));
  assert.strictEqual(read(moved), 'A');
  r = await ops.executeOps(r.done.map((d) => ({ src: d.dst, dst: d.src })), 'move');
  assert.ok(r.ok);
  assert.strictEqual(read(a), 'A');

  const c = path.join(dst, 'copy.png');
  r = await ops.executeOps([{ src: a, dst: c }], 'copy');
  assert.ok(r.ok);
  assert.strictEqual(read(c), 'A');
  assert.ok(fs.existsSync(a));
});

test('途中失敗時はロールバックされる', async () => {
  const d = tmpdir();
  const a = touch(d, 'a.png', 'A');
  const b = touch(d, 'b.png', 'B');
  // 2件目の移動先ディレクトリをファイルにして mkdir を失敗させる
  touch(d, 'blocker', 'x');
  const r = await ops.executeOps(
    [
      { src: a, dst: path.join(d, 'z.png') },
      { src: b, dst: path.join(d, 'blocker', 'y.png') },
    ],
    'move'
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(read(a), 'A');
  assert.strictEqual(read(b), 'B');
  assert.ok(!fs.existsSync(path.join(d, 'z.png')));
});

test('duplicateFiles は _copy, _copy2 を作る', async () => {
  const d = tmpdir();
  const a = touch(d, 'a.png');
  await ops.duplicateFiles([a]);
  const r = await ops.duplicateFiles([a]);
  assert.ok(r.ok);
  assert.ok(fs.existsSync(path.join(d, 'a_copy.png')));
  assert.strictEqual(r.done[0].dst, path.join(d, 'a_copy2.png'));
});

test('maxNumber はパターンに合う最大番号を返す', async () => {
  const d = tmpdir();
  touch(d, 'TC01_001.png');
  touch(d, 'TC01_012.png');
  touch(d, 'TC02_050.png');
  touch(d, 'other.png');
  assert.strictEqual(await ops.maxNumber(d, 'TC01_{n}'), 12);
  assert.strictEqual(await ops.maxNumber(d, 'TC03_{n}'), null);
  assert.strictEqual(await ops.maxNumber(d, 'fixed'), null);
  // 枝番: evi_001_{n} で 001 グループ内の最大枝番
  touch(d, 'evi_001_01.png');
  touch(d, 'evi_001_03.png');
  touch(d, 'evi_002_09.png');
  assert.strictEqual(await ops.maxNumber(d, 'evi_001_{n}'), 3);
  assert.strictEqual(await ops.maxNumber(d, 'evi_{n}_{s}'), 2);
  // {s} は枝番なし (evi_004) にも一致する
  touch(d, 'evi_004.png');
  touch(d, 'evi_003_02.png');
  assert.strictEqual(await ops.maxNumber(d, 'evi_{n}{s}'), 4);
});

test('上書き: 既存ファイルは退避され、戻せる', async () => {
  const d = tmpdir();
  const bk = tmpdir();
  const a = touch(d, 'new.png', 'NEW');
  const old = touch(d, 'evi_002.png', 'OLD');
  let r = await ops.executeOps([{ src: a, dst: old }], 'rename');
  assert.strictEqual(r.ok, false);
  const chk = await ops.checkOps([{ src: a, dst: old }], 'rename', { overwrite: true });
  assert.strictEqual(chk[0].status, 'overwrite');
  r = await ops.executeOps([{ src: a, dst: old }], 'rename', { overwrite: true, backupDir: bk });
  assert.ok(r.ok, r.error);
  assert.strictEqual(read(old), 'NEW');
  assert.strictEqual(read(r.done[0].backup), 'OLD');
  // 元に戻す相当: 逆移動して退避を戻す
  await ops.executeOps([{ src: old, dst: a }], 'move');
  await ops.moveFile(r.done[0].backup, old);
  assert.strictEqual(read(a), 'NEW');
  assert.strictEqual(read(old), 'OLD');
});

test('上書きコピー + 失敗時は退避を戻す', async () => {
  const d = tmpdir();
  const bk = tmpdir();
  const a = touch(d, 'a.png', 'A');
  const old = touch(d, 'b.png', 'OLD');
  const r = await ops.executeOps([{ src: a, dst: old }], 'copy', { overwrite: true, backupDir: bk });
  assert.ok(r.ok, r.error);
  assert.strictEqual(read(old), 'A');
  assert.strictEqual(read(r.done[0].backup), 'OLD');
  // 失敗ケース: 2件目のコピー先ディレクトリが作れない → 1件目の上書きも戻る
  const d2 = tmpdir();
  const x = touch(d2, 'x.png', 'X');
  const tgt = touch(d2, 't.png', 'T-OLD');
  touch(d2, 'blocker', 'z');
  const r2 = await ops.executeOps(
    [
      { src: x, dst: tgt },
      { src: x, dst: path.join(d2, 'blocker', 'y.png') },
    ],
    'copy',
    { overwrite: true, backupDir: bk }
  );
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(read(tgt), 'T-OLD');
});

test('freeName は空いている枝番を返す / op ごとの上書き指定', async () => {
  const d = tmpdir();
  touch(d, 'evi_002.png');
  touch(d, 'evi_002_01.png');
  assert.strictEqual(await ops.freeName(d, 'evi_002', '.png', '_', 2), 'evi_002_02.png');
  assert.strictEqual(await ops.freeName(d, 'evi_002', '.png', '_', 2, ['evi_002_02.png']), 'evi_002_03.png');
  const a = touch(d, 'a.png');
  const b = touch(d, 'b.png');
  touch(d, 'x.png');
  touch(d, 'y.png');
  const res = await ops.checkOps(
    [
      { src: a, dst: path.join(d, 'x.png'), overwrite: true },
      { src: b, dst: path.join(d, 'y.png') },
    ],
    'rename'
  );
  assert.deepStrictEqual(res.map((r) => r.status), ['overwrite', 'exists']);
});

test('振り分け: 無いサブフォルダは作られ、作ったフォルダを返す / 空なら片付けられる', async () => {
  const src = tmpdir();
  const dest = tmpdir();
  const a = touch(src, 'a.png');
  const b = touch(src, 'b.png');
  const r = await ops.executeOps(
    [
      { src: a, dst: path.join(dest, 'TC-011', 'x_001.png') },
      { src: b, dst: path.join(dest, 'TC-012', 'x_001.png') },
    ],
    'move'
  );
  assert.ok(r.ok, r.error);
  assert.strictEqual(r.created.length, 2);
  assert.ok(fs.existsSync(path.join(dest, 'TC-011', 'x_001.png')));
  // 元に戻す相当: ファイルを戻してから空のフォルダを片付ける
  for (const d of r.done) await ops.moveFile(d.dst, d.src);
  await ops.removeEmptyDirs(r.created);
  assert.ok(!fs.existsSync(path.join(dest, 'TC-011')));
  assert.ok(!fs.existsSync(path.join(dest, 'TC-012')));
});

test('removeEmptyDirs は中身のあるフォルダを消さない / listDirs はフォルダだけ返す', async () => {
  const d = tmpdir();
  fs.mkdirSync(path.join(d, 'TC-2'));
  fs.mkdirSync(path.join(d, 'TC-10'));
  fs.mkdirSync(path.join(d, '.hidden'));
  touch(path.join(d, 'TC-2'), 'keep.png');
  touch(d, 'file.png');
  assert.deepStrictEqual(await ops.listDirs(d), [
    { name: 'TC-2', files: 1 },
    { name: 'TC-10', files: 0 },
  ]);
  await ops.removeEmptyDirs([path.join(d, 'TC-2'), path.join(d, 'TC-10')]);
  assert.ok(fs.existsSync(path.join(d, 'TC-2', 'keep.png')));
  assert.ok(!fs.existsSync(path.join(d, 'TC-10')));
  assert.deepStrictEqual(await ops.listDirs(path.join(d, 'nothing')), []);
});

test('removeEmptyDir は空のフォルダだけ消す', async () => {
  const d = tmpdir();
  fs.mkdirSync(path.join(d, 'empty', 'inner'), { recursive: true });
  fs.mkdirSync(path.join(d, 'full'));
  touch(path.join(d, 'full'), 'evi_001.png');
  assert.strictEqual(await ops.removeEmptyDir(path.join(d, 'empty')), true);
  assert.strictEqual(await ops.removeEmptyDir(path.join(d, 'full')), false);
  assert.ok(!fs.existsSync(path.join(d, 'empty')));
  assert.ok(fs.existsSync(path.join(d, 'full', 'evi_001.png')));
});

test('numberedFiles: 番号と位置を返す (画像以外・一致しない名前は除く)', async () => {
  const d = tmpdir();
  for (const n of ['evi_002.png', 'evi_002_01.png', 'evi_003.txt', 'memo.png']) touch(d, n);
  const r = (await ops.numberedFiles(d, 'evi_{n}{s}')).sort((a, b) => a.name.length - b.name.length);
  assert.deepEqual(r.map((f) => [f.name, f.n, [...f.spans[0]]]), [['evi_002.png', 2, [4, 7]], ['evi_002_01.png', 2, [4, 7]]]);
  const d2 = tmpdir();
  touch(d2, 'evi_00201.png');
  assert.equal((await ops.numberedFiles(d2, 'evi_{n}{s}', { subSep: '' }))[0].n, 2);
});

test('executeWithShift: ずらしてから移動 / 失敗したらずらした分も戻す', async () => {
  const d = tmpdir();
  const s = tmpdir();
  touch(d, 'evi_003.png', 'A');
  touch(d, 'evi_004.png', 'B');
  touch(s, 'new.png', 'N');
  const at = (n) => path.join(d, n);
  const shift = [{ src: at('evi_003.png'), dst: at('evi_004.png') }, { src: at('evi_004.png'), dst: at('evi_005.png') }];
  const list = [{ src: path.join(s, 'new.png'), dst: at('evi_003.png') }];
  assert.equal((await ops.checkOps(list, 'move'))[0].status, 'exists');
  assert.equal((await ops.checkOps(list, 'move', { shift }))[0].status, 'ok');
  assert.equal((await ops.checkOps([{ ...list[0], dst: at('evi_005.png') }], 'move', { shift }))[0].status, 'exists');

  const bad = await ops.executeWithShift(shift, [{ src: path.join(s, 'none.png'), dst: at('evi_003.png') }], 'move');
  assert.equal(bad.ok, false);
  assert.deepEqual(fs.readdirSync(d).sort(), ['evi_003.png', 'evi_004.png']);
  assert.equal(fs.readFileSync(at('evi_003.png'), 'utf8'), 'A');

  const r = await ops.executeWithShift(shift, list, 'move');
  assert.equal(r.ok, true);
  assert.deepEqual(['evi_003.png', 'evi_004.png', 'evi_005.png'].map((n) => fs.readFileSync(at(n), 'utf8')), ['N', 'A', 'B']);
  await ops.executeOps(r.done.map((x) => ({ src: x.dst, dst: x.src })), 'move');
  assert.equal((await ops.unshift(r.shift)).ok, true);
  assert.deepEqual(fs.readdirSync(d).sort(), ['evi_003.png', 'evi_004.png']);
});
