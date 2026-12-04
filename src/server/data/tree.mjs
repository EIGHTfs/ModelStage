// tree.mjs —— 目录树列举（/api/tree 的数据层）
//
// 响应对象结构与键序与旧实现保持一致（便于逐字节比对）。
//   · **不再按资源根类型分流**：同一个根里可以既有普通模型目录、也有容器单文件；
//   · 普通文件按扩展名识别（Spine 三件套附版本/assetKey）；
//   · 无扩展名或未知扩展名的文件才读 8 字节头判断是不是容器（UnityFS），命中挂 `container` 标记，
//     由发现层（roster）决定它是不是一个可装载条目。
import fs from 'node:fs';
import path from 'node:path';
import { SPINE_EXT } from '../assets/probe.mjs';
// 容器魔数 kind → 插件 fileKind（unityfs→bundle、gltf→gltf）：列举时按它判"有没有插件能读"
import { fileKindOfContainer } from '../../shared/container-kind.mjs';
// 根级 ignore：**只影响这里（枚举）**，读取路径（/api/file）不引用它
import { createIgnoreMatcher } from './ignore.mjs';

/**
 * 已知的「普通文件」扩展名：命中这些就不必探容器魔数（省掉打开文件的代价）。
 *
 * 导出给 catalog 的容器列举复用 —— 这份集合若在两处各写一份必然漂移：
 *   一处加了新扩展名、另一处没加，表现是「某个根能列出容器、另一个根列不出」，
 *   两边都不报错，最难查。这里是唯一真相。
 */
export const KNOWN_FILE_EXT = new Set([
  '.json', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.txt', '.md', '.bin', '.skel', '.atlas', '.ogg', '.mp3', '.wav',
]);

/** 读目录条目；失败返回 null（由调用方转 500） */
function readEntries(abs) {
  try {
    return fs.readdirSync(abs, { withFileTypes: true });
  } catch (e) {
    return { error: e };
  }
}

/**
 * 通用列举：目录项 + 文件项（**不假设根的内容类型**）。
 *
 * 为什么无扩展名/未知扩展名的文件才探魔数：读头是有代价的（打开文件），
 *   而绝大多数“普通模型文件”靠扩展名就能判定；只对剩下的少数做 8 字节探测，
 *   既有“混合根”能力，也不会把每个文件都打开一遍。
 *
 * @param {object} opts
 * @param {Set<string>} opts.containerFileKinds 已启用插件声明的 fileKinds（容器按 kind 翻译后查它）
 * @param {(rel: string, name: string, isDir: boolean) => boolean} opts.isIgnored 根级 ignore 匹配器
 */
function collectEntries(abs, relPosix, entries, probe, plugins, containerFileKinds, isIgnored) {
  const dirs = [];
  const files = [];
  let hidden = 0;
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(abs, e.name);
    const childRel = relPosix ? `${relPosix}/${e.name}` : e.name;
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (e.isDirectory()) {
      // ignore 先于列出：被忽略的目录不进列表（内容也不会被递归浏览）
      if (isIgnored(childRel, e.name, true)) continue;
      dirs.push({ name: e.name, type: 'dir' });
      continue;
    }
    // ignore 对文件同样生效（典型用法：`*.png`、`contract.json`）
    if (isIgnored(childRel, e.name, false)) continue;
    const ext = path.extname(e.name).toLowerCase();
    const item = { name: e.name, type: 'file', ext, size: st.size };

    if (SPINE_EXT.has(ext)) {
      // Spine 三件套：只读必要的少量头部信息
      item.isSpine = true;
      item.spineVersion = ext === '.skel' ? probe.detectSkelVersion(full) : null;
      item.assetKey = ext === '.atlas' ? probe.detectAtlasKey(full) : null;
    } else if (!KNOWN_FILE_EXT.has(ext)) {
      // 未知/无扩展名：可能是容器单文件（资源包/glTF 本质都是"打包来的模型"）
      const container = plugins.detectBundleContainer(full);
      if (container) {
        // 每种容器都要"有插件声明能读"才列出来：容器 kind 先翻译成插件 fileKind，
        //   否则 glTF 会被资源包插件的存在误判成"可读"（或反过来）。
        if (!containerFileKinds.has(fileKindOfContainer(container))) { hidden += 1; continue; }
        item.container = container;
        item.rel = childRel;
      }
    }
    files.push(item);
  }
  return { dirs, files, hidden };
}

/**
 * 列某个资源根下的目录（单一列举路径：不再按根类型分流）。
 * @returns {{status: number, body: object}}
 */
export function listTree(deps, rootId, rel) {
  const { config, plugins, probe } = deps;
  const cfg = config.readConfig().find((r) => r.id === rootId);
  if (!cfg) return { status: 400, body: { error: `未找到资源根: ${rootId}` } };
  const abs = probe.resolveSafe(cfg.path, rel);
  if (!abs) return { status: 403, body: { error: '路径越界' } };
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    return { status: 404, body: { error: '目录不存在', path: rel } };
  }

  const entries = readEntries(abs);
  if (entries && entries.error) return { status: 500, body: { error: entries.error.message } };

  // 已启用插件声明的 fileKinds：决定"某种容器单文件"要不要列出来（没有插件认就列了也没用）。
  //   传整份集合而不是单个 'bundle' 布尔值 —— 同一个根可能同时有 Unity 资源包与 glTF。
  const containerFileKinds = plugins.enabledPluginKinds();
  // 根级 ignore（只影响本函数产出的列表；/api/file 不走这里，因此被忽略目录仍可被插件读取）
  const isIgnored = createIgnoreMatcher(cfg.ignore);
  const relPosix = rel.split(path.sep).join('/').replace(/^\/+|\/+$/g, '');
  const collected = collectEntries(abs, relPosix, entries, probe, plugins, containerFileKinds, isIgnored);

  const dirs = collected.dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const files = collected.files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  // 容器单文件被插件可用性挡掉时把原因带回（可探测，不静默）
  if (collected.hidden) {
    return {
      status: 200,
      body: {
        root: rootId,
        path: rel,
        dirs,
        files,
        hiddenByPlugin: collected.hidden,
        note: `本根有 ${collected.hidden} 个容器单文件被隐藏：没有启用的插件声明对应 fileKind`
          + `（已声明：${[...containerFileKinds].join('、') || '无'}；见 config/plugins.json）`,
      },
    };
  }
  return { status: 200, body: { root: rootId, path: rel, dirs, files } };
}

/** 绑定型适配器 */
export function createTree(deps) {
  return { listTree: (rootId, rel) => listTree(deps, rootId, rel) };
}
