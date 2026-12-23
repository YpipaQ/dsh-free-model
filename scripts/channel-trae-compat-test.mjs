/**
 * **TRAE 兼容性与签到认证拒绝**（GitHub 上游 3134e98c + bcbdfeae，2026-12-22 移植）。
 *
 *     node scripts/channel-trae-compat-test.mjs
 *
 * ## 钉住的三件事
 *
 * 1. **续期响应兼容裸结果**：`parseTraeExchangeResponse` 同时接受
 *    `{ Result: {...} }`、`{ result: {...} }` 与**裸对象** `{ Token, RefreshToken }`。
 * 2. **目录兼容 `data` 信封**：`parseTraeBatchModelList` 同时接受裸
 *    `function_configs` 与 `{ data: { function_configs } }`。
 * 3. **签到认证拒绝分类**：`classifyTraeCheckinError` 对
 *    `httpStatus >= 200 && (code === 1001 || message 含 'not able to authenticate you')`
 *    返回 `Identity`（60s 冷却）。
 * 4. **403 业务拒绝不误刷新**（源码级）：403 + hard-plan/quota/identity 不触发
 *    凭据续期（续期不解除业务拒绝）。
 *
 * ## 边界
 *
 * 纯本地、不发网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trcompat-'))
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
const srcDir = new URL('../vendor/channel-pack/src/', import.meta.url)
const readSrc = (name) => fs.readFileSync(new URL(name, srcDir), 'utf8')
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

// ── 1. 续期响应兼容裸结果 ────────────────────────────────────
check('parseTraeExchangeResponse：Result / result / 裸对象 都认', () => {
  const inner = { Token: 'tok-a', RefreshToken: 'rt-a' }
  assert.equal(pack.parseTraeExchangeResponse({ Result: inner })?.accessToken, 'tok-a')
  assert.equal(pack.parseTraeExchangeResponse({ result: inner })?.accessToken, 'tok-a')
  assert.equal(pack.parseTraeExchangeResponse(inner)?.accessToken, 'tok-a', '裸对象也要认')
  assert.equal(pack.parseTraeExchangeResponse({}), undefined)
})

// ── 2. 目录兼容 data 信封 ────────────────────────────────────
check('parseTraeBatchModelList：裸 function_configs 与 data 信封都认', () => {
  const cfg = {
    function: 'solo_work_lite',
    config_info_list: [{
      config_name: 'm1', config_switch: true, usage: 'chat_completion',
      context_window_tokens: { dev: 200_000 },
    }],
  }
  const bare = pack.parseTraeBatchModelList({ function_configs: [cfg] })
  assert.equal(bare.length, 1)
  const enveloped = pack.parseTraeBatchModelList({ data: { function_configs: [cfg] } })
  assert.equal(enveloped.length, 1, 'data 信封也要认')
  assert.equal(enveloped[0].id, 'm1')
})

// ── 3. 签到认证拒绝分类 ──────────────────────────────────────
check('classifyTraeCheckinError：1001 或认证拒绝原文 ⇒ Identity（60s）', () => {
  assert.equal(pack.classifyTraeCheckinError(200, 1001).type, 'Identity')
  assert.equal(pack.classifyTraeCheckinError(200, 1001).cooldownSecs, 60)
  const byMsg = pack.classifyTraeCheckinError(200, 0, 'We are not able to authenticate you')
  assert.equal(byMsg.type, 'Identity', 'message 含 not able to authenticate you 也归 Identity')
  // 原有分类不变
  assert.equal(pack.classifyTraeCheckinError(200, 1005).type, 'PlanLimit')
  assert.equal(pack.classifyTraeCheckinError(401, undefined).type, 'SessionDead')
  assert.equal(pack.classifyTraeCheckinError(429, undefined).type, 'SoftRate')
})

// ── 4. 403 业务拒绝不误刷新（源码级）────────────────────────
check('源码：403 的 hard-plan/quota/identity 不触发凭据续期', () => {
  const src = stripComments(readSrc('trae-adapter.ts'))
  assert.match(src, /firstKind !== 'hard-plan' && firstKind !== 'quota-exceeded' && firstKind !== 'identity'/,
    '403 业务拒绝必须被排除在刷新条件之外')
  assert.match(src, /const text = firstErrorText \?\? await response\.text\(\)\.catch\(\(\) => ''\)/,
    '已读的响应体必须复用（不能丢）')
})

console.log('channel-trae-compat: 全部通过（' + checks.length + ' 组）')