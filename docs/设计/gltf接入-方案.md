# 方案 · 3D 模型接入（glTF 通用插件 + 3D 渲染面）

> 状态：草案，未改代码。确认后再执行。
> 第一个参考实现是 zzz-studio.app 的存档，但**插件与渲染面都必须是通用的**，不得写死该站点特有的名字、路径或字段。

---

## 门禁表

| 项 | 内容 |
|---|---|
| **任务** | 让 glTF 模型能作为资源根被识别、被列出、被渲染到同一个舞台 |
| **验收标准** | 加一个 glTF 资源根 → 左侧列出模型条目 → 点开在舞台上显示（可 orbit 旋转、自动 fit） |
| **不做什么** | ①不做右侧控制面板 ②不接渲染契约材质 ③不做描边 ④不做骨骼物理 ⑤不改解包链的既有插件 |

---

## 一、目标

- **问题**：现在舞台只认 spine / live2d 两类内容；glTF（3D）没有识别与渲染通路。
- **期望效果**：任意含 `.glb/.gltf` 的资源目录，加为根即可在左侧看到模型、在舞台上以 3D 显示。
- **成功标准**：
  - 59 个模型条目（以 zzz-studio 存档为样本）全部列出，无无关文件混入
  - 点开任一模型 → `stageReady=1`，可 orbit / zoom / reset
  - spine / live2d 面零回归

---

## 二、已确认的技术地基（带代码位置）

| # | 事实 | 位置 |
|---|---|---|
| 1 | 条目是**文件级**枚举 | `src/server/data/tree.mjs:collectEntries` |
| 2 | `file` 对象含 `rootId/rel/name/size/bytes/absPath` | `src/server/unpack/plugin-runner.mjs:397` |
| 3 | 前端取字节通道 `host.fetchFile(rootId, rel)` → `/api/file` | `src/web/infra/plugin-host-unpack.mjs:95` |
| 4 | `/api/file` **有越界防护**（`resolveSafe` 要求落在根内） | `src/server/assets/probe.mjs:169-175` |
| 5 | **服务端沙箱不注入 host**，只有 `file.bytes` | `src/server/unpack/runtime/node-vm.mjs` |
| 6 | `sha256` 能力已注入（`NS.bytes.setSha256`） | 同上 `:67` |
| 7 | `produces.kind` 是内容类型唯一来源 | `docs/契约/插件.md` §3.2 |
| 8 | `fileKinds` 是自由字符串数组，无白名单 | `src/server/plugins/registry.mjs:252` |
| 9 | 扫描器会列出 `KNOWN_FILE_EXT` 内所有文件，**无忽略机制** | `tree.mjs:19` + 根配置仅 `id/path/enabled` |
| 10 | 3D 预留已就位（`capabilities.camera='orbit-3d'` + ORBIT 边界） | `render/surfaces.js`、`render/camera/constants.js` |

**由 4/5/9 推出的两条硬约束**：

```
① 根必须是"含模型与共享资源的那个目录"（契约/贴图与模型同根），否则 fetchFile 会 403
② 3D 包只能走**前端本地解包**（服务端无 host，读不了兄弟文件与共享资源）—— 这是架构事实，不是缺陷
```

---

## 三、复用调研

| 检查项 | 结果 | 说明 |
|---|---|---|
| 已有同类插件？ | 有（结构可照搬） | `unity-spine-bundle`：`canHandle` / `resolve` / `produces` 三件套 |
| 已有 3D 渲染面？ | **有骨架** | `render/demo-3d.js`（占位，已声明 `orbit-3d`） |
| 已有相机能力？ | 有 | `camera/constants.js` 的 `ORBIT` + `limitsFor` 已支持 orbit 面 |
| 现成 three.js？ | 需引入 | 主项目零依赖；按契约 §2.4 **插件可带依赖，但必须固定版本** |
| 现成 glTF 加载？ | three 自带 | `GLTFLoader` 属 three examples；需随插件一并固定版本 |

**结论**：不重造。插件骨架照 spine 插件、渲染面照 demo-3d、相机复用已做的 orbit 预留；只有「three.js + GLTFLoader」是新增依赖。

---

## 四、影响范围

### 4.1 涉及文件

> **执行前的实测修正**：初稿只写了 `tree.mjs + config.mjs`，通读后确认**整条容器链硬编码了 `'bundle'`**，
> 因此核心改动比初稿大。下表是核对后的真实清单。

| 文件 | 性质 | 改什么 |
|---|---|---|
| `src/server/plugins/registry.mjs` | 改 | `detectBundleContainer` 从「只认 `UnityFS\0`」改为**多魔数**：`UnityFS\0 → 'unityfs'`、`glTF → 'gltf'`；返回类型扩为 `'unityfs'\|'gltf'\|null` |
| `src/server/data/catalog.mjs` | 改 | `resolveBundleProvider(plugins)` → 增加容器 kind 参数，按 `fileKinds.includes(kind)` 过滤（不再写死 `'bundle'`）；`computeEntryStateFor` 按 `file.container` 选对应 kind 的 provider |
| `src/server/data/tree.mjs` | 改 | ①`collectEntries` 支持根级 `ignore`（只影响枚举）②`containersAvailable` 从 `has('bundle')` 改为「该 kind 有启用插件」 |
| `src/server/core/config.mjs` | 改 | 根配置透传 `ignore`（可选，缺省空） |
| `src/web/app/roots*.js` | 改（轻） | 回写根配置时保留 `ignore` 字段 |
| `plugins/gltf-scene/plugin.json` | 新增 | `provides/fileKinds:['gltf']/produces.kind:'gltf'/matchPriority` |
| `plugins/gltf-scene/index.js` | 新增 | `canHandle` / `resolve` / `estimateMemory` |
| `plugins/gltf-scene/lib/*.js` | 新增 | glb 头解析、附属文件发现、契约侧车查找 |
| `src/web/render/gltf.js` | 新增 | 3D 渲染面（three.js + GLTFLoader） |
| `src/web/render/surfaces.js` | 改 | 注册 `kind:'gltf'` 表项 |
| `plugins/gltf-scene/vendor/` | 新增 | three.js r186 + GLTFLoader（固定版本） |
| `test/gltf-scene.test.mjs` | 新增 | canHandle 规则、附属排除、契约侧车查找 |
| `test/tree-ignore.test.mjs` | 新增 | ignore 生效且不影响 fetchFile |
| `test/container-kind.test.mjs` | 新增 | 多魔数探测 + 按 kind 选 provider |

### 4.2 谁调用它

```
扫描：tree.collectEntries → catalog → 前端左侧列表
解包：plugin-runner.unpackFile → gltf-scene.resolve → vfs
渲染：surface.activate → SURFACES['gltf'] → render/gltf.js
```

### 4.3 改错时的后果

| 错误 | 后果 |
|---|---|
| ignore 误伤 `/api/file` | 插件读不到契约/贴图 → 渲染失败 |
| `canHandle` 过宽 | 把 `animations.glb` / `weapon.glb` 也当条目 → 列表重复 |
| `canHandle` 过窄 | 模型列不出来 |
| three 版本漂移 | 渲染行为与契约预期不符 |
| 渲染面未声明 `capabilities.camera` | 相机走 2D 分支 → 拖拽变成平移 |

### 4.4 影响维度

| 维度 | 等级 | 说明 |
|---|---|---|
| 现有功能 | 中 | 改 `tree.mjs` 与根配置，影响所有根的枚举路径 |
| 性能 | 低 | 3D 包大（单个 glb 15~88MB），但走前端按需加载，不占服务端内存 |
| 兼容性 | 低 | `ignore` 是可选字段，旧配置零影响 |
| 安全性 | 中 | **`ignore` 不得放宽 `resolveSafe` 的越界校验**；不得允许 `../` |
| 可维护性 | 中 | 新增 three.js 依赖，需在 `THIRD_PARTY_NOTICES` 记授权与版本 |

---

## 五、设计

### 5.1 根配置新增 `ignore`

```json
{
  "id": "<根 id>",
  "path": "<含模型的目录>",
  "ignore": ["_app", "__material_renderer", "contracts", "character-icons", "ui", "fx", "fonts", "assets"]
}
```

**语义（必须写清，避免误用）**：

```
· 只作用于**列表枚举**：被忽略的目录/文件不出现在左侧列表、不参与条目计数
· **不影响 `/api/file` 读取**：插件仍可 fetchFile 到这些路径（否则契约与贴图就读不到）
· 匹配规则：目录名精确匹配或通配符（如 `*.png`）；路径按根相对 POSIX 比较
· 缺省为空 ⇒ 行为与现在完全一致（零回归）
```

### 5.2 插件 `gltf-scene`（通用）

```json
{
  "id": "gltf-scene",
  "name": "glTF 场景",
  "provides": ["asset-provider"],
  "fileKinds": ["gltf"],
  "produces": { "kind": "gltf", "entry": "resolve(file)" },
  "matchPriority": 15
}
```

**`canHandle(file)` 规则（通用，不含任何站点专有名）**：

```
① 扩展名 ∈ {.glb, .gltf}，否则 false
② 若同目录存在 `model.glb` / `model.gltf` ⇒ 只认那个（其余视为附属件）
③ 否则排除附属命名：basename 以 `animations` / `animation` / `weapon` / `weapons` 开头（后接 -_. 或结尾）
④ 通过 ⇒ true
```

**`resolve(file)` 产出**：

```
vfs://gltf-scene/<rootId>/<目录>/
  model.glb            主模型（file.bytes 原样）
  animations.glb       若同目录存在（host.fetchFile）
  contract.json        若找到"渲染契约侧车"（见 5.3）
  tex/<hash>.png       契约 resources 引用的贴图
  vb/<hash>.bin        契约 vertexBuffers 引用的缓冲
  entry.json
```

**`entry.json`**（核心不认识，只有渲染面认识）：

```json
{
  "kind": "gltf",
  "model": "model.glb",
  "animations": "animations.glb",
  "contract": "contract.json",
  "textures": ["tex/xxx.png"],
  "buffers": ["vb/xxx.bin"]
}
```

### 5.3 渲染契约侧车（通用约定，非 zzz 专属）

```
① 同目录 `contract.json` 或 `<basename>.contract.json`
② 根下 `contracts/<sha256(主模型字节)>.json`   ← sha256 用已注入的 NS.bytes 能力算
```

找不到就**不带契约**（渲染面退化成"只显示 glb"）。这是通用降级，不是错误。

### 5.4 渲染面 `gltf`

```js
// render/surfaces.js 新增
{ id: 'gltf', kind: 'gltf', cameraKind: 'orbit-3d', overlay: null,
  capabilities: { camera: 'orbit-3d' } }
```

**阶段 1 实现范围（本方案）**：

```
· 加载 model.glb → THREE.Scene
· 自动 fit：按包围盒居中 + 适配视口
· 相机：orbit（拖拽转视角、滚轮缩放、复位）
· 光照：一盏方向光 + 环境光（够看清，不做卡通着色）
· 不读契约、不描边、不播动画、不做物理
```

**明确不做**：契约材质、描边、springBones、右侧控制面板。

### 5.5 依赖策略

```
three.js 固定 r186（与契约里 threeRevision 对齐，避免将来接契约时版本漂移）
随插件分发：plugins/gltf-scene/vendor/three.module.js + GLTFLoader.js
授权记入 THIRD_PARTY_NOTICES（three.js MIT）
主项目 package.json 的 dependencies 仍为空
```

---

## 六、风险与边界

| 风险 | 可能性 | 影响 | 缓解 |
|---|---|---|---|
| `ignore` 误伤 `/api/file` | 中 | 契约/贴图 403，渲染失败 | 两条路径分离实现 + 单测钉住「ignore 后 fetchFile 仍可读」 |
| 大 glb 撑爆前端内存 | 中 | 页面卡死/OOM | 先只加载 model.glb；`estimateMemory` 声明 `peakBytes` 让准入拦；实测 15MB / 88MB 两档 |
| three 版本与将来契约不匹配 | 中 | 接契约时着色不对 | 现在就锁 r186 |
| 服务端不认领导致行为不一致 | 高 | 服务端 resolve 返回空 → 前端兜底 | 插件在服务端**显式返回 null/不认领**（而非抛错），由前端接管 |
| 列表被无关文件淹没 | 高 | 用户体验差 | `ignore` 配置 + 文档写清典型值 |

**边界条件（逐条要有测试）**：

```
· 空目录 / 无 .glb ⇒ 不产生条目，不报错
· .glb 文件损坏（magic 不是 glTF）⇒ canHandle 返回 false，不硬认
· 同目录同时有 model.glb 与 other.glb ⇒ 只认 model.glb，other 不列
· 契约文件存在但 JSON 损坏 ⇒ 不带契约、记 warn，不中断
· 契约引用的贴图缺失 ⇒ 该槽位跳过、记 warn，模型仍显示
· 无 animations.glb ⇒ entry 里该字段为 null，渲染面不报错
· 两个根指向同一目录 ⇒ 各自独立枚举（现有行为，不改）
```

---

## 七、执行看板

### 阶段一 准备

```
1 读 tree.mjs 全文，确认 collectEntries 的所有调用方（catalog / 计数 / 前端树）
2 读根管理前端，确认保存时会不会丢掉未知字段（ignore）
3 跑现有套件记基线
4 在 /tmp 造一个最小 glTF 样本（1 个 model.glb + 1 个 animations.glb），不依赖 5.6GB 存档
```

### 阶段二 修改（从简到难）

| 步 | 改什么 | 提交信息 |
|---|---|---|
| 1 | `tree.mjs` + `config.mjs`：根级 `ignore`，只影响枚举 | `feat(scan): 根配置支持 ignore（只影响列表枚举）` |
| 2 | 前端根管理：回写时保留 `ignore` | `fix(roots): 保存根配置不丢 ignore 字段` |
| 3 | `plugins/gltf-scene`：`canHandle` + 最小 `resolve`（只带 model.glb） | `feat(plugin): gltf-scene 识别 glb 并产出 vfs` |
| 4 | 附属文件发现（animations/weapon）+ 契约侧车查找 | `feat(plugin): gltf-scene 带上附属 glb 与契约侧车` |
| 5 | `render/gltf.js` + `surfaces.js` 注册（three r186） | `feat(render): gltf 渲染面（orbit 相机 + 自动 fit）` |
| 6 | 测试：ignore 生效/不影响 fetchFile、canHandle 规则、契约查找 | `test: gltf 接入相关用例` |

### 阶段三 验证

见第八节。通过后合并成一次干净提交。

### 阶段四 收尾

```
· 更新 docs/契约/插件.md（新增 fileKinds: gltf、kind: gltf）
· 更新 docs/参考/支持边界.md
· THIRD_PARTY_NOTICES 记 three.js
· 经验固化（如踩到坑）
· 版本号按纪律先沟通
```

---

## 八、验证方案

### 单测（脚本存 `test/`）

```
test/tree-ignore.test.mjs
  · 忽略目录后条目不列出、计数不含
  · 忽略目录内的文件仍可经 /api/file 读取（关键！）
  · 无 ignore 时行为与改前完全一致

test/gltf-scene.test.mjs
  · canHandle：model.glb 认；animations.glb 不认；weapon.glb 不认
  · 同目录有 model.glb 时，其他 .glb 不认
  · .glb 但 magic 不是 glTF ⇒ false
  · 契约侧车：contracts/<sha>.json 命中 / 不命中 / JSON 损坏

先造红：把规则改回"认所有 .glb" ⇒ 用例必须失败
```

### 集成（用真实样本）

```
· 加一个 glTF 根（用 zzz-studio 存档，仅作为样本）
· GET /api/catalog?root=<id> ⇒ 条目数 = 模型数（不含 animations/weapon）
· POST /api/unpack/resolve ⇒ files 含 model.glb + entry.json；有契约时含 contract.json
```

### 人工（浏览器实机，必须做）

```
· 左侧出现模型条目，无无关文件
· 点开 → stageReady=1、模型居中、可拖拽转视角、滚轮缩放、复位
· 切到 spine / live2d 面 → 行为与改前一致
```

### 回归

```
· 现有 spine / live2d / astc / live2d-files / camera-capability 套件全绿
· 现有根（不含 ignore 字段）扫描结果与改前逐条相同
```

---

## 九、后续优化清单（本方案不做）

```
1 动画播放（animations.glb + 时间轴/动作列表）
2 渲染契约材质（diffuse/lighting/rim/emission/matcap/gi）
3 描边（vertexBuffers kind=outline 的 stride=7 缓冲）
4 springBones 骨骼物理
5 右侧控制面板（对齐原项目的 Shading/Light/Camera/Skins/Physics 等）
6 武器层（weaponLayers）
7 three.js 按需拆分（只打 GLTFLoader + 必需模块，减小体积）
```

---

## 十、假设与待确认

```
· 假设：glTF 资源根通常是"站点根"（模型与共享资源同根），而不是单独的 models/ 目录
  —— 若某项目把模型和资源分开放，需要多根引用能力（本方案不支持）
· 待确认：three.js 随插件分发 vs 走 CDN —— 本方案选前者（离线可用、版本可控）
· 待确认：`ignore` 是否需要前端 UI 编辑入口 —— 本方案先只支持配置文件
```
