// data/ignore.mjs —— 资源根级 `ignore` 的匹配器（**只用于枚举，不参与任何读取**）
//
// 用途：让用户在配置里声明"这些目录/文件不是模型，别列进左侧名册"。
//   ★ 硬约束：ignore **不得**影响读文件（/api/file、插件 host.fetchFile）。
//     否则被忽略目录里的契约/贴图读不到，渲染必失败 —— 这是本功能最容易踩的坑，
//     所以匹配器只被列举路径（tree/catalog）使用，读取路径（assets/probe.resolveSafe）完全不引用它。
//
// 匹配规则（刻意保持简单可预期，不做完整 glob 语法）：
//   · 以 `/` 结尾的 pattern 只匹配目录（`_app/` 不匹配同名文件）
//   · 含 `*` / `?` 时按通配符匹配（`*` = 任意字符序列，`?` = 单字符）
//   · 不含通配符时按**整段相等**匹配：既比根相对路径（`ui/x.png`），也比末段名字（`x.png`）
//     —— 用户写 `ui` 时想忽略 `ui/` 目录，写 `*.png` 时想忽略所有 png，两种都要好使。
//   · 路径一律用根相对 POSIX（不写绝对路径、不允许 `..`）

/** 把一条 pattern 转成正则（只认 `*` / `?`，其余字符全部转义） */
function patternToRegExp(pattern) {
  let body = '';
  for (const char of pattern) {
    if (char === '*') body += '.*';
    else if (char === '?') body += '.';
    else body += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${body}$`);
}

/**
 * 规整用户写的 pattern 列表：去空白、去空项、去 `./` 前缀、绝对路径与 `..` 直接丢弃（不猜意图）。
 * @param {unknown} raw 配置里的 ignore 值
 * @returns {Array<{pattern: string, dirOnly: boolean}>}
 */
export function normalizeIgnorePatterns(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    let pattern = item.trim();
    if (!pattern) continue;
    pattern = pattern.replace(/^\.\//, '');
    if (pattern.startsWith('/') || pattern.includes('..')) continue; // 只接受根相对路径
    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.replace(/\/+$/, '');
    if (!pattern) continue;
    out.push({ pattern, dirOnly });
  }
  return out;
}

/**
 * 建一个匹配器。
 * @param {unknown} rawIgnore 配置里的 `ignore` 原值（任何形状都不抛：非数组按空处理）
 * @returns {(relPath: string, name: string, isDir: boolean) => boolean}
 */
export function createIgnoreMatcher(rawIgnore) {
  const rules = normalizeIgnorePatterns(rawIgnore).map((rule) => ({
    dirOnly: rule.dirOnly,
    // 同一 pattern 同时用于"整条相对路径"与"末段名字"：两者都按整段比，避免 `ui` 命中 `ui2`
    exact: !rule.pattern.includes('*') && !rule.pattern.includes('?') ? rule.pattern : null,
    regexp: patternToRegExp(rule.pattern),
  }));
  if (!rules.length) return () => false;

  return function isIgnored(relPath, name, isDir) {
    const pathText = String(relPath || '').replace(/\\/g, '/');
    const nameText = String(name || pathText.split('/').pop() || '');
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.exact !== null) {
        if (pathText === rule.exact || nameText === rule.exact) return true;
        continue;
      }
      if (rule.regexp.test(pathText) || rule.regexp.test(nameText)) return true;
    }
    return false;
  };
}
