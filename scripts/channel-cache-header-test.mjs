/**
 * #234 会话稳定 `X-Conversation-ID` 的纯函数单测。
 *
 *     node --experimental-strip-types scripts/channel-cache-header-test.mjs
 *
 * 只测派生逻辑与白名单边界，不挂载整包、不发网络、不依赖服务端命中率
 * （那是上游行为）。用 `--experimental-strip-types` 直接引 `.ts` 纯模块。
 */
import assert from 'node:assert/strict'
import {
  conversationHeader,
  makeConversationKey,
} from '../vendor/channel-pack/src/buddy-conversation-header.ts'
import { CODEBUDDY, WORKBUDDY } from '../vendor/channel-pack/src/product.ts'

const KEY = Buffer.alloc(32, 7)
const HEX32 = /^[0-9a-f]{32}$/

let failed = 0
function step(name, fn) {
  try { fn(); console.log(`ok  ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.message}`) }
}

step('白名单：WorkBuddy=[hy4.1-flash]、CodeBuddy=[deepseek-v4.1-flash,hy4.1-flash]，且不含 hy4flash', () => {
  assert.deepEqual([...(WORKBUDDY.sessionConversationModels ?? [])], ['hy4.1-flash'])
  assert.deepEqual([...(CODEBUDDY.sessionConversationModels ?? [])], ['deepseek-v4.1-flash', 'hy4.1-flash'])
  for (const p of [WORKBUDDY, CODEBUDDY]) {
    const list = p.sessionConversationModels ?? []
    assert.ok(!list.includes('hy4flash'), `${p.id} 不得含 hy4flash（会触发 403/11140）`)
    assert.ok(!list.includes('hy4flash-free'), `${p.id} 不得含 hy4flash-free`)
  }
})

step('makeConversationKey 返回 32 字节', () => {
  assert.equal(makeConversationKey().length, 32)
})

step('WorkBuddy hy4.1-flash：同会话稳定、跨会话/跨账号换值、请求 id 兜底不泄漏', () => {
  const r1 = conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, 'wbA', undefined, 'req-1', KEY)
  const r2 = conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, 'wbA', undefined, 'req-2', KEY)
  const r3 = conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-B' }, 'wbA', undefined, 'req-3', KEY)
  const r4 = conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, 'wbB', undefined, 'req-4', KEY)
  assert.match(r1, HEX32, `应为 32 位 hex，实为 ${r1}`)
  assert.notEqual(r1, 'req-1', '不应原样返回 requestId')
  assert.equal(r1, r2, '同会话两次必须一致（与 requestId 无关）')
  assert.notEqual(r1, r3, '不同会话必须换值')
  assert.notEqual(r1, r4, '不同账号必须换值')
})

step('非白名单模型（deepseek）→ 原样返回 requestId（逐请求随机）', () => {
  const r = conversationHeader(WORKBUDDY, { model: 'deepseek-v4.1-flash', sessionId: 'sess-A' }, 'wbA', 'u1', 'req-x', KEY)
  assert.equal(r, 'req-x')
})

step('缺 sessionId / 缺账号且缺用户 → 原样返回 requestId', () => {
  assert.equal(
    conversationHeader(WORKBUDDY, { model: 'hy4.1-flash' }, 'wbA', 'u1', 'req-n', KEY),
    'req-n', '缺 sessionId 应兜底',
  )
  assert.equal(
    conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, undefined, undefined, 'req-m', KEY),
    'req-m', '账号与用户都缺应兜底',
  )
})

step('仅 userId（无 accountId）也能稳定（单凭据路径）', () => {
  const a = conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, undefined, 'u1', 'req-1', KEY)
  const b = conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, undefined, 'u1', 'req-2', KEY)
  assert.match(a, HEX32)
  assert.equal(a, b)
})

step('辅助请求（purpose 非 conversation）→ 原样返回 requestId', () => {
  const r = conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A', purpose: 'title' }, 'wbA', 'u1', 'req-p', KEY)
  assert.equal(r, 'req-p')
})

step('CodeBuddy(buddy) hy4.1-flash：同会话稳定', () => {
  const a = conversationHeader(CODEBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, 'cb1', undefined, 'req-1', KEY)
  const b = conversationHeader(CODEBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, 'cb1', undefined, 'req-2', KEY)
  assert.match(a, HEX32)
  assert.equal(a, b)
})

step('CodeBuddy(buddy) deepseek-v4.1-flash（对齐上游 cdb7aca0）：同会话稳定', () => {
  const a = conversationHeader(CODEBUDDY, { model: 'deepseek-v4.1-flash', sessionId: 'sess-A' }, 'cb1', undefined, 'req-1', KEY)
  const b = conversationHeader(CODEBUDDY, { model: 'deepseek-v4.1-flash', sessionId: 'sess-A' }, 'cb1', undefined, 'req-2', KEY)
  assert.match(a, HEX32)
  assert.equal(a, b)
})

step('换密钥 → 同输入得到不同值（重载后换钥）', () => {
  const a = conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, 'wbA', undefined, 'req-1', KEY)
  const b = conversationHeader(WORKBUDDY, { model: 'hy4.1-flash', sessionId: 'sess-A' }, 'wbA', undefined, 'req-1', Buffer.alloc(32, 9))
  assert.notEqual(a, b)
})

if (failed > 0) { console.error(`\nchannel-cache-header: ${failed} 项失败`); process.exit(1) }
console.log('\nchannel-cache-header: 全部通过')
