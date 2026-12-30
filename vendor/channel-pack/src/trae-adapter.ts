/**
 * TRAE（字节跳动 TRAE IDE）LLM 适配器。
 *
 * 骨架取自 `src/lobsterai-adapter.ts` / `src/buddy-adapter.ts`，但**载荷转换与 SSE 解析全部重写**。
 *
 * ## 与现有适配器的关键差异
 *
 * | 项 | TRAE | Buddy / LobsterAI |
 * |---|---|---|
 * | 请求体 | OpenAI → SOLO 转换（function/config_name/tools 归一化） | 透传 OpenAI 格式 |
 * | SSE 格式 | SOLO 自定义事件（output/token_usage/done/error）→ 转 OpenAI | 标准 OpenAI SSE |
 * | 请求头 | `Cloud-IDE-JWT <token>` + X-* 系列 | Bearer / X-LobsterAI-Client-* |
 * | 图片 | 不支持 | Buddy / LobsterAI 支持 |
 * | prompt_cache_key | 不发 | Buddy 发（腾讯前缀缓存） |
 *
 * 复用的是 `src/sse.ts` 的三个工具函数（`readWithIdleTimeout` / `resolveToolPairing` /
 * `normalizeToolArguments` / `isTruncatedArguments`）——它们处理的是 OpenAI 协议层的通用陷阱。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { AccountPool, providerCatalogVisible } from './account-pool.js'
import { reasoningRankOf } from './reasoning-ladder.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { settingsNamespaceFor } from './settings-compat.js'
import {
  TRAE_DEFAULT_MODEL,
  TRAE_MAX_CONTEXT_TOKENS,
  TRAE_REQUEST_TIMEOUT_MS,
  clampTraeMaxTokens,
  isTraeExpired,
  parseTraeSSELine,
  buildOpenAIChunk,
  OPENAI_DONE,
  readStringField,
  readNumberField,
  isTraeModelCallable,
  traeMaxModeFields,
  traeSOLOHeaders,
  traeRawChatHeaders,
  TRAE_RAW_CHAT_PATH,
  TRAE_CHAT_PATH,
  traeUsageFromTokenUsage,
  transformToSOLOBody,
  type TraeCredential,
  type TraeSSEEvent,
  type TraeReasoningConfig,
  type TraeRemoteModel,
} from './trae.js'
import { TRAE, type TraeFallbackModel, type TraeProduct } from './trae-product.js'
import type { TraeModelAccess } from './trae-model-access.js'
import {
  nextPromotionEdgeMs,
  promotionBadgeFor,
  traePromotionCandidate,
  type ModelPromotion,
} from './model-promotions.js'
import {
  classifyTraeError,
  classifyTraeStreamCode,
  isTraeContextSizeRejection,
  isTraeEndpointRejection,
  isRotatableTraeStreamCode,
  recordsTraeRateLimit,
  shouldRotateTraeAccount,
  TraeStreamErrorCause,
  type TraeErrorKind,
} from './trae-errors.js'
import { tokensOfText } from './token-estimate.js'
import { isTraeAgentTaskChatEnabled, newAgentTaskSessionId, openAgentTaskStreamResponse } from './trae-agent-task.js'
import { traeCooldownFor } from './trae-cooldown-table.js'
import { dropBlankWireMessages, normalizeHarnessMessages } from './message-shape.js'
import {
  classifyToolArguments,
  createBlankReasoningSuppressor,
  createDsmlMarkerNormalizer,
  createReasoningLoopDetector,
  fixDsmlMarkers,
  hasUsableToolName,
  isProseTruncatedByStopString,
  isReasoningLoopGuardEnabled,
  isTruncatedArguments,
  normalizeToolArguments,
  readWithIdleTimeout,
  reasoningLoopFailure,
  resolveEmptyResponseReason,
  resolveToolPairing,
  splitThinkTaggedContent,
  stripBareThinkCloseTagIfEnabled,
  stripCourseLeakFromHistoryContent,
  stripCourseLeakIfEnabled,
  toolArgsInvalidBlocks,
  toolArgsInvalidFailure,
  toolArgsInvalidIsSoleOutput,
} from './sse.js'
import {
  registerAdapterIdempotent,
} from './llm-register-compat.js'
import { reportLedgerAccount } from './token-ledger.js'

/** 本适配器注册的 provider 路由名。 */
export const PROVIDER = 'trae'

/** 闲时折扣窗口的兜底时区（上游只有 6/32 条下发 time_zone；必须与价格腿同值）。 */
const TRAE_PROMOTION_TIME_ZONE = 'Asia/Shanghai'

/**
 * 推理档位 wire 值 → 展示名。
 *
 * ⚠️ 与 LobsterAI 不同，TRAE 的 `reasoning_effort_config.options` 是**单值**
 * （`light` / `high` / `extra_high` …），该字符串既是产品侧档位名、也是发给
 * 上游的取值，故本表**只用于展示**，不做 wire 映射。
 * 未登记的取值回退原样显示，避免远端新增档位时显示空白。
 */
const TRAE_EFFORT_NAMES: Readonly<Record<string, string>> = {
  light: 'Light',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  extra_high: 'Extra High',
  xhigh: 'XHigh',
  max: 'Max',
}

/**
 * 推理档位强度序（数值越大越强）。
 *
 * ⚠️ **只用于挑「默认档」，不参与 wire 取值** —— wire 值就是远端
 * `reasoning_effort_config.options` 里的字符串本身，本表改了也不会影响下发。
 *
 * ⚠️ 表本体已收敛到 `src/reasoning-ladder.ts`（网关做「OpenAI 规范名 → 私有 id」
 * 翻译时用的是**同一份**强度序）。两处各写一份必然漂移，而漂移的症状是
 * 「同一个档位在挑默认档与在网关翻译时算出不同结果」。
 */
/**
 * 从 `options` 里挑**最强**的一档作默认值。
 *
 * 三条规则逐级退化：
 * 1. 显式含 `max` → 用它（最直观的「最高档」语义，也覆盖 LobsterAI 那套
 *    `level: max → openclawLevel: xhigh` 的习惯）；
 * 2. 否则取**已登记强度序**里排名最高的；
 * 3. 若全都未登记（上游新增了档位）→ 取数组**最后一项**（远端按强度升序给出）。
 *
 * 之所以不直接用「数组最后一项」：远端不保证升序，而规则 2 对已知档位是确定的。
 */
function strongestTraeEffort(options: readonly string[]): string | undefined {
  if (options.length === 0) return undefined
  if (options.includes('max')) return 'max'
  let best: string | undefined
  let bestRank = -1
  for (const option of options) {
    const rank = reasoningRankOf(option)
    if (rank !== undefined && rank > bestRank) {
      best = option
      bestRank = rank
    }
  }
  return best ?? options[options.length - 1]
}

/**
 * 挑默认思考档：**上游 `default_level` 优先**，缺失或非法才退到 `fallback`。
 *
 * ## 为什么是「采信上游」而不是自己定规则
 *
 * 早期实现一律取最强档（用户当时的要求），但那会让每次请求都顶格思考 ——
 * 思考 token **计入 `completion_tokens`**，与正文共享额度，于是正文更早撞
 * `max_tokens`、首字更慢。改为采信上游后，实测（2026-09-26，`solo_agent` 可见集）：
 *
 * | 模型 | options | 上游 `default_level` | 旧默认 | 新默认 |
 * |---|---|---|---|---|
 * | `deepseek-v4.1-flash` | light,high,extra_high | `high` | extra_high | **high** |
 * | `glm-5.2` | high,extra_high | `high` | extra_high | **high** |
 * | `qwen3.8-max` | light,high,extra_high | `high` | extra_high | **high** |
 * | `Doubao-Seed-2.1-Pro` | light,high | `high` | high | high |
 * | `glm-5.3` | light,high,extra_high | `extra_high` | extra_high | extra_high |
 * | `kimi-k3` | light,high,extra_high | `extra_high` | extra_high | extra_high |
 *
 * ⚠️ 注意后两行：上游**自己**在 `glm-5.3` / `kimi-k3` 上选了最高档。故不能改成
 * 「固定取次高档」——那会把这两个上游认可的最高档无谓降下来。
 *
 * ⚠️ `default_level` 是**外部输入**，必须校验它真的在 `options` 里：DSH 会拿
 * `defaultEffort` 直接发请求，给一个不存在的档位会抛 `UNSUPPORTED_REASONING_EFFORT`
 * （见 `dsh-llm` 的 `resolveCallWithInfo`）。实测上游确实会下发
 * `default_level: 'max'` 而 `options` 里没有 `max` —— 此时必须退到 `fallback`，
 * **不能**照抄。
 *
 * @param config 远端档位配置（`options` / `defaultLevel`）。
 * @param fallback `default_level` 不可用时的兜底档（通常是最强档）。
 */
function defaultTraeEffort(
  config: TraeReasoningConfig,
  fallback: string | undefined,
): string | undefined {
  const declared = config.defaultLevel
  if (declared !== undefined && declared.length > 0 && config.options.includes(declared)) {
    return declared
  }
  return fallback
}

/** SSE 空闲超时（分两阶段，环境变量可覆盖）。 */
function resolveFirstTokenTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_TRAE_SSE_FIRST_TOKEN_TIMEOUT_MS ?? '', 10) || 120_000
}
function resolveChunkTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_TRAE_SSE_CHUNK_TIMEOUT_MS ?? '', 10) || 120_000
}

/**
 * 注：「1 小时兜底」不再是本文件的常量 —— 冷却时长按类别取自
 * `trae-cooldown-table.ts` 的 `traeCooldownFor()`（未知类别才回落 1 小时）。
 * 保留第二个 1 小时字面量会让两处口径分叉，正是本次修复要消除的形态。
 */

/** 单次请求最多换几个账号（含首次），防雪崩。 */
const TRAE_MAX_ROTATE = 3

/**
 * **流内**（SSE `event:error`）可换号错误的哨兵码。
 *
 * ## 为什么需要它（真实缺陷）
 *
 * 换号逻辑整体位于 `if (!response.ok)` 分支内 —— 只在 **HTTP 非 2xx** 时执行。
 * 而上游确实会用 **HTTP 200 + SSE `event:error`** 下发额度/限流错误
 * （实测依据见 {@link traeStreamErrorMessage} 的 4001 记录）。
 * 那条路径下换号代码**一行都不执行**，直接抛 `QUOTA_EXCEEDED` ——
 * 而它**不在 DSH 的可重试集合**里，用户看到的就是「不会切换账号」。
 *
 * 故流内错误在「**尚未产出任何内容**」时用本码抛出，交由
 * {@link TraeAdapter.stream} 的外层循环捕获并换号重发。
 *
 * ⚠️ **必须与真实 provider-neutral 码区分**：这个码**只在本适配器内部**
 * 传递，绝不会漏给 DSH（外层要么换号成功，要么改抛真实错误码）。
 * 用一个明显不可能与 DSH taxonomy 冲突的字符串，避免调用方误判。
 */
const TRAE_ROTATABLE_STREAM_ERROR = 'TRAE_ROTATABLE_STREAM_ERROR'

/**
 * 流内错误是否**值得换号**。
 *
 * 与 HTTP 层共用同一张判据表（{@link classifyTraeError}），避免两处各写一套
 * 而逐渐分叉 —— 这正是本次缺陷的成因（流内分支当年自己写了一套「一律
 * 不可重试」的判据）。
 *
 * 对齐既有类别：`hard-plan`(1005) / `soft-rate`(4011/429) /
 * `quota-exceeded`(4008) 都换号；`4001`（模型不可调用）换号无意义
 * —— 换账号也是同一个模型被拒，故**不换号**，直接如实报错。
 */
function isRotatableStreamError(code: number): boolean {
  /**
   * ⚠️ **委托给共享码表**（`isRotatableTraeStreamCode`），不再在这里写第二份
   * 字面量判据 —— 「同一张判据表的两个实现」正是本仓库多次复发的缺陷形态：
   * 表里加了一个码、这里没跟，就会表现成「该换号却直接抛错」。
   */
  return isRotatableTraeStreamCode(code)
}

/**
 * 机器指纹轮换间隔（每 N 次请求换一代，仅在显式启用时生效）。
 *
 * 对齐 `Trae2api-cn/src/trae_client.py:220` 的 `max_uses = 3 + rand(0,2)`：
 * 即每 3~5 次请求换一次。这里取固定 4 次，避免引入随机性导致测试不可复现。
 */
const TRAE_MACHINE_ID_ROTATE_EVERY = 4

/**
 * TRAE 适配器选项。
 */
export interface TraeAdapterOptions {
  credentialRef: CredentialRef
  /**
   * 从凭据存储解析凭据。
   *
   * ⚠️ 入参是**本轮要用的模型 id**，实现**必须**透传给
   * `AccountPool.getAvailableAccount` 的 `modelId`：限流是**按模型**记的
   * （`modelRateLimits[model]`），传空串会让 `getAvailableAccount` 的限流
   * 过滤整体短路（`if (modelId.length === 0) return true`）—— 于是适配器
   * 刚写下的限流标记，下次选号时被完全忽略，**换号形同虚设**
   * （实测「没有切换」的两个根因之一）。
   *
   * 与 `LoomyAdapterOptions.resolveCredential` 同款（那里是既有正确实现）。
   */
  resolveCredential: (modelId?: string) => Promise<TraeCredential | undefined>
  /** 静默续期凭据。 */
  refresh: () => Promise<void>
  /**
   * 所有启用账号都在该模型上处于限流冷却时抛 QUOTA_EXCEEDED。
   *
   * 没有这个检查时，全号冷却会被误报成 `MISSING_CREDENTIAL`（并触发一次
   * 无用的 refresh —— 续期并不能让冷却中的账号可用）。
   */
  throwIfAllAccountsRateLimited?: (modelId: string) => void
  /** 动态拉取远端模型列表；失败时回退到 `product.fallbackModels`。 */
  fetchRemoteModels?: () => Promise<TraeRemoteModel[]>
  fetchImpl?: typeof fetch
  /**
   * 对话协议通道：`agent-task`（默认，官方 `create_agent_task`，AES-GCM 加密体），
   * 或 `legacy`（旧 `llm_utils_chat`，上游自 2026-12 起对该端点返回 403 access_rejected）。
   * 不传时读环境变量 `DSH_TRAE_CHAT_TRANSPORT`（legacy/llm_utils_chat/off/0 回退旧通道）。
   */
  chatTransport?: 'agent-task' | 'legacy'
  /** 多账号池（用于限流时切换账号）。 */
  accountPool?: AccountPool
  /**
   * 按账号的**会员权限**判定（目录里 `access.identity_list` 与 1005 拒绝记忆）。
   *
   * 未提供时行为与原实现一致（不做权限过滤）—— 这样单测与不接该模块的
   * 调用点都不受影响。
   */
  modelAccess?: TraeModelAccess
  /**
   * 读取图片附件的原始字节（内联为 `data:` URL 用）。
   *
   * 由调用方桥接 `ctx.attachments.readImage(ref)`。未提供时收到图片会报
   * `UNSUPPORTED_CONTENT`（而不是静默丢弃）—— 见 `stream()` 的图片分支。
   */
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** 产品配置；默认 {@link TRAE}。 */
  product?: TraeProduct
  /** 取当前时刻（默认 `Date.now`）—— 供测试注入；闲时徽标与目录缓存都用它。 */
  now?: () => number
  /**
   * 目录**落地后**的通知回调（通常是广播 `llm/adapters-updated`）。
   *
   * ⚠️ 必须注入：DSH 的模型目录是**推送式**的（客户端把 catalog 缓存在
   * `status === 'ready'` 的短路 store 里，只在收到 `llm/adapters-updated`
   * 等事件时才重读）。不广播 = 注册成功、`listModels` 也正常，但模型选择器里
   * 可能一直停在**兜底表**上（上游 issue IKJVTF 的缺陷①）。
   */
  onCatalogLoaded?: () => void
}

/** 安全读取 Error.message。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
}

/** 将消息内容载荷展平为纯文本字符串。 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: string; text: unknown } =>
      typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text')
    .map((block) => String(block.text))
    .join('')
}

/** 工具结果内嵌图片的载体文本（与 buddy / lobsterai 适配器同名同义）。 */
const TOOL_RESULT_IMAGE_TEXT = 'Attached image(s) from tool result:'

/**
 * 把 harness 内容块转成 OpenAI 多模态 parts（含图片）。
 *
 * 图片必须转成 `{type:'image_url', image_url:{url}}` —— **实测（2026-09-21）
 * 这是 SOLO 上游唯一接受的形态**：`transformToSOLOBody` 对数组 content 原样
 * 透传，而这种 parts 形状直发即可被模型读到（纯红图答「红色」、纯蓝图答
 * 「蓝色」，不带图则答「无法确定」）。故无需任何额外的协议转换。
 *
 * 返回 `undefined` 表示「无图」；只要出现过图片块就一定返回数组（即便字节
 * 解析失败也留 `[image unavailable]` 占位符），以免图片被静默吞掉。
 *
 * 与 `collectImages` **对称地递归**处理 `tool-result` 内层：收集侧是任意深度，
 * 序列化侧若只走一层，深层图片会被收进 refs 却在序列化时静默丢弃。
 */
function userContentParts(
  content: readonly unknown[],
  imageUrls: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> | undefined {
  const parts: Array<Record<string, unknown>> = []
  let hasImage = false
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as {
      type?: unknown
      text?: unknown
      attachment?: { attachmentId?: unknown }
      content?: unknown
    }
    if (block.type === 'text') {
      const text = String(block.text ?? '')
      if (text.length > 0) parts.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image') {
      hasImage = true
      const url = block.attachment?.attachmentId === undefined
        ? undefined
        : imageUrls.get(String(block.attachment.attachmentId))
      // 解析不到字节时留占位文本，而不是静默吞掉整张图。
      parts.push(url === undefined
        ? { type: 'text', text: '[image unavailable]' }
        : { type: 'image_url', image_url: { url } })
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const inner = userContentParts(block.content, imageUrls)
      if (inner !== undefined) {
        hasImage = true
        parts.push(...inner)
      } else {
        // 内层无图：保留其文本，避免内容丢失。
        const text = contentToText(block.content)
        if (text.length > 0) parts.push({ type: 'text', text })
      }
    }
  }
  return hasImage && parts.length > 0 ? parts : undefined
}

/** 收集消息中的图片附件引用（含工具结果内嵌图片），按 attachmentId 去重。 */
function collectImages(content: readonly unknown[], refs: Map<string, unknown>): void {
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as { type?: unknown; attachment?: { attachmentId?: unknown }; content?: unknown }
    if (block.type === 'image' && typeof block.attachment?.attachmentId === 'string') {
      refs.set(block.attachment.attachmentId, block.attachment)
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) collectImages(block.content, refs)
  }
}

/**
 * 将 harness 的 **DSH 原生消息块**序列化为 OpenAI 传输格式。
 *
 * ## ⚠️ 为什么必须有这一步（真实缺陷）
 *
 * DSH 交给适配器的 `GenerateOptions.messages` 用的是**原生块结构**：
 * `content: [{type:'tool-call',...}]`、`[{type:'tool-result',...}]`、
 * `[{type:'reasoning',...}]`。它**不是** OpenAI 的 wire 格式。
 *
 * 早期实现把 `options.messages` **原样**塞进 `transformToSOLOBody`，而后者只做
 * 「字符串 content → `[{type:'text'}]`」这一类改写，**不认识** DSH 的块类型。
 * 实测证据（把 DSH 原生形状喂给 `transformToSOLOBody`）：
 *
 * ```json
 * { "role": "assistant",
 *   "content": [ { "type": "reasoning", "text": "…" },
 *                { "type": "tool-call", "id": "call_1", "name": "read", "…" } ] }
 * ```
 *
 * 后果是**每一轮多步对话都坏掉**，且症状极隐蔽：
 *
 * 1. **工具调用对模型不可见**：`tool-call` 块不是 SOLO 认识的字段，
 *    上游只当它是未知 content 片段 —— 模型看不到自己刚才调用过什么；
 * 2. **工具结果丢失**：`tool-result` 块同样不被识别，模型**永远看不到
 *    工具返回值**，于是反复请求同一个工具，或凭空编造结果；
 * 3. `reasoning` 块被当作正文喂回，污染上下文。
 *
 * 三个兄弟适配器（`llm-adapter.ts` / `buddy-adapter.ts` /
 * `lobsterai-adapter.ts`）**都有**这一步 `serializeMessages`，只有 TRAE
 * 漏了 —— 本文件顶部甚至 already `import` 了 `resolveToolPairing` 却从未使用，
 * 说明当初就是打算写、但没接上。
 *
 * 序列化后的形状与 Go 端（`payload.go:PrepareBody`）的输入**完全一致**：
 * assistant 带 `tool_calls`（`function` 形态），工具结果展开为独立
 * `{role:'tool', tool_call_id}` 消息。随后 `transformToSOLOBody` 再按 SOLO
 * 规则把 `function` → `function_call`（与 Go 端同一条流水线）。
 *
 * ## 图片（`imageUrls`）
 *
 * `imageUrls` 为 `undefined` 表示整个请求没有图片；非 undefined（**含空 Map**）
 * 时把带图的 user 消息升级为多模态 parts（`{type:'image_url',...}`）。
 * 空 Map **不能**降级为 undefined —— 那会让「图片存在但字节读取失败」的
 * `[image unavailable]` 占位符也被跳过，图片静默消失。
 */
/**
 * ⚠️ **仅供离线套件调用**的包装（不参与运行时逻辑）。
 *
 * `serializeTraeMessages` 是内部函数、不随产物导出，而
 * 「多 tool_call 时工具结果图片必须排在全部 tool 之后」这条语义（上游 0cb0140a）
 * **只能靠出站报文验证** —— 走 `stream()` 还要先过模型能力门（图片能力来自远端
 * `display_config.multimodal`），在离线桩里造不动。
 * ⇒ 暴露一个最小包装给 `scripts/channel-trae-image-order-test.mjs`。
 */
export function serializeTraeMessagesForTest(
  messages: readonly { role: string; content: unknown }[],
  imageUrls?: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> {
  return serializeTraeMessages(messages, imageUrls)
}

function serializeTraeMessages(
  messages: readonly { role: string; content: unknown }[],
  imageUrls?: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> {
  const wire: Array<Record<string, unknown>> = []
  // ⚠️ 先归一化 DSH 0.1.7 的消息形状（见 `message-shape.ts`）：0.1.7 把工具结果
  // 改为一等 `role:'tool'` 消息，不再有 `tool-result` 块。若不归一化，下面的
  // `type === 'tool-result'` 判据恒不命中 → 工具结果被当成普通 user 消息下发、
  // `tool_call_id` 关联丢失，且 `resolveToolPairing` 会剔除全部 tool_calls。
  const normalized = normalizeHarnessMessages(messages)
  // 剔除无法配对的工具调用/结果：SOLO 上游同样要求 tool_calls 与 tool 结果
  // 严格配对，孤儿条目会让整条会话被拒（与三个兄弟适配器同款防线）。
  const { keepCallIds, keepResultIds } = resolveToolPairing(normalized)

  // 工具结果内嵌图片（`read_image` 等）不能并入 `role:'tool'` 消息：该角色的
  // content 只能是字符串，且必须紧跟其 assistant tool_call，中间插消息会 400。
  // 故挂起到其后的独立 user 消息统一发出（与 buddy / lobsterai 同款处理）。
  let pendingToolImages: Array<Record<string, unknown>> = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    wire.push({
      role: 'user',
      content: [{ type: 'text', text: TOOL_RESULT_IMAGE_TEXT }, ...pendingToolImages],
    })
    pendingToolImages = []
  }

  for (const message of normalized) {
    if (message.role === 'assistant') {
      // ⚠️ **进入下一条 assistant 之前必须落地挂起的工具图片**（上游 0cb0140a 的两处
      // 落地点之一）：此刻上一批 `role:'tool'` 消息已**全部**下发完毕，把 user 图片
      // 插在这里是安全的；而插在两条 tool 之间会触发上游 4027（会话永久损坏）。
      flushToolImages()
      // 存量自愈：清洗历史里已持久化的行首 `course` / `课` 泄漏
      // （见 `stripCourseLeakFromHistoryContent`）。只清 assistant ——
      // 判据只对模型自己的输出成立，清洗用户输入等于篡改用户的话。
      const content = stripCourseLeakFromHistoryContent(
        message.role,
        Array.isArray(message.content) ? message.content : [],
      )
      const toolCalls = content
        .filter((block): block is { type: string; id: unknown; name: unknown; arguments: unknown } =>
          typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-call')
        .filter(block => keepCallIds.has(String(block.id)))
        .map((block) => ({
          id: String(block.id),
          type: 'function' as const,
          function: {
            name: String(block.name),
            arguments: normalizeToolArguments(String(block.arguments)),
          },
        }))
      const text = contentToText(content)
      // 正文为空且有工具调用时 content 必须为 null（对齐 Go 端：纯 tool_calls
      // 的 assistant 不回写空 content）。
      wire.push({
        role: 'assistant',
        content: text.length === 0 && toolCalls.length > 0 ? null : text,
        ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {},
      })
      continue
    }
    if (message.role === 'system') {
      wire.push({ role: 'system', content: contentToText(message.content) })
      continue
    }
    // user 角色：工具结果搭载在 harness 用户消息中，展开为独立的 role:'tool' 消息。
    const content = Array.isArray(message.content) ? message.content : []
    const toolResults = content.filter(
      (block): block is { type: string; toolCallId: unknown; content: unknown } =>
        typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-result',
    )
    const text = contentToText(message.content)
    // 图片：仅当本请求带图（imageUrls 非 undefined）时升级为多模态 parts。
    //
    // ⚠️ **只收本消息自己的图片**（`outerContent` 先剔掉工具结果块）：工具结果内嵌的
    // 图片由下面 `pendingToolImages` 挂到 `role:'tool'` **之后**；在这里一并收进来会把
    // 它们排到 tool 消息**之前**（成因见下 `deferred` 的注释与 4027 回归用例）。
    const outerContent = content.filter(
      (block) => !(typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-result'),
    )
    const parts = imageUrls === undefined ? undefined : userContentParts(outerContent, imageUrls)
    // ⚠️⚠️ **带工具结果时这条 user 消息必须延后到 `role:'tool'` 之后**：上游要求
    // tool 消息是「紧跟其 assistant `tool_calls` 的应答」，两者之间插任何消息
    // （哪怕只是本消息的正文或图片）都会被拒。
    //
    // **真实缺陷**（2026-10-04 实测）：`read_image`（工具结果内嵌图片）之后，
    // 整条会话在 trae 下**永久无法对话** —— 上游恒定回
    // `code=4027 Messages with role 'tool' must be a response to a preceding message
    // with 'tool_calls'`；坏报文已落进会话历史，每次请求原样重放，5 次重试与
    // 「继续」全部无效，只有换 provider 才能恢复。
    const deferred = toolResults.length > 0
    if (!deferred) {
      // 无工具结果：维持原语义立即发出（有图发多模态 parts，否则发纯文本）。
      if (parts !== undefined) {
        // 有图：正文与图片合并为一条多模态 user 消息（parts 里已含文本块）。
        flushToolImages()
        wire.push({ role: 'user', content: parts })
      } else {
        wire.push({ role: 'user', content: text })
      }
    }
    for (const result of toolResults) {
      // 丢弃孤儿工具结果：没有对应 tool_call 同样会被上游拒绝。
      if (!keepResultIds.has(String(result.toolCallId))) continue
      const innerParts = imageUrls === undefined
        ? undefined
        : (Array.isArray(result.content) ? userContentParts(result.content, imageUrls) : undefined)
      if (innerParts !== undefined) {
        // 工具结果内嵌图片：该消息的 content 只能是字符串，图片挂到后续独立
        // user 消息里（不能就地展开，否则违反 role:'tool' 的协议约束）。
        pendingToolImages.push(...innerParts.filter((part) => part.type === 'image_url'))
      }
      wire.push({
        role: 'tool',
        tool_call_id: String(result.toolCallId),
        content: contentToText(result.content) || (innerParts !== undefined ? TOOL_RESULT_IMAGE_TEXT : '(no output)'),
      })
    }
    // 延后的正文/图片：排在 `role:'tool'` 之后（成因见上方 `deferred` 的注释）。
    if (deferred && (parts !== undefined || text.length > 0)) {
      flushToolImages()
      wire.push({ role: 'user', content: parts ?? text })
    }
    // ⚠️⚠️ **不在这里无条件 flush**（上游 0cb0140a，本 fork 2026-11-02 移植）。
    //
    // ## 缺陷（会话永久损坏）
    //
    // 旧实现在**每条消息**处理末尾都无条件 `flushToolImages()`。于是当一条
    // assistant 发出 **≥2 个 tool_call**、且**非最后一个**工具结果里内嵌图片时，
    // 图片会在处理「第一条工具结果」的那条消息末尾就被 flush 成一条 user 消息，
    // **插到下一条 `role:'tool'` 之前**：
    //
    //     assistant(tool_calls) -> user(图片) -> tool -> tool   ← 违反上游配对约束
    //
    // 上游恒定回 `code=4027 Messages with role 'tool' must be a response to a
    // preceding message with 'tool_calls'`。5 次重试与「继续」全部无效，因为
    // **坏报文已被持久化、每次请求原样重放** ⇒ 该会话**永久无法对话**。
    // （既有回归用例只覆盖 1 个 tool_call，故这条路径从未被测到。）
    //
    // ## 修法
    //
    // 图片挂起改为**跨消息累积**，只在两处落地：
    // 1. 进入下一条 `assistant` 之前（此时上一批 tool 消息已全部下发完毕，安全）——
    //    见下方 assistant 分支开头的 `flushToolImages()`；
    // 2. **整个循环结束后**（把最后一批挂起的图片发出去）——就是这里下面那一行。
  }
  // 循环结束统一落地：把最后一批挂起的工具图片发出去
  flushToolImages()
  return dropBlankWireMessages(wire)
}

/** 从错误体提取可读 detail 文本。 */
function errorDetail(body: string): string {
  try {
    const data = JSON.parse(body) as Record<string, unknown>
    const parts = [
      typeof data.code === 'number' || typeof data.code === 'string' ? `code=${String(data.code)}` : undefined,
      typeof data.message === 'string' ? data.message : undefined,
      typeof data.msg === 'string' ? data.msg : undefined,
    ].filter((value): value is string => value !== undefined)
    if (parts.length > 0) return parts.join(' ')
  } catch { /* 非 JSON 错误体 */ }
  return body
}

/** HTTP 状态码映射。 */
function httpErrorCode(status: number): string {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

/**
 * 把一段文本解析成**完整的 JSON 对象**；否则返回 `undefined`。
 *
 * 仅供 EOF 尾帧校验：EOF 补出的空行会让最后一条没有真实分隔符的事件进入
 * 解析器，而 `parseTraeSSELine` 对空 data / 截断 JSON 仍返回事件名。若尾帧
 * 是 `done`，必须确认 data 完整，否则不能把连接判为正常结束。
 */
function parseCompleteJsonObject(raw: string): Record<string, unknown> | undefined {
  if (raw.trim().length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** 流内 `event:error` 的 4006 = 请求体积超限（不是 5xx，不该当 SERVER 重试）。 */
export function isStreamPayloadTooLargeError(code: number): boolean {
  return code === 4006
}

/**
 * 流内 `event:error` → provider-neutral 错误码。
 *
 * 抽成函数而不是继续写在行内三元里：这张表要**逐格**可测，散落在调用点
 * 就没法对拍（「同一张判据表的两个实现必须逐格同构」）。
 *
 * 顺序即优先级，且**不可重排**：
 * 1. `4006` 体积超限 → `CONTEXT_WINDOW_EXCEEDED`（不重试 + 可压缩）；
 * 2. `1005` / `4008` 额度类 → `QUOTA_EXCEEDED`（终态，用户需签到/换号）；
 * 3. `4027` 工具定义不合规 → `INVALID_REQUEST`（确定性失败）；
 * 4. 其余（含 `4001`）→ `SERVER`。
 *
 * ⚠️ 第 3 条必须单独挑出来：归进 `SERVER` 会被 harness 重试 6 次，
 * 而**重复下发同一份坏请求会踩风控**（把请求级故障放大成账号级风险）。
 */
export function streamErrorCode(code: number): string {
  if (isStreamPayloadTooLargeError(code)) return CONTEXT_WINDOW_EXCEEDED_CODE
  if (code === 1005 || code === 4008) return 'QUOTA_EXCEEDED'
  if (code === 4027) return 'INVALID_REQUEST'
  return 'SERVER'
}

/**
 * HTTP 错误响应里的**结构化 1005**（套餐拒绝）。
 *
 * ⚠️ 只认 JSON 顶层数值 `code === 1005`，**不碰** `classifyTraeError` 的文案表 ——
 * 那张表刻意要求「1005 + plan 关键词」（裸文本 1005 可能是正文里偶然出现的数字），
 * 已有用例锁死。这里的响应体是上游 JSON，`code` 是枚举码，与流内 `event:error`
 * 的 `code` 同源，故不受文案表限制。
 */
export function isTraePlanLimitBody(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
    return (parsed as Record<string, unknown>).code === 1005
  } catch {
    return false
  }
}

/**
 * 实测的 `create_agent_task` 上下文闸门：约 128k token 起上游回 403 `access_rejected`。
 * 取 110k 作判据（留 15% 余量）；超过它又收到 `access_rejected` 就归 `CONTEXT_WINDOW_EXCEEDED`
 * （宿主会压缩重试），而不是终态的 `INVALID_REQUEST`（GitHub #303）。
 */
export const TRAE_LIKELY_CONTEXT_LIMIT_TOKENS = 110_000

/**
 * 只估算 **messages** 的 token（CJK 加权，不含 tools）。
 * 闸门只看 messages 文本（实测 25 万 token 的工具表也能过、480KB 文本过、512KB 拒）。
 */
export function estimateTraeMessageTokens(openaiBody: { messages?: unknown }): number {
  const tokensOf = (value: unknown): number => {
    if (typeof value === 'string') return tokensOfText(value)
    if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + tokensOf(item), 0)
    if (value !== null && typeof value === 'object') {
      return Object.values(value as Record<string, unknown>).reduce<number>((sum, item) => sum + tokensOf(item), 0)
    }
    return 0
  }
  return Math.ceil(tokensOf(openaiBody.messages))
}

/**
 * `access_rejected` 但输入明显超过实测窗口时的错误：必须抛 `CONTEXT_WINDOW_EXCEEDED`
 * 让宿主压缩重试；误当 `INVALID_REQUEST` 是终态（用户只能手动开新会话）。
 */
function traeContextOverflowError(model: string, body: string, tokens: number): LlmError {
  return new LlmError(
    `trae: 输入约 ${Math.round(tokens / 1000)}k token，超过该端点的实测窗口`
      + `（约 ${Math.round(TRAE_LIKELY_CONTEXT_LIMIT_TOKENS / 1000)}k 起会被上游拒绝：`
      + `实测 480KB 文本通过、512KB 被拒，HTTP 403 ${errorDetail(body)}）。`
      + '这不是凭据问题；已按「上下文超限」上报，宿主会自动压缩后重试；'
      + '若反复出现，请开新会话或减少一次性的长文本/工具结果。',
    'CONTEXT_WINDOW_EXCEEDED',
    { status: 413 },
  )
}

/**
 * `access_rejected` 时是否「换一个全新 `conversation_id` 重试一次」（**默认关**，GitHub #303）。
 *
 * 报障者实测「同 conversation 继续发立刻 403、克隆会话能跑一段」，但仍可能只是风控
 * 冷却到期 ⇒ 先做成显式开关。语义边界：只重试一次、只换 sessionId；
 * 不刷新 token、不换账号、不写冷却（#292 的三条铁律不动）。
 */
export function retryAccessRejectedWithNewConversation(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = (env.DSH_TRAE_RETRY_ACCESS_REJECTED_NEW_CONVERSATION ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

/** 从 403 响应头里捞出能跟上游对账的那几个（火山 `x-dsa-*` / 阿里 `x-alicdn-*`）。 */
function accessRejectedTraceOf(response: Response): string | undefined {
  const parts: string[] = []
  for (const key of [
    'x-tt-logid',
    'x-tt-trace-id',
    'x-dsa-trace-id',
    'x-dsa-origin-status',
    'x-alicdn-da-ups-status',
    'server-timing',
    'server',
  ]) {
    const value = response.headers.get(key)
    if (value !== null && value.length > 0) parts.push(`${key}=${value}`)
  }
  return parts.length === 0 ? undefined : parts.join(' ')
}

/**
 * 把一次 `create_agent_task` 请求压成一段**不含内容**的形状摘要（GitHub #303）。
 * 只输出计数与体积（消息条数按角色、工具数、图片数、工具调用条数、序列化体积、采样参数）。
 * ⚠️ **绝不拼任何 content / 凭据**：body 里 `extra.auth_token` 就是 token。
 */
export function summarizeTraeRequestShape(
  options: { messages?: unknown, tools?: unknown, maxTokens?: number, maxContextWindow?: number, reasoningEffort?: string },
  bodyLength: number,
): string {
  const messages = Array.isArray(options.messages) ? options.messages as Array<Record<string, unknown>> : []
  const roles: Record<string, number> = {}
  let images = 0
  let toolCalls = 0
  for (const message of messages) {
    const role = typeof message?.role === 'string' ? message.role : '?'
    roles[role] = (roles[role] ?? 0) + 1
    const content = message?.content
    if (Array.isArray(content)) {
      for (const block of content as Array<Record<string, unknown>>) {
        if (block?.type === 'image' || block?.type === 'image_url') images++
      }
    }
    if (Array.isArray(message?.tool_calls)) toolCalls += (message.tool_calls as unknown[]).length
  }
  const roleText = Object.entries(roles).map(([k, v]) => `${k}=${v}`).join('/') || 'none'
  const tools = Array.isArray(options.tools) ? options.tools.length : 0
  const parts = [
    `msgs=${messages.length}(${roleText})`,
    `tools=${tools}`,
    `imgs=${images}`,
    `toolCalls=${toolCalls}`,
    `body=${Math.round(bodyLength / 1024)}KB`,
  ]
  if (typeof options.maxTokens === 'number') parts.push(`maxTokens=${options.maxTokens}`)
  if (typeof options.maxContextWindow === 'number') parts.push(`ctx=${options.maxContextWindow}`)
  if (typeof options.reasoningEffort === 'string' && options.reasoningEffort.length > 0) {
    parts.push(`effort=${options.reasoningEffort}`)
  }
  return parts.join(' ')
}

/**
 * `access_rejected` 的完整错误文案（GitHub #303 / #329）。
 *
 * 不把成因断言成单一解释；列已知两道闸门（`available_tool_list` 少于 10 项、
 * prompt 超过约 128k token）并带上对账头与形状摘要，便于再次定位。
 */
function traeAccessRejectedError(
  model: string,
  body: string,
  shape?: string,
  trace?: string,
): LlmError {
  return new LlmError(
    `trae: 上游拒绝了该端点的对话请求（模型 ${model}，HTTP 403 ${errorDetail(body)}）。`
      + '这是上游对 `create_agent_task` 的**准入拒绝**（`access_rejected`），不是凭证失效 —— '
      + '刷新或重新登录不会恢复。**换账号通常也没有用**（我们 4 个账号同时撞过同一道门）。'
      + '⚠️ 已知的两道闸门（GitHub #329 单变量实测）：'
      + '① `available_tool_list` 少于 10 项会被直接拒 —— 本插件自 v0.3.0-rc.39 起补满 16 槽位，'
      + '若你仍看到本错误且插件版本更旧，请先升级；'
      + '② 同一字段已满足时，**prompt 超过约 128k token（≈515KB 文本）**也会回本错误 —— '
      + '此时压缩上下文或换更短的任务即可恢复，不必换号。'
      + '若两条都不成立，请把 `x-tt-logid` 一并反馈，我们会比对上游规则是否又变了。'
      + (trace === undefined || trace.length === 0 ? '' : `上游对账头：${trace}。`)
      + (shape === undefined || shape.length === 0 ? '' : `请求形状：${shape}。`)
      + '若本插件已是最新版本，请把「插件版本 / 模型 / 发生时间 / 这条原文（含请求形状与对账头）」'
      + '反馈到仓库 issue：上游的端点准入策略会不定期变化，需要对照实测记录。',
    'INVALID_REQUEST',
    { status: 422 },
  )
}

/**
 * 组合 SOLO **流内** `event:error` 的文案。
 *
 * `code=4001` 的上游原文是 *"We're sorry, the param is invalid. Please try with a
 * valid param."* —— 实测（2026-09-19，遍历 45 个远端模型）该码**只**由
 * **不可调用的模型**触发：5 个 `display_config.is_custom_model === true` 的条目
 * 全部报 4001，而同批次的其余模型全部正常。也就是说它与「提示词/参数格式有误」
 * 毫无关系，原文会把排查方向**完全带偏**（去查 message 结构、tools 序列化…）。
 *
 * ⚠️ **那 5 个条目的名单已过期**（复测 2026-09-20）：其中 3 个下架、2 个转为
 * `is_custom_model: false`（已可调用），全目录 custom 条目数为 0。故这里**不列
 * 具体模型名** —— 把某一刻的快照写成判据，会让后人误删合法模型。
 *
 * 故对 4001 追加一句指向真实成因的可操作提示。其余错误码保持原样，
 * 不做无依据的解释。
 */
/**
 * 额度类错误的可操作提示。
 *
 * 上游的 4008 与「账号真的没额度」**不总是同一件事**：同一账号在官方客户端能
 * 正常对话、签到也正常，插件却稳定被判额度耗尽。在上游给出确认前不改分类与
 * 冷却，但用户至少要能判断下一步该核对什么 —— 否则唯一可见的建议是「等额度
 * 重置 / 换账号」，而这两件事在该场景下无效。
 */
const TRAE_QUOTA_ADVICE = '—— 若同一账号在 TRAE 官方客户端仍能正常对话，请把这段原文反馈维护者；否则等每日重置或签到后再试'

function traeStreamErrorMessage(code: number, message: string, model: string): string {
  const base = `trae: ${message} (code=${code})`
  if (code === 4008) return `${base}${TRAE_QUOTA_ADVICE}`
  if (code !== 4001) return base
  return `${base} —— 模型「${model}」不被上游接受：它通常是「仅可见但不可调用」的`
    + '自定义模型（需先在 TRAE IDE 内自行配置供应商），请改用模型列表中的其它模型'
}

/** 传输级错误判定。 */
function isTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  if (message.includes('terminated')) return true
  if (error.name.startsWith('UND_ERR_')) return true
  if (message.includes('fetch failed')) return true
  if (message.includes('econnreset') || message.includes('epipe') || message.includes('socket hang up')) return true
  return false
}

/**
 * 组装模型选择器里展示的名字：`模型名 · 倍率`。
 *
 * ## 为什么倍率必须拼进 `name`
 *
 * composer 的模型切换菜单**只渲染 `name`**（`dsh-client-ui-model-selection` 的
 * ModelSelect 里只有 `title: model.name` 与 `children: model.name`），
 * `description` **完全不读**。实测「消耗倍率没有显示在切换模型列表的后面」
 * 正是因为早期版本放进了 `description`。
 *
 * 安全性：`name` **纯属展示** —— DSH 的选择与持久化只用 `id`，故附加价格不会
 * 污染会话历史。`resolveModel` 的 `name` **不带**倍率（价格只属于选择列表语境，
 * 与 Qoder 的处理一致）。
 *
 * 形态：
 * - 常态 `Qwen3.8-Flash · x0.08`
 * - 活动期 `Doubao-Seed-2.1-Pro · x0.80→x0.08`（箭头比「（促销 …）」短，适合窄菜单）
 * - 无倍率信息时只显示模型名（**不编造** `x1`）
 */
export function traeDisplayName(model: TraeRemoteModel): string {
  const rate = model.creditsRate
  if (rate === undefined) return model.name
  // `0` 是**合法**倍率（免费），必须与「没有倍率」区分开。
  const current = rate === 0 ? '免费' : `x${rate}`
  // 活动折扣：只在解析层已判定「当前生效」时才有 originalCreditsRate。
  const original = model.originalCreditsRate
  if (original !== undefined && original > rate) {
    return `${model.name} · x${original}→${current}`
  }
  return `${model.name} · ${current}`
}

/** 同一 session_id 上游最多接受 3 次无状态轮次（GitHub #298），满则换新一代。 */
const TRAE_AGENT_TASK_SESSION_MAX_USES = 3
/** 会话轮换表容量上限（FIFO 淘汰最旧）。 */
const TRAE_AGENT_TASK_SESSION_TRACK_LIMIT = 256

/**
 * TRAE 模型适配器。
 */
export class TraeAdapter extends LlmAdapter {
  private readonly product: TraeProduct
  private readonly fetchImpl: typeof fetch
  /** 动态模型缓存。 */
  private remoteModels: TraeRemoteModel[] | undefined
  /**
   * 目录加载闸门：并发去重 + 失败/空结果冷却。
   * 依据见 `src/remote-catalog-gate.ts`（首屏「加载模型巨长」的实测归因）。
   */
  private readonly catalogGate: RemoteCatalogGate
  /** 远端模型元数据索引。 */
  private remoteMeta: ReadonlyMap<string, TraeRemoteModel> = new Map()
  /** 闲时折扣候选索引（每次目录落地重建；读取时刻求值，见 model-promotions 取舍 1）。 */
  private promotionIndex: ReadonlyMap<string, ModelPromotion> = new Map()
  /** 产品级兜底模型索引。 */
  private readonly fallbackIndex: ReadonlyMap<string, TraeFallbackModel>
  /**
   * 已发起的 chat 请求计数（仅在启用机器指纹轮换时使用，见
   * {@link TraeAdapter.machineIdGeneration}）。
   */
  private sendCount = 0
  /** agent-task 会话轮换计数（同 session_id 每满 3 轮换新，防 4000105；GitHub #298）。 */
  private readonly agentTaskSessions = new Map<string, { current: string, uses: number }>()

  constructor(private readonly options: TraeAdapterOptions) {
    super()
    this.catalogGate = new RemoteCatalogGate(
      options.onCatalogLoaded === undefined ? {} : { onLoaded: options.onCatalogLoaded },
    )
    this.product = options.product ?? TRAE
    this.fetchImpl = options.fetchImpl ?? fetch
    this.fallbackIndex = new Map(
      (this.product.fallbackModels ?? []).map((model) => [model.id, model]),
    )
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /** 懒加载远端模型目录（仅拉取一次）。 */
  /**
   * **强制重拉远端目录**（模型上下架自适应；供 `index.ts` 的定时器调用）。
   *
   * ## ⚠️⚠️ 本类短路判据是 `remoteModels !== undefined`（不是 `remoteComplete`）
   *
   * ⇒ 必须**先清 `remoteModels`** 才能触发重拉；但清掉后若重拉失败，
   * `ensureRemoteModels` 会**保留 undefined** ⇒ 目录退回**兜底子表**（那是个**子集**
   * 且**已过期**）⇒ 一次网络抖动就让用户少看到一批模型。
   *
   * ⇒ 采用**保存—尝试—失败恢复**：旧目录先存下来，重拉后若仍为空就放回去。
   * 这样「刷新失败」与「不刷新」对用户是无差别的（都继续看旧目录）。
   */
  async refreshCatalog(): Promise<void> {
    if (this.options.fetchRemoteModels === undefined) return
    const previous = this.remoteModels
    this.remoteModels = undefined
    try {
      await this.ensureRemoteModels()
    } finally {
      // ⚠️ `finally` 而不是 `catch`：`ensureRemoteModels` 正常情况下不抛（失败由
      // `catalogGate` 吞成冷却），但**真抛了也不能把旧目录丢掉**。
      if (this.remoteModels === undefined && previous !== undefined) {
        this.remoteModels = previous
      }
    }
  }

  private async ensureRemoteModels(): Promise<void> {
    const fetchRemote = this.options.fetchRemoteModels
    if (this.remoteModels !== undefined || fetchRemote === undefined) return
    // 闸门：并发去重 + 失败/空结果冷却（依据见 src/remote-catalog-gate.ts）。
    // Trae 的目录超时上限 30s（src/trae.ts:68），失败不冷却会被 buildModelCatalog
    // 放大成「每模型一次」。
    await this.catalogGate.run(async () => {
      const models = await fetchRemote()
      if (models.length === 0) return false
      this.remoteModels = models
      this.remoteMeta = new Map(models.map((model) => [model.id, model]))
      this.rebuildPromotionIndex(models)
      return true
    })
  }

  /**
   * 远端目录落地时重建闲时折扣候选表（读取时刻求值，渲染路径零解析）。
   *
   * 兜底表没有 `offPeakDiscount` ⇒ 索引为空 ⇒ 离线路径不画徽标（如实，不编）。
   */
  private rebuildPromotionIndex(models: readonly TraeRemoteModel[]): void {
    const next = new Map<string, ModelPromotion>()
    let warned = false
    for (const model of models) {
      if (model.offPeakDiscount === undefined) continue
      const promotion = traePromotionCandidate(
        model.offPeakDiscount,
        model.id,
        TRAE_PROMOTION_TIME_ZONE,
        warned ? undefined : (message) => { warned = true; console.warn('[chan] ' + message) },
      )
      if (promotion !== undefined) next.set(model.id, promotion)
    }
    this.promotionIndex = next
  }

  /**
   * 候选表里下一个会改变徽标的时刻（epoch 毫秒），没有则 undefined。
   *
   * 供全局活动边界播报器排程：闲时窗口是**墙钟**窗口，而宿主缓存一次目录读取
   * 的结果 ⇒ 没有这条，窗口关了徽标最长再挂一个后台刷新周期。
   */
  nextPromotionEdgeAt(nowMs: number = this.options.now?.() ?? Date.now()): number | undefined {
    if (this.promotionIndex.size === 0) return undefined
    return nextPromotionEdgeMs([...this.promotionIndex.values()], nowMs)
  }

  /**
   * 模型接受的输入模态 —— **逐模型**判定，不是按 provider 一刀切。
   *
   * 判据是远端 `display_config.multimodal`（见
   * {@link TraeRemoteModel.multimodal} 的实测记录）：
   *
   * - `true` → `['text', 'image']`
   * - `false` / **未声明** → `['text']`（保守：兜底表没有该字段，
   *   且「远端没说」不等于「远端支持」）
   *
   * ⚠️ **这里返回的 `image` 是 DSH 的准入闸门**：不声明 `image` 时，图片会在
   * **附件入库阶段**就被拒（`session/attachment-invalid`），用户看到
   * 「当前模型不支持图片」——而图根本没发到上游。因此漏报 `image` 不只是
   * 「少个功能」，而是「连降级成文本占位符的机会都没有」。
   *
   * **历史缺陷**（Issue #IKHDKC）：早期这里恒返回 `['text']`（参数名甚至是
   * `_model`，即刻意忽略模型），理由是「SOLO 通道未见图片能力」—— 实测证伪：
   * 远端一直在目录里声明该能力，且直发图片后模型真的看得见。
   */
  private inputModalitiesFor(model: string): readonly ('text' | 'image')[] {
    return this.remoteMeta.get(model)?.multimodal === true ? ['text', 'image'] : ['text']
  }

  /**
   * 该模型所属的聊天通道（`function`）。
   *
   * ⚠️ **模型只在列出它的通道里可调用**：发错通道上游会回流内
   * `code=4001 param is invalid`（实测 `glm-5.1` 在 `solo_work_lite` 报错、
   * 在 `solo_agent_remote` 正常；`glm-5-turbo` 恰好相反）。
   * 远端目录里每条模型都带自己的 `function`；查不到时回退默认通道。
   *
   * ⚠️ **这里拿到的一定是白名单内的通道**（Issue IKJOZ7）：非白名单通道的条目
   * 已在 `parseTraeBatchModelList` 里被整组剔除，故 `remoteMeta` 里不可能存在
   * 「通道不可调用」的模型。兜底路径（远端目录不可用 → 兜底表）本就没有通道
   * 信息，只能回退 `product.function`（`solo_work_lite`，已在白名单内）。
   *
   * ⚠️ 若在此处**再加**一层白名单校验，会让「用户用 `DSH_TRAE_CHANNELS` 自定义
   * 白名单 + 模型来自兜底表」的组合出现两条判据不一致；故准入只在解析器一处
   * 执行（单一真相源）。
   */
  private channelFor(model: string): string {
    const channel = this.remoteMeta.get(model)?.function
    return channel !== undefined && channel.length > 0 ? channel : this.product.function
  }

  /**
   * 模型的上下文窗口：远端优先，兜底表次之。
   *
   * ⚠️ 开启 Max 模式时改用 `context_window_tokens.max`（1M）。两者**不能混用**：
   * 未开 Max 却声明 1M 会让 DSH 把超长上下文直接发出去，而上游按 200K 校验后
   * 拒绝（输入被截断或 4xx）。
   */
  private contextWindowFor(model: string): number | undefined {
    const meta = this.remoteMeta.get(model)
    if (this.maxModeFor(model)) {
      return meta?.maxContextWindow ?? TRAE_MAX_CONTEXT_TOKENS
    }
    return meta?.contextWindow ?? this.fallbackIndex.get(model)?.contextWindow
  }

  /**
   * 该模型本次是否启用 **Max 模式**（1M 上下文）。
   *
   * 三个条件缺一不可（对齐 `Trae2api-cn/trae_remote_client.py:249-277`）：
   * 1. 产品级开关（`DSH_TRAE_MAX_MODE`）未关 —— **默认开启**，要求
   *    「上下文用最大的那一档」；显式设 `0` / `false` 才关回 200K；
   * 2. 远端 `display_config.max_mode === true` —— **绝不**给未标记的模型硬套
   *    Max 参数，上游会拒绝（`_max_mode_requested` 的注释明写
   *    "Never fabricate max limits for a model the account config does not mark"）；
   * 3. 若配置了白名单，模型须在其中。
   */
  private maxModeFor(model: string): boolean {
    if (this.product.maxMode !== true) return false
    const meta = this.remoteMeta.get(model)
    if (meta === undefined || meta.maxMode !== true) return false
    const whitelist = this.product.maxModeModels
    if (whitelist !== undefined && whitelist.length > 0 && !whitelist.includes('*')) {
      return whitelist.includes(model)
    }
    return true
  }

  /**
   * 模型可选的推理强度档位（`reasoning_effort_config`）。
   *
   * TRAE 的 `options` 是**单值字符串**（既是产品侧档位名、也是 wire 值），
   * 与 LobsterAI 的 `level` / `openclawLevel` 双字段形态不同，故不需要映射表
   * 之外的转换（命名仅用于展示）。
   *
   * 不声明 `reasoning` 的两种情形：
   * - 远端没有该配置 → UI 显示「当前模型未提供推理等级」（而不是给个发了没用的档位）
   * - `support_thinking === false` → 远端明确说不支持思考
   *
   * `defaultEffort` 必须落在 `efforts` 内（DSH 会拿它直接发请求），远端数据
   * 不一致时退化为不声明默认值。
   */
  private reasoningFor(model: string): LlmResolvedModelInfo['reasoning'] {
    const config = this.remoteMeta.get(model)?.reasoningConfig
    if (config === undefined) return undefined
    if (config.supportThinking === false) return undefined
    if (config.options.length === 0) return undefined
    const efforts = config.options.map((option) => ({
      id: ReasoningEffortId(option),
      name: TRAE_EFFORT_NAMES[option] ?? option,
    }))
    // ⚠️ 默认档**优先采信上游 `default_level`**（见 {@link defaultTraeEffort}）。
    // 早期实现一律取最强档（用户当时要求「所有模型默认用 max」），代价是思考
    // token 与正文共享 `completion_tokens`、正文更早撞上限。改为采信上游后：
    // 实测 6 个模型里 4 个上游给的就是次高档 `high`，而 `glm-5.3` / `kimi-k3`
    // 上游自己选的是 `extra_high` —— 机械取「次高档」会把后两者无谓降档，
    // 故以**上游的判断**为准，而不是自己定一条规则。
    const fallback = strongestTraeEffort(config.options)
    const chosen = defaultTraeEffort(config, fallback)
    return {
      efforts,
      ...chosen !== undefined ? { defaultEffort: ReasoningEffortId(chosen) } : {},
    }
  }

  /**
   * 模型的输出上限：远端优先 → 兜底表 → 产品级兜底值。
   *
   * ⚠️ 实测远端主流模型声明的是 **32000**，而兜底表旧值写的 128000 会让
   * DSH 索要一个上游不接受的值。远端可用时一律以远端为准。
   */
  private maxOutputTokensFor(model: string): number | undefined {
    const meta = this.remoteMeta.get(model)
    // Max 模式下 `model_detail_list` 的 `__max` 那条声明的输出上限才是准的
    // （实测 `custom_model_1M__max` 384000 vs `__dev` 64000）。
    if (this.maxModeFor(model) && meta?.maxModeOutputTokens !== undefined) {
      return meta.maxModeOutputTokens
    }
    return meta?.maxOutputTokens
      ?? this.product.fallbackMaxOutputTokens
  }

  /**
   * 静态兜底模型目录。
   *
   * 始终过滤 `isHidden === true` 的条目（这些是上游内部/隐藏模型，不应出现在
   * 对话模型目录中）。与远端路径的过滤逻辑一致（`parseTraeBatchModelList` 中也
   * 硬性过滤 `isHidden === true`）。
   */
  private staticFallbackModels(): readonly { id: string; name: string }[] {
    return this.product.fallbackModels
      .filter((model) => model.isHidden !== true)
      .map((model) => ({ id: model.id, name: model.name }))
  }

  /**
   * 完整模型目录（**不应用用户黑名单**）。
   *
   * ## 为什么需要它
   *
   * `listModels` 会按用户黑名单过滤（Channel Pack「显示列表」开关），于是**被关闭的
   * 模型不在其返回值里**。而设置页必须把关闭的模型也渲染出来（否则用户无法重新
   * 打开），RPC 层只能凭黑名单的 key（裸 id）补回 —— 那条路径拿不到展示名，
   * 只能回退成裸 id，**倍率与模型显示名随之丢失**（实测「关闭的就没有显示
   * 倍率，关闭的应该也显示倍率」）。
   *
   * 故这里提供「不过滤黑名单」的目录，由 `model.list` 端点使用：它据此拿到
   * 每个 id 的**真实展示名（含倍率）**，再自行回填 `disabled` 状态。
   * 对话框模型选择器读的仍是 `listModels`（已过滤），可见性行为不变。
   */
  listAllModels(): readonly { id: string; name: string }[] {
    // 过滤逻辑与 `listModels` 的第一、二层一致（usage / config_switch /
    // is_invisible_to_user 已在解析器里剔除；这里再挡 isHidden 与 is_custom_model），
    // **唯一区别是不套用户黑名单**。
    const source = this.remoteModels === undefined
      ? this.staticFallbackModels()
      : this.remoteModels.filter((model) => isTraeModelCallable(model) && model.isHidden !== true)
    // 账号权限**只在内存里合并**，不写进各账号共享的磁盘目录（与上游同一取舍）。
    return source.map((model) => {
      const accountRestrictions = this.options.modelAccess?.restrictions(model.id)
      return accountRestrictions !== undefined && accountRestrictions.length > 0
        ? { id: model.id, name: traeDisplayName(model), accountRestrictions }
        : { id: model.id, name: traeDisplayName(model) }
    })
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    // ⚠️ 门控放在 `ensureRemoteModels()` **之前**：没有已登录账号时连远端目录都
    // 不必拉（省掉一次无谓的 HTTP 请求）。没有任何已登录账号时返回空数组，让
    // DSH 的 `buildModelCatalog`（它 `.filter(group => group.models.length > 0)`）
    // 把整个 provider 分组隐藏，减少模型选择列表的臃肿（见 providerCatalogVisible）。
    // ⚠️ 这里必须返回 `[]` 而**不能抛错**：抛错会被归入 catalog 的 `failures`，
    // 界面上反而多出一条 provider 报错。
    if (!await providerCatalogVisible(this.options.accountPool, this.product.id)) return []
    await this.ensureRemoteModels()
    // 过滤逻辑分两层：
    //
    // 第一层（解析时，`parseTraeBatchModelList`）：硬性过滤 `usage !==
    // chat_completion` / `config_switch === false` / `is_invisible_to_user ===
    // true`。这些条件对 batch 端点（全功能配置表）有意义，避免 summary /
    // custom_model / multimodal 等非对话条目塞满目录。
    //
    // 第二层（运行时，`listAllModels`）：硬性过滤 `isHidden === true`（兜底表
    // 路径没有解析器，在 `staticFallbackModels` 里过滤；远端路径由解析器过滤，
    // 但测试绕过解析器直接喂 `TraeRemoteModel[]`，故此处再补一刀保持一致性）+
    // `is_custom_model === true`（自定义模型，需用户在 IDE 内绑定供应商，本
    // 插件调不通，一律 4001）。
    //
    // ⚠️ `is_invisible_to_user` **不再由 `hideInternalModels` 控制**：新设计
    // 要求目录与官方 Auto Mode 选择器一致，隐藏模型不在目录中展示。
    const source = this.listAllModels()
    const disabled = this.options.accountPool?.disabledModelsFor(this.product.id)
    const listed = disabled === undefined || disabled.size === 0
      ? source
      : source.filter((model) => !disabled.has(model.id))
    /**
     * 第三层（运行时，**按账号会员权限**）：只要没有任何账号（含目录失败）能调
     * 这个模型，就不把它列出来 —— 否则用户选中后必然 1005/4011。
     *
     * ⚠️ 冷启动首帧 `modelAccess` 快照可能未就绪（`listModels` 是同步契约、
     * 不能 await），此时 `permitted` 对空池返回 true（fail-open），短暂列出是
     * 已接受的瞬态；`stream()` 里会再复查一次。
     */
    const access = this.options.modelAccess
    const permitted = access === undefined ? listed : listed.filter((model) => access.permitted(model.id))
    // ⚠️ 徽标在**装配时刻**求值（不是解析时刻）—— 否则活动过期后名字里的折扣还在。
    const nowMs = this.options.now?.() ?? Date.now()
    return permitted.map((model) => {
      const promotion = this.promotionIndex.get(model.id)
      const badge = promotion === undefined ? undefined : promotionBadgeFor([promotion], nowMs)
      return {
        provider: this.product.id,
        id: model.id,
        name: model.name,
        // ⚠️ 逐模型判定（远端 `display_config.multimodal`）—— 早期这里硬编码
        // `['text']`，导致 DSH 在附件准入阶段就拒掉图片（Issue #IKHDKC）。
        inputModalities: this.inputModalitiesFor(model.id),
        // ⚠️ 缺席即**整个键不写**（宿主判的是 badge === void 0）。
        ...badge === undefined ? {} : { badge },
      }
    })
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    await this.ensureRemoteModels()
    const remoteName = this.remoteMeta.get(model)?.name
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: remoteName ?? this.fallbackIndex.get(model)?.name ?? model,
      // ⚠️ 与 listModels 同源：必须逐模型判定，否则准入闸门仍会拦下图。
      inputModalities: this.inputModalitiesFor(model),
    }
    const contextWindow = this.contextWindowFor(model)
    if (contextWindow !== undefined) resolved.context = { contextWindow }
    const maxTokens = this.maxOutputTokensFor(model)
    if (maxTokens !== undefined) resolved.defaultMaxTokens = maxTokens
    // 推理强度档位：远端 `reasoning_effort_config` 权威（见 reasoningFor）。
    const reasoning = this.reasoningFor(model)
    if (reasoning !== undefined) resolved.reasoning = reasoning
    return resolved
  }

  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 0. 确保远端目录已加载 —— 发送时要用它决定该模型走哪个通道
    //    （`channelFor`）。`prepareCall` 通常已通过 `resolveModel` 触发过，
    //    这里只作兜底（已加载时是空操作）。
    await this.ensureRemoteModels()

    /**
     * 0.5 按**账号会员权限**复查：没有任何账号能调这个模型时，立刻给出准确文案。
     *
     * ⚠️ 三个文案必须分开：池里可能同时有「会员不含」与「只是 429 冷却」的账号，
     * 只要有后者，等冷却结束就能用 —— 不能因为存在 membership 就一律报「检查会员」。
     */
    const access = this.options.modelAccess
    if (access !== undefined
      && access.excluded(options.model).size > 0
      && !access.routable(options.model)) {
      const hint = access.blockedByRateLimit(options.model)
        ? '请稍后重试'
        : access.restrictions(options.model).some((r) => r.reason === 'membership')
          ? '请检查会员权限或换号'
          : '请检查模型目录或稍后重试'
      throw new LlmError(`trae: 模型 ${options.model} 当前没有可用账号，${hint}`, 'QUOTA_EXCEEDED')
    }

    // 1. 获取凭据（过期则先静默续期）
    //
    // ⚠️ **必须传 `options.model`**：这是选号主路径，`resolveCredential` 会把
    // 它透传给 `getAvailableAccount` 的 `modelId` 过滤限流账号。传空串等于
    // 不按模型过滤，限流标记被忽略（实测「没有切换」的根因之一）。
    let credential = await this.options.resolveCredential(options.model)
    if (credential === undefined || isTraeExpired(credential)) {
      if (credential === undefined) {
        // 所有启用账号可能只是在该模型上冷却中。先查这个 —— 冷却期间 refresh
        // 拿不到可用凭据（续期不解除模型级限流）。
        this.options.throwIfAllAccountsRateLimited?.(options.model)
      }
      await this.options.refresh()
      // ⚠️ 传 `options.model`：选号必须按**本轮的模型**过滤限流账号，
      // 否则刚标记的限流账号会被再次选中（见 options 类型处的说明）。
      credential = await this.options.resolveCredential(options.model)
    }
    if (credential === undefined || credential.access_token.length === 0) {
      this.options.throwIfAllAccountsRateLimited?.(options.model)
      throw new LlmError('trae: no usable credential; log in first', 'MISSING_CREDENTIAL')
    }

    // 2. 记录当前账号
    let currentAccountId = ''
    if (this.options.accountPool) {
      try {
        currentAccountId = await this.options.accountPool.findAccountIdByCredential(
          this.product.id,
          credential.access_token,
        )
        // Token 账本（第 2 期）：回报「本笔请求解析出的账号」（空串不回报）。
        if (currentAccountId !== '') reportLedgerAccount(this.product.id, currentAccountId)
      } catch {
        // 账号不匹配不影响请求
      }
    }

    // 3. 图片：按**模型**判定是否接受，并把字节读成 data URL
    //
    // ⚠️ **不能无条件拒绝**：实测（2026-09-21）TRAE 上游真的支持图片 ——
    // 远端目录里 `display_config.multimodal` 一直在声明该能力，且直发图片后
    // 模型确实读到了像素（红图答「红色」、蓝图答「蓝色」、无图答「无法确定」）。
    // 早期这里无条件抛错（理由「SOLO 通道不支持图片」），配合 `inputModalities`
    // 恒为 `['text']`，导致图片在**附件准入阶段**就被 DSH 拒掉（实测// Issue #IKHDKC）。
    //
    // 现在：`multimodal !== true` 的模型仍明确报错（实测 `DeepSeek-V4-Pro-Official`
    // 收到图后答「无法确定」、思考链说「但没有图片」，证明该标志是权威判据）；
    // `multimodal === true` 的模型读字节并转成 data URL 随请求发出。
    //
    // 宁可显式报错（DSH 会据此把图片投影成文本占位符），也不要静默吞掉。
    const imageRefs = new Map<string, unknown>()
    for (const message of options.messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    // `imageUrls` 为 undefined 表示「本请求没有图片」；非 undefined（含空 Map）
    // 时序列化层会把带图的 user 消息升级为多模态 parts。空 Map 不能降级为
    // undefined —— 那会让「图片存在但字节读取失败」的占位符也被跳过。
    let imageUrls: Map<string, string> | undefined
    if (imageRefs.size > 0) {
      if (!this.inputModalitiesFor(options.model).includes('image')) {
        throw new LlmError(
          `trae: model "${options.model}" does not accept image input.`,
          'UNSUPPORTED_CONTENT',
        )
      }
      if (this.options.readImage === undefined) {
        throw new LlmError(
          'trae: image input requires the attachment service; '
          + 'confirm the profile loads @deepseek-ai/dsh-attachment-local.',
          'UNSUPPORTED_CONTENT',
        )
      }
      imageUrls = new Map()
      for (const [id, ref] of imageRefs) {
        const image = await this.options.readImage(ref)
        if (image === undefined) continue
        imageUrls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
      }
    }

    // ⚠️ **tools / tool_choice 必须放进源的 OpenAI 对象里再交给
    // `transformToSOLOBody`**，不能在转换之后再补 —— SOLO 上游要求
    // `function.parameters` 是 **JSON 字符串**（OpenAI 标准是对象），
    // 那一步序列化发生在 `normalizeTools` 内部，只对**转换时已存在**的
    // tools 生效。若在转换后赋值，parameters 会保持对象形态发给上游，
    // 被反序列化拒绝（且错误信息不会指向这里）。
    //
    // ⚠️ 同理，messages 必须**先**经 `serializeTraeMessages` 转成 OpenAI
    // 传输格式（tool_calls / role:'tool' / 纯文本 content）。DSH 的
    // 原生 content 块（tool-call / tool-result / reasoning）不是 SOLO 认识的
    // 结构，原样下发会让模型看不到工具调用与工具结果（详见该函数注释）。
    const wireMessages = serializeTraeMessages(options.messages, imageUrls)

    const openaiBody: Record<string, unknown> = {
      model: options.model,
      messages: wireMessages,
      stream: true,
    }
    if (options.tools !== undefined && options.tools.length > 0) {
      openaiBody.tools = options.tools.map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }))
    }
    if (options.temperature !== undefined) openaiBody.temperature = options.temperature
    // 输出额度收敛到上游安全上限（默认 64000，见 clampTraeMaxTokens）。
    // 不收敛时客户端索要 131072 会把上游打成 4xx。
    const maxTokens = clampTraeMaxTokens(options.maxTokens)
    if (maxTokens !== undefined) openaiBody.max_tokens = maxTokens
    if (options.stop !== undefined && options.stop.length > 0) openaiBody.stop = options.stop

    // 推理强度：DSH 注入的 `reasoningEffort` 原样透传给上游的 `reasoning_effort`。
    //
    // 取值来自 `resolveModel` 声明的 `reasoning.efforts`（即远端
    // `reasoning_effort_config.options` 的字符串），故这里不做白名单校验 ——
    // 校验只会把「远端新增档位」变成静默丢弃。
    if (options.reasoningEffort !== undefined) {
      openaiBody.reasoning_effort = options.reasoningEffort
    }

    // Max 模式（1M 上下文）：成套覆盖 `max_tokens` / `prompt_max_tokens` /
    // `context_window_size` 并注入 `strategy=max`（见 traeMaxModeFields）。
    //
    // ⚠️ 必须在 `clampTraeMaxTokens` **之后**执行：Max 会话的输出上限由远端
    // `__max` 明细声明（可能高于 64K 安全线），被 clamp 覆盖会让 Max 请求
    // 与常规请求的输出预算相同、失去意义。
    if (this.maxModeFor(options.model)) {
      const meta = this.remoteMeta.get(options.model)
      Object.assign(
        openaiBody,
        traeMaxModeFields(
          meta?.maxContextWindow ?? TRAE_MAX_CONTEXT_TOKENS,
          meta?.maxModeOutputTokens,
        ),
      )
    }

    // system 提示并入 messages 顶部（同样要在转换之前，以便 content 被规范化）。
    if (options.system !== undefined && options.system.length > 0) {
      openaiBody.messages = [
        { role: 'system', content: options.system },
        ...wireMessages,
      ]
    }

    // ⚠️ **这里刻意没有本地历史闸门**（2026-10-04 删除，此前是一道字符预算裁剪）。
    // 唯一的限制是 **DSH 自己的压缩点**（`声明的窗口 × 0.8`）—— 与其余 13 个
    // provider 同形。删掉的理由、被删代码的来历与「若有人想加回来必须先读什么」
    // 都在下方 `TRAE 历史闸门（已删除）` 那段注释里；改动前务必先读它。
    // 序列化之后不再对 `openaiBody.messages` 做任何长度相关的删改。

    // 一次性完成 OpenAI → SOLO 转换（含 messages 规范化、tools 序列化、
    // tool_choice 归一化、config_name 注入），并**按模型路由通道** ——
    // 同一模型只在列出它的通道里可调用（发错通道会得到流内 4001）。
    // ⚠️ 第四参传 DSH 的会话 id：上游促销模型要求**请求体**带 `session_id`
    //（缺则恒定 `2001`，见 `transformToSOLOBody`）。同一会话内保持连续，
    // 而不是每次随机 —— 与 `prompt_cache_key` 取同一个来源。
    const channel = this.channelFor(options.model)
    // 深拷贝后再转 SOLO：保持 `openaiBody` 为 OpenAI 原形（agent-task 通道需要它）。
    const bodyObj = transformToSOLOBody(
      JSON.parse(JSON.stringify(openaiBody)) as Record<string, unknown>,
      undefined,
      channel,
      options.sessionId,
    )

    /**
     * raw_chat v2（上游 12-19 迁移）：
     *
     * 旧端点 `llm_utils_chat` 把整次 completion 的输出硬截断在 **16000 token**；
     * `llm_raw_chat` v2 按 `model_name` 的 `__dev` / `__max` 明细使用完整输出预算。
     *
     * ⚠️ 只有目录里**确实声明了** `rawModelName`（`model_detail_list[].model_name`）
     * 的模型才走 raw —— 缺明细时回退旧端点与旧头（不猜 model_name）。
     */
    const routeMeta = this.remoteMeta.get(options.model)
    // ⚠️ Max 档**只认 `__max` 明细**（对齐上游）：找不到时宁可回退旧端点，
    // 也不能拿 `__dev` 的 model_name 配 Max 参数发出去。
    const rawModel = this.maxModeFor(options.model)
      ? routeMeta?.maxModeRawModelName
      : routeMeta?.rawModelName
    const rawChannel: string | undefined = rawModel !== undefined ? channel : undefined
    if (rawModel !== undefined) {
      bodyObj.model_name = rawModel
      bodyObj.config_source = 1
      if (options.sessionId !== undefined && options.sessionId.length > 0) {
        bodyObj.conversation_id = options.sessionId
      }
    }

    const body = JSON.stringify(bodyObj)

    // 4. 发送请求（401/403 时刷新一次凭据后重试；端点级拒绝直接快速失败）
    /** GitHub #303：只在显式开关打开时，为 `access_rejected` 换一个全新 conversation 重试一次。 */
    let conversationRetried = false
    let response = await this.send(credential, body, options, rawChannel, openaiBody)
    /**
     * 403 不一定是「凭据过期」：它也可能是业务拒绝（`hard-plan` / `quota-exceeded`
     * / `identity`）。先读响应体判类别 —— 这些类别刷新凭据没有意义（会白烧一次
     * 续期），应交给下面的统一重试/换号循环处理。
     */
    let firstErrorText: string | undefined
    if (!response.ok && response.status === 403) {
      firstErrorText = await response.text().catch(() => '')
    }
    const firstKind = firstErrorText === undefined ? undefined : classifyTraeError(response.status, firstErrorText)
    const shapeOf = (): string => summarizeTraeRequestShape(
      {
        messages: openaiBody.messages,
        tools: openaiBody.tools,
        maxTokens: options.maxTokens,
        reasoningEffort: options.reasoningEffort,
      },
      JSON.stringify(openaiBody).length,
    )
    // 端点级拒绝（403 access_rejected，issue #292）：与凭证无关，不刷新 token、不换号、不写冷却。
    if (!response.ok && response.status === 403 && isTraeEndpointRejection(response.status, firstErrorText ?? '')) {
      // GitHub #303（默认关）：换新 conversation 重试一次；不刷新 token、不换号、不写冷却。
      if (!conversationRetried && retryAccessRejectedWithNewConversation()) {
        conversationRetried = true
        const freshSessionId = `${String(options.sessionId ?? 'session')}#cr${Date.now().toString(36)}`
          + Math.random().toString(36).slice(2, 8)
        response = await this.send(credential, body, { ...options, sessionId: freshSessionId as unknown as typeof options.sessionId }, rawChannel, openaiBody)
        firstErrorText = response.ok ? undefined : await response.text().catch(() => '')
      }
      if (firstErrorText !== undefined) {
        const estimated = estimateTraeMessageTokens(openaiBody)
        if (isTraeContextSizeRejection(firstErrorText) && estimated >= TRAE_LIKELY_CONTEXT_LIMIT_TOKENS) {
          throw traeContextOverflowError(options.model, firstErrorText, estimated)
        }
        throw traeAccessRejectedError(options.model, firstErrorText, shapeOf(), accessRejectedTraceOf(response))
      }
    }
    if (!response.ok && (response.status === 401 || (response.status === 403
      && firstKind !== 'hard-plan' && firstKind !== 'quota-exceeded' && firstKind !== 'identity'))) {
      if (firstErrorText === undefined) await response.text().catch(() => {})
      firstErrorText = undefined
      await this.options.refresh()
      // 与主路径一致：按本模型选号（跳过正在限流的账号）。
      const refreshed = await this.options.resolveCredential(options.model)
      if (refreshed === undefined || refreshed.access_token.length === 0) {
        throw new LlmError('trae: credential expired and refresh failed', 'AUTH', { status: response.status })
      }
      credential = refreshed
      response = await this.send(credential, body, options, rawChannel, openaiBody)
    }
    // 5. 统一的重试 / 换号循环（对齐上游做法）
    //
    // HTTP 层与流内错误**共享**同一个 `tried` 集合与 `rotateBudget`：两者
    // 可能交替出现（HTTP 429 换号 → 新账号流内 1005 → 再换号）。旧实现把
    // 两段各自记账（局部 `tried` / `triedStreamAccounts`）⇒ 换号后仍可能
    // 选回已失败的账号，或预算被两份独立计数放大。
    const tried = new Set<string>()
    let rotateBudget = TRAE_MAX_ROTATE - 1
    /** 换到下一个账号并重发；预算耗尽或没有下一个账号时返回 false。 */
    const rotate = async (): Promise<boolean> => {
      const pool = this.options.accountPool
      if (pool === undefined || rotateBudget <= 0) return false
      if (currentAccountId) tried.add(currentAccountId)
      // 会员权限被拒的账号不再参与本轮重试（否则会反复撞 1005）。
      for (const id of access?.excluded(options.model) ?? []) tried.add(id)
      const next = await pool.getAvailableAccount<TraeCredential>(this.product.id, options.model, tried)
      if (!next || tried.has(next.entry.id)) return false
      rotateBudget--
      credential = next.credential
      currentAccountId = next.entry.id
      reportLedgerAccount(this.product.id, currentAccountId)
      response = await this.send(credential, body, options, rawChannel, openaiBody)
      return true
    }

    /**
     * 标记当前账号在本模型上受限。
     *
     * ⚠️ `hard-plan`（1005 = 套餐不含）记进 `modelAccess.reject`（membership），
     * **不写** `modelRateLimits` —— 后者是限流专用（UI 显示「限额重置」、
     * 到期后重试必然仍失败）。
     */
    const markRestriction = async (kind: TraeErrorKind | undefined, cooldown: number): Promise<void> => {
      if (!currentAccountId) return
      const until = Date.now() + cooldown
      if (kind === 'hard-plan' && access !== undefined) {
        access.reject(currentAccountId, options.model, until)
      } else {
        await this.options.accountPool?.updateModelRateLimit(currentAccountId, options.model, until)
      }
    }

    // 空 SSE 的「同账号重试一次」必须**按账号**记，不能用循环次数计数：
    // HTTP 429 换号也会让计数递增，否则换号后的空 SSE 会被直接吃掉。
    const emptyRetried = new Set<string>()
    for (;;) {
      if (!response.ok) {
        const text = firstErrorText ?? await response.text().catch(() => '')
        firstErrorText = undefined
        const status = response.status
        let kind = classifyTraeError(status, text)
        // HTTP 错误响应里的**结构化 1005** 直接识别为 hard-plan（见函数注释）。
        if (isTraePlanLimitBody(text)) kind = 'hard-plan'
        // 端点级拒绝（403 access_rejected，issue #292）：优先于换号；不写冷却、不刷新 token。
        if (kind === 'access-rejected' || isTraeEndpointRejection(status, text)) {
          if (!conversationRetried && retryAccessRejectedWithNewConversation()) {
            conversationRetried = true
            const freshSessionId = `${String(options.sessionId ?? 'session')}#cr${Date.now().toString(36)}`
              + Math.random().toString(36).slice(2, 8)
            response = await this.send(credential, body, { ...options, sessionId: freshSessionId as unknown as typeof options.sessionId }, rawChannel, openaiBody)
            continue
          }
          const estimated = estimateTraeMessageTokens(openaiBody)
          if (isTraeContextSizeRejection(text) && estimated >= TRAE_LIKELY_CONTEXT_LIMIT_TOKENS) {
            throw traeContextOverflowError(options.model, text, estimated)
          }
          throw traeAccessRejectedError(
            options.model,
            text,
            summarizeTraeRequestShape(
              {
                messages: openaiBody.messages,
                tools: openaiBody.tools,
                maxTokens: options.maxTokens,
                reasoningEffort: options.reasoningEffort,
              },
              JSON.stringify(openaiBody).length,
            ),
            accessRejectedTraceOf(response),
          )
        }
        if (this.options.accountPool !== undefined && shouldRotateTraeAccount(kind)) {
          // 先标记再换号：预算耗尽的那次也必须留下标记，否则下次选号又会选回它。
          if (recordsTraeRateLimit(kind)) await markRestriction(kind, traeCooldownFor(kind))
          if (await rotate()) continue
          throw new LlmError(
            `trae: 模型 ${options.model} 所有账号均不可用（${errorDetail(text)}）`
              + (kind === 'quota-exceeded' ? TRAE_QUOTA_ADVICE : ''),
            kind === 'quota-exceeded' || kind === 'hard-plan' ? 'QUOTA_EXCEEDED' : httpErrorCode(status),
            { status },
          )
        }
        if (kind === 'quota-exceeded') {
          throw new LlmError(
            `trae: 积分不足（${errorDetail(text)}）${TRAE_QUOTA_ADVICE}`,
            'QUOTA_EXCEEDED',
            { status },
          )
        }
        throw new LlmError(`trae: ${errorDetail(text)}`, httpErrorCode(status), { status })
      }

      try {
        yield* this.consumeSse(response, options)
        return
      } catch (error) {
        // ② 流内可换号错误 → 标记当前账号 + 取下一个账号重发。
        if (error instanceof LlmError && error.code === TRAE_ROTATABLE_STREAM_ERROR) {
          if (this.options.accountPool === undefined) {
            throw new LlmError(error.message, 'QUOTA_EXCEEDED')
          }
          if (options.signal?.aborted) throw error
          if (currentAccountId.length > 0) {
            const streamErr = (error as { cause?: unknown }).cause
            const code = streamErr instanceof TraeStreamErrorCause ? streamErr.code : undefined
            const kind = code === undefined ? undefined : classifyTraeStreamCode(code)
            // ⚠️ 先标记、再判预算：预算用尽的那次也必须留下标记。
            await markRestriction(kind, traeCooldownFor(kind))
          }
          if (await rotate()) continue
          throw new LlmError(error.message, 'QUOTA_EXCEEDED')
        }

        // ① 空响应重试（同账号，一次）。
        const empty = error instanceof LlmError
          && error.message.includes('upstream returned no events')
        if (!empty || emptyRetried.has(currentAccountId)) throw error
        if (options.signal?.aborted) throw error
        emptyRetried.add(currentAccountId)
        response = await this.send(credential, body, options, rawChannel, openaiBody)
      }
    }
  }

  /** 发起一次 chat 请求；网络失败映射为可重试的 TRANSPORT 错误。 */
  private async send(
    credential: TraeCredential,
    body: string,
    options: GenerateOptions,
    rawChannel?: string,
    openaiBody?: Record<string, unknown>,
  ): Promise<Response> {
    this.sendCount += 1
    if (this.useAgentTaskTransport() && openaiBody !== undefined) {
      const meta = this.remoteMeta.get(options.model)
      try {
        return await openAgentTaskStreamResponse(credential, this.product, {
          fetchImpl: this.fetchImpl,
          model: options.model,
          messages: openaiBody.messages,
          tools: openaiBody.tools as Parameters<typeof openAgentTaskStreamResponse>[2]['tools'],
          toolChoice: openaiBody.tool_choice,
          reasoningEffort: typeof openaiBody.reasoning_effort === 'string' ? openaiBody.reasoning_effort : undefined,
          maxTokens: typeof openaiBody.max_tokens === 'number' ? openaiBody.max_tokens : undefined,
          temperature: typeof openaiBody.temperature === 'number' ? openaiBody.temperature : undefined,
          stop: Array.isArray(openaiBody.stop) ? (openaiBody.stop as unknown[]).filter((x): x is string => typeof x === 'string') : undefined,
          channel: this.channelFor(options.model),
          maxContextWindow: meta?.maxContextWindow,
          maxModeOutputTokens: meta?.maxModeOutputTokens,
          maxMode: this.maxModeFor(options.model),
          sessionId: options.sessionId as string | undefined,
          taskSessionId: this.nextAgentTaskSession(options.sessionId as string | undefined),
          machineIdGeneration: this.machineIdGeneration(),
          signal: options.signal,
        })
      } catch (error) {
        if (options.signal?.aborted) throw error
        if (isTransportError(error)) throw new LlmError(`trae: transport error: ${errorMessage(error)}`, 'TRANSPORT', { cause: error as Error })
        throw error
      }
    }
    const headers = new Headers(rawChannel !== undefined
      ? traeRawChatHeaders(credential, this.product, rawChannel, this.machineIdGeneration())
      : traeSOLOHeaders(credential, this.product, true, this.machineIdGeneration()))
    const path = rawChannel !== undefined ? TRAE_RAW_CHAT_PATH : TRAE_CHAT_PATH
    try {
      return await this.fetchImpl(`${this.product.agentHost}${path}`, {
        method: 'POST',
        headers,
        body,
        signal: options.signal,
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (isTransportError(error)) {
        throw new LlmError(`trae: transport error: ${errorMessage(error)}`, 'TRANSPORT', { cause: error as Error })
      }
      throw error
    }
  }

  /**
   * 当前应使用的机器指纹代次。
   *
   * **默认恒为 0（不轮换）** —— 只有显式设置
   * `DSH_TRAE_ROTATE_MACHINE_ID=1` 时才按每 4 次请求递增一代。
   *
   * 默认关闭的原因见 {@link deriveRotatingMachineId}：轮换能降低端点风控，
   * 但会让设备身份漂移，与「machine_id 登录后绝不变」的既定约束冲突。
   * 该开关是出现集中 401/风控时的第一个可尝试手段。
   */
  private machineIdGeneration(): number {
    if (process.env.DSH_TRAE_ROTATE_MACHINE_ID !== '1') return 0
    return Math.floor(this.sendCount / TRAE_MACHINE_ID_ROTATE_EVERY)
  }

  /** 当前是否走官方 `create_agent_task` 通道（默认开启；DSH_TRAE_CHAT_TRANSPORT=legacy 回退）。 */
  private useAgentTaskTransport(): boolean {
    if (this.options.chatTransport === 'legacy') return false
    if (this.options.chatTransport === 'agent-task') return true
    return isTraeAgentTaskChatEnabled(process.env)
  }

  /** 取本次下发的 task session_id（首 3 轮沿用 DSH 会话 id，之后每满 3 轮换随机新 id）。 */
  private nextAgentTaskSession(sessionId: string | undefined): string | undefined {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return undefined
    let state = this.agentTaskSessions.get(sessionId)
    if (state === undefined) {
      state = { current: sessionId, uses: 0 }
      if (this.agentTaskSessions.size >= TRAE_AGENT_TASK_SESSION_TRACK_LIMIT) {
        const oldest = this.agentTaskSessions.keys().next()
        if (!oldest.done) this.agentTaskSessions.delete(oldest.value)
      }
      this.agentTaskSessions.set(sessionId, state)
    }
    if (state.uses >= TRAE_AGENT_TASK_SESSION_MAX_USES) {
      state.current = newAgentTaskSessionId()
      state.uses = 0
    }
    state.uses += 1
    return state.current
  }

  /**
   * 消费 SOLO 自定义 SSE 流，转为 OpenAI StreamChunk。
   *
   * SOLO 事件格式（solosse.go）：
   * ```
   * event:output
   * data:{"response":"<增量>","reasoning_content":"<思考增量>","tool_calls":<null|数组>}
   *
   * event:token_usage
   * data:{"prompt_tokens":21,"completion_tokens":142,...}
   *
   * event:done
   * data:{"finish_reason":"stop"}
   *
   * event:error
   * data:{"code":4008,"message":"quota exceeded"}
   * ```
   */
  private async *consumeSse(
    response: Response,
    options: GenerateOptions,
  ): AsyncIterable<StreamChunk> {
    if (!response.body) throw new LlmError('trae: empty model response body', 'EMPTY_RESPONSE')

    const blocks: Array<{ index: number; kind: 'text' | 'reasoning'; text: string }> = []
    let nextIndex = 0
    /**
     * 思考死循环检测（见 `createReasoningLoopDetector`）。命中后丢弃后续
     * reasoning 增量，收尾时发截断后的 block，并让 finish 报 max-tokens。
     *
     * 与 buddy 同因：`reasoning_tokens` **计入** `completion_tokens`，思考陷入
     * 病态重复就把输出额度烧光、正文零产出，而 `finish` 若是 `stop`，UI 上
     * 完全看不出错误。
     */
    const loopGuard = isReasoningLoopGuardEnabled() ? createReasoningLoopDetector() : undefined
    let loopDetected = false
    /**
     * **正文**死循环检测（**独立实例**，见 `createReasoningLoopDetector`）。
     *
     * 真实缺陷（实测，2026-09-25）：唯一活动 session 出现**正文**循环，
     * 而旧实现只在 reasoning 分支调 `observe` → 正文循环完全看不见。
     *
     * ⚠️ 两个实例不可合并：判据看尾部 3000 字符窗口的行去重率，两条通道
     * 混进同一窗口会互相稀释，使守卫双双失效。
     *
     * ⚠️ 语义差异：实测正文循环的工具调用在循环正文**之后**到达且有效，
     * 故正文守卫**只截断文本**，绝不 `reader.cancel()`、绝不改 finish reason。
     */
    const proseLoopGuard = isReasoningLoopGuardEnabled() ? createReasoningLoopDetector() : undefined
    let proseLoopDetected = false
    /** DSML 标记归一化器（见 sse.ts）；**每流一实例**，待定缓冲是跨帧状态。 */
    const dsmlFix = createDsmlMarkerNormalizer()
    // ⚠️ 此处**曾有** `proseHasThinkTag` 门禁变量，2026-09-27 **删除**。
    // 逐帧探测在跨帧时必然漏判（实测二分帧 7/11 漏）→ 收尾不切分 → 标签泄漏。
    // 现改为收尾**无条件**调用 `splitThinkTaggedContent`。
    /**
     * 纯空白思考抑制器（见 `createBlankReasoningSuppressor`）。与 `blocks` /
     * `loopGuard` 同生命周期：**每个 `stream()` 调用建一个实例**。
     *
     * 为什么必须延后建块：`BlockAssembler` 在**没有 `block-end`** 时同样会用
     * `partial.text` 组装出块，故只在出口过滤挡不住空 Think 块 —— 必须从一开始
     * 就不发任何 chunk（与「空名字 tool_call」同型修法）。
     */
    const suppressor = createBlankReasoningSuppressor()
    const toolCalls = new Map<number, {
      index: number
      text: string
      callId?: string
      name?: string
      /** 是否已发过 `block-start`（名字可用的那一刻才发，见下方 tool_calls 分支）。 */
      announced: boolean
    }>()
    const toolOrder: number[] = []
    const toolIds = new Map<number, string>()
    let buffer = ''
    let streamEnded = false
    /**
     * 是否已读到流末尾（`reader.read()` 返回 done）。
     *
     * 用于区分「正常以空行分隔的事件」与「EOF 前最后一帧没有真实分隔符」——
     * 后者才需要额外校验 `done` 的 data 是完整 JSON 对象。
     */
    let eofReached = false
    /**
     * 上游是否**明确**以「无 finish_reason 的 done」结束（#1309 诊断用）。
     *
     * 仅 `rawData` 为空（裸 `event:done`）或完整 JSON 对象**缺** `finish_reason`
     * 才算 —— 共享解析器也会把坏 data 当裸事件，那不能证明是「有意的无 reason 收尾」。
     */
    let explicitlyEndedWithoutReason = false
    let finishReason: 'stop' | 'tool_calls' | 'length' | undefined
    // SSE 事件累积状态（跨行累积 event + data）
    let currentEvent = ''
    let currentData = ''
    // 会话 id（从 metadata 事件获取，但非必需）
    let gotAnyContent = false
    /**
     * 是否收到过**任何**可解析的上游事件。
     *
     * ## 为什么需要它
     *
     * 上游有时会「会话创建成功、HTTP 200、然后一个事件都不发就结束流」
     * （CN 项目称之为 empty response，见 `main.py:3391-3408`）。这不是
     * 正常的空回复，而是可重试的瞬时故障。
     *
     * 关键是**只在首个模型事件之前**才允许重试：一旦已有 output / usage /
     * tool_calls 事件，重放请求会让上游**重复计费并可能重复执行工具**。
     * 因此本标记只在「一个事件都没收到」时才让调用方重试。
     */
    let sawAnyUpstreamEvent = false

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let firstTokenReceived = false

    try {
      for (;;) {
        if (streamEnded) break
        let result
        try {
          const timeoutMs = firstTokenReceived ? resolveChunkTimeoutMs() : resolveFirstTokenTimeoutMs()
          const phase = firstTokenReceived ? 'chunk' : 'first-token'
          result = await readWithIdleTimeout(reader, timeoutMs, 'trae', options.signal, phase)
          if (!result.done) firstTokenReceived = true
        } catch (error) {
          if (options.signal?.aborted) throw error
          if (error instanceof LlmError) throw error
          if (isTransportError(error)) {
            throw new LlmError(`trae: sse transport error: ${errorMessage(error)}`, 'TRANSPORT', { cause: error as Error })
          }
          throw error
        }
        if (result.done) {
          // 上游直接关闭 body（没有 event:done）：先把 TextDecoder 里可能残留的
          // 多字节序列冲刷出来，并补一个空行，让最后一条缺少结尾空行的
          // `event:output` / `event:done` 仍按同一套 SSE 规则解析与分发。
          //
          // ⚠️ 这只是「把已到达的字节读完」，不代表正常结束；是否截断由收尾的
          // `!streamEnded` 判定，绝不能在这里伪造 done。
          buffer += decoder.decode()
          buffer += '\n\n'
          eofReached = true
        } else {
          buffer += decoder.decode(result.value, { stream: true })
        }
        let newline: number
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)

          // 空行 = 事件分隔符 → 解析累积的事件
          if (line.trim().length === 0) {
            if (currentEvent.length > 0) {
              const isEofTail = eofReached
              const rawEvent = currentEvent
              const rawData = currentData
              currentEvent = ''
              currentData = ''
              /**
               * ⚠️ 校验必须**先于** `parseTraeSSELine`：`data: null` 能通过
               * JSON.parse，但共享解析器随后会读取 `null.finish_reason` 并抛
               * TypeError，后置校验根本来不及执行。无效尾帧按「未完成」跳过，
               * 由收尾逻辑决定 max-tokens / EMPTY_RESPONSE。
               */
              const isDone = rawEvent.trim() === 'done'
              const doneData = isDone ? parseCompleteJsonObject(rawData) : undefined
              if (isEofTail && isDone && doneData === undefined) {
                // 事件帧本身证明上游已开工；但绝不能因此允许重放请求。
                sawAnyUpstreamEvent = true
                continue
              }
              const ev = parseTraeSSELine(rawEvent, rawData)
              if (ev === undefined) continue
              // 任何**可解析**的上游事件（含 metadata / timing_cost）都算
              // 「上游确实开工了」——此后绝不重放请求（见 sawAnyUpstreamEvent）。
              sawAnyUpstreamEvent = true

              // 分发事件
              switch (ev.event) {
                case 'output': {
                  const delta: Record<string, unknown> = {}
                  if (ev.response !== undefined && ev.response.length > 0) {
                    delta.content = ev.response
                    gotAnyContent = true
                  }
                  if (ev.reasoningContent !== undefined && ev.reasoningContent.length > 0) {
                    delta.reasoning_content = ev.reasoningContent
                  }
                  if (ev.toolCalls !== undefined && ev.toolCalls.length > 0) {
                    delta.tool_calls = ev.toolCalls
                  }

                  if (Object.keys(delta).length > 0) {
                    // 按块类型分发
                    if (delta.content !== undefined) {
                      let block = blocks.find(c => c.kind === 'text')
                      if (block === undefined) {
                        block = { index: nextIndex++, kind: 'text', text: '' }
                        blocks.push(block)
                        yield { type: 'block-start', index: block.index, blockType: 'text' }
                      }
                      // 正文死循环守卫（见 `proseLoopGuard` 注释）。命中后只停止
                      // 累积与发射，绝不 `reader.cancel()`、绝不改 finish reason。
                      if (proseLoopGuard !== undefined) {
                        if (proseLoopGuard.observe(delta.content as string)) proseLoopDetected = true
                      }
                      // ⚠️ **不要在这里逐帧探测 think 标签**（2026-09-27 移除）：
                      // 跨帧必然漏判（实测二分帧 7/11 漏）→ 收尾不切分 → 标签泄漏。
                      // 改为收尾无条件调用 `splitThinkTaggedContent`。
                      if (!proseLoopDetected) {
                        // ⚠️ **先归一化再累积**（DSML 标记可能跨帧）；`push` 会扣住
                        // 可能构成前缀的尾部，长度可能为 0（此时不发射）。
                        const fixedDelta = dsmlFix.push(delta.content as string)
                        block.text += fixedDelta
                        if (fixedDelta.length > 0) {
                          gotAnyContent = true
                          yield { type: 'text-delta', index: block.index, text: fixedDelta }
                        }
                      }
                    }
                    if (delta.reasoning_content !== undefined) {
                      // 死循环守卫：命中后不再累积、不再发射。
                      //
                      // ⚠️ 这里**只跳过发射**：真正的止损（`reader.cancel()` +
                      // `break`）在本 chunk 的行循环**全部处理完之后**、外层
                      // `for (;;)` 末尾执行（见下方 ★ 止损块）—— 这样同一 chunk
                      // 里已到达的 `token_usage` / `done` 仍会被处理。
                      //
                      // ⚠️ 也**不能用 `continue`**（Task 2 审查发现，已独立复现）：
                      // 它会连带跳过本帧位于 reasoning 分支**之后**的处理。
                      // 本 provider 的 `usage` 走**独立** `token_usage` 事件、
                      // 不在此帧内，故被丢的是**同帧的 `tool_calls`**（一个
                      // `output` 事件确实可能同时携带两者，实测复现）。故用
                      // `if (!loopDetected)` 守卫分支体。
                      if (loopGuard !== undefined) {
                        if (loopGuard.observe(delta.reasoning_content as string)) loopDetected = true
                      }
                      if (!loopDetected) {
                        // 纯空白思考：`emit === undefined` ⇒ 本片一个 chunk 都不发，
                        // 于是既不建块、也不消耗 `nextIndex`（见 helper 注释）。
                        const emit = suppressor.feed(delta.reasoning_content as string)
                        if (emit !== undefined) {
                          let block = blocks.find(c => c.kind === 'reasoning')
                          if (block === undefined) {
                            block = { index: nextIndex++, kind: 'reasoning', text: '' }
                            blocks.push(block)
                            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
                          }
                          // ⚠️ **整块回写**（赋值，不是 `+=`）：helper 内部已累积全部文本。
                          block.text = suppressor.text()
                          yield { type: 'reasoning-delta', index: block.index, text: emit }
                        }
                      }
                    }
                    if (delta.tool_calls !== undefined) {
                      const calls = delta.tool_calls as Array<Record<string, unknown>>
                      for (const call of calls) {
                        const wireIndex = typeof call.index === 'number' ? call.index : 0
                        if (typeof call.id === 'string' && call.id.length > 0) toolIds.set(wireIndex, call.id)
                        const callId = toolIds.get(wireIndex) ?? `call_${wireIndex}`
                        let block = toolCalls.get(wireIndex)
                        if (block === undefined) {
                          block = { index: nextIndex++, text: '', callId, announced: false }
                          toolCalls.set(wireIndex, block)
                        }
                        block.callId = callId
                        const callFn = call.function
                        const fn = typeof callFn === 'object' && callFn !== null ? callFn as Record<string, unknown> : undefined
                        if (fn !== undefined && typeof fn.name === 'string' && fn.name.length > 0) {
                          block.name = fn.name
                        }
                        const fragment = fn !== undefined && typeof fn.arguments === 'string' ? fn.arguments : ''
                        block.text += fragment
                        // ⚠️ **名称为空前不发射任何 chunk**（与 `openai-compat.ts` /
                        // `buddy-adapter.ts` 同因同修）。只跳过收尾的 `block-end`
                        // 不够 —— `BlockAssembler` 会把没有 block-end 的 partial
                        // 也组装成 `name:''`，污染会话后让下游端点以 400 拒绝请求。
                        if (!block.announced) {
                          if (!hasUsableToolName(block.name)) continue
                          block.announced = true
                          toolOrder.push(block.index)
                          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
                          yield {
                            type: 'tool-call-delta',
                            index: block.index,
                            id: ToolCallId(callId),
                            name: block.name!,
                            argumentsDelta: block.text,
                          }
                          continue
                        }
                        yield {
                          type: 'tool-call-delta',
                          index: block.index,
                          id: ToolCallId(callId),
                          ...block.name !== undefined ? { name: block.name } : {},
                          argumentsDelta: fragment,
                        }
                      }
                    }
                  }
                  break
                }
                case 'token_usage': {
                  if (ev.usage !== undefined) {
                    yield { type: 'usage', usage: traeUsageFromTokenUsage(ev.usage) }
                  }
                  break
                }
                case 'done':
                  if (ev.finishReason !== undefined) {
                    finishReason = ev.finishReason as 'stop' | 'tool_calls' | 'length'
                  }
                  // 裸 done（data 为空）或完整 JSON 对象缺 finish_reason ⇒ 明确的无 reason 收尾。
                  explicitlyEndedWithoutReason = (doneData === undefined && rawData.trim() === '')
                    || (doneData !== undefined && !Object.hasOwn(doneData, 'finish_reason'))
                  streamEnded = true
                  break
                case 'error': {
                  // 上游 `event:error` → 作为业务错误抛出。
                  //
                  // ⚠️ **这里曾经的注释是错的**（本次修复）：
                  // > 如果是配额/plan 限流等可换号的错误，**不应该**走到这里
                  // >（错误响应走 HTTP 400+ 路径）
                  //
                  // 该假设与同文件的实测记录矛盾 —— 上游**确实**用流内
                  // `event:error` 下发错误（4001「param is invalid」已实测，
                  // 见 `traeStreamErrorMessage` 与 README 的 4001 条目）。
                  // 后果：额度类错误在此直接抛 QUOTA_EXCEEDED，**换号代码一行
                  // 都不执行**（它只写在 `if (!response.ok)` 里），而该码不在
                  // DSH 的可重试集合 → 实测「不会切换账号」。
                  //
                  // 现在：**未产出任何内容**时抛哨兵码，让外层换号重发；
                  // 已有输出则如实抛真实错误码（绝不重放，防重复计费）。
                  if (ev.errorCode !== undefined && ev.errorMessage !== undefined) {
                    const message = traeStreamErrorMessage(ev.errorCode, ev.errorMessage, options.model)
                    if (isRotatableStreamError(ev.errorCode) && !gotAnyContent) {
                      // ⚠️ 把结构化码带在 `cause` 上：外层轮换循环要按**类别**
                      // 决定冷却时长（4008 24h / 1005 12h / 4011 60s）。
                      // 只靠 message 字符串的话，外层就得反解析文案 —— 那正是
                      // 本文件反复警告的错误做法。
                      throw new LlmError(message, TRAE_ROTATABLE_STREAM_ERROR, {
                        cause: new TraeStreamErrorCause(ev.errorCode, ev.errorMessage),
                      })
                    }
                    // 4001（模型不可调用）不换号：换账号也是同一模型被拒。
                    // ⚠️ 归类走 `streamErrorCode`：4006（体积超限）→ CONTEXT_WINDOW_EXCEEDED、
                    // 4027（工具定义不合规）→ INVALID_REQUEST —— 两者都是确定性失败，
                    // 落 `SERVER` 会被 harness 重试 6 次，把请求级故障放大成账号级风控。
                    throw new LlmError(message, streamErrorCode(ev.errorCode))
                  }
                  break
                }
              }
            }
            continue
          }

          // 行处理
          const trimmed = line.trim()
          if (trimmed.startsWith('event:')) {
            currentEvent = trimmed.slice(6).trim()
          } else if (trimmed.startsWith('data:')) {
            currentData += trimmed.slice(5) // SOLO data 可能会跨行拼接
          }
          // 注释行（":"）或其他忽略
        }
        // ★ 止损（终审 C1）：命中死循环后**中止上游**，否则 128000 token 照烧。
        // 原实现只跳过下行累积/发射，`for (;;)` 仍把流读到底 —— 实测上游
        // 200 帧被读 200 帧（守卫在 ~2304 字符即命中，99.5% 的额度仍被消耗）。
        //
        // ⚠️ 位置：内层行循环**之后**、外层 `for (;;)` 末尾 —— 同一 chunk 里已到达
        // 的 `token_usage` / `done` 事件因此仍会被处理，但命中后**立即**退出，
        // 不再读下一块。
        //
        // ⚠️ 只 cancel **reader**，绝不 abort `options.signal`：后者是调用方信号，
        // abort 会被上层报成「用户取消」而非**标记为不完整**的 `max-tokens`
        // （DSH 在 `max-tokens` 时**不自动重试**，由用户/上层决定是否继续）。
        // ⚠️ `.catch(() => {})` 不可省：连接已断时 `cancel()` 会抛错，不吞掉会把
        // 「正常止损」变成一次失败。
        if (loopDetected) {
          await reader.cancel().catch(() => {})
          break
        }
        if (eofReached) break
      }
    } finally {
      reader.releaseLock()
    }

    // ── 空响应判定（可重试信号）──
    //
    // 一个上游事件都没收到 = 上游静默结束事件流，属于**可重试的瞬时故障**，
    // 不是「模型决定不说话」。抛 TRANSPORT 让 DSH 的常规重试机制接管，
    // 同时保留精确原因（CN 项目同样把该情形归类为 retryable empty response）。
    //
    // 注意：这里**不能**改成返回一个空的正常 finish —— 那会让用户看到
    // 「模型回复为空」这种毫无线索的结果，且不会触发任何重试。
    if (!sawAnyUpstreamEvent) {
      throw new LlmError(
        'trae: upstream returned no events (empty response before first model event)',
        'TRANSPORT',
      )
    }

    /**
     * 本次响应**实际会发出的 `block-end` 数量**（＝真正落进 assistant 消息的块数）。
     *
     * ⚠️ **不能写成 `blocks.length`**：`blocks` 里可能留着**不会发出**的条目 ——
     * 纯空白思考块（已被 `suppressor` 压制，连 `block-start` 都没发）、
     * 或被清洗成空串的块。用 `blocks.length` 会把「零块响应」误判成「有块」，
     * 于是静默结束的缺陷原样保留。
     *
     * 故此处**在每个 `block-end` 的发射点自增**，与下面三段发射逻辑逐条对齐。
     *
     * ⚠️ 上方 `!sawAnyUpstreamEvent` 的 TRANSPORT 抛错**先于**本判据：
     * 「一个上游事件都没收到」是更具体的可重试信号，不该被泛化的零块判据
     * （EMPTY_RESPONSE）覆盖 —— 与 `kind !== 'stop'` 不改写同一条道理。
     */
    let blockCount = 0
    /** 本步**最终发出的正文**，供 finish 归类判定「是否被上游停止串截断」。 */
    let emittedProse = ''
    // 按创建顺序关闭每个块
    const textBlock = blocks.find(block => block.kind === 'text')
    for (const index of toolOrder) {
      const block = [...toolCalls.values()].find(candidate => candidate.index === index)!
      // `toolOrder` 只收「名字已可用」的块，故此处名字必然可用；不回退成
      // `?? ''` —— 那会把空名字块写进会话，正是本次修复要根除的污染路径。
      if (!hasUsableToolName(block.name)) continue
      blockCount += 1
      yield {
        type: 'block-end',
        index,
        block: {
          type: 'tool-call',
          id: ToolCallId(block.callId ?? ''),
          name: block.name!,
          arguments: isTruncatedArguments(block.text) ? block.text : normalizeToolArguments(block.text),
        },
      }
    }
    // ── DSML 归一化收尾：下发待定缓冲 ──（每流实例的 `push` 可能扣住尾部）
    {
      const tail = dsmlFix.flush()
      if (tail.length > 0 && !proseLoopDetected) {
        const tailBlock = blocks.find(candidate => candidate.kind === 'text')
        if (tailBlock !== undefined) {
          tailBlock.text += tail
          yield { type: 'text-delta', index: tailBlock.index, text: tail }
        }
      }
    }
    if (textBlock !== undefined) {
      // ── think 标签归位（见 `splitThinkTaggedContent`）──
      // 标签**前**的内心独白 → reasoning 块；标签**后**的真正文 → 本 text 块。
      // 无标签时**逐字节不变**。
      //
      // ⚠️ **必须无条件调用，不得加「先探测有没有标签」的门禁**（2026-09-27 修）：
      // 标签会**跨帧**到达，任何逐帧探测都会漏判（实测二分帧 7/11 漏），
      // 漏了就不切分、标签原样泄漏。无标签时本函数返回 undefined，故普通响应
      // 逐字节不变（仅多一次字符串扫描）。
      let textOut = textBlock.text
      {
        const split = splitThinkTaggedContent(textBlock.text)
        if (split !== undefined) {
          // ⚠️ **必须同时喂 `suppressor`**：收尾以 `suppressor.text()` 为
          // reasoning 块的权威，只改 `blocks` 条目不生效。
          if (split.reasoning !== '') {
            const existing = blocks.find(candidate => candidate.kind === 'reasoning')
            if (existing === undefined) {
              blocks.push({ index: nextIndex++, kind: 'reasoning', text: split.reasoning })
            } else {
              existing.text += split.reasoning
            }
            suppressor.feed(split.reasoning)
          }
          textOut = split.text
        }
      }
      // ── 残留标签**兜底剥离**（见 `stripBareThinkCloseTag`）──
      //
      // ⚠️ **默认关闭**（`DSH_THINK_LEAK_STRIP=1` 才启用）。用户决定（2026-09-27）：
      // > 暂时不需要泄露过滤……**加了过滤可能有思考解析失败但是被过滤本插件发现不了。**
      // 即兜底会**掩盖解析层的失败**；当前要让泄漏如实呈现以便观测。
      //
      // ⚠️ **必须在切分之后**：切分负责「解析」，本行只兜底纯标签块。
      //
      // ⚠️ **必须在 hex 切分之后**（顺序不可颠倒）：若放在切分之前，
      // `思考</think:6124c78e></think>` 这类「hex 后跟裸标签」的形态会漏 ——
      // 切分把裸标签留在正文侧，直接泄漏进 UI（审计实测到的真实缺陷）。
      // 放在末尾同时覆盖两种形态：切分产物再剥一次、纯裸标签块（无 hex）也在此剥离。
      textOut = stripBareThinkCloseTagIfEnabled(textOut)
      // 正文死循环截断：只保留循环前的干净前缀。
      // ⚠️ **不改 finish reason**：工具调用仍要被执行。
      const truncated = proseLoopDetected && proseLoopGuard?.cutAt !== undefined
        ? textOut.slice(0, proseLoopGuard.cutAt)
        : textOut
      // 行首 `course` / `课` 泄漏 token 清洗（见 `stripCourseLeak`）+ DSML 兜底归一化。
      const cleaned = fixDsmlMarkers(stripCourseLeakIfEnabled(truncated))
      // ⚠️ 归位后正文可能为空串 —— 空块会污染会话，且 DSH 的
      // `EMPTY_RESPONSE` 契约禁止产出空内容块。思考段已归位，故仍有产出。
      if (cleaned !== '') {
        blockCount += 1
        emittedProse = cleaned
        yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: cleaned } }
      }
    }
    const reasoningBlock = blocks.find(block => block.kind === 'reasoning')
    // ⚠️ 判据收紧为 `trim() !== ''`：纯空白思考不得被算作「有 reasoning 产出」。
    if (reasoningBlock !== undefined && reasoningBlock.text.trim() !== '') {
      // 命中死循环时只保留循环前的干净前缀（`cutAt`）。`block-end` 是
      // **权威覆盖**（已由 `scripts/verify-blockend-override.ts` 实证）：
      // 即便前面已 yield 了全部重复 delta，这里发截断后的 block 即可，无需撤回。
      //
      // ⚠️ 文本以 helper 为权威（`suppressor.text()`），**不用**
      // `reasoningBlock.text` —— 两者累积口径若不一致，以 helper 为准才能
      // 保证落块内容与 wire 一致。
      const suppressedReasoning = suppressor.text()
      const reasoningText = loopDetected && loopGuard?.cutAt !== undefined
        ? suppressedReasoning.slice(0, loopGuard.cutAt)
        : suppressedReasoning
      // 行首 `course` / `课` 泄漏 token 清洗（见 `stripCourseLeak`）。
      const cleanedReasoning = stripCourseLeakIfEnabled(reasoningText)
      if (cleanedReasoning !== '') {
        blockCount += 1
        yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: cleanedReasoning } }
      }
    }
    // 丢弃了无名 tool-call 且没有留下任何可用调用时，报 max-tokens 而非 stop ——
    // 否则模型本意调工具、harness 却认为「正常答完了」（无报错中断）。
    const argsTruncated = [...toolCalls.values()].some(block => isTruncatedArguments(block.text))
    /**
     * **模型把工具参数写坏**（结构闭合配平但 JSON 非法）—— 与「流被掐断」
     * 分开处置。只收**名字可用**的块：无名块的参数没有意义（本来就会被丢弃）。
     */
    const invalidArgBlocks = [...toolCalls.values()]
      .filter(block => hasUsableToolName(block.name))
      .map(block => ({ block, kind: classifyToolArguments(block.text) }))
      .filter(entry => entry.kind === 'invalid')
    const droppedUnnamedCalls = [...toolCalls.values()].some(block => !block.announced)
    /**
     * 正文是否被**上游停止串**掐断（见 `isProseTruncatedByStopString`）。
     *
     * 上游把 `</think>` 当停止串：模型在正文里写它（哪怕包在反引号里）就会被
     * 掐断，但仍报 `finish_reason:"stop"` —— 本插件据此判「正常答完」会让本轮
     * **没有任何报错就停住**。
     */
    const proseCutByStopString = finishReason === 'stop'
      && toolOrder.length === 0
      && isProseTruncatedByStopString(emittedProse)
    /**
     * 思考死循环是否**是唯一的产出**（无正文、无工具调用）。
     *
     * ⚠️ 与 `buddy-adapter.ts` / `openai-compat.ts` 同因同修（Gitee !IKIZNK）：
     * 只有该步没有可见产出时才报 `error` —— `error` 路径**不落
     * `assistant/message`**（实测 219 会话里 222 例），有正文/工具调用时报它会把
     * 用户可见内容整块丢掉。实测守卫命中的 25 例全部只有思考。
     */
    const reasoningLoopIsSoleOutput = loopDetected
      && emittedProse === ''
      && toolOrder.length === 0
    const reason = reasoningLoopIsSoleOutput
      // 思考死循环且无可见产出：报**有分辨力的 error**（见 REASONING_LOOP_CODE）。
      // ⚠️ 不能报 max-tokens —— UI 对它的固定文案是「已达到输出 token 上限」，
      // 把「检测到死循环」误导成「额度用满」（真实缺陷，Gitee !IKIZNK）。
      ? { kind: 'error' as const, failure: reasoningLoopFailure(
          loopGuard?.diagnostics,
          options.maxTokens,
          'reasoning',
        ) }
      // 循环命中但另有可见产出：只能报 max-tokens（保住内容），不能报 error。
      : loopDetected
        ? { kind: 'max-tokens' as const }
      // ⚠️ 工具参数写坏有自己的码：报 max-tokens 会让 UI 说「已达到输出 token 上限」。
      // 门禁：零正文 + 无另一个参数可解析的可用调用。
      : toolArgsInvalidIsSoleOutput(
          invalidArgBlocks.length,
          emittedProse,
          toolCalls.values(),
          finishReason === 'length' || (finishReason === undefined && !streamEnded),
        )
        ? { kind: 'error' as const, failure: toolArgsInvalidFailure(
            toolArgsInvalidBlocks(invalidArgBlocks),
          ) }
      : finishReason === 'length'
        || (finishReason === undefined && toolOrder.length > 0)
        || argsTruncated
        || proseCutByStopString
        || (droppedUnnamedCalls && toolOrder.length === 0)
        ? { kind: 'max-tokens' as const }
        : finishReason === 'tool_calls' || toolOrder.length > 0
          ? { kind: 'tool-calls' as const }
          : { kind: 'stop' as const }
    /**
     * #1309 / #1321：`deepseek-v4.1-flash-1214` 只返回思考、没有正文或工具调用
     * 时，上游仍会以 `finish_reason: stop` 正常收尾 —— 不能把它当成正常回答。
     *
     * ⚠️ 思考与用量已经产出，故**不能**报 `EMPTY_RESPONSE`（宿主默认策略会重放
     * 已消费的轮次）；给一个专属错误码，让用户知道「只有思考」而非「答完了」。
     */
    if (options.model === 'deepseek-v4.1-flash-1214'
      && (finishReason === 'stop' || (finishReason === undefined && explicitlyEndedWithoutReason))
      && reason.kind === 'stop' && blockCount > 0 && !emittedProse && toolOrder.length === 0) {
      options.signal?.throwIfAborted()
      yield { type: 'finish', reason: { kind: 'error', failure: {
        code: 'TRAE_REASONING_ONLY',
        message: 'TRAE 已结束回复，但只返回了思考内容，没有正文或工具调用。',
      } } }
      return
    }
    // 零内容块响应（例如本次只收到过那个被压制的空白 reasoning）否则会以
    // `stop` 收场 —— 那是 DSH `EMPTY_RESPONSE` 契约明令禁止的静默结束。
    // ⚠️ 传入的是**上面已算好的** `reason`（含 loopDetected / length /
    // 无名 tool-call 等全部既存判据）；helper 只在 `kind === 'stop'` 时改写。
    yield { type: 'finish', reason: resolveEmptyResponseReason(reason, blockCount) }
  }
}

/**
 * ⚠️ TRAE **没有**本地历史闸门（2026-10-04 删除）。改动本文件前请先读完这段。
 *
 * 这里原先有一道「请求体字符预算」裁剪：超预算就从最早的非系统消息开始整轮丢弃
 * （`trimTraeHistory` + `resolveMaxHistoryChars` + `TRAE_MAX_CHARS_PER_TOKEN`，
 * 以及逃生舱 `DSH_TRAE_MAX_HISTORY_CHARS`）。它已被**整体删除**，理由三条：
 *
 * 1. **它的依据是从别的项目抄来的，未在本仓库实测**。原文写的是「对齐
 *    `Trae2api-cn` 的实测结论：上游在 query 超过约 500K 字符时会静默结束事件流」，
 *    于是把那个项目的 `TRAE_REMOTE_MAX_HISTORY_CHARS=480000` 抄成本插件写死的
 *    480,000。而 `480000 = 2.4 × 200000` —— 那是**声明窗口本身的量级**，
 *    不是量出来的字符天花板。
 * 2. **它守的是别人客户端的形态**。那两道闸门的另一道是
 *    `TRAE_REMOTE_QUERY_MAX_CHARS`（**扁平化 query** 的硬上限），而本插件的 trae
 *    链路里**根本没有 `query` 字段** —— 本插件发的是 OpenAI 形状的 `messages[]`
 *    （上游那句 `Messages with role 'tool' must be a response to a preceding
 *    message with 'tool_calls'` 本身就证明它在逐条读 role）。
 * 3. **它的前提被本仓库的探针推翻了**。2026-10-04 的实发探针（请求体抓下来打印确认
 *    档位）在**常规档**（非 Max，`含 strategy=false context_window_size=false`）实测：
 *
 *    | 正文字符 | 服务端 `input_tokens` | 字符/token | 结果 |
 *    |---|---|---|---|
 *    | 40,398（标定） | 9,827 | 4.11 | 200 + 正中标记命中 |
 *    | **700,404** | 173,712 | 4.03 | **200 + 正中标记命中** |
 *    | **1,000,484** | 249,351 | 4.01 | **200 + 正中标记命中**（比 200K 窗口还多 24%） |
 *    | 900,303（中文正文） | 422,672 | 2.13 | 200 + 正中标记命中 |
 *
 *    ⇒ 「约 500K 字符即静默断流」被**证伪到 2 倍**（100 万字符仍完整送达）；
 *    ⚠️ 并**更正一处旧误标**：早先那次 900,303 字符的记录被写成「Max 档」，
 *    但探针构造适配器时没有注入远端元数据，而 `maxModeFor()` 要求远端
 *    `display_config.max_mode === true`（见本文件 `maxModeFor`）—— 它其实是**常规档**。
 *
 * ## 它造成的是**净损害**（这是删除的决定性理由）
 *
 * 引入 Max 模式（声明 1M tokens）后，写死的 480,000 没跟着涨，与 DSH 的压缩点
 * （`窗口 × 0.8`，1M → 800K tokens ≈ 170 万字符）**脱钩**：界面显示「才用了 8%」，
 * 适配器却每轮静默丢掉约四分之三的历史（真实会话量：1,898,903 字符 = 旧预算的
 * **396%**）。实测原文「trae 显示的上下文长度不对」——
 * **那正是这道闸门造成的**，不是任何上游限制造成的。
 *
 * 中间版本把它改成「声明窗口 × 系数」（系数 2 → 5），能让**实测内容**下不再误伤，
 * 但仍有两个消不掉的问题：
 *
 * - **字符闸门在数学上不可能被证明「永不先于 DSH 的压缩点生效」**：DSH 的界是
 *   token、闸门是字符，只要内容的字符/token 足够高（系数 5 ⇒ 6.25），任何**有限**
 *   系数都会被绕过。系数 5 只是把触发条件推到实测值（中文 2.13、英文/代码 4.0）
 *   之外，而不是消灭它。
 * - 全仓库**只有 trae 有这条「静默丢历史」的路径**：其余 13 个 provider 把 DSH 的
 *   压缩点当唯一真相；唯一的另一类体积防护（`src/image-budget.ts`，13 家共用）
 *   作用在**单张图的编码字节**上，且压不下去时**抛 `UNSUPPORTED_CONTENT`**（可见），
 *   而不是悄悄丢消息。
 *
 * ⇒ 因此删掉它：**静默丢历史这一类缺陷在结构上消失**，trae 与其余 13 家同形，
 * 真正的限制只有一个 —— DSH 的压缩点。
 *
 * ## 如果将来要加回来
 *
 * 先做**实发探针**，不要抄常数、也不要按窗口折算：
 *
 * 1. 用真实链路量出「多大体积开始出问题」，以及出问题时是**可见错误**还是
 *    **静默结束**。⚠️ 截至 2026-10-04：常规档已知 **100 万字符 / 24.9 万 tokens
 *    仍正常返回**（正中标记命中），「约 50 万字符」那条传闻已被证伪到 2 倍；
 *    真正的 **Max 档**（注入远端 `max_mode=true` 后的 1M 声明）与常规档 > 100 万
 *    字符**都还没探** —— 但闸门已删，这两点只在「想加回来」时才需要补；
 * 2. 若确实要设闸门，它**必须可观测**（记日志/上报），不能静默改语义；
 * 3. 判据与全部取证见 的「TRAE 历史闸门（已删除）」段。
 *
 * 失败落点（**已知可见**，不是静默）：一个上游事件都没收到会抛 `TRANSPORT`
 * （"upstream returned no events"，见本文件 `stream()` 的 `!sawAnyUpstreamEvent`
 * 分支），并由 DSH 的常规重试接管（那次重试判据见 `isTransportError`）。
 *
 * ---
 *
 * 在 `ctx.llm` 上注册 TRAE provider 路由与适配器。
 */
export function registerTraeLlm(ctx: Context, options: TraeAdapterOptions): TraeAdapter {
  const product = options.product ?? TRAE
  const adapter = new TraeAdapter(options)
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  // 返回实例：Channel Pack 的「显示列表」需要它的 `listAllModels()`（不受用户黑名单
  // 影响的全量目录，带最终展示名/倍率）。DSH 的 `ctx.llm` 不透传自定义方法，
  // 故必须由调用方持有引用。
  return adapter
}
