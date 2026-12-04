// render/gltf.js —— glTF（3D）渲染面：把 Document 里的模型字节画成可轨道旋转的场景
//
// 范围（本阶段只做这些，契约材质/描边/动画/物理都不做）：
//   · 加载 model.glb → THREE.Scene（含内嵌贴图，three 自己解）
//   · 自动 fit：包围盒居中 + 按最大边长适配视口
//   · 相机：轨道（拖拽转视角 / 滚轮缩放 / 复位）—— 复用统一的 createCamera 与 ORBIT 边界
//   · 光照：一盏方向光 + 环境光（够看清，不做卡通分层）
//
// 两个"这个环境必须有"的取舍：
//   ① three 走**动态 import**（仅当真的打开 3D 模型时才下载 2.2MB 三轮，2D 用户零成本）
//   ② 渲染是**按需绘制**（dirty 标记），不跑常驻 RAF 循环 —— 本机没有 GPU，软件 WebGL 下
//      常驻 60fps 会把 CPU 吃满（实测过同类问题）；静止画面不该持续占用。
//
// 与宿主的接口照其它渲染器：register(createGltfRenderer(...)) → id/kind/camera/mount/unmount/dispose/isActive。

import { createCamera } from './camera/index.js';

/** three 的 vendored 入口（随 gltf-scene 插件分发，版本固定 r186）。用绝对路径以便从 src/web 动态 import。 */
const THREE_URL = '/plugins/gltf-scene/vendor/three/build/three.module.js';
const GLTF_LOADER_URL = '/plugins/gltf-scene/vendor/three/examples/jsm/loaders/GLTFLoader.js';

/** 轨道灵敏度：每像素拖动对应的弧度（0.005 ≈ 300px 转 86°） */
const ORBIT_RADIANS_PER_PIXEL = 0.005;
/** 自动 fit 时给模型留的边距（0.85 = 模型占视口的 85%） */
const FIT_MARGIN = 0.85;
/** 默认相机仰角（弧度）：略微俯视，能同时看到正面与顶面 */
const DEFAULT_PITCH = 0.18;

export function createGltfRenderer({ log } = {}) {
  const note = (message, level = 'info') => {
    if (typeof log !== 'function') return;
    try { log(message, level); } catch { /* 日志失败不影响渲染 */ }
  };

  // ---- three 侧持有的一切（mount 时创建，unmount/dispose 时释放） ----
  let trois = null;              // three 模块命名空间（动态 import 结果）
  let gltfLoader = null;         // GLTFLoader 类
  let renderer = null;           // WebGLRenderer
  let scene = null;
  let perspectiveCamera = null;
  let controlsHolder = null;     // { dispose() }
  let targetCanvas = null;
  let offResize = null;
  let rafId = 0;
  let dirty = true;
  let size = { width: 1, height: 1, dpr: 1 };

  // ---- 轨道状态（与相机抽象一一对应）----
  const orbit = { yaw: 0, pitch: DEFAULT_PITCH };
  /** 缩放倍数（1 = 自动 fit 的距离）。相机抽象的 scale 就是这个值，与模型实际尺寸无关 */
  let zoom = 1;
  /** 自动 fit 算出的"适配距离"：不同模型大小不同，用它把 zoom 归一化成 1 */
  let fitDistance = 1;

  /**
   * 轨道相机：拖动改 yaw/pitch，滚轮改 zoom（夹在 ORBIT 边界内）。
   * zoom 是**相对 fit 的倍数**而不是绝对距离：模型大小从 0.5m 到几十米都有，
   *   把绝对距离直接交给 ORBIT 的 0.5~12 限制，大模型会永远装不进视口。
   * pan 刻意空实现：轨道相机没有平移语义，把它近似成 panBy 会"看起来能拖但视角没动"。
   */
  const baseCamera = createCamera({
    kind: 'gltf',
    log: (message, level) => note(`[gltf] ${message}`, level),
    backend: {
      getScale: () => zoom,
      setScale: (value) => { zoom = value; markDirty(); },
      pan: () => { },
      resetView: () => { orbit.yaw = 0; orbit.pitch = DEFAULT_PITCH; zoom = 1; markDirty(); },
    },
  });

  const camera = {
    ...baseCamera,
    orbitBy(dx, dy) {
      const limits = baseCamera.info().limits;
      const polar = limits && limits.orbit ? limits.orbit.polar : null;
      orbit.yaw -= (Number(dx) || 0) * ORBIT_RADIANS_PER_PIXEL;
      orbit.pitch -= (Number(dy) || 0) * ORBIT_RADIANS_PER_PIXEL;
      if (polar) orbit.pitch = Math.min(polar.max, Math.max(polar.min, orbit.pitch));
      markDirty();
      return { ...orbit, zoom };
    },
    /** 只读姿态（验收/排查读它） */
    orbitState: () => ({ ...orbit, zoom, fitDistance, distance: fitDistance / Math.max(0.0001, zoom) }),
  };

  function markDirty() {
    dirty = true;
  }

  /** 按当前轨道状态摆放透视相机 */
  function applyCamera() {
    if (!perspectiveCamera) return;
    const radius = Math.max(0.0001, fitDistance / Math.max(0.0001, zoom));
    const sinPitch = Math.sin(orbit.pitch);
    perspectiveCamera.position.set(
      radius * Math.cos(orbit.pitch) * Math.sin(orbit.yaw),
      radius * sinPitch,
      radius * Math.cos(orbit.pitch) * Math.cos(orbit.yaw),
    );
    perspectiveCamera.lookAt(0, 0, 0);
    perspectiveCamera.near = Math.max(0.01, radius / 100);
    perspectiveCamera.far = Math.max(10, radius * 20);
    perspectiveCamera.updateProjectionMatrix();
  }

  /** 画一帧（只在 dirty 时真正执行） */
  function renderFrame() {
    if (!renderer || !scene || !perspectiveCamera) return;
    applyCamera();
    renderer.render(scene, perspectiveCamera);
    dirty = false;
  }

  function loop() {
    if (!renderer) return;
    if (dirty) renderFrame();
    rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(loop) : 0;
  }

  /** 尺寸落地：Surface 是尺寸唯一来源，这里只消费 */
  function applyGeometry(handle) {
    const next = (handle && handle.size) || null;
    if (!next || !renderer) return;
    const dpr = handle && handle.dpr ? handle.dpr : 1;
    size = { width: Math.max(1, next.width), height: Math.max(1, next.height), dpr };
    renderer.setPixelRatio(dpr);
    renderer.setSize(size.width, size.height, false);
    if (perspectiveCamera) {
      perspectiveCamera.aspect = size.width / size.height;
      perspectiveCamera.updateProjectionMatrix();
    }
    markDirty();
  }

  /**
   * 自动 fit：包围盒居中到原点 + 按最大边长算"刚好装进竖直视场"的距离。
   *   为什么按竖直视场：视口宽高比变化时，竖直方向永远是短板（横屏也一样），按它算不会裁掉模型。
   */
  function fitToObject(root) {
    const box = new trois.Box3().setFromObject(root);
    if (box.isEmpty()) { note('模型包围盒为空，跳过自动 fit', 'warn'); return; }
    const center = box.getCenter(new trois.Vector3());
    const extent = box.getSize(new trois.Vector3());
    root.position.sub(center);                      // 居中到原点
    const maxDim = Math.max(extent.x, extent.y, extent.z) || 1;
    const verticalFov = (perspectiveCamera.fov * Math.PI) / 180;
    fitDistance = (maxDim / 2 / Math.tan(verticalFov / 2)) / FIT_MARGIN;
    zoom = 1;                                        // 刚打开时永远是"全貌"，复位也回到这里
    note(`自动 fit：尺寸 ${extent.x.toFixed(2)}x${extent.y.toFixed(2)}x${extent.z.toFixed(2)}，`
      + `距离 ${fitDistance.toFixed(2)}`);
  }

  /** 释放所有 GPU 资源（几何/材质/贴图/渲染器）。不释放会在大模型反复切换时吃满显存/内存 */
  function disposeObject(root) {
    if (!root || !trois) return;
    root.traverse((node) => {
      if (node.geometry && typeof node.geometry.dispose === 'function') node.geometry.dispose();
      const material = node.material;
      if (!material) return;
      const list = Array.isArray(material) ? material : [material];
      for (const item of list) {
        for (const key of ['map', 'normalMap', 'emissiveMap', 'alphaMap', 'metalnessMap', 'roughnessMap']) {
          const texture = item[key];
          if (texture && typeof texture.dispose === 'function') texture.dispose();
        }
        if (typeof item.dispose === 'function') item.dispose();
      }
    });
  }

  function teardown() {
    if (rafId && typeof cancelAnimationFrame === 'function') { try { cancelAnimationFrame(rafId); } catch { /* 忽略 */ } }
    rafId = 0;
    if (typeof offResize === 'function') { try { offResize(); } catch { /* 忽略 */ } }
    offResize = null;
    if (scene) disposeObject(scene);
    if (renderer) { try { renderer.dispose(); } catch { /* 忽略 */ } }
    scene = null;
    renderer = null;
    perspectiveCamera = null;
    controlsHolder = null;
    targetCanvas = null;
    dirty = true;
  }

  /** 懒加载 three + GLTFLoader（只下载一次，模块级缓存） */
  async function ensureThree() {
    if (trois && gltfLoader) return { trois, gltfLoader };
    trois = await import(THREE_URL);
    const loaderModule = await import(GLTF_LOADER_URL);
    gltfLoader = loaderModule.GLTFLoader || loaderModule.default;
    const revision = trois.REVISION;
    note(`three r${revision} 已加载（vendored r186）`);
    return { trois, gltfLoader };
  }

  return {
    id: 'gltf',
    kind: 'gltf',
    capabilities: {
      // 本阶段没有任何可调设置项：声明了却没实现，面板会给用户一堆点了没反应的开关
      settings: [],
      debugDraw: [],
      camera: 'orbit-3d',
    },
    camera,
    /**
     * 装载模型。
     * @param {object} document 已就绪的 Document（doc.assets.model.bytes）
     * @param {object} handle Surface 句柄（canvas / size / dpr / onResize）
     */
    async mount(document, handle) {
      const model = document && document.assets && document.assets.model;
      if (!model) throw new Error('Document 里没有 glTF 模型（assets.model 缺失）');
      if (!model.bytes || !model.bytes.byteLength) throw new Error('模型字节为空');
      targetCanvas = handle && handle.canvas ? handle.canvas : null;
      if (!targetCanvas) throw new Error('缺少舞台画布（Surface 未提供 canvas）');

      const loaded = await ensureThree();
      renderer = new loaded.trois.WebGLRenderer({ canvas: targetCanvas, antialias: true, alpha: true });
      renderer.setClearColor(0x000000, 0);
      renderer.outputColorSpace = loaded.trois.SRGBColorSpace;

      scene = new loaded.trois.Scene();
      const ambient = new loaded.trois.AmbientLight(0xffffff, 1.6);
      const key = new loaded.trois.DirectionalLight(0xffffff, 2.2);
      key.position.set(2.5, 4, 3);
      scene.add(ambient, key);

      perspectiveCamera = new loaded.trois.PerspectiveCamera(45, 1, 0.01, 1000);

      // Document 的 readBytes 给的是 ArrayBuffer，而插件产物给的是 Uint8Array/Buffer：
      //   两种形状都要能接（否则就会踩 "Cannot read properties of undefined (reading 'slice')"）。
      const rawBytes = model.bytes;
      const arrayBuffer = rawBytes instanceof ArrayBuffer
        ? rawBytes
        : (rawBytes.buffer
          ? rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength)
          : rawBytes);
      const gltf = await new Promise((resolve, reject) => {
        try {
          new loaded.gltfLoader().parse(arrayBuffer, '', resolve, reject);
        } catch (e) { reject(e); }
      });
      const root = gltf.scene || (gltf.scenes && gltf.scenes[0]);
      if (!root) throw new Error('glTF 里没有场景（scene/scenes 都为空）');
      scene.add(root);
      fitToObject(root);

      applyGeometry(handle);
      offResize = handle && typeof handle.onResize === 'function'
        ? handle.onResize(() => applyGeometry(handle))
        : null;
      renderFrame();
      if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(loop);

      note(`mount 完成：${model.name || 'model'}（${(model.bytes.length / 1048576).toFixed(1)}MB）`);
      // 统计量给状态行用（"多少个网格 / 多少个动画"）：只数一遍节点树，代价可忽略。
      //   不把动画塞进 info.animations —— 那是 2D 面的"可播放动作列表"语义，
      //   阶段 1 不播动画，塞进去会让底栏出现点不动的选项。
      let meshCount = 0;
      let nodeCount = 0;
      root.traverse((node) => {
        nodeCount += 1;
        if (node.isMesh) meshCount += 1;
      });
      return {
        kind: 'gltf',
        version: 'glTF 2.0',
        camera: camera.info(),
        model: model.name || null,
        fitDistance,
        animations: [],
        stats: { meshes: meshCount, nodes: nodeCount, animations: (gltf.animations || []).length },
      };
    },
    unmount() {
      teardown();
      note('unmount');
    },
    dispose() {
      teardown();
      note('dispose');
    },
    isActive: () => renderer !== null,
  };
}

export default createGltfRenderer;
