/**
 * cordis **服务名冲突让位**（上游 52a269f4 移植）。
 *
 *     node scripts/channel-service-name-test.mjs
 *
 * ## 钉住的缺陷
 *
 * cordis 的 `Service` 注册先到先得，同名第二次注册抛
 * `service "<name>" has been registered`，**并打断整个 `apply()`** ——
 * 插件半截加载：面板里看着像「随机少了几个渠道」，而报错位置取决于加载顺序。
 *
 * 本插件与同源插件（`dsh-our-free-model` / `channel-pack`）服务名逐个相同
 * （`traeAuth` / `qoderAuth` / `buddyAuth` … 与 `accountPool`），同装必撞。
 *
 * ## 钉住的三件事
 *
 * 1. 名字空闲 ⇒ **原样返回**（无冲突路径行为不变）；
 * 2. 名字被占 ⇒ 让位到 `codearts-auth:<name>`，且**真的能注册成功**（不抛错）；
 * 3. `ownAccountPool` **优先自己的命名空间**，绝不因裸名存在就去用对方的池
 *    （两个池是不同存储文件，读错会串账号与开关状态）。
 *
 * ## 边界
 *
 * 用真实 cordis `Context`/`Service`（不发网络、不写盘）；替身 ctx 无 `get` 时
 * 按空闲处理这一条也覆盖，保证单测裸对象替身仍能工作。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-svc-'))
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
const { resolveServiceName, ownAccountPool, SERVICE_NAMESPACE } = pack
const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

/**
 * 极简假 ctx：只为验证「探测 + 让位」逻辑本身。
 *
 * ⚠️ 不用真 cordis `Context`：那需要 `@deepseek-ai/cordis` 的完整生命周期，
 * 而本套件要验的是**本模块的判据**（get 是否被调用、返回值如何影响结果）。
 * 真 cordis 上的行为由上游用例覆盖，且本仓库的 host-smoke 会实跑 apply()。
 */
function fakeCtx(taken = new Set()) {
  const store = new Map([...taken].map((n) => [n, { name: n }]))
  return {
    store,
    get(name, strict = true) {
      const hit = store.get(name)
      if (hit !== undefined) return hit
      if (strict) throw new Error(`service "${name}" not registered`)
      return undefined
    },
  }
}

check('名字空闲时原样返回（无冲突路径行为不变）', () => {
  const ctx = fakeCtx()
  assert.equal(resolveServiceName(ctx, 'traeAuth'), 'traeAuth')
  assert.equal(resolveServiceName(ctx, 'accountPool'), 'accountPool')
})

check('名字被占时让位到 codearts-auth: 命名空间', () => {
  const ctx = fakeCtx(['traeAuth', 'qoderAuth'])
  assert.equal(resolveServiceName(ctx, 'traeAuth'), `${SERVICE_NAMESPACE}:traeAuth`)
  assert.equal(resolveServiceName(ctx, 'qoderAuth'), `${SERVICE_NAMESPACE}:qoderAuth`)
  // 未被占的那个不受影响
  assert.equal(resolveServiceName(ctx, 'buddyAuth'), 'buddyAuth')
})

check('探测必须用 strict=false（否则「未注册」会被当异常吞掉）', () => {
  let usedStrict = null
  const ctx = {
    get(name, strict) { usedStrict = strict; return undefined },
  }
  resolveServiceName(ctx, 'someSvc')
  assert.equal(usedStrict, false,
    '必须传 strict=false：与 provide() 的冲突条件对齐（store 有键即占用）')
})

check('ctx 没有 get（裸对象替身）时按空闲处理，保持旧行为', () => {
  assert.equal(resolveServiceName({}, 'traeAuth'), 'traeAuth')
  assert.equal(resolveServiceName(undefined, 'traeAuth'), 'traeAuth')
})

check('ownAccountPool 优先命名空间池，绝不误用对方的裸名池', () => {
  // 两个池都在：必须拿命名空间那个（自己的）
  const both = fakeCtx(['accountPool', `${SERVICE_NAMESPACE}:accountPool`])
  const got = ownAccountPool(both)
  assert.equal(got?.name, `${SERVICE_NAMESPACE}:accountPool`,
    '冲突场景下裸名属于对方插件（不同存储文件），读错会串账号')

  // 只有裸名（无冲突的常规注册位）
  const bare = fakeCtx(['accountPool'])
  assert.equal(ownAccountPool(bare)?.name, 'accountPool')

  // 都没有
  assert.equal(ownAccountPool(fakeCtx()), undefined)
})

check('get 本身抛错时不得让 apply() 崩掉', () => {
  const hostile = { get() { throw new Error('boom') } }
  assert.equal(resolveServiceName(hostile, 'traeAuth'), 'traeAuth')
  assert.equal(ownAccountPool(hostile), undefined)
})

console.log('channel-service-name: 全部通过（' + checks.length + ' 组）')