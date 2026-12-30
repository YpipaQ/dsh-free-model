/**
 * issue #2 缺陷修复的行为回归（空白消息 / Qoder 112 / 无痕隔离 /
 * OfficeAce 未开通摘要 / 测试选模 / MiniMax 签名与身份 / 豆包刷新）。
 *
 *     node scripts/channel-issue2-fixes-test.mjs
 *
 * 输入：`pack.js` 导出的纯函数与真实序列化器；全部本地、不发网络、不花额度。
 * 输出：逐项 `ok`，全过打印 `channel-issue2-fixes: 全部通过`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-issue2-'))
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
const check = async (name, fn) => { await fn(); checks.push(name); console.log('ok  ' + name) }

// ① Qoder 112 / pricingUrl → 额度类
await check('Qoder 112 与 pricingUrl 都归额度类，110 兼容不变', async () => {
  assert.equal(pack.isBillingBusinessCode(110), true)
  assert.equal(pack.isBillingBusinessCode('110'), true)
  assert.equal(pack.isBillingBusinessCode(112), true)
  assert.equal(pack.isBillingBusinessCode('112'), true)
  assert.equal(pack.isBillingBusinessCode(113), false)
  assert.equal(pack.looksLikeBillingError('{"pricingUrl":"https://qoder.com.cn/pricing"}'), true)
  assert.equal(pack.looksLikeBillingError('Billing daily count exceeded'), true)
  assert.equal(pack.looksLikeBillingError('normal chatting about pricing'), false)
  assert.equal(pack.BILLING_BUSINESS_CODE, '110', '旧单码导出保持向后兼容')
})

// ② 空白 wire 消息过滤（六处序列化出口）
await check('空白 assistant/system 被丢弃，带 tool_calls 的 assistant 与空 user 保留', async () => {
  const msgs = [
    { role: 'system', content: '   ' },
    { role: 'assistant', content: '', source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'only thinking' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'Read', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: 'ok' }] },
    { role: 'user', content: '' },
  ]
  const outputs = [
    pack.serializeOpenAiCompatMessagesForTest(msgs, undefined),
    pack.serializeBuddyMessagesForTest(msgs, undefined, 'codebuddy'),
    pack.serializeLobsteraiMessagesForTest(msgs, undefined),
    pack.serializeLlmMessagesForTest(msgs),
    pack.serializeTraeMessagesForTest(msgs, undefined),
    pack.toAccioWireMessagesForTest(msgs),
  ]
  for (const wire of outputs) {
    const assistants = wire.filter((m) => m.role === 'assistant')
    assert.equal(assistants.length, 1, '空白/纯思考 assistant 应被丢弃，仅保留带 tool_calls 的那条')
    assert.ok(Array.isArray(assistants[0].tool_calls) && assistants[0].tool_calls.length === 1)
    assert.equal(wire.filter((m) => m.role === 'system').length, 0, '空 system 应被丢弃')
    assert.equal(wire.filter((m) => m.role === 'tool').length, 1, '工具结果必须保留')
  }
  // 共享过滤器本身不丢空 user（Accio 因自身的 hasOwn 判据本来就不会产出空 user）。
  assert.equal(pack.isBlankWireMessage({ role: 'user', content: '' }), false, '空 user 不属于空白消息')
  assert.equal(pack.isBlankWireMessage({ role: 'assistant', content: '  ' }), true)
  assert.equal(pack.isBlankWireMessage({ role: 'assistant', content: null, tool_calls: [{ id: 'c1' }] }), false,
    '带 tool_calls 的 assistant 即使 content 为 null 也必须保留')
  assert.equal(pack.isBlankWireMessage({ role: 'system', content: '' }), true)
  const kept = pack.dropBlankWireMessages([
    { role: 'assistant', content: '' },
    { role: 'user', content: '' },
    { role: 'system', content: '   ' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1' }] },
  ])
  assert.equal(kept.length, 2)
})

// ③ 无痕隔离参数与 profile 清理
await check('Chromium 每次独立 --user-data-dir；Firefox 用 -private-window；旧 profile 才清理', async () => {
  const args = pack.incognitoWindowArgs('/usr/bin/chrome.exe', 'https://auth.example/x', '/tmp/prof-1')
  assert.deepEqual(args, ['--user-data-dir=/tmp/prof-1', '--incognito', '--new-window', 'https://auth.example/x'])
  const ff = pack.incognitoWindowArgs('/usr/bin/firefox.exe', 'https://auth.example/x', '/tmp/prof-1')
  assert.deepEqual(ff, ['-private-window', 'https://auth.example/x'])
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-prof-'))
  const fresh = path.join(base, 'dsh-officeace-login-fresh')
  const old = path.join(base, 'dsh-officeace-login-old')
  fs.mkdirSync(fresh); fs.mkdirSync(old)
  const oldTime = new Date(Date.now() - 7 * 3600 * 1000)
  fs.utimesSync(old, oldTime, oldTime)
  const made = pack.prepareIncognitoProfileDir(Date.now(), base)
  assert.ok(path.basename(made).startsWith('dsh-officeace-login-'))
  assert.ok(fs.existsSync(made), '新 profile 目录必须创建')
  assert.ok(fs.existsSync(fresh), '6 小时内的 profile 不得被删（可能仍在用）')
  assert.ok(!fs.existsSync(old), '超过 6 小时的遗留 profile 应被清理')
  fs.rmSync(base, { recursive: true, force: true })
})

// ④ 测试选模渠道偏好
await check('pickTestModel：显式 > 限流标记 > 渠道偏好 > 目录首项', async () => {
  const entry = { id: 'a', provider: 'qodercn', nickname: 'a', enabled: true, credentialRef: 'R', createdAt: 1, refreshable: true }
  assert.equal(pack.pickTestModel(entry, ['auto', 'qfmodel', 'qmodel_38max'], undefined), 'qfmodel')
  assert.equal(pack.pickTestModel(entry, ['auto', 'dmodel'], undefined), 'auto')
  assert.equal(pack.pickTestModel({ ...entry, modelRateLimits: { dmodel: 1 } }, ['auto', 'qfmodel'], undefined), 'dmodel')
  assert.equal(pack.pickTestModel(entry, ['auto', 'qfmodel'], 'custom'), 'custom')
  const oa = { ...entry, provider: 'officeace' }
  assert.equal(pack.pickTestModel(oa, ['glm-5.3', 'glm-5.2'], undefined), 'glm-5.2')
  const mm = { ...entry, provider: 'minimax' }
  assert.equal(pack.pickTestModel(mm, ['MiniMax-M2.7', 'MiniMax-M3'], undefined), 'MiniMax-M3')
})

// ⑤ OfficeAce 未开通摘要与正常桶
await check('OfficeAce 无桶响应归一为 unsubscribed，不再当查询失败', async () => {
  const empty = pack.normalizeOfficeAceSubscription({ skus: [], bonus_skus: [] })
  assert.equal(empty.unsubscribed, true)
  assert.equal(empty.creditGroups.length, 0)
  assert.equal(empty.totalCredits, 0)
  const normal = pack.normalizeOfficeAceSubscription({
    skus: [{ sku_name: '套餐', sku_code: 'S1', quotas: [{ sku_attr_code: 'officeace_points', sku_value: 10, current_value: 3 }] }],
  })
  assert.equal(normal.unsubscribed, undefined)
  assert.equal(normal.totalCredits, 7)
})

// ⑥ MiniMax 官方签到签名
await check('MiniMax 签到请求带官方 query 与 yy / x-timestamp / x-signature 头', async () => {
  const product = {
    id: 'minimax', apiHost: 'https://agent.minimax.cn', region: 'cn', displayName: 'MiniMax Code',
  }
  const credential = { access_token: 'tok', real_user_id: 'REAL1', user_id: 'UID1' }
  const req = pack.buildMinimaxSignedSigninRequest(product, credential, '/minimax-cloud/api/v1/signin/claim', 'POST', '{}', {
    timezoneId: 'Asia/Shanghai', nowMs: 1_700_000_000_000, timezoneOffsetSeconds: 28800,
  })
  const url = new URL(req.url)
  assert.equal(url.searchParams.get('device_platform'), 'web')
  assert.equal(url.searchParams.get('biz_id'), '3')
  assert.equal(url.searchParams.get('user_id'), 'REAL1', '优先 real_user_id')
  assert.equal(url.searchParams.get('timezone_id'), 'Asia/Shanghai')
  // 网页形状（上游 2026-12-30 实测：桌面形状会「合成成功」但积分不到账）
  assert.equal(url.searchParams.get('client'), 'web')
  assert.equal(url.searchParams.get('browser_name'), 'Chrome')
  assert.equal(url.searchParams.get('os_name'), 'macOS')
  assert.equal(url.searchParams.get('desktop_version'), '0.6.12')
  assert.ok(url.searchParams.get('uuid')?.length === 36, 'uuid 应为网页形状的 UUID')
  assert.ok(/^\d{8}$/.test(url.searchParams.get('device_id') ?? ''), 'device_id 应为 8 位数字')
  const another = pack.buildMinimaxSignedSigninRequest(product, credential, '/minimax-cloud/api/v1/signin/claim', 'POST', '{}', {
    timezoneId: 'Asia/Shanghai', nowMs: 1_700_000_000_000, timezoneOffsetSeconds: 28800,
  })
  const url2 = new URL(another.url)
  const otherUser = pack.buildMinimaxSignedSigninRequest(product, { access_token: 'tok', real_user_id: 'REAL2', user_id: 'UID2' }, '/minimax-cloud/api/v1/signin/claim', 'POST', '{}', {
    timezoneId: 'Asia/Shanghai', nowMs: 1_700_000_000_000, timezoneOffsetSeconds: 28800,
  })
  assert.equal(url2.searchParams.get('uuid'), url.searchParams.get('uuid'), '同账号 uuid 稳定')
  assert.notEqual(new URL(otherUser.url).searchParams.get('uuid'), url.searchParams.get('uuid'), '不同账号 uuid 不同')
  assert.equal(req.headers.get('yy')?.length, 32)
  assert.equal(req.headers.get('x-timestamp'), '1700000000')
  assert.equal(req.headers.get('x-signature')?.length, 32)
  assert.match(req.headers.get('User-Agent') ?? '', /^Mozilla\/5\.0 /, '网页形状用浏览器 UA')
  const fallback = pack.buildMinimaxSignedSigninRequest(product, { access_token: 'tok', user_id: 'UID1' }, '/minimax-cloud/api/v1/signin/status', 'GET', undefined, {
    timezoneId: 'Asia/Shanghai', nowMs: 1_700_000_000_000,
  })
  assert.equal(new URL(fallback.url).searchParams.get('user_id'), 'UID1', '缺 real_user_id 时回退 user_id')
  assert.throws(
    () => pack.buildMinimaxSignedSigninRequest(product, { access_token: 'tok' }, '/minimax-cloud/api/v1/signin/status', 'GET', undefined, { timezoneId: 'Asia/Shanghai' }),
    /user_id/,
    '缺两种 user_id 必须失败关闭，不得退回裸 Bearer',
  )
})

// ⑦ 身份字段续期继承
await check('MiniMax 续期继承 nickname / user_id / real_user_id', async () => {
  const prev = { access_token: 'old', refresh_token: 'R1', expires_at: '1', nickname: 'N', user_id: 'U', real_user_id: 'RU' }
  const next = pack.inheritMinimaxIdentity({ access_token: 'new', refresh_token: 'R2', expires_at: '2', token_type: 'Bearer' }, prev)
  assert.equal(next.access_token, 'new')
  assert.equal(next.refresh_token, 'R2')
  assert.equal(next.nickname, 'N')
  assert.equal(next.user_id, 'U')
  assert.equal(next.real_user_id, 'RU')
})

// ⑧ 身份响应解析
await check('MiniMax 身份解析拒绝非零 code 与哨兵 realUserID，接受合法 name', async () => {
  assert.equal(pack.parseMinimaxUserIdentity({ statusInfo: { code: 1 }, userInfo: { name: 'x' } }), undefined)
  assert.equal(pack.parseMinimaxUserIdentity({ statusInfo: { code: 0 }, userInfo: { name: '', realUserID: '0' } }), undefined)
  const ok = pack.parseMinimaxUserIdentity({ statusInfo: { code: 0 }, data: { userInfo: { name: '小明', userID: 'U', realUserID: 'RU' } } })
  assert.deepEqual(ok, { name: '小明', userId: 'U', realUserId: 'RU' })
})

// ⑨ 豆包 refreshCatalog 存在且强制刷新
await check('DoubaoAdapter 暴露 refreshCatalog 并走 refreshRemoteModels(true)', async () => {
  const src = fs.readFileSync(new URL('../vendor/channel-pack/src/doubao-adapter.ts', import.meta.url), 'utf8')
  assert.match(src, /async refreshCatalog\(\): Promise<void> \{[\s\S]{0,120}refreshRemoteModels\(true\)/)
  assert.match(src, /refresh: \(\) => this\.refreshRemoteModels\(true\)/)
})

// ⑩ OfficeAce 测试适配器分派 + 登录查重参数 + refName 兼容写入（源码级钉子）
await check('OfficeAce 探测分派与查重/兼容写入接线到位', async () => {
  const read = (rel) => fs.readFileSync(new URL(`../vendor/channel-pack/src/${rel}`, import.meta.url), 'utf8')
  const probe = read('account-probe.ts')
  assert.match(probe, /entry\.provider === OFFICEACE\.id/, '探测分派必须有 OfficeAce 分支')
  assert.match(probe, /new OfficeAceAdapter\(\{[\s\S]{0,200}credentialProvider/, 'OfficeAce 探测必须注入目标账号凭据')
  const rpc = read('channel-pack-rpc.ts')
  assert.match(rpc, /findAccountIdByIdentityField\([\s\S]{0,120}OFFICEACE\.id, 'accountId', cloudId, accountId/)
  assert.match(rpc, /未开通 OfficeAce 套餐/, '未开通套餐必须给出明确文案')
  const auth = read('officeace-auth.ts')
  assert.match(auth, /writeStoredCredential\(credential, options\.refName\)/, '兼容文件写入必须带 refName')
})

fs.rmSync(scratch, { recursive: true, force: true })
console.log(`\nchannel-issue2-fixes: 全部通过（${checks.length} 组）`)
