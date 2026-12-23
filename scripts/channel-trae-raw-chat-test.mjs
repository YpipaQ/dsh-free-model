/**
 * TRAE **对话迁移到 raw_chat v2**（GitHub 上游 `b736f0c5` / `37342b76`，2026-12-19）。
 *
 *     node scripts/channel-trae-raw-chat-test.mjs
 *
 * ## 为什么迁移
 *
 * 旧端点 `/api/agent/v3/llm_utils_chat` 把整次 completion 的输出**硬截断在 16000
 * token**（思考较长的请求会耗尽预算、只返回思考内容）。新端点
 * `/api/ide/v2/llm_raw_chat` 按 `model_name` 的 `__dev` / `__max` 明细使用完整
 * 输出预算，但需要：
 *
 * 1. 新的 IDE 版本头（`X-Ide-Version: 3.4.28` / `X-Ide-Version-Code: 20261130`）
 *    与一整套路由/追踪头（`X-App-Function` / `X-Ide-Function` / `X-Request-Id` …），
 *    旧版本会直接 4001；
 * 2. body 里显式发 **`model_name`（带 `__dev`/`__max` 后缀明细名）** +
 *    `config_source: 1`；不能再用 `config_name` + 模式字段去推断档位；
 * 3. 只有目录里**确实声明了**明细名（`model_detail_list[].model_name`）才走 raw，
 *    缺明细时回退旧端点（**不猜 model_name**）；Max 档只认 `__max` 明细。
 *
 * ## 钉住的点
 *
 * - `traeRawChatHeaders` 的必需头齐全，且**继承** `traeSOLOHeaders` 的认证头；
 * - 明细名解析：`rawModelName`= `__dev` 明细；`maxModeRawModelName` 必须严格匹配
 *   `__max`（不得把 `__dev` 当 Max）；
 * - 源码接线：body 里 `model_name` / `config_source` / `conversation_id`，
 *   以及 send 按 rawChannel 选择端点与头。
 *
 * 边界：纯本地、不发网络（用合成凭据/目录）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-traw-'))
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
process.env.DSH_OFFICEACE_HOME = path.join(scratch, 'officeace')
process.env.DSH_OPENAI_GATEWAY_ENABLED = '0'
process.env.NODE_ENV = 'test'
fs.mkdirSync(path.join(scratch, 'channel-pack'), { recursive: true })
fs.writeFileSync(path.join(scratch, 'channel-pack/state.json'), JSON.stringify({
  accounts: [], disabledModels: {},
}))

const pack = await import('../vendor/channel-pack/pack.js')
const {
  traeRawChatHeaders, TRAE_RAW_CHAT_PATH, TRAE_RAW_IDE_VERSION, TRAE_RAW_IDE_VERSION_CODE,
  parseTraeBatchModelList, TRAE_PRODUCT_FOR_TEST,
} = pack
const srcDir = new URL('../vendor/channel-pack/src/', import.meta.url)
const readSrc = (name) => fs.readFileSync(new URL(name, srcDir), 'utf8')
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

const CRED = {
  access_token: 'tok-test',
  uid: '700000001',
  machine_id: '0123456789abcdef0123456789abcdef',
  device_id: 'abcdef0123456789abcdef0123456789',
}

// ── 1. 端点与常量 ────────────────────────────────────────────
check('raw_chat v2 端点与 IDE 版本常量', () => {
  assert.equal(TRAE_RAW_CHAT_PATH, '/api/ide/v2/llm_raw_chat')
  assert.equal(typeof TRAE_RAW_IDE_VERSION, 'string')
  assert.ok(TRAE_RAW_IDE_VERSION.length > 0)
  assert.equal(typeof TRAE_RAW_IDE_VERSION_CODE, 'string')
})

// ── 2. raw_chat 请求头 ───────────────────────────────────────
check('traeRawChatHeaders：raw 必需头齐全，并继承 SOLO 的认证头', () => {
  const h = traeRawChatHeaders(CRED, TRAE_PRODUCT_FOR_TEST, 'solo_work_lite', 0)
  // 继承 SOLO 认证头（缺任一个上游都可能拒）
  for (const k of ['Authorization', 'X-Cloudide-Token', 'X-Ide-Token', 'X-Uid', 'X-App-Id']) {
    assert.ok(typeof h[k] === 'string' && h[k].length > 0, `缺继承头 ${k}`)
  }
  // raw 专属头
  assert.equal(h['X-Ide-Version'], TRAE_RAW_IDE_VERSION, '必须覆盖为 raw 校验通过的 IDE 版本')
  assert.equal(h['X-Ide-Version-Code'], TRAE_RAW_IDE_VERSION_CODE)
  assert.equal(h['X-App-Function'], 'solo_work_lite', '函数头必须等于通道')
  assert.equal(h['X-Ide-Function'], 'solo_work_lite')
  assert.equal(typeof h['X-Request-Id'], 'string')
  assert.match(h['X-Request-Id'], /^[0-9a-f-]{36}$/i, 'X-Request-Id 应为 UUID')
  assert.match(h['X-Flow-Traceparent'], /^04-[0-9a-f]{32}-[0-9a-f]{16}-01$/, 'traceparent 格式')
  assert.equal(h['X-Plugin-Channel'], 'desktop')
  // 每次请求的追踪 id 不同
  const h2 = traeRawChatHeaders(CRED, TRAE_PRODUCT_FOR_TEST, 'solo_work_lite', 0)
  assert.notEqual(h['X-Request-Id'], h2['X-Request-Id'], '追踪 id 不应跨请求固定')
  // 设备号必须是 uid 派生的 15 位纯数字（上游只接受纯数字 ≤16）
  assert.match(h['X-Device-Id'], /^\d{15}$/)
})

// ── 3. 明细名解析 ───────────────────────────────────────────
check('parseTraeBatchModelList：rawModelName 取 __dev 明细；maxModeRawModelName 只取 __max', () => {
  const body = {
    function_configs: [{
      function: 'solo_work_lite',
      config_info_list: [{
        config_name: 'deepseek-v4.1-flash',
        config_switch: true,
        usage: 'chat_completion',
        model_detail_list: [
          { model_name: 'deepseek-v4.1-flash__dev', max_tokens: 32000 },
          { model_name: 'deepseek-v4.1-flash__max', max_tokens: 64000 },
        ],
      }],
    }],
  }
  const models = parseTraeBatchModelList(body)
  assert.equal(models.length, 1)
  assert.equal(models[0].rawModelName, 'deepseek-v4.1-flash__dev')
  assert.equal(models[0].maxModeRawModelName, 'deepseek-v4.1-flash__max')

  // 只有 __dev（没有 __max）⇒ maxModeRawModelName 必须是 undefined（不得拿 __dev 顶替）
  const onlyDev = structuredClone(body)
  onlyDev.function_configs[0].config_info_list[0].model_detail_list = [
    { model_name: 'deepseek-v4.1-flash__dev', max_tokens: 32000 },
  ]
  const m2 = parseTraeBatchModelList(onlyDev)
  assert.equal(m2[0].rawModelName, 'deepseek-v4.1-flash__dev')
  assert.equal(m2[0].maxModeRawModelName, undefined,
    '没有 __max 明细时不得把 __dev 当成 Max 模型名')

  // 明细名无后缀 ⇒ rawModelName 回退第一条非空名；maxModeRawModelName 仍必须 undefined
  const plain = structuredClone(body)
  plain.function_configs[0].config_info_list[0].model_detail_list = [
    { model_name: 'deepseek-v4.1-flash', max_tokens: 32000 },
  ]
  const m3 = parseTraeBatchModelList(plain)
  assert.equal(m3[0].rawModelName, 'deepseek-v4.1-flash')
  assert.equal(m3[0].maxModeRawModelName, undefined)
})

// ── 4. 源码接线 ─────────────────────────────────────────────
check('源码：只有已声明 rawModelName 才走 raw 端点，并写入 model_name/config_source', () => {
  const src = stripComments(readSrc('trae-adapter.ts'))
  assert.match(src, /bodyObj\.model_name = rawModel/, '必须发 model_name')
  assert.match(src, /bodyObj\.config_source = 1/, '必须发 config_source: 1')
  assert.match(src, /bodyObj\.conversation_id = options\.sessionId/, '有会话 id 时应带 conversation_id')
  assert.match(src, /const rawChannel: string \| undefined = rawModel !== undefined \? channel : undefined/,
    'rawChannel 只在 rawModel 存在时定义 ⇒ 缺明细回退旧端点')
  assert.match(src, /rawChannel !== undefined \? TRAE_RAW_CHAT_PATH : TRAE_CHAT_PATH/,
    'send 必须按 rawChannel 选端点')
  assert.match(src, /rawChannel !== undefined\s*\n?\s*\? traeRawChatHeaders/,
    'send 必须按 rawChannel 选 raw 头')
  // Max 档只能认 __max（不得再回退 rawModelName）
  assert.match(src, /\? routeMeta\?\.maxModeRawModelName\s*\n?\s*: routeMeta\?\.rawModelName/,
    'Max 档 strict 用 __max 明细，不用 __dev 顶替')
  assert.ok(!/\? routeMeta\?\.maxModeRawModelName \?\? routeMeta\?\.rawModelName/.test(src),
    '不得把 __dev 明细当作 Max 的 raw 模型名')
})

console.log('channel-trae-raw-chat: 全部通过（' + checks.length + ' 组）')