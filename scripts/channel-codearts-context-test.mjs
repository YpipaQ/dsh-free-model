/**
 * CodeArts 上下文窗口**必须恒有值**的回归钉子。
 *
 *     node scripts/channel-codearts-context-test.mjs
 *
 * ## 钉住的缺陷
 *
 * `resolveModel` 原先是「静态表查到才下发 `context`」：
 *
 * ```ts
 * const contextWindow = CONTEXT_WINDOWS.get(model)
 * if (contextWindow !== undefined) resolved.context = { contextWindow }
 * ```
 *
 * 于是**表里没有的模型**（实测本机在用的 `deepseek-v4.1-flash-1017` 就带日期
 * 后缀、不在表内）拿到的 `resolved.context` 是 `undefined`。DSH 的
 * `contextPressure` 据此**不下发** `contextWindow`，界面既没有上下文占用条、
 * 也没有「已用 N%」的读数 —— 而其余渠道都正常，用户只会觉得「这个渠道坏了」。
 *
 * ## 为什么这样测
 *
 * 缺陷后半段（界面不显示）在 DSH 内核里，插件侧测不到；能测的是**插件交出去
 * 的那个数**：`resolved.context.contextWindow` 必须是正数。把它抽成纯函数
 * `codeartsContextWindow` 后即可直接钉住，并用**变异**确认钉子有牙
 * （改回「查不到返回 undefined」必须红）。
 *
 * ## 输入 / 输出
 *
 * - 输入：`pack.js` 导出的 `codeartsContextWindow`（纯函数）。
 * - 输出：5 组断言；全过打印 `channel-codearts-context: 全部通过`。
 * - 边界：纯本地、不发网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ca-ctx-'))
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
const ctxOf = pack.codeartsContextWindow
assert.equal(typeof ctxOf, 'function',
  'pack.js 必须导出 codeartsContextWindow')

const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

// ── 1. 核心：带日期后缀的模型必须与基底同窗口 ──────────────────
// `deepseek-v4.1-flash-1017` 是上游独立注册的模型，本机实际在用。
check('带 -1017 后缀的模型必须给出与基底相同的窗口', () => {
  const base = ctxOf('deepseek-v4.1-flash')
  const suffixed = ctxOf('deepseek-v4.1-flash-1017')
  assert.ok(suffixed > 0, `必须为正数，实际 ${suffixed}`)
  assert.equal(suffixed, base,
    '两者窗口一致；不等说明后缀行又漏了，分母会错倍')
  assert.equal(suffixed, 1_048_576)
})

// ── 2. 未知模型必须走兜底，绝不能是 undefined ──────────────────
check('静态表未命中的模型必须走具名兜底', () => {
  const unknown = ctxOf('some-model-that-does-not-exist-2999')
  assert.notEqual(unknown, undefined,
    '返回 undefined 会让界面没有上下文占用条（本条缺陷本体）')
  assert.ok(Number.isFinite(unknown) && unknown > 0,
    `兜底必须是正数有限值，实际 ${unknown}`)
  assert.equal(unknown, 524_288)
})

// ── 3. 每个已登记模型都必须给正数 ──────────────────────────────
check('静态表内所有模型均返回正数窗口', () => {
  const models = [
    'GLM-5.2', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2-sft-harmony',
    'openpangu-2.0-flash', 'openpangu-2.0-pro', 'openpangu-2.1-pro',
    'deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4.1-flash',
    'deepseek-v4.1-flash-1017', 'kimi-k3',
  ]
  for (const m of models) {
    const w = ctxOf(m)
    assert.ok(Number.isFinite(w) && w > 0, `${m} 的窗口必须为正数，实际 ${w}`)
  }
})

// ── 4. deepseek-v4.1-flash 的口径必须是 IDE 权威值，不是 1_000_000 ──
check('deepseek-v4.1-flash 用权威值 1_048_576（非 1_000_000）', () => {
  assert.equal(ctxOf('deepseek-v4.1-flash'), 1_048_576,
    '旧值 1_000_000 是估算，IDE 下发的 limit.context 是 1_048_576')
})

// ── 5. 大小写敏感：GLM-5.2 与 glm-5.2 是不同条目 ────────────────
// 上游目录用原始 model_id 当键，大小写不做归一；这里钉住「不悄悄归一」，
// 否则将来有人加 toLowerCase 会让 202_752 与 1_048_576 两档串味。
check('查表不做大小写归一（GLM-5.2 与 glm-5.2 分属不同条目）', () => {
  assert.equal(ctxOf('GLM-5.2'), 202_752)
  assert.equal(ctxOf('glm-5.2'), 524_288,
    'glm-5.2 未登记，必须落兜底而不是被归一到 GLM-5.2')
})

console.log('channel-codearts-context: 全部通过（' + checks.length + ' 组）')
