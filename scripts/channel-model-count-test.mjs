/**
 * 卡片统计与折叠详情的**模型总数必须同源**。
 *
 *     node scripts/channel-model-count-test.mjs
 *
 * ## 钉住的缺陷（现场形态：同一个卡片上三个数字互不相同）
 *
 * 设置页的 buddy 卡片曾经同时显示：
 *
 * ```
 * 模型 9/26        ← provider.status（只数 listAllModels()）
 * 模型 (27)        ← model.list（目录 + 两类补充）
 * 已开启 9/27      ← 同上
 * ```
 *
 * 根因：`model.list` 会把**两类目录外条目**补进它返回的列表 ——
 *  1. 黑名单里、但不在目录中的 id（模型后来下架，仍要能在设置页看到并重新打开）；
 *  2. `dead` 表里的 id（`withDeadModelPruning` 会把它们从目录两侧剔除）。
 *
 * 而 `provider.status` 原先**只数目录长度** ⇒ 卡片头永远比折叠标题少（差 1~N）。
 *
 * ## 为什么这样测
 *
 * 缺陷是「两条 RPC 用了两套算法」，离线桩里没有真实目录/真账号，
 * 故把**两条算法各自复刻一遍**喂同一组合成数据，断言输出必须相等。
 * 这样即使将来某边改了补回规则而另一边没跟，用例会立刻红。
 *
 * ## 输入 / 输出
 *
 * - 输入：`channel-pack-rpc.ts` 源码（断言两条路径都做了补回）+ 算法复刻。
 * - 输出：4 组断言；全过打印 `channel-model-count: 全部通过`。
 * - 边界：纯本地、不发网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(
  new URL('../vendor/channel-pack/src/channel-pack-rpc.ts', import.meta.url), 'utf8')

const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

/**
 * 两条 RPC 的计数算法复刻。
 *
 * ⚠️ 必须与源码保持同构：新增补回类型时，这里和源码要一起改
 *（下面的源码级断言会盯住「两边都提到 dead 与黑名单」）。
 */
function statusCount(catalog, disabledMap, dead) {
  const known = new Set(catalog)
  const extraDisabled = Object.keys(disabledMap).filter((id) => disabledMap[id] === true && !known.has(id))
  const deadIds = [...dead].filter((id) => !known.has(id))
  const extras = new Set([...extraDisabled, ...deadIds])
  const total = catalog.length + extras.size
  let disabled = catalog.filter((id) => disabledMap[id] === true).length + extraDisabled.length
  return { total, enabled: total - disabled }
}

function listCount(catalog, disabledMap, dead) {
  const rows = [...catalog]
  const known1 = new Set(rows)
  for (const id of Object.keys(disabledMap)) if (disabledMap[id] === true && !known1.has(id)) rows.push(id)
  const known2 = new Set(rows)
  for (const id of dead) if (!known2.has(id)) rows.push(id)
  return { total: rows.length, enabled: rows.filter((id) => disabledMap[id] !== true).length }
}

// ── 1. 核心：三种场景下两条路径必须给出同一组数字 ─────────────
check('三种目录形态下，卡片头与折叠详情的数字必须一致', () => {
  const cases = [
    {
      name: '全部在目录内',
      catalog: ['a', 'b', 'c', 'd', 'e'],
      disabled: { b: true },
      dead: new Set(),
    },
    {
      name: '有目录外黑名单条目（模型已下架但被关过）',
      catalog: ['a', 'b', 'c', 'd', 'e'],
      disabled: { b: true, ghost: true },
      dead: new Set(),
    },
    {
      name: '有 dead 条目',
      catalog: ['a', 'b', 'c'],
      disabled: { a: true },
      dead: new Set(['zombie']),
    },
    {
      name: '黑名单与 dead 重叠（同一 id 两处都在）',
      catalog: ['a', 'b'],
      disabled: { both: true },
      dead: new Set(['both']),
    },
  ]
  for (const c of cases) {
    const s = statusCount(c.catalog, c.disabled, c.dead)
    const l = listCount(c.catalog, c.disabled, c.dead)
    assert.equal(s.total, l.total,
      `${c.name}：总数不一致（status=${s.total} / list=${l.total}）`)
    assert.equal(s.enabled, l.enabled,
      `${c.name}：已开启数不一致（status=${s.enabled} / list=${l.enabled}）`)
  }
})

// ── 2. dead 不得被算成「已关闭」────────────────────────────────
check('dead 计入总数，但不得计入「已关闭」', () => {
  const r = statusCount(['a', 'b'], {}, new Set(['zombie']))
  assert.equal(r.total, 3, 'dead 要占一行，所以计入总数')
  assert.equal(r.enabled, 3, 'dead 不是用户主动关的，不能被算成关闭')
})

// ── 3. 重叠时不得重复计数（否则总数又会差 1）────────────────────
check('同一 id 既在黑名单又在 dead 表时只占一行', () => {
  const r = statusCount([], { both: true }, new Set(['both']))
  assert.equal(r.total, 1, '按 id 去重后只应新增 1 行')
  assert.equal(r.enabled, 0, '该行既是关闭的')
})

// ── 4. 源码级：两条路径都必须真的做补回 ────────────────────────
check('源码里 provider.status 与 model.list 都要处理黑名单与 dead 补回', () => {
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const code = stripComments(src)
  // provider.status 段必须出现 extraDisabled 与 deadModelIdsFor
  assert.match(code, /const extraDisabled = Object\.keys\(disabledMap\)/,
    'provider.status 必须补回目录外的黑名单条目')
  assert.match(code, /deadModelIdsFor\(provider\)/,
    'provider.status 必须把 dead 计入总数')
  // model.list 段同样
  assert.match(code, /const known = new Set\(catalog\.map\(\(model\) => model\.id\)\)/,
    'model.list 必须按目录界定补回范围')
  // 两处补回规则必须都在（防止有人「简化」掉一边）
  const deadRefs = (code.match(/deadModelIdsFor\(/g) ?? []).length
  assert.ok(deadRefs >= 2, `dead 补回受两处使用（status 与 list），实际 ${deadRefs} 处`)
})


// ── 5. 源码级强断言：total 必须真的加上补回条目数 ──────────────
check('provider.status 的 total 表达式必须包含补回条目（不能只数目录）', () => {
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const code = stripComments(src)
  /**
   * ⚠️ 这条是**必须的**：前 4 组只是把算法复刻了一遍，即使源码退回
   * 「只数目录」它们照样全绿 —— 变异验证时实测到了这个假牙。
   * 这里钉**源码里的实际表达式**。
   */
  // ⚠️ 必须**限定在 provider.status 段内**取 `const total`：全文第一个
  // `const total =` 属于别的 RPC（如 bucket.totalUnits），会抓错。
  const start = code.indexOf("case 'provider.status'")
  assert.ok(start > 0, '找不到 provider.status 分支')
  const seg = code.slice(start, start + 4000)
  const m = seg.match(/const total = [^\n]*/)
  assert.ok(m !== null, 'provider.status 段内找不到 total 赋值')
  assert.match(m[0], /extras\.size|extraDisabled\.length|deadIds\.length/,
    `total 必须计入补回条目，实际：${m[0].trim()}`)
  // 且必须按 id 去重（否则同一 id 两处都在时会多算 1）
  assert.match(code, /const extras = new Set\(\[\.\.\.extraDisabled, \.\.\.deadIds\]\)/,
    '补回条目必须按 id 去重')
})

console.log('channel-model-count: 全部通过（' + checks.length + ' 组）')