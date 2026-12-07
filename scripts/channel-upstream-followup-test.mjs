/**
 * 上游四条缺口的回归钉子（本 fork 2026-12-07 移植）。
 *
 *     node scripts/channel-upstream-followup-test.mjs
 *
 * ## 钉住什么
 *
 * | # | 来源 | 缺陷 |
 * |---|---|---|
 * | ① | `06741784` | minimax 余额 `page_size=1000` **被上游 400 拒** |
 * | ② | `8058b067` | trae 请求体缺 `session_id` ⇒ 促销模型恒 `2001` |
 * | ③ | `8058b067` | trae `tools.parameters` 根级非 object ⇒ 恒 `4027` |
 * | ④ | `ba4299f7` | codearts DPoP `iat` 取本机时钟 ⇒ 偏快即 `STS5.1804` |
 * | ⑤ | `7ef8ef56` | buddy `refreshAll` 的 `refreshable` 单向门 |
 *
 * ①④⑤ 的行为在离线桩里造不出来（要真网络 / 真时钟 / 真账号池），故用**源码级**
 * 断言钉住形态；②③ 是纯函数，直接测行为。
 *
 * ## 输入 / 输出
 *
 * - 输入：`pack.js` 导出的 `transformToSOLOBody`、`signDpopJws`、`generateDpopKeyPair`；
 *   以及 `minimax-credits.ts` / `buddy-auth.ts` 的源码文本。
 * - 输出：6 组断言；全过打印 `channel-upstream-followup: 全部通过`。
 * - 边界：纯本地、不发网络、不花额度。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-up4-'))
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

/**
 * 剥掉注释后的源码。
 *
 * ⚠️ **必须剥**：这几条的注释里**刻意**写着旧实现长什么样（「旧实现这里是
 * `if (!entry.refreshable) continue`」），直接匹配全文会把文档当成代码，
 * 造出永久性的假阳性 —— 首次运行就被这条绊了一次。
 */
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

// ── ① minimax page_size ────────────────────────────────────────
check('minimax 余额必须用 page_size=100，且带参数失败要回退裸请求', () => {
  const src = stripComments(readSrc('minimax-credits.ts'))
  assert.ok(!/page_size=1000/.test(src),
    '不得再出现 page_size=1000：该值被上游 400 拒，回退后余额仍只算 20 个包')
  assert.match(src, /page_size=100/, '必须用 100（活包天然 ≤30，3 倍余量）')
  assert.match(src, /bareUrl/, '必须保留不带参数的裸 URL')
  // 回退必须是「先 sized、失败再 bare」，否则最坏情况比修复前更糟
  const sizedFirst = src.indexOf('requestEnvelope(sizedUrl')
  const bareAfter = src.indexOf('requestEnvelope(bareUrl')
  assert.ok(sizedFirst > 0, '必须先用 sizedUrl 取')
  assert.ok(bareAfter > sizedFirst, '回退的 bareUrl 请求必须在 sizedUrl 之后')
})

// ── ② trae session_id ─────────────────────────────────────────
check('trae 请求体必须带 session_id，且优先用调用方/会话 id', () => {
  const withSession = pack.transformToSOLOBody(
    { model: 'm', messages: [] }, undefined, undefined, 'sess-from-dsh')
  assert.equal(withSession.session_id, 'sess-from-dsh',
    '必须采用 DSH 会话 id，让同一会话在促销模型上保持连续')

  const callerOwned = pack.transformToSOLOBody(
    { model: 'm', messages: [], session_id: 'caller-owned' }, undefined, undefined, 'ignored')
  assert.equal(callerOwned.session_id, 'caller-owned',
    '调用方 body 已有 session_id 时必须以它为准')

  const noSession = pack.transformToSOLOBody({ model: 'm', messages: [] }, undefined, undefined, undefined)
  assert.equal(typeof noSession.session_id, 'string')
  assert.ok(noSession.session_id.length >= 32,
    '两者都没有时必须生成一个（否则促销模型恒 2001）')
})

// ── ③ trae tools 根级 object ──────────────────────────────────
check('trae tools.parameters 根级恒为 type:object（否则 4027）', () => {
  const mk = (params) => [{ type: 'function', function: { name: 't', description: 'd', parameters: params } }]
  const cases = [
    ['无 parameters', undefined],
    ['空对象', {}],
    ['缺 type 但有 properties', { properties: { x: { type: 'string' } } }],
    ['type:array', { type: 'array', items: { type: 'string' } }],
    ['正常 object', { type: 'object', properties: { y: { type: 'number' } } }],
  ]
  for (const [name, params] of cases) {
    const body = pack.transformToSOLOBody(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: mk(params) },
      undefined, undefined, 's')
    const parsed = JSON.parse(body.tools[0].function.parameters)
    assert.equal(parsed.type, 'object', `${name}：根级必须是 object`)
    assert.ok(parsed.properties !== undefined, `${name}：必须保留 properties（不能丢参数定义）`)
  }
  // 已有的 properties 不能被归成空对象吞掉
  const keep = pack.transformToSOLOBody(
    { model: 'm', messages: [], tools: mk({ type: 'object', properties: { z: { type: 'string' } } }) },
    undefined, undefined, 's')
  const kept = JSON.parse(keep.tools[0].function.parameters)
  assert.ok(kept.properties.z !== undefined, '原有参数定义必须保留')
})

// ── ④ codearts DPoP iat ───────────────────────────────────────
check('codearts DPoP iat 必须回退 60 秒（防本机时钟偏快）', async () => {
  const kp = await pack.generateDpopKeyPair()
  const jws = await pack.signDpopJws(kp, 'POST', 'https://example.com/token')
  const payload = JSON.parse(Buffer.from(
    jws.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString())
  const now = Math.floor(Date.now() / 1000)
  const backoff = now - payload.iat
  assert.ok(backoff >= 59 && backoff <= 62,
    `iat 应比本机时钟早约 60 秒，实际 ${backoff}；取本机时钟会让偏快的机器被 STS5.1804 拒`)
  assert.equal(payload.htm, 'POST')
  assert.equal(payload.htu, 'https://example.com/token')
  assert.equal(payload.jti.length, 64, 'jti 仍是每请求随机')
})

// ── ⑤ buddy refreshAll 单向门 ─────────────────────────────────
check('buddy refreshAll 不得按池内 refreshable 跳过', () => {
  const src = stripComments(readSrc('buddy-auth.ts'))
  assert.ok(!/if \(!entry\.refreshable\) continue/.test(src),
    '不得保留单向门：一旦被误标 false 该账号永不进入续期循环')
  assert.match(src, /isRefreshable\(credential\)/,
    '判据必须读凭据材料')
  assert.match(src, /refreshable-healed/,
    '必须有自愈回写，否则误标无法自动恢复')
})

console.log('channel-upstream-followup: 全部通过（' + checks.length + ' 组）')
