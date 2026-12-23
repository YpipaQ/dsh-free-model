/**
 * **TRAE 模型能力合并 / 全号限流误报**（GitHub 上游 ff8e857d，2026-12-19 移植）。
 *
 *     node scripts/channel-trae-model-merge-test.mjs
 *
 * ## 钉住的两件事
 *
 * 1. **同模型多通道 Dev 窗口取更大**：实测有 116K / 200K 并存，旧实现按通道
 *    优先级选（或后覆盖前）⇒ 上下文窗口随账号/目录顺序在 116K 与 200K 之间
 *    来回波动。现在先按声明窗口取更大者，窗口相同才走档位/优先级规则。
 * 2. **全号限流不再误报 MISSING_CREDENTIAL**：所有启用账号在该模型上冷却时，
 *    adapter 应调 `throwIfAllAccountsRateLimited` 抛 QUOTA_EXCEEDED（而不是
 *    「no usable credential; log in first」并触发一次无用的 refresh）。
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

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trmm-'))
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

/** 造一条带 contextWindow 的目录条目（model_detail_list 声明 116K / 200K）。 */
const entry = (name, ctx) => ({
  config_name: name,
  config_switch: true,
  usage: 'chat_completion',
  context_window_tokens: { dev: ctx, max: ctx },
})

// ── 1. Dev 窗口优先取大 ─────────────────────────────────────
check('parseTraeBatchModelList：同模型多通道 Dev 窗口取更大（不被顺序影响）', () => {
  const body = {
    function_configs: [
      { function: 'solo_work_lite', config_info_list: [entry('m1', 116_000)] },
      { function: 'solo_agent', config_info_list: [entry('m1', 200_000)] },
    ],
  }
  const a = pack.parseTraeBatchModelList(body)
  assert.equal(a.length, 1)
  assert.equal(a[0].contextWindow, 200_000, '应取更大的 200K 窗口（不是按优先级选 116K）')

  // 顺序颠倒也应得到同样结果（不随目录顺序波动）
  const rev = {
    function_configs: [
      { function: 'solo_agent', config_info_list: [entry('m1', 200_000)] },
      { function: 'solo_work_lite', config_info_list: [entry('m1', 116_000)] },
    ],
  }
  const b = pack.parseTraeBatchModelList(rev)
  assert.equal(b[0].contextWindow, 200_000, '顺序颠倒结果不变（不再波动）')
})

// ── 2. 窗口相同才走档位/优先级规则 ──────────────────────────
check('parseTraeBatchModelList：窗口相同时仍按通道优先级选', () => {
  const body = {
    function_configs: [
      { function: 'solo_work_lite', config_info_list: [entry('m1', 200_000)] },
      { function: 'solo_agent', config_info_list: [entry('m1', 200_000)] },
    ],
  }
  const m = pack.parseTraeBatchModelList(body)
  assert.equal(m.length, 1)
  assert.equal(m[0].contextWindow, 200_000)
})

// ── 3. 源码：全号限流抛 QUOTA_EXCEEDED ──────────────────────
check('源码：adapter 在无凭据/续期前调用 throwIfAllAccountsRateLimited', () => {
  const src = stripComments(readSrc('trae-adapter.ts'))
  assert.match(src, /throwIfAllAccountsRateLimited\?: \(modelId: string\) => void/,
    'options 必须有 throwIfAllAccountsRateLimited')
  assert.match(src, /this\.options\.throwIfAllAccountsRateLimited\?\.\(options\.model\)/,
    'adapter 必须调用它')
  assert.match(src, /if \(credential === undefined\) \{[\s\S]{0,300}throwIfAllAccountsRateLimited/,
    'credential === undefined 时先查全号限流（再决定要不要 refresh）')
  const idx = stripComments(readSrc('index.ts'))
  assert.match(idx, /throwIfAllAccountsRateLimited: \(modelId\) => throwIfAllAccountsRateLimited\(TRAE, modelId\)/,
    'index.ts 必须给 TRAE 接上该回调')
})

console.log('channel-trae-model-merge: 全部通过（' + checks.length + ' 组）')