/**
 * TRAE **按账号的会员权限**判定（上游 19d54b2f / 0e27657b 移植）。
 *
 *     node scripts/channel-trae-model-access-test.mjs
 *
 * ## 移植的是哪件事
 *
 * TRAE 目录里每个模型可带 `display_contact_config.access.data.identity_list`
 * ——**套餐身份白名单**。同一份目录对不同账号意味着不同的可用性：某账号的
 * 身份不在白名单里 ⇒ 调它必回 `1005`（"model config is empty"/套餐不含）。
 *
 * 旧实现把 1005 当作普通限流记进 `modelRateLimits`：UI 显示「限额重置」、
 * 冷却到期后又去重试一个**必然失败**的模型。本模块把 1005 独立记成
 * `membership`，并让目录/聚合按账号权限过滤。
 *
 * ## 钉住的四件事
 *
 * 1. `readTraeAllowedIdentities` 的**容错**：空名单 / 功能关闭 / 格式异常都
 *    必须返回 `undefined`（= 未声明，不推断无权限）——这是"宁放行不误杀"的核心。
 * 2. 身份在白名单内 ⇒ 可用；不在 ⇒ `membership`。
 * 3. 身份查询失败（`undefined`）⇒ **不能**当成"没权限"（报 `catalog-failed`）。
 * 4. `reject(1005)` 后 `restrictions` 报 `membership`，且**不写** `modelRateLimits`。
 *
 * ## 边界
 *
 * 纯内存、不发网络；`TraeModelAccess` 的 IO 全部由注入的 `sources` 提供。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-tma-'))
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
const { readTraeAllowedIdentities, TraeModelAccess } = pack
const checks = []
const check = async (name, fn) => { await fn(); checks.push(name) }

// ── 1. 白名单解析容错 ─────────────────────────────────────────
await check('readTraeAllowedIdentities：只有「enable=true 且非空整数数组」才算声明', async () => {
  const mk = (obj) => ({ display_contact_config: JSON.stringify(obj) })

  assert.deepEqual(
    readTraeAllowedIdentities(mk({ access: { enable: true, data: { identity_list: [0, 5, 1] } } })),
    [0, 5, 1], '正常白名单必须读出（注意 0 是合法身份）')

  assert.equal(readTraeAllowedIdentities(mk({ access: { enable: false, data: { identity_list: [0] } } })), undefined,
    '功能关闭 ⇒ 未声明')
  assert.equal(readTraeAllowedIdentities(mk({ access: { enable: true, data: { identity_list: [] } } })), undefined,
    '空名单 ⇒ 未声明（不能当成"谁都不能用"）')
  assert.equal(readTraeAllowedIdentities(mk({ access: { enable: true, data: { identity_list: ['x'] } } })), undefined,
    '非数字 ⇒ 未声明')
  assert.equal(readTraeAllowedIdentities(mk({ access: { enable: true, data: { identity_list: [-1] } } })), undefined,
    '负数 ⇒ 未声明')
  assert.equal(readTraeAllowedIdentities({ display_contact_config: 'not json' }), undefined,
    '坏 JSON ⇒ 未声明，不得抛错')
  assert.equal(readTraeAllowedIdentities({}), undefined, '缺字段 ⇒ 未声明')
})

// ── 2/3/4. 实例行为 ──────────────────────────────────────────
await check('按账号权限：在名单内可用、不在报 membership、查询失败报 catalog-failed', async () => {
  const models = [
    { id: 'free-model', name: 'free', usage: 'chat_completion' },                       // 无白名单 ⇒ 谁都能用
    { id: 'vip-model', name: 'vip', usage: 'chat_completion', allowedIdentities: [1, 2] },
  ]
  const access = new TraeModelAccess({
    accounts: () => [
      { id: 'acc-free', credentialRef: 'R_FREE', enabled: true },   // 身份 0
      { id: 'acc-vip', credentialRef: 'R_VIP', enabled: true },     // 身份 1
      { id: 'acc-unknown', credentialRef: 'R_UNK', enabled: true }, // 身份查询失败
    ],
    credential: async () => ({ access_token: 't' }),
    catalog: async () => models,
    payIdentity: async (credential, accountId) => {
      if (accountId === 'acc-free') return 0
      if (accountId === 'acc-vip') return 1
      return undefined   // acc-unknown：查询失败
    },
  })
  await access.refresh()

  // free-model：三个账号都能用 ⇒ 可用
  assert.equal(access.permitted('free-model'), true, '无白名单模型应对所有账号可用')

  // vip-model：acc-vip(1) 在白名单 ⇒ 有可用账号
  assert.equal(access.permitted('vip-model'), true, '身份 1 在白名单内 ⇒ 可用')

  const restrictions = access.restrictions('vip-model')
  const byAccount = Object.fromEntries(restrictions.map((r) => [r.accountId, r.reason]))
  assert.equal(byAccount['acc-free'], 'membership', '身份 0 不在 [1,2] ⇒ membership')
  assert.equal(byAccount['acc-unknown'], 'catalog-failed', '身份查询失败 ⇒ catalog-failed（不是 membership）')
  assert.equal(byAccount['acc-vip'], undefined, '身份 1 在白名单内 ⇒ 无限制')
})

await check('reject(1005) 记 membership，且不写 modelRateLimits', async () => {
  const rateLimits = {}
  const account = { id: 'acc-a', credentialRef: 'R_A', enabled: true, modelRateLimits: rateLimits }
  const access = new TraeModelAccess({
    accounts: () => [account],
    credential: async () => ({ access_token: 't' }),
    catalog: async () => [{ id: 'm', name: 'm', usage: 'chat_completion' }],
    payIdentity: async () => undefined,
  })
  await access.refresh()
  assert.equal(access.permitted('m'), true, '未拒绝前可用')

  access.reject('acc-a', 'm', Date.now() + 60_000)
  assert.equal(access.permitted('m'), false, '拒绝后应判为不可用')
  const reasons = access.restrictions('m').map((r) => r.reason)
  assert.deepEqual(reasons, ['membership'], '1005 必须是 membership 语义')
  assert.deepEqual(rateLimits, {}, '1005 **不得**写进 modelRateLimits（那是限流专用）')

  // 冷却到期后自动恢复
  access.reject('acc-a', 'm', Date.now() - 1)
  await access.refresh()
  assert.equal(access.permitted('m'), true, 'TTL 过后应恢复（且同内容刷新不清、到期会清）')
})

await check('routable 与 blockedByRateLimit：会员受限与普通冷却要能区分', async () => {
  const account = { id: 'acc-b', credentialRef: 'R_B', enabled: true, modelRateLimits: { m2: Date.now() + 60_000 } }
  const access = new TraeModelAccess({
    accounts: () => [account],
    credential: async () => ({ access_token: 't' }),
    catalog: async () => [
      { id: 'm1', name: 'm1', usage: 'chat_completion' },
      { id: 'm2', name: 'm2', usage: 'chat_completion' },
    ],
    payIdentity: async () => undefined,
  })
  await access.refresh()
  // m2 只是 429 冷却（仍在 modelRateLimits 里）⇒ 不是"会员受限"，应识别为限流
  assert.equal(access.blockedByRateLimit('m2'), true, '普通冷却应被识别为"稍后重试"')
  assert.equal(access.routable('m2'), false, '冷却中不可路由')
  assert.deepEqual(access.restrictions('m2'), [], '冷却不是目录级限制，不应出现在 restrictions 里')
})

console.log('channel-trae-model-access: 全部通过（' + checks.length + ' 组）')