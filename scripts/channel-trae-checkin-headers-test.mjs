/**
 * **TRAE 签到请求头与 req_source**（GitHub 上游 e08915cf / issue #1342，2026-12-22 移植）。
 *
 *     node scripts/channel-trae-checkin-headers-test.mjs
 *
 * ## 钉住的缺陷
 *
 * 官方 TRAE CN 客户端 `_requestCheckinCredits` 的请求头只有
 * `Content-Type` + `Authorization` + 5 个设备头
 * （`x-device-id` / `x-device-brand` / `x-device-type` / `x-os-version` / `x-app-version`），
 * 且签到/领取的 body 带 `req_source: 2`（SOLO 身份）。
 *
 * 旧实现发约 21 个「完整客户端头」（`X-Market-Client-Id` / `X-Lscbd-Aid` /
 * `X-Tt-Trace-Id` / `Vscode-Sessionid` …），其中多个在真实客户端**不存在**；
 * status / claim 的 body 是 `{}`（没有 `req_source`）。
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

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trck-'))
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

const CRED = {
  access_token: 'tok-test', refresh_token: 'rt-test',
  uid: '700000001', machine_id: '0123456789abcdef0123456789abcdef',
  device_id: 'abcdef0123456789abcdef0123456789',
}
const PRODUCT = pack.TRAE_PRODUCT_FOR_TEST

// ── 1. 签到头只发官方那几个 ──────────────────────────────────
check('traeCheckinHeaders：只发 Content-Type + Authorization + 5 个设备头', () => {
  const h = pack.traeCheckinHeaders(CRED, PRODUCT, CRED.uid)
  const keys = Object.keys(h).sort()
  assert.deepEqual(keys, [
    'Authorization', 'Content-Type', 'X-App-Version', 'X-Device-Brand',
    'X-Device-Id', 'X-Device-Type', 'X-OS-Version',
  ].sort(), '签到头必须对齐官方客户端（不再发 21 个多余头）')
  // 已删掉的几个关键头
  for (const k of ['X-Market-Client-Id', 'X-Market-User-Id', 'X-Lscbd-Aid',
    'X-Tt-Trace-Id', 'Vscode-Sessionid', 'Package-Type', 'X-Request-Id']) {
    assert.equal(k in h, false, `不该再发 ${k}（官方客户端签到路径没有）`)
  }
  assert.match(h['X-Device-Id'], /^\d{15}$/, '设备号仍是 uid 派生的 15 位纯数字')
  assert.equal(h['X-App-Version'], PRODUCT.ideVersion)
  assert.equal(h['X-Device-Brand'], PRODUCT.deviceBrand)
  assert.equal(h['X-Device-Type'], PRODUCT.deviceType)
  assert.equal(h['X-OS-Version'], PRODUCT.osVersion)
})

// ── 2. 产品对象有 deviceType / deviceCpu ─────────────────────
check('TraeProduct 有 deviceType / deviceCpu（与上游对齐）', () => {
  assert.equal(typeof PRODUCT.deviceType, 'string')
  assert.ok(PRODUCT.deviceType.length > 0)
  assert.equal(typeof PRODUCT.deviceCpu, 'string')
  assert.ok(PRODUCT.deviceCpu.length > 0)
})

// ── 3. 签到/领取 body 带 req_source ──────────────────────────
check('源码：status 与 claim 的 body 都带 req_source（TRAE_REQ_SOURCE=2）', () => {
  const src = stripComments(readSrc('trae-credits.ts'))
  const traeSrc = stripComments(readSrc('trae.ts'))
  assert.match(traeSrc, /export const TRAE_REQ_SOURCE = 2/, '必须定义 TRAE_REQ_SOURCE=2')
  // status
  assert.match(src, /TRAE_CHECKIN_STATUS_PATH[\s\S]{0,200}JSON\.stringify\(\{ req_source: TRAE_REQ_SOURCE \}\)/,
    '签到状态查询的 body 必须带 req_source')
  // claim
  assert.match(src, /TRAE_CHECKIN_CLAIM_PATH[\s\S]{0,200}JSON\.stringify\(\{ req_source: TRAE_REQ_SOURCE \}\)/,
    '签到领取的 body 必须带 req_source')
  // 余额请求也用常量（原来硬编码 2）
  assert.match(src, /require_usage: true, req_source: TRAE_REQ_SOURCE/,
    '余额请求体也应走同一常量')
  // 不再用 `{} as never` 伪造 product
  assert.ok(!/traeCheckinHeaders\(credential, \{\} as never/.test(src),
    '签到头必须传真实 product（不能再用 {} as never）')
})

console.log('channel-trae-checkin-headers: 全部通过（' + checks.length + ' 组）')