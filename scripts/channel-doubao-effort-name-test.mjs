/**
 * **doubao 思考档位英文名**（gitee 上游 `ecf61722`，2026-12-22 移植）。
 *
 *     node scripts/channel-doubao-effort-name-test.mjs
 *
 * ## 钉住的缺陷
 *
 * 豆包把思考档位用**数字 id**（`3`..`7`）下发，而 OpenAI 协议客户端只有 8 个
 * 规范名（`none/minimal/low/medium/high/xhigh/max/ultra`）。旧实现直接拿数字 id
 * 去 `reasoningRankOf` —— 查不到 ⇒ 网关的 `openai_efforts` 为空、`resolutions`
 * 全是 `unexpressible` ⇒ 用户填 `low` 会被判成无法表达。
 *
 * 上游给 `provider === 'doubao'` 时把数字 id 映射到规范名：
 * `3→low`、`4→medium`、`5→high`、`6→xhigh`、`7→max`。
 *
 * ## 钉住的点
 *
 * 1. `canonicalReasoningEffortFor('3', 'doubao') === 'low'`；
 *    **其它 provider** 不套用（`qoder` 的数字 id 语义不同）；
 * 2. `translateReasoningEffort('low', ['3','4','5'], 'doubao')` 命中 `3`；
 * 3. `effortView` / `effortResolutions` 的 `provider` 透传；
 * 4. 网关两处调用点（models / server）必须传 provider。
 *
 * 边界：纯本地、不发网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-dbeff-'))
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

// ── 1. 数字 id → 规范名（仅 doubao）──────────────────────────
check('canonicalReasoningEffortFor：doubao 数字 id 映射规范名，其它 provider 不套用', () => {
  assert.equal(pack.canonicalReasoningEffortFor('3', 'doubao'), 'low')
  assert.equal(pack.canonicalReasoningEffortFor('4', 'doubao'), 'medium')
  assert.equal(pack.canonicalReasoningEffortFor('5', 'doubao'), 'high')
  assert.equal(pack.canonicalReasoningEffortFor('6', 'doubao'), 'xhigh')
  assert.equal(pack.canonicalReasoningEffortFor('7', 'doubao'), 'max')

  assert.equal(pack.canonicalReasoningEffortFor('3', 'qoder'), undefined,
    '数字 id 的语义是 doubao 专属；其它 provider 不套用')
  assert.equal(pack.canonicalReasoningEffortFor('low', 'doubao'), 'low',
    '规范名本身仍是规范名')
})

// ── 2. 翻译：用户说 low，命中数字 3 ──────────────────────────
check('translateReasoningEffort：doubao 下 low 命中数字 3', () => {
  const r = pack.translateReasoningEffort('low', ['3', '4', '5'], 'doubao')
  assert.equal(r.kind, 'mapped')
  assert.equal(r.effort, '3')
})

// ── 3. effortView / effortResolutions 透传 provider ──────────
check('effortView：doubao 的 3/4 给出 canonical low/medium', () => {
  const v = pack.effortView([{ id: '3', name: '低' }, { id: '4', name: '中' }], undefined, 'doubao')
  assert.equal(v.efforts[0].canonical, 'low')
  assert.equal(v.efforts[1].canonical, 'medium')
  assert.deepEqual(v.openai_efforts, ['low', 'medium'])

  // 不传 provider ⇒ 数字 id 无 canonical
  const v2 = pack.effortView([{ id: '3', name: '低' }], undefined)
  assert.equal(v2.efforts[0].canonical, undefined)
})

check('effortResolutions：doubao 的 high 能映射到 5，而不是 unexpressible', () => {
  const res = pack.effortResolutions(['3', '4', '5', '6', '7'], 'doubao')
  const byReq = Object.fromEntries(res.map((r) => [r.requested, r]))
  assert.equal(byReq.high.outcome, 'mapped')
  assert.equal(byReq.high.applied, '5')
  assert.equal(byReq.low.outcome, 'mapped')
  assert.equal(byReq.low.applied, '3')
})

// ── 4. 源码接线：网关两处必须传 provider ─────────────────────
check('源码：网关 models.ts 与 server.ts 都传 provider', () => {
  const models = stripComments(readSrc('openai-gateway/models.ts'))
  const server = stripComments(readSrc('openai-gateway/server.ts'))
  assert.match(models, /effortView\(info\?\.reasoning\?\.efforts, info\?\.reasoning\?\.defaultEffort, provider\)/,
    'models.ts 必须把 provider 传给 effortView')
  assert.match(server, /effortResolutions\(declared, model\.provider\)/,
    'server.ts 必须把 model.provider 传给 effortResolutions')
  const ladder = stripComments(readSrc('reasoning-ladder.ts'))
  assert.match(ladder, /DOUBAO_EFFORT_NAMES/, 'reasoning-ladder 必须有 doubao 映射表')
})

console.log('channel-doubao-effort-name: 全部通过（' + checks.length + ' 组）')