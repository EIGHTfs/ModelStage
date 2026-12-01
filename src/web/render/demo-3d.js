// render/demo-3d.js —— 三维渲染面（id: 'three'）的**占位实现**
//
// 这个文件不画 3D，也不引 three.js/glTF：它存在的唯一目的是证明
//   「契约里预留的三维位真的插得进来」—— 能注册、能被 activate、相机语义是 orbit-3d、
//   拖动会走轨道分支而不是平移。等真写 3D 渲染时，替换本文件的 mount/render 即可，
//   注册、面元数据、相机语义分派这些外围都已经就位。
//
// 为什么让相机走统一 createCamera：3D 面的边界值（距离/俯仰）已经在
//   camera/constants.js 的 ORBIT 里备好，走同一条入口才能顺带验证那份结构的形状。
//   本面的缩放落在"距离"量级上，与 2D 的 userScale 不是一回事，覆盖值由
//   cameraKind='orbit-3d' 单独给。

import { createCamera } from './camera/index.js';

/**
 * 创建占位三维渲染器。
 * @param {{log?: (message: string, level?: 'info'|'warn'|'error') => void}} [options]
 */
export function createThreeRenderer({ log } = {}) {
  const note = (message, level = 'info') => {
    if (typeof log !== 'function') return;
    try { log(message, level); } catch { /* 日志失败不影响渲染面 */ }
  };

  /** 轨道状态：占位实现只累计角度，不产生任何画面（真实现会把它换成相机的球坐标） */
  const orbit = { yaw: 0, pitch: 0 };
  /** 占位缩放：与 2D 的 userScale 同义（这里代表"距离"） */
  let distance = 1;
  let mountedDocument = null;
  let targetCanvas = null;
  let offResize = null;

  /**
   * 把逻辑尺寸落到画布 backing store。
   *
   * 为什么占位面也要做这一步：像素尺寸由渲染器/引擎拥有（Surface 只给 geometry），
   *   不做的话画布会停在浏览器默认的 300×150，看起来"这个面根本没接上"。
   * 这里只改像素尺寸，CSS 尺寸仍由舞台的样式表决定。
   */
  function applyGeometry(handle) {
    const size = handle && handle.size;
    const dpr = handle && handle.dpr ? handle.dpr : 1;
    if (!targetCanvas || !size) return null;
    const width = Math.max(1, Math.round(size.width * dpr));
    const height = Math.max(1, Math.round(size.height * dpr));
    if (targetCanvas.width !== width) targetCanvas.width = width;
    if (targetCanvas.height !== height) targetCanvas.height = height;
    return { width, height, dpr };
  }

  const baseCamera = createCamera({
    kind: 'three',
    log: (message, level) => note(`[three] ${message}`, level),
    backend: {
      getScale: () => distance,
      setScale: (value) => { distance = value; },
      // 平移在轨道相机里没有对应动作：拖动语义由 orbitBy 承担，
      //   这里保持空实现而不是转成平移，避免"位移看起来生效但视角没动"的假象。
      pan: () => { note('pan 在轨道相机上不生效（拖动请走 orbitBy）', 'warn'); },
      resetView: () => { orbit.yaw = 0; orbit.pitch = 0; distance = 1; },
    },
  });

  const camera = {
    ...baseCamera,
    /**
     * 拖动 → 绕轨道转（占位：只累计角度）。
     * 屏幕像素按固定灵敏度换算成弧度，真实现应改为按视口高度换算。
     */
    orbitBy(dx, dy) {
      const limits = baseCamera.info().limits;
      const polar = limits && limits.orbit ? limits.orbit.polar : null;
      orbit.yaw += Number(dx) || 0;
      orbit.pitch += Number(dy) || 0;
      if (polar) orbit.pitch = Math.min(polar.max, Math.max(polar.min, orbit.pitch));
      note(`orbitBy(${Math.round(dx)}, ${Math.round(dy)}) → yaw=${orbit.yaw.toFixed(1)} pitch=${orbit.pitch.toFixed(3)}`);
      return { ...orbit };
    },
    /** 只读轨道状态（验收/排查读它；真实现应返回相机姿态） */
    orbitState: () => ({ ...orbit, distance }),
  };

  return {
    id: 'three',
    kind: 'three',
    capabilities: {
      // 占位面不声明任何设置项：没有实现却声明，面板就会给用户一个点了没反应的开关
      settings: [],
      debugDraw: [],
      camera: 'orbit-3d',
    },
    camera,
    /**
     * 装载：占位实现只记录状态。
     * 刻意沿用其它渲染器的入参形状（ready Document + Surface 句柄），
     *   这样将来换真实现时调用方一行都不用改。
     */
    async mount(document, handle) {
      mountedDocument = document || null;
      targetCanvas = handle && handle.canvas ? handle.canvas : null;
      const geometry = applyGeometry(handle);
      // 尺寸变化订阅：与真渲染器同一条路径（Surface 是尺寸唯一来源，渲染器只消费）
      offResize = handle && typeof handle.onResize === 'function'
        ? handle.onResize(() => applyGeometry(handle))
        : null;
      note(`mount（占位）kind=${(document && document.kind) || '?'} canvas=${targetCanvas ? 'yes' : 'no'}`
        + ` size=${geometry ? `${geometry.width}x${geometry.height}` : 'n/a'}`);
      return { kind: 'three', stub: true, camera: camera.info(), geometry };
    },
    unmount() {
      if (typeof offResize === 'function') { try { offResize(); } catch { /* 退订失败不影响卸载 */ } }
      offResize = null;
      targetCanvas = null;
      mountedDocument = null;
      note('unmount（占位）');
    },
    dispose() {
      if (typeof offResize === 'function') { try { offResize(); } catch { /* 同上 */ } }
      offResize = null;
      targetCanvas = null;
      mountedDocument = null;
      orbit.yaw = 0;
      orbit.pitch = 0;
      distance = 1;
      note('dispose（占位）');
    },
    isActive: () => mountedDocument !== null,
  };
}

export default createThreeRenderer;
