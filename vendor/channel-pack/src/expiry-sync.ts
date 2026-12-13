import type { AccountPool } from './account-pool.js'
import type { ProviderAccountEntry } from './types.js'
import { REFRESH_LEAD_MS } from './refresh.js'
import { persistCredentialSafely } from './credential-persist.js'

/**
 * 账号池「有效期」的共享回写与 lead-time 判据。
 *
 * ## 为什么需要这个模块（issue !IKIRTT 的真实缺陷）
 *
 * UI 账号卡片的「有效期：已过期」读的是**账号池的 `expiresAt`**
 * （`plugin-src/client/channel-pack.js` 的 `account.expiresAt <= Date.now()`），
 * 而不是凭据里 access_token 的真实 `exp`。于是只要凭据被更新过而**索引没跟上**，
 * 就会出现「显示已过期、但发消息完全正常」的数据源分叉。
 *
 * 这条分叉有两条产生路径，都真实发生过：
 *
 * 1. **按需续期不回写**：`refreshAccountCredential`（RPC `account.refresh` 走的
 *    路径）原先只有 raccoon 记得 `pool.updateAccount({ expiresAt })`，
 *    其余七个 provider 只 `credentials.set` —— 续期成功了、凭据换新了，
 *    UI 却纹丝不动，且没有任何自救手段（「重测」按钮的 refresh 是刻意的 no-op）。
 * 2. **定时器首轮要等满一个周期**：`src/index.ts` 的多账号续期只有 `setInterval`、
 *    没有启动时首轮，短寿命 provider（cline 1h / codearts 2h / raccoon 3h）
 *    在宿主关闭期间到期后，最长要等 30 分钟才第一次被处理。
 *
 * 本模块把 raccoon 已经验证过的写法抽成一份实现，让九个 provider 共用 ——
 * 与 AGENTS.md「差异收敛到产品配置、缺陷只修一遍」的一贯做法一致。
 */

/** 池内条目的现值（用于「变了才写盘」的短路）。 */
export interface ExpiryCurrentValue {
  expiresAt?: number
  refreshable?: boolean
}

/**
 * 回写有效期所需的**最小**账号池能力。
 *
 * 刻意不依赖整个 `AccountPool` 类：本模块只做「反查 + 打补丁」两件事，
 * 与账号池的缓存、落盘、模型黑名单等无关。收窄到接口也让单测可以直接
 * 传一个结构替身，而不必先构造真池。
 */
export interface ExpirySyncPool {
  updateAccount(
    id: string,
    patch: Partial<Pick<ProviderAccountEntry, 'expiresAt' | 'refreshable'>>,
  ): Promise<void>
  findAccountIdByCredential(provider: string, identity: string): Promise<string>
}

/** 从各家凭据取过期信息的能力（各 provider 凭据类型不同，故以提取器注入）。 */
export interface ExpiryAccessors<TCredential> {
  /** access_token 的过期时刻（毫秒）；`undefined` 表示凭据里读不到。 */
  expiresAtOf: (credential: TCredential) => number | undefined
  /**
   * **refresh_token 自己的过期时刻**（毫秒）；`undefined` 表示读不到 / 该渠道无此概念。
   *
   * ## ⚠️ 为什么需要这条腿（上游 577b27a7，issue 实测两账号同日报废）
   *
   * 华为 STS 的 `refresh_token` JWT 里 `exp` **恒等于「登录时刻 + 30 天」，续期
   * **不**延长它**；而 `access_token` 寿命恒为 2 小时。⇒ 最后一天两侧严重不对称：
   *
   * - lead-time 最早放行时刻 = access 到期 − 60m
   * - 实测某账号 20:05:48 才放行，而 refresh **19:59:58 就死了** ⇒ 差 5.8 分钟
   *   ⇒ 那次续期「成功得太晚」，随后的 refresh 已只剩 54 分钟寿命 ⇒ 报废。
   *
   * ⇒ 判据必须**两条腿取「或」**（任一条进入告警区间就续期，两条腿都能被拉满）。
   *
   * ## ⚠️⚠️ 取「与」会**制造**新缺陷
   *
   * refresh 剩 3 天、access 剩 2 分钟（**正常态**）时取「与」反而不续 ⇒ access
   * 一过期账号就报废，而此刻 refresh 明明还活着。
   *
   * ## 其余渠道零影响
   *
   * 不提供本腿时判据退化为**单腿**（与改动前逐字节相同）。其余几家的 refresh 都
   * 比 access 长（buddy 14 天 / cline 30 天 / minimax 30 天）⇒ 补这腿无影响。
   */
  refreshExpiresAtOf?: (credential: TCredential) => number | undefined
  /**
   * 凭据是否仍可续期。
   *
   * ⚠️ **不提供时只同步 `expiresAt`、绝不碰 `refreshable`**。Loomy 必须走这条：
   * 它的 `isLoomyRefreshable` **恒为 `false`**（服务端没有任何 refresh 端点，
   * 这是诚实标记），若让共享实现据此把池里写 `false`，反而会把账号池改成
   * 与该产品实际行为不符的状态。
   */
  refreshableOf?: (credential: TCredential) => boolean
  /**
   * `AccountPool.findAccountIdByCredential` 的凭据身份。
   *
   * ⚠️ 该参数的语义是「**凭据内容**」（通常是 access_token）而**不是 ref 名**，
   * 传 ref 名会恒匹配失败且**静默无报错**（raccoon 踩过，见其方法注释）。
   */
  identityOf: (credential: TCredential) => string
  /**
   * **凭据的签发时刻**（毫秒）；`undefined` 表示读不到。
   *
   * ## 为什么用它做「保活」判据（上游 77a0e87a / issue #124，本 fork 2026-11-23 移植）
   *
   * refresh 会**重签** access_token ⇒ JWT 的 `iat` **天然就是「上次刷新时刻」**，
   * 不需要新字段。
   *
   * ⚠️ **不按「固定天数 N」也不按「TTL 比例」**（上游实测依据）：Buddy 的三批
   * TTL 是 60 / 30 / 28 天且在**持续收缩**；按 `60 × 20% = 12 天` 会贴到闲置窗口
   * 红线，而 TTL 再缩到 3 天时 `N = 7` 又不够 ⇒ 只有「**距上次刷新的时长**」
   * 与 TTL 无关。
   *
   * ⚠️ **读不到 ⇒ fail-open 退回旧行为**（不是 fail-closed）：否则所有解不出
   * JWT 的凭据会每 30 分钟被无谓刷一次。
   */
  issuedAtOf?: (credential: TCredential) => number | undefined
}

/** 容差：毫秒时间戳来自 JWT 的秒级 `exp`，换算后可能有 1 秒内的舍入。 */
const EXPIRY_TOLERANCE_MS = 1000

/**
 * **保活上限：距上次刷新满 7 天就主动续一次**（上游 77a0e87a）。
 *
 * ## 缺陷（issue #124）
 *
 * CodeBuddy 的 `access_token` 有效期**以天计**（上游实测三批 60 / 30 / 28 天，
 * 在持续收缩），而 lead-time 判据只在「距过期不足 1 小时」放行 ⇒ 调度器每 30
 * 分钟一轮但**每轮都被跳过** ⇒ `refresh_token` 闲置 28 天被服务端**作废**：
 *
 * ```
 * POST /v2/plugin/auth/token/refresh → 401 {"code":12153,"msg":"refresh token is invalid"}
 * ```
 *
 * ⇒ 用户看到「凭据过期 / API 密钥无效」，**只能重新登录**。
 *
 * ## ⚠️ 为什么是「7 天」而不是比例
 *
 * 见 {@link ExpiryAccessors.issuedAtOf}：TTL 在收缩，"距上次刷新的时长"与 TTL 无关。
 * 7 天是上游按 28 天最短 TTL 取的安全余量（留出 4 倍冗余）。
 *
 * ## ⚠️⚠️ 绝不能改 `REFRESH_LEAD_MS`
 *
 * 那是**九家共用**的：改大等于让 codearts / officeace 这类 TTL≈1 小时的渠道
 * **每轮都续期**，把它们的一次性 `refresh_token` 全烧光（2026-10-27 两次同型事故）。
 * ⇒ 保活是**可选腿**，只有提供 `issuedAtOf` 的渠道（buddy / workbuddy）生效。
 */
export const KEEPALIVE_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 本轮是否需要为该凭据发一次续期请求（lead-time 语义）。
 *
 * 与单凭据时代 `computeFirstRefreshDelayMs` 的 `expiresAt - now <= REFRESH_LEAD_MS`
 * 同一判据：**距过期不足 1 小时（或已过期、或读不到过期时间）才刷**。
 *
 * ## 为什么判据用**凭据的**过期时间而不是账号池的 `expiresAt`
 *
 * 池值正是本缺陷里可能陈旧的那份数据（按需续期不回写、老版本从未回写）。
 * 拿它当判据会让「凭据其实快过期」的账号被跳过；而凭据本体是权威值，
 * 读它只是一次本地存储访问，不花网络也不花模型额度。
 *
 * @param expiresAtMs 凭据 access_token 的过期时刻；`undefined` 一律视为需要刷。
 */
export function shouldRefreshNow(
  expiresAtMs: number | undefined,
  nowMs = Date.now(),
  /**
   * **refresh_token 自己的过期时刻**（可选第三参，见 {@link ExpiryAccessors.refreshExpiresAtOf}）。
   *
   * ⚠️ 两条腿取**「或」**：任一进入告警区间就续期。
   * 取「与」会把「refresh 还有 3 天、access 只剩 2 分钟」这个**正常态**判成不用续
   * ⇒ access 一过期账号报废，而 refresh 明明还活着（上游 577b27a7 明列的陷阱）。
   *
   * ⚠️ 不传时行为**与改动前逐字节相同**（其余各家 refresh 都比 access 长，无需此腿）。
   */
  refreshExpiresAtMs?: number,
  /**
   * **凭据的签发时刻**（可选第四参）—— 保活腿（上游 77a0e87a / issue #124）。
   *
   * 语义与前三腿**不同**：前三腿问「**是不是快过期了**」，这条问
   * 「**是不是太久没续了**」。两者都成立才需要刷的场景不同，故取「或」。
   *
   * ⚠️ 传 `undefined` ⇒ **跳过这条腿**（fail-open，退回旧行为）。
   * 绝不因此判「需要刷」—— 否则所有解不出 JWT 的凭据会每 30 分钟白刷一次。
   */
  issuedAtMs?: number,
): boolean {
  if (expiresAtMs === undefined || !Number.isFinite(expiresAtMs)) return true
  if (expiresAtMs - nowMs <= REFRESH_LEAD_MS) return true
  // refresh 寿命腿（可选）：同样用 lead-time 判据，两腿取「或」
  if (refreshExpiresAtMs !== undefined && Number.isFinite(refreshExpiresAtMs)
    && refreshExpiresAtMs - nowMs <= REFRESH_LEAD_MS) {
    return true
  }
  /**
   * 保活腿（可选）：距**上次刷新**（= access_token 的 `iat`）已满
   * {@link KEEPALIVE_MAX_IDLE_MS} ⇒ 主动续一次，避免 `refresh_token` 因长期闲置
   * 被服务端作废（Buddy 闲置 28 天即 401/12153，只能重新登录）。
   *
   * ⚠️ 只判 `issuedAtMs` 存在；`NaN` / 非有限值同样跳过（fail-open）。
   */
  if (issuedAtMs !== undefined && Number.isFinite(issuedAtMs)
    && nowMs - issuedAtMs >= KEEPALIVE_MAX_IDLE_MS) {
    return true
  }
  return false
}

/**
 * 把凭据的过期信息同步回账号池（UI 读的就是这里）。
 *
 * 三条从 raccoon 既有实现继承下来的硬规矩，改动时必须保持：
 *
 * 1. **失败只记日志、绝不上抛**：调用点是「凭据已经续期成功」之后，
 *    此时因为写索引失败而报错，会让用户以为续期失败、甚至触发无谓的重新登录。
 *    索引是展示层数据，不该反噬凭据本身。
 * 2. **优先用调用方给的 `accountId`**：`refreshAll` 手里本来就有 entry，
 *    无需反查；只有在缺失时才退化为按凭据身份遍历账号池比对。
 * 3. **现值一致时不写盘**：账号列表是整体落盘的，否则定时器每 30 分钟
 *    会把 39 条记录全量重写一遍，白耗 I/O。
 *
 * ⚠️ `expiresAt` 取不到时**不覆盖**池内旧值：`updateAccount` 做的是
 * `{ ...entry, ...patch }`，把字段写成 `undefined` 后落盘会被 `JSON.stringify`
 * 整个丢弃，UI 于是显示「未知」—— 保留旧信息比抹掉它更有价值。
 */
export async function syncAccountExpiry<TCredential>(params: {
  /** 账号池；未提供时静默跳过（兼容不传 pool 的既有调用方）。 */
  pool: ExpirySyncPool | undefined
  /** 账号池里该 provider 的 id，如 `'cline'` / `'codearts'`。 */
  provider: string
  /** 已从凭据算好的过期信息。 */
  credential: TCredential
  accessors: ExpiryAccessors<TCredential>
  /** 调用方已知的账号 id；缺失时按凭据身份反查。 */
  accountId?: string
  /** 池内现值，提供时启用「变了才写盘」短路。 */
  current?: ExpiryCurrentValue
  /** 日志前缀，如 `'[cline]'`。 */
  tag: string
  warn?: (message: string) => void
}): Promise<void> {
  const { pool, provider, credential, accessors, accountId, current, tag } = params
  if (pool === undefined) return
  try {
    let id = accountId
    if (id === undefined || id.length === 0) {
      id = await pool.findAccountIdByCredential(provider, accessors.identityOf(credential))
    }
    if (id === undefined || id.length === 0) return

    const expiresAt = accessors.expiresAtOf(credential)
    const refreshable = accessors.refreshableOf?.(credential)
    if (expiresAt === undefined && refreshable === undefined) return
    const expiryChanged = expiresAt !== undefined
      && (current?.expiresAt === undefined
        || Math.abs(current.expiresAt - expiresAt) > EXPIRY_TOLERANCE_MS)
    const refreshableChanged = refreshable !== undefined
      && (current === undefined || current.refreshable !== refreshable)
    if (!expiryChanged && !refreshableChanged) return

    await pool.updateAccount(id, {
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(refreshable === undefined ? {} : { refreshable }),
    })
  } catch (error) {
    params.warn?.(
      `${tag} 凭据处理成功但回写账号池的有效期失败（不影响使用）：`
      + `${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * `refreshAll` 的单账号编排：需要刷就刷、不需要就把池值对账。
 *
 * 「不需要续期」的分支**不是**一句 `continue` 就完事 —— 存量账号的凭据早已在
 * 别处（IDE / 上一轮定时续期）续好了，只有池里还是旧值；若跳过时对账缺失，
 * UI 会**永远**显示「已过期」，正是本 issue 里最难自愈的那一半。
 *
 * @returns 是否真的发了一次续期请求（供调用方计数/日志）。
 */
export async function refreshAccountWithReconcile<TCredential>(params: {
  pool: ExpirySyncPool
  provider: string
  tag: string
  accountId: string
  credential: TCredential
  accessors: ExpiryAccessors<TCredential>
  /** 池内现值（通常就是 `entry` 本身）。 */
  current?: ExpiryCurrentValue
  /** 执行真正的续期并**落盘凭据**；失败应抛错。 */
  refresh: (credential: TCredential) => Promise<TCredential>
  /** 续期成功后写回凭据存储。 */
  save: (credential: TCredential) => Promise<void>
  /**
   * 造出**本家**的「refresh_token 已失效」错误（见下方落盘失败那一节）。
   *
   * ## ⚠️⚠️ 终态错误的**类型必须由调用方给**（上游 PR159 首版缺陷，2026-10-28 修）
   *
   * 首版让本模块 `import { RefreshTokenExpiredError } from './oauth.js'`（codearts
   * 的类），注释声称「各家 `refreshAll` 都按 `instanceof` 判终态 ⇒ 九家同时受益」。
   * **这句不成立**：每家都有**自己的**同名类（buddy 用 `buddy-oauth.ts` 的、
   * trae/qoder/cline/lobsterai 各自定义、gemini 是 `GeminiRefreshTokenExpiredError`、
   * minimax 是 `MinimaxRefreshTokenExpiredError`、accio 是 `AccioRefreshTokenExpiredError`），
   * 跨模块 `instanceof` **恒为 false** ⇒ 另外几家仍落「非终态」分支，账号照样**静默死**。
   * 本 fork 实测有 **8 个同名类**（见 `grep -rn 'class RefreshTokenExpiredError'`）。
   *
   * 另一种写法（本模块自定义一个中立类）同样不行：它不属于任何一家的判据。
   * ⇒ 只能由调用方把自己的类**注入**进来。
   *
   * ## 为什么该参数是**必填**而不是可选带默认值
   *
   * 可选 + 默认 = 「漏接线」是**静默**的（退回普通 Error ⇒ 又变回静默死号），
   * 正是本缺陷的形态。必填 ⇒ 任何新增调用点漏传都会在类型检查时变红，不靠人记得。
   */
  makeTerminalError: (message: string) => Error
  warn?: (message: string) => void
  info?: (message: string) => void
  /**
   * 落盘失败时的**恢复**辅助（2026-12-13 加固）。
   *
   * - `credentialRefName`：恢复文件名用它（缺省回落到 `accountId`）；
   * - `stateHome`：恢复目录的父目录（通常是 channel-pack 的 home）。
   *   缺失时退化成旧行为：两次重试皆失败即判终态。
   *
   * ⚠️ 两个都是可选的：不传时行为与加固前**逐字节一致**（不改变既有调用方语义）。
   */
  credentialRefName?: string
  stateHome?: string
  /** 落盘失败用的日志出口（比 `warn` 更醒目；缺失时回落 `warn`）。 */
  error?: (message: string) => void
}): Promise<boolean> {
  const { pool, provider, tag, accountId, credential, accessors, current, refresh, save } = params
  const expiresAt = accessors.expiresAtOf(credential)
  /**
   * 三条腿：access 到期 / refresh 寿命 / **保活**（距上次续期满 7 天）。
   * ⚠️ `issuedAtOf` 只有 buddy/workbuddy 提供 ⇒ 其余八家的行为**逐字节不变**。
   */
  const refreshExpiresAt = accessors.refreshExpiresAtOf?.(credential)
  const issuedAt = accessors.issuedAtOf?.(credential)

  if (!shouldRefreshNow(expiresAt, Date.now(), refreshExpiresAt, issuedAt)) {
    // 凭据仍在有效期内：只把池值对账，不发请求。
    await syncAccountExpiry({
      pool,
      provider,
      credential,
      accessors,
      accountId,
      current,
      tag,
      warn: params.warn,
    })
    return false
  }

  const refreshed = await refresh(credential)
  // ⚠️ 续期响应缺访问令牌时**绝不能**把 `undefined` 落盘：那会把一份好凭据
  // 覆盖成 `"undefined"` 字符串，账号直接报废（只能重新登录）。
  if (refreshed === undefined) {
    throw new Error(`${tag} 续期响应缺少访问令牌，凭据未更新`)
  }
  // ⚠️⚠️ **续期成功但落盘失败 = 终态**（上游 PR159 实测的真缺陷，2026-11-02 移植）
  //
  // refresh_token 是**一次性**的：服务端那份已在本次续期中被消耗。若新凭据没能
  // 落盘，本地仍停在**旧** token 上 —— 继续重试只会得到「已被使用」（officeace 那起
  // 真实事故 `STS5.1806 has been used` 就是同一形态），唯一出路是**重新登录**。
  //
  // 旧实现让 `save` 抛出的错误直接冒泡成**普通 Error** ⇒ 各家 `refreshAll` 按
  // 「自己那家的 RefreshTokenExpiredError」`instanceof` 判终态 ⇒ **漏判** ⇒
  // 账号被当成临时故障继续重试，**静默死号**。
  //
  // ⇒ 这里必须抛**调用方注入的**终态错误（类型由 `makeTerminalError` 决定）。
  //
  // ⚠️⚠️ **但在判终态之前，必须先尽一切可能把新凭据留住**（2026-12-13 加固）：
  // 上面那个判断把「落盘失败」直接等同于「只能重新登录」，可实际上**新 token
  // 是好的、只是没存下来**。落到磁盘上的困难（EBUSY / 瞬时 EACCES / 存储提供方
  // 抖动）多半是一次性的 —— 重试一次、或把它写进恢复文件下次启动补写，
  // 就能救回账号。只有连恢复文件都写不成，才真的只能重新登录。
  //
  // ⇒ 用 `persistCredentialSafely` 包住，它返回 `status` 而不是抛异常；
  //   只有 `lost`（彻底没救）才抛终态错误。
  /**
   * ⚠️ 这里的 `set` **刻意忽略传入的字符串、只调 `save(refreshed)`**：
   * 调用方的 `save` 收的是**凭据对象**（各家内部自己做 `JSON.stringify`，
   * 并可能顺带合并别的字段）。`persistCredentialSafely` 传进来的那份 JSON 只用于
   * **写恢复文件**（内容与 `save` 实际落盘的等价），不参与正式写入路径，
   * 以免把对象→字符串的转换做两遍、产生两份可能不一致的值。
   */
  const outcome = await persistCredentialSafely(
    async () => { await save(refreshed) },
    JSON.stringify(refreshed),
    {
      refName: params.credentialRefName ?? accountId,
      home: params.stateHome,
      log: { error: params.error, warn: params.warn },
    },
  )
  if (outcome.status === 'lost') {
    const detail = outcome.errors.map((e) => e.message).join(' | ')
    params.warn?.(
      `${tag} 账号 ${accountId} 续期**已成功但落盘失败**（${provider}）：${detail}`
      + ` ⇒ refresh_token 已在服务端被消耗，本地凭据已失效，需重新登录`,
    )
    throw params.makeTerminalError(
      `${tag} 账号 ${accountId} 续期成功但**新凭据落盘失败**：`
      + `${provider} 的 refresh_token 是一次性的，服务端那份已被消耗，`
      + `本地仍停留在旧 token 上，继续重试只会得到「已被使用」⇒ 必须重新登录。`
      + `落盘错误：${detail}`,
    )
  }
  if (outcome.status === 'recovered') {
    // 新凭据没进正式存储，但已落到恢复文件、下次启动会补写 —— 这不是终态。
    // ⚠️ 必须**明确告知**：在补写完成前，本地存储里仍是旧 token，
    // 若此时进程重启前又触发续期，仍会撞「已被使用」。
    params.warn?.(
      `${tag} 账号 ${accountId} 续期成功但**未写入正式存储**，`
      + `新凭据已暂存到恢复文件（下次启动自动补写）⇒ 本轮不要再用该账号续期`,
    )
  }
  await syncAccountExpiry({
    pool,
    provider,
    credential: refreshed,
    accessors,
    accountId,
    current,
    tag,
    warn: params.warn,
  })
  params.info?.(`${tag} 账号 ${accountId} 已续期`)
  return true
}
