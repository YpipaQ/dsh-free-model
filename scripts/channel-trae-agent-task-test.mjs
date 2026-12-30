/**
 * TRAE 对话传输接线钉子：默认走官方 `create_agent_task`（agent-task），
 * `DSH_TRAE_CHAT_TRANSPORT=legacy` 时回退旧 `llm_utils_chat`。
 *
 *     node scripts/channel-trae-agent-task-test.mjs
 *
 * 只断言**路由到哪个端点 / 请求体非空 / 方法 POST**，不断言加密体内容与上游响应
 * （那是协议层，另有真机冒烟覆盖）。桩 fetch 回 500 让适配器尽快收尾。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-tr-agent-task-'))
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
delete process.env.DSH_TRAE_CHAT_TRANSPORT

const stateDir = path.join(scratch, 'channel-pack')
fs.mkdirSync(stateDir, { recursive: true })

const calls = []
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), method: init?.method, bodyLen: init?.body ? String(init.body).length : 0 })
  return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })
}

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
creds.set('TRAE_ACCOUNT_TEST', { value: JSON.stringify({
  access_token: 'tok-test', refresh_token: 'rt-test', expires_at: '2999-01-01T00:00:00Z',
  uid: '700000001', machine_id: '0123456789abcdef0123456789abcdef',
  device_id: 'abcdef0123456789abcdef0123456789',
}) })
fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({
  accounts: [{ id: 'trae-1', provider: 'trae', nickname: 'trae-1', enabled: true, refreshable: true, createdAt: 1, credentialRef: 'TRAE_ACCOUNT_TEST' }],
  disabledModels: {}, gatewayEnabled: false,
}))

const { apply } = await import('../vendor/channel-pack/pack.js')
apply(ctx, { disableOpencode: true })
await new Promise((r) => setImmediate(r))
const adapter = adapters.get('trae')

async function runOnce() {
  try {
    for await (const _ of adapter.stream({
      provider: 'trae', model: 'deepseek-v4.1-flash',
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
    })) { /* drain */ }
  } catch { /* 500 会在消费期抛错，忽略；只看发出去的请求 */ }
}

let failed = 0
async function step(name, fn) {
  try { await fn(); console.log(`ok  ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.message}`) }
}

function lastChatCall() {
  // 只取 chat 相关请求（排除可能的目录/续期等非对话调用）
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (calls[i].url.includes('/api/agent/v3/create_agent_task') || calls[i].url.includes('/llm_utils_chat') || calls[i].url.includes('/llm_raw_chat')) {
      return calls[i]
    }
  }
  return calls[calls.length - 1]
}

await step('默认 → 走官方 create_agent_task（POST、加密体非空）', async () => {
  calls.length = 0
  delete process.env.DSH_TRAE_CHAT_TRANSPORT
  await runOnce()
  const c = lastChatCall()
  assert.ok(c && c.url.includes('/api/agent/v3/create_agent_task'), `应打 create_agent_task，实为 ${c?.url}`)
  assert.equal(c.method, 'POST')
  assert.ok(c.bodyLen > 0, '加密请求体不应为空')
})

await step('DSH_TRAE_CHAT_TRANSPORT=legacy → 回退旧 llm_utils_chat', async () => {
  calls.length = 0
  process.env.DSH_TRAE_CHAT_TRANSPORT = 'legacy'
  await runOnce()
  const c = lastChatCall()
  assert.ok(c && (c.url.includes('/llm_utils_chat') || c.url.includes('/llm_raw_chat')), `应回退旧端点，实为 ${c?.url}`)
})

delete process.env.DSH_TRAE_CHAT_TRANSPORT

if (failed > 0) { console.error(`\nchannel-trae-agent-task: ${failed} 项失败`); process.exit(1) }
console.log('\nchannel-trae-agent-task: 全部通过')
