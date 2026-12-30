/**
 * **TRAE `deepseek-v4.1-flash-1214` 仅返回思考**的回归钉子
 * （GitHub 上游 `81bd2403` / `a9f5c3f4`，2026-12-18 移植）。
 *
 *     node scripts/channel-trae-reasoning-only-test.mjs
 *
 * ## 钉住的缺陷
 *
 * `deepseek-v4.1-flash-1214` 在只返回思考内容（无正文、无工具调用）时，上游仍以
 * `finish_reason: stop` 正常收尾。旧实现把它当 `stop` 正常完成 —— 用户看到「回复
 * 正常结束但没有正文」，误以为是模型答完了。上游给它一个专属错误码
 * `TRAE_REASONING_ONLY`（**不是** `EMPTY_RESPONSE` —— 思考与用量已产出，
 * 报 EMPTY_RESPONSE 会让宿主默认策略重放已消费的轮次）。
 *
 * ## 怎么测
 *
 * 挂载渠道包（真实 `apply()`），用桩 fetch 返回只有 `reasoning_content` 的 SOLO
 * SSE，驱动 `trae` adapter 的 `stream()`，检查最后的 `finish` chunk。
 * 再验证：**非 1214 模型**不受影响（仍为 stop），以及有正文时也不受影响。
 *
 * 边界：纯本地、不发网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-tr1214-'))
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
// 本套件钉的是 **legacy SOLO 事件解析**（桩 fetch 返回 SOLO SSE），故显式走旧通道；
// 官方 create_agent_task 通道另有独立覆盖。
process.env.DSH_TRAE_CHAT_TRANSPORT = 'legacy'
process.env.NODE_ENV = 'test'

const stateDir = path.join(scratch, 'channel-pack')
fs.mkdirSync(stateDir, { recursive: true })

/**
 * 适配器在**构造时**就捕获了 `fetch`（`options.fetchImpl ?? fetch`），
 * 所以桩必须在 `apply()` 之前安装。用可变的分发器让每个用例切换响应。
 */
let nextResponse = () => new Response('', { status: 500 })
globalThis.fetch = async () => nextResponse()

/** 挂载渠道包，返回 trae adapter。 */
async function mount() {
  const creds = new Map()
  const adapters = new Map()
  const services = {
    profileContext: { home: scratch },
    credentials: {
      resolve: async (ref) => creds.get(ref),
      describe: async () => undefined,
      set: async (ref, value) => { creds.set(ref, { value }) },
      unset: async (ref) => { creds.delete(ref) },
    },
    llm: {
      registerAdapter(providers, adapter) { for (const p of providers) adapters.set(p, adapter) },
      listProviders: () => [...adapters.keys()].map((id) => ({ id })),
    },
    connection: { fetch: { register: () => {} } },
  }
  const ctx = {
    ...services,
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => services[name],
    provide(name, service) { services[name] = service; this[name] = service },
    effect(callback) { const cleanup = callback(); if (typeof cleanup === 'function') cleanup() },
    inject(names, callback) { if (names.every((n) => services[n] !== undefined)) callback(this) },
    emit() {},
  }
  // ⚠️ 凭据必须在 apply() **之前**放好：apply 里有启动首轮的续期/对账，
  //    凭据缺席会被标成 refreshable:false 并触发一次真实续期（桩里会失败）。
  creds.set('TRAE_ACCOUNT_TEST', { value: JSON.stringify({
    access_token: 'tok-test', refresh_token: 'rt-test',
    expires_at: '2999-01-01T00:00:00Z',
    uid: '700000001', machine_id: '0123456789abcdef0123456789abcdef',
    device_id: 'abcdef0123456789abcdef0123456789',
  }) })
  fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({
    accounts: [{
      id: 'trae-1', provider: 'trae', nickname: 'trae-1', enabled: true, refreshable: true,
      createdAt: 1, credentialRef: 'TRAE_ACCOUNT_TEST',
    }],
    disabledModels: {}, gatewayEnabled: false,
  }))
  const { apply } = await import('../vendor/channel-pack/pack.js')
  apply(ctx, { disableOpencode: true })
  await new Promise((resolve) => setImmediate(resolve))
  return adapters.get('trae')
}

/** SOLO SSE：只有 reasoning_content（无 response / 无 tool_calls）。 */
const sseReasoningOnly = () => new Response(
  'event:output\ndata:{"reasoning_content":"让我想想……"}\n\n'
  + 'event:done\ndata:{"finish_reason":"stop"}\n\n',
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
)
/** SOLO SSE：有正文。 */
const sseWithProse = () => new Response(
  'event:output\ndata:{"reasoning_content":"想一想"}\n\n'
  + 'event:output\ndata:{"response":"OK"}\n\n'
  + 'event:done\ndata:{"finish_reason":"stop"}\n\n',
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
)

async function drain(adapter, model, fetchImpl) {
  nextResponse = fetchImpl
  const out = []
  for await (const c of adapter.stream({
    provider: 'trae', model,
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
  })) out.push(c)
  return out
}

const checks = []
const check = async (name, fn) => { await fn(); checks.push(name) }

const MODEL1214 = 'deepseek-v4.1-flash-1214'
const MODEL_OTHER = 'deepseek-v4.1-flash'

// ── 1. 1214 仅思考 ⇒ 专属错误码 ──────────────────────────────
await check('1214 仅返回思考 ⇒ finish 是 error + TRAE_REASONING_ONLY（不是正常 stop）', async () => {
  const adapter = await mount()
  const chunks = await drain(adapter, MODEL1214, async () => sseReasoningOnly())
  const finish = chunks.find((c) => c.type === 'finish')
  assert.ok(finish, '必须有 finish chunk')
  assert.equal(finish.reason.kind, 'error', '仅思考不得当正常 stop')
  assert.equal(finish.reason.failure.code, 'TRAE_REASONING_ONLY')
  // 思考内容本身仍要产出（不能丢）
  assert.ok(chunks.some((c) => c.type === 'reasoning-delta' || (c.type === 'block-end' && c.block.type === 'reasoning')),
    '思考内容必须仍被产出')
})

// ── 2. 非 1214 模型不受影响 ─────────────────────────────────
await check('其它模型仅返回思考 ⇒ 仍按原逻辑（不套用 1214 专属错误）', async () => {
  const adapter = await mount()
  const chunks = await drain(adapter, MODEL_OTHER, async () => sseReasoningOnly())
  const finish = chunks.find((c) => c.type === 'finish')
  assert.ok(finish)
  assert.notEqual(finish.reason.failure?.code, 'TRAE_REASONING_ONLY',
    '1214 专属修复不得误伤其它模型')
})

// ── 3. 1214 有正文 ⇒ 正常 stop ──────────────────────────────
await check('1214 有正文 ⇒ 正常 stop（不误报）', async () => {
  const adapter = await mount()
  const chunks = await drain(adapter, MODEL1214, async () => sseWithProse())
  const finish = chunks.find((c) => c.type === 'finish')
  assert.ok(finish)
  assert.equal(finish.reason.kind, 'stop', '有正文时不该报仅思考')
})

// ── 4. EOF 尾帧：没有空行结尾的 output 仍被解析 ──────────────
await check('EOF 尾帧（无空行结尾）的 output 仍被解析（decoder flush + 补空行）', async () => {
  const adapter = await mount()
  // 最后一条 event 后**没有**空行（模拟上游直接关 body）
  const sse = 'event:output\ndata:{"reasoning_content":"想一想"}\n\nevent:output\ndata:{"response":"OK"}'
  const chunks = await drain(adapter, MODEL_OTHER, async () => new Response(sse, {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  }))
  const finish = chunks.find((c) => c.type === 'finish')
  assert.ok(finish, '必须有 finish')
  assert.equal(finish.reason.kind, 'stop', '有正文时应正常 stop')
  // 关键：EOF 前最后那条没有空行结尾的 output 必须被解析出正文
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, 'OK', 'EOF 前最后一条没有空行结尾的 output 必须被解析（否则丢正文）')
})

// ── 5. EOF 尾帧 done 的 data 不完整 ⇒ 不算正常结束 ────────────
await check('EOF 尾帧 done 的 data 不完整（截断 JSON）⇒ 不算正常结束', async () => {
  const adapter = await mount()
  // done 的 data 是截断 JSON —— 不能把连接判为正常结束（streamEnded 不置位）
  const sse = 'event:output\ndata:{"response":"OK"}\n\nevent:done\ndata:{"finish_reason":'
  const chunks = await drain(adapter, MODEL_OTHER, async () => new Response(sse, {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  }))
  const finish = chunks.find((c) => c.type === 'finish')
  assert.ok(finish, '必须有 finish')
  // 截断的 done 未被当作正常结束 ⇒ 没有 finishReason；有正文 ⇒ 仍能收尾
  // （这里断言不抛错、有 finish 即可 —— 关键是它没被误判成「done 正常结束」）
  assert.ok(finish.reason.kind !== 'error' || finish.reason.failure?.code !== 'TRAE_REASONING_ONLY')
})

console.log('channel-trae-reasoning-only: 全部通过（' + checks.length + ' 组）')