/**
 * **TRAE 配额文案判定 + 4008 可核对提示**（GitHub 上游 7ca91c4a，2026-12-19 移植）。
 *
 *     node scripts/channel-trae-quota-classify-test.mjs
 *
 * ## 钉住的缺陷
 *
 * 1. **配额文案大小写敏感**：旧实现 `body.includes('quota')` 是大小写敏感，
 *    `Quota exceeded`（大写 Q）匹配不到 ⇒ 被错判成 `client`/`server`。
 * 2. **5xx 被误判成额度耗尽**：旧实现在 5xx 上也查 `quota` 文案 —— 网关错误页
 *    `quota service temporarily unavailable` 会被判成 `quota-exceeded` ⇒ 账号
 *    被锁 1 小时；正确应归 `server`（只换号重试、不写冷却）。
 * 3. **4008 缺可核对提示**：流内 `event:error` 与 HTTP 路径的 4008 都应追加
 *    `TRAE_QUOTA_ADVICE`（用户需要判断「账号真没额度」还是「插件误判」）。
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

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trqc-'))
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

// ── 1. 配额文案大小写不敏感 ─────────────────────────────────
check('classifyTraeError：Quota exceeded 大小写不敏感 ⇒ quota-exceeded', () => {
  assert.equal(pack.classifyTraeError(400, '{"message":"Quota exceeded"}'), 'quota-exceeded',
    '大写 Q 的 Quota exceeded 必须命中（旧实现大小写敏感会漏）')
  assert.equal(pack.classifyTraeError(400, '{"message":"quota_exceeded"}'), 'quota-exceeded')
  assert.equal(pack.classifyTraeError(400, '{"message":"QUOTA"}'), 'quota-exceeded')
})

// ── 2. 5xx 不因 quota 一词误判额度 ──────────────────────────
check('classifyTraeError：5xx 含 quota 文案 ⇒ server（不是 quota-exceeded）', () => {
  assert.equal(pack.classifyTraeError(503, 'quota service temporarily unavailable'), 'server',
    '5xx 含 quota 词不得锁账号 1 小时（应归 server 只换号重试）')
  assert.equal(pack.classifyTraeError(500, '{"message":"quota exceeded"}'), 'server')
  // 但明确的业务码 4008 在 5xx 上仍可识别（业务码优先）
  assert.equal(pack.classifyTraeError(503, '{"code":4008}'), 'quota-exceeded',
    '明确业务码 4008 仍应识别')
})

// ── 3. 4008 可核对提示（流内 + HTTP）─────────────────────────
check('源码：流内 4008 与 HTTP 4008 都追加可核对提示', () => {
  const src = stripComments(readSrc('trae-adapter.ts'))
  assert.match(src, /const TRAE_QUOTA_ADVICE =/, '必须有 TRAE_QUOTA_ADVICE 常量')
  assert.match(src, /if \(code === 4008\) return `\$\{base\}\$\{TRAE_QUOTA_ADVICE\}`/,
    '流内 event:error 的 4008 要追加提示')
  assert.match(src, /积分不足（\$\{errorDetail\(text\)\}）\$\{TRAE_QUOTA_ADVICE\}/,
    'HTTP 层 4008 积分不足文案要追加提示')
  assert.match(src, /kind === 'quota-exceeded' \? TRAE_QUOTA_ADVICE : ''/,
    '所有账号均不可用 + quota-exceeded 也要追加提示')
})

// ── 4. 其它分类不受影响 ──────────────────────────────────────
check('classifyTraeError：其它分类保持不变', () => {
  assert.equal(pack.classifyTraeError(401, 'unauthorized'), 'session-dead')
  assert.equal(pack.classifyTraeError(429, 'rate limit'), 'soft-rate')
  assert.equal(pack.classifyTraeError(404, 'not found'), 'not-found')
  assert.equal(pack.classifyTraeError(500, 'internal error'), 'server')
  assert.equal(pack.classifyTraeError(400, 'bad request'), 'client')
  assert.equal(pack.classifyTraeError(200, 'ok'), 'none')
})

console.log('channel-trae-quota-classify: 全部通过（' + checks.length + ' 组）')