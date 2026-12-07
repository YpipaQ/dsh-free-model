/**
 * 上游第二批缺口的回归钉子（本 fork 2026-12-07 移植）。
 *
 *     node scripts/channel-upstream-batch2-test.mjs
 *
 * ## 钉住什么
 *
 * | # | 来源 | 缺陷 |
 * |---|---|---|
 * | ① | `00f20140` | 病理重复工具名（`GrepGrepGrep`）⇒ 宿主报「Tool does not exist」|
 * | ② | `77be6bb4` | 裸属性表被补成空 `properties` ⇒ 参数静默丢失（#218 的回归）|
 * | ③ | `281c0014` | 凭据含裸控制字符 ⇒ 整个账号被静默跳过 |
 * | ④ | `18f254dd` | qoder 响应头阶段无预算 ⇒ 无限「深度求索中」|
 *
 * ①③ 是纯函数，直接测；② 走真实 `transformToSOLOBody` 验证端到端形态；
 * ④ 的缺陷在 fetch 时序里，离线桩测不动，用源码级断言钉住「有独立 headerSignal」。
 *
 * ## 输入 / 输出
 *
 * - 输入：`pack.js` 导出的 `collapseRepeatedToolName`、`sanitizeToolSchemaForTest`、
 *   `transformToSOLOBody`、`parseCredentialJson`，以及 qoder-adapter 源码文本。
 * - 输出：5 组断言；全过打印 `channel-upstream-batch2: 全部通过`。
 * - 边界：纯本地、不发网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-up5-'))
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

// ── ① 病理重复工具名 ──────────────────────────────────────────
check('病理重复工具名必须归一化，正常名逐字节不变', () => {
  const f = pack.collapseRepeatedToolName
  assert.equal(typeof f, 'function', 'pack.js 必须导出 collapseRepeatedToolName')

  // 三张真实报障图里的畸形名（其中一条直接点名 codearts / glm-5.3-flash）
  assert.equal(f('GrepGrepGrep'), 'Grep')
  assert.equal(f('Grep'.repeat(15)), 'Grep')
  assert.equal(f('Skill'.repeat(5)), 'Skill')

  // 正常名必须逐字节不变 —— 误伤任何一个都会让工具调用失败
  for (const name of ['Read', 'Grep', 'mcp__ida__decompile', 'pwsh', 'mcp__x64dbg__step', 'ReadGrep', 'GrepGre']) {
    assert.equal(f(name), name, `正常名不得被改写：${name}`)
  }
  // 大小写敏感：混合大小写的重复不算病理重复
  assert.equal(f('Readread'), 'Readread', '大小写敏感，避免误伤真实混合大小写名')
  // 空串 / 空白原样返回
  assert.equal(f(''), '')
  assert.equal(f('   '), '   ')
})

// ── ② 裸属性表不得被补成空 properties ─────────────────────────
check('DSH authoring 裸属性表必须被搬运成 properties，不得丢参数', () => {
  // 这是 #218 修好「4027」之后引入的回归：故障从「响的」变成「哑的」。
  const bare = { url: { type: 'string', description: 'URL' }, page: { type: 'integer' } }
  const tools = [{ type: 'function', function: { name: 't', description: 'd', parameters: bare } }]
  const body = pack.transformToSOLOBody({ model: 'm', messages: [], tools }, undefined, undefined, 's')
  const out = JSON.parse(body.tools[0].function.parameters)

  assert.equal(out.type, 'object')
  assert.ok(out.properties !== undefined, '必须有 properties')
  assert.equal(Object.keys(out.properties).length, 2,
    '两个参数都必须搬进 properties；为空说明它们留在根部成了未知关键字，模型会以为工具不收参数')
  assert.equal(out.properties.url.type, 'string')
  assert.equal(out.properties.page.type, 'integer')
  // 根部不得残留原来的参数名
  assert.ok(out.url === undefined, '裸表的键不得留在根部')
})

check('裸属性表里的 required:true 必须提升成根级数组', () => {
  const bare = { q: { type: 'string', required: true }, n: { type: 'integer' } }
  const tools = [{ type: 'function', function: { name: 't', parameters: bare } }]
  const body = pack.transformToSOLOBody({ model: 'm', messages: [], tools }, undefined, undefined, 's')
  const out = JSON.parse(body.tools[0].function.parameters)
  assert.deepEqual(out.required, ['q'], 'authoring 的 required:true 在节点上，须提升到根部数组')
  assert.equal(out.properties.q.required, undefined, '子 schema 里不得留 required 布尔值')
})

// ── ③ 凭据裸控制字符 ─────────────────────────────────────────
check('凭据含裸控制字符必须能解析，且不吞掉字符', () => {
  const f = pack.parseCredentialJson
  assert.equal(typeof f, 'function', 'pack.js 必须导出 parseCredentialJson')

  // 合法输入逐字节不变
  const ok = '{"nickname":"Maxi Pan","token":"abc"}'
  assert.deepEqual(f(ok), { nickname: 'Maxi Pan', token: 'abc' })

  // 裸换行（U+000A）在 JSON 字符串内非法 ⇒ 旧实现整个账号被跳过
  const withNewline = '{"nickname":"Maxi\nPan","token":"abc"}'
  const parsed = f(withNewline)
  assert.equal(parsed.nickname, 'Maxi\nPan',
    '必须保留换行（不能 replace 掉，那会静默改写数据）')
  assert.equal(parsed.token, 'abc')

  // 其它控制字符同样处理
  assert.equal(f('{"a":"x\ty"}').a, 'x\ty')
  assert.equal(f('{"a":"x\u0001y"}').a, 'x\u0001y')
})

check('真正的语法错仍必须抛出（不能被重试掩盖）', () => {
  const f = pack.parseCredentialJson
  assert.throws(() => f('{"a":}'), '残缺 JSON 必须抛')
  assert.throws(() => f('not json'), '非 JSON 必须抛')
})

// ── ④ qoder 响应头阶段预算 ───────────────────────────────────
check('qoder 响应头阶段必须有独立预算，且不得绑到响应体上', () => {
  const src = readSrc('qoder-adapter.ts')
  assert.match(src, /headerController/, '必须有独立 AbortController')
  /**
   * ⚠️ 断言必须钉**实际赋值形态**，不能只钉符号存在：
   * 变量被定义但没人用时（= 修复被拆掉），光匹配 `/headerSignal/` 仍会通过 ——
   * 这条断言的第一版正是如此，变异验证时没转红才发现的。
   */
  assert.ok(/signal:\s*headerSignal\b/.test(src),
    'fetch 必须真的把 signal 设成 headerSignal（只定义不用等于没修）')
  assert.ok(/AbortSignal\.any\(\[options\.signal, headerController\.signal\]\)/.test(src),
    '调用方取消与头阶段超时必须合并，任一触发都生效')
  // 同样钉调用形态：只匹配 `clearTimeout(headerTimer)` 会漏掉「只在 catch 里清」的写法
  assert.ok(/clearTimeout\(headerTimer\)\s*\n\s*return response/.test(src),
    '拿到响应头后**必须立刻**撤销计时器再 return，否则长回复流会被头阶段预算掐断')
  assert.match(src, /等待响应头超时/, '超时必须归成明确的 TIMEOUT 文案')
  // ⚠️ 不得直接对 fetch 用 AbortSignal.timeout：它会绑到响应体上掐断长流
  assert.ok(!/signal:\s*AbortSignal\.timeout\(/.test(src),
    '不得对 fetch 直接用 AbortSignal.timeout（undici 会绑到响应体，掐断长回复）')
})

console.log('channel-upstream-batch2: 全部通过（' + checks.length + ' 组）')
