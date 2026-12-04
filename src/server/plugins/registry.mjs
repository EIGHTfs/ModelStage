// plugins.mjs —— 展示类型插件的发现与开关（config/plugins.json）
//
// 插件是「放目录即加能力」：这里只负责把 plugins/<id>/plugin.json 读成清单，
// 并回答「某个 fileKind 当前有没有启用的插件」。
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createLogger } from '../core/log.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from '../../../tool/parse-jsonc.mjs';
// 插槽目录与校验（S1-a）：目录是契约事实，放代码常量表；校验与 /api/plugins 下发读同一份
import { validateDeclaredSlots, validateDeclaredSettings } from './slot-catalog.mjs';

/**
 * 插件角色集合（契约 插件契约 §一）：六类角色，**别处不得自创角色名**。
 * 一个插件可以同时担任多个角色（provides 是数组）。
 */
export const PLUGIN_ROLES = ['asset-provider', 'bundle-analyzer', 'renderer', 'editor', 'exporter', 'panel'];

// ---------------- 契约 §九（受限扩展点 effects / controls）的共用校验 ----------------
// 这份实现同时被「运行期注册」（本文件 readPluginManifest）与「离线门禁」（tool/check-plugin.mjs）
//   调用 —— 契约 §9.6 要求两处同口径，各写一遍必然漂移。

/** 效果 id 命名规则（契约 §9.1：只允许 [a-z][a-z0-9_-]*） */
const EFFECT_ID_RE = /^[a-z][a-z0-9_-]*$/;
/** 参数键的 uniform 命名空间前缀（避免与内建着色器变量撞名，契约 §9.1） */
const EFFECT_PARAM_KEY_PREFIX = 'u_';
/** 当前允许的参数类型（契约 §9.1：先只开 float） */
const EFFECT_PARAM_TYPES = ['float'];
/** 声明了 effects 就必须在插件脚本里找得到的注册调用（契约 §9.6） */
const EFFECT_REGISTER_CALL = 'registerEffect(';

/**
 * 校验单个效果的 params 数组。
 * @param {unknown} params 原始 params
 * @param {string} where 报错前缀（如 `effects[0]`）
 * @returns {string|null} 错误文本；null 表示通过
 */
function validateEffectParams(params, where) {
  if (params !== undefined && !Array.isArray(params)) return `${where}.params 必须是数组`;
  const list = Array.isArray(params) ? params : [];
  for (let i = 0; i < list.length; i += 1) {
    const param = list[i];
    const paramWhere = `${where}.params[${i}]`;
    if (!param || typeof param !== 'object' || Array.isArray(param)) return `${paramWhere} 必须是对象`;
    const key = String(param.key || '');
    if (!key) return `${paramWhere}.key 必填`;
    if (!key.startsWith(EFFECT_PARAM_KEY_PREFIX)) {
      return `${paramWhere}.key「${key}」必须以 ${EFFECT_PARAM_KEY_PREFIX} 开头（uniform 命名空间）`;
    }
    if (!EFFECT_PARAM_TYPES.includes(param.type)) {
      return `${paramWhere}.type 非法：${param.type}（当前只允许 ${EFFECT_PARAM_TYPES.join(' / ')}）`;
    }
    for (const field of ['min', 'max', 'default']) {
      if (typeof param[field] !== 'number' || !Number.isFinite(param[field])) {
        return `${paramWhere}.${field} 必填且必须是有限数字`;
      }
    }
    if (!(param.min < param.max)) return `${paramWhere} 要求 min < max（当前 ${param.min} / ${param.max}）`;
    if (param.default < param.min || param.default > param.max) {
      return `${paramWhere}.default=${param.default} 越界（应在 [${param.min}, ${param.max}]）`;
    }
  }
  return null;
}

/**
 * 归一 plugin.json 的 `listFilter`（可选，用于"容器文件哪个进名册"）。
 *
 * 为什么这件事要放进清单而不是插件代码：列举阶段只有"文件名 + 大小"，没有包内字节；
 *   而 canHandle 依赖包内特征（UnityFS 要看 moc3 / .skel）。把"该怎么过滤"声明成数据，
 *   核心就能在不执行插件代码、不读包体的前提下过滤，既有插件零风险、新插件也不用改核心。
 *
 * 支持的键（不认识的一律丢弃，不报错 —— 未来加键时不至于让老核心拒绝加载插件）：
 *   preferBasename            同目录存在这个名字（去扩展名、小写比较）的文件时，只列它
 *   excludeBasenamePrefixes   文件名（去扩展名）以这些前缀开头且紧跟 -_. 或结束 ⇒ 不列
 *   nameFromParentDir         条目名取**父目录名**（同名的 model.glb 遍布各角色目录时，
 *                             用文件名会让名册把所有角色并成一个名字、分组随之坍缩）
 * @param {unknown} raw
 * @returns {{preferBasename: string|null, excludeBasenamePrefixes: string[], nameFromParentDir: boolean}|null}
 */
export function sanitizeListFilter(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const preferBasename = typeof raw.preferBasename === 'string' && raw.preferBasename.trim()
    ? raw.preferBasename.trim()
    : null;
  const excludeBasenamePrefixes = Array.isArray(raw.excludeBasenamePrefixes)
    ? raw.excludeBasenamePrefixes
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim())
    : [];
  const nameFromParentDir = raw.nameFromParentDir === true;
  if (!preferBasename && !excludeBasenamePrefixes.length && !nameFromParentDir) return null;
  return { preferBasename, excludeBasenamePrefixes, nameFromParentDir };
}

/**
 * 校验 plugin.json 的 `effects[]`（契约 §9.1 / §9.6）。
 *
 * 三条容易漏的语义：
 *   · 声明了 panel 角色却没有任何 effects ⇒ 报错（控件必须对应一个效果，不许出现"点了没反应"的控件）
 *   · 声明了 effects，但脚本里 grep 不到 `registerEffect(` ⇒ 报错（不是静默忽略）
 *   · id 必须**跨插件全局唯一** —— 因此 `seenIds` 由调用方跨插件持有并传进来
 *
 * @param {unknown} effects 清单里的 effects（可缺省）
 * @param {{provides?: string[], scriptText?: string|null, seenIds?: Set<string>|null}} opts
 *   scriptText 为 null 表示"不检查脚本调用"（离线门禁里没读源码时用）
 * @returns {string|null} 错误文本；null 表示通过
 */
export function validateEffects(effects, opts = {}) {
  const { provides = [], scriptText = null, seenIds = null } = opts;
  if (effects !== undefined && !Array.isArray(effects)) return 'effects 必须是数组';
  const list = Array.isArray(effects) ? effects : [];
  const hasPanelRole = Array.isArray(provides) && provides.includes('panel');
  if (!list.length) {
    return hasPanelRole ? '声明了 panel 角色却没有 effects：控件必须对应一个效果（契约 §9.6）' : null;
  }
  const localIds = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const effect = list[i];
    const where = `effects[${i}]`;
    if (!effect || typeof effect !== 'object' || Array.isArray(effect)) return `${where} 必须是对象`;
    const id = String(effect.id || '');
    if (!id) return `${where}.id 必填`;
    if (!EFFECT_ID_RE.test(id)) return `${where}.id「${id}」命名非法（只允许 [a-z][a-z0-9_-]*）`;
    if (localIds.has(id)) return `${where}.id「${id}」在同一插件内重复`;
    if (seenIds && seenIds.has(id)) return `${where}.id「${id}」与其他插件的效果 id 重复（必须跨插件唯一）`;
    if (typeof effect.label !== 'string' || !effect.label.trim()) return `${where}.label 必填且非空字符串`;
    const paramsErr = validateEffectParams(effect.params, where);
    if (paramsErr) return paramsErr;
    // 全部通过后再登记，避免"半合法"的 id 污染跨插件唯一性判断
    localIds.add(id);
    if (seenIds) seenIds.add(id);
  }
  // 形状全通过后再查脚本调用：否则"脚本缺注册调用"会掩盖真正的形状错误（id/params 才是首要原因）
  if (scriptText !== null && !stripComments(String(scriptText)).includes(EFFECT_REGISTER_CALL)) {
    return `声明了 effects 但插件脚本里没有 ${EFFECT_REGISTER_CALL} 调用（契约 §9.6）`;
  }
  return null;
}

/**
 * 去掉 JS 注释后再判"有没有调用某函数"。
 * 为什么必须剥：注释里写一句「这里要调 registerEffect(」就会让朴素 includes 假通过 ——
 *   本仓库踩到过（样本的说明注释直接让一份非法清单过检）。只剥注释，不做完整语法解析。
 * @param {string} code 源码文本
 * @returns {string} 去掉注释后的文本
 */
function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/**
 * PL1 校验：`provides` 必选，且只能含已知角色。
 *
 * 为什么必须严格：`provides` 是"这个插件能干什么"的唯一声明，核心按它决定把插件挂到哪个注册表。
 *   未声明或写错角色时，插件会变成一个"注册了但没人认识"的黑盒——静默消失最难查，
 *   所以这里宁可拒绝注册并打印可读原因。
 * @param {unknown} provides
 * @returns {string|null} null = 通过；否则返回可读原因
 */
export function validateProvides(provides) {
  if (!Array.isArray(provides) || !provides.length) {
    return `未声明 provides（必选；合法角色：${PLUGIN_ROLES.join(' / ')}）`;
  }
  const unknown = provides.filter((r) => !PLUGIN_ROLES.includes(String(r)));
  if (unknown.length) {
    return `provides 含未知角色「${unknown.join('、')}」（合法角色：${PLUGIN_ROLES.join(' / ')}）`;
  }
  return null;
}

/** @param {{pluginsDir: string, pluginSwitchFile: string}} p */

/**
 * 读一个带 plugin.json 清单的插件目录。
 * 清单里的展示/契约字段原样透传给前端：label（角色库变体标签文字）、version、
 * assets（插件自己的数据文件，如 profiles/<游戏>.json）、fileKinds（能读哪几类资源，
 * 服务端据此决定条目可见性）；produces/errorCodes 是可选能力自描述，未声明时给 null/[]。
 * @returns {object|null} 不可用（清单坏/没有存在的 js/被禁用）时返回 null
 */
/** 服务端日志（统一形状 {at,level,tag,msg,detail}） */
const log = createLogger('plugins');

/**
 * 插件被开关禁用时的统一日志文案。
 * 抽出来不是为了省字，而是这三处（清单扫描 / 平铺单文件 / 无清单目录）必须说同一句话 ——
 *   分散成三个字面量后，改文案就得改三处，漏一处日志口径就不一致了。
 */
const LOG_DISABLED = '已按 config/plugins.json 禁用';

/**
 * 归一化清单里的 runtime 字段。
 * 缺省 "node" = 历史行为（vm 沙盒里按 files[] 顺序跑 classic script）；
 * "exec" = 插件目录里有一个可执行文件，宿主 spawn 它并用帧协议通信（**没有 js 要加载**）。
 * @param {unknown} raw 清单里的原始值
 * @returns {string}
 */
function normalizeRuntime(raw) {
  if (raw === undefined || raw === null || raw === '') return 'node';
  return String(raw);
}

/**
 * 按 runtime 算出"这个插件要加载哪些 js 文件"，并做对应的存在性校验。
 *
 * 为什么必须分流：node 插件靠 files[] 顺序加载脚本，而 exec 插件根本没有 js
 *   （它的入口是 entry 指向的可执行文件）。若不分流，兜底逻辑会把 entry（如 bin/unpack）
 *   当成 js 读进沙盒，用户看到的是一堆看不懂的语法错误而不是"清单写错了"。
 * @param {{m: object, runtime: string, dirName: string, isFile: Function}} p
 * @returns {{ok: true, files: string[]} | {ok: false, reason: string}}
 */
function resolveLoadFiles({ m, runtime, dirName, isFile }) {
  if (runtime === 'exec') {
    if (!m.entry) return { ok: false, reason: 'runtime:"exec" 的插件缺 entry（相对插件目录的可执行路径），跳过' };
    return { ok: true, files: [] };
  }
  const declared = Array.isArray(m.files) && m.files.length ? m.files : (m.entry ? [m.entry] : ['index.js']);
  const files = declared.map((f) => String(f).replace(/^\.?\//, '')).filter((f) => isFile(`${dirName}/${f}`));
  if (!files.length) return { ok: false, reason: '清单里没有任何存在的 js，跳过' };
  return { ok: true, files };
}

export function readPluginManifest(pluginsDir, dirName, isFile, disabled, seenEffectIds = null) {
  let m = null;
  try {
    m = JSON.parse(fs.readFileSync(path.join(pluginsDir, dirName, 'plugin.json'), 'utf8'));
  } catch (err) {
    log.warn('plugin.json 解析失败，跳过该插件', { plugin: dirName, err: err.message });
    return null;
  }
  const runtime = normalizeRuntime(m.runtime);
  // 按 runtime 决定"要加载哪些 js"（exec 插件不加载任何 js），并做对应的存在性校验
  const filesResult = resolveLoadFiles({ m, runtime, dirName, isFile });
  if (!filesResult.ok) {
    log.warn(filesResult.reason, { plugin: dirName });
    return null;
  }
  const files = filesResult.files;
  const pid = String(m.id || dirName);
  // 插槽与设置的声明校验（S1-a）：**逐项降级**——非法项只记日志并进 errors，
  //   绝不 return null（插件因为一个拼错的插槽名就从 /api/plugins 消失，用户只会看到"插件没了"）。
  //   位置必须在 pid 之后：settings 的 key 前缀校验要拿 pluginId（`plugin.<id>.`）。
  const slotCheck = validateDeclaredSlots(m.slots);
  const settingsCheck = validateDeclaredSettings(m.settings, pid);
  if (slotCheck.errors.length) log.warn('插槽声明有非法项（已逐项忽略，插件仍注册）', { plugin: pid, errors: slotCheck.errors });
  if (settingsCheck.errors.length) log.warn('设置声明有非法项（已逐项忽略，插件仍注册）', { plugin: pid, errors: settingsCheck.errors });
  if (isPluginDisabled(disabled, pid, dirName)) {
    log.info(LOG_DISABLED, { plugin: pid });
    return null;
  }
  // PL1：provides 必选且角色合法，否则整体不注册（并打印可读原因，避免静默消失）
  const badProvides = validateProvides(m.provides);
  if (badProvides) {
    log.warn('注册失败', { plugin: pid, reason: badProvides });
    return null;
  }
  // 契约 §九：effects 与 provides 的 panel 角色互相约束，非法就不进入运行期（不静默忽略）
  //   只在**声明了 effects** 时才读脚本内容做 grep（无 effects 的插件零额外 I/O）
  let scriptText = null;
  if (Array.isArray(m.effects) && m.effects.length) {
    try {
      scriptText = files.map((f) => fs.readFileSync(path.join(pluginsDir, dirName, f), 'utf8')).join('\n');
    } catch (e) {
      log.warn('效果校验：读取脚本失败，按"找不到 registerEffect(" 处理', { plugin: pid, err: e.message });
      scriptText = '';
    }
  }
  const badEffects = validateEffects(m.effects, { provides: m.provides, scriptText, seenIds: seenEffectIds });
  if (badEffects) {
    log.warn('注册失败', { plugin: pid, reason: badEffects });
    return null;
  }
  return {
    id: pid,
    name: String(m.name || dirName),
    label: m.label ? String(m.label) : null,
    /**
     * 插件角色（契约 §一）：决定核心把它挂到哪个注册表 */
    provides: m.provides.map(String),
    version: m.version === undefined ? null : m.version,
    assets: Array.isArray(m.assets) ? m.assets.map(String) : [],
    fileKinds: Array.isArray(m.fileKinds) ? m.fileKinds.map(String) : [],
    /**
     * 列举过滤声明（可选，缺省 null）：容器文件"哪个进名册"由插件用**数据**声明。
     *   为什么不让核心去调插件的 canHandle：canHandle 需要包内字节（UnityFS 要读 moc3/.skel），
     *   列举阶段拿不到字节，调它会一律 false ⇒ 所有资源包从名册消失。语义见 sanitizeListFilter()。
     */
    listFilter: sanitizeListFilter(m.listFilter),
    /**
     * 插槽声明（S1-a）：只放**已通过校验**的那几项（名字在目录里、阶段已开放、risk 与目录一致）。
     * 非法项不进这里、也不会让插件消失 —— 而是进 slotErrors。
     * 老插件没有 slots 字段 ⇒ 空数组，行为零变化。
     */
    slots: slotCheck.slots,
    /** 插槽声明的问题项（why: unknown-slot / slot-not-open / bad-shape） */
    slotErrors: slotCheck.errors,
    /** 声明式设置键（S1-a，只 enum / boolean）：只放通过校验的，字段已归一 */
    settings: settingsCheck.settings,
    /** 设置声明的问题项（why: bad-shape / bad-type / bad-options / bad-default / duplicate-key） */
    settingsErrors: settingsCheck.errors,
    /**
     * 展示色（插件自声明，如 "#2b6cb0"）：列表徽标用它上色，前端不再按 kind 硬编码。
     * 只接受 #rgb / #rrggbb / #rrggbbaa，非法值一律按"未声明"处理（给 null ⇒ 前端走中性色），
     *   绝不替插件猜一个颜色 —— 猜错就等于用颜色撒谎。
     */
    accent: /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(m.accent || '')) ? String(m.accent) : null,
    /**
     * 匹配优先级（数字，越大越靠前）：**只用于展示归属的排序**，不参与装载决策。
     * 多个插件都声明能读同一类资源（fileKinds 都是 bundle）时，解包前无法判定谁对，
     *   于是"已解包过的包以实际命中的插件为准，没解包过的一律中性色"，
     *   优先级只决定候选列表在提示里的先后。
     */
    matchPriority: Number.isFinite(Number(m.matchPriority)) ? Number(m.matchPriority) : 0,
    produces: m.produces && typeof m.produces === 'object' ? m.produces : null,
    errorCodes: Array.isArray(m.errorCodes) ? m.errorCodes.map(String) : [],
    files: files.map((f) => `${dirName}/${f}`),
    /** 运行时（"node" | "exec"，缺省 node）：决定宿主用哪个适配器装载本插件 */
    runtime,
    /** exec 运行时的可执行入口（相对插件目录）；node 运行时为 null（入口由 files[] 末项决定） */
    entry: m.entry ? String(m.entry) : null,
    /** exec 运行时的帧协议版本；node 运行时为 null */
    frameProtocol: m.frameProtocol === undefined || m.frameProtocol === null ? null : Number(m.frameProtocol),
    /**
     * exec 运行时：解释器可执行文件（缺省由适配器按常见路径探）。
     * 为什么要在清单里声明：不同插件的依赖装在不同 Python 版本里，宿主猜不出来。
     */
    interpreter: m.interpreter ? String(m.interpreter) : null,
    /**
     * exec 运行时：依赖目录。**支持绝对路径** —— 本项目仓库常在 CIFS 上（noexec、
     * 且不能 utime .so），带 C 扩展的依赖装进去会 PermissionError，只能放本地盘，
     * 由插件在自己的 README 写明位置。相对路径按插件目录解析。
     */
    depsDir: m.depsDir ? String(m.depsDir) : null,
    /** exec 运行时：单次请求超时（毫秒）；缺省由适配器给 120s */
    requestTimeoutMs: Number.isFinite(Number(m.requestTimeoutMs)) ? Number(m.requestTimeoutMs) : null,
    /** 受限扩展点（契约 §九）：空数组表示"没声明"，前端据此建能力键白名单 */
    effects: Array.isArray(m.effects) ? m.effects : [],
    manifest: true,
  };
}

/**
 * 扫描展示类型插件目录，返回**按序加载**的插件清单。
 *
 * **只支持一种落盘形态**：`plugins/<id>/plugin.json` 清单
 *   （`{ id, name, provides[], entry, files[] }`，files 里的 js 按数组顺序加载；
 *     未写 files 时用 entry；都没有则退回 index.js）。
 *
 * 历史上的另外两种形态——目录内顶层 js（无清单）、平铺 `<name>.js`——**不再注册**：
 *   它们无法声明 `provides`，而角色是"这个插件能干什么"的唯一声明（契约 插件契约 §二 / PL1）；
 *   缺了它，插件就是一个"注册了但没人认识"的黑盒，静默消失最难查。
 *   所以这两种形态一律跳过，并打印可读原因（不是静默忽略）。
 *
 * 只做**只读发现**：不解析 js 内容、不校验语法（加载与隔离由前端 plugin-host.js 负责）。
 * files 用相对 pluginsDir 的 POSIX 风格路径（前端拼 /plugins/<rel>）。
 *
 * @returns {Array<{id:string,name:string,files:string[],manifest:boolean}>}
 */
export function readPlugins(pluginsDir, switchFile) {
  // 磁盘插件 + 内置提供者，**同一列表**返回：调用方（/api/plugins、catalog 聚合、角色索引）
  //   不需要知道"谁是内置的" —— 契约《条目状态与展示归属》§一·五 要求两者平权；
  //   靠 if (kind==='spine') 之类分支区分，就退化回"两套平行体系"了。
  //   顺序：磁盘插件在前（保持既有稳定顺序），内置项在后（展示先后由 matchPriority 决定）。
  //
  // 缓存：/api/catalog 一次请求会调本函数多次（实测 3 次），每次都重新扫目录、读全部
  //   plugin.json、还要重算内置项的内容哈希 ≈ 16ms/请求，纯浪费。这里按"插件目录 + 开关文件 +
  //   每个 plugin.json 的 mtime/size"做签名缓存。
  //   ⚠️ 不能只看目录 mtime：改 plugin.json 的**内容**不改目录 mtime（只有增删条目才改），
  //   那样会出现"插件升级了但清单还是旧的" —— 比不缓存更危险。
  const sig = pluginsSignature(pluginsDir, switchFile);
  if (readPluginsCache.sig === sig) return readPluginsCache.list.slice();
  const list = readDiskPlugins(pluginsDir, switchFile).concat(readBuiltinProviders());
  readPluginsCache = { sig, list };
  return list.slice();
}

/** readPlugins 的进程内缓存（签名不符才重建） */
let readPluginsCache = { sig: null, list: [] };

/**
 * 插件清单的指纹：目录项 + 每个 plugin.json 的 (mtime, size) + 开关文件的 (mtime, size)。
 * 任一项变化 ⇒ 签名变 ⇒ 缓存失效重扫。
 * @param {string} pluginsDir
 * @param {string} switchFile
 * @returns {string}
 */
function pluginsSignature(pluginsDir, switchFile) {
  const parts = [String(pluginsDir)];
  try {
    const st = fs.statSync(switchFile);
    parts.push(`sw:${st.mtimeMs}:${st.size}`);
  } catch { parts.push('sw:-'); }
  let ents = [];
  try { ents = fs.readdirSync(pluginsDir, { withFileTypes: true }); }
  catch { return `${parts.join('|')}|dir:-`; }
  for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory()) continue;
    try {
      const st = fs.statSync(path.join(pluginsDir, e.name, 'plugin.json'));
      parts.push(`${e.name}:${st.mtimeMs}:${st.size}`);
    } catch { parts.push(`${e.name}:-`); }
  }
  return parts.join('|');
}

/**
 * 只读磁盘插件（原 readPlugins 的逻辑，未改一行）。
 * @param {string} pluginsDir
 * @param {string} switchFile
 */
function readDiskPlugins(pluginsDir, switchFile) {
  const out = [];
  const disabled = readPluginSwitch(switchFile).disabled;
  if (!fs.existsSync(pluginsDir) || !fs.statSync(pluginsDir).isDirectory()) return out;
  let entries = [];
  try { entries = fs.readdirSync(pluginsDir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  // 效果 id 必须跨插件全局唯一（契约 §9.1）⇒ 整个扫描共享一个已见集合
  const seenEffectIds = new Set();

  const isFile = (rel) => {
    const abs = path.join(pluginsDir, rel);
    try { return fs.existsSync(abs) && fs.statSync(abs).isFile(); } catch { return false; }
  };

  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (e.isFile() && e.name.toLowerCase().endsWith('.js')) {
      const id = e.name.replace(/\.js$/i, '');
      if (isPluginDisabled(disabled, id, id)) { log.info(LOG_DISABLED, { plugin: id }); continue; }
      // 平铺单文件没有清单 ⇒ provides 无从声明 ⇒ 按契约 PL1 不注册（日志说清，别静默消失）
      log.warn('未注册：缺少 plugin.json，provides 无法声明', { plugin: id, roles: PLUGIN_ROLES.join(' / ') });
      continue;
    }
    if (!e.isDirectory()) continue;

    const manifestPath = path.join(pluginsDir, e.name, 'plugin.json');
    if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
      const entry = readPluginManifest(pluginsDir, e.name, isFile, disabled, seenEffectIds);
      if (entry) out.push(entry);
      continue;
    }

    let inner = [];
    try { inner = fs.readdirSync(path.join(pluginsDir, e.name), { withFileTypes: true }); } catch { continue; }
    const js = inner.filter((x) => x.isFile() && x.name.toLowerCase().endsWith('.js')).map((x) => x.name).sort();
    if (!js.length) continue;
    if (isPluginDisabled(disabled, e.name, e.name)) { log.info(LOG_DISABLED, { plugin: e.name }); continue; }
    // 目录里没有 plugin.json ⇒ 同上，provides 无从声明 ⇒ 不注册
    log.warn('未注册：目录内缺少 plugin.json，provides 无法声明', { plugin: e.name, roles: PLUGIN_ROLES.join(' / ') });
    continue;
  }
  return out;
}

/**
 * 读插件开关配置（config/plugins.json，JSONC）。
 *
 * 为什么用配置文件而不是 env：这是**结构性列表**（可增删多个条目），按项目约定
 *   结构化配置一律 JSON 作唯一权威，env 只承担部署差异单值。
 * 容错：文件缺失、解析失败、字段类型不对 → 一律当作「全部启用」并告警，不因配置写错让插件静默消失。
 *
 * @returns {{disabled: Set<string>}}
 */
export function readPluginSwitch(switchFile) {
  const empty = { disabled: new Set() };
  if (!fs.existsSync(switchFile)) return empty;
  let cfg = null;
  try { cfg = parseJsonc(fs.readFileSync(switchFile, 'utf8'), 'config/plugins.json'); }
  catch (err) { log.warn('config/plugins.json 解析失败，按全部启用处理', { err: err.message }); return empty; }
  const list = Array.isArray(cfg && cfg.disabled) ? cfg.disabled : [];
  const disabled = new Set(list.map((x) => String(x).trim()).filter(Boolean));
  if (disabled.size) log.info('config/plugins.json 禁用插件', { count: disabled.size, plugins: [...disabled] });
  return { disabled };
}

/** 插件是否被禁用：id 与目录名任一命中即禁用（清单里的 id 可能与目录名不同）。 */
export function isPluginDisabled(disabled, id, dirName) {
  return disabled.has(String(id)) || (dirName ? disabled.has(String(dirName)) : false);
}

/**
 * 当前**启用**的插件声明的 fileKinds 集合（如 'bundle' = Unity 资源包单文件）。
 *
 * 用途：资源条目的可见性由「有没有插件能读它」决定 —— 插件未启用时，它提供的能力整体消失，
 *   角色库里就不该再出现这类条目（条目本身是插件能力的一部分）。
 *
 * @returns {Set<string>}
 */
export function enabledPluginKinds(pluginsDir, switchFile) {
  const kinds = new Set();
  for (const p of readPlugins(pluginsDir, switchFile)) {
    for (const k of (Array.isArray(p.fileKinds) ? p.fileKinds : [])) kinds.add(String(k));
  }
  return kinds;
}

/**
 * 按**魔数/文件头**识别容器单文件（返回"容器魔数 kind"，不是插件 fileKind）。
 *
 * 为什么不能只看扩展名：资源包（Live2D 的 Unity 包）常是**无扩展名**的单文件，
 *   按扩展名过滤会一个都列不出来。容器标识在文件头，读几个字节即可判定，成本可忽略。
 *
 * 三种判据（都在文件头，不解析内容）：
 *   · `UnityFS\0`  → 'unityfs'（Unity 5+ AssetBundle）
 *   · 前 4 字节 `glTF` → 'gltf'（二进制 glTF，即 .glb）
 *   · 扩展名 .gltf 且首个非空白字节是 '{' → 'gltf'（JSON 版 glTF 没有二进制魔数，
 *     只能靠"扩展名 + 确实是 JSON 对象"两道弱判据；内容合法性交给插件的 canHandle 再验）
 *
 * 容器 kind → 插件 fileKind 的映射在 src/shared/container-kind.mjs（这里只回答"是什么容器"）。
 *
 * @param {string} abs 文件绝对路径
 * @returns {'unityfs'|'gltf'|null}
 */
export function detectBundleContainer(abs) {
  let fd = null;
  try {
    fd = fs.openSync(abs, 'r');
    const buf = Buffer.alloc(8);
    const n = fs.readSync(fd, buf, 0, 8, 0);
    // 至少要有 4 字节才可能判定（空文件 / 极短文件直接不认）
    if (n < 4) return null;
    if (n >= 8 && buf.toString('latin1') === 'UnityFS\0') return 'unityfs';
    if (buf.toString('latin1', 0, 4) === 'glTF') return 'gltf';
    // JSON 版 glTF：扩展名与首字符双重校验，避免把任意以 '{' 开头的无扩展名文件当模型
    if (path.extname(abs).toLowerCase() === '.gltf') {
      for (let i = 0; i < n; i++) {
        const byte = buf[i];
        if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue; // 跳过前导空白
        return byte === 0x7b /* '{' */ ? 'gltf' : null;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 忽略 */ } }
  }
}

/**
 * 绑定型适配器：把插件目录与开关文件固定，调用方无需重复传参。
 * @param {{pluginsDir: string, pluginSwitchFile: string}} p
 */
export function createPlugins(p) {
  // 绑一次读取函数：readPlugins 与 roleIndex 都在同一个闭包里复用它，
  //   而不是各自写一遍 `readPlugins(p.pluginsDir, p.pluginSwitchFile)`（两处实参完全相同，
  //   改一处漏一处就会变成"目录换了、角色表还是旧的"）。
  //   实际扫描频率由 readPlugins 自己的签名缓存兜住（同一请求内多次调用只扫一次）。
  const loadPlugins = () => readPlugins(p.pluginsDir, p.pluginSwitchFile);
  return {
    readPlugins: loadPlugins,
    /**
     * 角色注册表：角色 → 插件 id 列表（契约 §一 五类角色）。
     * 只列**已注册成功**的插件（PL1 校验通过的），所以这里是"核心真正认得的角色面"。
     * @returns {Record<string, string[]>}
     */
    roleIndex: () => buildRoleIndex(loadPlugins()),
    readPluginSwitch: () => readPluginSwitch(p.pluginSwitchFile),
    isPluginDisabled,
    enabledPluginKinds: () => enabledPluginKinds(p.pluginsDir, p.pluginSwitchFile),
    detectBundleContainer,
  };
}

/**
 * 由插件清单构建角色注册表（角色 → 插件 id 列表）。
 * @param {Array<{id: string, provides?: string[]}>} list
 * @returns {Record<string, string[]>} 五个角色键都齐全（无插件时为空数组）
 */
export function buildRoleIndex(list) {
  const index = {};
  for (const role of PLUGIN_ROLES) index[role] = [];
  for (const p of list || []) {
    for (const role of (p && p.provides) || []) {
      if (index[role] && !index[role].includes(p.id)) index[role].push(p.id);
    }
  }
  return index;
}

// ============================================================================
// 内置提供者（契约《条目状态与展示归属》§一·五）
//
// 内置 spine/live2d 装载器没有插件目录、没有 plugin.json，但它对"认领范围 / 展示色 / 优先级"
//   的声明必须与插件同源、同表 —— 否则 catalog 又要写 if (kind==='spine')，契约就白定了。
// 所以给它们一份**同形声明文件**（builtin-providers.json），在这里并入 readPlugins 的结果。
//
// version 不写死：由 builtinVersionHash() 按"判定相关文件"的内容哈希派生 ——
//   判定逻辑一改，指纹自动变，旧的"不支持/失败"结论整批失效（契约 §三 规则①）。
//   免人工递增版本号，也免"改了判据忘了升版本"导致旧 ⚠ 一直误导。
// ============================================================================

/** 项目根（本文件在 src/server/plugins/ ⇒ 三层） */
const REGISTRY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * 参与内置项版本哈希的文件。
 * 选它们的理由：这三处共同决定"目录型条目能不能装"的结论 ——
 *   · builtin-providers.json  —— 声明本身（accent/label/fileKinds 变了，展示与聚合就变了）
 *   · src/server/data/catalog.mjs —— 服务端目录型 support 判定（缺件 missingTextures 在此算）
 *   · src/web/spine/probe.mjs     —— 前端目录型认领判定（决定 loadResult 是否还有效）
 * 缺文件就跳过（不炸）：新环境里某个模块被挪走，也不该让插件列表整个读不出来。
 */
const BUILTIN_VERSION_FILES = [
  'src/server/plugins/builtin-providers.json',
  'src/server/data/catalog.mjs',
  'src/web/spine/probe.mjs',
];

/**
 * 内置提供者的版本号：判定相关文件内容哈希的前 8 位。
 * @param {string} [root] 项目根（缺省按本文件位置推）
 * @returns {string}
 */
export function builtinVersionHash(root = REGISTRY_ROOT) {
  // 缓存：参与哈希的文件里有 src/server/data/catalog.mjs（770 行），每算一次要读它 + 做 sha256
  //   ≈1.8ms。readPlugins 每请求会被调多次 ⇒ 不缓存等于白烧 CPU。
  //   缓存键用 (mtime, size)：文件内容一变就重算，不会返回过期版本号。
  let sig = '';
  const stats = [];
  for (const rel of BUILTIN_VERSION_FILES) {
    try {
      const st = fs.statSync(path.join(root, rel));
      stats.push({ rel, ok: true });
      sig += `${rel}:${st.mtimeMs}:${st.size};`;
    } catch {
      stats.push({ rel, ok: false });
      sig += `${rel}:-;`;
    }
  }
  if (builtinHashCache.sig === sig) return builtinHashCache.value;

  const h = crypto.createHash('sha256');
  let used = 0;
  for (const { rel, ok } of stats) {
    if (!ok) continue;
    try {
      h.update(rel);
      h.update(fs.readFileSync(path.join(root, rel)));
      used += 1;
    } catch { /* 单个文件读不了不影响其它文件 */ }
  }
  const hashValue = used ? h.digest('hex').slice(0, 8) : '0';
  builtinHashCache = { sig, value: hashValue };
  return hashValue;
}

/** builtinVersionHash 的进程内缓存（签名 = 参与文件的 mtime/size 串） */
let builtinHashCache = { sig: null, value: '0' };

/**
 * 读内置提供者声明，返回与磁盘插件**同形**的对象（可直接被 catalog / 角色索引消费）。
 * 字段口径与 readPluginManifest 对齐：缺省值一律给"未声明"（null/[]），不替它猜。
 * @param {string} [root]
 * @returns {Array<object>}
 */
export function readBuiltinProviders(root = REGISTRY_ROOT) {
  const file = path.join(root, 'src/server/plugins/builtin-providers.json');
  let doc = null;
  try {
    if (!fs.existsSync(file)) return [];
    // 声明文件允许带 _comment（团队注释），解析仍走项目的 JSONC 解析器，与插件清单同一条路径
    doc = parseJsonc(fs.readFileSync(file, 'utf8'), 'builtin-providers.json');
  } catch (err) {
    log.warn('内置提供者声明解析失败，按"没有内置项"处理', { err: err.message });
    return [];
  }
  const list = (doc && Array.isArray(doc.providers)) ? doc.providers : [];
  const version = builtinVersionHash(root);
  const out = [];
  for (const m of list) {
    if (!m || !m.id) continue;
    out.push({
      id: String(m.id),
      name: String(m.name || m.id),
      label: m.label ? String(m.label) : null,
      // 内置装载器只提供 asset-provider 这一个角色（它们不渲染面板、不挂 UI）
      provides: ['asset-provider'],
      version,
      assets: [],
      fileKinds: Array.isArray(m.fileKinds) ? m.fileKinds.map(String) : [],
      accent: /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(m.accent || '')) ? String(m.accent) : null,
      matchPriority: Number.isFinite(Number(m.matchPriority)) ? Number(m.matchPriority) : 0,
      produces: m.produces && typeof m.produces === 'object' ? m.produces : null,
      errorCodes: [],
      files: [],
      runtime: null,
      entry: null,
      frameProtocol: null,
      effects: [],
      // 内置装载器不渲染面板 ⇒ 四个字段恒为空数组；但**必须有**（缺字段会迫使消费方写特例）
      slots: [],
      slotErrors: [],
      settings: [],
      settingsErrors: [],
      manifest: false,
      /** 唯一用于区分来源的标记（诊断展示用；判定与聚合一律不读它，避免变成第二套分支） */
      builtin: true,
    });
  }
  return out;
}
