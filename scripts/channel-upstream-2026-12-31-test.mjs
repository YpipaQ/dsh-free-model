/**
 * 2026-12-31 上游批次回归钉子（gitee `0.4.0-rc.8/rc.9` + gitee CJK 上下文闸门）。
 *
 *     node scripts/channel-upstream-2026-12-31-test.mjs
 *
 * 覆盖三处纯逻辑：
 * 1. `resolveToolPairing` 改为**逐调用保留**已配对的工具调用（GitHub #39）；
 * 2. `openAiGateway` 流式工具首帧只发一次 `id`/`name`（#201），后续帧只带参数；
 * 3. `estimateTraeMessageTokens` 按 CJK 加权，以及 403 `access_rejected` 归为
 *    `CONTEXT_WINDOW_EXCEEDED` 的阈值判据。
 *
 * 通过 `vendor/channel-pack/pack.js` 的测试专用导出调用（不挂载整包、不发网络）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-up-1231-'))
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

const pack = await import('../vendor/channel-pack/pack.js')

let failed = 0
function step(name, fn) {
  try { fn(); console.log(`ok  ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.message}`) }
}

// ── 1. SSE 工具配对：逐调用保留 ──
step('resolveToolPairing：同批一个 pending 调用不连累已配对调用（#39）', () => {
  const messages = [
    { role: 'assistant', content: [
      { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' },
      { type: 'tool-call', id: 'c2', name: 'write_file', arguments: '{}' },
    ] },
    { role: 'user', content: [
      { type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
    ] },
  ]
  const { keepCallIds, keepResultIds } = pack.resolveToolPairingForTest(messages)
  assert.equal(keepCallIds.has('c1'), true, '已配对调用 c1 应保留')
  assert.equal(keepCallIds.has('c2'), false, '未配对调用 c2 应剔除')
  assert.equal(keepResultIds.has('c1'), true)
  assert.equal(keepResultIds.size, 1)
})

// ── 2. 网关流式工具首帧 id/name 只发一次 ──
function chunksOf(events) {
  return (async function* () { for (const e of events) yield e })()
}
function parseSse(text) {
  return text.split('\n\n').filter(Boolean)
    .map(line => line.replace(/^data: /, ''))
    .filter(payload => payload !== '[DONE]')
    .map(payload => JSON.parse(payload))
}

async function runStream(events) {
  let out = ''
  for await (const line of pack.toOpenAiSseForTest(chunksOf(events), 'req-x', 'm')) out += line
  return parseSse(out).filter(c => c.choices?.[0]?.delta?.tool_calls)
}

await step('toOpenAiSse：工具 name 只在首帧发，后续增量帧只带 parameters（#201）', async () => {
  const parsed = await runStream([
    { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'read_file', argumentsDelta: '{"a":' },
    { type: 'tool-call-delta', index: 0, argumentsDelta: '1}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  assert.equal(parsed.length, 2, '两帧 tool_calls')
  assert.equal(parsed[0].choices[0].delta.tool_calls[0].function.name, 'read_file')
  assert.equal(parsed[0].choices[0].delta.tool_calls[0].id, 'call_1')
  assert.equal(parsed[1].choices[0].delta.tool_calls[0].function.name, undefined, '后续帧不得重发 name')
  assert.equal(parsed[1].choices[0].delta.tool_calls[0].id, undefined, '后续帧不得重发 id')
  assert.equal(parsed[1].choices[0].delta.tool_calls[0].function.arguments, '1}')
})

await step('toOpenAiSse：首帧参数为空也给 name（nameSent 与参数解耦，#201）', async () => {
  const parsed = await runStream([
    { type: 'tool-call-delta', index: 0, id: 'call_2', name: 'grep', argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, argumentsDelta: '{}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  assert.equal(parsed[0].choices[0].delta.tool_calls[0].function.name, 'grep')
  assert.equal(parsed[1].choices[0].delta.tool_calls[0].function.name, undefined, '第二帧不得重发 name')
  assert.equal(parsed[1].choices[0].delta.tool_calls[0].function.arguments, '{}')
})

await step('toOpenAiSse：block-end 权威参数补帧（无 delta 参数时补 {} / 权威值，#134）', async () => {
  // 1) 无参数工具：delta 发过空名帧后 block-end 权威值 "{}" 必须补发出来
  const parsed = await runStream([
    { type: 'tool-call-delta', index: 0, id: 'call_3', name: 'list_dir', argumentsDelta: '' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_3', name: 'list_dir', arguments: '{}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  const toolFrames = parsed.map(c => c.choices[0].delta.tool_calls[0])
  assert.equal(toolFrames.length, 2, '首帧含 name + block-end 补参数帧')
  assert.equal(toolFrames[0].function.name, 'list_dir')
  assert.equal(toolFrames[1].function.name, undefined, '补帧不重发 name')
  assert.equal(toolFrames[1].function.arguments, '{}', '无参数工具补 {}')
  // 2) 只有 block-end、没有 delta 的工具也必须补出完整调用
  const onlyEnd = await runStream([
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_4', name: 'read_file', arguments: '{"path":"a"}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  assert.equal(onlyEnd.length, 1)
  assert.equal(onlyEnd[0].choices[0].delta.tool_calls[0].function.name, 'read_file')
  assert.equal(onlyEnd[0].choices[0].delta.tool_calls[0].function.arguments, '{"path":"a"}')
})

await step('toOpenAiSse：空工具名不发帧（防 unknown tool ""），出站 index 稠密', async () => {
  const parsed = await runStream([
    { type: 'text-delta', index: 0, text: 'hi' },
    { type: 'tool-call-delta', index: 1, id: 'call_5', name: '', argumentsDelta: '{"a":1}' },
    { type: 'tool-call-delta', index: 2, id: 'call_6', name: 'read_file', argumentsDelta: '{"b":2}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  const toolFrames = parsed.flatMap(c => c.choices[0].delta.tool_calls ?? [])
  assert.equal(toolFrames.length, 1, '空名调用一帧不发')
  assert.equal(toolFrames[0].function.name, 'read_file')
  assert.equal(toolFrames[0].index, 0, '出站索引从 0 起、不因被抑制的块留空洞')
})

// ── 3. TRAE 上下文闸门 + CJK 加权 ──
step('estimateTraeMessageTokens：按 CJK 加权估算，12 万中文字 ≥ 闸门', () => {
  const zh = '中'.repeat(120_000)
  const tokens = pack.estimateTraeMessageTokens({ messages: [{ role: 'user', content: zh }] })
  assert.ok(tokens >= pack.TRAE_LIKELY_CONTEXT_LIMIT_TOKENS, `中文字数估算 ${tokens} 应 ≥ ${pack.TRAE_LIKELY_CONTEXT_LIMIT_TOKENS}`)
  const ascii = pack.estimateTraeMessageTokens({ messages: [{ role: 'user', content: 'a'.repeat(491_520) }] })
  assert.equal(ascii, 122_881, `ASCII 480KB 应估 122881（含 role 开销 1），实为 ${ascii}`)
})

step('TRAE access_rejected 判据：403 + access_rejected → access-rejected，不换号', () => {
  const body = JSON.stringify({ code: 4011, message: 'access_rejected [U001]' })
  assert.equal(pack.isTraeEndpointRejection(403, body), true)
  assert.equal(pack.isTraeEndpointRejection(400, body), false, '非 403 不算')
  assert.equal(pack.isTraeContextSizeRejection(body), true)
  const notAccess = JSON.stringify({ code: 4011, message: 'rate limit exceeded' })
  assert.equal(pack.isTraeEndpointRejection(403, notAccess), false)
  assert.equal(pack.classifyTraeError(403, body), 'access-rejected')
  assert.equal(pack.shouldRotateTraeAccount('access-rejected'), false, '端点级拒绝不换号（#292）')
})

step('TRAE 请求形状摘要只含计数与体积、不含正文', () => {
  const shape = pack.summarizeTraeRequestShape({
    messages: [
      { role: 'user', content: 'SECRET_TOKEN_SHOULD_NOT_APPEAR' },
      { role: 'assistant', content: [{ type: 'text', text: 'x' }], tool_calls: [{ id: 't1' }, { id: 't2' }] },
    ],
    tools: [{ type: 'function' }, { type: 'function' }],
    maxTokens: 8192,
  }, 2048)
  assert.match(shape, /^msgs=2\(user=1\/assistant=1\) tools=2 imgs=0 toolCalls=2 body=2KB/)
  assert.match(shape, /maxTokens=8192/)
  assert.equal(shape.includes('SECRET_TOKEN_SHOULD_NOT_APPEAR'), false, '不得包含消息正文')
})

step('TRAE 换新会话重试开关默认关、只认显式真值', () => {
  assert.equal(pack.retryAccessRejectedWithNewConversation({}), false)
  assert.equal(pack.retryAccessRejectedWithNewConversation({ DSH_TRAE_RETRY_ACCESS_REJECTED_NEW_CONVERSATION: '0' }), false)
  assert.equal(pack.retryAccessRejectedWithNewConversation({ DSH_TRAE_RETRY_ACCESS_REJECTED_NEW_CONVERSATION: '1' }), true)
  assert.equal(pack.retryAccessRejectedWithNewConversation({ DSH_TRAE_RETRY_ACCESS_REJECTED_NEW_CONVERSATION: 'true' }), true)
})

if (failed > 0) { console.error(`\nchannel-upstream-2026-12-31: ${failed} 项失败`); process.exit(1) }
console.log('\nchannel-upstream-2026-12-31: 全部通过')
