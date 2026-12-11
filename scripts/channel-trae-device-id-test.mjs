/**
 * TRAE 对话头的 `X-Device-Id` 必须是 **uid 派生的 15 位数字**，不能用登录生成的 32 位 hex。
 *
 *     node scripts/channel-trae-device-id-test.mjs
 *
 * ## 钉住的缺陷（上游 #1174 / #1178 实测对照，本 fork 直接复现）
 *
 * | `X-Device-Id` | 结果 |
 * |---|---|
 * | 32 位 hex（登录时生成，旧的 `credential.device_id`）| **稳定 4011** |
 * | `deriveDeviceId15(uid)`，15 位数字 | HTTP 200 + 正常 SSE |
 *
 * 4011 是**按账号**的时间维度限流，且是**流内**下发（HTTP 仍是 200）—— 只看状态码
 * 会误判成「成功但没内容」，用户看到的是「插件坏了」而官方桌面端正常。
 *
 * 签到头（`traeCheckinHeaders`）一直用派生值，故**只有对话这条腿坏**；这正是
 * 「软件能用、插件不能」的形态来源。
 *
 * ## 为什么用**固定 uid + 期望值**钉
 *
 * `deriveDeviceId15` 是确定性派生（seededDigits），对同一 uid 恒定 ⇒ 可以直接断言
 * 「15 位、全数字、同一 uid 两次一致、不同 uid 不同」，不需要真机。
 *
 * ## 输入 / 输出
 *
 * - 输入：`pack.js` 导出的 `traeSOLOHeaders` / `traeCheckinHeaders`，
 *   以及 `TRAE_PRODUCT_FOR_TEST`。
 * - 输出：5 组断言；全过打印 `channel-trae-device-id: 全部通过`。
 * - 边界：纯本地、不发网络、不碰真凭据（用合成的 TraeCredential）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-traedv-'))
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
const product = pack.TRAE_PRODUCT_FOR_TEST

/**
 * 合成凭据：故意带一个 32 位 hex 的 device_id，模拟登录生成值。
 *
 * ⚠️ 这里全部用**合成的** uid / device_id / machine_id —— 不得写入任何真实账号的
 * 标识符（uid、设备指纹都是账号可追踪信息）。
 */
const credential = (uid) => ({
  access_token: 'test-token',
  refresh_token: 'test-refresh',
  expires_at: '0',
  api_host: undefined,
  uid,
  machine_id: '0123456789abcdef0123456789abcdef',
  device_id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
})

const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

// ── 1. 核心：对话头不得下发 32 位 hex ──────────────────────────
check('对话头的 X-Device-Id 必须是 15 位纯数字，不是 32 位 hex', () => {
  const h = pack.traeSOLOHeaders(credential('7000000000000001'), product, true, 0)
  const id = h['X-Device-Id']
  assert.ok(id !== undefined, '必须下发 X-Device-Id')
  assert.match(id, /^\d{15}$/, `必须是 15 位纯数字（实测 32hex 会稳定触发 4011），实际 ${id}`)
  assert.notEqual(id, 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    '不得再下发登录生成的 32 位 hex')
})

// ── 2. 与签到头同源（两条腿必须一致）─────────────────────────
check('对话头与签到头用的是同一个派生设备号', () => {
  const uid = '7000000000000001'
  const chat = pack.traeSOLOHeaders(credential(uid), product, true, 0)['X-Device-Id']
  const checkin = pack.traeCheckinHeaders(credential(uid), product, uid)['X-Device-Id']
  assert.equal(chat, checkin,
    '两处必须同源：签到头一直是对的，对话头曾是 32hex')
})

// ── 3. 确定性：同 uid 恒定 ───────────────────────────────────
check('同一 uid 的派生设备号必须恒定', () => {
  const uid = '7000000000000001'
  const a = pack.traeSOLOHeaders(credential(uid), product, true, 0)['X-Device-Id']
  const b = pack.traeSOLOHeaders(credential(uid), product, true, 0)['X-Device-Id']
  assert.equal(a, b, '同一账号每次必须同一设备号，否则等于每轮换设备')
})

// ── 4. 不同 uid 必须隔离（多账号不共设备号）───────────────────
check('不同 uid 必须得到不同设备号', () => {
  const a = pack.traeSOLOHeaders(credential('7000000000000001'), product, true, 0)['X-Device-Id']
  const b = pack.traeSOLOHeaders(credential('7000000000000002'), product, true, 0)['X-Device-Id']
  assert.notEqual(a, b, '多账号共用一个设备号会互相抢「每设备」配额')
})

// ── 5. uid 缺失时回落旧值（派生需要种子，不能瞎派）─────────────
check('uid 缺失时回落到登录 device_id，而不是派生出通用值', () => {
  const h = pack.traeSOLOHeaders(credential(''), product, true, 0)
  assert.equal(h['X-Device-Id'], 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    '没有 uid 作种子时派生值会对所有账号相同，反而更糟 ⇒ 必须回落')
})

console.log('channel-trae-device-id: 全部通过（' + checks.length + ' 组）')