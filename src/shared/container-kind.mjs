// shared/container-kind.mjs —— 容器魔数 kind ↔ 插件 fileKind 的**唯一映射**
//
// 为什么需要这一层而不是直接用 kind 当 fileKind：
//   · 既有资源包插件（spine / live2d 的两个 bundle 插件）声明的是 fileKinds:['bundle']，
//     它们的容器魔数是 'UnityFS\0'。为了这次加 3D 去改三个既有插件，等于把风险扩散到已稳定的链路；
//   · 新插件（glTF）用与魔数同名的 'gltf'。
//   ⇒ 两者对不上，必须有一处显式的映射，而不是让每个消费方各写一段
//     `container === 'unityfs' ? 'bundle' : container`（那样加第三种容器时又得逐个找）。
//
// 消费方（服务端列举/前端装载）都从这里取，保证"同一个容器只会被同一种 fileKind 的插件认领"。

/**
 * 容器魔数 kind → 认领它的插件 fileKind。
 *   键 = detectBundleContainer 的返回值（见 src/server/plugins/registry.mjs）
 *   值 = plugin.json 里 fileKinds 的取值
 */
export const CONTAINER_FILE_KINDS = Object.freeze({
  // Unity AssetBundle：三个既有插件都按 'bundle' 声明，保持不动
  unityfs: 'bundle',
  // glTF/GLB：由 gltf-scene 插件认领
  gltf: 'gltf',
});

/** 已知的容器魔数 kind（列举层用它判"这个文件是不是我认识的容器"） */
export function containerKinds() {
  return Object.keys(CONTAINER_FILE_KINDS);
}

/**
 * 容器 kind → 插件 fileKind。
 * 未知容器 kind 原样返回：这样"某插件声明了 fileKinds:['foo'] 且自己认 foo"这类扩展
 *   不必改本文件也能工作（不是白名单，只是既有两种的翻译表）。
 * @param {string|null|undefined} container
 * @returns {string|null}
 */
export function fileKindOfContainer(container) {
  if (!container) return null;
  const key = String(container);
  return CONTAINER_FILE_KINDS[key] || key;
}
