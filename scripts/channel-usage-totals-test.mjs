/**
 * **usage 统计口径**（上游 gitee `553436c1` + `b5449be9`，2026-12-22/23 移植）。
 *
 *     node scripts/channel-usage-totals-test.mjs
 *
 * ## 钉住的两件事
 *
 * 1. **`inputTokens` 必须扣掉 `cacheWriteTokens`**：上游 `prompt_tokens` 是
 *    含缓存的**总输入**，`prompt_tokens_details` 是它的 breakdown
 *    （`cached_tokens` + `cache_write_tokens`）。旧实现只减 `cached_tokens`，
 *    cache write 被重复算进 input ⇒ 输入量偏高、命中率失真。
 * 2. **`totalTokens` 必须覆盖互斥的 input/cache/output 总和**：DSH 的
 *    `TokenUsage.totalTokens` 是「总调用量」，上游要求按
 *    `input + output + cacheRead + cacheWrite` 给出。
 *
 * ## 覆盖范围
 *
 * - `buddy` / `codearts(llm-adapter)` / `lobsterai` / `openai-compat`：
 *   input 扣 cacheWrite + totalTokens（源码级断言）；
 * - `minimax`：usage yield 带 totalTokens；
 * - `trae`：`traeUsageFromTokenUsage` 纯函数断言（input 扣 cacheWrite、
 *   totalTokens 正确）；
 * - `minimax` 的 `readMinimaxUsage` 是 Anthropic 口径（`input_tokens` 不含缓存）
 *   ⇒ 不改 input，只补 totalTokens（源码级断言）。
 *
 * ## 边界
 *
 * 纯本地、不发网络；用合成数据。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-usage-'))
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

// ── 1. TRAE 纯函数：input 扣 cacheWrite + totalTokens ─────────
check('traeUsageFromTokenUsage：input 扣 cacheWrite、totalTokens 为互斥总和', () => {
  const u = pack.traeUsageFromTokenUsage({
    prompt_tokens: 5000,
    completion_tokens: 5,
    cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 2000,
  })
  assert.equal(u.inputTokens, 2000, '未命中 = 5000 - 1000(cacheRead) - 2000(cacheWrite)')
  assert.equal(u.cacheReadTokens, 1000)
  assert.equal(u.cacheWriteTokens, 2000)
  assert.equal(u.outputTokens, 5)
  assert.equal(u.totalTokens, 5005, 'total = input 2000 + output 5 + cacheRead 1000 + cacheWrite 2000')
})

check('traeUsageFromTokenUsage：无缓存时 total = input + output', () => {
  const u = pack.traeUsageFromTokenUsage({ prompt_tokens: 100, completion_tokens: 10 })
  assert.equal(u.inputTokens, 100)
  assert.equal(u.totalTokens, 110)
})

// ── 2. 4 个适配器源码：input 必须减 cacheWrite，并带 totalTokens ──
check('buddy / codearts / lobsterai / openai-compat：input 减 cacheWrite 且带 totalTokens', () => {
  for (const file of ['buddy-adapter.ts', 'llm-adapter.ts', 'lobsterai-adapter.ts', 'openai-compat.ts']) {
    const src = stripComments(readSrc(file))
    assert.match(src, /const inputTokens = Math\.max\(0, promptTokens - cachedTokens - \(cacheWriteTokens \?\? 0\)\)/,
      `${file}: inputTokens 必须扣掉 cacheWriteTokens`)
    assert.match(src, /totalTokens: inputTokens \+ outputTokens \+ cachedTokens \+ \(cacheWriteTokens \?\? 0\)/,
      `${file}: 必须给出 totalTokens（互斥总和）`)
    assert.match(src, /readCacheTokenCount\(/, `${file}: 缓存计数必须走 readCacheTokenCount（三态口径）`)
  }
})

// ── 3. minimax：usage yield 带 totalTokens ────────────────────
check('minimax：usage 帧带 totalTokens（input + output + cacheRead + cacheWrite）', () => {
  const src = stripComments(readSrc('minimax-messages.ts'))
  assert.match(src, /totalTokens: usage\.inputTokens \+ usage\.outputTokens/,
    'minimax usage 必须带 totalTokens')
  assert.match(src, /\+ \(usage\.cacheReadTokens \?\? 0\) \+ \(usage\.cacheWriteTokens \?\? 0\)/,
    'totalTokens 要含 cacheRead + cacheWrite')
})

// ── 4. minimax readMinimaxUsage 不改 input（Anthropic 口径）─────
check('readMinimaxUsage：Anthropic 口径（input 不含缓存）保持原样', () => {
  const u = pack.readMinimaxUsage({
    input_tokens: 5000, output_tokens: 5,
    cache_read_input_tokens: 1000, cache_creation_input_tokens: 2000,
  })
  assert.equal(u.inputTokens, 5000, 'Anthropic input_tokens 不含缓存，不扣')
  assert.equal(u.cacheReadTokens, 1000)
  assert.equal(u.cacheWriteTokens, 2000)
})

console.log('channel-usage-totals: 全部通过（' + checks.length + ' 组）')