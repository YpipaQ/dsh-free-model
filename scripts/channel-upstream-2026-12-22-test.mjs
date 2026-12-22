/**
 * 本轮**照搬上游**的两个实质修复的钉子。
 *
 *     node scripts/channel-upstream-2026-12-22-test.mjs
 *
 * ## 钉住的两件事
 *
 * ### ① 豆包 `need_deep_think` 必须是上游 `item_id`
 *
 * 旧实现只在**指定了思考强度**时才设 `3` / `10001`，否则发 `0`。
 * 上游不认 `0` ⇒ 回落到**默认模型**：用户选了 A，实际按 B 计费/回答。
 * 修法：`remote.itemId ?? 保守回落`（`doubao-upstream.ts` 解析 `item_id`，
 * 只有候选里**唯一**该值时才采信）。
 *
 * ### ② CodeArts 业务码必须认数字字符串，且活动端点必须要求信封
 *
 * 旧实现 `typeof code === 'number'` ⇒ 字符串码（`"40302"`）被当成「无 code」
 * ⇒ 走裸对象分支**返回成功** ⇒ 「确认失败/异常业务码」被误报成**领取成功**。
 * 修法：数字字符串按同一套码表处理；活动/领取/确认端点要求合法信封，
 * 只有账户查询（裸对象端点）允许无 code。
 *
 * ## 为什么测源码文本 + 纯函数复刻
 *
 * 两处都是内部分支，离线桩里没有真实上游响应；能够客观验的是
 * ①「解析函数对给定输入产出什么」②「源码里判据是否还在」。前者复刻算法，
 * 后者锁住语义不被改回去。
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

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-up22-'))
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

const srcDir = new URL('../vendor/channel-pack/src/', import.meta.url)
const readSrc = (name) => fs.readFileSync(new URL(name, srcDir), 'utf8')
const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

// ── ① 豆包：item_id 解析与回落 ────────────────────────────────
check('豆包源码：itemId 从 item_id 解析，且只有唯一值才采信', () => {
  const src = readSrc('doubao-upstream.ts')
  assert.match(src, /readonly itemId\?: number/, 'DoubaoRemoteModel 必须有 itemId')
  assert.match(src, /record\.item_id/, '必须从 item_id 解析')
  assert.match(src, /Number\.isSafeInteger\(Number\(rawItemId\)\)/,
    '必须做安全整数校验（否则巨大编号被截断成错误模型）')
  // 唯一性判据
  assert.match(src, /const itemIds = new Set\(/, '必须用集合判断唯一性')
  assert.match(src, /itemIds\.size === 1 \? \[\.\.\.itemIds\]\[0\] : undefined/,
    '多个候选声明不同 itemId 时必须当未声明（不瞎选）')
})

check('豆包源码：need_deep_think 用 itemId 优先，不再「只在指定强度时才设」', () => {
  const src = readSrc('doubao-adapter.ts')
  assert.match(src, /const needDeepThink = remote\.itemId \?\? fallbackItemId/,
    '必须 itemId 优先（旧实现未指定强度时发 0 ⇒ 上游回落默认模型）')
  assert.match(src, /const fallbackItemId = isTask/,
    '回落必须按模式分档')
  // 旧缺陷形态不得回潮：只在 reasoningEffort 分支里赋值
  assert.ok(!/needDeepThink = isTask \? 10001 : 3/.test(src),
    '不得回到「只在指定思考强度时才设 needDeepThink」的旧形态')
})

check('豆包 itemId 采信逻辑复刻：唯一才采信、多值/缺失都不猜', () => {
  const pick = (rows) => {
    const ids = new Set(rows.flatMap((r) => (r.itemId === undefined ? [] : [r.itemId])))
    return ids.size === 1 ? [...ids][0] : undefined
  }
  assert.equal(pick([{ itemId: 7 }, { itemId: 7 }]), 7, '多个候选给出同一值 ⇒ 可采信')
  assert.equal(pick([{ itemId: 7 }, { itemId: 9 }]), undefined, '冲突 ⇒ 不猜')
  assert.equal(pick([{ itemId: 7 }, {}]), 7, '其余未声明 ⇒ 唯一值仍可采信')
  assert.equal(pick([{}, {}]), undefined, '都没声明 ⇒ 未声明')
})

// ── ② CodeArts：业务码与信封 ─────────────────────────────────
check('CodeArts 源码：业务码认数字字符串，非法码不得退化成成功', () => {
  const src = readSrc('codearts-credits.ts')
  assert.match(src, /typeof rawCode === 'string' && \/\^-\?\\d\+\$\/\.test/, '必须识别数字字符串码')
  assert.match(src, /if \(numeric === undefined\)/, '非法业务码必须走失败分支')
  assert.match(src, /requireEnvelope/, '必须按端点区分是否要求信封')
})

check('CodeArts 源码：活动/领取/确认必须要求信封，只有账户查询放宽', () => {
  const src = readSrc('codearts-credits.ts')
  // 账户查询（裸对象端点）显式传 false
  const accountCall = src.match(/CODEARTS_PACKAGE_INFO_PATH[\s\S]{0,300}?signedSnapRequest\([^)]*\)/)
  assert.ok(accountCall !== null, '找不到账户查询调用')
  assert.match(accountCall[0], /,\s*false\s*\)/, '账户查询必须传 requireEnvelope=false（裸对象端点）')
  /**
   * 领取不得传 false。
   * ⚠️ 抓取窗口必须覆盖到调用结尾的 `)`（可能跨多行、带 `false`），
   * 否则窗口太短会变成「找不到」而非「内容不对」——变异验证时踩到过。
   */
  /**
   * ⚠️ 必须定位到**调用点**而非常量定义行（`export const CODEARTS_OPS_CLAIM_PATH`）：
   * 抓定义行会让窗口里根本没有 `fetcher`，变异永远不会红 —— 变异验证时踩到过。
   */
  // 取**最后一次**出现（定义在最前、调用在后），不依赖反引号。
  const claimStart = src.lastIndexOf('CODEARTS_OPS_CLAIM_PATH')
  assert.ok(claimStart > 0, '找不到领取调用点')
  assert.ok(!/export const/.test(src.slice(Math.max(0, claimStart - 30), claimStart)),
    '定位到的必须是调用点而非常量定义行')
  const claimWindow = src.slice(claimStart, claimStart + 600)
  assert.ok(!/fetcher,\s*false\s*,?\s*\)/.test(claimWindow),
    '领取端点不得放宽信封要求（否则误报领取成功）')
})

check('CodeArts 信封判定复刻：字符串码/非法码/缺信封', () => {
  /** 复刻 `unwrapSnapEnvelope` 的关键分支（与源码同构）。 */
  const unwrap = (raw, requireEnvelope) => {
    if (Object.hasOwn(raw, 'code')) {
      const rawCode = raw.code
      const numeric = typeof rawCode === 'number'
        ? rawCode
        : typeof rawCode === 'string' && /^-?\d+$/.test(rawCode.trim()) ? Number(rawCode.trim()) : undefined
      if (numeric === undefined) return { ok: false }
      if (numeric !== 0) return { ok: false, code: numeric }
      const data = raw.data
      if (typeof data === 'object' && data !== null && !Array.isArray(data)) return { ok: true }
      return requireEnvelope ? { ok: false } : { ok: true }
    }
    return requireEnvelope ? { ok: false } : { ok: true }
  }
  assert.equal(unwrap({ code: 0, data: {} }, true).ok, true, '数字 0 + data ⇒ 成功')
  assert.equal(unwrap({ code: '0', data: {} }, true).ok, true, '字符串 "0" 也是成功（旧实现会走裸对象分支）')
  assert.equal(unwrap({ code: '40302' }, true).ok, false, '字符串失败码必须判失败（旧实现误判成功）')
  assert.equal(unwrap({ code: 'abc' }, true).ok, false, '非法码不得当成功')
  assert.equal(unwrap({ code: null }, true).ok, false, 'null 码不得当成功')
  assert.equal(unwrap({ some: 'bare' }, true).ok, false, '活动端点缺信封 ⇒ 失败')
  assert.equal(unwrap({ some: 'bare' }, false).ok, true, '账户查询允许裸对象')
  assert.equal(unwrap({ code: 0 }, true).ok, false, '成功码但缺 data ⇒ 活动端点失败')
})

console.log('channel-upstream-2026-12-22: 全部通过（' + checks.length + ' 组）')