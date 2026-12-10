/** TRAE 各错误类别的冷却时长（毫秒）。供 `trae-adapter.ts` 的轮换循环使用。 */
import type { TraeErrorKind } from './trae-errors.js'

/**
 * ## 为什么必须**按类别**分档（上游修过一次同类缺陷）
 *
 * 本模块出现前，两处轮换点一律用 `TRAE_RATE_LIMIT_FALLBACK_MS`（**1 小时**）兜底。
 * 但各错误类别的「自然恢复周期」差好几个量级：
 *
 * - **4011（频率超限）** 是分钟级恢复 —— 按 1 小时冷却会**白白损失整整一小时的
 *   可用容量**。单账号池上尤其致命：一次瞬时限流就等于「这个模型今天别想用了」，
 *   而实际上 60 秒后就该恢复。
 * - **4008（`ide_credits` 日配额耗尽）** 的积分来自每日签到，恢复周期是**一天**
 *    ⇒ 1 小时冷却会让账号在额度仍然耗尽时被反复重试，用户只看到「稍后再试」。
 *
 * 取值对齐 `trae-errors.ts` 的既有权威定义（那里的类型注释已写明各档语义），
 * 不另造一套口径。
 *
 * 上游响应若给出明确重置时间，应以那个为准；4008 没有可靠的重置字段，
 * 改的是兜底值。
 */
export const TRAE_COOLDOWN_MS: Readonly<Record<TraeErrorKind, number>> = {
  /** 配额耗尽：`ide_credits` 日配额（积分来自每日签到）⇒ 24 小时。 */
  'quota-exceeded': 24 * 3_600_000,
  /** Plan 权益不足：既有定义的长冷却 12h。 */
  'hard-plan': 12 * 3_600_000,
  /** 频率超限：既有定义的短冷却 60s（分钟级恢复，放大到小时级是净损失）。 */
  'soft-rate': 60_000,
  /** 404：1 小时（可能是暂时性路由问题）。 */
  'not-found': 3_600_000,
  /** 会话死亡：不靠冷却恢复（只能重登），记 0。 */
  'session-dead': 0,
  /** 5xx：1 小时。 */
  'server': 3_600_000,
  /** 4xx（其他）：1 小时。 */
  'client': 3_600_000,
  /** 成功，不需要冷却。 */
  'none': 0,
}

/** 按类别取冷却时长；未知类别回落 1 小时（保守，与分档前的旧行为一致）。 */
export function traeCooldownFor(kind: TraeErrorKind | undefined): number {
  if (kind === undefined) return 3_600_000
  return TRAE_COOLDOWN_MS[kind] ?? 3_600_000
}