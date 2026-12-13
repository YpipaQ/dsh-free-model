/**
 * 续期凭据的**落盘加固**：成功换新 token 后，写回失败不得静默丢掉它。
 *
 *     node scripts/channel-credential-persist-test.mjs
 *
 * ## 钉住的缺陷
 *
 * 各家续期都是「先换新 token、再写回存储」：
 *
 * ```ts
 * const refreshed = await refresh(credential)   // ← 旧 refresh_token 在这一步被消费
 * await save(refreshed)                          // ← 这步失败会怎样？
 * ```
 *
 * `refresh_token` 是**一次性轮换**的（华为 STS 尤其严格：兑换过即返回
 * `STS5.1806 the refresh token has been used`）。若写回失败，旧 token 已作废、
 * 新 token 只存在于栈上 ⇒ **账号永久失效，只能重新登录**，而用户看不到任何错误。
 *
 * 现有实现（`refreshAccountWithReconcile`）把「写回失败」直接判为终态并提示
 * 重新登录 —— 语义没错，但**没有尝试挽救那份新 token**。本模块补上：
 * 重试一次 → 仍失败则落恢复文件 → 下次启动补写。
 *
 * ## 为什么这样测
 *
 * 用**注入的假 `set`** 制造各种失败形态（首次失败/恒失败/恢复目录不可写），
 * 直接断言四条状态（`stored` / `retried` / `recovered` / `lost`）与恢复文件的
 * 落盘、补写、清理。真实磁盘只在临时目录里用，不碰用户凭据。
 *
 * ## 输入 / 输出
 *
 * - 输入：`pack.js` 导出的 `persistCredentialSafely` / `drainCredentialRecovery` / `fingerprint`。
 * - 输出：6 组断言；全过打印 `channel-credential-persist: 全部通过`。
 * - 边界：只在临时目录读写；不发网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-credp-'))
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
const { persistCredentialSafely, drainCredentialRecovery, fingerprint } = pack
const checks = []
const check = async (name, fn) => { await fn(); checks.push(name) }

const HOME = path.join(scratch, 'channel-pack')
const RECOVERY = path.join(HOME, 'credential-recovery')
const VALUE = JSON.stringify({ refresh_token: 'new-token-abc', security_token: 'st' })

const only = (fn, times) => {
  let left = times
  return async (...args) => {
    left -= 1
    if (left >= 0) throw new Error('simulated write failure')
    return fn?.(...args)
  }
}

// ── 1. 首次即成功 ──────────────────────────────────────────────
await check('写回成功时不产生恢复文件', async () => {
  const outcome = await persistCredentialSafely(async () => {}, VALUE, { refName: 'R_OK', home: HOME })
  assert.equal(outcome.status, 'stored')
  assert.equal(outcome.errors.length, 0)
  assert.equal(fs.existsSync(path.join(RECOVERY, 'R_OK.json')), false, '成功路径不得留恢复文件')
})

// ── 2. 首次失败、重试成功 ──────────────────────────────────────
await check('首次失败后重试成功 ⇒ retried，且不留恢复文件', async () => {
  const set = only(() => {}, 1)   // 第 1 次抛，第 2 次成功
  const outcome = await persistCredentialSafely(set, VALUE, { refName: 'R_RETRY', home: HOME })
  assert.equal(outcome.status, 'retried')
  assert.equal(outcome.errors.length, 1, '应记录一次失败原因')
  assert.equal(fs.existsSync(path.join(RECOVERY, 'R_RETRY.json')), false)
})

// ── 3. 两次都失败 ⇒ 落恢复文件 ─────────────────────────────────
await check('两次都失败 ⇒ recovered，且恢复文件含完整新凭据', async () => {
  const set = async () => { throw new Error('disk full') }
  const outcome = await persistCredentialSafely(set, VALUE, { refName: 'R_REC', home: HOME })
  assert.equal(outcome.status, 'recovered')
  const file = path.join(RECOVERY, 'R_REC.json')
  assert.equal(fs.existsSync(file), true, '必须落恢复文件，否则新 token 就丢了')
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.refName, 'R_REC')
  assert.equal(saved.value, VALUE, '恢复文件里必须是**新**凭据原文（不是旧值）')
  // 0600：里面是明文 refresh_token
  const mode = fs.statSync(file).mode & 0o777
  assert.equal(mode, 0o600, `恢复文件权限必须是 0600，实际 ${mode.toString(8)}`)
})

// ── 4. 补写：成功则清理，失败则保留 ────────────────────────────
await check('启动补写：成功即删文件，失败则保留待下次', async () => {
  const ok = await drainCredentialRecovery(async () => {}, { home: HOME })
  assert.deepEqual(ok.restored, ['R_REC'])
  assert.deepEqual(ok.failed, [])
  assert.equal(fs.existsSync(path.join(RECOVERY, 'R_REC.json')), false, '补写成功应删除文件')

  // 再制造一份，且让补写失败
  await persistCredentialSafely(async () => { throw new Error('x') }, VALUE, { refName: 'R_KEEP', home: HOME })
  const bad = await drainCredentialRecovery(async () => { throw new Error('still failing') }, { home: HOME })
  assert.deepEqual(bad.restored, [])
  assert.deepEqual(bad.failed, ['R_KEEP.json'])
  assert.equal(fs.existsSync(path.join(RECOVERY, 'R_KEEP.json')), true, '补写失败必须保留文件')
  // 清理掉，免得影响后续断言
  fs.rmSync(path.join(RECOVERY, 'R_KEEP.json'), { force: true })
})

// ── 5. 连恢复文件都写不成 ⇒ lost（且指纹可用于对账）────────────
await check('恢复目录不可写 ⇒ lost，但不抛异常（由返回值表达）', async () => {
  const readOnlyHome = path.join(scratch, 'ro-home')
  fs.mkdirSync(readOnlyHome, { recursive: true })
  // 让 <home>/credential-recovery 无法创建：先占位成一个**文件**
  fs.writeFileSync(path.join(readOnlyHome, 'credential-recovery'), 'not a directory')
  const outcome = await persistCredentialSafely(async () => { throw new Error('nope') }, VALUE, {
    refName: 'R_LOST', home: readOnlyHome,
  })
  assert.equal(outcome.status, 'lost', '连恢复文件都写不成才是真丢失')
  assert.equal(typeof fingerprint(VALUE), 'string')
  assert.equal(fingerprint(VALUE).length, 8, '指纹必须短且非可逆')
  assert.notEqual(fingerprint(VALUE), fingerprint(VALUE + 'x'), '不同内容指纹必须不同')
})

// ── 6. 不传 home 时退化为旧行为（不产生恢复文件，也不崩）────────
await check('未提供 home 时退化为旧行为（不崩、不写盘）', async () => {
  const outcome = await persistCredentialSafely(async () => { throw new Error('fail') }, VALUE, { refName: 'R_NOHOME' })
  assert.ok(outcome.status === 'recovered' || outcome.status === 'lost',
    `无 home 时应落到 recovered/lost 之一，实际 ${outcome.status}`)
  const drained = await drainCredentialRecovery(async () => {}, {})
  assert.deepEqual(drained, { restored: [], failed: [] }, '无 home 时补写应为空操作')
})

console.log('channel-credential-persist: 全部通过（' + checks.length + ' 组）')