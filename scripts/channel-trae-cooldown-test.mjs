/**
 * TRAE 限流冷却必须**按错误类别分档**的回归钉子。
 *
 *     node scripts/channel-trae-cooldown-test.mjs
 *
 * ## 钉住的缺陷
 *
 * 两处轮换点原先一律用 `TRAE_RATE_LIMIT_FALLBACK_MS`（**1 小时**）兜底，
 * 但各错误类别的「自然恢复周期」差好几个量级：
 *
 * | 流内码 | 类别 | 真实恢复周期 | 旧实现冷却 |
 * |---|---|---|---|
 * | **4011** | `soft-rate`（频率超限）| **分钟级** | **1 小时** ← 净损失 |
 * | 4008 | `quota-exceeded`（日配额耗尽）| 一天（签到积分）| 1 小时 ← 仍在耗尽 |
 * | 1005 | `hard-plan`（权益不足）| 长冷却 | 1 小时 |
 *
 * 单账号池上，一次瞬时的 4011 会让该模型**整整一小时不可用**，而实际上 60 秒
 * 后就该恢复 —— 这正是「TRAE 好像有点问题」的可见形态。
 *
 * 另外哨兵错误原先只带字符串 message，外层无法按类别取值 ⇒ 必须把**结构化码**
 * 带在 `cause` 上，再走同一张码表重分类（不能反解析文案：流内 `message`
 * 可能是空串，文案表判 `hard-plan` 还要求 `plan` 关键词）。
 *
 * ## 输入 / 输出
 *
 * - 输入：`pack.js` 导出的 `traeCooldownFor`、`classifyTraeStreamCode`、
 *   `isRotatableTraeStreamCode`、`TraeStreamErrorCause`；以及 trae-adapter 源码。
 * - 输出：5 组断言；全过打印 `channel-trae-cooldown: 全部通过`。
 * - 边界：纯本地、不发网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-traecd-'))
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
const checks = []
const check = (name, fn) => { fn(); checks.push(name) }
const readSrc = (rel) => fs.readFileSync(new URL(`../vendor/channel-pack/src/${rel}`, import.meta.url), 'utf8')
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

// ── 1. 核心：4011 的频率超限只能凉 60 秒 ──────────────────────
check('4011（频率超限）冷却必须是 60 秒，不是 1 小时', () => {
  const kind = pack.classifyTraeStreamCode(4011)
  assert.equal(kind, 'soft-rate', '4011 必须归 soft-rate')
  const ms = pack.traeCooldownFor(kind)
  assert.equal(ms, 60_000,
    `频率超限是分钟级恢复；冷却 ${ms} ms 会让账号白白损失可用容量`)
})

// ── 2. 日配额耗尽必须凉满一天（否则额度仍耗尽时被反复重试）──────
check('4008（日配额耗尽）冷却必须覆盖到次日签到', () => {
  assert.equal(pack.classifyTraeStreamCode(4008), 'quota-exceeded')
  assert.equal(pack.traeCooldownFor('quota-exceeded'), 24 * 3_600_000,
    '积分来自每日签到，1 小时冷却会在额度仍耗尽时反复重试')
  // 权益不足 12h
  assert.equal(pack.classifyTraeStreamCode(1005), 'hard-plan')
  assert.equal(pack.traeCooldownFor('hard-plan'), 12 * 3_600_000)
})

// ── 3. 三档必须彼此不同，不能退化成同一个数 ────────────────────
check('三档冷却必须互不相同（退化成同值说明又回到一律兜底）', () => {
  const a = pack.traeCooldownFor('soft-rate')
  const b = pack.traeCooldownFor('hard-plan')
  const c = pack.traeCooldownFor('quota-exceeded')
  assert.ok(a < b && b < c, `档位必须单调：soft=${a} < hard=${b} < quota=${c}`)
  assert.equal(new Set([a, b, c]).size, 3, '三档不得相同')
})

// ── 4. 表外码不换号 + 未知类别回落 1 小时 ──────────────────────
check('表外码不换号，未知类别回落 1 小时', () => {
  // 4001（模型不可调用）/ 4006（体积超限）刻意不在表内：换号无意义
  for (const code of [4001, 4006, 9999]) {
    assert.equal(pack.classifyTraeStreamCode(code), undefined, `${code} 不应在表内`)
    assert.equal(pack.isRotatableTraeStreamCode(code), false, `${code} 不值得换号`)
  }
  assert.equal(pack.traeCooldownFor(undefined), 3_600_000, '未知类别保守回落 1 小时')
})

// ── 5. 接线形态：两处冷却都必须按类别取，且错误要带 code ────────
check('两处冷却点必须按类别取值，且流内错误必须带结构化码', () => {
  const src = stripComments(readSrc('trae-adapter.ts'))
  /**
   * ⚠️ 直接数「`Date.now() + traeCooldownFor(` 的出现次数」而不是解析调用块：
   * 第一版用 `[^\n,)]+` 抓第三参，碰到 `Date.now()` 的括号就截断，断言永远失败
   * （测试自己先挂了，跟被测代码无关）。
   */
  const marked = src.match(/Date\.now\(\) \+ traeCooldownFor\(/g) ?? []
  assert.ok(marked.length >= 2,
    `两处限流标记都必须按类别取冷却，实际找到 ${marked.length} 处`)
  /**
   * ⚠️ 冷却有**两个**合法落点（2026-12-22 起）：
   *  1. `updateModelRateLimit(...)` —— 普通限流（4011/4008）；
   *  2. `modelAccess.reject(...)`   —— 1005 的**会员拒绝**（不是限流，不能污染冷却表）。
   * 两者都必须按类别取冷却，且总配对数必须等于 `traeCooldownFor` 的使用次数。
   */
  const rateLimitSink = src.match(/updateModelRateLimit\(/g) ?? []
  const membershipSink = src.match(/modelAccess\.reject\(/g) ?? []
  const total = rateLimitSink.length + membershipSink.length
  assert.equal(marked.length, total,
    `每个冷却落点都应配一个按类别冷却（标记 ${marked.length} / 落点 ${total}`
    + ` = updateModelRateLimit ${rateLimitSink.length} + modelAccess.reject ${membershipSink.length}）`)
  // 一律 1 小时的常量不得再出现（它是本次缺陷的本体）
  assert.ok(!/TRAE_RATE_LIMIT_FALLBACK_MS/.test(src),
    '不得再有一律 1 小时的兜底常量（冷却全靠 traeCooldownFor）')
  // 流内哨兵必须携带 cause，否则外层拿不到码、只能反解析文案
  assert.match(src, /new TraeStreamErrorCause\(ev\.errorCode\)/,
    '流内错误必须把结构化码带在 cause 上')
  assert.match(src, /instanceof TraeStreamErrorCause/,
    '外层必须从 cause 取回码再分类')
  // 换号判据必须委托共享码表，不得在适配器里写第二份字面量
  assert.match(src, /return isRotatableTraeStreamCode\(code\)/,
    'isRotatableStreamError 必须委托共享码表，不能写第二份字面量判据')
})

console.log('channel-trae-cooldown: 全部通过（' + checks.length + ' 组）')