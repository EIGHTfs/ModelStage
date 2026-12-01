// test/camera-capability.test.mjs —— 相机语义（capabilities.camera）真的进入决定路径
//
// 这个文件钉的是"声明被消费"这件事本身：
//   契约里早就写了 camera: 'ortho-2d' | 'orbit-3d'，但此前没有任何代码按它分流 ——
//   拖动永远走平移。若哪天有人把分流改回写死，这里的用例必须变红。
//
// 同时守住红线：2D 面的五条转发与 limitsFor 的 {min,max} 形状一个字段都不许多。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CAMERA_SEMANTICS, createCameraBridge, readCameraSemantics,
} from '../src/web/render/interaction.js';
import { CAMERA, limitsFor } from '../src/web/render/camera/constants.js';
import { createThreeRenderer } from '../src/web/render/demo-3d.js';

/** 造一个能记录调用的相机（默认只有 2D 五件事） */
function makeCamera({ orbit = false } = {}) {
  const calls = [];
  const camera = {
    calls,
    zoomStep: (dir) => { calls.push(['zoomStep', dir]); return 1.1; },
    zoomTo: (scale) => { calls.push(['zoomTo', scale]); return scale; },
    panBy: (dx, dy) => { calls.push(['panBy', dx, dy]); return null; },
    reset: () => { calls.push(['reset']); return 1; },
    scale: () => 1,
    note: (message) => { calls.push(['note', message]); },
  };
  if (orbit) camera.orbitBy = (dx, dy) => { calls.push(['orbitBy', dx, dy]); return { yaw: dx, pitch: dy }; };
  return camera;
}

// ------------------------------------------------------------------ 语义归一

test('语义归一：缺失/未知一律当 2D，只有 orbit-3d 才走 3D', () => {
  assert.equal(readCameraSemantics({ cameraCapability: 'orbit-3d' }), CAMERA_SEMANTICS.ORBIT_3D);
  assert.equal(readCameraSemantics({ cameraCapability: 'ortho-2d' }), CAMERA_SEMANTICS.ORTHO_2D);
  assert.equal(readCameraSemantics({}), CAMERA_SEMANTICS.ORTHO_2D, '门面没声明时必须按 2D 兜底');
  assert.equal(readCameraSemantics(null), CAMERA_SEMANTICS.ORTHO_2D);
  assert.equal(readCameraSemantics({ cameraCapability: 'orbit' }), CAMERA_SEMANTICS.ORTHO_2D, '近似值不许被当成 3D');
  // 门面用 getter/函数动态给值（切面后语义变化）
  assert.equal(readCameraSemantics({ cameraCapability: () => 'orbit-3d' }), CAMERA_SEMANTICS.ORBIT_3D);
  assert.equal(readCameraSemantics({ cameraCapability: () => { throw new Error('x'); } }), CAMERA_SEMANTICS.ORTHO_2D);
});

// ------------------------------------------------------------------ 桥的分流

test('2D 面：拖动仍然走平移（行为红线，改造前后逐字一致）', () => {
  const camera = makeCamera();
  const bridge = createCameraBridge({ camera, cameraCapability: 'ortho-2d' });
  bridge.panBy(12, -8);
  assert.deepEqual(camera.calls, [['panBy', 12, -8]], '2D 面必须调用 panBy');
  assert.equal(bridge.semantics, CAMERA_SEMANTICS.ORTHO_2D);
});

test('旧门面（完全没有 cameraCapability）：按 2D 兜底，不静默切成 3D', () => {
  const camera = makeCamera({ orbit: true });
  const bridge = createCameraBridge({ camera });
  bridge.panBy(5, 5);
  assert.deepEqual(camera.calls, [['panBy', 5, 5]], '没有声明就不许走 orbit');
});

test('3D 面：拖动转发到 orbitBy，且不再调 panBy', () => {
  const camera = makeCamera({ orbit: true });
  const bridge = createCameraBridge({ camera, cameraCapability: 'orbit-3d' });
  bridge.panBy(30, -10);
  assert.deepEqual(camera.calls, [['orbitBy', 30, -10]], '3D 面必须走轨道分支');
  assert.equal(bridge.semantics, CAMERA_SEMANTICS.ORBIT_3D);
});

test('3D 面但相机没有 orbitBy：忽略并留下日志（不近似成平移）', () => {
  const camera = makeCamera();
  const bridge = createCameraBridge({ camera, cameraCapability: 'orbit-3d' });
  assert.doesNotThrow(() => bridge.panBy(7, 7));
  const names = camera.calls.map((c) => c[0]);
  assert.equal(names.includes('panBy'), false, '缺能力时不许退化成平移（那是静默降级）');
  assert.equal(names.includes('note'), true, '必须留下一条可读日志');
});

test('缺能力的告警要走到外部日志出口（相机自己没挂 logger 时不能静默）', () => {
  const logs = [];
  const camera = makeCamera();
  // 相机 note 存在但内部 logger 未挂 = 真实情况下的"静默"
  camera.note = () => {};
  const bridge = createCameraBridge(
    { camera, cameraCapability: 'orbit-3d' },
    { log: (message, level) => logs.push([level, message]) },
  );
  bridge.panBy(1, 1);
  assert.equal(logs.length, 1, '必须有一条告警');
  assert.equal(logs[0][0], 'warn');
  assert.match(logs[0][1], /orbitBy/, '告警要说明缺的是什么能力');
});

test('门面式探针：hasOrbit() 说了算（2D 相机被包成固定形状代理时不误判）', () => {
  const realCamera = makeCamera();          // 只有 2D 方法
  const proxy = {
    panBy: (...a) => realCamera.panBy(...a),
    orbitBy: () => null,                    // 代理上键总存在
    hasOrbit: () => false,
  };
  const bridge = createCameraBridge({ camera: proxy, cameraCapability: 'orbit-3d' });
  bridge.panBy(3, 4);
  assert.deepEqual(realCamera.calls.map((c) => c[0]).includes('panBy'), false, 'hasOrbit=false 时不许调 panBy');
  const orbitProxy = { ...proxy, hasOrbit: () => true, orbitBy: (dx, dy) => realCamera.calls.push(['orbitBy', dx, dy]) };
  createCameraBridge({ camera: orbitProxy, cameraCapability: 'orbit-3d' }).panBy(9, 9);
  assert.deepEqual(realCamera.calls.at(-1), ['orbitBy', 9, 9]);
});

test('切面后同一座桥自动换策略（语义是每次调用现取，不是构造时定死）', () => {
  const camera = makeCamera({ orbit: true });
  let capability = 'ortho-2d';
  const stage = { camera, get cameraCapability() { return capability; } };
  const bridge = createCameraBridge(stage);
  bridge.panBy(1, 1);
  capability = 'orbit-3d';
  bridge.panBy(2, 2);
  assert.deepEqual(camera.calls.map((c) => c[0]), ['panBy', 'orbitBy']);
});

// ------------------------------------------------------------------ 边界承载体

test('limitsFor：2D 面返回形状仍只有 min/max（多一个字段都算回归）', () => {
  for (const kind of ['spine', 'live2d']) {
    const limits = limitsFor(kind);
    assert.deepEqual(Object.keys(limits).sort(), ['max', 'min'], `${kind} 的 limits 形状必须只有 min/max`);
  }
  assert.equal(limitsFor('spine').min, CAMERA.MIN, 'spine 下限必须还是引擎值');
  assert.equal(limitsFor('spine').max, CAMERA.MAX, 'spine 上限必须还是引擎值');
});

test('limitsFor：3D 面额外带距离/俯仰边界（结构就位，数值来自常量单一来源）', () => {
  const limits = limitsFor('three');
  assert.ok(limits.orbit, '三维面必须带 orbit 边界承载位');
  assert.equal(typeof limits.orbit.distance.min, 'number');
  assert.equal(typeof limits.orbit.distance.max, 'number');
  assert.equal(typeof limits.orbit.polar.min, 'number');
  assert.equal(typeof limits.orbit.polar.max, 'number');
  assert.ok(limits.orbit.polar.min < limits.orbit.polar.max, '俯仰下界必须小于上界');
  assert.ok(limits.orbit.distance.min < limits.orbit.distance.max);
});

// ------------------------------------------------------------------ 占位渲染面

test('三维占位面：契约形状齐备，且可以装载/卸载而不炸', async () => {
  const notes = [];
  const renderer = createThreeRenderer({ log: (message) => notes.push(message) });
  assert.equal(renderer.id, 'three');
  assert.equal(renderer.kind, 'three');
  assert.equal(renderer.capabilities.camera, 'orbit-3d', '占位面必须声明轨道相机');
  assert.deepEqual(renderer.capabilities.settings, [], '没有实现就不许声明设置项');
  assert.equal(typeof renderer.camera.orbitBy, 'function');
  assert.equal(typeof renderer.unmount, 'function');
  assert.equal(typeof renderer.dispose, 'function');

  const info = await renderer.mount({ state: 'ready', kind: 'three' }, { canvas: null });
  assert.equal(info.kind, 'three');
  assert.equal(renderer.isActive(), true);

  // orbitBy 会按 ORBIT 的俯仰边界钳制（证明 limitsFor 的 3D 结构真的被读到了）
  const limits = limitsFor('three');
  renderer.camera.orbitBy(10, 999);
  assert.equal(renderer.camera.orbitState().pitch, limits.orbit.polar.max);
  renderer.unmount();
  assert.equal(renderer.isActive(), false);
  renderer.dispose();
  assert.deepEqual(renderer.camera.orbitState(), { yaw: 0, pitch: 0, distance: 1 });
  assert.ok(notes.length > 0, '占位面应当留下可读日志');
});
