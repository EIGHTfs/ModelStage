// render/camera/constants.js —— 相机唯一常量来源
//
// 为什么单独放一个模块：缩放范围、档位步长、fit 边距这三个数**只允许在这里出现**。
//   任何逻辑文件里再写裸数字（0.125 / 16 / 0.1 / 0.05）都视为违规 ——
//   调范围时只改这一处，两套渲染（Spine / Live2D）才不会各自漂移。
// 数值来源：引擎 `SpineEngine.SCALE_MIN/SCALE_MAX/FIT_MARGIN`（= 0.125 / 16 / 0.05），
//   档位步长 0.1 对应引擎 `userScale *= (1 + t*0.1)` 的一档 ±10%。

// 面 → 相机覆盖值的键由元数据表给（不在这里写 kind 二分）
import { byKind } from '../surfaces.js';

/** 相机通用参数（Spine 与 Live2D 共用同一份） */
export const CAMERA = Object.freeze({
  /** 最小缩放（12.5%） */
  MIN: 0.125,
  /** 最大缩放（1600%） */
  MAX: 16,
  /** 一档步长：scale *= 1 + dir * STEP（±10%） */
  STEP: 0.1,
  /** fit 边距：最终系数 = (1 - FIT_MARGIN) */
  FIT_MARGIN: 0.05,
});

/**
 * Live2D 专用覆盖值（默认空 ⇒ 与 CAMERA 完全一致）。
 * 将来若需要为保护画质而限制 Live2D 的放大范围，**只在这里覆盖**，不改任何逻辑。
 * 例：{ MAX: 8 } 表示 Live2D 最多 8×，其余仍用 CAMERA。
 */
export const LIVE2D_OVERRIDE = Object.freeze({});

/**
 * 主体包围盒排除名单（部件名不区分大小写、按子串匹配）。
 * 用途：Live2D 没有骨骼/插槽语义，靠部件名剔除场景板与特效，逼近 Spine 的 `subject` 语义。
 */
export const SUBJECT_EXCLUDE = Object.freeze(['bg', 'back', 'background', 'effect', 'mask', 'scene', 'kazari']);

/**
 * 三维（轨道相机）面的边界承载位：距离与俯仰。
 *
 * 本字段只是**结构就位**：当前没有任何实现消费它（没有 3D 渲染器），
 *   目的是让 `limitsFor` 的形状在接入 3D 之前就稳定下来 —— 将来写轨道相机时
 *   数值往这里填，不必回头改 `limitsFor` 的返回形状与所有调用点。
 * 与契约里 `capabilities.camera = 'orbit-3d'` 是同一个语义键，两处必须一致。
 */
export const ORBIT = Object.freeze({
  /** 最近距离（推拉到最近处仍能看到主体） */
  MIN_DISTANCE: 0.5,
  /** 最远距离（再远就只剩一个小点，收益极低） */
  MAX_DISTANCE: 12,
  /** 最低俯仰角（弧度）：约 8.6°，再低会看到地平面以下 */
  MIN_POLAR: 0.15,
  /** 最高俯仰角（弧度）：约 83°，避免与极点重合导致万向锁抖动 */
  MAX_POLAR: 1.45,
});

/**
 * 面元数据表里 `cameraKind` 取这个值表示"该面用轨道相机"。
 * 数值/形状由 ORBIT 承载；这里只是判定键。
 */
export const ORBIT_CAMERA_KIND = 'orbit-3d';

/**
 * 各面的相机覆盖值表（键 = 面元数据表的 cameraKind）。
 * 加新面时若要限制它的缩放范围，在这里加一个键 —— 不必改 limitsFor 的判断。
 */
const CAMERA_OVERRIDES = Object.freeze({
  live2d: LIVE2D_OVERRIDE,
  // 3D 面的缩放落在"距离"上，量级与 2D 的 userScale 不同，因此给一份独立覆盖值
  [ORBIT_CAMERA_KIND]: Object.freeze({ MIN: ORBIT.MIN_DISTANCE, MAX: ORBIT.MAX_DISTANCE }),
});

/**
 * 取某个后端实际生效的 limits（CAMERA 叠加该面的覆盖值）。
 *
 * 覆盖关系查 render/surfaces.js 的 cameraKind，不再写 `kind === 'live2d'`：
 *   未知 kind ⇒ 不叠加覆盖、直接用通用值。这里刻意**不抛错**：
 *   相机范围有通用兜底，不像画布/面模式那样写错就错乱，所以"查不到覆盖表键"等同于"这个面没有特殊限制"。
 *
 * 2D 面返回形状**只有 { min, max }**（一个字段都不多）：交互/相机层按此读写缩放，
 *   多给字段不会报错但会让"3D 结构已就位"这件事看不出边界；只有声明了轨道相机的面
 *   才额外带 `orbit`（距离/俯仰），且该字段当前无人消费。
 * @param {'spine'|'live2d'|'three'} kind
 * @returns {{min: number, max: number, orbit?: {distance: {min: number, max: number}, polar: {min: number, max: number}}}}
 */
export function limitsFor(kind) {
  const meta = byKind(kind);
  const override = meta ? (CAMERA_OVERRIDES[meta.cameraKind] || null) : null;
  const min = override && typeof override.MIN === 'number' ? override.MIN : CAMERA.MIN;
  const max = override && typeof override.MAX === 'number' ? override.MAX : CAMERA.MAX;
  const limits = { min, max };
  if (meta && meta.cameraKind === ORBIT_CAMERA_KIND) {
    limits.orbit = {
      distance: { min: ORBIT.MIN_DISTANCE, max: ORBIT.MAX_DISTANCE },
      polar: { min: ORBIT.MIN_POLAR, max: ORBIT.MAX_POLAR },
    };
  }
  return limits;
}
