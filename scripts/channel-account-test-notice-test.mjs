/**
 * 「测试」按钮的提示文案必须读**存在**的字段，并写明测的是哪个模型。
 *
 *     node scripts/channel-account-test-notice-test.mjs
 *
 * ## 钉住的两个缺陷
 *
 * 1. **字段名写错**（静默显示空白）：
 *    - 失败原因读 `value.error`，而 `RpcTestAccountResponse` 里的字段是
 *      **`message`** ⇒ 显示成「测试失败：」一个空冒号；
 *    - 成功耗时读 `value.ms` / `value.latencyMs`，而响应**根本没有**这两个字段
 *      ⇒ 显示成「连接正常（— ms）」。
 * 2. **不写模型名**（把「某个模型限流」误读成「整号废了」）：
 *    `pickTestModel` 的优先级是「显式指定 > **已有的限流标记** > 目录第一个」——
 *    点「测试」时会**刻意去测那个被限流的模型**（用户最关心的正是它恢复没有）。
 *    于是「测试失败」只说明**那个模型**还在限流，账号其余模型可能完全可用。
 *    不把 `modelId` 显示出来，用户会据「测试失败」去重新登录，方向完全错。
 *
 * ## 为什么测源码而不测渲染
 *
 * 该分支在浏览器里由 React 组件渲染，离线套件没有 DOM 运行时；能客观验的是
 * 「读了哪个字段」与「文案占位符是否齐备」，这两件事都在源码文本里确定。
 *
 * ## 输入 / 输出
 *
 * - 输入：`client.js` 源码文本。
 * - 输出：4 组断言；全过打印 `channel-account-test-notice: 全部通过`。
 * - 边界：纯本地、不发网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'

const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

// ── 1. 失败原因必须读 message，不得读不存在的 error ────────────
check('失败原因必须取 value.message（响应里没有 error 字段）', () => {
  assert.match(client, /value\?\.message/,
    '必须读 RpcTestAccountResponse.message')
  // 只在「测试按钮」这一段里禁止读 error —— 其它地方可能有合法用法，故限定窗口
  const start = client.indexOf("rpc('account.test'")
  assert.ok(start > 0, '找不到 account.test 调用')
  const window = client.slice(start, start + 2200)
  assert.ok(!/value\?\.error/.test(window),
    'account.test 的响应没有 error 字段，读它只会得到 undefined')
})

// ── 2. 耗时必须本地量，不得读不存在的 ms/latencyMs ─────────────
check('耗时必须在本地测量（响应无 ms / latencyMs 字段）', () => {
  const start = client.indexOf("rpc('account.test'")
  const window = client.slice(start, start + 2200)
  assert.ok(!/value\?\.ms\b/.test(window), '响应没有 ms 字段')
  assert.ok(!/value\?\.latencyMs\b/.test(window), '响应没有 latencyMs 字段')
  assert.match(window, /Date\.now\(\)/,
    '必须用本地时间戳算耗时，否则成功文案恒显示占位符')
})

// ── 3. 必须显示实际测试的模型 ─────────────────────────────────
check('提示必须写明实际测试的模型', () => {
  const start = client.indexOf("rpc('account.test'")
  const window = client.slice(start, start + 2400)
  assert.match(window, /value\?\.modelId/,
    '必须取 modelId —— 测试会刻意挑已限流标记指向的模型')
  /**
   * ⚠️ 必须钉**填入的实参**：第一版只查 `.replace('{model}'` 存在，
   * 把实参换成常量 `'—'`（= 不再显示真实模型）仍然通过 —— 变异验证时发现。
   */
  assert.match(window, /\.replace\('\{model\}', tested\)/,
    '必须把实测到的 modelId 填进文案，不能填常量')
})

// ── 4. 中英两套文案的占位符必须齐备 ───────────────────────────
check('中英文案都带 {model}，且各自占位符齐全', () => {
  const zhOk = client.match(/'chan\.test\.ok': '([^']*)'/)
  const zhFail = client.match(/'chan\.test\.failed': '([^']*)'/)
  const enOk = client.match(/'chan\.test\.ok': '([^']*)'/)
  assert.ok(zhOk && zhFail, '缺少中文文案')
  assert.match(zhOk[1], /\{ms\}/, '成功文案缺 {ms}')
  assert.match(zhOk[1], /\{model\}/, '成功文案缺 {model}')
  assert.match(zhFail[1], /\{reason\}/, '失败文案缺 {reason}')
  assert.match(zhFail[1], /\{model\}/, '失败文案缺 {model}')
  // 英文条目必须同样齐备（client-lint 只查键存在，不查占位符）
  const enLines = [...client.matchAll(/'chan\.test\.(ok|failed)': '([^']*)'([^']*)'/g)]
  assert.ok(enLines.length >= 2, '应至少有两处文案定义（中/英）')
  for (const m of enLines) {
    const text = m[2]
    if (m[1] === 'ok') assert.match(text, /\{model\}/, `成功文案缺 {model}：${text}`)
    else assert.match(text, /\{model\}/, `失败文案缺 {model}：${text}`)
  }
})

console.log('channel-account-test-notice: 全部通过（' + checks.length + ' 组）')