// plugins/gltf-scene/glb.js —— glTF/GLB 的头部校验与"附件命名"判定（纯函数，无 DOM、无宿主依赖）
//
// 为什么放在插件根而不是 lib/：node 运行时的插件装载器把「清单里有 lib/ 就必须挂 __ULB__.bytes」
//   当成装载判据（sentinel 写死成 bytes），本插件只挂 __ULB__.glb 会被判「lib/bytes.js 未能挂载」
//   而整插件不可用。放根目录既不触发那条判据，也不影响浏览器侧的按序注入。
//
// 职责边界：这里只回答两个问题
//   ① 这堆字节到底是不是 glTF 2.0（.glb 看 12 字节头 + JSON 块首字符；.gltf 看是否 JSON 且 asset.version 以 2 开头）
//   ② 这个文件名像不像"附属件"（animations / weapon 之类），供 canHandle 与列举过滤共用
//
// 为什么不在这里解 glTF 内容：阶段 1 只把字节交给 three 的 GLTFLoader 去解；
//   自己再解析一遍节点树只会多一套口径（而且 three 才是权威）。
//
// 挂载：globalThis.__ULB__.glb = { sniff, looksLikeAttachment, basenameWithoutExt, isModelBasename }
//   为什么挂在 __ULB__ 而不是自有命名空间：宿主与 node 运行时的插件装载器用 __ULB__ 作为
//   "这个插件装好了、能力挂上了"的判据（lib/ 目录存在就必须挂 __ULB__），
//   自己另开一个全局名会被判成"lib 未挂载 ⇒ 插件装载失败"。

'use strict';

{
  const root = globalThis;
  const NS = (root.__ULB__ = root.__ULB__ || {});

  /** GLB 容器头长度：magic(4) + version(4) + length(4) */
  const GLB_HEADER_BYTES = 12;
  /** GLB 的 JSON 块头：长度(4) + 类型(4) */
  const GLB_CHUNK_HEADER_BYTES = 8;
  /** 第二个 chunk 的类型常量 'JSON'（GLB 规定第一个 chunk 必须是 JSON） */
  const GLB_CHUNK_TYPE_JSON = 0x4e4f534a;   // 'JSON' 的小端读法

  /**
   * 取路径末段并去掉扩展名（大小写不敏感）。
   * @param {string} nameOrPath
   * @returns {string}
   */
  function basenameWithoutExt(nameOrPath) {
    const base = String(nameOrPath || '').split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(0, dot) : base;
  }

  /** 扩展名（小写，含点）；没有扩展名返回空串 */
  function extOf(nameOrPath) {
    const base = String(nameOrPath || '').split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot).toLowerCase() : '';
  }

  /**
   * 文件名是否像"附属件"：basename 以给定前缀之一开头，且后面紧跟 - _ . 或直接结束。
   *
   * 为什么要"紧跟分隔符"这个条件：只按 startsWith 判会把 `animationsomething.glb`
   *   也当成附件（误伤真模型）；而 `animations-1.glb` / `animations_2.glb` / `animations.glb`
   *   这三种实际命名都要命中。
   * @param {string} nameOrPath
   * @param {string[]} prefixes
   * @returns {boolean}
   */
  function looksLikeAttachment(nameOrPath, prefixes) {
    const stem = basenameWithoutExt(nameOrPath).toLowerCase();
    for (const rawPrefix of prefixes || []) {
      const prefix = String(rawPrefix || '').toLowerCase();
      if (!prefix) continue;
      if (stem === prefix) return true;
      if (!stem.startsWith(prefix)) continue;
      const next = stem.charAt(prefix.length);
      if (next === '-' || next === '_' || next === '.') return true;
    }
    return false;
  }

  /**
   * 按 GLB 规范校验头部：magic = 'glTF'、version = 2、长度字段与真实字节数一致、
   *   第一个 chunk 是 JSON 块。
   *
   * 为什么连"长度字段"都查：截断的 glb（下载中断/磁盘写一半）头部完好但长度不符，
   *   放过去会在 three 里报一句难以定位的 parse 错误；这里先判能给出"文件被截断"的结论。
   * @param {Uint8Array} bytes
   * @returns {{ok: boolean, reason?: string, version?: number}}
   */
  function sniffGlb(bytes) {
    if (!bytes || bytes.length < GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES) {
      return { ok: false, reason: `文件过短（${bytes ? bytes.length : 0} 字节），不可能是完整 GLB` };
    }
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (magic !== 'glTF') return { ok: false, reason: `魔数不是 glTF（实际 "${magic}"）` };
    const version = bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24);
    if (version !== 2) return { ok: false, reason: `GLB 版本 ${version} 不受支持（只支持 2）` };
    const declaredLength = (bytes[8] | (bytes[9] << 8) | (bytes[10] << 16) | (bytes[11] << 24)) >>> 0;
    if (declaredLength !== bytes.length) {
      return { ok: false, reason: `GLB 声明长度 ${declaredLength} 与实际 ${bytes.length} 不符（文件可能被截断）` };
    }
    const chunkLength = (bytes[12] | (bytes[13] << 8) | (bytes[14] << 16) | (bytes[15] << 24)) >>> 0;
    const chunkType = (bytes[16] | (bytes[17] << 8) | (bytes[18] << 16) | (bytes[19] << 24)) >>> 0;
    if (chunkType !== GLB_CHUNK_TYPE_JSON) return { ok: false, reason: 'GLB 第一个 chunk 不是 JSON 块' };
    if (chunkLength === 0 || GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES + chunkLength > bytes.length) {
      return { ok: false, reason: 'GLB 的 JSON 块长度越界' };
    }
    return { ok: true, version };
  }

  /**
   * 校验 JSON 版 glTF：能解析成对象，且 asset.version 以 "2" 开头。
   *   不用完整 JSON Schema 校验 —— 阶段 1 只要"这是 glTF 2.0 而不是随便一个 json"。
   * @param {Uint8Array} bytes
   * @returns {{ok: boolean, reason?: string}}
   */
  function sniffGltfJson(bytes) {
    if (!bytes || !bytes.length) return { ok: false, reason: '文件为空' };
    let text;
    try {
      text = new TextDecoder('utf-8').decode(bytes);
    } catch (e) {
      return { ok: false, reason: `解码文本失败：${(e && e.message) || e}` };
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      return { ok: false, reason: `不是合法 JSON：${(e && e.message) || e}` };
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, reason: 'JSON 顶层不是对象' };
    const version = json.asset && json.asset.version;
    if (typeof version !== 'string' || !/^\s*2(\.|$)/.test(version)) {
      return { ok: false, reason: `asset.version 不是 2.x（实际 ${JSON.stringify(version)}）` };
    }
    return { ok: true };
  }

  /**
   * 按扩展名+字节判"是不是 glTF 2.0 模型文件"。
   * @param {string} name 文件名（含扩展名）
   * @param {Uint8Array|null} bytes 文件字节（没有字节时只按扩展名放行：装载期会再验一次）
   * @returns {{ok: boolean, kind?: 'glb'|'gltf', reason?: string}}
   */
  function sniff(name, bytes) {
    const ext = extOf(name);
    if (ext !== '.glb' && ext !== '.gltf') return { ok: false, reason: `扩展名 ${ext || '(无)'} 不是 .glb/.gltf` };
    if (!bytes || !bytes.length) return { ok: true, kind: ext === '.glb' ? 'glb' : 'gltf' };  // 无字节：只做扩展名判定
    return ext === '.glb'
      ? { ...sniffGlb(bytes), kind: 'glb' }
      : { ...sniffGltfJson(bytes), kind: 'gltf' };
  }

  /** 是否叫 model（大小写不敏感）：规则"同目录有 model.glb ⇒ 只认它"的比较基准 */
  function isModelBasename(nameOrPath) {
    return basenameWithoutExt(nameOrPath).toLowerCase() === 'model';
  }

  NS.glb = { sniff, sniffGlb, sniffGltfJson, looksLikeAttachment, basenameWithoutExt, extOf, isModelBasename };
}
