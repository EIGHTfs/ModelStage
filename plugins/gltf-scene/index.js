// plugins/gltf-scene/index.js —— 「glTF 场景」插件：把 .glb/.gltf 容器变成可渲染的 VFS 产物
//
// 适用对象：**单个 glTF 模型文件**（.glb 二进制 / .gltf JSON），不假设任何站点特有的目录名、
//   文件名或字段：判定只看"扩展名 + 文件头 + 同类附件命名"，产物只产出 three 能直接吃的字节。
//
// 与既有插件的分工：它们声明 fileKinds:['bundle']（UnityFS 魔数），本插件声明 fileKinds:['gltf']，
//   两条链由容器魔数区分（见 src/shared/container-kind.mjs），互不抢包。
//
// 对外契约（契约 插件.md §四 asset-provider）：
//   register({ id, name, label, fileKinds, kind, canHandle, resolve, estimateMemory })
//     canHandle(file) → boolean   同步纯判定（§3.1）
//     resolve(file)   → { prefix, files, entry }（§4.2）
//
// 两条运行环境都必须成立：
//   · 浏览器主线程：file.host.fetchFile 可读同目录的兄弟文件（animations / 契约侧车）
//   · 浏览器 worker / 服务端 node 沙箱：**没有可用的 fetchFile**（worker 里它直接抛错、服务端没有 host）
//     ⇒ resolve 必须能在"只有 model 字节"的情况下产出合法产物（附属件全部降级为缺省）。
//       这就是为什么下面每个兄弟文件读取都包 tryNeed：拿不到不算错误。

'use strict';

function installGltfScene() {
  const hasDom = typeof window !== 'undefined' && typeof document !== 'undefined';
  const host = (typeof window !== 'undefined' && window.SpineViewerPlugins) || null;
  if (!host && hasDom) {
    console.warn('[gltf-scene] SpineViewerPlugins 未就绪（plugin-host.js 未加载？），插件未注册');
    return null;
  }
  const GLB = (typeof globalThis !== 'undefined' && globalThis.__ULB__ && globalThis.__ULB__.glb) || null;
  if (!GLB) {
    if (hasDom) console.warn('[gltf-scene] lib/glb.js 未加载，插件未注册');
    return null;
  }
  // 错误码（续用宿主既有的错误码命名空间前缀，同一套码便于前端统一映射文案）
  const codes = (globalThis.__ULB__ && globalThis.__ULB__.errors && globalThis.__ULB__.errors.CODES) || null;
  const PLUGIN_ID = 'gltf-scene';
  const ENTRY_NAME = 'entry.json';
  /** 附件命名前缀：与 plugin.json 的 listFilter.excludeBasenamePrefixes 必须一致（那处管列举，这里管认领） */
  const ATTACHMENT_PREFIXES = ['animations', 'animation', 'weapon', 'weapons'];
  /** 主模型的固定名：同目录存在它时，其余 .glb 视为它的附属件 */
  const MODEL_BASENAME = 'model';
  /** 兄弟文件读取的结果三态：拿到字节 / 不存在 / 环境不支持读（后两者都按"没有"处理） */
  const READ_MISS = Symbol('miss');

  const log = (level, message) => {
    try {
      if (host && typeof host.log === 'function') host.log(level, message, PLUGIN_ID);
      else if (typeof console !== 'undefined' && console[level]) console[level](`[gltf-scene] ${message}`);
    } catch { /* 日志失败不影响主流程 */ }
  };

  /** 把 ArrayBuffer / 各种视图 / Blob 归一成 Uint8Array（契约 §1.1 要求） */
  async function toU8(value) {
    if (!value) return null;
    if (value instanceof Uint8Array) return value;
    if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (typeof value.arrayBuffer === 'function') return new Uint8Array(await value.arrayBuffer());
    return null;
  }

  /** 目录前缀（POSIX，含末尾 /）；根层文件返回空串 */
  function dirPrefixOf(rel) {
    const text = String(rel || '').replace(/\\/g, '/');
    const cut = text.lastIndexOf('/');
    return cut >= 0 ? `${text.slice(0, cut + 1)}` : '';
  }

  /** 路径末段 */
  function baseOf(rel) {
    return String(rel || '').split('/').pop() || '';
  }

  /**
   * 经宿主读同目录/根下的文件。
   * 返回：Uint8Array（读到）| READ_MISS（不存在或不支持读）——**绝不抛**：
   *   worker 里 fetchFile 会直接抛错、服务端没有 host，两者都属"这个环境读不到兄弟文件"，
   *   是降级条件而不是失败条件（否则 worker 路径上的 glTF 一个都装不上）。
   */
  async function tryFetch(ctx, rel) {
    const hostApi = ctx && ctx.host;
    if (!hostApi || typeof hostApi.fetchFile !== 'function') return READ_MISS;
    try {
      const got = await hostApi.fetchFile(ctx.rootId, rel);
      const bytes = await toU8(got && (got.bytes || got));
      return bytes && bytes.length ? bytes : READ_MISS;
    } catch {
      return READ_MISS;
    }
  }

  /** 逐个候选路径取第一个读到的文件 */
  async function firstExisting(ctx, candidates) {
    for (const rel of candidates) {
      const bytes = await tryFetch(ctx, rel);
      if (bytes !== READ_MISS) return { rel, bytes };
    }
    return null;
  }

  /**
   * 认领判定（契约 §3.1：同步、纯判定、不抛）。
   *
   * 三条规则（通用，不含站点专有名）：
   *   ① 扩展名必须是 .glb/.gltf，且文件头像 glTF 2.0（没有字节时只做扩展名判定）
   *   ② 同目录存在 model.glb/model.gltf ⇒ 只认它（其余 .glb 是附属件，不进名册）
   *      这条只在"能确知同目录还有谁"时才判：列举期由核心传 file.siblings；
   *      装载期拿不到 —— 那时由列举已经过滤掉，不影响认领。
   *   ③ 否则排除附件命名：basename 以 animations/animation/weapon/weapons 开头（后接 -_. 或结束）
   */
  function canHandle(file) {
    try {
      if (!file || !file.rel && !file.name) return false;
      const name = file.name || baseOf(file.rel);
      const sniff = GLB.sniff(name, file.bytes);
      if (!sniff.ok) return false;

      const siblings = Array.isArray(file.siblings) ? file.siblings : null;
      if (siblings && !GLB.isModelBasename(name)) {
        const hasModel = siblings.some((sibling) => GLB.isModelBasename(sibling)
          && /\.(glb|gltf)$/i.test(String(sibling)));
        if (hasModel) return false;   // ② 有主模型在，本文件是附属件
      }
      // ③ 附件命名（无主模型时也要挡：这类文件通常就是动画/武器层）
      if (GLB.looksLikeAttachment(name, ATTACHMENT_PREFIXES)) return false;
      return true;
    } catch (e) {
      // 判定抛出 = 不认（契约 §3.1 的这一条是硬要求：绝不让 canHandle 的异常冒泡）
      log('warn', `canHandle 异常，按不认处理：${(e && e.message) || e}`);
      return false;
    }
  }

  /**
   * 找渲染契约侧车（通用约定，找不到就"不带契约"——降级不是错误）：
   *   ① 同目录 contract.json
   *   ② 同目录 <basename>.contract.json
   *   ③ 根下 contracts/<sha256(模型字节)>.json
   * @returns {Promise<{rel: string, bytes: Uint8Array}|null>}
   */
  async function findContract(ctx, dirPrefix, selfBase, modelBytes) {
    const stem = GLB.basenameWithoutExt(selfBase);
    const direct = await firstExisting(ctx, [
      `${dirPrefix}contract.json`,
      stem && stem.toLowerCase() !== 'contract' ? `${dirPrefix}${stem}.contract.json` : null,
    ].filter(Boolean));
    if (direct) return direct;

    // ③ 内容寻址：只有拿到模型字节与 sha256 能力时才试（服务端 worker 里 sha256 也在，node 侧已注入）
    const bytesApi = (globalThis.__ULB__ && globalThis.__ULB__.bytes) || null;
    if (!modelBytes || !bytesApi || typeof bytesApi.sha256Hex !== 'function') return null;
    try {
      const digest = await bytesApi.sha256Hex(modelBytes);
      if (!digest) return null;
      return await firstExisting(ctx, [`contracts/${digest}.json`]);
    } catch {
      return null;
    }
  }

  /** 解析：字节 → VFS 文件表（每个文件都是 Blob）+ entry.json */
  async function resolve(file) {
    const ctx = {
      rootId: file && file.rootId,
      rel: file && file.rel,
      host: file && file.host,
    };
    if (!ctx.rootId || !ctx.rel) throw pluginError('BAD_ARGS', '缺少 rootId/rel，无法定位模型');
    const selfBase = baseOf(ctx.rel);
    const dirPrefix = dirPrefixOf(ctx.rel);
    let modelBytes = await toU8(file.bytes);
    if (!modelBytes) {
      modelBytes = await tryFetch(ctx, ctx.rel);
      if (modelBytes === READ_MISS) throw pluginError('READ_FAILED', `读不到模型字节：${ctx.rel}`);
    }
    const sniff = GLB.sniff(selfBase, modelBytes);
    if (!sniff.ok) throw pluginError('NOT_GLTF', `${selfBase} 不是 glTF 2.0：${sniff.reason || '未知原因'}`);
    const modelExt = sniff.kind === 'glb' ? '.glb' : '.gltf';

    // 主模型文件名：自己就是 model.* 时用它；否则若同目录有 model.*，以它为准（附件别名场景）
    let modelName = selfBase;
    if (!GLB.isModelBasename(selfBase)) {
      const primary = await firstExisting(ctx, [`${dirPrefix}model.glb`, `${dirPrefix}model.gltf`]);
      if (primary) {
        modelName = `model${GLB.extOf(primary.rel)}`;
        modelBytes = primary.bytes;
        log('info', `${selfBase} 是同目录主模型 ${modelName} 的附属件，按主模型装载`);
      }
    }

    // 附属动画包（阶段 1 不播放，只随产物带上，供后续阶段使用）
    const animations = await firstExisting(ctx, [
      `${dirPrefix}animations.glb`, `${dirPrefix}animations.gltf`,
      `${dirPrefix}animation.glb`, `${dirPrefix}animation.gltf`,
    ]);

    // 契约侧车（阶段 1 不读材质，仅按约定带上）
    const contract = await findContract(ctx, dirPrefix, modelName, modelBytes);

    const files = new Map();
    files.set(modelName, new Blob([modelBytes], { type: 'model/gltf-binary' }));
    if (animations) files.set('animations.glb', new Blob([animations.bytes], { type: 'model/gltf-binary' }));
    if (contract) files.set('contract.json', new Blob([contract.bytes], { type: 'application/json' }));

    const entryJson = {
      kind: 'gltf',
      model: modelName,
      animations: animations ? 'animations.glb' : null,
      contract: contract ? 'contract.json' : null,
      // 阶段 1 不消费契约里的贴图/缓冲，故不在此下载：既省一次整包读，也避免"产物里有一半用不到"的假象
      textures: [],
      buffers: [],
    };
    files.set(ENTRY_NAME, new Blob([new TextEncoder().encode(JSON.stringify(entryJson, null, 2))],
      { type: 'application/json' }));

    const dirSeg = dirPrefix;   // 已含末尾 /；根层为空
    const prefix = `vfs://${PLUGIN_ID}/${String(ctx.rootId)}/${dirSeg}`;
    log('info', `已解析 ${ctx.rel}：模型 ${modelName}（${modelBytes.length}B）`
      + `${animations ? '，含动画包' : ''}${contract ? '，含契约' : ''}`);
    return { prefix, files, entry: ENTRY_NAME };
  }

  /**
   * 内存声明（契约 §2.2）：glTF 不做解压，峰值≈文件本身 + three 解析出的几何/贴图。
   *   只声明"字节量"（decompressedBytes 与 compressedBytes 相等），倍数由核心按经验系数放大。
   */
  function estimateMemory(file) {
    const bytes = file && file.bytes;
    const size = Number(file && file.size) || (bytes && bytes.byteLength) || 0;
    if (!size) return null;
    return { decompressedBytes: size, compressedBytes: size };
  }

  /** 统一错误构造：尽量挂到插件的错误码表上，没有就带上自有码（前端按 code 映射文案） */
  function pluginError(codeName, message) {
    const code = (codes && codes[codeName]) || `GLTF_ERR_${codeName}`;
    const err = new Error(message);
    err.code = codes ? code : `GLTF_ERR_${codeName}`;
    err.pluginId = PLUGIN_ID;
    return err;
  }

  if (host) {
    host.register({
      id: PLUGIN_ID,
      name: 'glTF 场景',
      label: '3D',
      canHandle,
      resolve,
      estimateMemory,
      // kind 的唯一权威来源是 plugin.json 的 produces.kind；这里带上只为调试可读
      kind: 'gltf',
      fileKinds: ['gltf'],
    });
  }

  // node 侧 / worker 侧：返回解析入口（服务端解包与单测都从返回值取，不经过宿主注册）
  return { canHandle, resolve, estimateMemory, __test: { ATTACHMENT_PREFIXES, MODEL_BASENAME, dirPrefixOf, baseOf } };
}

// 执行安装。为什么不用 `export { canHandle }`：那会把本文件变成 ESM，
//   浏览器以 <script> 注入时 export 是语法错误 ⇒ 整个插件加载失败。保持经典脚本形态，
//   node 侧用条件挂载暴露入口。
//
// 顶层标识符必须带插件前缀：所有插件的脚本注入到**同一个全局作用域**，
//   用 install / api / ns 这类通用名会与别的插件撞车（后加载的顶掉先加载的），
//   表现为"某个插件整个不执行"，且报错位置在插件代码之外，极难定位。
const gltfSceneApi = installGltfScene();
if (gltfSceneApi && typeof window === 'undefined' && typeof globalThis !== 'undefined') {
  // node / worker 侧挂载键（与其它插件同一套约定）：服务端 plugin-runner 从 __PLUGIN_API__ 取入口
  globalThis.__PLUGIN_API__ = gltfSceneApi;
  globalThis.__ULB_NODE__ = gltfSceneApi;
}
