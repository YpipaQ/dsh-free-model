# 模型接入 (dsh-free-model)

**DSH 插件**（DeepSeek Harness · cordis bundle）· [English](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/README_EN.md)

[![npm](https://img.shields.io/npm/v/dsh-free-model.svg)](https://www.npmjs.com/package/dsh-free-model)
[![dsh plugin](https://img.shields.io/badge/dsh-plugin-4C8BF5)](#)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/LICENSE)

> [`Ebony-Vinyl/dsh-our-free-model`](https://github.com/Ebony-Vinyl/dsh-our-free-model) **2.1.0**（提交 `7e3a1da`）的精简 fork。
> 只保留「把外部账号接进来」这一条车道：**十六个账号渠道 + 数据看板 + 运行日志 + 本地网关**。
> 上游的匿名免费车道、EAC 协付车道、聚合渠道、省 Token、路由与发布/更新通道全部移除。
>
> ⚠️ fork 父仓库**已走到 2.3.0**，但它的后续改动几乎全在被删掉的那些车道里；
> **渠道与模型数据以真上游为准**（见下文「出处与致谢」）。

| | |
| --- | --- |
| npm | **`dsh-free-model`**（与仓库同名） |
| 设置页入口 | **模型接入**（英文界面 **Model Access**） |
| loader 条目 id | `our-free-model`（设置命名空间与状态目录挂在这个 id 上，**不随包名变化**） |
| 状态目录 | `~/.dsh/our-free-model/`（0600） |

## 安装

**命令行（纯 dsh web）——推荐**

```bash
dsh plugin --profile web add dsh-free-model
```

装完**重启一次 dsh**：宿主半身在进程内，重启才加载新的 `index.js`；浏览器半身刷新页面即可。
`--profile` 填你实际用的 profile 名（默认 `web`）。

**桌面端（DSHEAC AIO）**：用**应用内的插件管理器**安装。桌面端启动 web 前有一道 profile 闸门，
只放行 dsh 自己在 `.dsh-module-fallback` 下生成的链接，profile 里出现其它符号链接或 junction 会直接
拒绝启动（`PROFILE_UPGRADE_REQUIRED`）——所以**不要用 `link:` 依赖、不要手建 junction**。

**从上游版本切换过来**：上游包名是 `dsh-our-free-model`。两者的 loader 条目 id 都是 `our-free-model`，
**不能同时装**：

```bash
dsh plugin --profile web remove dsh-our-free-model
dsh plugin --profile web add dsh-free-model
```

状态目录与条目 id 在本 fork 里没变，所以**账号、密钥、出口地址在切换时不会丢**。

**卸载 / 回滚**

```bash
dsh plugin --profile web remove dsh-free-model          # 卸载
dsh plugin --profile web add dsh-our-free-model         # 回滚到上游 2.1.0
```

> ⚠️ **不要再手工把仓库拷进 `node_modules/<包名>/`**。2026-10-11 实测：这么装的副本会在插件管理器
> 下一次 `pnpm install`（装/卸任何别的插件都会跑）时被按 lockfile 顶替，甚至直接清掉。要长期固定就用
> registry（本包），或在命令行 web profile 里用 `file:` 依赖。

## 快速上手

1. 重启后进 **设置 → 模型接入**，逐个渠道点登录（浏览器授权，账号池与积分查询都在同一张卡上）。
2. 每个渠道卡里可以**逐模型开/关**，也能「全部显示 / 全部隐藏」——**默认可能全是关的**，关着的模型
   不会出现在模型选择器里。
3. 回到聊天输入框上方的模型选择器，渠道模型按产品分组出现；选一个即可开始用。

## 保留了什么

四个设置页（上游九页 → 四页）：

| 页面 | 作用 |
| --- | --- |
| **白嫖模型接入** | 十六张渠道卡：CodeArts、CodeBuddy / WorkBuddy（国内 + 国际）、LobsterAI、Qoder / Qoder CN、TRAE、Cline、Loomy、Raccoon、MiniMax Code、ZCode、Gemini、**OfficeAce**（华为云 ModelArts，云端直连、无需装客户端）、**Accio Work**（阿里，标准 OAuth + PKCE，可脱离 IDE）、**豆包**（字节，网页端私有协议）。浏览器登录、账号池、续期、积分查询与一键领取、每日自动签到、逐模型开关、余额查询。 |
| **数据看板** | 渠道包自己的逐请求 Token 账本：今日 / 全部消耗、平均生成速度、首字延迟、缓存命中率、成功率、账号透视、模型性能表。 |
| **运行日志** | 逐条请求明细：结果、耗时、首字、速度、Token 细分；失败行悬停看原因。 |
| **网关设置** | 渠道包的本地 OpenAI 兼容网关（开关、端点、密钥、模型数）+ 本插件的局域网中继（可选绑定地址/端口、独立中继密钥、轮换）+ 出口代理分区（订阅分流或单个 http/socks5 出口）。 |

## 各渠道的已知限制

不是所有渠道的能力都一样。下表只列**会影响实际使用**的差异：

| 渠道 | 限制 | 原因 |
|---|---|---|
| **豆包** | **签到未实现**；模型能力**未真机验证** | 签到需 `a_bogus` 签名 + CDP 页面会话拉起浏览器，本版本不移植该路径（已加入自动签到排除表，**手动签到**同样不可用）。协议照上游实现，但开发环境无豆包账号 ⇒ 未经实测 |
| **ZCode** | **自动签到默认关闭** | 每次领取都要现场产阿里云 captcha（会拉起 headful Chromium，且按设备限流）。面板里可手动领取 |
| **Hy 系模型**（hy3 / hy4std / hy4flash）| **前缀缓存命中率显著低于同渠道其它模型** | 服务端侧差异，**非本插件问题**：同一份适配器代码、同一套请求构造下，`deepseek-v4.1-flash` 稳定 98%~99%，`hy4std` 约 24%、`hy3` 约 0.3%（基于 152~3515 次真实请求的统计）。Hy 系长任务会因此产生更多未命中计费，重上下文场景建议改用 `deepseek-v4.1-flash` |
| **OfficeAce / Accio** | 与其余渠道**同构**，无特殊限制 | — |

⚠️ 「缓存命中率」指上游在 `usage` 里回传的命中量占输入的比例。该数值**由服务端决定**，
插件只负责按会话稳定分桶（`prompt_cache_key` 取 DSH 的会话 id）并把回传值原样上报 —
同一个适配器在 deepseek 上能到 99%，在 Hy 系上只有个位数，说明差异在模型侧。

⚠️ 「自动签到」只覆盖**有签到接口且无代价**的渠道；有代价的渠道（如 ZCode、豆包）一律排除，
不会在后台尝试。

## 移除了什么，以及为什么

| 移除 | 原因 |
| --- | --- |
| **免费模型**页：匿名 opencode 车道 + Kilo 免费池 | 第三方灰产通道（伪装客户端 + 池化公共凭据），随时可能失效或改协议。 |
| **EAC 模型**页：GitHub 授权协付车道 | 依赖仓库方网关与 star 授权。 |
| **聚合渠道**页（76 家自带 Key 的提供商） | 与插件自己的模型适配器（`src/adapter.js`）绑定，随它一起移除。 |
| **省 Token**页 | 压缩管线（RTK / 提示词瘦身 / 本地应答）跑在同一个适配器里。 |
| **路由**页（combo 降级链） | 由同一个适配器提供。 |
| 公告中心、自更新、热重载 | 上游发布清单签名验不过；一个 fork 也不该让别人替你换掉本机字节。 |
| 本地转发（18899）与局域网转发 | 转发的正是被删掉的那条车道。 |
| `packages/standalone/`（独立 Web 产品）、`worker/`（EAC 的 Cloudflare 授权网关）、`feed/` + `catalog/`（公告源与发布清单） | 三块卫星全部 `import` 被删车道，留着就是一套永远跑不起来的代码。 |

规模变化：`src/` 从 **58 个模块 → 5 个**（`store/key/chan-relay/egress/trust`），宿主 `index.js` 从
**2343 行 → 684 行**，浏览器半身 `client.js` 从 **5992 行 → 2667 行**，离线测试从 45 个套件 → **59 个**。
界面里所有 `animation` 与 `@keyframes` 也已删除。

## DSH 版本兼容

支持范围写在 `package.json` 的 `engines.dsh`，DSH 加载插件前只读这一项（存在 `engines.dsh`
时，`peerDependencies` 里的 dsh 范围不参与判定），预发布版本也参与匹配：

```json
"dsh": ">=0.1.2-rc.1 <0.5.0-0"
```

范围覆盖 0.1（自 `0.1.2-rc.1` 起）、0.2、0.3、0.4 四代，并用 `<0.5.0-0` 作为上界，
避免尚未验证的 0.5 被提前放行。已验证的宿主为 **0.2.2-rc.5**、**0.3.0-alpha.1** 与
**0.4.0-rc.1**（0.4.0-rc.1 已实测启动并挂载设置 API）。3.4.2 在 0.3.0-alpha.1 上会被以
`incompatible-version` 拒绝，原因就是旧的 dsh peer 范围止于 0.2.x ——
`scripts/version-test.mjs` 会在 DSH 会话里核对运行中的宿主版本。

信任栅栏（trust fence）的两级解析：

| 宿主 | `connection.admit` 读什么 | 本插件的解析方式 |
|---|---|---|
| 0.2.2 系 | `this.owner.get("webServer")` | 嵌套 fiber 未就绪 ⇒ 回退到 `ctx.get('connection')` 快照 |
| **≥ 0.2.3（含 0.3.0-alpha.1 / 0.4.0-rc.1）** | **`this.authentication.authenticate(request)`** | 嵌套 `ctx.inject(['connection', 'connection.authentication'], …)` 已声明该 key，读取得以通过 Cordis 的严格校验 |

⚠️ 0.2.3 起 Cordis 启用了**严格 `inject` 属性校验**：在从未声明某 service key 的 fiber 上读取它
会抛 `cannot get property "…" without inject`。本插件的信任栅栏把该异常兜底成 `503 admission
unavailable`（页面上显示「无法连接插件后端」），因此在 0.2.3 上若不声明 `connection.authentication`
就是**全站 503**。上面的嵌套 fiber 只在它自己 pending，不阻塞插件其余部分 —— 与 `webServer`、
`credentials`/`commands`/`llm` 几处同款写法。宿主没有挂载这些服务时，回退分支与旧行为一致。

0.3.0 起 webServer 路由的默认 `auth` 是 `required`：本插件的 `/api/our-free-model` 前缀会先由宿主
的 admission（浏览器 cookie）放行，再由插件自己的栅栏按同一份 `connection.admit` 复核，未认证请求
在宿主层即 401。没有挂载 `connection.authentication` 的组合会在宿主层 503，插件的结构回退栅栏
不再被触达。

## 配置

唯一的状态文件是 `~/.dsh/our-free-model/settings.json`（0600）。本 fork 只读这三个键：

```json
{
  "egress": {
    "enabled": false,
    "mode": "subscription",
    "url": "",
    "mihomoPath": ""
  },
  "chanGateway": {
    "relay": { "enabled": false, "host": "127.0.0.1", "port": 18326, "key": "" }
  }
}
```

2.1.0 写下的其它键（`enabled`、`forward`、`tokenSaver`、`aggregate`、`combos`、
`announcementsAcked`…）会被原样保留但不再生效——`JsonStore` 把文件合并到默认值之上，
所以你已有的出口地址与中继密钥在升级时不会丢。

### HTTP 面

全部经信任围栏，前缀 `/api/our-free-model`：

```
GET  /summary              四个页面要的文档（settings.egress / channels / version / outlet）
GET  /outlet               当前出口节点与延迟（读数，失败也只是缺读数）
GET  /egress/url           订阅地址本身——只在页面点「显示/复制」时读
POST /settings             只接受 egress 分区
GET  /chan-gateway         中继与网关状态（不含密钥）
POST /chan-gateway/apply   改绑定地址/端口
GET  /chan-gateway/key     中继密钥（按需读）
POST /chan-gateway/rotate  轮换中继密钥
```

数据看板与运行日志**不经过这里**：渠道包自己持有逐请求账本，浏览器半身直接走 shell 的
`connection` RPC（`usage.tokenLedger` / `usage.tokenLedgerHistory`）。

## 安全

- **凭据**：账号 token 进渠道包自己的凭据目录（`~/.dsh/.credentials.yaml`，0600），页面永远拿不到明文；订阅地址按凭据对待，只在点「显示」时读取，常规 payload 里只有打码后的 host。
- **局域网中继是唯一对外监听**：默认关；开启后必须用独立的中继密钥（与本机网关密钥不通用）。**能连上这台机器的人都能消耗你的渠道额度**——只在可信网络启用，必要时用防火墙限制来源网段。
- **信任围栏**：插件路由优先级高于内核 `/api`，所以内置了与内核一致的准入检查——优先复用 composition 的 `connection` 服务，缺失时退回结构化围栏（Host 必须回环、拒绝跨站标记、Origin/Referer 必须同源）。
- **出网面审计**：见 [`SECURITY-AUDIT.md`](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/SECURITY-AUDIT.md)——**结论是直连各渠道厂商、无第三方中转、无遥测**；含 13 家域名与 TLS 证书主体、两处不带凭据的第三方调用、本地暴露面与已知风险。
  复跑：`node scripts/egress-audit.mjs --tls`（只读，`--json` 出结构化结果）。

## 测试

```bash
npm test                            # 59 个离线套件，无需网络、不花额度
node scripts/host-smoke-test.mjs     # 只跑宿主 HTTP 面
node scripts/client-lint.mjs         # 只跑浏览器半身（字典键一一对应 + CSS 规则可达）
```

| 套件 | 覆盖 |
| --- | --- |
| `client-lint` | 浏览器半身：注册、双语字典键一一对应且无冗余、每条 CSS 规则可达、发出的 `ofm_*` 类都有定义 |
| `client-render` | 四个页面用宿主形状的 payload 真渲染一遍（终态树，防「引用了已删组件」） |
| `host-smoke` | 宿主 HTTP 面全量：四个页面的数据、出口校验、中继密钥生成/轮换/落盘、**被删路由必须 404** |
| `trust` / `chan-relay` / `egress` | 三个宿主模块各自的契约 |
| `channel-pack` / `channel-network` | 渠道包挂载、十六个 provider 注册、积分、图片计价、代理与 OAuth 生命周期 |
| `channel-model-metadata` | 选择器读到的模型元数据：WorkBuddy 五档档位、Loomy `spark-x` 窗口（**远端与兜底两条路径都测**）、档位声明顺序与默认档不翻转 |
| `channel-catalog` / `channel-catalog-heal` | 目录落地广播、`got` 与 `complete` 分离、冷启动有界预热；以及**残缺目录能否自愈**（真装配适配器，先残缺后完整） |
| `channel-gateway-source` | 网关自造消息的 `source.kind` 落在 `dsh-llm` 的模块增强词汇表内（**真起网关 + 真 HTTP 请求**，从 `stream()` 入参读回合成消息） |
| `channel-cline-dev` | Cline 的 models.dev 目录：`Accept-Encoding: br, gzip`、ETag/条件请求、**304 回退成上次结果**（不许变空表）、超时 60s、`supportsImage: false` 保真 |
| `channel-officeace-lock` / `channel-officeace-login` | 移植渠道 OfficeAce：登录闭环真走 RPC（authorize URL → poll → 换 token → 落库）；锁定分道的**判定与执行**逐条断言（未锁定逐字走旧路径、锁定+只剩永久桶必须抛错不回落）|
| `channel-accio` | 移植渠道 Accio：真走 RPC 完成回调式登录（授权页 → 本地回调 → 换 token → 按**账号 ref** 落库），并断言自动续期表覆盖 accio / officeace（漏一项 = 静默不续期且零日志）|
| `channel-buddy-conv` | WorkBuddy/CodeBuddy：`send()` 必发三枚非空 `X-Conversation-*`（缺则特定账号整条渠道 `400/11128` 全灭）；渠道校验档换号、**不写冷却**、报 `PERMISSION_DENIED` 指向账号；单账号池不误报 `QUOTA_EXCEEDED`；11140 仍写冷却 |
| `channel-zcode-system-blocks` | ZCode `system` 数组恒 3 块（第 4 块 ⇒ 405+3012）；调用方 system 走 messages |
| `channel-zcode-405` | ZCode `405` 恒不可重试（旧归 SERVER ⇒ 白重试 5 轮并累积账号冷却惩罚）|
| `channel-codearts-ua-codes` | CodeArts 推理 UA 覆盖（华为 WAF 按 `deepseek-harness/` 前缀拒发）+ 三业务码单列 |
| `channel-zcode-version-generation` | ZCode 版本 × 身份块必须同代（跨代即 405+3012，全量用户不可用）|
| `channel-cline-snapshot-suffix` | Cline 模型带日期/快照后缀时继承基底能力（否则图片能力/窗口丢失）|
| `channel-doubao` | 豆包渠道：设备身份确定性派生（拒预验证 id）/ DSML 流式跨帧归一化 / 签到排除 |
| `channel-officeace-checkin` | OfficeAce 签到失败留痕 + 撤销占坑（否则本小时钉死、当天 1000 分白丢）|
| `channel-accio-rotate` | Accio 请求级账号轮换（402/429 换号+冷却、401 换号不冷却、400 不换号）|
| `channel-trae-image-order` | TRAE 多 tool_call 时工具结果图片必须排在全部 tool 之后（否则 4027 会话永久损坏）|
| `channel-catalog-refresh` | 模型上下架自适应（10 家 `refreshCatalog` + 30 分钟定时保鲜 + 失败保留旧目录）|
| `channel-credit-exhausted` / `channel-tool-args` / `channel-expiry-terminal` | 额度耗尽 14018 不按 1h 兜底 / 工具参数三分（掐断 vs 写坏）/ 续期落盘失败=终态（各家注入自己的错误类）|
| `channel-fingerprint` | 腾讯系内容指纹改写：assistant 正文那格一旦漏改，带毒历史每轮重放 ⇒ **会话报废且换任何腾讯系模型都一样**；白名单严格只有 buddy/workbuddy；良性文本不被破坏 |
| `channel-trae-cache-usage` | TRAE 的 SOLO `token_usage` → DSH `TokenUsage`：缓存命中必须被读出并做互斥减法（`prompt_tokens` 含缓存，与 Anthropic 相反），且「未上报 / 明确 0 / 命中」三态不得折叠 |
| `channel-cache-key` | 前缀缓存分桶键必须**逐请求**取 `options.sessionId`。实例常量化会让全进程共用一个随机 key（实测多会话下 hy4std 只 24%，而单会话的 deepseek 为 98%）；另含 CodeArts 队列状态查询必须用同一会话标识 |
| `channel-codearts-context` | CodeArts 上下文窗口必须**恒有值**：查不到就省略 `context` ⇒ 界面既无上下文占用条也无「已用 N%」（带日期后缀的模型不在静态表里，正是该缺陷的触发条件）；另钉住「查表不做大小写归一」 |
| `channel-upstream-followup` | 上游四条缺口的钉子：minimax 余额 `page_size` 必须是 100（1000 被上游 400 拒，回退后只算 20 个包）且带参数失败必须回退裸请求；trae 请求体必须带 `session_id`（缺则促销模型恒 `2001`）、`tools.parameters` 根级恒为 `object`（否则 `4027`）；codearts DPoP `iat` 回退 60s（否则本机时钟偏快即 `STS5.1804`）；buddy `refreshAll` 不得按池内 `refreshable` 跳过（单向门 ⇒ 误标后永不续期） |
| `channel-upstream-batch2` | 病理重复工具名归一（`GrepGrepGrep` → `Grep`；该形态在 codearts 等渠道实测出现）且正常名逐字节不变；DSH authoring 裸属性表不得被补成空 `properties`（否则参数静默丢失，「响的变哑的」）；凭据含裸控制字符必须能解析且不吞字符（否则整个账号被静默跳过）；qoder 响应头阶段必须有独立预算（否则「重试后无限深度求索中」）|
| `channel-trae-cooldown` | TRAE 限流冷却必须**按类别分档**：4011 是分钟级恢复，按 1 小时冷却会让账号在逐个试模型时叠加成「全部模型不可用」（4008 24h / 1005 12h / 4011 60s）；另钉住流内错误必须把结构化码带在 `cause` 上 |
| `channel-account-test-notice` | 「测试」按钮的提示必须读**存在**的字段（失败原因是 `message`、响应里没有 `error`/`ms`）并写明**实际测试的模型**——测试会刻意挑已限流标记指向的模型，不写模型名会把「某模型限流」误读成「账号不可用」 |
| `channel-trae-device-id` | TRAE 对话头的 `X-Device-Id` 必须是 **uid 派生的 15 位数字**：登录生成的 32 位 hex 会稳定触发流内 `4011`（HTTP 仍是 200，只看状态码会误判成「成功但没内容」）；并与签到头同源、同 uid 恒定、不同 uid 隔离、uid 缺失时回落 |

上游的 45 个套件里，其余的都在测被删掉的车道，已一并移除。测试**只在仓库里跑**（npm 包不含 `scripts/`）。

## 渠道包

`vendor/channel-pack/` 是一个完整子项目（有自己的 `package.json`、TypeScript 源码、
测试与构建脚本），`pack.js` 是它的打包产物：

```bash
npm run channel-pack      # 从 vendor/channel-pack/src 重新打包（需要 esbuild）
```

来源、授权与改造说明见 `vendor/channel-pack/NOTICE.md`；挂载时关闭了上游 OpenCode 账号接入。

## 出处与致谢

这个插件的两层来路不同，**都是别人的劳动**，这里如实写清。

### ① 宿主与整体形态：`Ebony-Vinyl/dsh-our-free-model`（fork 父仓库）

本仓库是它的精简 fork。**宿主半身、内置渠道包的改造、以及本 fork 沿用至今的目录结构都出自它**：

| 它做了什么 | 在哪 |
| --- | --- |
| 整个插件的原始实现（宿主 + 浏览器半身 + 渠道包挂载） | [`Ebony-Vinyl/dsh-our-free-model`](https://github.com/Ebony-Vinyl/dsh-our-free-model) |
| 把渠道包内置进 `vendor/`，并统一改名为 `channel-pack`（去掉上游代号） | 提交 `7bc8068`（2026-10-07，作者 Ebony-Vinyl）—— 本 fork 直接继承 |
| 在挂载时关闭上游 OpenCode 账号接入（本 fork 保留该开关） | 同上 |
| 许可与版权 | MIT，© 2026 **Ebony-Vinyl**（见本仓库 [`LICENSE`](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/LICENSE)） |

⚠️ 它**不是渠道与模型数据的数据源** —— 它自己没有固定节奏地从下面的真上游刷新那段副本，
因此查模型列表一律去 ②。

宿主半身（`index.js` / `client.js` / `src/*.js`）的**骨架出自它** —— 那是本 fork 的起点。
⚠️ **截至当前版本，本插件还没有从它的 2.2/2.3 取过宿主侧修复**：那些改动集中在
被本 fork 删掉的车道与页面上（免费车道、EAC、桌面壳、插件升级页），取不进来。
将来若它有落在**保留车道**上的宿主修复，按「改动即回写」的规矩单独移植。

另外，有一处**两条上游给了不同答案**的地方值得说明：网关自造消息的来源身份，父仓库用
`{ kind: 'plugin:dsh-openai-gateway' }`，而 gitee 上游用「裸 `kind` + `declare module` 增强」。
本 fork **采用了后者** —— 因为 `dsh-llm` 0.2 已删掉共享的 `plugin` 包装
（原文「no shared catch-all `plugin` kind」），且全仓约 20 处 `MessageSourceMap` 增强
一律是裸 kebab-case，**没有任何 `plugin:` 前缀先例**。判断依据与实测见
`vendor/channel-pack/src/openai-gateway/messages.ts` 的注释。

### ② 渠道与模型数据：`Jet` 的渠道包（真上游）

`vendor/channel-pack/` 里**十六个账号渠道的登录、账号池、凭据续期、积分领取、
模型黑名单与 OpenAI 网关**全部出自同一个上游项目 —— 那才是本插件真正的价值所在：

- **Gitee 仓库**：`iJetLi/deepseek-harness-codearts`（上游现已更名为 **`dsh-providers-hub`**）
- **作者**：**Jet**（`iJetLi`）
- **许可与版权**：MIT，© 2026 **Jet**（见 `vendor/channel-pack/LICENSE`）
- 本 fork 吸收的提交：`345f0a07b22713c0ae189ca7d8b97ec4f64626c6`（2026-10-06），出处与再构建步骤见 `vendor/channel-pack/NOTICE.md`

本插件在这个副本上做的是**外科手术式跟进**：当前版本的模型档位、`spark-x` 上下文窗口、
档位展示顺序，以及目录完整性／广播／冷启动预热，都是逐条对齐 Jet 上游的实测结论移植过来的
（每条改动的依据都写在对应源码注释里）。**没有他这份实现，这个插件不存在。**

也谢谢 fork 父仓库与真上游的其它贡献者：两边都是多人协作的项目，
`git log` 里那些实测记录（浏览器抓包、真实账号复测、错误码归因）才是这些渠道能跑通的真正原因。

## 许可

本仓库 MIT（见 [`LICENSE`](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/LICENSE)）；
渠道包部分见 `vendor/channel-pack/LICENSE`（© Jet）与 `NOTICE.md`。
所有渠道账号、额度与积分规则归各提供商所有，请遵守各自的服务条款。
| `channel-credential-persist` | 续期「先换 token 再落盘」的时序加固：写回失败会白烧一次性 `refresh_token`（华为 STS 返回 `STS5.1806 has been used`）⇒ 必须**重试 → 落恢复文件（0600）→ 下次启动补写**，只有连恢复文件都写不成才判终态 |
| `channel-trae-model-access` | TRAE 按账号的**会员权限**：目录里 `access.identity_list` 决定某身份能否调某模型；`1005` 必须记成 `membership`（**不是**限流，不写 `modelRateLimits`），空名单/功能关闭/身份查询失败都不得推断「无权限」 |
| `channel-trae-request-stability` | TRAE 请求模块回归上游：`4006`/`4027` 是确定性失败（落 `SERVER` 会被重试 6 次、放大风控）；HTTP 结构化 `1005` 识为 `hard-plan`；空 SSE 重试**按账号**记；HTTP 与流内共享 `rotate()`/`tried`；`resolveSoloDeviceId` 只对**纯数字** uid 派生；目录白名单兼容 PascalCase |
| `channel-trae-raw-chat` | TRAE 对话迁到 **raw_chat v2**（`/api/ide/v2/llm_raw_chat`）：旧端点把 completion 输出硬截断在 16000 token；新端点按 `model_name` 的 `__dev`/`__max` 明细走完整输出预算。要求新 IDE 版本头 + 路由头；目录没声明明细名时**回退旧端点**（不猜）；Max 档只认 `__max` 明细 |
| `channel-usage-totals` | usage 统计口径：`inputTokens` 必须扣掉 `cacheWriteTokens`（`prompt_tokens_details` 是 prompt 的 breakdown），并给出 `totalTokens` = input + output + cacheRead + cacheWrite（buddy / codearts / lobsterai / openai-compat / minimax / trae 六处） |
| `channel-doubao-effort-name` | doubao 思考档位用**数字 id**（3..7），网关需按 `provider === 'doubao'` 映射到 OpenAI 规范名（`3→low`…`7→max`）——否则 `openai_efforts` 为空、客户端填 `low` 判无法表达；其它 provider 不套用 |
| `channel-trae-reasoning-only` | TRAE `deepseek-v4.1-flash-1214` 仅返回思考（无正文/无工具调用）时上游仍以 `stop` 收尾 —— 不得当正常完成，给专属错误码 `TRAE_REASONING_ONLY`（不能报 `EMPTY_RESPONSE`，那会让宿主重放已消费的轮次）；其它模型不受影响 |
| `channel-trae-checkin-headers` | TRAE 签到头对齐官方客户端（`Content-Type` + `Authorization` + 5 个设备头；旧实现发 21 个多余头，其中多个官方不存在）且签到/领取 body 带 `req_source: 2`（SOLO 身份）；余额请求走同一常量 |
| `channel-trae-quota-classify` | TRAE 配额文案判定：`quota` 大小写不敏感；5xx 不因 `quota` 一词误判额度（应归 `server` 只换号重试、不锁 1 小时）；4008 在流内与 HTTP 两路都追加可核对提示 |
| `channel-trae-model-merge` | TRAE 同模型多通道 **Dev 窗口取更大**（实测 116K/200K 并存，旧实现随目录顺序波动）；全号限流时调 `throwIfAllAccountsRateLimited` 抛 `QUOTA_EXCEEDED`（不再误报 `MISSING_CREDENTIAL` 并触发无用的 refresh） |
| `channel-trae-compat` | TRAE 兼容性与签到认证拒绝：续期响应认 `Result`/`result`/裸对象；目录认 `function_configs` 与 `data` 信封；签到 `1001`/`not able to authenticate you` 归 `Identity`（60s）；403 业务拒绝（hard-plan/quota/identity）不触发凭据续期 |
| `channel-buddy-model-evict` | Buddy / WorkBuddy 模型名单以**服务器返回的目录**为准：远端完整时淘汰兜底表里已下架的条目（避免「模型没了但后台还显示着名单」）；残缺目录才保留兜底表补位 |
| `channel-account-order` | 账号列表「▲▼」手动排序：每次把该 provider **全部**账号按目标顺序发给 `account.reorder`；首行 ▲、末行 ▼ 禁用；失败回显并重拉列表；单账号不显示排序按钮 |
| `channel-trae-lottery-promo` | TRAE 1024 打卡抽奖（不可逆写操作：`granted` 先于资格判、`work_extra` 的字符串布尔要认、拿不到资格 fail-closed、奖品如实转述）与**闲时折扣徽标**（只认 `data.off_peak`、会员/补贴子键跳过、`windowsDeclared` 区分「没声明」与「读不懂」、徽标在读取时刻求值） |
| `channel-service-name` | cordis 服务名冲突让位：与同源插件同装时裸名（`traeAuth` / `qoderAuth` / `accountPool` …）会被对方先占，重复注册会抛错并**打断整个 `apply()`** ⇒ 被占时让位到 `codearts-auth:<name>`，空闲时行为逐字节不变；`ownAccountPool` 必须优先自己的命名空间（两池不同文件，读错会串账号） |
| `channel-upstream-2026-12-22` | 照搬上游两个实质修复：豆包 `need_deep_think` 必须是 `item_id`（旧实现未指定思考强度时发 0 ⇒ 上游回落**默认模型**，按另一个模型计费）；CodeArts 业务码须认**数字字符串**且活动/领取/确认端点必须要求信封（旧实现把 `"40302"` 当「无 code」⇒ 误报领取成功） |
