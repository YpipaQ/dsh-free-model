/**
 * TRAE **请求模块回归上游**（2026-12-22 复评后移植）。
 *
 *     node scripts/channel-trae-request-stability-test.mjs
 *
 * ## 钉住的六件事
 *
 * 1. **`streamErrorCode`**：`4006`（体积超限）→ `CONTEXT_WINDOW_EXCEEDED`、
 *    `4027`（工具定义不合规）→ `INVALID_REQUEST` —— 两者都是**确定性失败**，
 *    落 `SERVER` 会被 harness 重试 6 次，把请求级故障放大成账号级风控。
 * 2. **`isTraePlanLimitBody`**：HTTP 错误响应里**结构化 1005**（JSON `code === 1005`）
 *    要识别为 `hard-plan`，不能只靠文案表（文案表要求 plan 关键词）。
 * 3. **空 SSE 重试按账号记**（`emptyRetried` Set），不能用循环次数记 ——
 *    HTTP 429 换号也会让计数递增，换号后的空 SSE 会被直接吃掉。
 * 4. **`rotate()` 统一重试**：HTTP 与流内错误共享同一 `tried` 集合与
 *    `rotateBudget`（旧实现各自记账）。
 * 5. **`resolveSoloDeviceId`**：uid 必须是**纯数字**才派生；非纯数字（会派生出
 *    字母数字 15 位）必须回落 `device_id`。
 * 6. **`readTraeAllowedIdentities` 的 PascalCase 兼容**（snake_case / PascalCase
 *    两种下发形态都要认）。
 *
 * 另：DSML 标记归一化与「工具参数写坏」的错误判定也已接上（源码级断言）。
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

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trq-'))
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
const {
  streamErrorCode, isTraePlanLimitBody, resolveSoloDeviceId, readTraeAllowedIdentities,
} = pack
const srcDir = new URL('../vendor/channel-pack/src/', import.meta.url)
const readSrc = (name) => fs.readFileSync(new URL(name, srcDir), 'utf8')
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

// ── 1. streamErrorCode ───────────────────────────────────────
check('streamErrorCode：4006/4027 是确定性失败，不得落 SERVER', () => {
  assert.equal(streamErrorCode(4006), 'CONTEXT_WINDOW_EXCEEDED',
    '4006 体积超限 → CONTEXT_WINDOW_EXCEEDED（不重试 + 可压缩）')
  assert.equal(streamErrorCode(4027), 'INVALID_REQUEST',
    '4027 工具定义不合规 → INVALID_REQUEST（确定性失败，重试只会放大风控）')
  assert.equal(streamErrorCode(1005), 'QUOTA_EXCEEDED')
  assert.equal(streamErrorCode(4008), 'QUOTA_EXCEEDED')
  assert.equal(streamErrorCode(4001), 'SERVER', '4001 保留 SERVER（其余多为真 5xx）')
  assert.equal(streamErrorCode(500), 'SERVER')
})

// ── 2. HTTP 结构化 1005 ──────────────────────────────────────
check('isTraePlanLimitBody：只认 JSON 顶层数值 1005', () => {
  assert.equal(isTraePlanLimitBody('{"code":1005,"message":""}'), true)
  assert.equal(isTraePlanLimitBody('{"code":1004}'), false)
  assert.equal(isTraePlanLimitBody('{"code":"1005"}'), false, '字符串码不算（文案表管这个）')
  assert.equal(isTraePlanLimitBody('not json'), false)
  assert.equal(isTraePlanLimitBody('[]'), false)
})

// ── 3. 设备号：uid 必须是纯数字 ──────────────────────────────
check('resolveSoloDeviceId：纯数字 uid 派生 15 位、「纯数字 ≤16」；非纯数字必须回落', () => {
  const ok = resolveSoloDeviceId({ uid: '700000001', device_id: 'deadbeef00' })
  assert.match(ok, /^\d{15}$/, '纯数字 uid ⇒ 派生 15 位纯数字（上游只接受纯数字 ≤16）')
  assert.notEqual(ok, 'deadbeef00', '不得用 32hex 设备号')

  const bad = resolveSoloDeviceId({ uid: 'abc-123', device_id: 'deadbeef00' })
  assert.equal(bad, 'deadbeef00',
    '非纯数字 uid 派生出来是「15 位字母数字」—— 上游同样拒绝，必须回落')

  const short = resolveSoloDeviceId({ uid: '12345', device_id: 'fallback' })
  assert.equal(short, 'fallback', '过短的 uid（<6 位）不可作种子')
})

// ── 4. PascalCase 兼容 ───────────────────────────────────────
check('readTraeAllowedIdentities：snake_case 与 PascalCase 两种形态都认', () => {
  const snake = { display_contact_config: JSON.stringify({
    access: { enable: true, data: { identity_list: [0, 5, 1] } },
  }) }
  const pascal = { display_contact_config: JSON.stringify({
    Access: { Enable: true, Data: { IdentityList: [0, 5, 1] } },
  }) }
  assert.deepEqual(readTraeAllowedIdentities(snake), [0, 5, 1])
  assert.deepEqual(readTraeAllowedIdentities(pascal), [0, 5, 1],
    'PascalCase 下发的白名单也必须读出（否则免费档会被误判为「无权限」或「未声明」）')

  // 传统形态仍要拒绝
  const disabled = { display_contact_config: JSON.stringify({
    Access: { Enable: false, Data: { IdentityList: [0] } },
  }) }
  assert.equal(readTraeAllowedIdentities(disabled), undefined, '功能关闭 ⇒ 未声明')
})

// ── 5. 源码级：重试结构回归上游 ──────────────────────────────
check('源码：空 SSE 重试必须按账号记（emptyRetried），不能用循环计数', () => {
  const src = stripComments(readSrc('trae-adapter.ts'))
  assert.match(src, /const emptyRetried = new Set<string>\(\)/,
    '必须按账号记空 SSE 重试（旧实现用 attempt 计数，换号后会被吃掉）')
  assert.match(src, /emptyRetried\.has\(currentAccountId\)/, '判据必须是「该账号是否已重试过」')
  assert.match(src, /emptyRetried\.add\(currentAccountId\)/)
  assert.ok(!/if \(!empty \|\| attempt >= 1\)/.test(src),
    '不得回到「用循环次数判空 SSE 重试」的旧形态')
})

check('源码：HTTP 与流内共享同一个 tried / rotateBudget（rotate 统一重试）', () => {
  const src = stripComments(readSrc('trae-adapter.ts'))
  assert.match(src, /const tried = new Set<string>\(\)/, '必须共享 tried')
  assert.match(src, /const rotate = async \(\): Promise<boolean> =>/, '必须有统一的 rotate()')
  assert.match(src, /let rotateBudget = TRAE_MAX_ROTATE - 1/)
  assert.match(src, /if \(await rotate\(\)\) continue/, '换号必须走统一 rotate()')
  // 旧的独立集合不得还在
  assert.ok(!/triedStreamAccounts/.test(src), '不得再保留第二份 tried 集合')
})

check('源码：DSML 归一化与工具参数无效判定已接上', () => {
  const src = stripComments(readSrc('trae-adapter.ts'))
  assert.match(src, /const dsmlFix = createDsmlMarkerNormalizer\(\)/, '每流一个 DSML 归一化器')
  assert.match(src, /dsmlFix\.push\(delta\.content as string\)/, 'text-delta 必须先归一化再累积')
  assert.match(src, /const tail = dsmlFix\.flush\(\)/, '收尾必须 flush 待定缓冲')
  assert.match(src, /fixDsmlMarkers\(stripCourseLeakIfEnabled\(truncated\)\)/, '收尾要再过一遍 fixDsmlMarkers')
  assert.match(src, /toolArgsInvalidIsSoleOutput\(/, '工具参数写坏必须有独立判定')
})

check('源码：流内错误归类走 streamErrorCode、structured 1005 走 isTraePlanLimitBody', () => {
  const src = stripComments(readSrc('trae-adapter.ts'))
  assert.match(src, /throw new LlmError\(message, streamErrorCode\(ev\.errorCode\)\)/,
    '流内错误必须经 streamErrorCode 映射')
  assert.match(src, /if \(isTraePlanLimitBody\(text\)\) kind = 'hard-plan'/,
    'HTTP 结构化 1005 必须识别为 hard-plan')
  assert.match(src, /new TraeStreamErrorCause\(ev\.errorCode, ev\.errorMessage\)/,
    'cause 要带上上游 message')
})

console.log('channel-trae-request-stability: 全部通过（' + checks.length + ' 组）')