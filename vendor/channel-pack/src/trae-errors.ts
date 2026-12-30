/**
 * TRAE 上游错误分类。
 *
 * 移植自 `trae2api/internal/upstream/client.go:19-92`（Go）的 `Classify()`
 * 与 `solosse.go:60-68` 的 `Kind()`。
 *
 * ## 与 Go 版的差异：只移植分类，不移植自动冷却状态机
 *
 * 与 `lobsterai-errors.ts` 的 D2 设计哲学一致：只把 HTTP 状态码 + 响应体
 * 判定为有限几类，供上层决定「该换号还是该报错」。不在这里引入自动冷却
 * 或账号禁用——那属于 `AccountPool` 的 `modelRateLimits` + Channel Pack UI 的
 * 「重测/重置」按钮的职责范围。
 *
 * ## 限流标记的落点
 *
 * 换号循环中，调用方本模块外处理，在发现 `hard-plan` / `soft-rate` 时
 * 调用 `accountPool.updateModelRateLimit(...)` 写入限流标记。
 */

/**
 * TRAE 上游错误类别。
 */
export type TraeErrorKind =
  /** 成功（HTTP < 400）。 */
  | 'none'
  /** Plan 权益不足（1005） → 长冷却（12h）。 */
  | 'hard-plan'
  /** 429 软限流或频率超限（4011） → 短冷却（60s）。 */
  | 'soft-rate'
  /** 会话终止：refresh_token / access_token 失效 → 需重新登录。 */
  | 'session-dead'
  /** 配额超限（4008：ide_credits 耗尽）→ 等每日重置或签到。 */
  | 'quota-exceeded'
  /** 404 → 短冷却且不累计 errCount。 */
  | 'not-found'
  /** 5xx 上游故障。 */
  | 'server'
  /** 其他 4xx / 业务错误。 */
  | 'client'
  /**
   * 上游端点级拒绝（HTTP 403 JSON `access_rejected`）—— 不是账号额度或凭证问题。
   * 不换号、不刷新 token、不写限流标记，由适配器快速失败（issue #292）。
   */
  | 'access-rejected'

/**
 * 会话死亡标记。
 *
 * 对齐 Go 端 `sessionDeadMarkers`（`client.go:61`）。
 */
const SESSION_DEAD_MARKERS: readonly string[] = [
  'login', 'token 失效', 'token invalid', 'session', 'unauthorized', '401',
]

/**
 * Plan 权益不足标记。
 *
 * 对齐 Go 端 `Classify` 中 `"code":1005` + `plan` 关键词的判定。
 */
const PLAN_LIMIT_MARKERS: readonly string[] = ['"code":1005', '1005']

/**
 * 配额超限的**业务码**标记（ide_credits 耗尽）。
 *
 * 仍按基线做子串匹配：没有真实采集的响应体样本能证明上游会把 4008 写进
 * trace id 一类的位置，故不做推测性收窄。
 */
const QUOTA_CODE_MARKERS: readonly string[] = ['4008', '"code":4008']

/**
 * 配额超限的**文案**标记（**大小写不敏感**，`quota` 已覆盖
 * `exceeded the quota` / `Quota exceeded` / `quota_exceeded` / `quota reached`）。
 *
 * ⚠️ **只在非 5xx 参与判定**：5xx 是上游故障，网关错误页里出现 `quota` 一词
 * （如 `quota service temporarily unavailable`）不足以证明额度耗尽 —— 按额度
 * 处理会把账号锁 1 小时，按 `server` 处理只换号重试、不写冷却。
 */
const QUOTA_TEXT_MARKERS: readonly string[] = ['quota']

/**
 * 按 HTTP 状态码 + 响应体判定错误类别。
 *
 * 判定顺序（对齐 Go 端 `Classify` + `SOLOStreamError.Kind`）：
 *
 * 1. body 含 1005 + plan → hard-plan
 * 2. body 含 4008 → quota-exceeded（**先于 4011**，见实现处说明）
 * 3. body 含 4011 → soft-rate（频率超限）
 * 4. HTTP 401 + body 含 session-dead 标记 → session-dead（或直接 401）
 * 5. HTTP 429 → soft-rate
 * 6. HTTP 404 → not-found
 * 7. >= 500 → server
 * 8. >= 400 → client
 * 9. 否则 none
 *
 * @param status HTTP 状态码
 * @param body 响应体原文（JSON 或纯文本均可，只做子串匹配）
 */
export function classifyTraeError(status: number, body: string): TraeErrorKind {
  // 0. 端点级拒绝优先于一切关键词：报文里同时含 4011 也不能落入会写长冷却/刷新 token 的分类。
  if (isTraeEndpointRejection(status, body)) return 'access-rejected'

  const lower = body.toLowerCase()

  // 1. Plan 权益不足
  for (const marker of PLAN_LIMIT_MARKERS) {
    if (body.includes(marker) && (body.includes('plan') || lower.includes('plan'))) {
      return 'hard-plan'
    }
  }

  // 2. 配额超限（4008，ide_credits 耗尽）
  //
  // ⚠️ **必须排在 4011 之前**：两者可能同时出现在一个响应体里（网关把多个
  // 错误码拼在 msg 中）。`quota-exceeded` 需长冷却，`soft-rate` 只需短冷却 ——
  // 让较轻的类别抢先命中，会让一个已耗尽额度的账号在 60 秒后被反复重试，
  // 用户看到的却是「稍后再试」。更严重的分类必须优先。
  //
  // 文案判据只在非 5xx 生效：5xx 由第 7 步归 `server`（见 QUOTA_TEXT_MARKERS 注释）。
  if (QUOTA_CODE_MARKERS.some((marker) => body.includes(marker))
    || (status < 500 && QUOTA_TEXT_MARKERS.some((marker) => lower.includes(marker)))) {
    return 'quota-exceeded'
  }

  // 3. 频率超限（4011）
  if (body.includes('4011') || body.includes('"code":4011')) {
    return 'soft-rate'
  }

  // 4. Session 失效
  if (status === 401) {
    for (const marker of SESSION_DEAD_MARKERS) {
      if (lower.includes(marker.toLowerCase())) return 'session-dead'
    }
    return 'session-dead'
  }

  // 5. 429 软限流
  if (status === 429) return 'soft-rate'

  // 6. 404
  if (status === 404) return 'not-found'

  // 7. 5xx 上游故障
  if (status >= 500) return 'server'

  // 8. 其他 4xx
  if (status >= 400) return 'client'

  return 'none'
}

/**
 * 该类别是否应当触发「换下一个账号」。
 *
 * 除 `none` 外的每一类都换号，对齐 Go 端 handler 的每个分支都以 `continue` 结尾。
 *
 * ⚠️ `access-rejected`（403 `access_rejected`，issue #292）是端点级准入拒绝：
 * 换账号通常没有用，且一律不刷新 token、不写冷却 —— 适配器应单独快速失败。
 */
export function shouldRotateTraeAccount(kind: TraeErrorKind): boolean {
  return kind !== 'none' && kind !== 'access-rejected'
}

/**
 * 该类别的失败是否应记为该模型的限流标记。
 *
 * 只包含真正需要冷却的类别：
 * - `hard-plan`：权益不足（可视为限流）
 * - `soft-rate`：短冷却
 * - `not-found`：短冷却
 * - `quota-exceeded`：配额超限（长冷却）
 *
 * `session-dead` 与 `server` / `client` 不记限流标记——它们不是限流。
 */
export function recordsTraeRateLimit(kind: TraeErrorKind): boolean {
  return kind === 'hard-plan' || kind === 'soft-rate' || kind === 'not-found' || kind === 'quota-exceeded'
}

/**
 * 该类别是否属于终态（重试无意义，只能重新登录）。
 */
export function isTraeTerminalError(kind: TraeErrorKind): boolean {
  return kind === 'session-dead'
}

/**
 * 判定上游是否返回了「端点级拒绝」：HTTP 403 + JSON 体 `message` 含 `access_rejected`。
 *
 * 真实报文（GitHub #292）：`{"code":4011,"message":"access_rejected [U002]"}`。
 * 判据同时要求「403」「JSON」「access_rejected」：裸 4011 会误伤普通限流。
 */
export function isTraeEndpointRejection(status: number, body: string): boolean {
  if (status !== 403) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const record = parsed as Record<string, unknown>
  const nested = record.error !== null && typeof record.error === 'object' && !Array.isArray(record.error)
    ? (record.error as Record<string, unknown>).message
    : undefined
  return [record.message, record.msg, nested].some(
    value => typeof value === 'string' && value.toLowerCase().includes('access_rejected'),
  )
}

/**
 * `access_rejected` 是否**可能**由输入规模引起（用于决定要不要报 `CONTEXT_WINDOW_EXCEEDED`）。
 * U001 / U002 / 无 U 码都可能是规模问题；由调用点再用 `estimateTraeMessageTokens` 判阈值。
 */
export function isTraeContextSizeRejection(body: string): boolean {
  return body.toLowerCase().includes('access_rejected')
}

/**
 * 流内 `event:error` 的**结构化码** → 类别（**全仓唯一一份**）。
 *
 * ⚠️ 这张表**同时**是「哪些流内错误值得换号」的唯一依据：
 * 两处各写一份必然漂移，本仓库已因「同一张判据表的两个实现」复发多次。
 */
export const TRAE_STREAM_ERROR_KINDS: Readonly<Record<number, TraeErrorKind>> = {
  /** 套餐权益不足 ⇒ 长冷却 12h（与 `trae-credits.ts` 的 PlanLimit 同值）。 */
  1005: 'hard-plan',
  /** `ide_credits` 日配额耗尽 ⇒ 24h。 */
  4008: 'quota-exceeded',
  /** 频率超限 ⇒ 60s（分钟级恢复，放大到小时级是净损失）。 */
  4011: 'soft-rate',
}

/**
 * 按流内 `event:error` 的**结构化码**判定类别（**只查表，不猜文案**）。
 *
 * ## 为什么不能直接把 `{code,message}` 喂给 `classifyTraeError`
 *
 * 那个入口是**文案（子串）匹配**表：它的 `hard-plan` 判定要求 body 里**同时**
 * 出现 `1005` 与 `plan` 关键词（因为正文里恰好出现的数字 `1005` 不该被当成
 * 权益不足）。而流内 `event:error` 的 `message` **可能是空字符串** ⇒ 文案腿
 * 永远不满足 ⇒ 判成 `'none'` ⇒ 冷却 **0ms** ⇒ 限流标记写在失败那一瞬间
 * ⇒ 下次选号**立刻又选回同一个号**，换号形同虚设。
 *
 * 流内给的是**上游明确下发的枚举码**，不是正文里偶然出现的数字，故这里只查表。
 *
 * @param code 流内事件的 `code` 字段（结构化数值，**不做子串匹配**）
 * @returns 表内码的类别；**表外码返回 `undefined`**（由调用方用 1h 兜底）
 */
export function classifyTraeStreamCode(code: number): TraeErrorKind | undefined {
  return TRAE_STREAM_ERROR_KINDS[code]
}

/**
 * 该流内错误码是否**值得换号**。
 *
 * 表内三个码（1005 / 4008 / 4011）都换号。`4001`（模型不可调用）**刻意不在
 * 表内** ⇒ 不换号：换账号也是同一个模型被拒，直接如实报错更省事。
 * `4006`（体积超限）同理不换号 —— 它另有专用出口（归 `CONTEXT_WINDOW_EXCEEDED`
 * 以触发溢出压缩）。
 */
export function isRotatableTraeStreamCode(code: number): boolean {
  return TRAE_STREAM_ERROR_KINDS[code] !== undefined
}

/**
 * 流内错误的**结构化 cause**：把上游的 `code` 带到外层轮换循环。
 *
 * 为什么需要：哨兵 `LlmError` 只携带一个字符串 message，冷却分档要按**类别**
 * 取值（`quota-exceeded` 24h / `hard-plan` 12h / `soft-rate` 60s），
 * 光凭 message 只能再去解析文案 —— 那是本文件反复警告的错误做法。
 */
export class TraeStreamErrorCause extends Error {
  constructor(readonly code: number, message?: string) {
    super(message !== undefined && message.length > 0 ? message : `trae stream error code=${code}`)
    this.name = 'TraeStreamErrorCause'
  }
}
