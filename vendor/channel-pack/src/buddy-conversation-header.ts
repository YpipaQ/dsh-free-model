/**
 * 会话稳定 `X-Conversation-ID` 的派生（GitHub #234）。
 *
 * ## 为什么单独成文件
 *
 * buddy / workbuddy 同属腾讯后端，前缀缓存以「会话」为桶：逐请求换会话头会让上游
 * 反复逐出缓存（实测 `hy4.1-flash` 命中率约 0%，加会话稳定头后 4.0% → 95.5%）。
 * 该派生逻辑与适配器其余逻辑解耦、无副作用、只依赖 `node:crypto`，单独成纯模块
 * 便于直接单测（不必挂载整个渠道包）。
 *
 * ## 三态（与 `sessionConversationModels` 白名单配合）
 *
 * 仅当**全部满足**时才派生稳定值，否则原样返回逐请求的 `requestId`：
 * - 模型在 `product.sessionConversationModels` 白名单内；
 * - 主对话（`purpose` 缺省或 `'conversation'`）；
 * - 有非空 `sessionId`；
 * - 有账号标识（`accountId`）或用户标识（`userId`）——换号/换会话都改变输出。
 *
 * ⚠️ **白名单只按模型实证扩容**：把 `hy4flash` 也加进来实测会触发上游
 * `HTTP 403 code 11140「request illegal」`（复用同一值被安全策略判异常）。
 */
import { createHmac, randomBytes } from 'node:crypto'

/** 派生所需的 product 侧字段（结构类型，避免依赖完整 BuddyProduct）。 */
export interface ConversationHeaderProduct {
  id: string
  sessionConversationModels?: readonly string[]
}

/** 派生所需的请求侧字段（结构类型，兼容 GenerateOptions 的相关子集）。 */
export interface ConversationHeaderOptions {
  model: string
  sessionId?: string
  purpose?: string
}

/**
 * 生成一个模块级随机密钥。
 *
 * 进程内复用（所有会话派生共享），热重载后自然换钥 —— 无需按会话持久化状态。
 */
export function makeConversationKey(): Buffer {
  return randomBytes(32)
}

/**
 * 解析本次请求使用的 `X-Conversation-ID`。
 *
 * @param product 产品配置（含 `sessionConversationModels` 白名单）
 * @param options 请求选项（model / sessionId / purpose）
 * @param accountId 本次发送的账号 id（换号重试时为实际发送账号）
 * @param userId 凭据里的用户 id（单凭据路径可作账号替代标识）
 * @param requestId 逐请求随机的兜底值（无稳定条件时原样返回）
 * @param key 进程级派生密钥
 * @returns 32 位无连字符 hex（与 requestId 同型）
 */
export function conversationHeader(
  product: ConversationHeaderProduct,
  options: ConversationHeaderOptions,
  accountId: string | undefined,
  userId: string | undefined,
  requestId: string,
  key: Uint8Array,
): string {
  const { model, sessionId, purpose } = options
  const hasAccount = accountId !== undefined && accountId.length > 0
  const hasUser = userId !== undefined && userId.length > 0
  if (!product.sessionConversationModels?.includes(model)
    || (purpose !== undefined && purpose !== 'conversation')
    || typeof sessionId !== 'string' || sessionId.trim().length === 0
    || (!hasAccount && !hasUser)) {
    return requestId
  }
  const id = createHmac('sha256', key)
    .update(JSON.stringify([product.id, accountId ?? '', userId ?? '', sessionId]))
    .digest()
    .subarray(0, 16)
  // 沿用 32 位无连字符 UUID 的版本位与变体位（与既有 requestId 同型）。
  id[6] = (id[6] & 0x0f) | 0x40
  id[8] = (id[8] & 0x3f) | 0x80
  return id.toString('hex')
}
