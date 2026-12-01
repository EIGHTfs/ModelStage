// test/alpha-mask.test.mjs —— 主图 + _AlphaTex 遮罩合成
//
// 背景：明日方舟部分包的主图是 ETC_RGB4（无 alpha），透明度在 Material 引用的
//   `_AlphaTex` 里。不合成的话产物 alpha 恒为 255 ⇒ 本应透明的地方显示成黑块。
//
// 为什么配对只认 Material 的 PPtr 而不认名字：同名资源在包里可以有多份且内容不同
//   （实测 `char_x` / `char_x[alpha]` 各 2 份、md5 各异）—— 名字无法唯一标识。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'unity-spine-bundle');

function loadLib() {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'plugin.json'), 'utf8'));
  const ctx = {
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    TextDecoder, TextEncoder, setTimeout, clearTimeout,
  };
  ctx.globalThis = ctx; ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  for (const rel of manifest.files.filter((f) => f.startsWith('lib/'))) {
    const abs = path.join(PLUGIN, rel);   // rel 已含 lib/ 前缀
    if (fs.existsSync(abs)) vm.runInContext(fs.readFileSync(abs, 'utf8'), ctx, { filename: rel });
  }
  return ctx.__ULB__;
}

const NS = loadLib();
const EX = NS.extract;

/** 造一张纯色 RGBA（alpha 固定） */
function makeRgba(w, h, r, g, b, a) {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b; out[i * 4 + 3] = a;
  }
  return out;
}

test('尺寸一致：灰度值直接写进 alpha，RGB 不动', () => {
  const base = makeRgba(2, 2, 10, 20, 30, 255);
  // 遮罩：左上 0、右上 128、左下 255、右下 64（灰度三通道相同，只取 R）
  const mask = new Uint8Array([
    0, 0, 0, 255, 128, 128, 128, 255,
    255, 255, 255, 255, 64, 64, 64, 255,
  ]);
  const { rgba, scaled } = EX.applyAlphaMask(base, 2, 2, mask, 2, 2);
  assert.equal(scaled, false);
  assert.deepEqual(
    [rgba[3], rgba[7], rgba[11], rgba[15]],
    [0, 128, 255, 64],
    'alpha 应取遮罩的 R 通道',
  );
  // RGB 必须原样保留
  assert.deepEqual([rgba[0], rgba[1], rgba[2]], [10, 20, 30]);
  // 不能原地改调用方的数组（避免上游复用时被污染）
  assert.equal(base[3], 255, '原数组必须不变');
});

test('尺寸不一致：最近邻放大（不插值，取最近那个像素的遮罩值）', () => {
  // 2x2 主图 ← 1x1 遮罩（值 77）⇒ 四格都应是 77
  const base = makeRgba(2, 2, 1, 2, 3, 255);
  const mask = new Uint8Array([77, 77, 77, 255]);
  const { rgba, scaled } = EX.applyAlphaMask(base, 2, 2, mask, 1, 1);
  assert.equal(scaled, true, '尺寸不同必须报 scaled（供上层记 warn）');
  assert.deepEqual([rgba[3], rgba[7], rgba[11], rgba[15]], [77, 77, 77, 77]);
});

test('尺寸不一致：最近邻缩小（4x4 主图 ← 2x2 遮罩）', () => {
  const base = makeRgba(4, 4, 9, 9, 9, 255);
  // 2x2 遮罩：左上 10、右上 20、左下 30、右下 40
  const mask = new Uint8Array([
    10, 10, 10, 255, 20, 20, 20, 255,
    30, 30, 30, 255, 40, 40, 40, 255,
  ]);
  const { rgba, scaled } = EX.applyAlphaMask(base, 4, 4, mask, 2, 2);
  assert.equal(scaled, true);
  // 4x4 的左上 2x2 区域 → 遮罩 (0,0)=10；右上 2x2 → (1,0)=20；左下 → 30；右下 → 40
  assert.equal(rgba[(0 * 4 + 0) * 4 + 3], 10, '左上');
  assert.equal(rgba[(0 * 4 + 3) * 4 + 3], 20, '右上');
  assert.equal(rgba[(3 * 4 + 0) * 4 + 3], 30, '左下');
  assert.equal(rgba[(3 * 4 + 3) * 4 + 3], 40, '右下');
});

test('主图 alpha 已含真实透明像素 ⇒ 不参与合成（按内容判定，不按格式）', () => {
  // 这条守的是"避免二次乘算把正确 alpha 弄坏"。
  //   判据从「纹理格式表」改成「alpha 内容」后，用例也必须按内容构造：
  //   只要主图里有任何一个像素的 alpha ≠ 255，就认定它自带可用 alpha。
  const withRealAlpha = new Uint8Array([0, 0, 0, 255, 0, 0, 0, 128, 0, 0, 0, 255, 0, 0, 0, 255]);
  assert.equal(EX.alphaIsEffective(withRealAlpha), true, '含半透明像素 ⇒ 有效，不该再合成');

  const allOpaqueRgba32 = new Uint8Array([9, 9, 9, 255, 8, 8, 8, 255, 7, 7, 7, 255, 6, 6, 6, 255]);
  assert.equal(EX.alphaIsEffective(allOpaqueRgba32), false,
    'RGBA32 但 alpha 全 255 ⇒ 视为无可用 alpha（实测就有这种包，透明度在 _AlphaTex 灰度里）');

  assert.equal(EX.alphaIsEffective(new Uint8Array(0)), false, '空数据按无有效 alpha');
});

test('collectAlphaPairs：无 Material 的包返回空表（零影响）', () => {
  // 用一个空 sf 骨架模拟"没有 Material class"的包
  const fakeSf = { types: [], objects: [], bytes: new Uint8Array(0) };
  const pairs = EX.collectAlphaPairs(fakeSf);
  assert.equal(pairs.size, 0);
});
