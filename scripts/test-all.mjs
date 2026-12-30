/**
 * Run every offline suite in one command.
 *
 *     node scripts/test-all.mjs [--only <name>]
 *
 * These are the checks that need no network and spend no account quota: each one
 * mounts the real module against a local stand-in. The live end-to-end run — a
 * real profile, a real channel login — is a deliberate act and is not here.
 *
 * Upstream ran 45 suites over the free lane, the co-paid lane, the aggregate
 * lane, the token savers and the standalone product. This fork keeps the ones
 * that still have a subject: the browser half's registration/copy/style
 * contracts, the host's whole HTTP surface, the request fence, the egress
 * outlet, the gateway relay, and the absorbed channel pack itself.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptsDir = fileURLToPath(new URL('.', import.meta.url))
const options = { only: null }
for (let index = 2; index < process.argv.length; index += 1) {
  const flag = process.argv[index]
  if (flag !== '--only' || !process.argv[index + 1] || process.argv[index + 1].startsWith('--')) {
    console.error(`usage: node scripts/test-all.mjs [--only <name>] (invalid ${flag})`)
    process.exit(1)
  }
  options[flag.slice(2)] = process.argv[++index]
}
const { only } = options

const suites = [
  // The manifest is what DSH's loader reads before importing anything: it must
  // claim the host generations this build accepts, including the one running
  // the suite. A stale range refuses the whole bundle (incompatible-version).
  ['manifest-version', 'version-test.mjs', []],
  // The browser half: it registers, every copy key exists in both languages, and
  // every style rule it declares is reachable from the code.
  ['client-lint', 'client-lint.mjs', []],
  // ...and it actually renders: the four pages against host-shaped payloads, so a
  // page that still referenced a deleted component cannot pass.
  ['client-render', 'client-render-test.mjs', []],
  // The host half: the whole /api/our-free-model surface, mounted offline, plus
  // the routes the removed features must no longer answer.
  ['host-smoke', 'host-smoke-test.mjs', []],
  // The host modules that carry their own contracts.
  ['trust', 'trust-test.mjs', []],
  ['chan-relay', 'chan-relay-test.mjs', []],
  ['egress', 'egress-test.mjs', []],
  // The absorbed pack: mount, provider set, credits, image pricing, proxy rules.
  ['channel-pack', 'channel-pack-test.mjs', []],
  // ...and the metadata it feeds the picker: effort tables, context windows, and
  // the declared effort order. These are silent-mismatch defects — a wrong value
  // shows up as a missing effort or a mysteriously truncated long session, never
  // as an error pointing at the declaration.
  ['channel-model-metadata', 'channel-model-metadata-test.mjs', []],
  // ...and the catalog plumbing: broadcast on landing, "complete" vs "got", and
  // the bounded cold-start prewarm. All three fail silently — the user sees
  // "fewer models" or "only fixed by a restart", never an error.
  ['channel-catalog', 'channel-catalog-test.mjs', ['--experimental-strip-types']],
  // ...and, behaviourally: a partial catalog must heal on the next read. This is
  // the layer that catches "complete was passed correctly but the short-circuit
  // still swallowed the retry" — the defect the unit-level checks cannot see.
  ['channel-catalog-heal', 'channel-catalog-heal-test.mjs', []],
  // ...and the gateway's own contract fixes: the source kind must match dsh-llm's
  // module-augmented vocabulary, and the Cline models.dev loader must be a
  // conditional request with a 304 fallback (never a silent empty catalog).
  ['channel-gateway-source', 'channel-gateway-source-test.mjs', []],
  ['channel-cline-dev', 'channel-cline-dev-test.mjs', ['--experimental-strip-types']],
  // The ported OfficeAce channel: its "lock permanent credits" switch must have a
  // real execution path (upstream IKLTHB shipped it as a silent no-op switch).
  ['channel-officeace-lock', 'channel-officeace-lock-test.mjs', ['--experimental-strip-types']],
  ['channel-officeace-login', 'channel-officeace-login-test.mjs', []],
  ['channel-accio', 'channel-accio-test.mjs', ['--experimental-strip-types']],
  // WorkBuddy/CodeBuddy：`X-Conversation-*` 三头（缺则特定账号整条渠道 400/11128 全灭）
  // 与渠道校验档（换号、不写冷却、PERMISSION_DENIED 指向账号）。
  ['channel-buddy-conv', 'channel-buddy-conv-test.mjs', []],
  // 腾讯系内容指纹改写：assistant 正文那格一旦漏改，带毒历史每轮重放 ⇒ 会话报废。
  ['channel-fingerprint', 'channel-fingerprint-test.mjs', []],
  // 额度耗尽（14018）与频率限流共用 429 但冷却终点相反；两条腿（推理/探测）必须同形。
  ['channel-credit-exhausted', 'channel-credit-exhausted-test.mjs', []],
  // 工具参数三分类：掐断(truncated) vs 写坏(invalid) 处置相反；坏参数不可重试。
  ['channel-tool-args', 'channel-tool-args-test.mjs', []],
  // 续期成功但落盘失败 = 终态；各家必须注入**自己那家**的错误类（跨模块 instanceof 恒 false）。
  ['channel-expiry-terminal', 'channel-expiry-terminal-test.mjs', []],
  // 模型上下架自适应：10 家 refreshCatalog + 30 分钟定时器保鲜 + 失败保留旧目录。
  ['channel-catalog-refresh', 'channel-catalog-refresh-test.mjs', []],
  // Accio 请求级账号轮换：402/429 换号+冷却、401 换号不冷却、400 不换号。
  ['channel-accio-rotate', 'channel-accio-rotate-test.mjs', []],
  // TRAE 多 tool_call 时工具结果图片必须排在全部 tool 之后（否则 4027 会话永久损坏）。
  ['channel-trae-image-order', 'channel-trae-image-order-test.mjs', []],
  // TRAE 的 SOLO `token_usage` → DSH `TokenUsage`：缓存命中必须被读出且做互斥减法
  // （旧实现整对丢弃 `cache_read_input_tokens` ⇒ 界面恒「命中 0%」）。
  ['channel-trae-cache-usage', 'channel-trae-cache-usage-test.mjs', []],
  // 前缀缓存分桶键必须逐请求取 `options.sessionId`（实例常量会让全进程共用一个
  // 随机 key，多会话互相逐出缓存 ⇒ hy4std 实测只 24.4% 命中）。
  ['channel-cache-key', 'channel-cache-key-test.mjs', []],
  // 会话稳定 X-Conversation-ID（hy4.1-flash 命中缓存）：纯函数单测，钉住
  // 「白名单内按会话稳定、白名单外逐请求随机、缺标识/辅助请求兜底」三段判据。
  ['channel-cache-header', 'channel-cache-header-test.mjs', ['--experimental-strip-types']],
  // CodeArts 上下文窗口必须恒有值：查不到就省略 `context` 会让界面既无占用条
  // 也无「已用 N%」（带日期后缀的模型不在静态表里，正是现场形态）。
  ['channel-codearts-context', 'channel-codearts-context-test.mjs', []],
  // 上游四条缺口：minimax page_size+回退 / trae session_id+根级 object /
  // codearts DPoP iat 回退 / buddy 续期单向门。每条都有变异验证。
  ['channel-upstream-followup', 'channel-upstream-followup-test.mjs', []],
  // 上游第二批：病理重复工具名归一 / DSH 裸属性表不得丢参数 /
  // 凭据裸控制字符容错 / qoder 响应头阶段预算。
  ['channel-upstream-batch2', 'channel-upstream-batch2-test.mjs', []],
  // TRAE 限流冷却必须按类别分档：4011 是分钟级恢复，按 1 小时冷却会在
  // 逐个模型尝试时叠加成「全部模型不可用」。
  ['channel-trae-cooldown', 'channel-trae-cooldown-test.mjs', []],
  // 「测试」按钮提示：字段名必须是 message/modelId（旧实现读不存在的 error/ms，
  // 且不显示测的是哪个模型 ⇒ 把「某模型限流」误读成「整号废了」）。
  ['channel-account-test-notice', 'channel-account-test-notice-test.mjs', []],
  // TRAE 对话头的 X-Device-Id 必须是 uid 派生的 15 位数字：
  // 登录生成的 32hex 会稳定触发流内 4011（HTTP 仍是 200）。
  ['channel-trae-device-id', 'channel-trae-device-id-test.mjs', []],
  // 卡片统计与折叠详情必须同源：provider.status 曾只数目录，
  // 而 model.list 还补回目录外的黑名单与 dead 条目 ⇒ 同一卡片三个数字互不相同。
  ['channel-model-count', 'channel-model-count-test.mjs', []],
  // 续期时「先换 token 再落盘」：落盘失败会白烧一次性 refresh_token，
  // 故需「重试 → 恢复文件 → 启动补写」，不能直接判死。
  ['channel-credential-persist', 'channel-credential-persist-test.mjs', []],
  // TRAE 按账号会员权限：1005 必须记成 membership 而非限流，
  // 且空名单/查询失败不得误判成「无权限」。
  ['channel-trae-model-access', 'channel-trae-model-access-test.mjs', []],
  // cordis 服务名冲突：同源插件同装时裸名被占，重复注册会打断整个 apply()。
  ['channel-service-name', 'channel-service-name-test.mjs', []],
  // 照搬上游 12-22 两个实质修复：豆包 item_id 路由、CodeArts 业务码信封。
  ['channel-upstream-2026-12-22', 'channel-upstream-2026-12-22-test.mjs', []],
  // TRAE 请求模块回归上游：确定性失败不重试 / 空 SSE 按账号重试 /
  // 统一 rotate / DSML 归一化 / 设备号 uid 纯数字校验 / PascalCase。
  ['channel-trae-request-stability', 'channel-trae-request-stability-test.mjs', []],
  // TRAE 1024 抽奖与闲时折扣徽标（与上游对齐）。
  ['channel-trae-lottery-promo', 'channel-trae-lottery-promo-test.mjs', []],
  // TRAE 对话迁移 raw_chat v2：解除 16K 输出截断（旧端点硬截断）。
  ['channel-trae-raw-chat', 'channel-trae-raw-chat-test.mjs', []],
  // TRAE 对话传输：默认官方 create_agent_task（agent-task），DSH_TRAE_CHAT_TRANSPORT=legacy 回退旧端点。
  ['channel-trae-agent-task', 'channel-trae-agent-task-test.mjs', []],
  // 2026-12-31 上游批次：sse 逐调用配对(#39)、网关流式工具首帧(#201)、TRAE CJK 上下文闸门。
  ['channel-upstream-2026-12-31', 'channel-upstream-2026-12-31-test.mjs', []],
  // usage 口径：input 扣 cacheWrite + totalTokens 覆盖互斥总和（上游 12-22/23）。
  ['channel-usage-totals', 'channel-usage-totals-test.mjs', []],
  // doubao 思考档位数字 id → OpenAI 规范名（仅 doubao，网关 provider 透传）。
  ['channel-doubao-effort-name', 'channel-doubao-effort-name-test.mjs', []],
  // TRAE 1214 仅返回思考：不得当正常 stop（专属错误码 TRAE_REASONING_ONLY）。
  ['channel-trae-reasoning-only', 'channel-trae-reasoning-only-test.mjs', []],
  // TRAE 签到头对齐官方客户端 + req_source（issue #1342）。
  ['channel-trae-checkin-headers', 'channel-trae-checkin-headers-test.mjs', []],
  // TRAE 配额文案大小写不敏感 + 5xx 不误判额度 + 4008 可核对提示。
  ['channel-trae-quota-classify', 'channel-trae-quota-classify-test.mjs', []],
  // TRAE 模型能力合并（Dev 窗口取大）+ 全号限流不误报 MISSING_CREDENTIAL。
  ['channel-trae-model-merge', 'channel-trae-model-merge-test.mjs', []],
  // TRAE 兼容性（裸结果/data 信封）+ 签到认证拒绝 Identity + 403 业务拒绝不误刷新。
  ['channel-trae-compat', 'channel-trae-compat-test.mjs', []],
  // Buddy/WorkBuddy 模型名单以服务器返回为准：远端已下架的兜底条目必须淘汰。
  ['channel-buddy-model-evict', 'channel-buddy-model-evict-test.mjs', []],
  // 账号列表 ▲▼ 手动排序：发送完整顺序、边界禁用、失败回显并重拉。
  ['channel-account-order', 'channel-account-order-test.mjs', []],
  // ZCode：system 数组恒 3 块（第 4 块 ⇒ 405+3012），调用方 system 走 messages。
  ['channel-zcode-system-blocks', 'channel-zcode-system-blocks-test.mjs', []],
  // ZCode 405 恒不可重试（归 SERVER 会让 harness 白重试 5 轮并累积账号冷却惩罚）。
  ['channel-zcode-405', 'channel-zcode-405-test.mjs', []],
  // OfficeAce 每日签到：失败必须留痕 + 撤销占坑（否则本小时钉死、当天 1000 分白丢）。
  ['channel-officeace-checkin', 'channel-officeace-checkin-test.mjs', []],
  // CodeArts：UA 覆盖（WAF 按 deepseek-harness/ 前缀拒发）+ 三业务码单列。
  ['channel-codearts-ua-codes', 'channel-codearts-ua-codes-test.mjs', []],
  // ZCode：版本 × 身份块必须同代（跨代即 405+3012，全量用户不可用）。
  ['channel-zcode-version-generation', 'channel-zcode-version-generation-test.mjs', []],
  // Cline：模型带日期/快照后缀时继承基底能力（否则图片能力/窗口丢失）。
  ['channel-cline-snapshot-suffix', 'channel-cline-snapshot-suffix-test.mjs', []],
  // 上游 11-23：buddy 续期保活（闲置 7 天主动续）+ minimax 余额分页。
  ['channel-keepalive-pagesize', 'channel-keepalive-pagesize-test.mjs', []],
  // 豆包渠道（照上游 0ea3e43e）：设备身份派生 / DSML 流式 / 签到排除。
  ['channel-doubao', 'channel-doubao-test.mjs', []],
  ['channel-network', 'channel-network-test.mjs', []],
  // issue #2：Qoder 112 / 空白消息过滤 / 无痕独立 profile / OfficeAce 未开通摘要 /
  // 测试选模渠道偏好 / MiniMax 官方签到签名与身份继承 / 豆包每日目录刷新。
  ['channel-issue2-fixes', 'channel-issue2-fixes-test.mjs', []],
].filter(([name]) => only === null || name.startsWith(only))

if (only !== null && suites.length === 0) {
  console.error(`--only "${only}" selected no suite`)
  process.exit(1)
}

/**
 * A suite that hangs must leave enough output to identify where it stopped.
 *
 * One of upstream's suites bound a fixed port, lost the race to a suite running
 * beside it, and then sat in a `fetch` whose socket nobody answered — three
 * minutes of the runner's own ceiling, after which it printed six `ok` lines as
 * the "failure detail" because buffered child output was unavailable. The
 * deadline is well above the slowest suite, and live output now identifies the
 * last check seen.
 */
const SUITE_TIMEOUT_MS = 60_000

/**
 * Run a suite while forwarding its output as it arrives. Keeping the output
 * live is important here: a timeout kills the child before a buffered pipe can
 * be read, which erases the last check the suite printed.
 */
function runSuite(script, args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(scriptsDir, script), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let forceKillTimer
    let spawnError = null
    const started = Date.now()
    const forward = (stream, chunk) => {
      const text = chunk.toString()
      stream === 'stdout' ? stdout += text : stderr += text
      process[stream].write(text)
    }
    child.stdout.on('data', chunk => forward('stdout', chunk))
    child.stderr.on('data', chunk => forward('stderr', chunk))
    const deadline = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return
      timedOut = true
      child.kill()
      forceKillTimer = setTimeout(() => child.kill('SIGKILL'), 500)
    }, SUITE_TIMEOUT_MS)
    child.once('error', error => {
      spawnError = error
    })
    child.once('close', (status, signal) => {
      clearTimeout(deadline)
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer)
      resolve({ error: spawnError, signal, status, stdout, stderr, ms: Date.now() - started, timedOut })
    })
  })
}

const results = []
console.log('test mode: offline suites only')
for (const [name, script, args] of suites) {
  const run = await runSuite(script, args)
  const output = `${run.stdout}${run.stderr}`.trimEnd().split('\n')
  const hung = run.timedOut || run.error !== null || run.signal !== null
  const ok = !hung && run.status === 0
  results.push({ name, ok, ms: run.ms, output })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(14)} ${String(run.ms).padStart(5)} ms`)
  if (!ok) {
    if (run.timedOut) console.log(`       killed at the ${SUITE_TIMEOUT_MS / 1000}s deadline — the live output above is the last diagnostic from the suite`)
    else if (hung) console.log(`       never finished (${run.error?.message ?? `signal ${run.signal}`})`)
    const detail = output.filter(line => /^(FAIL|✗|Error|error:)/.test(line.trim())).slice(0, 6)
    for (const line of (detail.length > 0 ? detail : output.slice(-12))) console.log(`       ${line}`)
  }
}

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} suites passed${failed.length > 0 ? ` — ${failed.map(f => f.name).join(', ')} failed` : ''}`)
process.exitCode = failed.length === 0 ? 0 : 1
