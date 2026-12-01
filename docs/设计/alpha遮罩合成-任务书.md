# 实施任务书 · ASTC/ETC 主图 + `_AlphaTex` 遮罩合成（消除黑块）

> 根因已查清（只读分析结论，未改代码）。本任务只做**插件侧合成**，渲染层零改动。

---

## 一、现象与根因（已实测，不用重查）

```
现象：明日方舟 char_1001_amiya2.ab 渲染出现大量黑色色块，本应透明
产物：1 张 char_1001_amiya2.png（512²、RGBA）
      但 alpha 分布 = 262144/262144 全为 255（100% 不透明）
      其中 223421 像素 = 85.2% 是「纯黑且不透明」⇒ 就是那些黑块

根因：包内该套资源的主图是 fmt=34 = ETC_RGB4（**没有 alpha 通道**），
      透明度在另一张纹理里，由 Material 的 `_AlphaTex` 字段引用。
      插件只导出了 `_MainTex`，`_AlphaTex` 既没导出也没合成。
```

**证据链**（可用 UnityPy 复现）：

```
套2（当前产物用的那套）：
  SkeletonDataAsset 4820365282993109004
  → AtlasAsset 6668290182523979941，atlasFile = 2100563377289206533（= 产物那个 8149B atlas）
  → Material -3508193033657453915
      _MainTex  = 467649345264323932   （主色，ETC_RGB4）
      _AlphaTex = 5222762458972546103  （透明度遮罩，灰度；**从未被使用**）
```

---

## 二、配对依据：**必须用引用关系，禁止靠名字**

```
✔ 正确依据：Material 的 m_SavedProperties.m_TexEnvs 里成对的 `_MainTex` / `_AlphaTex`（PPtr pathID）
✘ 禁止依据：名字（`xxx[alpha]` vs `xxx`）
   原因：同一个包里 `char_1001_amiya2` 有 **2 份同名**、`char_1001_amiya2[alpha]` 也有 2 份同名，
        且两份内容不同（实测 md5 各异）——名字无法唯一标识，靠名字必然配错套。
```

**已验证**：引用链给出的配对（`4676…932` ↔ `5222…103`）与「内容暗区重合度」推算一致，
但重合度区分度只有 92% vs 96.7%，**不能单独当依据**；引用链才是权威。

---

## 三、要改的两处（parity）

### 3.1 服务端 `plugins/unitypy-bundle/worker.py`

```
· 解析 Material：UnityPy 的 `obj.read_typetree()` → `m_SavedProperties.m_TexEnvs`
  TexEnvs 是数组，每项形如 [key(string), value]；value.m_Texture 是 PPtr → pathID
· 取 `_MainTex` 与 `_AlphaTex` 两个 pathID
· 导出时：主图 + 它的 `_AlphaTex` 一起处理
· 合成：RGB 取主图解码值，A 取 `_AlphaTex` 灰度值（灰度三通道相同，取任一通道）
· 产出的 PNG 就是正确 RGBA
```

### 3.2 前端 `plugins/unity-spine-bundle/`（`lib/extract.js` / `index.js`）

```
· 前端已有 `lib/typetree.js`（可 readObject）+ `lib/common-strings.js`（含 PPtr<Texture2D>）
· 用同样的路径读 Material → `_MainTex` / `_AlphaTex`
· 解码主图后与 alpha 图合成，再编码 PNG（lib/png.js 已有）
```

**注意**：两处逻辑必须给出**同样的配对结果**（同一个包、同一套），否则前后端结论漂移。

---

## 四、边界（必须逐条处理）

| 情况 | 行为 |
|---|---|
| 没有 `_AlphaTex`（绝大多数包） | **原样导出**，零影响、零额外开销 |
| `_AlphaTex` 与主图尺寸不一致 | 最近邻缩放到主图尺寸 + 记一条 warn（不要静默） |
| 多个 Material（blend mode materials） | 只取**同时含 `_MainTex` 与 `_AlphaTex`** 的那个；没有就按无 alpha 处理 |
| `_AlphaTex` 解码失败 | 回退主图（产物保持原样）+ 记 warn，**不报错中断** |
| `_AlphaTex` 自己也是无 alpha 格式（如 ETC_RGB4） | 正常，取它的 RGB 灰度值当 alpha |
| 主图本身已带 alpha（ASTC RGBA / RGBA32） | **不合成**，直接原样（避免二次乘算把 alpha 弄坏） |

---

## 五、验收

```
① 目标包出画：chararts/char_1001_amiya2.ab
   · 产物 PNG 的 alpha **不再是 100% 全 255**，应有真实的 0/中间值分布
   · 浏览器实机：黑块消失、模型正常（用 browser_conductor__* 打开 http://127.0.0.1:8804/）
② 零回归：chararts/char_010_chen.ab（自带 alpha 的那套）行为完全不变
③ 前后端一致：同一个包，worker 产物与前端插件产物的「配对结果」一致（贴图 pathID 相同）
④ 单测：新增用例覆盖「有 _AlphaTex 合成 / 无 _AlphaTex 原样 / 尺寸不一致缩放 / alphaTex 解码失败回退」，
   **先造红**（未实现时必须失败）
⑤ 相关套件绿（不跑 --all / --browser）
⑥ 不改 version、不 push（可本地 commit）
```

---

## 六、纪律

```
· 只改 plugins/**（unitypy-bundle + unity-spine-bundle）；不动 src/web 渲染层
· **禁止用名字配对**（见第二节）；禁止为了绕开引用链而退回"名字 + 后缀"的启发式
· 合成必须在"知道该图是 rgba 还是 rgb"之后做，不能对已带 alpha 的图重复乘
· 注释写清"为什么用 _AlphaTex 而不是名字"，别复述代码
· 报告给出：改了哪些文件、产物 alpha 分布对比（改前 100% 全 255 → 改后分布）、
  四条验收的实际证据（浏览器操作 + 数值）
```
