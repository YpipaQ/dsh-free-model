/**
 * MiniMax 账号身份读取（`GET /v1/api/user/info`）。
 *
 * `access_token` 不是 JWT、登录响应也不含身份字段，故展示名与签到签名所需的
 * `userID` / `realUserID` 必须另查该端点。任何失败都返回 `undefined`，
 * 不阻塞登录与启动；判据要求 `name` 非空或 `realUserID` 可信（非空且非 "0"）。
 */

import type { MinimaxCredential } from './minimax.js'
import type { MinimaxProduct } from './minimax-product.js'

/** 身份端点路径（不带 query）。 */
export const MINIMAX_USERINFO_PATH = '/v1/api/user/info'
/** 必需的两个 query 参数，缺任一都会失败或返回坏数据。 */
const USERINFO_QUERY = '?device_platform=web&biz_id=3'
/** 身份读取的超时预算（毫秒）。 */
const MINIMAX_USERINFO_TIMEOUT_MS = 8_000

export interface MinimaxUserIdentity {
  name?: string
  /** 上游 `userID`（排障与同账号去重判据）。 */
  userId?: string
  /** 上游 `realUserID`（官方签到签名 `user_id` query 的首选取值）。 */
  realUserId?: string
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * 解析身份响应。
 *
 * 信封容忍 `data.userInfo` 与顶层 `userInfo`；`statusInfo` 有非零 code 直接判失败
 * （国内站缺 `biz_id` 的形态）；国际站缺 `biz_id` 时 name 为空且 realUserID="0"，
 * 两条判据都不满足，同样被拒绝。
 */
export function parseMinimaxUserIdentity(payload: unknown): MinimaxUserIdentity | undefined {
  const root = recordOf(payload)
  if (root === undefined) return undefined
  const status = recordOf(root.statusInfo) ?? recordOf(root.base_resp) ?? recordOf(root.baseResp)
  if (status !== undefined) {
    const code = status.code ?? status.status_code
    if (typeof code === 'number' && code !== 0) return undefined
    if (typeof code === 'string' && code.trim() !== '' && code.trim() !== '0') return undefined
  }
  const data = recordOf(root.data)
  const userInfo = recordOf(data?.userInfo) ?? recordOf(root.userInfo)
  if (userInfo === undefined) return undefined
  const name = nonEmptyString(userInfo.name)
  const userId = nonEmptyString(userInfo.userID)
  const realUserId = nonEmptyString(userInfo.realUserID)
  const trustedRealUserId = realUserId !== undefined && realUserId !== '0'
  if (name === undefined && !trustedRealUserId) return undefined
  return {
    ...name === undefined ? {} : { name },
    ...userId === undefined ? {} : { userId },
    ...trustedRealUserId ? { realUserId } : {},
  }
}

/**
 * 读一次账号身份（任何失败都返回 `undefined`，不抛错）。
 *
 * 该端点只需 Bearer，不需要签到签名头；传输直接用注入的 fetcher，
 * 调用方（测试/代理场景）可替换。
 */
export async function fetchMinimaxUserIdentity(
  credential: MinimaxCredential,
  fetcher: typeof fetch = fetch,
  product: MinimaxProduct,
): Promise<MinimaxUserIdentity | undefined> {
  const url = `${product.apiHost}${MINIMAX_USERINFO_PATH}${USERINFO_QUERY}`
  try {
    const headers = new Headers()
    headers.set('Authorization', `Bearer ${credential.access_token}`)
    headers.set('Accept', 'application/json')
    const response = await fetcher(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(MINIMAX_USERINFO_TIMEOUT_MS),
    })
    if (!response.ok) return undefined
    let payload: unknown
    try { payload = JSON.parse(await response.text()) } catch { return undefined }
    return parseMinimaxUserIdentity(payload)
  } catch {
    return undefined
  }
}
