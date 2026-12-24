/**
 * Buddy / WorkBuddy 模型名单以**服务器返回的目录**为准：远端已下架的模型必须淘汰。
 *
 *     node scripts/channel-buddy-model-evict-test.mjs
 *
 * ## 钉住的缺陷
 *
 * `reconcileWithFallback` 是**白名单式重建**：兜底表（`product.fallbackModels`）
 * 里有、远端目录没返回的条目会被原样补回。兜底表是编译期快照，上游下架模型后
 * 它不会跟着变 ⇒「有些模型没了但后台还显示着名单」，点开必然 404。
 *
 * 修正：远端目录**完整**（scoped + `/v3/config` 都成功）时，以服务器返回的
 * 模型名册为准 —— 兜底表里有、远端不再返回的条目必须从名单里去掉；残缺目录
 * 才保留兜底表补位，避免把「只是没拉到」误判成下架。
 *
 * ## 怎么测
 *
 * 真挂载 `pack.js`（真实 `apply()`），用桩 fetch 让两个端点的替身返回
 * **只含一个模型**的目录：
 * 1. 先让 `/v3/config` 失败（残缺）⇒ 兜底表仍生效，模型列表含兜底条目；
 * 2. 再恢复成功并 `refreshCatalog()` ⇒ 完整 ⇒ 兜底表里远端不再返回的模型
 *    被淘汰（`listModels` / `listAllModels` 都不再出现）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-buddy-evict-'))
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
process.env.QODER_MACHINE_TOKEN_PATH = path.join(scratch, 'machine-token.json')
process.env.QODER_RUNTIME_INFO = path.join(scratch, 'missing-runtime-info.exe')

const buddyCredential = JSON.stringify({ access_token: 'fixture-token', refresh_token: 'fixture-refresh' })
const adapters = new Map()
const services = {
  profileContext: { home: scratch },
  credentials: {
    resolve: async (ref) => (ref === 'BUDDY_ACCOUNT_ONE' || ref === 'WORKBUDDY_ACCOUNT_ONE'
      ? { value: buddyCredential } : undefined),
    describe: async () => undefined,
    set: async () => {},
    unset: async () => {},
  },
  llm: {
    registerAdapter(providers, adapter) { for (const provider of providers) adapters.set(provider, adapter) },
    listProviders: () => [...adapters.keys()].map((id) => ({ id })),
  },
  connection: { fetch: { register() {} } },
}
const ctx = {
  ...services,
  logger: { info() {}, warn() {}, error() {} },
  get: (name) => services[name],
  provide(name, service) { services[name] = service; this[name] = service },
  effect(callback) { const cleanup = callback(); if (typeof cleanup === 'function') cleanup() },
  inject(names, callback) { if (names.every((name) => services[name] !== undefined)) callback(this) },
  emit() {},
}
fs.mkdirSync(path.join(scratch, 'channel-pack'))
fs.writeFileSync(path.join(scratch, 'channel-pack/state.json'), JSON.stringify({
  accounts: [
    {
      id: 'buddy-one', provider: 'buddy', nickname: 'Buddy fixture',
      credentialRef: 'BUDDY_ACCOUNT_ONE', enabled: true, refreshable: true, createdAt: 1,
    },
    {
      id: 'wb-one', provider: 'workbuddy', nickname: 'WorkBuddy fixture',
      credentialRef: 'WORKBUDDY_ACCOUNT_ONE', enabled: true, refreshable: true, createdAt: 2,
    },
  ],
  disabledModels: {},
}))

/** 远端目录替身：两个端点都只返回 `hy4-preview`（兜底表里的其它模型「已下架」）。 */
const configOk = { value: false }
const model = (id) => ({ id, name: id, maxInputTokens: 200_000, supportsImages: true, creditsRate: 'x0' })
globalThis.fetch = async (input) => {
  const url = String(input)
  if (url.includes('/console/enterprises/')) {
    return new Response(JSON.stringify({
      data: { models: [model('hy4-preview')], agents: [{ name: 'cli', models: ['hy4-preview'] }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.includes('/v3/config')) {
    if (!configOk.value) return new Response('boom', { status: 500 })
    return new Response(JSON.stringify({
      data: { models: [model('hy4-preview')], agents: [{ name: 'craft', models: ['hy4-preview'] }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { 'content-type': 'application/json' } })
}

// 可控时钟：gate 在构造时捕获 `Date.now`，故必须在 apply 之前替换。
let clock = Date.now()
Date.now = () => clock
const { apply } = await import('../vendor/channel-pack/pack.js')
apply(ctx, { disableOpencode: true })
await new Promise((resolve) => setImmediate(resolve))

const buddy = adapters.get('buddy')
assert.ok(buddy, 'buddy adapter must be registered')

// ── 1. 残缺目录（/v3/config 失败）：兜底表仍生效，不误删 ──────
const incomplete = await buddy.listModels('buddy')
const incIds = incomplete.map((m) => m.id)
assert.ok(incIds.includes('hy4-preview'), `已拿到的模型必须在（实得: ${incIds.join(',')}）`)
assert.ok(incIds.includes('deepseek-v4-pro'),
  `残缺目录必须保留兜底表补位（实得: ${incIds.join(',')}）`)

// ── 2. 完整目录：服务器名单为准，远端已不返回的兜底模型必须淘汰 ──
configOk.value = true
clock += 31_000 // 越过失败冷却窗口
await buddy.refreshCatalog()
const listed = await buddy.listModels('buddy')
const ids = listed.map((m) => m.id)
assert.ok(ids.includes('hy4-preview'), `服务器返回的模型必须在（实得: ${ids.join(',')}）`)
assert.ok(!ids.includes('deepseek-v4-pro'),
  `兜底表里有但远端已不返回的模型必须淘汰（实得: ${ids.join(',')}）`)
assert.ok(!ids.includes('glm-5.3'),
  `兜底表里有但远端已不返回的模型必须淘汰（实得: ${ids.join(',')}）`)
const allIds = buddy.listAllModels().map((m) => m.id)
assert.ok(!allIds.includes('deepseek-v4-pro'),
  'listAllModels（设置页全量）也必须淘汰已下架兜底条目')

// ── 3. WorkBuddy 同款：共用 BuddyAdapter，同样按服务器名单淘汰 ──
const workbuddy = adapters.get('workbuddy')
assert.ok(workbuddy, 'workbuddy adapter must be registered')
const wbIds = (await workbuddy.listModels('workbuddy')).map((m) => m.id)
assert.ok(wbIds.includes('hy4-preview'), `WorkBuddy 应保留服务器返回的模型（实得: ${wbIds.join(',')}）`)
assert.ok(!wbIds.includes('gpt-5.6-sol'),
  `WorkBuddy 兜底表里有但远端已不返回的模型必须淘汰（实得: ${wbIds.join(',')}）`)

fs.rmSync(scratch, { recursive: true, force: true })
console.log('channel-buddy-model-evict: 全部通过')