/**
 * 账号列表「▲▼ 手动排序」的交互回归。
 *
 *     node scripts/channel-account-order-test.mjs
 *
 * ## 钉住什么
 *
 * `account.reorder`（服务端）要求把该 provider **全部**账号 id 的目标顺序整体发过去；
 * 界面在每条账号行左侧提供 ▲/▼：首行 ▲、末行 ▼ 必须禁用，点击发送的 orderedIds
 * 必须恰好是「交换相邻两项后的完整序列」，失败（如列表已过期）要回显错误并重拉列表，
 * 只有 1 个账号时不显示排序按钮。
 *
 * 用与 `channel-model-actions-test.mjs` 相同的 React 替身渲染真实 `client.js`
 * 的 `ChannelCard`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'

let bundle
const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('exports.__test = {', 'exports.__test = { ChannelCard, DICT,')
const window = { __ModuleLoader__: { load: value => { bundle = value } } }
new Function('window', source)(window)

let cursor = 0
const cells = []
const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  Fragment: 'fragment',
  useState(initial) {
    const index = cursor++
    if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
    return [cells[index], value => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
  },
  useRef(initial) {
    const index = cursor++
    return cells[index] ??= { current: initial }
  },
  useEffect() {},
  useMemo: callback => callback(),
  useCallback: callback => callback,
}
const { ChannelCard, DICT } = bundle.factory(() => react).__test

let rows = [
  { id: 'a', nickname: 'A', enabled: true, refreshable: true, expiresAt: 4102444800000 },
  { id: 'b', nickname: 'B', enabled: true, refreshable: true, expiresAt: 4102444800000 },
  { id: 'c', nickname: 'C', enabled: true, refreshable: true, expiresAt: 4102444800000 },
]
const calls = []
const errors = []
let fail = false
const props = {
  channel: { id: 'codearts', name: 'CodeArts', org: '测试', accent: '#C7000B', note: '' },
  status: { accounts: { total: 3, enabled: 3 }, models: { total: 0, disabled: 0 } },
  t: key => DICT.zh[key],
  onChanged: () => {},
  onError: (_channel, error) => errors.push(error.message),
  rpc: async (method, payload) => {
    calls.push({ method, payload })
    if (method === 'account.reorder') {
      if (fail) throw new Error('账号列表已变化，请刷新后重试')
      const byId = new Map(rows.map(row => [row.id, row]))
      rows = payload.orderedIds.map(id => byId.get(id))
      return {}
    }
    if (method === 'account.list') return { accounts: rows }
    return {}
  },
}

const render = () => { cursor = 0; return ChannelCard(props) }
const walk = (node, visitor) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, visitor)); return }
  if (!node || typeof node !== 'object') return
  visitor(node)
  walk(node.children, visitor)
}
const buttons = (tree, label) => {
  const found = []
  walk(tree, (node) => { if (node.type === 'button' && node.children.includes(label)) found.push(node) })
  return found
}
const settle = () => new Promise(resolve => setImmediate(resolve))

// 展开「账号」折叠区并写入 3 个账号（hook 顺序：0=open, 1=accounts）
cells[0] = 'accounts'
cells[1] = rows
render()

const up = () => buttons(render(), '▲')
const down = () => buttons(render(), '▼')

// ── 1. 箭头渲染与边界禁用 ───────────────────────────────────
assert.equal(up().length, 3, '每个账号行应有一个 ▲')
assert.equal(down().length, 3, '每个账号行应有一个 ▼')
assert.equal(up()[0].props.disabled, true, '首行 ▲ 必须禁用')
assert.equal(down()[2].props.disabled, true, '末行 ▼ 必须禁用')
assert.equal(up()[1].props.disabled, false)
assert.equal(down()[0].props.disabled, false)

// ── 2. 第 3 行上移：发送完整的目标顺序 ────────────────────────
up()[2].props.onClick()
await settle()
const reorder = calls.find(call => call.method === 'account.reorder')
assert.ok(reorder, '点击 ▲ 必须调用 account.reorder')
assert.deepEqual(reorder.payload, { provider: 'codearts', orderedIds: ['a', 'c', 'b'] },
  '必须把该 provider 全部账号按目标顺序整体发出（只交换相邻两项）')
assert.ok(calls.some(call => call.method === 'account.list'), '成功/失败后都要重拉账号列表')

// ── 3. 第 1 行下移 ────────────────────────────────────────────
calls.length = 0
rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
cells[1] = rows
render()
down()[0].props.onClick()
await settle()
assert.deepEqual(calls.find(call => call.method === 'account.reorder').payload,
  { provider: 'codearts', orderedIds: ['b', 'a', 'c'] })

// ── 4. 服务端拒绝（列表已过期）：错误回显 + 重拉列表 ─────────
calls.length = 0
rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
cells[1] = rows
fail = true
render()
up()[1].props.onClick()
await settle()
assert.deepEqual(errors, ['账号列表已变化，请刷新后重试'], '失败原因要交给 onError 回显')
assert.ok(calls.some(call => call.method === 'account.list'), '失败后必须重拉列表回到服务端顺序')

// ── 5. 只有一个账号时不显示排序按钮 ──────────────────────────
fail = false
rows = [{ id: 'a' }]
cells[1] = rows
assert.equal(up().length, 0, '单账号不显示排序按钮')
assert.equal(down().length, 0)

console.log('channel-account-order: 全部通过')
